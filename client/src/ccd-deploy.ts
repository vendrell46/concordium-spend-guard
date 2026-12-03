// The demo world on Concordium testnet, deployed step by step
// (client/deploy/ccd-testnet.ts runs it). Each step reads the chain first and
// acts only when its result isn't there yet, so a run that stopped half-way
// finishes on the next one and a run with everything in place sends nothing.
// The world is saved after every step that sent something. Testnet only: it
// stops on any other chain.
//
// Four accounts, each its own (the guard and our tools refuse overlaps, an
// alias of another role included):
// - owner: deploys and owns the guard, and approves held payments. The
//   accountable human.
// - agent: the AI agent's account. It must hold no CCD, since its key can
//   send whatever the account holds (csg-pay-mcp refuses to start otherwise).
// - sponsor: our facilitator's account, which pays the agent's fees.
// - seller: the demo API, an agent in the CIS-8004 registry; the guard pays
//   the wallet the registry holds for it.
//
// Only the owner and the seller sign here. The agent's and the sponsor's
// keys are never needed to deploy.

import { createHash } from "node:crypto";

import { accountJson } from "./ccd-guard.ts";
import { type GuardAddress, chainOf } from "./ccd-node.ts";
import type { GuardConfig } from "./ccd-pay.ts";
import { sameAccount } from "./ccd-sign.ts";

const CCD = 1_000_000n;

/** CIS-8004 on testnet (testnet-agent-registry.concordium.com/config.js). */
export const TESTNET_REGISTRY: GuardAddress = { index: 12802n, subindex: 0n };
export const GUARD_INIT_NAME = "init_ccd_spend_guard";

export interface Roles {
  owner: string;
  agent: string;
  sponsor: string;
  seller: string;
}

export interface Plan {
  registry: GuardAddress;
  /** microCCD. */
  policy: { perPaymentMax: bigint; dailyMax: bigint; approvalAbove: bigint };
  /** Top up to `fill` microCCD whenever the balance is below `floor`. */
  sponsor: { floor: bigint; fill: bigint };
  seller: { floor: bigint; fill: bigint };
  guard: { floor: bigint; fill: bigint };
  /** The seller's `name` in the registry's metadata. */
  sellerName: string;
}

/** The demo's numbers: up to 1 CCD pays at once, up to 5 CCD waits for the
 * owner, more is refused; 20 CCD a day. Fees are about 8,240 microCCD per
 * NRG on testnet (25 Nov: a 501 NRG transfer cost 4.13 CCD), so a `pay` of
 * about 2,000 NRG costs the sponsor about 16 CCD, and its 2,000 CCD cover
 * about 120 payments. Registering the seller is about 2,000 NRG too. */
export const DEMO_PLAN: Plan = {
  registry: TESTNET_REGISTRY,
  policy: { perPaymentMax: 5n * CCD, dailyMax: 20n * CCD, approvalAbove: 1n * CCD },
  sponsor: { floor: 500n * CCD, fill: 2_000n * CCD },
  seller: { floor: 20n * CCD, fill: 50n * CCD },
  guard: { floor: 20n * CCD, fill: 50n * CCD },
  sellerName: "concordium-spend-guard demo seller",
};

export interface World {
  /** CAIP-2. */
  network: string;
  roles: Roles;
  registry: string;
  moduleRef: string | null;
  guard: string | null;
  /** The seller's agent token id, in decimal. */
  sellerAgent: string | null;
  /** Our buyer's agent token id, in decimal (ccd-buyer.ts). */
  buyerAgent?: string | null;
  /** Where the buyer's card is served, and its SHA-256 (the entry's
   * `metadata_hash`). */
  buyerCard?: { uri: string; sha256: string } | null;
  /** Where the seller's card is served, and its SHA-256 in hex, once anchored. */
  sellerCard?: { uri: string; sha256: string } | null;
  txs: { step: string; hash: string }[];
}

export interface DeployedGuard {
  /** null when the contract there isn't a guard. */
  config: GuardConfig | null;
  /** microCCD. */
  balance: bigint;
  moduleRef: string;
  initName: string;
}

export interface RegistryAgent {
  active: boolean;
  wallet: string | null;
}

/** What the deploy needs from the chain. Every send waits for its
 * transaction to be final and throws unless it succeeded. */
export interface DeployChain {
  genesisHex(): Promise<string>;
  /** microCCD, or null when there's no such account. */
  balance(account: string): Promise<bigint | null>;
  moduleDeployed(ref: string): Promise<boolean>;
  /** null when there's no instance at that address. */
  guard(address: GuardAddress): Promise<DeployedGuard | null>;
  /** null when the registry doesn't know the agent. */
  agentOf(registry: GuardAddress, id: bigint): Promise<RegistryAgent | null>;
  /** From the owner. */
  transfer(to: string, amount: bigint): Promise<string>;
  /** From the owner; `source` is the versioned module, as cargo-concordium writes it. */
  deployModule(source: Uint8Array): Promise<string>;
  /** From the owner. */
  initGuard(moduleRef: string, roles: Roles, plan: Plan): Promise<{ hash: string; address: GuardAddress }>;
  /** From the owner. */
  deposit(guard: GuardAddress, amount: bigint): Promise<string>;
  /** From the seller, in `registry`: the new agent's token id. */
  register(registry: GuardAddress, name: string): Promise<{ hash: string; id: bigint }>;
}

export function addressText(a: GuardAddress): string {
  return `<${a.index},${a.subindex}>`;
}

export function parseAddress(text: string, what: string): GuardAddress {
  const m = /^<(0|[1-9][0-9]{0,19}),(0|[1-9][0-9]{0,19})>$/.exec(text);
  if (m === null || BigInt(m[1]) >= 2n ** 64n || BigInt(m[2]) >= 2n ** 64n) {
    throw new Error(`${what} is not a contract address: ${JSON.stringify(text)}`);
  }
  return { index: BigInt(m[1]), subindex: BigInt(m[2]) };
}

/** A version 1 module as cargo-concordium writes it: its version (4 bytes,
 * big-endian), its length (4 bytes), the Wasm. The chain's module reference
 * is the SHA-256 of all of it. */
export function moduleRef(source: Uint8Array): string {
  const b = Buffer.from(source);
  if (b.length < 8 || b.readUInt32BE(0) !== 1) {
    throw new Error("not a version 1 module (cargo concordium build writes .wasm.v1)");
  }
  if (b.readUInt32BE(4) !== b.length - 8) {
    throw new Error(`the module says ${b.readUInt32BE(4)} bytes of Wasm and has ${b.length - 8}`);
  }
  if (b.subarray(8, 12).toString("hex") !== "0061736d") {
    throw new Error("the module's Wasm doesn't start with \\0asm");
  }
  return createHash("sha256").update(b).digest("hex");
}

/** Every role is an account, and no two are the same account under any of
 * its aliases. */
export function checkRoles(roles: Roles): void {
  const names = ["owner", "agent", "sponsor", "seller"] as const;
  for (const n of names) {
    accountJson(roles[n], n);
  }
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      if (sameAccount(roles[names[i]], roles[names[j]])) {
        throw new Error(`the ${names[i]} and the ${names[j]} are the same account`);
      }
    }
  }
}

/** What's wrong with a deployed guard for this world, or null. */
export function guardMismatch(g: DeployedGuard, roles: Roles, plan: Plan, ref: string): string | null {
  const c = g.config;
  if (g.initName !== GUARD_INIT_NAME || c === null) {
    return `it is ${g.initName}`;
  }
  const wrong: string[] = [];
  if (g.moduleRef !== ref) wrong.push(`its module is ${g.moduleRef}`);
  if (c.owner !== roles.owner) wrong.push(`its owner is ${c.owner}`);
  if (c.agent !== roles.agent) wrong.push(`its agent is ${c.agent}`);
  if (c.approver !== roles.owner) wrong.push(`its approver is ${c.approver}`);
  if (c.registry.index !== plan.registry.index || c.registry.subindex !== plan.registry.subindex) {
    wrong.push(`its registry is ${addressText(c.registry)}`);
  }
  if (
    c.perPaymentMax !== plan.policy.perPaymentMax ||
    c.dailyMax !== plan.policy.dailyMax ||
    c.approvalAbove !== plan.policy.approvalAbove
  ) {
    wrong.push(`its policy is ${c.perPaymentMax}/${c.dailyMax}/${c.approvalAbove} microCCD`);
  }
  return wrong.length === 0 ? null : wrong.join("; ");
}

/** What's wrong with the seller's registry entry, or null. Exact: the
 * guard pays exactly the registry's wallet, so an alias would be refused. */
export function sellerMismatch(a: RegistryAgent | null, seller: string): string | null {
  if (a === null) return "the registry doesn't know it";
  if (!a.active) return "it is revoked";
  if (a.wallet === null) return "it has no wallet";
  if (a.wallet !== seller) return `its wallet is ${a.wallet}`;
  return null;
}

export interface DeployDeps {
  chain: DeployChain;
  roles: Roles;
  plan: Plan;
  /** The versioned module to deploy: the file a passing
   * scripts/ccd-deployable.sh run wrote. */
  source: Uint8Array;
  /** The saved world, if there is one. */
  world: World | null;
  save(world: World): Promise<void>;
  log(line: string): void;
}

const ccd = (micro: bigint) => `${micro / CCD}.${(micro % CCD).toString().padStart(6, "0")} CCD`;

export async function deployWorld(d: DeployDeps): Promise<World> {
  const { chain, roles, plan } = d;
  const genesis = await chain.genesisHex();
  if (chainOf(genesis) !== "testnet") {
    throw new Error(`this is not testnet (genesis ${genesis.slice(0, 32)}): nothing sent`);
  }
  checkRoles(roles);
  const ref = moduleRef(d.source);
  const network = `ccd:${genesis.slice(0, 32)}`;
  const world: World = d.world ?? {
    network,
    roles,
    registry: addressText(plan.registry),
    moduleRef: null,
    guard: null,
    sellerAgent: null,
    txs: [],
  };
  if (world.network !== network) {
    throw new Error(`the saved world is for ${world.network}`);
  }
  for (const n of ["owner", "agent", "sponsor", "seller"] as const) {
    if (world.roles[n] !== roles[n]) {
      throw new Error(`the saved world's ${n} is ${world.roles[n]}, not ${roles[n]}`);
    }
  }
  if (world.registry !== addressText(plan.registry)) {
    throw new Error(`the saved world's registry is ${world.registry}`);
  }
  const sent = async (step: string, hash: string) => {
    world.txs.push({ step, hash });
    d.log(`${step}: ${hash}`);
    await d.save(world);
  };

  // The accounts. The owner's balance is checked by the node when it sends.
  for (const n of ["owner", "agent", "sponsor", "seller"] as const) {
    if ((await chain.balance(roles[n])) === null) {
      throw new Error(`the ${n}'s account ${roles[n]} isn't on chain`);
    }
  }
  const agentHolds = (await chain.balance(roles.agent)) ?? 0n;
  if (agentHolds !== 0n) {
    throw new Error(`the agent's account holds ${ccd(agentHolds)}; its key could spend that outside the guard`);
  }
  for (const n of ["sponsor", "seller"] as const) {
    const has = (await chain.balance(roles[n])) ?? 0n;
    if (has < plan[n].floor) {
      await sent(`fund the ${n}`, await chain.transfer(roles[n], plan[n].fill - has));
    }
  }

  // The module.
  if (!(await chain.moduleDeployed(ref))) {
    await sent("deploy the module", await chain.deployModule(d.source));
    if (!(await chain.moduleDeployed(ref))) {
      throw new Error(`the chain doesn't list module ${ref} after deploying it`);
    }
  }
  if (world.moduleRef !== ref) {
    if (world.guard !== null) {
      throw new Error(`the saved guard ${world.guard} runs module ${world.moduleRef}, not ${ref}: deploy a new world`);
    }
    world.moduleRef = ref;
    await d.save(world);
  }

  // The guard.
  let address: GuardAddress;
  if (world.guard === null) {
    const init = await chain.initGuard(ref, roles, plan);
    address = init.address;
    world.guard = addressText(address);
    await sent(`create the guard ${world.guard}`, init.hash);
  } else {
    address = parseAddress(world.guard, "the saved guard");
  }
  const g = await chain.guard(address);
  if (g === null) {
    throw new Error(`there's no contract at ${world.guard}`);
  }
  const wrong = guardMismatch(g, roles, plan, ref);
  if (wrong !== null) {
    throw new Error(`the guard at ${world.guard} isn't this world's: ${wrong}`);
  }
  if (g.config?.paused === true) {
    d.log(`the guard at ${world.guard} is paused: every payment is refused until the owner unpauses it`);
  }
  if (g.balance < plan.guard.floor) {
    await sent("fund the guard", await chain.deposit(address, plan.guard.fill - g.balance));
  }

  // The seller in the registry.
  if (world.sellerAgent === null) {
    const r = await chain.register(plan.registry, plan.sellerName);
    world.sellerAgent = r.id.toString();
    await sent(`register the seller as agent ${world.sellerAgent}`, r.hash);
  }
  if (!/^(0|[1-9][0-9]{0,19})$/.test(world.sellerAgent) || BigInt(world.sellerAgent) >= 2n ** 64n) {
    throw new Error(`the saved seller agent is not a token id: ${JSON.stringify(world.sellerAgent)}`);
  }
  const sellerWrong = sellerMismatch(await chain.agentOf(plan.registry, BigInt(world.sellerAgent)), roles.seller);
  if (sellerWrong !== null) {
    throw new Error(`the seller's agent ${world.sellerAgent}: ${sellerWrong}`);
  }
  d.log(
    `ready: guard ${world.guard} (module ${ref.slice(0, 8)}…), seller agent ${world.sellerAgent}, sponsor ${roles.sponsor}`,
  );
  return world;
}
