// The record export (ccd-record.ts): every event read against the guard's
// own vectors (concordium/vectors/client.json), SDK-shaped summaries read
// into transactions, a whole guard's history replayed and checked, the
// Markdown view, the wallet-proxy's pages, and the collection loop against
// a mock node. No node, no account, no funds.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  AccountAddress,
  BlockHash,
  CcdAmount,
  ContractAddress,
  ContractEvent,
  Energy,
  InitName,
  ModuleReference,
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
  serializeTypeValue,
} from "@concordium/web-sdk";

import { loadSchema } from "../src/ccd-guard.ts";
import type { GuardNode } from "../src/ccd-node.ts";
import { type GuardConfig, eventType } from "../src/ccd-pay.ts";
import {
  type ChainTx,
  type GuardCall,
  type RecordInput,
  type RecordNode,
  MAX_ACCOUNTS,
  RECORD_FORMAT,
  accountKey,
  buildRecord,
  chainTxOf,
  collectRecord,
  decodeRecordEvent,
  grpcRecordNode,
  httpGetJson,
  payAsked,
  renderRecord,
  walletProxySource,
} from "../src/ccd-record.ts";

const schema = loadSchema();
const types = eventType(schema);
// Integers as bigints, read from their source text: JSON.parse rounds
// 2^53 + 1 to 2^53, and one vector's request id is 2^53 + 1.
const vectors = JSON.parse(readFileSync(new URL("../../concordium/vectors/client.json", import.meta.url), "utf8"), (_key, value, context?: { source: string }) =>
  typeof value === "number" && context !== undefined && /^\d+$/.test(context.source) ? BigInt(context.source) : value,
);

const acct = (byte: number) => AccountAddress.fromBuffer(new Uint8Array(32).fill(byte)).address;
const OWNER = acct(0x11);
const AGENT = acct(0x22);
const APPROVER = acct(0x33);
const SELLER = acct(0x44);
const STRANGER = acct(0x55);
/** The owner's account under another of its addresses. */
const OWNER_ALIAS = AccountAddress.fromBuffer(Uint8Array.from([...new Uint8Array(29).fill(0x11), 0, 0, 1])).address;
const GUARD = { index: 13159n, subindex: 0n };
const GUARD_ADDR = ContractAddress.create(13159n, 0n);
const REGISTRY = "<12802,0>";

// ---- Every event ------------------------------------------------------------

/** The vector's JSON as the record reads it. */
function expectedOf(json: Record<string, Record<string, unknown>>): Record<string, unknown> {
  const [name, f] = Object.entries(json)[0];
  const n = (v: unknown) => BigInt(v as bigint | string);
  const policy = (p: Record<string, string>) => ({ perPaymentMax: n(p.per_payment_max), dailyMax: n(p.daily_max), approvalAbove: n(p.approval_above) });
  const contract = (c: { index: bigint; subindex: bigint }) => `<${c.index},${c.subindex}>`;
  const agent = (hex: string) => Buffer.from(hex, "hex").readBigUInt64LE();
  const bytes = (b: bigint[]) => Buffer.from(b.map(Number)).toString("hex");
  const tag = (v: Record<string, unknown>) => Object.keys(v)[0];
  switch (name) {
    case "Refused":
      return { kind: name, requestId: n(f.request_id), payeeAgent: agent(f.payee_agent as string), payTo: f.pay_to, amount: n(f.amount), reason: tag(f.reason as Record<string, unknown>) };
    case "Held":
      return { kind: name, requestId: n(f.request_id), payeeAgent: agent(f.payee_agent as string), payTo: f.pay_to, amount: n(f.amount), reason: tag(f.reason as Record<string, unknown>), payloadHash: bytes(f.payload_hash as bigint[]) };
    case "Paid":
      return { kind: name, requestId: n(f.request_id), payeeAgent: agent(f.payee_agent as string), payTo: f.pay_to, amount: n(f.amount), reference: bytes(f.reference as bigint[]), mode: tag(f.mode as Record<string, unknown>) };
    case "Expired":
      return { kind: name, requestId: n(f.request_id) };
    case "Rejected":
      return { kind: name, requestId: n(f.request_id), by: f.by };
    case "Deposited": {
      const from = f.from as { Account?: [string]; Contract?: [{ index: bigint; subindex: bigint }] };
      return { kind: name, from: from.Account?.[0] ?? contract(from.Contract![0]), amount: n(f.amount) };
    }
    case "Withdrawn":
      return { kind: name, to: f.to, amount: n(f.amount) };
    case "PolicySet":
      return { kind: name, policy: policy(f.policy as Record<string, string>) };
    case "PausedSet":
      return { kind: name, paused: f.paused };
    case "AgentSet":
      return { kind: name, agent: f.agent };
    case "ApproverSet":
      return { kind: name, approver: f.approver };
    case "RegistrySet":
      return { kind: name, registry: contract(f.registry as { index: bigint; subindex: bigint }) };
    case "Cancelled":
      return { kind: name, requestId: n(f.request_id), reason: tag(f.reason as Record<string, unknown>) };
    default:
      return {
        kind: name,
        owner: f.owner,
        agent: f.agent,
        approver: f.approver,
        registry: contract(f.registry as { index: bigint; subindex: bigint }),
        policy: policy(f.policy as Record<string, string>),
      };
  }
}

test("every event kind the guard logs reads exactly as its own types wrote it", () => {
  const kinds = new Set<string>();
  for (const v of vectors.events) {
    const got = decodeRecordEvent(types, v.hex);
    assert.deepEqual(got, expectedOf(v.json), v.case);
    kinds.add(got.kind);
  }
  assert.equal(kinds.size, 14, "one vector or more for each of the fourteen");
});

test("an event a byte too long or too short is refused, whatever its kind", () => {
  for (const v of vectors.events) {
    assert.throws(() => decodeRecordEvent(types, `${v.hex}00`), /expected \d+ bytes, got \d+/, v.case);
    assert.throws(() => decodeRecordEvent(types, v.hex.slice(0, -2)), undefined, v.case);
  }
  // A Deposited from an account, with a contract's size, and the reverse.
  const fromContract = vectors.events.find((v: { case: string }) => v.case === "Deposited, from a contract").hex as string;
  assert.throws(() => decodeRecordEvent(types, `${fromContract}${"00".repeat(16)}`), /Deposited: expected 26 bytes, got 42/);
  assert.throws(() => decodeRecordEvent(types, "0e"), undefined, "a tag past the last kind");
  assert.throws(() => decodeRecordEvent(types, "zz"), /not hex/);
});

// ---- What the agent asked ---------------------------------------------------

function payParam(agent: bigint, to: string, amount: bigint, reference = "00".repeat(32), expiresAtMs = 1_795_003_600_000n): string {
  const b = Buffer.alloc(89);
  b[0] = 8;
  b.writeBigUInt64LE(agent, 1);
  Buffer.from(AccountAddress.fromBase58(to).decodedAddress).copy(b, 9);
  b.writeBigUInt64LE(amount, 41);
  Buffer.from(reference, "hex").copy(b, 49);
  b.writeBigUInt64LE(expiresAtMs, 81);
  return b.toString("hex");
}

test("pay's parameter reads as the guard's own vectors write it, and nothing else does", () => {
  for (const v of vectors.parameters.filter((p: { entrypoint: string }) => p.entrypoint === "pay")) {
    const a = payAsked(v.hex);
    assert.ok(a !== null, v.case);
    assert.equal(a.payeeAgent, Buffer.from(v.json.payee_agent, "hex").readBigUInt64LE(), v.case);
    assert.equal(a.payTo, v.json.pay_to, v.case);
    assert.equal(a.amount, BigInt(v.json.amount), v.case);
    assert.equal(a.reference, Buffer.from(v.json.reference.map(Number)).toString("hex"), v.case);
    assert.equal(new Date(Number(a.expiresAtMs)).toISOString().slice(0, 19), String(v.json.expires_at).slice(0, 19), v.case);
  }
  const ok = payParam(5n, SELLER, 1n);
  assert.notEqual(payAsked(ok), null);
  assert.equal(payAsked(`${ok}00`), null, "a byte too many");
  assert.equal(payAsked(ok.slice(0, -2)), null, "a byte short");
  assert.equal(payAsked(`07${ok.slice(2)}`), null, "a token id that isn't 8 bytes");
  assert.equal(payAsked(ok.toUpperCase()), null, "not our hex");
});

// ---- Summaries into transactions ------------------------------------------

const energy = Energy.create(100n);
const hexEv = (hex: string) => ContractEvent.fromHexString(hex);
const HASH = "cd".repeat(32);

function summary(over: Record<string, unknown>): never {
  return {
    type: TransactionSummaryType.AccountTransaction,
    hash: TransactionHash.fromHexString(HASH),
    index: 3n,
    energyCost: energy,
    cost: 7n,
    sender: AccountAddress.fromBase58(AGENT),
    ...over,
  } as never;
}

function updatedEl(entrypoint: string, events: string[], over: Record<string, unknown> = {}) {
  return {
    tag: TransactionEventTag.Updated,
    address: GUARD_ADDR,
    instigator: { type: "AddressAccount", address: AccountAddress.fromBase58(AGENT) },
    amount: CcdAmount.zero(),
    contractVersion: 1,
    message: Parameter.fromHexString("0102"),
    receiveName: ReceiveName.fromString(`ccd_spend_guard.${entrypoint}`),
    events: events.map(hexEv),
    ...over,
  };
}

const BLOCK = { hash: "ee".repeat(32), height: 42n, timeMs: 1_795_000_000_000 };

test("a transaction's guard calls keep their events in order, with the guard's transfers", () => {
  const s = summary({
    transactionType: TransactionKindString.Update,
    sponsor: { sponsor: AccountAddress.fromBase58(STRANGER), cost: CcdAmount.fromMicroCcd(17n) },
    events: [
      { tag: TransactionEventTag.Interrupted, address: GUARD_ADDR, events: [hexEv("04aa")] },
      { tag: TransactionEventTag.Interrupted, address: ContractAddress.create(1n, 8n), events: [hexEv("ff")] },
      { tag: TransactionEventTag.Transferred, from: GUARD_ADDR, to: AccountAddress.fromBase58(SELLER), amount: CcdAmount.fromMicroCcd(5n) },
      { tag: TransactionEventTag.Transferred, from: ContractAddress.create(1n, 8n), to: AccountAddress.fromBase58(SELLER), amount: CcdAmount.fromMicroCcd(9n) },
      { tag: TransactionEventTag.Resumed, address: GUARD_ADDR, success: true },
      updatedEl("pay", ["02bb"]),
      updatedEl("deposit", ["05cc"], { amount: CcdAmount.fromMicroCcd(3n), instigator: { type: "AddressContract", address: ContractAddress.create(1n, 8n) } }),
    ],
  });
  const t = chainTxOf(s, BLOCK, GUARD);
  assert.equal(t.hash, HASH);
  assert.equal(t.block, BLOCK.hash);
  assert.equal(t.height, 42n);
  assert.equal(t.index, 3n);
  assert.equal(t.sender, AGENT);
  assert.equal(t.feePayer, STRANGER, "the sponsor pays");
  assert.equal(t.fee, 17n);
  assert.deepEqual(t.guard, {
    kind: "calls",
    calls: [
      { entrypoint: "pay", amount: 0n, instigator: AGENT, parameter: "0102", events: ["04aa", "02bb"], transfers: [{ to: SELLER, amount: 5n }] },
      { entrypoint: "deposit", amount: 3n, instigator: "<1,8>", parameter: "0102", events: ["05cc"], transfers: [] },
    ],
  });
  const unsponsored = chainTxOf(summary({ transactionType: TransactionKindString.Update, events: [updatedEl("pay", [])] }), BLOCK, GUARD);
  assert.equal(unsponsored.feePayer, AGENT);
  assert.equal(unsponsored.fee, 7n);
});

test("the guard's creation, its rejections, and transactions that aren't the guard's", () => {
  const init = chainTxOf(
    summary({
      transactionType: TransactionKindString.InitContract,
      contractInitialized: {
        tag: TransactionEventTag.ContractInitialized,
        address: GUARD_ADDR,
        amount: CcdAmount.fromMicroCcd(0n),
        initName: InitName.fromString("init_ccd_spend_guard"),
        events: ["0d11"],
        contractVersion: 1,
        ref: ModuleReference.fromHexString("aa".repeat(32)),
      },
    }),
    BLOCK,
    GUARD,
  );
  assert.deepEqual(init.guard, { kind: "calls", calls: [{ entrypoint: "init", amount: 0n, instigator: AGENT, parameter: "", events: ["0d11"], transfers: [] }] });
  const otherInit = summary({
    transactionType: TransactionKindString.InitContract,
    contractInitialized: { address: ContractAddress.create(9n, 0n), amount: CcdAmount.zero(), initName: InitName.fromString("init_x"), events: [] },
  });
  assert.deepEqual(chainTxOf(otherInit, BLOCK, GUARD).guard, { kind: "none" });
  const impostor = summary({
    transactionType: TransactionKindString.InitContract,
    contractInitialized: { address: GUARD_ADDR, amount: CcdAmount.zero(), initName: InitName.fromString("init_other"), events: [] },
  });
  assert.throws(() => chainTxOf(impostor, BLOCK, GUARD), /created the guard as init_other/);

  const rejectedBy = (contract: ContractAddress.Type) =>
    summary({
      transactionType: TransactionKindString.Failed,
      rejectReason: { tag: RejectReasonTag.RejectedReceive, contractAddress: contract, receiveName: ReceiveName.fromString("ccd_spend_guard.approve"), rejectReason: -14, parameter: Parameter.empty() },
    });
  assert.deepEqual(chainTxOf(rejectedBy(GUARD_ADDR), BLOCK, GUARD).guard, { kind: "rejected", entrypoint: "approve", code: -14 });
  assert.deepEqual(chainTxOf(rejectedBy(ContractAddress.create(13159n, 1n)), BLOCK, GUARD).guard, { kind: "none" });
  assert.deepEqual(chainTxOf(summary({ transactionType: TransactionKindString.Failed, rejectReason: { tag: RejectReasonTag.OutOfEnergy } }), BLOCK, GUARD).guard, { kind: "none" });
  assert.deepEqual(chainTxOf(summary({ transactionType: TransactionKindString.Failed, rejectReason: null }), BLOCK, GUARD).guard, { kind: "none" });
  assert.deepEqual(chainTxOf(summary({ transactionType: TransactionKindString.Transfer }), BLOCK, GUARD).guard, { kind: "none" });
  assert.deepEqual(chainTxOf(summary({ transactionType: TransactionKindString.Update, events: [updatedEl("pay", ["01"], { address: ContractAddress.create(1n, 0n) })] }), BLOCK, GUARD).guard, { kind: "none" });
});

test("a summary the record can't read in full is an error, not a gap", () => {
  const update = (events: unknown[]) => summary({ transactionType: TransactionKindString.Update, events });
  assert.throws(() => chainTxOf(update([null]), BLOCK, GUARD), /unknown to this SDK/);
  assert.throws(() => chainTxOf(update([{ tag: TransactionEventTag.Interrupted, address: GUARD_ADDR, events: [hexEv("04")] }]), BLOCK, GUARD), /outside any call/);
  assert.throws(
    () => chainTxOf(update([{ tag: TransactionEventTag.Transferred, from: GUARD_ADDR, to: AccountAddress.fromBase58(SELLER), amount: CcdAmount.fromMicroCcd(1n) }]), BLOCK, GUARD),
    /outside any call/,
  );
  assert.throws(() => chainTxOf(update([updatedEl("pay", [], { receiveName: ReceiveName.fromString("other.pay") })]), BLOCK, GUARD), /ran other.pay on the guard/);
  assert.throws(() => chainTxOf(summary({ type: TransactionSummaryType.UpdateTransaction }), BLOCK, GUARD), /not an account transaction/);
  const upgraded = (address: ContractAddress.Type) => ({ tag: TransactionEventTag.Upgraded, address, from: ModuleReference.fromHexString("aa".repeat(32)), to: ModuleReference.fromHexString("bb".repeat(32)) });
  assert.throws(() => chainTxOf(update([updatedEl("pay", []), upgraded(GUARD_ADDR)]), BLOCK, GUARD), /the guard's code changed/);
  assert.deepEqual(chainTxOf(update([upgraded(ContractAddress.create(1n, 0n))]), BLOCK, GUARD).guard, { kind: "none" }, "another contract's upgrade isn't the guard's");
});

// ---- A whole guard's history ------------------------------------------------

/** An event's bytes from its JSON, through the committed schema. */
function ev(json: unknown): string {
  return Parameter.toHexString(serializeTypeValue(json, Buffer.from(types)));
}
const POLICY = { per_payment_max: "100000000", daily_max: "120000000", approval_above: "2000000" };
const POLICY2 = { per_payment_max: "5000000", daily_max: "120000000", approval_above: "2000000" };
const agent1491 = Buffer.alloc(8);
agent1491.writeBigUInt64LE(1491n);
const AGENT_HEX = agent1491.toString("hex");
const paid = (id: number, amount: string, mode: "Autonomous" | "Approved", reference = Array(32).fill(0)) =>
  ev({ Paid: { request_id: id, payee_agent: AGENT_HEX, pay_to: SELLER, amount, reference, mode: { [mode]: [] } } });
const held = (id: number, amount: string) =>
  ev({ Held: { request_id: id, payee_agent: AGENT_HEX, pay_to: SELLER, amount, reason: { AboveThreshold: [] }, payload_hash: Array(32).fill(id) } });
const refused = (id: number, amount: string, reason: string) => ev({ Refused: { request_id: id, payee_agent: AGENT_HEX, pay_to: SELLER, amount, reason: { [reason]: [] } } });

let seq = 0;
function tx(sender: string, guard: ChainTx["guard"], over: Partial<ChainTx> = {}): ChainTx {
  seq += 1;
  return {
    hash: createHash("sha256").update(`tx ${seq}`).digest("hex"),
    block: createHash("sha256").update(`block ${seq}`).digest("hex"),
    height: BigInt(1000 + seq),
    index: 0n,
    timeMs: 1_795_000_000_000 + seq * 60_000,
    sender,
    feePayer: sender,
    fee: 1000n,
    guard,
    ...over,
  };
}
function calls(entrypoint: string, events: string[], over: Partial<GuardCall> = {}): ChainTx["guard"] {
  return { kind: "calls", calls: [{ entrypoint, amount: 0n, instigator: "", parameter: "", events, transfers: [], ...over }] };
}
const pay = (amount: bigint) => ({ parameter: payParam(1491n, SELLER, amount) });

function config(over: Partial<GuardConfig> = {}): GuardConfig {
  return {
    owner: OWNER,
    agent: AGENT,
    approver: APPROVER,
    registry: { index: 12802n, subindex: 0n },
    perPaymentMax: 5_000_000n,
    dailyMax: 120_000_000n,
    approvalAbove: 2_000_000n,
    paused: false,
    nextRequestId: 5n,
    pendingCount: 1n,
    windowSpent: 0n,
    ...over,
  };
}

/** A guard's whole life: created, funded, five requests (paid, held then
 * approved, held then rejected, refused, held and still waiting), a policy
 * change, a pause and its end, a withdrawal, one call the guard refused and
 * one of the owner's transactions that isn't the guard's. */
function world() {
  const txs = [
    tx(OWNER, calls("init", [ev({ Initialized: { owner: OWNER, agent: AGENT, approver: APPROVER, registry: { index: 12802, subindex: 0 }, policy: POLICY } })])),
    tx(OWNER, calls("deposit", [ev({ Deposited: { from: { Account: [OWNER] }, amount: "50000000" } })], { amount: 50_000_000n })),
    tx(AGENT, calls("pay", [paid(0, "500000", "Autonomous")], { ...pay(500_000n), transfers: [{ to: SELLER, amount: 500_000n }] }), { feePayer: STRANGER }),
    tx(AGENT, calls("pay", [held(1, "3000000")], pay(3_000_000n))),
    tx(APPROVER, calls("approve", [paid(1, "3000000", "Approved")], { transfers: [{ to: SELLER, amount: 3_000_000n }] })),
    tx(AGENT, calls("pay", [held(2, "2500000")], pay(2_500_000n))),
    tx(OWNER, calls("reject", [ev({ Rejected: { request_id: 2, by: OWNER } })])),
    tx(AGENT, calls("pay", [refused(3, "9000000", "AbovePerPaymentMax")], pay(9_000_000n))),
    tx(AGENT, calls("pay", [held(4, "4000000")], pay(4_000_000n))),
    tx(OWNER, calls("setPolicy", [ev({ PolicySet: { policy: POLICY2 } })])),
    tx(OWNER, calls("setPaused", [ev({ PausedSet: { paused: true } })])),
    tx(OWNER, calls("setPaused", [ev({ PausedSet: { paused: false } })])),
    tx(OWNER, calls("withdraw", [ev({ Withdrawn: { to: OWNER, amount: "1000000" } })], { transfers: [{ to: OWNER, amount: 1_000_000n }] })),
    tx(AGENT, { kind: "rejected", entrypoint: "pay", code: -9 }),
    tx(OWNER, { kind: "none" }),
  ];
  const input: RecordInput = {
    network: "ccd:4221332d34e1694168c2a0c0b3fd0f27",
    guard: GUARD,
    through: { block: "ff".repeat(32), height: 5000n, timeMs: 1_795_100_000_000 },
    types,
    txs,
    nonces: [
      { account: OWNER, nonce: 9n },
      { account: AGENT, nonce: 7n },
      { account: APPROVER, nonce: 2n },
    ],
    state: { config: config(), pending: [4n], balance: 45_500_000n },
    unread: [],
  };
  return input;
}

function failed(r: ReturnType<typeof buildRecord>): string[] {
  return r.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`);
}

test("a whole history replays to the guard's own state, and the record says it's complete", () => {
  const r = buildRecord(world());
  assert.deepEqual(failed(r), []);
  assert.equal(r.complete, true);
  assert.equal(r.format, RECORD_FORMAT);
  assert.equal(r.guard, "<13159,0>");
  assert.equal(r.entries.length, 13);
  assert.deepEqual(
    r.requests.map((q) => [q.id, q.decision, q.outcome?.kind ?? "waiting"]),
    [
      ["0", "paid", "Paid"],
      ["1", "held: AboveThreshold", "Paid"],
      ["2", "held: AboveThreshold", "Rejected"],
      ["3", "refused: AbovePerPaymentMax", "Refused"],
      ["4", "held: AboveThreshold", "waiting"],
    ],
  );
  assert.equal(r.requests[1].outcome?.detail, `3 CCD to ${SELLER}, approved`);
  assert.equal(r.requests[2].outcome?.detail, `by ${OWNER}`);
  assert.equal(r.requests[0].expires_at, "2026-11-18T12:06:40.000Z", "from the agent's own parameter");
  assert.deepEqual(r.totals, {
    deposited: "50000000",
    withdrawn: "1000000",
    paid_autonomous: "500000",
    paid_approved: "3000000",
    balance: "45500000",
    fees: [
      { account: OWNER, microccd: "7000" },
      { account: STRANGER, microccd: "1000" },
      { account: AGENT, microccd: "5000" },
      { account: APPROVER, microccd: "1000" },
    ],
  });
  assert.deepEqual(r.refused_calls, [{ time: r.refused_calls[0].time, tx: r.refused_calls[0].tx, sender: AGENT, call: "pay", error: "ExpiryTooFar" }]);
  assert.deepEqual(
    r.accounts.map((a) => [a.account, a.roles, a.transactions, a.sent]),
    [
      [OWNER, ["owner"], "8", "8"],
      [AGENT, ["agent"], "6", "6"],
      [APPROVER, ["approver"], "1", "1"],
    ],
  );
  const approve = r.entries.find((e) => e.call === "approve")!;
  assert.deepEqual(approve.roles, ["approver"]);
  assert.equal(approve.event.kind, "Paid");
  assert.equal(approve.event.amount, "3000000");
  assert.deepEqual(r.entries[0].roles, ["owner"]);
  assert.deepEqual(r.entries[0].event.policy, { perPaymentMax: "100000000", dailyMax: "120000000", approvalAbove: "2000000" });
});

test("a role's transaction the indexer left out makes the record incomplete", () => {
  const input = world();
  input.txs = input.txs.filter((t) => !(t.guard.kind === "calls" && t.guard.calls[0].entrypoint === "setPaused" && t.guard.calls[0].events[0] === ev({ PausedSet: { paused: true } })));
  input.txs = input.txs.filter((t) => !(t.guard.kind === "calls" && t.guard.calls[0].entrypoint === "setPaused"));
  // Both pause changes gone: the rules still end the same, so only the
  // nonce shows it.
  const r = buildRecord(input);
  assert.equal(r.complete, false);
  assert.deepEqual(failed(r), [`Every transaction the roles sent was read: ${OWNER} sent 8 transactions, and 6 were found`]);
});

test("a stranger's deposit or pruning that wasn't read shows in the guard's state", () => {
  const deposit = world();
  deposit.state.balance += 2_000_000n;
  const d = buildRecord(deposit);
  assert.deepEqual(failed(d), ["The balance is what came in less what went out: the guard holds 47.5 CCD, 2 CCD more than the record explains (an unread deposit?)"]);

  const pruned = world();
  pruned.state = { ...pruned.state, pending: [], config: config({ pendingCount: 0n }) };
  const p = buildRecord(pruned);
  assert.deepEqual(failed(p), ["What waits is what the record holds: held in the record but no longer waiting: 4 (an unread pruneExpired?)"]);

  // Read by hash, they make it whole again.
  const both = world();
  both.txs.push(
    tx(STRANGER, calls("deposit", [ev({ Deposited: { from: { Account: [STRANGER] } , amount: "2000000" } })], { amount: 2_000_000n })),
    tx(STRANGER, calls("pruneExpired", [ev({ Expired: { request_id: 4 } })])),
  );
  both.state = { config: config({ pendingCount: 0n }), pending: [], balance: 47_500_000n };
  const b = buildRecord(both);
  assert.deepEqual(failed(b), []);
  assert.deepEqual(b.entries.at(-1)!.roles, [], "a stranger holds no role");
  assert.equal(b.requests[4].outcome?.kind, "Expired");
});

test("the guard's state and the record must agree on every rule, the queue and the ids", () => {
  const cases: [Partial<GuardConfig>, RegExp][] = [
    [{ paused: true }, /another paused than/],
    [{ approver: OWNER }, /another approver than/],
    [{ registry: { index: 12802n, subindex: 1n } }, /another registry than/],
    [{ perPaymentMax: 100_000_000n }, /another policy than/],
    [{ owner: STRANGER }, /another owner than/],
    [{ agent: SELLER }, /another agent than/],
    [{ nextRequestId: 6n }, /handed out 6 request ids, and the record has 5/],
    [{ pendingCount: 2n }, /counts 2 waiting and lists 1/],
  ];
  for (const [over, why] of cases) {
    const input = world();
    input.state.config = config(over);
    const r = buildRecord(input);
    assert.equal(r.complete, false, String(why));
    assert.match(failed(r).join("; "), why);
  }
  const extra = world();
  extra.state.pending = [3n, 4n];
  extra.state.config = config({ pendingCount: 2n });
  assert.match(failed(buildRecord(extra)).join("; "), /waiting, but not held in the record: 3/);
});

test("money the events don't account for, or events the money doesn't, are found", () => {
  const noTransfer = world();
  const payTx = noTransfer.txs[2];
  noTransfer.txs[2] = { ...payTx, guard: calls("pay", [paid(0, "500000", "Autonomous")], pay(500_000n)) };
  assert.match(failed(buildRecord(noTransfer)).join("; "), /the guard sent 0 transfers, and its events name 1 that don't match/);

  const elsewhere = world();
  elsewhere.txs[2] = { ...payTx, guard: calls("pay", [paid(0, "500000", "Autonomous")], { ...pay(500_000n), transfers: [{ to: STRANGER, amount: 500_000n }] }) };
  assert.match(failed(buildRecord(elsewhere)).join("; "), /don't match/);

  const quiet = world();
  quiet.txs[1] = { ...quiet.txs[1], guard: calls("deposit", [ev({ Deposited: { from: { Account: [OWNER] }, amount: "49000000" } })], { amount: 50_000_000n }) };
  assert.match(failed(buildRecord(quiet)).join("; "), /50 CCD came in with deposit, and its events say 49 CCD/);
});

test("requests out of order, decided by the wrong call or the wrong account, or logged unlike the ask, are found", () => {
  const swap = (i: number, guard: ChainTx["guard"], sender?: string) => {
    const input = world();
    input.txs[i] = { ...input.txs[i], guard, ...(sender === undefined ? {} : { sender }) };
    return failed(buildRecord(input)).join("; ");
  };
  assert.match(swap(3, calls("pay", [held(7, "3000000")], pay(3_000_000n))), /Held about request 7, which isn't the next one \(1\)/);
  assert.match(swap(3, calls("pay", [held(1, "3000000")], pay(3_000_000n)), STRANGER), /request 1: asked by .*, not the agent/);
  assert.match(swap(3, calls("approve", [held(1, "3000000")])), /request 1: decided by approve, not pay/);
  assert.match(swap(3, calls("pay", [held(1, "3000000")], pay(3_000_001n))), /request 1: the guard logged other than the agent asked/);
  assert.match(swap(3, calls("pay", [held(1, "3000000")], { parameter: payParam(1491n, STRANGER, 3_000_000n) })), /request 1: the guard logged other than the agent asked/);
  assert.match(swap(3, calls("pay", [held(1, "3000000")], { parameter: payParam(1492n, SELLER, 3_000_000n) })), /request 1: the guard logged other than the agent asked/);
  assert.match(swap(3, calls("pay", [held(1, "3000000")], { parameter: "00" })), /request 1: its pay parameter doesn't read/);
  assert.match(swap(2, calls("pay", [paid(0, "500000", "Approved")], { ...pay(500_000n), transfers: [{ to: SELLER, amount: 500_000n }] })), /paid as approved without being held/);
  assert.match(swap(4, calls("approve", [paid(1, "3000000", "Autonomous")], { transfers: [{ to: SELLER, amount: 3_000_000n }] })), /paid without an approval after it was held/);
  assert.match(swap(4, calls("approve", [paid(1, "3000000", "Approved")], { transfers: [{ to: SELLER, amount: 3_000_000n }] }), AGENT), /not the approver's approve/);
  assert.match(swap(4, calls("approve", [paid(1, "2999999", "Approved")], { transfers: [{ to: SELLER, amount: 2_999_999n }] })), /request 1: paid other than it was held/);
  const paidTo = (to: string, agentHex: string) =>
    calls("approve", [ev({ Paid: { request_id: 1, payee_agent: agentHex, pay_to: to, amount: "3000000", reference: Array(32).fill(0), mode: { Approved: [] } } })], { transfers: [{ to, amount: 3_000_000n }] });
  assert.match(swap(4, paidTo(STRANGER, AGENT_HEX)), /request 1: paid other than it was held/);
  assert.match(swap(4, paidTo(SELLER, "d405000000000000")), /request 1: paid other than it was held/);
  assert.match(swap(6, calls("reject", [ev({ Rejected: { request_id: 0, by: OWNER } })])), /Rejected about request 0, which had already ended/);
  const toAgent = world();
  toAgent.txs[2] = {
    ...toAgent.txs[2],
    guard: calls("pay", [ev({ Paid: { request_id: 0, payee_agent: AGENT_HEX, pay_to: AGENT, amount: "500000", reference: Array(32).fill(0), mode: { Autonomous: [] } } })], {
      parameter: payParam(1491n, AGENT, 500_000n),
      transfers: [{ to: AGENT, amount: 500_000n }],
    }),
  };
  assert.match(failed(buildRecord(toAgent)).join("; "), /request 0: paid to the agent's own account/);
});

test("the record starts at the guard's creation, exactly once", () => {
  const none = world();
  none.txs = none.txs.slice(1);
  none.nonces = none.nonces.map((n) => n);
  assert.match(failed(buildRecord(none)).join("; "), /the guard's creation wasn't found/);
  const twice = world();
  twice.txs.push(tx(OWNER, twice.txs[0].guard));
  assert.match(failed(buildRecord(twice)).join("; "), /Initialized 2 times/);
  const byOther = world();
  byOther.txs[0] = { ...byOther.txs[0], sender: STRANGER };
  assert.match(failed(buildRecord(byOther)).join("; "), /names .* as its owner, and .* created it/);
  const late = world();
  late.txs[0] = { ...late.txs[0], height: 99_999n };
  assert.match(failed(buildRecord(late)).join("; "), /Initialized logged by init, after 12 events/);
  const elsewhere = world();
  elsewhere.txs[0] = { ...elsewhere.txs[0], guard: { ...elsewhere.txs[0].guard, calls: [{ ...(elsewhere.txs[0].guard as { calls: GuardCall[] }).calls[0], entrypoint: "deposit" }] } as ChainTx["guard"] };
  assert.match(failed(buildRecord(elsewhere)).join("; "), /Initialized logged by deposit, after 0 events/);
});

test("an alias is the same account, sorting is by block and place, and a hash read twice counts once", () => {
  const input = world();
  const reject = input.txs[6];
  input.txs[6] = { ...reject, sender: OWNER_ALIAS };
  input.txs.push({ ...input.txs[3] });
  input.txs.reverse();
  const r = buildRecord(input);
  assert.deepEqual(failed(r), []);
  const e = r.entries.find((x) => x.call === "reject")!;
  assert.equal(e.sender, OWNER);
  assert.equal(e.sent_as, OWNER_ALIAS);
  assert.deepEqual(e.roles, ["owner"]);
  assert.equal(r.entries.find((x) => x.call === "deposit")!.sent_as, null);
  assert.equal(accountKey(OWNER), accountKey(OWNER_ALIAS));
  assert.notEqual(accountKey(OWNER), accountKey(AGENT));
  // Two in one block: the place decides.
  const same = world();
  same.txs[3] = { ...same.txs[3], height: same.txs[2].height, index: 1n };
  same.txs[2] = { ...same.txs[2], index: 0n };
  [same.txs[2], same.txs[3]] = [same.txs[3], same.txs[2]];
  assert.deepEqual(failed(buildRecord(same)), []);
});

test("an event that doesn't read, a role without a nonce and a listed hash the node lacks are all found", () => {
  const bad = world();
  bad.txs[7] = { ...bad.txs[7], guard: calls("pay", [`${refused(3, "9000000", "AbovePerPaymentMax")}00`], pay(9_000_000n)) };
  const r = buildRecord(bad);
  assert.match(failed(r).join("; "), /Every event reads: .*: an event that doesn't read \(Refused: expected 59 bytes, got 60\)/);
  assert.equal(r.entries.length, 12, "the rest is still there");

  const noNonce = world();
  noNonce.nonces = noNonce.nonces.slice(0, 2);
  assert.match(failed(buildRecord(noNonce)).join("; "), new RegExp(`no nonce for ${APPROVER}`));

  const lacking = world();
  lacking.unread = [
    { hash: "aa".repeat(32), why: "later" },
    { hash: "bb".repeat(32), why: "the node doesn't know it" },
  ];
  assert.deepEqual(failed(buildRecord(lacking)), [`Every transaction listed is on the node: ${"bb".repeat(32)}: the node doesn't know it`]);
  const later = world();
  later.unread = [{ hash: "aa".repeat(32), why: "later" }];
  assert.deepEqual(failed(buildRecord(later)), []);
});

test("a change of agent or approver brings the new account into the record and its nonce check", () => {
  const input = world();
  const NEW_AGENT = acct(0x66);
  input.txs.push(
    tx(OWNER, calls("setAgent", [ev({ AgentSet: { agent: NEW_AGENT } }), ev({ Cancelled: { request_id: 4, reason: { AgentChanged: [] } } })])),
    tx(NEW_AGENT, calls("pay", [paid(5, "100000", "Autonomous")], { parameter: payParam(1491n, SELLER, 100_000n), transfers: [{ to: SELLER, amount: 100_000n }] })),
    tx(AGENT, { kind: "rejected", entrypoint: "pay", code: -3 }),
  );
  input.nonces = [
    { account: OWNER, nonce: 10n },
    { account: AGENT, nonce: 8n },
    { account: APPROVER, nonce: 2n },
    { account: NEW_AGENT, nonce: 2n },
  ];
  input.state = { config: config({ agent: NEW_AGENT, nextRequestId: 6n, pendingCount: 0n }), pending: [], balance: 45_400_000n };
  const r = buildRecord(input);
  assert.deepEqual(failed(r), []);
  assert.equal(r.requests[4].outcome?.kind, "Cancelled");
  assert.equal(r.requests[4].outcome?.detail, "AgentChanged");
  assert.deepEqual(r.accounts.at(-1), { account: NEW_AGENT, roles: ["agent"], transactions: "1", sent: "1" });
  assert.equal(r.refused_calls.at(-1)?.error, "NotAgent", "the old key's pay is refused");
  // The old agent asking after the change is found.
  const old = world();
  old.txs.push(tx(OWNER, calls("setAgent", [ev({ AgentSet: { agent: NEW_AGENT } }), ev({ Cancelled: { request_id: 4, reason: { AgentChanged: [] } } })])), tx(AGENT, calls("pay", [paid(5, "100000", "Autonomous")], { parameter: payParam(1491n, SELLER, 100_000n), transfers: [{ to: SELLER, amount: 100_000n }] })));
  old.nonces = [{ account: OWNER, nonce: 10n }, { account: AGENT, nonce: 8n }, { account: APPROVER, nonce: 2n }, { account: NEW_AGENT, nonce: 1n }];
  old.state = { config: config({ agent: NEW_AGENT, nextRequestId: 6n, pendingCount: 0n }), pending: [], balance: 45_400_000n };
  assert.match(failed(buildRecord(old)).join("; "), /request 5: asked by .*, not the agent/);
  const approver = world();
  approver.txs.push(tx(OWNER, calls("setApprover", [ev({ ApproverSet: { approver: STRANGER } })])), tx(OWNER, calls("setRegistry", [ev({ RegistrySet: { registry: { index: 12802, subindex: 0 } } }), ev({ Cancelled: { request_id: 4, reason: { RegistryChanged: [] } } })])));
  approver.nonces.push({ account: STRANGER, nonce: 1n });
  approver.nonces[0] = { account: OWNER, nonce: 11n };
  approver.state = { config: config({ approver: STRANGER, pendingCount: 0n }), pending: [], balance: 45_500_000n };
  const a = buildRecord(approver);
  assert.deepEqual(failed(a), []);
  assert.equal(a.requests[4].outcome?.detail, "RegistryChanged");
  assert.deepEqual(a.accounts.at(-1), { account: STRANGER, roles: ["approver"], transactions: "0", sent: "0" }, "the new approver joins the nonce check");
  // The new approver's approval, left out by the indexer, is found.
  const gone = world();
  gone.txs.push(tx(OWNER, calls("setApprover", [ev({ ApproverSet: { approver: STRANGER } })])));
  gone.nonces[0] = { account: OWNER, nonce: 10n };
  gone.nonces.push({ account: STRANGER, nonce: 2n });
  gone.state = { ...gone.state, config: config({ approver: STRANGER }) };
  assert.deepEqual(failed(buildRecord(gone)), [`Every transaction the roles sent was read: ${STRANGER} sent 1 transactions, and 0 were found`]);
});

// ---- For a person ----------------------------------------------------------

test("the Markdown view says whether it's complete, links each transaction, and is plain ASCII", () => {
  const r = buildRecord(world());
  const md = renderRecord(r, "https://ccdexplorer.io/testnet");
  assert.match(md, /^# Record of guard <13159,0>\n/);
  assert.match(md, /\*\*Complete:\*\* every check below passed\./);
  assert.match(md, new RegExp(`\\[\`${r.entries[0].tx.slice(0, 8)}\\.\\.\\.\`\\]\\(https://ccdexplorer\\.io/testnet/transaction/${r.entries[0].tx}\\)`));
  assert.match(md, /\| 4 \| .* \| held: AboveThreshold \| waiting, past its expiry: anyone may prune it \|/);
  assert.match(md, /## Calls the guard refused to run/);
  assert.match(md, /\| pay \| ExpiryTooFar \|/);
  assert.match(md, /Deposited 50 CCD; withdrawn 1 CCD; paid on its own 0.5 CCD, after approval 3 CCD; held now 45.5 CCD\./);
  assert.ok(/^[\x20-\x7e\n]*$/.test(md), "nothing but printable ASCII");
  const bare = renderRecord(r);
  assert.ok(!bare.includes("https://"), "no links without an explorer");
  const incomplete = world();
  incomplete.state.balance += 1n;
  const mdi = renderRecord(buildRecord(incomplete));
  assert.match(mdi, /\*\*Incomplete:\*\*/);
  assert.match(mdi, /\| The balance is what came in less what went out \| \*\*failed\*\* \|/);
  const listed = world();
  listed.unread = [{ hash: "aa".repeat(32), why: "later" }];
  assert.match(renderRecord(buildRecord(listed)), /## Listed but not read\n\n- `a{64}`: later/);
  // A cell can't break the table, even if a value ever held a `|`.
  const odd = buildRecord(world());
  odd.checks[0] = { name: "a | b", ok: true, detail: "c‮d" };
  const mdo = renderRecord(odd);
  assert.match(mdo, /\| a \\\| b \| ok \| c\\u202ed \|/);
});

// ---- The wallet-proxy ------------------------------------------------------

function page(items: { id: number; hash?: string; origin?: string }[]) {
  return {
    count: items.length,
    limit: 1000,
    order: "ascending",
    transactions: items.map((i) => ({ id: i.id, transactionHash: i.hash ?? createHash("sha256").update(String(i.id)).digest("hex"), origin: { type: i.origin ?? "self" } })),
  };
}

test("the wallet-proxy's pages are followed, and only what the account sent is kept", async () => {
  const urls: string[] = [];
  const first = Array.from({ length: 1000 }, (_, i) => ({ id: i + 1, origin: i % 2 === 0 ? "self" : "account" }));
  const second = [{ id: 1001 }, { id: 1003, origin: "reward" }];
  const source = walletProxySource("https://proxy.test", async (url) => {
    urls.push(url);
    return urls.length === 1 ? page(first) : page(second);
  });
  const hashes = await source.sentBy(OWNER);
  assert.equal(hashes.length, 501);
  assert.equal(hashes[0], createHash("sha256").update("1").digest("hex"));
  assert.equal(hashes.at(-1), createHash("sha256").update("1001").digest("hex"));
  assert.deepEqual(urls, [`https://proxy.test/v1/accTransactions/${OWNER}?limit=1000&order=ascending`, `https://proxy.test/v1/accTransactions/${OWNER}?limit=1000&order=ascending&from=1000`]);
});

test("a wallet-proxy answer of another shape stops the record", async () => {
  const of = (body: unknown) => walletProxySource("https://p.test", async () => body).sentBy(OWNER);
  await assert.rejects(of([]), /expected an object/);
  await assert.rejects(of({ transactions: "no" }), /no list of transactions/);
  await assert.rejects(of({ transactions: Array(1001).fill({}) }), /no list of transactions/);
  await assert.rejects(of(page([{ id: 2 }, { id: 2 }])), /ids don't go up/);
  await assert.rejects(of(page([{ id: 1.5 }])), /ids don't go up/);
  await assert.rejects(of(page([{ id: 1, hash: "AB".repeat(32) }])), /without a hash/);
  await assert.rejects(of({ transactions: [{ id: 1, transactionHash: "ab".repeat(32) }] }), /origin: expected an object/);
  await assert.rejects(walletProxySource("https://p.test", async () => page([])).sentBy("not an address"), /account/);
  let n = 0;
  let pages = 0;
  const endless = walletProxySource("https://p.test", async () => {
    pages += 1;
    return page(Array.from({ length: 1000 }, () => ({ id: ++n })));
  });
  await assert.rejects(endless.sentBy(OWNER), /more than 100000 transactions/);
  assert.equal(pages, 100, "it stops at the hundredth full page");
});

test("the wallet-proxy's answer is read with a cap that holds while reading", async () => {
  const seen: { url: string; init: RequestInit | undefined }[] = [];
  const respond = (body: BodyInit | null, init: ResponseInit = {}) => (async (url: string | URL | Request, i?: RequestInit) => {
    seen.push({ url: String(url), init: i });
    return new Response(body, init);
  }) as typeof fetch;
  assert.deepEqual(await httpGetJson(respond('{"a":1}'))("https://p.test/x"), { a: 1 });
  assert.equal(seen[0].url, "https://p.test/x");
  assert.equal(seen[0].init?.redirect, "error");
  assert.ok(seen[0].init?.signal instanceof AbortSignal);
  await assert.rejects(httpGetJson(respond("{}", { status: 404 }))("https://p.test/x"), /answered 404/);
  await assert.rejects(httpGetJson(respond("{}", { headers: { "content-length": "101" } }), 100)("https://p.test/x"), /too long/);
  await assert.rejects(httpGetJson(respond(null))("https://p.test/x"), /no body/);
  // No length given, and far more than the cap: stopped while reading,
  // after the chunk that passes it.
  let pulled = 0;
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1;
      if (pulled > 1000) {
        controller.close();
        return;
      }
      controller.enqueue(new Uint8Array(40).fill(0x20));
    },
  });
  await assert.rejects(httpGetJson(respond(endless), 100)("https://p.test/x"), /too long/);
  assert.ok(pulled <= 4, `read ${pulled} chunks`);
  assert.deepEqual(await httpGetJson(respond(" ".repeat(98) + "{}"), 100)("https://p.test/x"), {}, "exactly the cap is fine");
  await assert.rejects(httpGetJson(respond(" ".repeat(99) + "{}"), 100)("https://p.test/x"), /too long/);
});

// ---- Collecting -------------------------------------------------------------

function mockNode(txs: ChainTx[], over: Partial<RecordNode> = {}, state = { config: config(), pending: [4n], balance: 45_500_000n }, nonces = new Map<string, bigint>()) {
  const byHash = new Map(txs.map((t) => [t.hash, t]));
  const viewBytes = (c: GuardConfig) => {
    const b = Buffer.alloc(32 * 3 + 16 + 24 + 1 + 8 + 4 + 8);
    let o = 0;
    for (const a of [c.owner, c.agent, c.approver]) {
      Buffer.from(AccountAddress.fromBase58(a).decodedAddress).copy(b, o);
      o += 32;
    }
    b.writeBigUInt64LE(c.registry.index, o);
    b.writeBigUInt64LE(c.registry.subindex, o + 8);
    o += 16;
    for (const v of [c.perPaymentMax, c.dailyMax, c.approvalAbove]) {
      b.writeBigUInt64LE(v, o);
      o += 8;
    }
    b[o] = c.paused ? 1 : 0;
    o += 1;
    b.writeBigUInt64LE(c.nextRequestId, o);
    o += 8;
    b.writeUInt32LE(Number(c.pendingCount), o);
    o += 4;
    b.writeBigUInt64LE(c.windowSpent, o);
    return b;
  };
  const pendingBytes = (ids: bigint[]) => {
    const b = Buffer.alloc(4 + 8 * ids.length);
    b.writeUInt32LE(ids.length, 0);
    ids.forEach((id, i) => b.writeBigUInt64LE(id, 4 + 8 * i));
    return b;
  };
  const asked: string[] = [];
  const node: RecordNode = {
    genesisHex: async () => "4221332d34e1694168c2a0c0b3fd0f27" + "00".repeat(16),
    lastFinal: async () => ({ block: "ff".repeat(32), height: 5000n, timeMs: 1_795_100_000_000 }),
    instance: async (block) => {
      asked.push(`instance ${block.slice(0, 4)}`);
      return { owner: OWNER, balance: state.balance };
    },
    guardAt: (block): GuardNode => ({
      async invoke(entrypoint) {
        asked.push(`${entrypoint} ${block.slice(0, 4)}`);
        return { kind: "ok", returnValue: entrypoint === "view" ? viewBytes(state.config) : pendingBytes(state.pending) };
      },
      chainTimeMs: async () => 0,
      accountMicroCcd: async () => 0n,
    }),
    nonceAt: async (account, block) => {
      asked.push(`nonce ${block.slice(0, 4)}`);
      const want = nonces.get(accountKey(account));
      return want ?? 1n + BigInt(txs.filter((t) => accountKey(t.sender) === accountKey(account) && t.height <= 5000n).length);
    },
    tx: async (hash) => byHash.get(hash) ?? "absent",
    ...over,
  };
  return { node, asked };
}

function sourceOf(txs: ChainTx[], extra: Record<string, string[]> = {}) {
  const asked: string[] = [];
  return {
    asked,
    source: {
      async sentBy(account: string) {
        asked.push(account);
        return [...txs.filter((t) => accountKey(t.sender) === accountKey(account)).map((t) => t.hash), ...(extra[account] ?? [])];
      },
    },
  };
}

test("the collection follows every role from the owner, reads each hash once, and reads the state at the same block", async () => {
  const { txs } = world();
  const { node, asked } = mockNode(txs);
  const s = sourceOf(txs);
  const r = await collectRecord({ node, source: s.source, schema, guard: GUARD });
  assert.deepEqual(failed(r), []);
  assert.equal(r.network, "ccd:4221332d34e1694168c2a0c0b3fd0f27");
  assert.deepEqual(s.asked, [OWNER, AGENT, APPROVER], "the owner first, then the roles its creation names");
  assert.ok(asked.every((a) => a.endsWith(" ffff")), "everything at the last block");
  assert.deepEqual(asked.filter((a) => a.startsWith("view") || a.startsWith("pendingIds")), ["view ffff", "pendingIds ffff"]);
});

test("the collection marks what comes later or isn't on the node, and reads extra hashes first", async () => {
  const { txs } = world();
  const later = tx(OWNER, calls("setPaused", [ev({ PausedSet: { paused: true } })]), { height: 6000n });
  const stranger = tx(STRANGER, calls("deposit", [ev({ Deposited: { from: { Account: [STRANGER] }, amount: "2000000" } })], { amount: 2_000_000n }));
  const all = [...txs, later, stranger];
  const { node } = mockNode(all, {}, { config: config(), pending: [4n], balance: 47_500_000n }, new Map([[accountKey(OWNER), 9n]]));
  const s = sourceOf(txs, { [OWNER]: [later.hash, "99".repeat(32)] });
  const without = await collectRecord({ node, source: s.source, schema, guard: GUARD });
  assert.deepEqual(without.unread, [
    { hash: later.hash, why: "later" },
    { hash: "99".repeat(32), why: "the node doesn't know it" },
  ]);
  assert.match(failed(without).join("; "), /2 CCD more than the record explains/);
  const withIt = await collectRecord({ node, source: sourceOf(txs, { [OWNER]: [later.hash] }).source, schema, guard: GUARD, extra: [stranger.hash] });
  assert.deepEqual(failed(withIt), []);
  assert.equal(withIt.entries.filter((e) => e.call === "deposit").length, 2);
  const pending = mockNode(txs, { tx: async (h) => (h === txs[0].hash ? "pending" : (txs.find((t) => t.hash === h) ?? "absent")) });
  const p = await collectRecord({ node: pending.node, source: sourceOf(txs).source, schema, guard: GUARD });
  assert.deepEqual(p.unread, [{ hash: txs[0].hash, why: "not final yet" }]);
  assert.equal(p.complete, false);
});

test("the collection follows a new agent's history, and stops past the account limit", async () => {
  const input = world();
  const NEW_AGENT = acct(0x66);
  const set = tx(OWNER, calls("setAgent", [ev({ AgentSet: { agent: NEW_AGENT } }), ev({ Cancelled: { request_id: 4, reason: { AgentChanged: [] } } })]));
  const newPay = tx(NEW_AGENT, calls("pay", [paid(5, "100000", "Autonomous")], { parameter: payParam(1491n, SELLER, 100_000n), transfers: [{ to: SELLER, amount: 100_000n }] }));
  // Then back to the first agent, at another of its addresses: the same
  // account, so its history isn't asked for again.
  const AGENT_ALIAS = AccountAddress.fromBuffer(Uint8Array.from([...new Uint8Array(29).fill(0x22), 0, 0, 9])).address;
  const back = tx(OWNER, calls("setAgent", [ev({ AgentSet: { agent: AGENT_ALIAS } })]));
  const all = [...input.txs, set, newPay, back];
  const { node } = mockNode(all, {}, { config: config({ agent: AGENT_ALIAS, nextRequestId: 6n, pendingCount: 0n }), pending: [], balance: 45_400_000n });
  const s = sourceOf(all);
  const r = await collectRecord({ node, source: s.source, schema, guard: GUARD });
  assert.deepEqual(failed(r), []);
  assert.deepEqual(s.asked, [OWNER, AGENT, APPROVER, NEW_AGENT]);
  // An owner that sets a new agent again and again: each one another
  // account in its first 29 bytes, not an alias.
  const many = Array.from({ length: MAX_ACCOUNTS + 1 }, (_, i) => tx(OWNER, calls("setAgent", [ev({ AgentSet: { agent: AccountAddress.fromBuffer(Uint8Array.from([i, ...new Uint8Array(31).fill(7)])).address } })])));
  const m = mockNode([...input.txs, ...many]);
  await assert.rejects(collectRecord({ node: m.node, source: sourceOf([...input.txs, ...many]).source, schema, guard: GUARD }), /more than 64 accounts/);
});

// ---- The gRPC adapter ------------------------------------------------------

test("the gRPC adapter reads a finalized transaction with its block, and nothing else as final", async () => {
  const blockHash = BlockHash.fromHexString("ee".repeat(32));
  const s = summary({ transactionType: TransactionKindString.Update, events: [updatedEl("pay", ["01"])] });
  const seen: string[] = [];
  const client = {
    getConsensusStatus: async () => ({ genesisBlock: BlockHash.fromHexString("42".repeat(32)) }) as never,
    getBlockInfo: async (b?: BlockHash.Type) => {
      seen.push(b === undefined ? "last" : BlockHash.toHexString(b).slice(0, 4));
      return { blockHash: b ?? BlockHash.fromHexString("ab".repeat(32)), blockHeight: 42n, blockSlotTime: new Date(1_795_000_000_000) } as never;
    },
    getInstanceInfo: async (_c: ContractAddress.Type, b?: BlockHash.Type) => {
      seen.push(`instance ${BlockHash.toHexString(b!).slice(0, 4)}`);
      return { name: InitName.fromString("init_ccd_spend_guard"), owner: AccountAddress.fromBase58(OWNER), amount: CcdAmount.fromMicroCcd(5n) } as never;
    },
    invokeContract: async (ctx: { method: ReceiveName.Type }, b?: BlockHash.Type) => {
      seen.push(`${ReceiveName.toString(ctx.method)} ${BlockHash.toHexString(b!).slice(0, 4)}`);
      return { tag: "success", usedEnergy: energy, events: [], returnValue: ReturnValue.fromHexString("00000000") } as never;
    },
    getAccountInfo: async (_a: AccountAddress.Type, b?: BlockHash.Type) => {
      seen.push(`account ${BlockHash.toHexString(b!).slice(0, 4)}`);
      return { accountNonce: SequenceNumber.create(15n) } as never;
    },
    getBlockItemStatus: async (h: TransactionHash.Type) => {
      const hex = TransactionHash.toHexString(h);
      if (hex === "00".repeat(32)) throw Object.assign(new Error("not found"), { code: "NOT_FOUND" });
      if (hex === "01".repeat(32)) return { status: TransactionStatusEnum.Committed } as never;
      if (hex === "02".repeat(32)) throw new Error("the node is down");
      if (hex === "03".repeat(32)) return { status: TransactionStatusEnum.Finalized, outcome: { blockHash, summary: null } } as never;
      return { status: TransactionStatusEnum.Finalized, outcome: { blockHash, summary: s } } as never;
    },
  };
  const node = grpcRecordNode(client as never, GUARD);
  assert.equal(await node.genesisHex(), "42".repeat(32));
  assert.deepEqual(await node.lastFinal(), { block: "ab".repeat(32), height: 42n, timeMs: 1_795_000_000_000 });
  const t = await node.tx(HASH);
  assert.ok(typeof t === "object");
  assert.equal(t.block, "ee".repeat(32));
  assert.equal(t.height, 42n);
  assert.equal(await node.tx("00".repeat(32)), "absent");
  assert.equal(await node.tx("01".repeat(32)), "pending");
  await assert.rejects(node.tx("02".repeat(32)), /the node is down/);
  await assert.rejects(node.tx("03".repeat(32)), /a summary unknown to this SDK/);
  await assert.rejects(node.tx("04".repeat(32)), /answered for another transaction/);
  assert.deepEqual(await node.instance("cc".repeat(32)), { owner: OWNER, balance: 5n });
  assert.equal(await node.nonceAt(OWNER, "cc".repeat(32)), 15n);
  assert.deepEqual(await node.guardAt("cc".repeat(32)).invoke("pendingIds", new Uint8Array()), { kind: "ok", returnValue: Uint8Array.from([0, 0, 0, 0]) });
  assert.deepEqual(seen.filter((x) => x.endsWith("cccc")), ["instance cccc", "account cccc", "ccd_spend_guard.pendingIds cccc"]);
  const notGuard = grpcRecordNode({ ...client, getInstanceInfo: async () => ({ name: InitName.fromString("init_other"), owner: AccountAddress.fromBase58(OWNER), amount: CcdAmount.zero() }) } as never, GUARD);
  await assert.rejects(notGuard.instance("cc".repeat(32)), /is not a guard: init_other/);
  const noNonce = grpcRecordNode({ ...client, getAccountInfo: async () => ({}) } as never, GUARD);
  await assert.rejects(noNonce.nonceAt(OWNER, "cc".repeat(32)), /not a nonce/);
  const zero = grpcRecordNode({ ...client, getAccountInfo: async () => ({ accountNonce: { value: 0n } }) } as never, GUARD);
  await assert.rejects(zero.nonceAt(OWNER, "cc".repeat(32)), /not a nonce/);
  const badTime = grpcRecordNode({ ...client, getBlockInfo: async () => ({ blockHash, blockHeight: 1n, blockSlotTime: new Date(Number.NaN) }) } as never, GUARD);
  await assert.rejects(badTime.lastFinal(), /not a time/);
});
