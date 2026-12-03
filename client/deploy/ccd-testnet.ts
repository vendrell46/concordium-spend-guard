#!/usr/bin/env node
// Deploys the Concordium demo world to testnet (client/src/ccd-deploy.ts has
// the steps and the checks). Usage:
//
//   node client/deploy/ccd-testnet.ts <module.wasm.v1> <dir>
//   node client/deploy/ccd-testnet.ts buyer <dir>
//   node client/deploy/ccd-testnet.ts card <dir> > <card.json>
//   node client/deploy/ccd-testnet.ts anchor <dir> <card.json> <uri>
//
// <module.wasm.v1> is the file a passing scripts/ccd-deployable.sh run wrote
// on this machine (concordium/target/deployable/ccd_spend_guard.wasm.v1), so
// what goes on chain is what was tested.
//
// <dir> (mode 0700) holds roles/<role>.json for owner, agent, sponsor and
// seller, each { "address", "signKey" } (mode 0600). Only the owner's and
// the seller's keys are read; the agent's and the sponsor's never are. The
// world (public: addresses, the module reference, transaction hashes) is
// written to <dir>/world.json after every step that sends something, so a
// run that stopped half-way finishes on the next one without repeating
// itself.
//
// `buyer` registers our demo buyer from the owner, `card` writes its Agent
// Card (the exact bytes to serve, no newline), and `anchor` sets the entry's
// agent_uri and metadata_hash to that card at <uri> (client/src/ccd-buyer.ts).
// These read only the owner's key, and need the world.json the first form
// wrote.
//
// Testnet only: it talks to grpc.testnet.concordium.com and stops unless the
// genesis block is testnet's. No key is printed.

import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  AccountAddress,
  BlockHash,
  CcdAmount,
  ContractAddress,
  ContractEvent,
  ContractName,
  Energy,
  EntrypointName,
  ModuleReference,
  Parameter,
  ReceiveName,
  Transaction,
  TransactionEventTag,
  TransactionExpiry,
  TransactionHash,
  TransactionKindString,
  TransactionSummaryType,
  buildBasicAccountSigner,
  deserializeReceiveReturnValue,
  serializeInitContractParameters,
  serializeUpdateContractParameters,
} from "@concordium/web-sdk";
import type { BlockItemSummary } from "@concordium/web-sdk";
import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";

import {
  DEMO_PLAN,
  type DeployChain,
  type RegistryAgent,
  type Roles,
  type World,
  addressText,
  deployWorld,
} from "../src/ccd-deploy.ts";
import { type BuyerChain, anchorBuyerCard, anchorSellerCard, buyerInput, registerBuyer, sellerInput } from "../src/ccd-buyer.ts";
import { cardBytes, sellerCardBytes } from "../src/ccd-card.ts";
import { CONTRACT, accountJson, loadSchema } from "../src/ccd-guard.ts";
import { type GuardAddress, grpcGuardNode, registryAgentOf } from "../src/ccd-node.ts";
import { AGENT_NOT_FOUND, parseAgentOf } from "../src/ccd-registry.ts";
import { guardConfig } from "../src/ccd-pay.ts";
import { transactionHash } from "../src/ccd-sign.ts";

const REGISTRY_CONTRACT = "CIS-8004";
const log = (line: string) => console.error(`ccd-testnet: ${line}`);

interface Key {
  address: string;
  signKey: string;
}

function privateFile(path: string): void {
  const mode = statSync(path).mode & 0o077;
  if (mode !== 0) {
    throw new Error(`${path} is readable by others (mode ${(statSync(path).mode & 0o777).toString(8)})`);
  }
}

function roleAddress(dir: string, role: string): string {
  const file = join(dir, "roles", `${role}.json`);
  privateFile(file);
  const j = JSON.parse(readFileSync(file, "utf8")) as { address?: unknown };
  return accountJson(String(j.address), `${role}.address`);
}

function roleKey(dir: string, role: string): Key {
  const file = join(dir, "roles", `${role}.json`);
  privateFile(file);
  const j = JSON.parse(readFileSync(file, "utf8")) as { address?: unknown; signKey?: unknown };
  if (typeof j.signKey !== "string" || !/^[0-9a-f]{64}$/.test(j.signKey)) {
    throw new Error(`${file}: signKey must be 64 lowercase hex characters`);
  }
  return { address: accountJson(String(j.address), `${role}.address`), signKey: j.signKey };
}

const isNotFound = (e: unknown) => String((e as { code?: unknown }).code) === "5" || /not ?found/i.test(String((e as Error).message));

function grpcChains(
  client: ConcordiumGRPCNodeClient,
  owner: Key,
  seller: Key | null,
  schema: Buffer,
): { deploy: DeployChain; buyer: BuyerChain } {
  let registrySchema: Buffer | null = null;
  const schemaOf = async (registry: GuardAddress): Promise<Buffer> => {
    if (registrySchema === null) {
      const info = await client.getInstanceInfo(ContractAddress.create(registry.index, registry.subindex));
      if (info.name.value !== `init_${REGISTRY_CONTRACT}`) {
        throw new Error(`${addressText(registry)} is ${info.name.value}, not a CIS-8004 registry`);
      }
      registrySchema = Buffer.from((await client.getEmbeddedSchema(info.sourceModule)).buffer);
    }
    return registrySchema;
  };

  /** Signs as `key`, submits, waits until final, and returns the summary of
   * a transaction that succeeded. */
  async function send(key: Key, tx: Transaction.Initial, what: string) {
    const sender = AccountAddress.fromBase58(key.address);
    const next = await client.getNextAccountNonce(sender);
    if (!next.allFinal) {
      throw new Error(`${key.address} has a transaction that isn't final yet: try again in a minute`);
    }
    const built = tx.addMetadata({ sender, nonce: next.nonce, expiry: TransactionExpiry.futureMinutes(5) }).build();
    const signed = await Transaction.sign(built, buildBasicAccountSigner(key.signKey));
    const finalized = Transaction.finalize(signed);
    const ours = transactionHash(finalized);
    let hash;
    try {
      hash = await client.sendTransaction(finalized);
    } catch (e) {
      throw new Error(`${what}: the node refused it: ${(e as Error).message}`, { cause: e });
    }
    if (TransactionHash.toHexString(hash) !== ours) {
      throw new Error(`${what}: the node took it under another hash`);
    }
    log(`${what}: sent ${ours}, waiting for finality`);
    const status = await client.waitForTransactionFinalization(hash, 180_000);
    const s: BlockItemSummary = status.summary;
    if (s.type !== TransactionSummaryType.AccountTransaction) {
      throw new Error(`${what}: ${ours} is not an account transaction`);
    }
    if (s.transactionType === TransactionKindString.Failed) {
      throw new Error(`${what}: ${ours} failed: ${JSON.stringify(s.rejectReason, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
    }
    return { hash: ours, summary: s };
  }

  /** Runs `entrypoint` of the registry from `key`: a dry run first, then
   * the transaction with what the dry run used plus a quarter. The node
   * wants the fee for the most energy a transaction may use up front (at
   * testnet's 8,240 microCCD per NRG, 30,000 NRG is 247 CCD). */
  async function registryUpdate(key: Key, registry: GuardAddress, entrypoint: string, value: unknown, what: string) {
    const param = serializeUpdateContractParameters(
      ContractName.fromString(REGISTRY_CONTRACT),
      EntrypointName.fromString(entrypoint),
      value,
      await schemaOf(registry),
    );
    const contract = ContractAddress.create(registry.index, registry.subindex);
    const method = ReceiveName.fromString(`${REGISTRY_CONTRACT}.${entrypoint}`);
    const dry = await client.invokeContract({
      contract,
      invoker: AccountAddress.fromBase58(key.address),
      method,
      parameter: param,
      energy: Energy.create(30_000),
    });
    if (dry.tag !== "success") {
      throw new Error(`${what}: the dry run failed: ${JSON.stringify(dry.reason, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
    }
    const energy = (dry.usedEnergy.value * 5n) / 4n + 200n;
    const tx = Transaction.updateContract(
      { amount: CcdAmount.zero(), address: contract, receiveName: method, message: param },
      Energy.create(energy),
    );
    const { hash, summary } = await send(key, tx, what);
    if (summary.transactionType !== TransactionKindString.Update) {
      throw new Error(`${what}: ${hash} is a ${summary.transactionType}`);
    }
    return { hash, summary };
  }

  /** Registers an agent from `key`, which becomes its owner and wallet. */
  async function registerFrom(key: Key, registry: GuardAddress, name: string, what: string) {
    const contract = ContractAddress.create(registry.index, registry.subindex);
    const { hash, summary } = await registryUpdate(
      key,
      registry,
      "register",
      {
        agent_uri: { None: [] },
        external_reference: { None: [] },
        initial_metadata: [{ key: "name", value: [...Buffer.from(name, "utf8")] }],
        metadata_hash: { None: [] },
      },
      what,
    );
    // A finalized transaction has no return value: the new token id comes
    // from the registry's CIS-2 mint event (tag 254: the token id, amount
    // 1, and the owner, which must be the signer).
    const minter = Buffer.from(AccountAddress.fromBase58(key.address).decodedAddress).toString("hex");
    const mints: bigint[] = [];
    for (const e of summary.events) {
      if (e?.tag === TransactionEventTag.Updated && ContractAddress.equals(e.address, contract)) {
        for (const ev of e.events) {
          const h = ContractEvent.toHexString(ev);
          if (h.startsWith("fe")) {
            if (h.length !== 88 || h.slice(2, 4) !== "08" || h.slice(20, 24) !== "0100" || h.slice(24) !== minter) {
              throw new Error(`${what}: a mint this script can't read: ${h}`);
            }
            mints.push(Buffer.from(h.slice(4, 20), "hex").readBigUInt64LE(0));
          }
        }
      }
    }
    if (mints.length !== 1) {
      throw new Error(`${what}: ${hash} minted ${mints.length} tokens`);
    }
    return { hash, id: mints[0] };
  }

  const genesisHex = async () => BlockHash.toHexString((await client.getConsensusStatus()).genesisBlock);
  const deploy: DeployChain = {
    genesisHex,
    async balance(account) {
      try {
        const info = await client.getAccountInfo(AccountAddress.fromBase58(account));
        return info.accountAmount.microCcdAmount;
      } catch (e) {
        if (isNotFound(e)) return null;
        throw e;
      }
    },
    async moduleDeployed(ref) {
      try {
        await client.getModuleSource(ModuleReference.fromHexString(ref));
        return true;
      } catch (e) {
        if (isNotFound(e)) return false;
        throw e;
      }
    },
    async guard(address) {
      let info;
      try {
        info = await client.getInstanceInfo(ContractAddress.create(address.index, address.subindex));
      } catch (e) {
        if (isNotFound(e)) return null;
        throw e;
      }
      if (info.name.value !== "init_ccd_spend_guard") {
        return { config: null, balance: 0n, moduleRef: info.sourceModule.moduleRef, initName: info.name.value };
      }
      const config = await guardConfig(grpcGuardNode(client, address), schema);
      return {
        config,
        balance: info.amount.microCcdAmount,
        moduleRef: info.sourceModule.moduleRef,
        initName: info.name.value,
      };
    },
    async agentOf(registry, id): Promise<RegistryAgent | null> {
      const param = Buffer.alloc(9);
      param[0] = 8;
      param.writeBigUInt64LE(id, 1);
      const r = await client.invokeContract({
        contract: ContractAddress.create(registry.index, registry.subindex),
        method: ReceiveName.fromString(`${REGISTRY_CONTRACT}.agentOf`),
        parameter: Parameter.fromBuffer(param),
        energy: Energy.create(30_000),
      });
      if (r.tag !== "success" || r.returnValue === undefined) {
        throw new Error(`agentOf ${id} didn't answer`);
      }
      const v = deserializeReceiveReturnValue(
        r.returnValue.buffer,
        await schemaOf(registry),
        ContractName.fromString(REGISTRY_CONTRACT),
        EntrypointName.fromString("agentOf"),
      ) as { None?: unknown; Some?: [{ status?: Record<string, unknown>; agent_wallet?: { Some?: [string]; None?: unknown } }] };
      if ("None" in v) return null;
      const view = v.Some?.[0];
      const status = Object.keys(view?.status ?? {});
      if (view === undefined || status.length !== 1 || !["Active", "Revoked"].includes(status[0])) {
        throw new Error(`agentOf ${id}: an answer this script can't read`);
      }
      const wallet = view.agent_wallet?.Some?.[0] ?? null;
      return { active: status[0] === "Active", wallet: wallet === null ? null : accountJson(wallet, "agent_wallet") };
    },
    async transfer(to, amount) {
      const tx = Transaction.transfer({ amount: CcdAmount.fromMicroCcd(amount), toAddress: AccountAddress.fromBase58(to) });
      return (await send(owner, tx, `send ${amount} microCCD to ${to}`)).hash;
    },
    async deployModule(source) {
      const { hash, summary } = await send(owner, Transaction.deployModule({ source }), "deploy the module");
      if (summary.transactionType !== TransactionKindString.DeployModule) {
        throw new Error(`deploy the module: ${hash} is a ${summary.transactionType}`);
      }
      return hash;
    },
    async initGuard(ref, roles: Roles, plan) {
      const param = serializeInitContractParameters(
        ContractName.fromString(CONTRACT),
        {
          agent: roles.agent,
          approver: roles.owner,
          registry: { index: Number(plan.registry.index), subindex: Number(plan.registry.subindex) },
          policy: {
            per_payment_max: plan.policy.perPaymentMax.toString(),
            daily_max: plan.policy.dailyMax.toString(),
            approval_above: plan.policy.approvalAbove.toString(),
          },
        },
        schema,
      );
      const tx = Transaction.initContract(
        { amount: CcdAmount.zero(), moduleRef: ModuleReference.fromHexString(ref), initName: ContractName.fromString(CONTRACT), param },
        Energy.create(10_000),
      );
      const { hash, summary } = await send(owner, tx, "create the guard");
      if (summary.transactionType !== TransactionKindString.InitContract) {
        throw new Error(`create the guard: ${hash} is a ${summary.transactionType}`);
      }
      const made = summary.contractInitialized;
      if (made.ref !== ref || made.initName.value !== `init_${CONTRACT}`) {
        throw new Error(`create the guard: ${hash} created ${made.initName.value} from ${made.ref}`);
      }
      return { hash, address: { index: made.address.index, subindex: made.address.subindex } };
    },
    async deposit(guard, amount) {
      const tx = Transaction.updateContract(
        {
          amount: CcdAmount.fromMicroCcd(amount),
          address: ContractAddress.create(guard.index, guard.subindex),
          receiveName: ReceiveName.fromString(`${CONTRACT}.deposit`),
          message: Parameter.empty(),
        },
        Energy.create(5_000),
      );
      return (await send(owner, tx, `fund the guard with ${amount} microCCD`)).hash;
    },
    register: async (registry, name) => {
      if (seller === null) throw new Error("the seller's key wasn't read");
      return registerFrom(seller, registry, name, "register the seller");
    },
  };

  const buyer: BuyerChain = {
    genesisHex,
    async entry(registry, id) {
      const answer = await registryAgentOf(client, registry, id);
      if (answer.kind === "ok") return parseAgentOf(answer.returnValue);
      if (answer.kind === "reject" && answer.code === AGENT_NOT_FOUND) return null;
      throw new Error(`agentOf ${id}: ${answer.kind === "reject" ? `the registry refused it (code ${answer.code})` : answer.why}`);
    },
    async guardConfig(address) {
      const g = await deploy.guard(address);
      return g?.config ?? null;
    },
    register: (registry, name) => registerFrom(owner, registry, name, "register the buyer"),
    async setAgentUri(registry, id, uri, hash) {
      const le = Buffer.alloc(8);
      le.writeBigUInt64LE(id);
      const { hash: tx } = await registryUpdate(
        owner,
        registry,
        "setAgentURI",
        { token_id: le.toString("hex"), agent_uri: { Some: [uri] }, metadata_hash: { Some: [[...hash]] } },
        "anchor the card",
      );
      return tx;
    },
  };
  return { deploy, buyer };
}

function readWorld(file: string): World | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as World;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return null;
  }
}

function testnetClient(): ConcordiumGRPCNodeClient {
  return new ConcordiumGRPCNodeClient("grpc.testnet.concordium.com", 20000, credentials.createSsl(), {
    timeout: 30_000,
  });
}

const USAGE = [
  "usage: node client/deploy/ccd-testnet.ts <module.wasm.v1> <dir>",
  "       node client/deploy/ccd-testnet.ts buyer <dir>",
  "       node client/deploy/ccd-testnet.ts card <dir> > <card.json>",
  "       node client/deploy/ccd-testnet.ts anchor <dir> <card.json> <uri>",
  "       node client/deploy/ccd-testnet.ts seller-card <dir> > <seller.json>",
  "       node client/deploy/ccd-testnet.ts anchor-seller <dir> <seller.json> <uri>",
].join("\n");

const args = process.argv.slice(2);
const command = ["buyer", "card", "anchor", "seller-card", "anchor-seller"].includes(args[0] ?? "") ? args[0] : "world";
const [modulePath, dir] = command === "world" ? args : [null, args[1]];
try {
  const want = { world: 2, buyer: 2, card: 2, anchor: 4, "seller-card": 2, "anchor-seller": 4 }[command];
  if (args.length !== want || dir === undefined) {
    throw new Error(USAGE);
  }
  if ((statSync(dir).mode & 0o077) !== 0) {
    throw new Error(`${dir} is readable by others`);
  }
  const roles: Roles = {
    owner: roleAddress(dir, "owner"),
    agent: roleAddress(dir, "agent"),
    sponsor: roleAddress(dir, "sponsor"),
    seller: roleAddress(dir, "seller"),
  };
  const worldFile = join(dir, "world.json");
  const world = readWorld(worldFile);
  const save = async (w: World) => {
    writeFileSync(`${worldFile}.tmp`, `${JSON.stringify(w, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${worldFile}.tmp`, worldFile);
  };
  if (command === "card") {
    if (world === null) throw new Error(`${worldFile} is missing: deploy the world first`);
    process.stdout.write(cardBytes(buyerInput(world)));
  } else if (command === "seller-card") {
    if (world === null) throw new Error(`${worldFile} is missing: deploy the world first`);
    process.stdout.write(sellerCardBytes(sellerInput(world)));
  } else if (command === "anchor-seller") {
    if (world === null) throw new Error(`${worldFile} is missing: deploy the world first`);
    // Only the seller's key is read: the seller owns its entry.
    const chain = grpcChains(testnetClient(), roleKey(dir, "seller"), null, loadSchema()).buyer;
    const out = await anchorSellerCard({ chain, roles, world, save, log }, args[3], readFileSync(args[2]));
    console.log(JSON.stringify(out, null, 2));
  } else if (command === "world") {
    const owner = roleKey(dir, "owner");
    const seller = roleKey(dir, "seller");
    const out = await deployWorld({
      chain: grpcChains(testnetClient(), owner, seller, loadSchema()).deploy,
      roles,
      plan: DEMO_PLAN,
      source: readFileSync(modulePath as string),
      world,
      save,
      log,
    });
    console.log(JSON.stringify(out, null, 2));
  } else {
    if (world === null) throw new Error(`${worldFile} is missing: deploy the world first`);
    const chain = grpcChains(testnetClient(), roleKey(dir, "owner"), null, loadSchema()).buyer;
    const deps = { chain, roles, world, save, log };
    const out = command === "buyer" ? await registerBuyer(deps) : await anchorBuyerCard(deps, args[3], readFileSync(args[2]));
    console.log(JSON.stringify(out, null, 2));
  }
  process.exit(0);
} catch (e) {
  log((e as Error).message);
  process.exit(1);
}
