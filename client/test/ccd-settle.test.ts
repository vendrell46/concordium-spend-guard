// Our facilitator's x402 `/verify` and `/settle` by transaction hash,
// against finalized summaries built with the SDK's own constructors and
// events written byte by byte from the guard's layout (the vectors pin it).
// No node, no account, no funds.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  AccountAddress,
  CcdAmount,
  ContractAddress,
  ContractEvent,
  Energy,
  Parameter,
  ReceiveName,
  TransactionEventTag,
  TransactionHash,
  TransactionKindString,
  TransactionSummaryType,
} from "@concordium/web-sdk";

import { loadSchema } from "../src/ccd-guard.ts";
import { eventType } from "../src/ccd-pay.ts";
import type { ItemStatus } from "../src/ccd-send.ts";
import { type SettleDeps, fileStore, guardPaymentOf, memoryStore, settlePayment, verifyPayment } from "../src/ccd-settle.ts";
import { MAINNET, TESTNET, challengeReference } from "../src/ccd-x402.ts";

const AGENT = "3Cn4s3SJMEXMTroMva4pEM5WGER1CVKtj1nk6ypKwg7AJV6JqA";
const SELLER = "35G83kEaPTNk9DkdkbXtGyRiBvZpxAbqgYSzdLMfJLkKwHU7TE";
const OTHER = "3LJ1gLe2K1fxnVr66YbkBijJLYGBSp3wmV8VadGzb1TzcXNtAV";
const SPONSOR = AccountAddress.fromBuffer(Buffer.alloc(32, 9)).address;
const GUARD = { index: 1n, subindex: 7n };
const GUARD_ADDR = ContractAddress.create(1n, 7n);
const REGISTRY_ADDR = ContractAddress.create(12802n, 0n);
const HASH = "c3".repeat(32);
const types = eventType(loadSchema());

const vectors = JSON.parse(readFileSync(new URL("../../concordium/vectors/client.json", import.meta.url), "utf8")) as {
  events: { case: string; hex: string }[];
};
const vector = (c: string) => vectors.events.find((v) => v.case === c)!.hex;

const RESOURCE = { url: "https://api.example.test/report", description: "A report", mimeType: "application/json" };
const REQ = {
  scheme: "exact",
  network: TESTNET,
  asset: "CCD",
  amount: "1500000",
  payTo: SELLER,
  maxTimeoutSeconds: 60,
  extra: { agentRegistry: "<12802,0>", agentTokenId: "5", feePayer: SPONSOR },
};
const REFERENCE = Buffer.from(challengeReference(2, RESOURCE, REQ)).toString("hex");

function u64(n: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
}

/** A `Paid` event as the guard logs it: tag, request id, token id (length
 * byte and 8 bytes), pay_to, amount, reference, mode. */
function paid(over: { id?: bigint; agent?: bigint; to?: string; amount?: bigint; reference?: string; mode?: number } = {}): string {
  return Buffer.concat([
    Buffer.from([2]),
    u64(over.id ?? 258n),
    Buffer.from([8]),
    u64(over.agent ?? 5n),
    Buffer.from(AccountAddress.fromBase58(over.to ?? SELLER).decodedAddress),
    u64(over.amount ?? 1_500_000n),
    Buffer.from(over.reference ?? REFERENCE, "hex"),
    Buffer.from([over.mode ?? 0]),
  ]).toString("hex");
}
const expired = (id: bigint) => Buffer.concat([Buffer.from([3]), u64(id)]).toString("hex");

function updated(address: ContractAddress.Type, name: string, events: string[] = [], amount = 0n) {
  return {
    tag: TransactionEventTag.Updated,
    address,
    instigator: { type: "AddressAccount", address: AccountAddress.fromBase58(AGENT) },
    amount: CcdAmount.fromMicroCcd(amount),
    contractVersion: 1,
    message: Parameter.empty(),
    receiveName: ReceiveName.fromString(name),
    events: events.map((e) => ContractEvent.fromHexString(e)),
  };
}
const transferred = (to = SELLER, amount = 1_500_000n, from = GUARD_ADDR) => ({
  tag: TransactionEventTag.Transferred,
  from,
  to: AccountAddress.fromBase58(to),
  amount: CcdAmount.fromMicroCcd(amount),
});

/** A paying `pay` (or `approve`) as the chain reports it: the registry
 * call, the transfer, then the guard's own element with what it logged
 * after its last call. `before` is logged before the registry call. */
function paying(o: { entrypoint?: string; events?: string[]; before?: string[]; transfers?: unknown[]; extra?: unknown[]; into?: bigint } = {}) {
  const entrypoint = o.entrypoint ?? "pay";
  return {
    type: TransactionSummaryType.AccountTransaction,
    hash: TransactionHash.fromHexString(HASH),
    index: 0n,
    energyCost: Energy.create(1800n),
    cost: 1n,
    sender: AccountAddress.fromBase58(AGENT),
    transactionType: TransactionKindString.Update,
    events: [
      { tag: TransactionEventTag.Interrupted, address: GUARD_ADDR, events: (o.before ?? []).map((e) => ContractEvent.fromHexString(e)) },
      updated(REGISTRY_ADDR, "cis8004.agentOf"),
      { tag: TransactionEventTag.Resumed, address: GUARD_ADDR, success: true },
      { tag: TransactionEventTag.Interrupted, address: GUARD_ADDR, events: [] },
      ...(o.transfers ?? [transferred()]),
      { tag: TransactionEventTag.Resumed, address: GUARD_ADDR, success: true },
      ...(o.extra ?? []),
      updated(GUARD_ADDR, `ccd_spend_guard.${entrypoint}`, o.events ?? [paid({ mode: entrypoint === "approve" ? 1 : 0 })], o.into ?? 0n),
    ],
  } as never;
}

function deps(status: ItemStatus | (() => Promise<ItemStatus>), over: Partial<SettleDeps> = {}): SettleDeps & { looks: string[] } {
  const looks: string[] = [];
  return {
    guard: GUARD,
    registry: "<12802,0>",
    sponsor: SPONSOR,
    network: TESTNET,
    types,
    node: {
      async status(h) {
        looks.push(h);
        return typeof status === "function" ? status() : status;
      },
    },
    looks,
    ...over,
  };
}
const final = (summary: unknown = paying()): ItemStatus => ({ kind: "finalized", summary: summary as never });

function body(over: { payment?: Record<string, unknown>; req?: Record<string, unknown>; txHash?: unknown; version?: unknown } = {}) {
  const req = { ...REQ, ...over.req };
  return {
    x402Version: over.version ?? 2,
    paymentPayload: { x402Version: 2, resource: RESOURCE, accepted: req, payload: { txHash: over.txHash ?? HASH }, ...over.payment },
    paymentRequirements: req,
  };
}

// ---- What a transaction paid -----------------------------------------------

test("a paying pay and a paying approve are read, with the mode each pays in", () => {
  assert.equal(guardPaymentOf(paying(), GUARD, types).entrypoint, "pay");
  const a = guardPaymentOf(paying({ entrypoint: "approve" }), GUARD, types);
  assert.equal(a.entrypoint, "approve");
  assert.equal(a.paid.mode, "Approved");
  assert.equal(a.paid.reference, REFERENCE);
  // A pay that pruned expired requests first is still one payment.
  assert.equal(guardPaymentOf(paying({ before: [expired(3n), expired(4n)] }), GUARD, types).paid.requestId, 258n);
});

test("anything but one exact payment through the guard is refused, saying why", () => {
  // Summaries as the SDK gives them: a failed or plain transfer carries no
  // contract events, and a chain update no transactionType.
  const { events: _, ...account } = paying() as { events: unknown };
  const failed = { ...account, transactionType: TransactionKindString.Failed, rejectReason: null };
  const transfer = {
    ...account,
    transactionType: TransactionKindString.Transfer,
    transfer: { tag: TransactionEventTag.Transferred, amount: CcdAmount.fromMicroCcd(1n), to: AccountAddress.fromBase58(SELLER) },
  };
  const cases: [string, unknown, RegExp][] = [
    ["a failed transaction", failed, /failed, so nothing moved/],
    ["a transfer", transfer, /not a contract update: transfer$/],
    // A chain update's summary, as the SDK gives it: no transactionType.
    ["not an account transaction", { type: TransactionSummaryType.UpdateTransaction, hash: TransactionHash.fromHexString(HASH), index: 0n, energyCost: Energy.create(0n), effectiveTime: 0n, payload: {} }, /not an account transaction: updateTransaction$/],
    ["another guard", { ...(paying() as object), events: [updated(ContractAddress.create(1n, 8n), "ccd_spend_guard.pay", [paid()])] }, /the guard didn't run/],
    ["withdraw", paying({ entrypoint: "withdraw", events: [] }), /ran ccd_spend_guard.withdraw, which doesn't pay/],
    ["pay as Approved", paying({ events: [paid({ mode: 1 })] }), /pay paid as Approved/],
    ["approve as Autonomous", paying({ entrypoint: "approve", events: [paid({ mode: 0 })] }), /approve paid as Autonomous/],
    ["refused", paying({ events: [vector("Refused")], transfers: [] }), /logged Refused, not one payment/],
    ["held", paying({ events: [vector("Held, request id above 2^53")], transfers: [] }), /logged Held, not one payment/],
    ["nothing logged", paying({ events: [], transfers: [] }), /logged nothing, not one payment/],
    ["two payments", paying({ events: [paid(), paid({ id: 259n })] }), /logged Paid, Paid/],
    ["a payment and a refusal", paying({ events: [paid(), vector("Refused")] }), /not one payment/],
    ["an event pay never logs", paying({ events: [paid(), vector("Deposited")] }), /logged Paid, Deposited/],
    ["approve with an expiry", paying({ entrypoint: "approve", before: [expired(3n)], events: [paid({ mode: 1 })] }), /approve logged more than its payment/],
    ["paid and expired", paying({ before: [expired(258n)] }), /request 258 both paid and expired/],
    ["no transfer", paying({ transfers: [] }), /isn't exactly the payment it logged/],
    ["two transfers", paying({ transfers: [transferred(), transferred()] }), /isn't exactly/],
    ["to someone else", paying({ transfers: [transferred(OTHER)] }), /isn't exactly/],
    ["another amount", paying({ transfers: [transferred(SELLER, 1_500_001n)] }), /isn't exactly/],
    ["CCD sent on with a call", paying({ extra: [updated(REGISTRY_ADDR, "cis8004.agentOf", [], 1n)] }), /isn't exactly/],
    ["an unknown event", { ...(paying() as object), events: [...(paying() as { events: unknown[] }).events, null] }, /unknown to this SDK/],
  ];
  for (const [name, summary, why] of cases) {
    assert.throws(() => guardPaymentOf(summary as never, GUARD, types), why, name);
  }
  // CCD sent into the guard with the call didn't leave it.
  assert.doesNotThrow(() => guardPaymentOf(paying({ into: 5n }), GUARD, types));
  // Another contract's transfer isn't the guard's money.
  assert.doesNotThrow(() => guardPaymentOf(paying({ transfers: [transferred(), transferred(OTHER, 1n, REGISTRY_ADDR)] }), GUARD, types));
});

// ---- /verify ---------------------------------------------------------------

test("verify vouches for a final guard payment that matches the requirements, and reads only", async () => {
  const d = deps(final());
  assert.deepEqual(await verifyPayment(body(), d), { isValid: true, payer: "<1,7>" });
  assert.deepEqual(d.looks, [HASH]);
  assert.deepEqual(await verifyPayment(body(), deps(final(paying({ entrypoint: "approve" })))), { isValid: true, payer: "<1,7>" });
  // Verify doesn't settle: settle still goes through afterwards.
  const store = memoryStore();
  await verifyPayment(body(), d);
  assert.equal((await settlePayment(body(), { ...d, store })).success, true);
});

test("a payment for another price, payee, agent or challenge isn't this one", async () => {
  const cases: [string, unknown, RegExp][] = [
    ["another payee", paying({ events: [paid({ to: OTHER })], transfers: [transferred(OTHER)] }), /^invalid_exact_concordium_guard_recipient_mismatch$/],
    ["another amount", paying({ events: [paid({ amount: 1n })], transfers: [transferred(SELLER, 1n)] }), /_amount_mismatch$/],
    ["another agent", paying({ events: [paid({ agent: 6n })] }), /_agent_mismatch$/],
    ["another challenge", paying({ events: [paid({ reference: "ab".repeat(32) })] }), /_reference_mismatch$/],
  ];
  for (const [name, summary, reason] of cases) {
    const r = await verifyPayment(body(), deps(final(summary)));
    assert.equal(r.isValid, false, name);
    assert.match((r as { invalidReason: string }).invalidReason, reason, name);
  }
  // The same payment presented for another resource: its reference is
  // another challenge's.
  const moved = await verifyPayment(body({ payment: { resource: { ...RESOURCE, url: "https://api.example.test/other" } } }), deps(final()));
  assert.equal((moved as { invalidReason: string }).invalidReason, "invalid_exact_concordium_guard_reference_mismatch");
});

test("requirements the guard can't have paid, or a payload that isn't ours, are refused before the node", async () => {
  const cases: [string, unknown, string][] = [
    ["version 1", body({ version: 1 }), "invalid_x402_version"],
    ["not an object", [], "invalid_x402_version"],
    ["payload version 1", body({ payment: { x402Version: 1 } }), "invalid_x402_version"],
    ["no requirements", { ...body(), paymentRequirements: null }, "invalid_payment_requirements"],
    ["another scheme", body({ req: { scheme: "upto" } }), "unsupported_scheme"],
    ["mainnet", body({ req: { network: MAINNET } }), "invalid_network"],
    ["another asset", body({ req: { asset: "EURe" } }), "invalid_payment_requirements"],
    ["another registry", body({ req: { extra: { ...REQ.extra, agentRegistry: "<12802,1>" } } }), "invalid_payment_requirements"],
    ["another fee payer", body({ req: { extra: { ...REQ.extra, feePayer: OTHER } } }), "invalid_payment_requirements"],
    ["a bad amount", body({ req: { amount: "01" } }), "invalid_payment_requirements"],
    ["accepted other requirements", { ...body(), paymentRequirements: { ...REQ, amount: "1" } }, "invalid_payload"],
    ["accepted with a rounded number", body({ payment: { accepted: { ...REQ, maxTimeoutSeconds: 2 ** 60 } } }), "invalid_payload"],
    ["no resource", body({ payment: { resource: undefined } }), "invalid_payload"],
    ["a resource without a url", body({ payment: { resource: { description: "A report" } } }), "invalid_payload"],
    ["no hash", body({ payment: { payload: {} } }), "invalid_payload"],
    ["an uppercase hash", body({ txHash: HASH.toUpperCase() }), "invalid_payload"],
    ["a short hash", body({ txHash: "ab" }), "invalid_payload"],
  ];
  for (const [name, b, reason] of cases) {
    const d = deps(final());
    const r = await verifyPayment(b, d);
    assert.equal(r.isValid, false, name);
    assert.equal((r as { invalidReason: string }).invalidReason, reason, name);
    assert.deepEqual(d.looks, [], name);
  }
  // Key order doesn't matter: accepted is compared as canonical JSON.
  const reordered = Object.fromEntries(Object.entries(REQ).reverse());
  assert.equal((await verifyPayment(body({ payment: { accepted: reordered } }), deps(final()))).isValid, true);
});

test("a facilitator on another chain settles that chain's requirements only", async () => {
  const LOCAL = "ccd:12121212121212121212121212121212";
  const local = (s: ItemStatus) => deps(s, { network: LOCAL });
  const onTestnet = await verifyPayment(body(), local(final()));
  assert.equal((onTestnet as { invalidReason: string }).invalidReason, "invalid_network");
  const req = { ...REQ, network: LOCAL };
  const ref = Buffer.from(challengeReference(2, RESOURCE, req)).toString("hex");
  const r = await verifyPayment(body({ req: { network: LOCAL } }), local(final(paying({ events: [paid({ reference: ref })] }))));
  assert.deepEqual(r, { isValid: true, payer: "<1,7>" });
});

test("what our node says about the hash: absent, not final, unreadable, or failing", async () => {
  const cases: [string, ItemStatus | (() => Promise<ItemStatus>), string, RegExp][] = [
    ["absent", { kind: "absent" }, "invalid_transaction_state", /doesn't know this transaction/],
    ["pending", { kind: "pending" }, "invalid_transaction_state", /not final yet/],
    ["unreadable", { kind: "finalized", summary: null }, "unexpected_verify_error", /unknown to this SDK/],
    ["another hash", final({ ...(paying() as object), hash: TransactionHash.fromHexString("d4".repeat(32)) }), "unexpected_verify_error", /another transaction/],
    ["node down", async () => { throw new Error("UNAVAILABLE"); }, "unexpected_verify_error", /our node: UNAVAILABLE/],
    ["refused", final(paying({ events: [vector("Refused")], transfers: [] })), "invalid_transaction_state", /not one payment/],
  ];
  for (const [name, status, reason, message] of cases) {
    const r = (await verifyPayment(body(), deps(status))) as { isValid: boolean; invalidReason: string; invalidMessage: string; payer: string };
    assert.equal(r.isValid, false, name);
    assert.equal(r.invalidReason, reason, name);
    assert.match(r.invalidMessage, message, name);
    assert.equal(r.payer, "<1,7>", name);
  }
});

// ---- /settle ---------------------------------------------------------------

test("settle records the payment once: the same hash again is refused", async () => {
  const d = { ...deps(final()), store: memoryStore() };
  assert.deepEqual(await settlePayment(body(), d), { success: true, payer: "<1,7>", transaction: HASH, network: TESTNET });
  const again = await settlePayment(body(), d);
  assert.deepEqual(again, {
    success: false,
    errorReason: "invalid_exact_concordium_guard_already_settled",
    errorMessage: "this payment has already been settled once",
    transaction: HASH,
    network: TESTNET,
    payer: "<1,7>",
  });
  // Two settlements of one hash at once: one wins.
  const both = { ...deps(final()), store: memoryStore() };
  const [a, b] = await Promise.all([settlePayment(body(), both), settlePayment(body(), both)]);
  assert.deepEqual([a.success, b.success].sort(), [false, true]);
});

test("settle's failures carry the hash when there was one, and pending is settlement_pending", async () => {
  const pending = await settlePayment(body(), { ...deps({ kind: "pending" }), store: memoryStore() });
  assert.deepEqual(pending, {
    success: false,
    errorReason: "settlement_pending",
    errorMessage: "the transaction is not final yet",
    transaction: HASH,
    network: TESTNET,
  });
  const bad = await settlePayment(body({ txHash: "zz" }), { ...deps(final()), store: memoryStore() });
  assert.equal((bad as { transaction: string }).transaction, "");
  assert.equal((bad as { errorReason: string }).errorReason, "invalid_payload");
  // A refused one isn't recorded: the store can still take its hash.
  const store = memoryStore();
  await settlePayment(body(), { ...deps(final(paying({ events: [paid({ agent: 6n })] }))), store });
  assert.equal(store.claim(HASH), true);
});

test("a settlement that can't be written down fails, and the hash stays taken", async () => {
  const claimed: string[] = [];
  const store = {
    claim: (h: string) => (claimed.includes(h) ? false : (claimed.push(h), true)),
    persist: async () => {
      throw new Error("ENOSPC");
    },
  };
  const r = await settlePayment(body(), { ...deps(final()), store });
  assert.deepEqual(r, {
    success: false,
    errorReason: "unexpected_settle_error",
    errorMessage: "the settlement couldn't be recorded: ENOSPC",
    transaction: HASH,
    network: TESTNET,
    payer: "<1,7>",
  });
  assert.equal((await settlePayment(body(), { ...deps(final()), store })).success, false);
});

test("the file store keeps settled hashes across a restart, and a damaged file stops the start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "csg-settled-"));
  const path = join(dir, "settled.txt");
  const first = await fileStore(path);
  assert.equal((await settlePayment(body(), { ...deps(final()), store: first })).success, true);
  assert.equal(readFileSync(path, "utf8"), `${HASH}\n`);
  const reopened = await fileStore(path);
  assert.equal((await settlePayment(body(), { ...deps(final()), store: reopened })).success, false);
  assert.equal(reopened.claim("d4".repeat(32)), true);
  writeFileSync(path, `${HASH}\nnot a hash\n`);
  await assert.rejects(fileStore(path), /line 2 is not a transaction hash/);
  writeFileSync(path, `${HASH}`);
  assert.equal((await fileStore(path)).claim(HASH), false);
  await assert.rejects(fileStore(dir), /EISDIR/);
});
