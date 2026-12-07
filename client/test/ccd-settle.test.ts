// Our facilitator's x402 `/verify` and `/settle` by transaction hash,
// against finalized summaries built with the SDK's own constructors and
// events written byte by byte from the guard's layout (the vectors pin it).
// No node, no account, no funds.

import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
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
  buildBasicAccountSigner,
  signMessage,
} from "@concordium/web-sdk";

import { loadSchema } from "../src/ccd-guard.ts";
import { eventType } from "../src/ccd-pay.ts";
import type { ItemStatus } from "../src/ccd-send.ts";
import { type SettleDeps, fileStore, guardPaymentOf, memoryStore, settlePayment, verifyPayment } from "../src/ccd-settle.ts";
import { MAINNET, TESTNET, challengeReference, claimMessage } from "../src/ccd-x402.ts";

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

function key() {
  const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  return {
    signer: buildBasicAccountSigner(Buffer.from(jwk.d!, "base64url").toString("hex")),
    pub: Buffer.from(jwk.x!, "base64url").toString("hex"),
  };
}
const agentKey = key();
const otherKey = key();

/** Account info with one credential holding one key, or `keys` of them
 * with that threshold. */
function accountInfo(address: string, pubs: string[], threshold = 1) {
  return {
    accountAddress: AccountAddress.fromBase58(address),
    accountThreshold: 1,
    accountCredentials: {
      0: {
        value: {
          contents: {
            credentialPublicKeys: { threshold, keys: Object.fromEntries(pubs.map((p, i) => [i, { schemeId: "Ed25519", verifyKey: p }])) },
          },
        },
      },
    },
  } as never;
}

/** The agent's claim on a payment, as the pay tool signs it. */
const claimOf = async (hash = HASH, network = TESTNET, k = agentKey, as = AGENT) =>
  (await signMessage(AccountAddress.fromBase58(as), claimMessage(network, hash), k.signer)) as Record<string, Record<string, string>>;
const CLAIM = await claimOf();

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

/** Chain time in these tests, and when the requests they pay expire. */
const NOW = 1_795_000_000_000;
const EXPIRES = BigInt(NOW) + 60_000n;

/** The guard's parameter for `pay`, or `approve` (the request id first):
 * token id (length byte 8), pay_to, amount, reference, expires_at. */
function guardParameter(entrypoint: string, expiresAtMs = EXPIRES, lengthByte = 8, extra = 0): Parameter.Type {
  const pay = Buffer.concat([
    Buffer.from([lengthByte]),
    u64(5n),
    Buffer.from(AccountAddress.fromBase58(SELLER).decodedAddress),
    u64(1_500_000n),
    Buffer.from(REFERENCE, "hex"),
    u64(expiresAtMs),
    Buffer.alloc(extra),
  ]);
  return Parameter.fromBuffer(entrypoint === "approve" ? Buffer.concat([u64(258n), pay]) : pay);
}

function updated(address: ContractAddress.Type, name: string, events: string[] = [], amount = 0n, message = Parameter.empty()) {
  return {
    tag: TransactionEventTag.Updated,
    address,
    instigator: { type: "AddressAccount", address: AccountAddress.fromBase58(AGENT) },
    amount: CcdAmount.fromMicroCcd(amount),
    contractVersion: 1,
    message,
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
function paying(
  o: { entrypoint?: string; events?: string[]; before?: string[]; transfers?: unknown[]; extra?: unknown[]; into?: bigint; parameter?: Parameter.Type } = {},
) {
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
      updated(
        GUARD_ADDR,
        `ccd_spend_guard.${entrypoint}`,
        o.events ?? [paid({ mode: entrypoint === "approve" ? 1 : 0 })],
        o.into ?? 0n,
        o.parameter ?? guardParameter(entrypoint),
      ),
    ],
  } as never;
}

function deps(
  status: ItemStatus | (() => Promise<ItemStatus>),
  over: Partial<SettleDeps> & { keys?: () => Promise<unknown>; now?: () => Promise<number> } = {},
): SettleDeps & { looks: string[]; keyLooks: string[] } {
  const looks: string[] = [];
  const keyLooks: string[] = [];
  const { keys, now, ...rest } = over;
  return {
    guard: GUARD,
    registry: "<12802,0>",
    sponsor: SPONSOR,
    network: TESTNET,
    types,
    agent: AGENT,
    node: {
      async status(h) {
        looks.push(h);
        return typeof status === "function" ? status() : status;
      },
      async accountInfo(a) {
        keyLooks.push(a);
        return (keys === undefined ? accountInfo(AGENT, [agentKey.pub]) : await keys()) as never;
      },
      chainTimeMs: now ?? (async () => NOW),
    },
    looks,
    keyLooks,
    ...rest,
  };
}
const final = (summary: unknown = paying()): ItemStatus => ({ kind: "finalized", summary: summary as never });

function body(
  over: { payment?: Record<string, unknown>; req?: Record<string, unknown>; txHash?: unknown; version?: unknown; claim?: unknown } = {},
) {
  const req = { ...REQ, ...over.req };
  const claim = "claim" in over ? over.claim : CLAIM;
  return {
    x402Version: over.version ?? 2,
    paymentPayload: {
      x402Version: 2,
      resource: RESOURCE,
      accepted: req,
      payload: { txHash: over.txHash ?? HASH, ...(claim === undefined ? {} : { claim }) },
      ...over.payment,
    },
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
  assert.deepEqual(d.keyLooks, [AGENT]);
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
  const onLocal = final(paying({ events: [paid({ reference: ref })] }));
  const r = await verifyPayment(body({ req: { network: LOCAL }, claim: await claimOf(HASH, LOCAL) }), local(onLocal));
  assert.deepEqual(r, { isValid: true, payer: "<1,7>" });
  // A claim names its chain: testnet's claim on the same hash doesn't count.
  const wrong = await verifyPayment(body({ req: { network: LOCAL } }), local(onLocal));
  assert.equal((wrong as { invalidReason: string }).invalidReason, "invalid_exact_concordium_guard_claim_invalid");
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

// ---- The claim ---------------------------------------------------------------

test("only the guard's agent can claim a payment: the hash alone, or another key's claim, doesn't settle it", async () => {
  // Anyone watching the chain has the hash, the resource and the
  // requirements. Without the agent's signature they can't take it.
  const d = { ...deps(final()), store: memoryStore() };
  const cases: [string, unknown, string][] = [
    ["no claim", body({ claim: undefined }), "invalid_payload"],
    ["another key's claim", body({ claim: await claimOf(HASH, TESTNET, otherKey) }), "invalid_exact_concordium_guard_claim_invalid"],
    ["the agent's claim on another payment", body({ claim: await claimOf("d4".repeat(32)) }), "invalid_exact_concordium_guard_claim_invalid"],
    ["signed as another account", body({ claim: await claimOf(HASH, TESTNET, agentKey, OTHER) }), "invalid_exact_concordium_guard_claim_invalid"],
    // The SDK throws on an index the account doesn't have: still a bad claim.
    ["a credential the account doesn't have", body({ claim: { 1: CLAIM[0] } }), "invalid_exact_concordium_guard_claim_invalid"],
    ["a key the account doesn't have", body({ claim: { 0: { 1: CLAIM[0][0] } } }), "invalid_exact_concordium_guard_claim_invalid"],
  ];
  for (const [name, b, reason] of cases) {
    const v = await verifyPayment(b, d);
    assert.equal((v as { invalidReason: string }).invalidReason, reason, name);
    const st = await settlePayment(b, d);
    assert.equal(st.success, false, name);
    assert.equal((st as { errorReason: string }).errorReason, reason, name);
  }
  // None of them took the payment: the agent's own claim still settles it.
  assert.equal((await settlePayment(body(), d)).success, true);
});

test("a claim's shape is checked before the SDK sees it, so no index counts twice toward a threshold", async () => {
  const sig = CLAIM[0][0];
  const shapes: [string, unknown][] = [
    ["an empty claim", {}],
    ["a credential with no keys", { 0: {} }],
    ["an array", [sig]],
    ["a string", sig],
    ["an uppercase signature", { 0: { 0: sig.toUpperCase() } }],
    ["a short signature", { 0: { 0: sig.slice(2) } }],
    ["a signature that isn't a string", { 0: { 0: 1 } }],
    ["a signature in an array", { 0: { 0: [sig] } }],
    // The SDK counts keys by Object.keys and looks them up by Number(): "0"
    // and "00" would be two signatures from one key.
    ["key 0 twice", { 0: { 0: sig, "00": sig } }],
    ["credential 0 twice", { 0: { 0: sig }, "00": { 0: sig } }],
    ["a negative index", { "-1": { 0: sig } }],
    ["a huge index", { 1000: { 0: sig } }],
  ];
  for (const [name, claim] of shapes) {
    const d = deps(final());
    const r = (await verifyPayment(body({ claim }), d)) as { invalidReason: string; invalidMessage: string };
    assert.equal(r.invalidReason, "invalid_payload", name);
    assert.match(r.invalidMessage, /payload\.claim is not an account signature/, name);
    assert.deepEqual(d.keyLooks, [], name);
  }
  // Why "key 0 twice" must be refused: a 2-of-2 account would read it as met.
  const second = key();
  const twoOfTwo = deps(final(), { keys: async () => accountInfo(AGENT, [agentKey.pub, second.pub], 2) });
  const both = { 0: { 0: sig, 1: (await claimOf(HASH, TESTNET, second))[0][0] } };
  assert.equal((await verifyPayment(body({ claim: both }), twoOfTwo)).isValid, true);
  assert.equal((await verifyPayment(body({ claim: { 0: { 0: sig } } }), twoOfTwo)).isValid, false);
});

test("the agent's keys come from our node, and a node that fails is an error, not a bad claim", async () => {
  const down = deps(final(), { keys: async () => { throw new Error("UNAVAILABLE"); } });
  const r = (await verifyPayment(body(), down)) as { invalidReason: string; invalidMessage: string };
  assert.equal(r.invalidReason, "unexpected_verify_error");
  assert.match(r.invalidMessage, /the agent's keys: UNAVAILABLE/);
  // A payment that doesn't match says so before the keys are read.
  const other = deps(final(paying({ events: [paid({ amount: 1n })], transfers: [transferred(SELLER, 1n)] })));
  assert.match(((await verifyPayment(body(), other)) as { invalidReason: string }).invalidReason, /_amount_mismatch$/);
  assert.deepEqual(other.keyLooks, []);
  // The keys are the guard's agent's, as the facilitator was started with.
  const moved = deps(final(), { agent: OTHER, keys: async () => accountInfo(OTHER, [otherKey.pub]) });
  assert.equal(((await verifyPayment(body(), moved)) as { invalidReason: string }).invalidReason, "invalid_exact_concordium_guard_claim_invalid");
  assert.deepEqual(moved.keyLooks, [OTHER]);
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

test("verify and settle (n18): a payment whose request has expired buys nothing, so an old payment can't settle a later challenge of the same resource and price", async () => {
  // The reference names the resource and its terms, not the moment, so this
  // facilitator, which doesn't remember the old payment, would otherwise
  // settle it again for a new challenge.
  for (const entrypoint of ["pay", "approve"]) {
    const summary = paying({ entrypoint, events: [paid({ mode: entrypoint === "approve" ? 1 : 0 })], parameter: guardParameter(entrypoint, EXPIRES) });
    // A millisecond before its expiry: valid, and it settles.
    const live = deps(final(summary), { now: async () => Number(EXPIRES) - 1 });
    assert.deepEqual(await verifyPayment(body(), live), { isValid: true, payer: "<1,7>" }, entrypoint);
    assert.deepEqual(await settlePayment(body(), { ...live, store: memoryStore() }), { success: true, payer: "<1,7>", transaction: HASH, network: TESTNET });
    // At its expiry, as the guard counts it, and three days on: refused by
    // both, before the claim is checked, and nothing is recorded.
    const message = `the request it paid expired at ${new Date(Number(EXPIRES)).toISOString()}, so the payment can no longer buy the resource`;
    for (const now of [Number(EXPIRES), Number(EXPIRES) + 3 * 86_400_000]) {
      const d = deps(final(summary), { now: async () => now });
      assert.deepEqual(
        await verifyPayment(body(), d),
        { isValid: false, invalidReason: "invalid_exact_concordium_guard_expired", invalidMessage: message, payer: "<1,7>" },
        `${entrypoint} at ${now}`,
      );
      const store = memoryStore();
      assert.deepEqual(await settlePayment(body(), { ...d, store }), {
        success: false,
        errorReason: "invalid_exact_concordium_guard_expired",
        errorMessage: message,
        transaction: HASH,
        network: TESTNET,
      });
      assert.equal(store.claim(HASH), true, "nothing was recorded");
      assert.deepEqual(d.keyLooks, []);
    }
  }
  // Our node's time failing is an error, not an expiry.
  const down = deps(final(), {
    now: async () => {
      throw new Error("UNAVAILABLE");
    },
  });
  assert.deepEqual(await verifyPayment(body(), down), {
    isValid: false,
    invalidReason: "unexpected_verify_error",
    invalidMessage: "our node's time: UNAVAILABLE",
    payer: "<1,7>",
  });
});

test("verify and settle (n19): a request set to outlast its challenge buys nothing, so a buyer that calls the guard itself can't stretch one payment over seven days", async () => {
  // Our tool sets a request's expiry to chain time plus the challenge's
  // maxTimeoutSeconds (60 s here); a buyer calling the guard directly can
  // choose any expiry up to seven days ahead. A minute of slack covers two
  // nodes' clocks.
  const T = 60_000n;
  const SLACK = 60_000n;
  for (const entrypoint of ["pay", "approve"]) {
    const at = (expires: bigint) =>
      paying({ entrypoint, events: [paid({ mode: entrypoint === "approve" ? 1 : 0 })], parameter: guardParameter(entrypoint, expires) });
    // At the bound: valid, and it settles.
    const edge = deps(final(at(BigInt(NOW) + T + SLACK)));
    assert.deepEqual(await verifyPayment(body(), edge), { isValid: true, payer: "<1,7>" }, entrypoint);
    assert.deepEqual(await settlePayment(body(), { ...edge, store: memoryStore() }), { success: true, payer: "<1,7>", transaction: HASH, network: TESTNET });
    // A millisecond past it, and seven days out: refused by both, before
    // the claim is checked, and nothing is recorded.
    for (const expires of [BigInt(NOW) + T + SLACK + 1n, BigInt(NOW) + 7n * 86_400_000n]) {
      const message = `the request it paid expires at ${new Date(Number(expires)).toISOString()}, more than the challenge's 60 s after our node's time, so the payment would outlast the challenge`;
      const d = deps(final(at(expires)));
      assert.deepEqual(
        await verifyPayment(body(), d),
        { isValid: false, invalidReason: "invalid_exact_concordium_guard_expiry_too_late", invalidMessage: message, payer: "<1,7>" },
        `${entrypoint} expiring at ${expires}`,
      );
      const store = memoryStore();
      assert.deepEqual(await settlePayment(body(), { ...d, store }), {
        success: false,
        errorReason: "invalid_exact_concordium_guard_expiry_too_late",
        errorMessage: message,
        transaction: HASH,
        network: TESTNET,
      });
      assert.equal(store.claim(HASH), true, "nothing was recorded");
      assert.deepEqual(d.keyLooks, []);
    }
  }
  // The bound is the challenge's own timeout: at 300 s, six minutes out is
  // good and a millisecond more isn't.
  const req = { ...REQ, maxTimeoutSeconds: 300 };
  const reference = Buffer.from(challengeReference(2, RESOURCE, req)).toString("hex");
  const out = (ms: bigint) => deps(final(paying({ events: [paid({ reference })], parameter: guardParameter("pay", BigInt(NOW) + ms) })));
  assert.deepEqual(await verifyPayment(body({ req }), out(360_000n)), { isValid: true, payer: "<1,7>" });
  const beyond = await verifyPayment(body({ req }), out(360_001n));
  assert.equal(beyond.invalidReason, "invalid_exact_concordium_guard_expiry_too_late");
  assert.match(String(beyond.invalidMessage), /more than the challenge's 300 s after/);
  // Past what Date can show, the time is given in ms; still a refusal.
  for (const [expires, shown] of [
    [8_640_000_000_000_000n, "+275760-09-13T00:00:00.000Z"],
    [8_640_000_000_000_001n, "8640000000000001 ms"],
    [2n ** 64n - 1n, "18446744073709551615 ms"],
  ] as const) {
    const far = await verifyPayment(body(), deps(final(paying({ parameter: guardParameter("pay", expires) }))));
    assert.equal(far.invalidMessage, `the request it paid expires at ${shown}, more than the challenge's 60 s after our node's time, so the payment would outlast the challenge`);
  }
});

test("guardPaymentOf (n18): the request's expiry is read from the call's parameter, and a parameter the guard wouldn't read isn't one of its payments", async () => {
  assert.equal(guardPaymentOf(paying(), GUARD, types).expiresAtMs, EXPIRES);
  assert.equal(guardPaymentOf(paying({ entrypoint: "approve" }), GUARD, types).expiresAtMs, EXPIRES);
  assert.equal(guardPaymentOf(paying({ parameter: guardParameter("pay", 7n) }), GUARD, types).expiresAtMs, 7n);
  const cases: [string, string, Parameter.Type][] = [
    ["empty", "pay", Parameter.empty()],
    ["a byte too many", "pay", guardParameter("pay", EXPIRES, 8, 1)],
    ["a token id of 7 bytes", "pay", guardParameter("pay", EXPIRES, 7)],
    ["approve's parameter", "pay", guardParameter("approve")],
    ["pay's parameter", "approve", guardParameter("pay")],
    ["a byte too many", "approve", guardParameter("approve", EXPIRES, 8, 1)],
    ["a token id of 7 bytes", "approve", guardParameter("approve", EXPIRES, 7)],
  ];
  for (const [name, entrypoint, parameter] of cases) {
    const summary = paying({ entrypoint, events: [paid({ mode: entrypoint === "approve" ? 1 : 0 })], parameter });
    assert.throws(() => guardPaymentOf(summary, GUARD, types), new RegExp(`^Error: the guard's ${entrypoint} parameter doesn't read$`), `${entrypoint}: ${name}`);
    const v = await verifyPayment(body(), deps(final(summary)));
    assert.deepEqual(v, { isValid: false, invalidReason: "invalid_transaction_state", invalidMessage: `the guard's ${entrypoint} parameter doesn't read`, payer: "<1,7>" });
  }
});
