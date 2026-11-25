// The node layer against @concordium/web-sdk's own answer shapes, built
// with its own constructors: what `invokeContract` and a finalized
// transaction's summary look like, without a node.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AccountAddress,
  BlockHash,
  CcdAmount,
  ContractAddress,
  ContractEvent,
  Energy,
  Parameter,
  ReceiveName,
  RejectReasonTag,
  ReturnValue,
  SequenceNumber,
  TransactionEventTag,
  TransactionHash,
  TransactionKindString,
  TransactionStatusEnum,
  TransactionSummaryType,
} from "@concordium/web-sdk";

import { chainOf, genesisHash, grpcFacilitatorNode, grpcGuardNode, grpcSenderNode, invokedOf, itemStatusOf, submissionOf } from "../src/ccd-node.ts";
import { transactionHash } from "../src/ccd-sign.ts";

const GUARD = { index: 1n, subindex: 7n };
const GUARD_ADDR = ContractAddress.create(1n, 7n);
const REGISTRY_ADDR = ContractAddress.create(12802n, 0n);
const ALICE = "35G83kEaPTNk9DkdkbXtGyRiBvZpxAbqgYSzdLMfJLkKwHU7TE";
const HASH = "ab".repeat(32);
const energy = Energy.create(100n);

const pay = ReceiveName.fromString("ccd_spend_guard.pay");

function rejected(contract = GUARD_ADDR, name = pay, code = -3) {
  return {
    tag: RejectReasonTag.RejectedReceive,
    contractAddress: contract,
    receiveName: name,
    rejectReason: code,
    parameter: Parameter.empty(),
  };
}

test("a dry run's value comes back as bytes", () => {
  const r = invokedOf({ tag: "success", usedEnergy: energy, events: [], returnValue: ReturnValue.fromHexString("00ff") }, GUARD, "view");
  assert.deepEqual(r, { kind: "ok", returnValue: Uint8Array.from([0, 0xff]) });
  const none = invokedOf({ tag: "success", usedEnergy: energy, events: [] }, GUARD, "view");
  assert.deepEqual(none, { kind: "failed", why: "the node sent no return value" });
});

test("only the guard's own rejection, in the entrypoint called, is the guard's", () => {
  const ours = invokedOf({ tag: "failure", usedEnergy: energy, reason: rejected(), returnValue: ReturnValue.fromHexString("02") }, GUARD, "pay");
  assert.deepEqual(ours, { kind: "reject", code: -3, returnValue: Uint8Array.from([2]) });
  const noBytes = invokedOf({ tag: "failure", usedEnergy: energy, reason: rejected() }, GUARD, "pay");
  assert.deepEqual(noBytes, { kind: "reject", code: -3, returnValue: null });
  const other = invokedOf({ tag: "failure", usedEnergy: energy, reason: rejected(REGISTRY_ADDR) }, GUARD, "pay");
  assert.equal(other.kind, "failed");
  const otherSub = invokedOf({ tag: "failure", usedEnergy: energy, reason: rejected(ContractAddress.create(1n, 8n)) }, GUARD, "pay");
  assert.equal(otherSub.kind, "failed");
  const otherMethod = invokedOf({ tag: "failure", usedEnergy: energy, reason: rejected() }, GUARD, "approve");
  assert.equal(otherMethod.kind, "failed");
  const unknown = invokedOf({ tag: "failure", usedEnergy: energy, reason: null }, GUARD, "pay");
  assert.deepEqual(unknown, { kind: "failed", why: "the node's reason is unknown to this SDK" });
  const energyOut = invokedOf({ tag: "failure", usedEnergy: energy, reason: { tag: RejectReasonTag.OutOfEnergy } }, GUARD, "pay");
  assert.deepEqual(energyOut, { kind: "failed", why: "the call failed: OutOfEnergy" });
});

test("the gRPC adapter calls the guard's entrypoint with the bytes and the invoker given", async () => {
  const seen: unknown[] = [];
  const client = {
    async invokeContract(context: unknown) {
      seen.push(context);
      return { tag: "success" as const, usedEnergy: energy, events: [], returnValue: ReturnValue.fromHexString("01") };
    },
    async getBlockInfo() {
      return { blockSlotTime: new Date(1_795_000_000_123) } as never;
    },
    async getAccountInfo(account: AccountAddress.Type) {
      seen.push(AccountAddress.toBase58(account));
      return { accountAmount: CcdAmount.fromMicroCcd(1_500_001n) } as never;
    },
  };
  const node = grpcGuardNode(client, GUARD);
  assert.deepEqual(await node.invoke("viewPending", Uint8Array.from([2, 1, 0, 0, 0, 0, 0, 0]), ALICE), {
    kind: "ok",
    returnValue: Uint8Array.from([1]),
  });
  await node.invoke("view", new Uint8Array());
  const [first, second] = seen as {
    contract: ContractAddress.Type;
    method: ReceiveName.Type;
    parameter: Parameter.Type;
    invoker?: AccountAddress.Type;
  }[];
  assert.ok(ContractAddress.equals(first.contract, GUARD_ADDR));
  assert.equal(first.method.toString(), "ccd_spend_guard.viewPending");
  assert.equal(Parameter.toHexString(first.parameter), "0201000000000000");
  assert.equal(AccountAddress.toBase58(first.invoker!), ALICE);
  assert.equal(second.method.toString(), "ccd_spend_guard.view");
  assert.equal("invoker" in second, false);
  assert.equal(await node.chainTimeMs(), 1_795_000_000_123);
  assert.equal(await node.accountMicroCcd(ALICE), 1_500_001n);
  assert.equal(seen[2], ALICE);
  const noAmount = grpcGuardNode({ ...client, getAccountInfo: async () => ({}) as never }, GUARD);
  await assert.rejects(noAmount.accountMicroCcd(ALICE), /not an amount/);
});

test("a node time that isn't one is refused", async () => {
  for (const when of [new Date(Number.NaN), new Date(0)]) {
    const node = grpcGuardNode(
      {
        invokeContract: async () => ({ tag: "success" as const, usedEnergy: energy, events: [] }),
        getBlockInfo: async () => ({ blockSlotTime: when }) as never,
        getAccountInfo: async () => ({}) as never,
      },
      GUARD,
    );
    await assert.rejects(node.chainTimeMs(), /not a time/);
  }
});

// ---- Finalized transactions ----------------------------------------------

const ev = (hex: string) => ContractEvent.fromHexString(hex);

function updated(address = GUARD_ADDR, name = pay, events: string[] = []) {
  return {
    tag: TransactionEventTag.Updated,
    address,
    instigator: { type: "AddressAccount", address: AccountAddress.fromBase58(ALICE) },
    amount: CcdAmount.zero(),
    contractVersion: 1,
    message: Parameter.empty(),
    receiveName: name,
    events: events.map(ev),
  };
}

function summary(over: Record<string, unknown>): never {
  return {
    type: TransactionSummaryType.AccountTransaction,
    hash: TransactionHash.fromHexString(HASH),
    index: 0n,
    energyCost: energy,
    cost: 1n,
    sender: AccountAddress.fromBase58(ALICE),
    ...over,
  } as never;
}

test("the guard's events are read across the interruptions, in order", () => {
  // A paying `pay`: it calls the registry, then transfers; events logged
  // before each call sit in its Interrupted element.
  const s = summary({
    transactionType: TransactionKindString.Update,
    events: [
      { tag: TransactionEventTag.Interrupted, address: GUARD_ADDR, events: [ev("04aa")] },
      updated(REGISTRY_ADDR, ReceiveName.fromString("cis8004.agentOf")),
      { tag: TransactionEventTag.Resumed, address: GUARD_ADDR, success: true },
      { tag: TransactionEventTag.Interrupted, address: GUARD_ADDR, events: [] },
      { tag: TransactionEventTag.Transferred, from: GUARD_ADDR, to: AccountAddress.fromBase58(ALICE), amount: CcdAmount.fromMicroCcd(1n) },
      { tag: TransactionEventTag.Resumed, address: GUARD_ADDR, success: true },
      updated(GUARD_ADDR, pay, ["02bb", "03cc"]),
    ],
  });
  assert.deepEqual(submissionOf(s, GUARD, "pay"), { kind: "final", events: ["04aa", "02bb", "03cc"], tx_hash: HASH });
});

test("events from another contract or another instance aren't the guard's", () => {
  const s = summary({
    transactionType: TransactionKindString.Update,
    events: [
      { tag: TransactionEventTag.Interrupted, address: ContractAddress.create(1n, 8n), events: [ev("01")] },
      updated(REGISTRY_ADDR, ReceiveName.fromString("cis8004.agentOf"), ["09"]),
      updated(GUARD_ADDR, pay, ["02"]),
    ],
  });
  assert.deepEqual(submissionOf(s, GUARD, "pay"), { kind: "final", events: ["02"], tx_hash: HASH });
});

test("a summary that isn't one run of the guard's entrypoint is unknown", () => {
  const cases: [string, unknown[]][] = [
    ["the guard ran ccd_spend_guard.approve", [updated(GUARD_ADDR, ReceiveName.fromString("ccd_spend_guard.approve"))]],
    ["the guard ran 2 times", [updated(), updated()]],
    ["the guard ran 0 times", [updated(REGISTRY_ADDR, ReceiveName.fromString("cis8004.agentOf"))]],
    ["an event unknown to this SDK", [updated(), null]],
  ];
  for (const [why, events] of cases) {
    const r = submissionOf(summary({ transactionType: TransactionKindString.Update, events }), GUARD, "pay");
    assert.equal(r.kind, "unknown", why);
    assert.match((r as { why: string }).why, new RegExp(why.replace(/[.]/g, "\\.")));
    assert.equal(r.tx_hash, HASH);
  }
  const transfer = submissionOf(summary({ transactionType: TransactionKindString.Transfer }), GUARD, "pay");
  assert.deepEqual(transfer, { kind: "unknown", why: "not a contract update: transfer", tx_hash: HASH });
  const notAccount = submissionOf(summary({ type: TransactionSummaryType.UpdateTransaction }), GUARD, "pay");
  assert.deepEqual(notAccount, { kind: "unknown", why: "not an account transaction: updateTransaction", tx_hash: HASH });
});

test("a failed transaction changed nothing; the code is kept only when the guard's pay rejected", () => {
  const failed = (rejectReason: unknown) =>
    submissionOf(summary({ transactionType: TransactionKindString.Failed, rejectReason }), GUARD, "pay");
  assert.deepEqual(failed(rejected()), { kind: "rejected", code: -3, why: "RejectedReceive", tx_hash: HASH });
  assert.deepEqual(failed(rejected(REGISTRY_ADDR)), { kind: "rejected", code: null, why: "RejectedReceive", tx_hash: HASH });
  assert.deepEqual(failed(rejected(GUARD_ADDR, ReceiveName.fromString("ccd_spend_guard.approve"))), {
    kind: "rejected",
    code: null,
    why: "RejectedReceive",
    tx_hash: HASH,
  });
  assert.deepEqual(failed({ tag: RejectReasonTag.OutOfEnergy }), { kind: "rejected", code: null, why: "OutOfEnergy", tx_hash: HASH });
  assert.deepEqual(failed(null), { kind: "rejected", code: null, why: "a reason unknown to this SDK", tx_hash: HASH });
});

// ---- The sender's node ------------------------------------------------------

test("chains are told apart by the CAIP-2 digits of their genesis block", async () => {
  assert.equal(chainOf(`9dd9ca4d19e9393877d2c44b70f89acb${"00".repeat(16)}`), "mainnet");
  assert.equal(chainOf(`4221332d34e1694168c2a0c0b3fd0f27${"ff".repeat(16)}`), "testnet");
  assert.equal(chainOf(`9dd9ca4d19e9393877d2c44b70f89aca${"00".repeat(16)}`), "other");
  assert.equal(chainOf("ab".repeat(32)), "other");
  const g = await genesisHash({ getConsensusStatus: async () => ({ genesisBlock: BlockHash.fromHexString("9d".repeat(32)) }) as never });
  assert.equal(g, "9d".repeat(32));
  // A genesis that isn't 32 bytes stops the tool rather than reading as a
  // local chain.
  const short = { getConsensusStatus: async () => ({ genesisBlock: { buffer: new Uint8Array(31) } }) as never };
  await assert.rejects(genesisHash(short), /the node's genesis block is not a hash/);
});

function senderClient(over: Record<string, unknown> = {}) {
  return grpcSenderNode({
    getNextAccountNonce: async () => ({ nonce: SequenceNumber.create(5n), allFinal: true }),
    getBlockInfo: async () => ({ blockSlotTime: new Date(1_795_000_000_000) }),
    getBlockItemStatus: async () => ({ status: TransactionStatusEnum.Received }),
    getConsensusStatus: async () => ({}),
    ...over,
  } as never);
}

test("the next nonce is read as a bigint above zero, with whether all before it are final", async () => {
  assert.deepEqual(await senderClient().nextNonce(ALICE), { nonce: 5n, allFinal: true });
  const pending = senderClient({ getNextAccountNonce: async () => ({ nonce: SequenceNumber.create(6n), allFinal: false }) });
  assert.deepEqual(await pending.nextNonce(ALICE), { nonce: 6n, allFinal: false });
  for (const bad of [{ nonce: { value: 0n }, allFinal: true }, { nonce: { value: 5 }, allFinal: true }, { allFinal: true }, { nonce: SequenceNumber.create(5n) }]) {
    await assert.rejects(senderClient({ getNextAccountNonce: async () => bad }).nextNonce(ALICE), /not a nonce/, JSON.stringify(bad, (_, v) => (typeof v === "bigint" ? String(v) : v)));
  }
  assert.equal(await senderClient().chainTimeMs(), 1_795_000_000_000);
  await assert.rejects(senderClient({ getBlockInfo: async () => ({ blockSlotTime: new Date(0) }) }).chainTimeMs(), /not a time/);
});

test("a transaction's status: waiting, final with its summary, or absent when the node doesn't know it", async () => {
  const asked: string[] = [];
  const s = (answer: unknown) =>
    senderClient({
      getBlockItemStatus: async (h: TransactionHash.Type) => {
        asked.push(TransactionHash.toHexString(h));
        if (answer instanceof Error) {
          throw answer;
        }
        return answer;
      },
    });
  assert.deepEqual(await s({ status: TransactionStatusEnum.Received }).status(HASH), { kind: "pending" });
  assert.deepEqual(await s({ status: TransactionStatusEnum.Committed, outcomes: [] }).status(HASH), { kind: "pending" });
  const sum = summary({ transactionType: TransactionKindString.Update, events: [] });
  assert.deepEqual(await s({ status: TransactionStatusEnum.Finalized, outcome: { summary: sum } }).status(HASH), { kind: "finalized", summary: sum });
  assert.deepEqual(await s({ status: TransactionStatusEnum.Finalized, outcome: { summary: null } }).status(HASH), { kind: "finalized", summary: null });
  const notFound = Object.assign(new Error("not found"), { code: "NOT_FOUND" });
  assert.deepEqual(await s(notFound).status(HASH), { kind: "absent" });
  await assert.rejects(s(Object.assign(new Error("down"), { code: "UNAVAILABLE" })).status(HASH), /down/);
  await assert.rejects(s({ status: "lost" }).status(HASH), /a status unknown to this SDK: lost/);
  assert.deepEqual(new Set(asked), new Set([HASH]));
  assert.equal(itemStatusOf({ status: TransactionStatusEnum.Received }).kind, "pending");
});

test("the facilitator's node: keys by account, the submission under our own hash, and statuses", async () => {
  const { generateKeyPairSync } = await import("node:crypto");
  const { Transaction, buildBasicAccountSigner } = await import("@concordium/web-sdk");
  const { signPay } = await import("../src/ccd-sign.ts");
  const signer = () =>
    buildBasicAccountSigner(Buffer.from(generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }).d!, "base64url").toString("hex"));
  const SPONSOR = AccountAddress.fromBuffer(Buffer.alloc(32, 9)).address;
  const signed = await signPay({ guard: GUARD, agent: ALICE, sponsor: SPONSOR, nonce: 1n, expiryS: 100n, parameter: Uint8Array.from([1]) }, signer());
  const cosigned = await Transaction.sponsor(Transaction.fromJSONString(signed, Transaction.signableFromJSON) as never, signer());
  const tx = Transaction.finalize(cosigned);
  const ours = transactionHash(tx);

  const asked: string[] = [];
  const sent: unknown[] = [];
  const f = (theirs: string) =>
    grpcFacilitatorNode(
      {
        getAccountInfo: async (a: AccountAddress.Type) => (asked.push(a.address), { accountAddress: a }),
        sendTransaction: async (t: unknown) => (sent.push(t), TransactionHash.fromHexString(theirs)),
        getBlockItemStatus: async () => {
          throw Object.assign(new Error("not found"), { code: "NOT_FOUND" });
        },
        getBlockInfo: async () => ({ blockSlotTime: new Date(1_795_000_000_000) }),
      } as never,
      GUARD,
    );
  assert.equal(await f(ours).submit(tx), ours);
  assert.equal(sent[0], tx);
  await assert.rejects(f("cd".repeat(32)).submit(tx), /the node took it under another hash, cdcd/);
  await f(ours).accountInfo(ALICE);
  assert.deepEqual(asked, [ALICE]);
  assert.deepEqual(await f(ours).status(HASH), { kind: "absent" });
  assert.equal(await f(ours).guard.chainTimeMs(), 1_795_000_000_000);
});
