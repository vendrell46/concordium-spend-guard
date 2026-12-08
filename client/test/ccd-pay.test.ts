// The Concordium `pay` tool against the guard's own vectors
// (concordium/vectors/client.json, written from its types), a mock node and
// a mock sender.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import { encodeParameter, loadSchema } from "../src/ccd-guard.ts";
import type { CcdSubmission, GuardNode, Invoked } from "../src/ccd-node.ts";
import {
  CCD_PAY_TOOL,
  CCD_SERVER,
  ERROR_NAMES,
  checkAgent,
  ccdPay,
  decisionOf,
  decodeEvent,
  directRequest,
  errorName,
  eventType,
  guardConfig,
  heldRequest,
  TX_EXPIRY_S,
  parseCcdPayInput,
  payeeCardProblems,
} from "../src/ccd-pay.ts";
import { serve } from "../src/mcp.ts";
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
import type { ItemStatus } from "../src/ccd-send.ts";

import { BUYER_EXTENSION, PAYEE_EXTENSION, TESTNET, challengeReference, claimMessage, payeeExtension, requestFromChallenge } from "../src/ccd-x402.ts";
import { TESTNET_CIS8, cardBytes, cardHash, cardOrigins, sellerCardBytes, webOrigin } from "../src/ccd-card.ts";
import type { AgentEntry } from "../src/ccd-registry.ts";
import type { GuardAddress } from "../src/ccd-node.ts";

const ALICE = "35G83kEaPTNk9DkdkbXtGyRiBvZpxAbqgYSzdLMfJLkKwHU7TE";
const BOB = "3Cn4s3SJMEXMTroMva4pEM5WGER1CVKtj1nk6ypKwg7AJV6JqA";
const GUARD = { index: 1n, subindex: 7n };
const HASH = "cd".repeat(32);

interface Vector {
  case: string;
  entrypoint: string;
  json: unknown;
  hex: string;
}
const vectors = JSON.parse(readFileSync(new URL("../../concordium/vectors/client.json", import.meta.url), "utf8")) as {
  return_values: Vector[];
  events: Vector[];
  reject_codes: { error: string; code: number }[];
};
const schema = loadSchema();
const types = eventType(schema);
const event = (c: string) => {
  const v = vectors.events.find((x) => x.case === c);
  assert.ok(v, c);
  return v.hex;
};
const returned = (entrypoint: string, c: string) => {
  const v = vectors.return_values.find((x) => x.entrypoint === entrypoint && x.case === c);
  assert.ok(v, `${entrypoint}: ${c}`);
  return Buffer.from(v.hex, "hex");
};

/** What the vectors' events were written for. */
const TYPICAL = { payeeAgent: "5", payTo: BOB, amountMicroCcd: "1500000", reference: new Uint8Array(32).fill(0xab), expiresAtMs: 1_795_003_600_000 };
const ABOVE_2_53 = { payeeAgent: "256", payTo: ALICE, amountMicroCcd: "1", reference: new Uint8Array(32), expiresAtMs: 1_795_003_600_123 };

// ---- Events ----------------------------------------------------------------

test("every event pay logs is read from the guard's bytes", () => {
  assert.deepEqual(decodeEvent(types, event("Refused")), {
    kind: "Refused",
    requestId: 1n,
    payeeAgent: 5n,
    payTo: BOB,
    amount: 1_500_000n,
    reason: "PayeeRevoked",
  });
  const held = decodeEvent(types, event("Held, request id above 2^53"));
  assert.equal(held.kind, "Held");
  assert.equal((held as { requestId: bigint }).requestId, (1n << 53n) + 1n);
  assert.equal((held as { payeeAgent: bigint }).payeeAgent, 256n);
  assert.deepEqual(decodeEvent(types, event("Paid")), {
    kind: "Paid",
    requestId: 258n,
    payeeAgent: 5n,
    payTo: BOB,
    amount: 1_500_000n,
    reference: "ab".repeat(32),
    mode: "Autonomous",
  });
  assert.equal((decodeEvent(types, event("Paid, approved")) as { mode: string }).mode, "Approved");
  assert.deepEqual(decodeEvent(types, event("Expired")), { kind: "Expired", requestId: 4n });
  assert.deepEqual(decodeEvent(types, event("Deposited")), { kind: "Other", name: "Deposited" });
});

test("an event is read exactly: a byte more or less is refused", () => {
  for (const c of ["Refused", "Held, request id above 2^53", "Paid", "Expired"]) {
    assert.throws(() => decodeEvent(types, `${event(c)}00`), /expected \d+ bytes/, c);
  }
  assert.throws(() => decodeEvent(types, event("Paid").slice(0, -2)));
  assert.throws(() => decodeEvent(types, "0g"), /not hex/);
  assert.throws(() => decodeEvent(types, "abc"), /not hex/);
  assert.throws(() => decodeEvent(types, ""), /not hex/);
  assert.throws(() => decodeEvent(types, event("Paid").toUpperCase()), /not hex/);
});

test("one pay, one decision, about the payment that was sent", () => {
  assert.equal(decisionOf(types, [event("Paid")], TYPICAL).kind, "Paid");
  // A full queue prunes what expired first.
  assert.equal(decisionOf(types, [event("Expired"), event("Expired"), event("Refused")], TYPICAL).kind, "Refused");
  assert.throws(() => decisionOf(types, [], TYPICAL), /0 decisions/);
  assert.throws(() => decisionOf(types, [event("Paid"), event("Refused")], TYPICAL), /2 decisions/);
  assert.throws(() => decisionOf(types, [event("Deposited"), event("Paid")], TYPICAL), /pay logged Deposited/);
  assert.throws(() => decisionOf(types, [event("Paid"), event("Deposited")], TYPICAL), /pay logged Deposited/);
  assert.throws(() => decisionOf(types, [event("Paid, approved")], TYPICAL), /paid as Approved/);
  const mismatches: [string, object][] = [
    ["agent", { payeeAgent: "6" }],
    ["payee", { payTo: ALICE }],
    ["amount", { amountMicroCcd: "1500001" }],
  ];
  for (const [what, over] of mismatches) {
    assert.throws(() => decisionOf(types, [event("Paid")], { ...TYPICAL, ...over }), /not the payment that was sent/, what);
    assert.throws(() => decisionOf(types, [event("Refused")], { ...TYPICAL, ...over }), /not the payment that was sent/, what);
  }
  assert.throws(() => decisionOf(types, [event("Paid")], { ...TYPICAL, reference: new Uint8Array(32) }), /another reference/);
});

test("a request that was both decided and expired is not read", () => {
  // Expired for request 4; a decision for request 4 would contradict it.
  const expired4 = event("Expired");
  const refused = event("Refused"); // request 1
  assert.equal(decisionOf(types, [expired4, refused], TYPICAL).requestId, 1n);
  const expired1 = `${expired4.slice(0, 2)}01${expired4.slice(4)}`;
  assert.throws(() => decisionOf(types, [expired1, refused], TYPICAL), /both decided and expired/);
});

// ---- Views and the mock node ---------------------------------------------

function mockNode(answers: Record<string, Invoked | ((p: Uint8Array) => Invoked)>, now = 1_795_003_000_123) {
  const calls: { entrypoint: string; parameter: string }[] = [];
  const balances = new Map<string, bigint>();
  const node: GuardNode = {
    async accountMicroCcd(address) {
      return balances.get(address) ?? 0n;
    },
    async invoke(entrypoint, parameter) {
      calls.push({ entrypoint, parameter: Buffer.from(parameter).toString("hex") });
      const a = answers[entrypoint];
      assert.ok(a, `unexpected call to ${entrypoint}`);
      return typeof a === "function" ? a(parameter) : a;
    },
    async chainTimeMs() {
      return now;
    },
  };
  return { node, calls, balances };
}
const ok = (bytes: Uint8Array): Invoked => ({ kind: "ok", returnValue: bytes });

test("the guard's view is read exactly", async () => {
  const { node, calls } = mockNode({ view: ok(returned("view", "typical")) });
  const config = await guardConfig(node, schema);
  assert.deepEqual(calls, [{ entrypoint: "view", parameter: "" }]);
  assert.equal(config.agent, BOB);
  assert.equal(config.owner, ALICE);
  assert.deepEqual(config.registry, { index: 12802n, subindex: 0n });
  assert.equal(config.paused, false);
  assert.equal(config.nextRequestId, 259n);
  assert.equal(config.pendingCount, 2n);
  assert.equal(config.windowSpent, 1_500_000n);
  assert.equal(config.perPaymentMax, 100_000_000n);
  assert.equal(config.approvalAbove, 50_000_000n);
  assert.equal(config.dailyMax, 120_000_000n);
  const largest = await guardConfig(mockNode({ view: ok(returned("view", "paused, largest")) }).node, schema);
  assert.equal(largest.paused, true);
  assert.equal(largest.nextRequestId, (1n << 64n) - 1n);
  assert.equal(largest.pendingCount, (1n << 32n) - 1n);
  assert.deepEqual(largest.registry, { index: (1n << 64n) - 1n, subindex: (1n << 64n) - 1n });
  const long = Buffer.concat([returned("view", "typical"), Buffer.from([0])]);
  await assert.rejects(guardConfig(mockNode({ view: ok(long) }).node, schema), /expected 157 bytes, got 158/);
  await assert.rejects(guardConfig(mockNode({ view: { kind: "reject", code: -1, returnValue: null } }).node, schema), /refused view \(code -1\)/);
  await assert.rejects(guardConfig(mockNode({ view: { kind: "failed", why: "down" } }).node, schema), /view: down/);
});

test("checkAgent wants the guard's agent exactly, holding nothing it could spend outside", async () => {
  const { node, balances } = mockNode({ view: ok(returned("view", "typical")) });
  const config = await guardConfig(node, schema);
  await checkAgent(node, config, BOB);
  await assert.rejects(checkAgent(node, config, ALICE), /the guard's agent is 3Cn4/);
  await assert.rejects(checkAgent(node, config, "nope"), /not a Concordium account/);
  balances.set(BOB, 1n);
  await assert.rejects(checkAgent(node, config, BOB), /holds 0\.000001 CCD, which it can spend outside the guard.*allowed: 0 CCD/);
  await checkAgent(node, config, BOB, 1n);
  balances.set(BOB, 2n);
  await assert.rejects(checkAgent(node, config, BOB, 1n), /holds 0\.000002 CCD/);
});

test("a held request is read as the approver will see it", async () => {
  const id = (1n << 53n) + 1n;
  const { node, calls } = mockNode({ viewPending: ok(returned("viewPending", "held, request id above 2^53")) });
  const held = await heldRequest(node, schema, id);
  assert.equal(calls[0].parameter, encodeParameter(schema, "viewPending", id).toString("hex"));
  assert.ok(held);
  assert.equal(held.payload.request_id, id);
  assert.equal(held.payload.payee_agent, "0001000000000000");
  assert.equal(held.payload.pay_to, ALICE);
  assert.equal(held.payload.amount, "1");
  assert.deepEqual(held.payload.reference, new Array(32).fill(0));
  assert.equal(held.payload.expires_at, "2026-11-18T12:06:40.123+00:00");
  assert.equal(held.reason, "DailyCap");
  assert.equal(held.heldAtMs, 1_795_000_000_000n);
  // What the approver sends back is the stored payload, byte for byte.
  const approve = encodeParameter(schema, "approve", held.payload).toString("hex");
  assert.equal(approve, Buffer.from(returned("viewPending", "held, request id above 2^53")).subarray(1, 98).toString("hex"));
  assert.equal(await heldRequest(mockNode({ viewPending: ok(Uint8Array.from([0])) }).node, schema, 3n), null);
});

test("a held request answered for another id, or not exactly, is refused", async () => {
  const bytes = returned("viewPending", "held, request id above 2^53");
  await assert.rejects(heldRequest(mockNode({ viewPending: ok(bytes) }).node, schema, 5n), /asked for 5, the guard answered for 9007199254740993/);
  await assert.rejects(heldRequest(mockNode({ viewPending: ok(Buffer.concat([bytes, Buffer.from([0])])) }).node, schema, (1n << 53n) + 1n), /expected 1 or 107 bytes/);
  const noneWithBody = Buffer.concat([Buffer.from([0]), bytes.subarray(1)]);
  await assert.rejects(heldRequest(mockNode({ viewPending: ok(noneWithBody) }).node, schema, 3n), /None with a body/);
  // A Some with no body: the SDK's reader refuses it.
  await assert.rejects(heldRequest(mockNode({ viewPending: ok(Uint8Array.from([1])) }).node, schema, 3n), /not enough data/);
  await assert.rejects(heldRequest(mockNode({ viewPending: ok(Uint8Array.from([2])) }).node, schema, 3n));
});

// ---- Input -----------------------------------------------------------------

test("pay takes an x402 challenge with the URL that answered, or a payment field by field", () => {
  assert.deepEqual(parseCcdPayInput({ x402: { any: 1 } }), { x402: { any: 1 } });
  assert.deepEqual(parseCcdPayInput({ x402: { any: 1 }, url: "https://a.test/x" }), { x402: { any: 1 }, url: "https://a.test/x" });
  assert.throws(() => parseCcdPayInput({ x402: {}, amount: "1" }), /comes with url, or with paid_tx/);
  for (const url of [5, null, {}, `https://a.test/${"x".repeat(2040)}`]) {
    assert.throws(() => parseCcdPayInput({ x402: {}, url }), /url must be the URL that answered/, String(url));
  }
  assert.doesNotThrow(() => parseCcdPayInput({ x402: {}, url: `https://a.test/${"x".repeat(2032)}` }));
  // A payment made earlier, to claim: x402 and the transaction's hash. The
  // URL is read only to pay.
  assert.deepEqual(parseCcdPayInput({ x402: { any: 1 }, paid_tx: HASH }), { x402: { any: 1 }, paid_tx: HASH });
  assert.deepEqual(parseCcdPayInput({ x402: { any: 1 }, paid_tx: HASH, url: "https://a.test" }), { x402: { any: 1 }, url: "https://a.test", paid_tx: HASH });
  assert.throws(() => parseCcdPayInput({ x402: {}, paid_tx: HASH, amount: "1" }), /comes with url, or with paid_tx/);
  for (const paid_tx of ["CD".repeat(32), "cd".repeat(31), `${"cd".repeat(32)}0`, 5, null, ""]) {
    assert.throws(() => parseCcdPayInput({ x402: {}, paid_tx }), /paid_tx must be a transaction hash/, String(paid_tx));
  }
  assert.throws(() => parseCcdPayInput({ payee_agent: "5", pay_to: BOB, amount: "1", paid_tx: HASH }), /no input "paid_tx"/);
  assert.deepEqual(parseCcdPayInput({ payee_agent: "5", pay_to: BOB, amount: "1.5" }), { payee_agent: "5", pay_to: BOB, amount: "1.5" });
  const full = { payee_agent: "0", pay_to: BOB, amount: "1", reference: "ab".repeat(32), expires_in_s: 60 };
  assert.deepEqual(parseCcdPayInput(full), full);
  const bad: [unknown, RegExp][] = [
    [null, /takes an object/],
    [[], /takes an object/],
    ["x", /takes an object/],
    [{ payee_agent: "5", pay_to: BOB, amount: "1", to: BOB }, /no input "to"/],
    [{ payee_agent: 5, pay_to: BOB, amount: "1" }, /payee_agent must be/],
    [{ payee_agent: "05", pay_to: BOB, amount: "1" }, /payee_agent must be/],
    [{ payee_agent: "-1", pay_to: BOB, amount: "1" }, /payee_agent must be/],
    [{ payee_agent: "5", amount: "1" }, /pay_to must be/],
    [{ payee_agent: "5", pay_to: BOB, amount: 1 }, /amount must be a string/],
    [{ payee_agent: "5", pay_to: BOB, amount: "1", reference: "AB".repeat(32) }, /64 lowercase hex/],
    [{ payee_agent: "5", pay_to: BOB, amount: "1", reference: "ab".repeat(31) }, /64 lowercase hex/],
    [{ payee_agent: "5", pay_to: BOB, amount: "1", reference: 5 }, /64 lowercase hex/],
    [{ payee_agent: "5", pay_to: BOB, amount: "1", expires_in_s: "60" }, /number of seconds/],
  ];
  for (const [value, why] of bad) {
    assert.throws(() => parseCcdPayInput(value), why, JSON.stringify(value));
  }
});

test("a direct payment is in CCD, expires on chain time, and records zeros without a reference", () => {
  const r = directRequest({ payee_agent: "5", pay_to: BOB, amount: "1.5" }, 1_000_000);
  assert.deepEqual(r, { payeeAgent: "5", payTo: BOB, amountMicroCcd: "1500000", reference: new Uint8Array(32), expiresAtMs: 1_600_000 });
  assert.equal(directRequest({ payee_agent: "5", pay_to: BOB, amount: "0.000001", expires_in_s: 1 }, 0).expiresAtMs, 1000);
  assert.equal(directRequest({ payee_agent: "5", pay_to: BOB, amount: "1", expires_in_s: 604_800 }, 0).expiresAtMs, 604_800_000);
  assert.throws(() => directRequest({ payee_agent: "5", pay_to: BOB, amount: "1", expires_in_s: 604_801 }, 0), /from 1 to 604800/);
  assert.throws(() => directRequest({ payee_agent: "5", pay_to: BOB, amount: "1", expires_in_s: 0 }, 0), /from 1 to 604800/);
  assert.throws(() => directRequest({ payee_agent: "5", pay_to: BOB, amount: "1", expires_in_s: 1.5 }, 0), /from 1 to 604800/);
  assert.throws(() => directRequest({ payee_agent: "5", pay_to: BOB, amount: "0.0000001" }, 0));
  const ref = directRequest({ payee_agent: "5", pay_to: BOB, amount: "1", reference: "0f".repeat(32) }, 0).reference;
  assert.equal(Buffer.from(ref).toString("hex"), "0f".repeat(32));
});

test("error codes name the guard's errors as concordium-std numbers them", () => {
  assert.deepEqual(
    vectors.reject_codes.map((r) => r.error),
    ERROR_NAMES,
  );
  for (const { error, code } of vectors.reject_codes) {
    assert.equal(errorName(code), error);
  }
  for (const code of [0, 1, -19, -1.5, null, -2147483648]) {
    assert.equal(errorName(code), null, String(code));
  }
});

// ---- The flow --------------------------------------------------------------

function sender(answer: CcdSubmission | Error) {
  const sent: string[] = [];
  const windows: number[] = [];
  return {
    sent,
    windows,
    sender: {
      async pay(parameter: Uint8Array, expiresInS: number) {
        sent.push(Buffer.from(parameter).toString("hex"));
        windows.push(expiresInS);
        if (answer instanceof Error) {
          throw answer;
        }
        return answer;
      },
    },
  };
}

const direct = { payee_agent: "5", pay_to: BOB, amount: "1.5", reference: "ab".repeat(32), expires_in_s: 600 };
// Chain time such that a 600 s expiry lands on TYPICAL's.
const TYPICAL_NOW = TYPICAL.expiresAtMs - 600_000;

test("paid: the guard's event says so, and the bytes sent are the request", async () => {
  const { node } = mockNode({}, TYPICAL_NOW);
  const s = sender({ kind: "final", events: [event("Paid")], tx_hash: HASH });
  const r = await ccdPay(direct, { guard: GUARD, node, schema, sponsor: ALICE, sender: s.sender });
  assert.equal(r.status, "paid");
  assert.equal(r.request_id, "258");
  assert.equal(r.tx_hash, HASH);
  assert.equal(r.reference, null);
  assert.equal(r.text, `paid: 1.5 CCD to ${BOB} (agent 5) (request 258)\ntransaction ${HASH}`);
  assert.equal(s.sent.length, 1);
  assert.equal(
    s.sent[0],
    encodeParameter(schema, "pay", {
      payee_agent: "0500000000000000",
      pay_to: BOB,
      amount: "1500000",
      reference: new Array(32).fill(0xab),
      expires_at: "2026-11-18T12:06:40+00:00",
    }).toString("hex"),
  );
});

test("refused: nothing was sent or reserved", async () => {
  const { node } = mockNode({}, TYPICAL_NOW);
  const r = await ccdPay(direct, { guard: GUARD, node, schema, sponsor: ALICE, sender: sender({ kind: "final", events: [event("Refused")], tx_hash: HASH }).sender });
  assert.equal(r.status, "refused");
  assert.equal(r.text, `refused (PayeeRevoked): nothing was sent or reserved (request 1)\ntransaction ${HASH}`);
});

const held = { payee_agent: "256", pay_to: ALICE, amount: "0.000001", expires_in_s: 600 };
const HELD_NOW = ABOVE_2_53.expiresAtMs - 600_000;

test("pending: the payload and its hash, checked against the guard's", async () => {
  const { node } = mockNode({}, HELD_NOW);
  const answer: CcdSubmission = { kind: "final", events: [event("Held, request id above 2^53")], tx_hash: HASH };
  const r = await ccdPay(held, { guard: GUARD, node, schema, sponsor: ALICE, sender: sender(answer).sender });
  assert.equal(r.status, "pending");
  assert.equal(r.request_id, "9007199254740993");
  assert.match(r.text, /^pending \(AboveThreshold\): request 9007199254740993 waits for a human\n/);
  assert.match(r.text, /amount {4}0\.000001 CCD \(1 microCCD\)/);
  assert.match(r.text, /expires {3}2026-11-18T12:06:40\.123\+00:00/);
  assert.match(r.text, /viewPending 9007199254740993/);
  assert.doesNotMatch(r.text, /WARNING/);
  // At another guard the same payload has another hash: say so.
  const other = await ccdPay(held, { guard: { index: 1n, subindex: 8n }, node, schema, sponsor: ALICE, sender: sender(answer).sender });
  assert.equal(other.status, "pending");
  assert.match(other.text, /WARNING: the guard's hash is not this payload's \([0-9a-f]{64}\)\. Do not approve\./);
});

test("rejected: the guard refused to run, nothing changed, and the error is named", async () => {
  const { node } = mockNode({}, TYPICAL_NOW);
  const r = await ccdPay(direct, {
    guard: GUARD,
    node,
    schema,
    sponsor: ALICE,
    sender: sender({ kind: "rejected", code: -3, why: "RejectedReceive", tx_hash: HASH }).sender,
  });
  assert.deepEqual(r, {
    status: "rejected",
    text: `rejected, nothing changed: NotAgent\ntransaction ${HASH}`,
    request_id: null,
    tx_hash: HASH,
    reference: null,
  });
  const energy = await ccdPay(direct, {
    guard: GUARD,
    node,
    schema,
    sponsor: ALICE,
    sender: sender({ kind: "rejected", code: null, why: "OutOfEnergy", tx_hash: HASH }).sender,
  });
  assert.equal(energy.text, `rejected, nothing changed: OutOfEnergy\ntransaction ${HASH}`);
});

test("unknown: nothing final, or events that can't be read, never read as nothing moved", async () => {
  const { node } = mockNode({}, TYPICAL_NOW);
  const cases: CcdSubmission[] = [
    { kind: "unknown", why: "no answer within 60 s", tx_hash: HASH },
    { kind: "unknown", why: "lost", tx_hash: null },
    { kind: "final", events: [], tx_hash: HASH },
    { kind: "final", events: [event("Paid"), event("Paid")], tx_hash: HASH },
    { kind: "final", events: [`${event("Paid")}00`], tx_hash: HASH },
    { kind: "final", events: [event("Paid, approved")], tx_hash: HASH },
  ];
  for (const c of cases) {
    const r = await ccdPay(direct, { guard: GUARD, node, schema, sponsor: ALICE, sender: sender(c).sender });
    assert.equal(r.status, "unknown", JSON.stringify(c));
    assert.match(r.text, /The payment may still go through\..*\nDo not pay again before checking\.$/s);
    assert.equal(r.request_id, null);
  }
  const lost = await ccdPay(direct, { guard: GUARD, node, schema, sponsor: ALICE, sender: sender(cases[1]).sender });
  assert.equal(lost.text, "unknown: lost. The payment may still go through.\nDo not pay again before checking.");
});

test("input the guard would refuse throws before anything is sent", async () => {
  const { node } = mockNode({}, TYPICAL_NOW);
  const s = sender(new Error("must not be called"));
  const bad = [
    { ...direct, pay_to: "nope" },
    { ...direct, amount: "0" },
    { ...direct, payee_agent: "18446744073709551616" },
    { ...direct, expires_in_s: 604_801 },
  ];
  for (const input of bad) {
    await assert.rejects(ccdPay(input, { guard: GUARD, node, schema, sponsor: ALICE, sender: s.sender }));
  }
  assert.deepEqual(s.sent, []);
});

/** What the tool signs a claim with, here: records the message. */
const claims: string[] = [];
const SIG = { 0: { 0: "ab".repeat(64) } };
async function claim(message: string) {
  claims.push(message);
  return SIG;
}

function x402Challenge(over: Record<string, unknown> = {}) {
  return {
    x402Version: 2,
    resource: { url: "https://api.example.test/data" },
    accepts: [
      {
        scheme: "exact",
        network: TESTNET,
        amount: "1500000",
        asset: "CCD",
        payTo: BOB,
        maxTimeoutSeconds: 600,
        extra: { feePayer: ALICE, agentRegistry: "<12802,0>", agentTokenId: "5" },
        ...over,
      },
    ],
  };
}

test("x402: the challenge is checked against the guard's registry, and its hash is the reference", async () => {
  const { node, calls } = mockNode({ view: ok(returned("view", "typical")) }, TYPICAL_NOW);
  const s = sender({ kind: "final", events: [event("Refused")], tx_hash: HASH });
  const r = await ccdPay({ x402: x402Challenge() }, { guard: GUARD, node, schema, sponsor: ALICE, sender: s.sender, claim });
  assert.equal(r.status, "refused");
  assert.equal(calls.map((c) => c.entrypoint).join(), "view");
  assert.match(r.reference!, /^[0-9a-f]{64}$/);
  assert.match(r.text, new RegExp(`x402 reference ${r.reference}\\ntransaction ${HASH}$`));
  // The reference sent is the challenge's hash, and the expiry the challenge's.
  const json = encodeParameter(schema, "pay", {
    payee_agent: "0500000000000000",
    pay_to: BOB,
    amount: "1500000",
    reference: Array.from(Buffer.from(r.reference!, "hex")),
    expires_at: "2026-11-18T12:06:40+00:00",
  });
  assert.equal(s.sent[0], json.toString("hex"));

  const elsewhere = x402Challenge({ extra: { agentRegistry: "<12801,0>", agentTokenId: "5" } });
  const none = sender(new Error("must not be called"));
  await assert.rejects(
    ccdPay({ x402: elsewhere }, { guard: GUARD, node, schema, sponsor: ALICE, sender: none.sender, claim }),
    /extra\.agentRegistry "<12801,0>" is not the guard's <12802,0>/,
  );
  assert.deepEqual(none.sent, []);
});

test("the signed pay expires within a minute, or sooner when the challenge's timeout is shorter", async () => {
  const { node } = mockNode({ view: ok(returned("view", "typical")) }, TYPICAL_NOW);
  const s = sender({ kind: "final", events: [event("Refused")], tx_hash: HASH });
  await ccdPay(direct, { guard: GUARD, node, schema, sponsor: ALICE, sender: s.sender });
  await ccdPay({ x402: x402Challenge() }, { guard: GUARD, node, schema, sponsor: ALICE, sender: s.sender, claim });
  await ccdPay({ x402: x402Challenge({ maxTimeoutSeconds: 30 }) }, { guard: GUARD, node, schema, sponsor: ALICE, sender: s.sender, claim });
  await ccdPay({ x402: x402Challenge({ maxTimeoutSeconds: 60 }) }, { guard: GUARD, node, schema, sponsor: ALICE, sender: s.sender, claim });
  await ccdPay({ x402: x402Challenge({ maxTimeoutSeconds: 61 }) }, { guard: GUARD, node, schema, sponsor: ALICE, sender: s.sender, claim });
  assert.deepEqual(s.windows, [TX_EXPIRY_S, 60, 30, 60, 60]);
  assert.equal(TX_EXPIRY_S, 60);
});

test("x402: a challenge naming another fee payer is refused before anything is signed", async () => {
  const { node } = mockNode({ view: ok(returned("view", "typical")) }, TYPICAL_NOW);
  const none = sender(new Error("must not be called"));
  await assert.rejects(
    ccdPay({ x402: x402Challenge() }, { guard: GUARD, node, schema, sponsor: BOB, sender: none.sender, claim }),
    /extra\.feePayer "35G8.*" is not our facilitator 3Cn4/,
  );
  assert.deepEqual(none.sent, []);
});

test("x402: a paid event with the challenge's reference is paid", async () => {
  // The vectors' Paid event carries [0xab; 32]; a direct payment with that
  // reference stands in for a challenge whose hash it is.
  const { node } = mockNode({}, TYPICAL_NOW);
  const r = await ccdPay(direct, { guard: GUARD, node, schema, sponsor: ALICE, sender: sender({ kind: "final", events: [event("Paid")], tx_hash: HASH }).sender });
  assert.equal(r.status, "paid");
  const wrongRef = await ccdPay({ ...direct, reference: "00".repeat(32) }, {
    guard: GUARD,
    node,
    schema,
    sponsor: ALICE,
    sender: sender({ kind: "final", events: [event("Paid")], tx_hash: HASH }).sender,
  });
  assert.equal(wrongRef.status, "unknown");
  assert.match(wrongRef.text, /another reference/);
});

// ---- MCP -------------------------------------------------------------------

test("the MCP server serves the Concordium tool under its own name", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: string[] = [];
  output.on("data", (d: Buffer) => lines.push(...d.toString().split("\n").filter(Boolean)));
  const done = serve(input, output, async () => ({ status: "pending", text: "held" }), CCD_PAY_TOOL, CCD_SERVER);
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "pay", arguments: {} } })}\n`);
  input.end();
  await done;
  const replies = lines.map((l) => JSON.parse(l));
  assert.deepEqual(replies[0].result.serverInfo, { name: "concordium-spend-guard", version: "0.1.0" });
  assert.deepEqual(replies[1].result.tools, [CCD_PAY_TOOL]);
  assert.deepEqual(replies[2].result, { content: [{ type: "text", text: "held" }], isError: false });
  assert.equal(CCD_PAY_TOOL.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(CCD_PAY_TOOL.inputSchema.properties), ["x402", "url", "paid_tx", "payee_agent", "pay_to", "amount", "reference", "expires_in_s"]);
});

// ---- x402: the claim and the buyer's badge ----------------------------------

/** A `Paid` for the challenge: request 1, agent 5, to BOB, 1.5 CCD, the
 * challenge's reference, autonomous. */
function paidFor(challenge: ReturnType<typeof x402Challenge>) {
  const u64 = (n: bigint) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(n);
    return b;
  };
  const reference = challengeReference(2, challenge.resource, challenge.accepts[0]);
  return Buffer.concat([
    Buffer.from([2]),
    u64(1n),
    Buffer.from([8]),
    u64(5n),
    Buffer.from(AccountAddress.fromBase58(BOB).decodedAddress),
    u64(1_500_000n),
    Buffer.from(reference),
    Buffer.from([0]),
  ]).toString("hex");
}

function headerOf(text: string): Record<string, unknown> {
  const m = /\nx402 PAYMENT-SIGNATURE ([A-Za-z0-9+/=]+)$/.exec(text);
  assert.ok(m, text);
  return JSON.parse(Buffer.from(m[1], "base64").toString("utf8")) as Record<string, unknown>;
}

test("x402: a paid challenge's PAYMENT-SIGNATURE carries the agent's claim on that transaction", async () => {
  const { node } = mockNode({ view: ok(returned("view", "typical")) }, TYPICAL_NOW);
  const c = x402Challenge();
  claims.length = 0;
  const r = await ccdPay({ x402: c }, { guard: GUARD, node, schema, sponsor: ALICE, sender: sender({ kind: "final", events: [paidFor(c)], tx_hash: HASH }).sender, claim });
  assert.equal(r.status, "paid");
  assert.deepEqual(claims, [claimMessage(TESTNET, HASH)]);
  assert.equal(claimMessage(TESTNET, HASH), `concordium-spend-guard/x402/claim/v1/${TESTNET}/${HASH}`);
  assert.deepEqual(headerOf(r.text), { x402Version: 2, resource: c.resource, accepted: c.accepts[0], payload: { txHash: HASH, claim: SIG } });
  // On a local chain the claim names that chain.
  const LOCAL = "ccd:12121212121212121212121212121212";
  const local = x402Challenge({ network: LOCAL });
  claims.length = 0;
  await ccdPay({ x402: local }, { guard: GUARD, node, schema, sponsor: ALICE, network: LOCAL, sender: sender({ kind: "final", events: [paidFor(local)], tx_hash: HASH }).sender, claim });
  assert.deepEqual(claims, [claimMessage(LOCAL, HASH)]);
});

test("x402: without a claim signer nothing is paid; a claim that fails after paying says not to pay again", async () => {
  const { node } = mockNode({ view: ok(returned("view", "typical")) }, TYPICAL_NOW);
  const none = sender(new Error("must not be called"));
  await assert.rejects(
    ccdPay({ x402: x402Challenge() }, { guard: GUARD, node, schema, sponsor: ALICE, sender: none.sender }),
    /can't sign a claim, so it pays no x402 challenge/,
  );
  assert.deepEqual(none.sent, []);
  const c = x402Challenge();
  const broken = async () => {
    throw new Error("the key\nis gone");
  };
  const r = await ccdPay({ x402: c }, { guard: GUARD, node, schema, sponsor: ALICE, sender: sender({ kind: "final", events: [paidFor(c)], tx_hash: HASH }).sender, claim: broken });
  assert.equal(r.status, "paid");
  assert.doesNotMatch(r.text, /PAYMENT-SIGNATURE /);
  assert.match(r.text, new RegExp(`The claim couldn't be signed \\(the key\\\\nis gone\\), so there is no PAYMENT-SIGNATURE: do not pay again\\. To try the claim again, call pay with this x402 challenge and url, and paid_tx ${HASH}\\.$`));
  // A refused payment has no header, and nothing is claimed.
  claims.length = 0;
  const refused = await ccdPay({ x402: c }, { guard: GUARD, node, schema, sponsor: ALICE, sender: sender({ kind: "final", events: [event("Refused")], tx_hash: HASH }).sender, claim });
  assert.doesNotMatch(refused.text, /PAYMENT-SIGNATURE/);
  assert.deepEqual(claims, []);
});

const REGISTRY = { index: 12802n, subindex: 0n };

/** Our buyer's card for the vectors' typical guard: owned by its owner
 * (ALICE), paying through GUARD as its agent (BOB). */
function ourCard(over: { network?: string; guard?: GuardAddress; agentAccount?: string; owner?: string } = {}) {
  return cardBytes({
    network: over.network ?? TESTNET,
    registry: REGISTRY,
    cis8: TESTNET_CIS8,
    agentId: 1552n,
    owner: over.owner ?? ALICE,
    guard: over.guard ?? GUARD,
    agentAccount: over.agentAccount ?? BOB,
    name: "test buyer",
    description: "",
    version: "1",
  });
}

/** Our entry, anchoring `card`. */
function ourEntry(card: Uint8Array, over: Partial<AgentEntry> = {}): AgentEntry {
  return {
    tokenId: 1552n,
    owner: ALICE,
    agentUri: "https://example.test/card.json",
    metadataHash: cardHash(card),
    externalKey: null,
    wallet: ALICE,
    status: "Active",
    registeredAtMs: 1n,
    revokedAtMs: null,
    revocationReason: null,
    metadata: [],
    ...over,
  };
}

/** A registry that answers `answer` and records what it was asked. */
function reader(answer: AgentEntry | null | Error) {
  const asked: string[] = [];
  return {
    asked,
    readEntry: async (registry: GuardAddress, id: bigint) => {
      asked.push(`<${registry.index},${registry.subindex}> ${id}`);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

test("x402: a seller's buyer-badge extension is echoed with our badge, or refused before paying when we have none", async () => {
  const { node } = mockNode({ view: ok(returned("view", "typical")) }, TYPICAL_NOW);
  const card = ourCard();
  const buyer = { agentTokenId: "1552", card };
  const { readEntry } = reader(ourEntry(card));
  const ask = { info: { required: true, registry: "<12802,0>" }, schema: { type: "object" } };
  const other = { info: { x: 1 }, schema: {} };
  const c = { ...x402Challenge(), extensions: { [BUYER_EXTENSION]: ask, bazaar: other } };
  const r = await ccdPay({ x402: c }, { guard: GUARD, node, schema, sponsor: ALICE, sender: sender({ kind: "final", events: [paidFor(c)], tx_hash: HASH }).sender, claim, buyer, readEntry });
  assert.equal(r.status, "paid");
  assert.deepEqual(headerOf(r.text).extensions, {
    [BUYER_EXTENSION]: { info: { required: true, registry: "<12802,0>", agentTokenId: "1552", card: Buffer.from(card).toString("base64") }, schema: { type: "object" } },
    bazaar: other,
  });

  const refusals: [string, unknown, RegExp][] = [
    ["no badge to show", { [BUYER_EXTENSION]: ask }, /sells only to agents with a badge, and this tool has no Agent Card configured/],
    ["no info", { [BUYER_EXTENSION]: { schema: {} } }, /extension has no info/],
    ["a buyer already named", { [BUYER_EXTENSION]: { info: { ...ask.info, agentTokenId: "9" }, schema: {} } }, /already names a buyer/],
    ["a card already given", { [BUYER_EXTENSION]: { info: { ...ask.info, card: "e30=" }, schema: {} } }, /already names a buyer/],
    ["extensions not an object", [1], /extensions are not an object/],
  ];
  for (const [name, extensions, why] of refusals) {
    const none = sender(new Error("must not be called"));
    const b = name === "no badge to show" ? null : buyer;
    await assert.rejects(
      ccdPay({ x402: { ...x402Challenge(), extensions } }, { guard: GUARD, node, schema, sponsor: ALICE, sender: none.sender, claim, buyer: b, readEntry }),
      why,
      name,
    );
    assert.deepEqual(none.sent, [], name);
  }
  // Optional, and we have no badge: paid, and echoed as it came.
  const optional = { ...x402Challenge(), extensions: { [BUYER_EXTENSION]: { info: { required: false }, schema: {} } } };
  const o = await ccdPay({ x402: optional }, { guard: GUARD, node, schema, sponsor: ALICE, sender: sender({ kind: "final", events: [paidFor(optional)], tx_hash: HASH }).sender, claim });
  assert.deepEqual(headerOf(o.text).extensions, optional.extensions);
  // No extensions: none in the header.
  const plainChallenge = x402Challenge();
  const noRead = reader(new Error("must not be read"));
  const p = await ccdPay({ x402: plainChallenge }, { guard: GUARD, node, schema, sponsor: ALICE, sender: sender({ kind: "final", events: [paidFor(plainChallenge)], tx_hash: HASH }).sender, claim, buyer, readEntry: noRead.readEntry });
  assert.equal("extensions" in headerOf(p.text), false);
  // A challenge that doesn't ask for a badge doesn't read our entry.
  assert.deepEqual(noRead.asked, []);
});

test("x402: our own badge is checked before a seller that asks for one is paid", async () => {
  const { node } = mockNode({ view: ok(returned("view", "typical")) }, TYPICAL_NOW);
  const card = ourCard();
  const buyer = { agentTokenId: "1552", card };
  const ask = (info: Record<string, unknown> = {}) => ({
    ...x402Challenge(),
    extensions: { [BUYER_EXTENSION]: { info: { required: true, registry: "<12802,0>", ...info }, schema: {} } },
  });
  const paid = (c: ReturnType<typeof ask>) => sender({ kind: "final", events: [paidFor(c as never)], tx_hash: HASH }).sender;

  // It holds: paid, and our entry was read from the guard's registry.
  const good = reader(ourEntry(card));
  const r = await ccdPay({ x402: ask() }, { guard: GUARD, node, schema, sponsor: ALICE, sender: paid(ask()), claim, buyer, readEntry: good.readEntry });
  assert.equal(r.status, "paid", r.text);
  assert.deepEqual(good.asked, ["<12802,0> 1552"]);

  // Each way it can fail, when the badge is required: refused, nothing sent.
  const other = "3LJ1gLe2K1fxnVr66YbkBijJLYGBSp3wmV8VadGzb1TzcXNtAV";
  const fails: [string, { entry: AgentEntry | null | Error; card?: Uint8Array; info?: Record<string, unknown> }, RegExp][] = [
    ["revoked", { entry: ourEntry(card, { status: "Revoked" }) }, /\(the entry is revoked\)/],
    ["not registered", { entry: null }, /\(agent 1552 isn't registered\)/],
    ["unreadable", { entry: new Error("node\ndown") }, /\(our entry couldn't be read: node\\ndown\)/],
    ["card changed after anchoring", { entry: ourEntry(card), card: ourCard({ agentAccount: ALICE }) }, /the card's SHA-256 is [0-9a-f]{64}, the entry's metadata_hash/],
    ["card names another guard", { entry: ourEntry(ourCard({ guard: { index: 1n, subindex: 8n } })), card: ourCard({ guard: { index: 1n, subindex: 8n } }) }, /the card names guard \\"ccd:[0-9a-f]{32}:1\.8\\", not ccd:[0-9a-f]{32}:1\.7/],
    ["the agent changed", { entry: ourEntry(ourCard({ agentAccount: other })), card: ourCard({ agentAccount: other }) }, /the card names the account .*, the guard's agent is 3Cn4s3/],
    ["entry owned by someone else", { entry: ourEntry(ourCard({ owner: other }), { owner: other }), card: ourCard({ owner: other }) }, /the guard's owner 35G83k.* isn't the entry's owner 3LJ1gL/],
    ["another registry", { entry: ourEntry(card), info: { registry: "<99,0>" } }, /\(the seller checks badges in <99,0>, and ours is in <12802,0>\)/],
    ["no registry named", { entry: ourEntry(card), info: { registry: undefined } }, /\(the seller names no registry for badges, and ours is in <12802,0>\)/],
  ];
  for (const [name, f, why] of fails) {
    const none = sender(new Error("must not be called"));
    const c = ask(f.info);
    await assert.rejects(
      ccdPay({ x402: c }, { guard: GUARD, node, schema, sponsor: ALICE, sender: none.sender, claim, buyer: { ...buyer, card: f.card ?? card }, readEntry: reader(f.entry).readEntry }),
      (e: Error) => {
        assert.match(e.message, /^the seller sells only to agents with a badge, and ours doesn't hold \(.*\): nothing was paid$/, name);
        assert.match(e.message, why, name);
        return true;
      },
      name,
    );
    assert.deepEqual(none.sent, [], name);
  }

  // Asked for but not required: paid with no badge rather than a failing one.
  const optional = ask({ required: false });
  const o = await ccdPay({ x402: optional }, { guard: GUARD, node, schema, sponsor: ALICE, sender: paid(optional), claim, buyer, readEntry: reader(ourEntry(card, { status: "Revoked" })).readEntry });
  assert.equal(o.status, "paid", o.text);
  assert.deepEqual(headerOf(o.text).extensions, optional.extensions);
  // And with a badge that holds, it's shown.
  const shown = await ccdPay({ x402: optional }, { guard: GUARD, node, schema, sponsor: ALICE, sender: paid(optional), claim, buyer, readEntry: reader(ourEntry(card)).readEntry });
  assert.equal((headerOf(shown.text).extensions as Record<string, { info: { card: string } }>)[BUYER_EXTENSION].info.card, Buffer.from(card).toString("base64"));

  // Without a way to read the registry, a badge is never shown unchecked.
  const none = sender(new Error("must not be called"));
  await assert.rejects(
    ccdPay({ x402: ask() }, { guard: GUARD, node, schema, sponsor: ALICE, sender: none.sender, claim, buyer }),
    /can't read the registry, so it can't check its own badge/,
  );
  assert.deepEqual(none.sent, []);

  // On a local chain the card must name that chain.
  const LOCAL = "ccd:12121212121212121212121212121212";
  const local = { ...x402Challenge({ network: LOCAL }), extensions: ask().extensions };
  const localCard = ourCard({ network: LOCAL });
  const l = await ccdPay({ x402: local }, { guard: GUARD, node, schema, sponsor: ALICE, network: LOCAL, sender: paid(local as never), claim, buyer: { ...buyer, card: localCard }, readEntry: reader(ourEntry(localCard)).readEntry });
  assert.equal(l.status, "paid", l.text);
  await assert.rejects(
    ccdPay({ x402: local }, { guard: GUARD, node, schema, sponsor: ALICE, network: LOCAL, sender: none.sender, claim, buyer, readEntry: reader(ourEntry(card)).readEntry }),
    /ours doesn't hold/,
  );
});

// ---- x402: claiming a payment made earlier (paid_tx) -------------------------

const GUARD_ADDR = ContractAddress.create(1n, 7n);
const REGISTRY_ADDR = ContractAddress.create(12802n, 0n);
const PAID_TX = "e1".repeat(32);

/** A `Paid` for `challenge`'s first entry, as the guard logs it: request
 * 9, then the entry's agent, payee and amount unless changed, the
 * challenge's reference unless changed, and the mode (1 is `Approved`). */
function paidEvent(
  challenge: ReturnType<typeof x402Challenge>,
  over: { mode?: number; agent?: bigint; to?: string; amount?: bigint; reference?: Uint8Array } = {},
) {
  const u64 = (n: bigint) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(n);
    return b;
  };
  return Buffer.concat([
    Buffer.from([2]),
    u64(9n),
    Buffer.from([8]),
    u64(over.agent ?? 5n),
    Buffer.from(AccountAddress.fromBase58(over.to ?? BOB).decodedAddress),
    u64(over.amount ?? 1_500_000n),
    Buffer.from(over.reference ?? challengeReference(2, challenge.resource, challenge.accepts[0])),
    Buffer.from([over.mode ?? 1]),
  ]).toString("hex");
}

/** A finalized `approve` (or `pay`) of GUARD that logged `events` and sent
 * `amount` to `to`, as the SDK reports it. */
function summaryOf(o: {
  events: string[];
  entrypoint?: string;
  to?: string;
  amount?: bigint;
  hash?: string;
  guard?: ContractAddress.Type;
  failed?: boolean;
  expiresAtMs?: bigint;
}) {
  const guard = o.guard ?? GUARD_ADDR;
  const base = {
    type: TransactionSummaryType.AccountTransaction,
    hash: TransactionHash.fromHexString(o.hash ?? PAID_TX),
    index: 0n,
    energyCost: Energy.create(1800n),
    cost: 1n,
    sender: AccountAddress.fromBase58(ALICE),
  };
  if (o.failed) {
    return { ...base, transactionType: TransactionKindString.Failed, rejectReason: null } as never;
  }
  return {
    ...base,
    transactionType: TransactionKindString.Update,
    events: [
      { tag: TransactionEventTag.Interrupted, address: guard, events: [] },
      {
        tag: TransactionEventTag.Updated,
        address: REGISTRY_ADDR,
        instigator: { type: "AddressContract", address: guard },
        amount: CcdAmount.fromMicroCcd(0n),
        contractVersion: 1,
        message: Parameter.empty(),
        receiveName: ReceiveName.fromString("cis8004.agentOf"),
        events: [],
      },
      { tag: TransactionEventTag.Resumed, address: guard, success: true },
      { tag: TransactionEventTag.Interrupted, address: guard, events: [] },
      { tag: TransactionEventTag.Transferred, from: guard, to: AccountAddress.fromBase58(o.to ?? BOB), amount: CcdAmount.fromMicroCcd(o.amount ?? 1_500_000n) },
      { tag: TransactionEventTag.Resumed, address: guard, success: true },
      {
        tag: TransactionEventTag.Updated,
        address: guard,
        instigator: { type: "AddressAccount", address: AccountAddress.fromBase58(ALICE) },
        amount: CcdAmount.fromMicroCcd(0n),
        contractVersion: 1,
        message: guardParameter(o.entrypoint ?? "approve", o.expiresAtMs),
        receiveName: ReceiveName.fromString(`ccd_spend_guard.${o.entrypoint ?? "approve"}`),
        events: o.events.map((e) => ContractEvent.fromHexString(e)),
      },
    ],
  } as never;
}

/** The guard's parameter for `pay`, or `approve` (the request id first), as
 * the facilitator reads it: its size, the token id's length byte and the
 * expiry, here as our tool sets it for the default challenge (600 s) at
 * these tests' chain time, TYPICAL_NOW. */
function guardParameter(entrypoint: string, expiresAtMs = BigInt(TYPICAL.expiresAtMs)): Parameter.Type {
  const b = Buffer.alloc(entrypoint === "approve" ? 97 : 89);
  const at = entrypoint === "approve" ? 8 : 0;
  b[at] = 8;
  b.writeBigUInt64LE(expiresAtMs, at + 81);
  return Parameter.fromBuffer(b);
}

/** Our node's answer for one hash, recording what was asked. */
function statusOf(answer: ItemStatus | Error) {
  const asked: string[] = [];
  return {
    asked,
    status: async (txHash: string) => {
      asked.push(txHash);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}
const finalized = (summary: unknown): ItemStatus => ({ kind: "finalized", summary: summary as never });

test("x402 with paid_tx: an approved payment of this challenge is claimed, and nothing is paid again", async () => {
  const { node, calls } = mockNode({ view: ok(returned("view", "typical")) }, TYPICAL_NOW);
  const c = x402Challenge();
  const none = sender(new Error("must not be called"));
  const look = statusOf(finalized(summaryOf({ events: [paidEvent(c)] })));
  claims.length = 0;
  const r = await ccdPay({ x402: c, paid_tx: PAID_TX }, { guard: GUARD, node, schema, sponsor: ALICE, sender: none.sender, claim, status: look.status });
  assert.equal(r.status, "paid");
  assert.deepEqual(none.sent, []);
  assert.deepEqual(look.asked, [PAID_TX]);
  // Only the guard's view was read from it: nothing else ran.
  assert.equal(calls.map((x) => x.entrypoint).join(), "view");
  assert.deepEqual(claims, [claimMessage(TESTNET, PAID_TX)]);
  assert.equal(r.tx_hash, PAID_TX);
  assert.equal(r.request_id, "9");
  assert.equal(r.reference, Buffer.from(challengeReference(2, c.resource, c.accepts[0])).toString("hex"));
  assert.match(r.text, new RegExp(`^paid: request 9 was approved and paid, 1\\.5 CCD to ${BOB} \\(agent 5\\); nothing was paid again\\nx402 reference ${r.reference}\\ntransaction ${PAID_TX}\\n`));
  assert.deepEqual(headerOf(r.text), { x402Version: 2, resource: c.resource, accepted: c.accepts[0], payload: { txHash: PAID_TX, claim: SIG } });

  // An earlier pay whose answer was lost is claimed the same way.
  const lost = statusOf(finalized(summaryOf({ entrypoint: "pay", events: [paidEvent(c, { mode: 0 })] })));
  const l = await ccdPay({ x402: c, paid_tx: PAID_TX }, { guard: GUARD, node, schema, sponsor: ALICE, sender: none.sender, claim, status: lost.status });
  assert.match(l.text, /^paid: request 9 was paid, 1\.5 CCD/);
  assert.equal((headerOf(l.text).payload as { txHash: string }).txHash, PAID_TX);

  // On a local chain the claim names that chain.
  const LOCAL = "ccd:12121212121212121212121212121212";
  const local = x402Challenge({ network: LOCAL });
  claims.length = 0;
  await ccdPay({ x402: local, paid_tx: PAID_TX }, { guard: GUARD, node, schema, sponsor: ALICE, network: LOCAL, sender: none.sender, claim, status: statusOf(finalized(summaryOf({ events: [paidEvent(local)] }))).status });
  assert.deepEqual(claims, [claimMessage(LOCAL, PAID_TX)]);
});

test("x402 with paid_tx (n18): a payment whose request has expired paid an earlier challenge, so no claim is signed; one still running is claimed", async () => {
  // The reference names the resource and its terms, not the moment: an old
  // payment of the same report at the same price matches this challenge.
  const { node } = mockNode({ view: ok(returned("view", "typical")) }, TYPICAL_NOW);
  const c = x402Challenge();
  for (const [name, expiresAtMs] of [
    ["at its expiry, as the guard counts it", BigInt(TYPICAL_NOW)],
    ["three days old", BigInt(TYPICAL_NOW) - 3n * 86_400_000n],
  ] as const) {
    for (const entrypoint of ["approve", "pay"]) {
      const none = sender(new Error("must not be called"));
      claims.length = 0;
      const status = statusOf(finalized(summaryOf({ entrypoint, events: [paidEvent(c, { mode: entrypoint === "pay" ? 0 : 1 })], expiresAtMs }))).status;
      await assert.rejects(
        ccdPay({ x402: c, paid_tx: PAID_TX }, { guard: GUARD, node, schema, sponsor: ALICE, sender: none.sender, claim, status }),
        new RegExp(`^Error: transaction ${PAID_TX} paid an earlier request: the request it paid expired at ${new Date(Number(expiresAtMs)).toISOString().replace(/\./g, "\\.")}$`),
        `${name}, ${entrypoint}`,
      );
      assert.deepEqual(claims, [], name);
      assert.deepEqual(none.sent, [], name);
    }
  }
  // A millisecond before its expiry it still buys this challenge.
  claims.length = 0;
  const live = statusOf(finalized(summaryOf({ events: [paidEvent(c)], expiresAtMs: BigInt(TYPICAL_NOW) + 1n }))).status;
  const r = await ccdPay({ x402: c, paid_tx: PAID_TX }, { guard: GUARD, node, schema, sponsor: ALICE, sender: sender(new Error("no")).sender, claim, status: live });
  assert.equal(r.status, "paid");
  assert.deepEqual(claims, [claimMessage(TESTNET, PAID_TX)]);
});

test("x402 with paid_tx (n19): a request set to outlast the challenge was made by calling the guard directly, so no claim is signed, as our facilitator would refuse it", async () => {
  // Our tool sets a request's expiry to chain time plus the challenge's
  // maxTimeoutSeconds (600 s by default here); a buyer calling the guard
  // itself can choose up to seven days. The facilitator allows a minute of
  // slack for two nodes' clocks, and so does the tool.
  const { node } = mockNode({ view: ok(returned("view", "typical")) }, TYPICAL_NOW);
  const c = x402Challenge();
  const now = BigInt(TYPICAL_NOW);
  for (const entrypoint of ["approve", "pay"]) {
    const mode = entrypoint === "pay" ? 0 : 1;
    const status = (expiresAtMs: bigint) => statusOf(finalized(summaryOf({ entrypoint, events: [paidEvent(c, { mode })], expiresAtMs }))).status;
    // At the bound it is claimed.
    claims.length = 0;
    const r = await ccdPay({ x402: c, paid_tx: PAID_TX }, { guard: GUARD, node, schema, sponsor: ALICE, sender: sender(new Error("no")).sender, claim, status: status(now + 660_000n) });
    assert.equal(r.status, "paid", entrypoint);
    assert.deepEqual(claims, [claimMessage(TESTNET, PAID_TX)], entrypoint);
    // A millisecond past it, and seven days out: refused, and nothing signed.
    for (const expiresAtMs of [now + 660_001n, now + 7n * 86_400_000n]) {
      const none = sender(new Error("must not be called"));
      claims.length = 0;
      await assert.rejects(
        ccdPay({ x402: c, paid_tx: PAID_TX }, { guard: GUARD, node, schema, sponsor: ALICE, sender: none.sender, claim, status: status(expiresAtMs) }),
        new RegExp(
          `^Error: transaction ${PAID_TX} paid a request set to outlast this challenge: the request it paid expires at ${new Date(Number(expiresAtMs)).toISOString().replace(/\./g, "\\.")}, more than the challenge's 600 s after our node's time$`,
        ),
        `${entrypoint} expiring at ${expiresAtMs}`,
      );
      assert.deepEqual(claims, [], `${entrypoint} expiring at ${expiresAtMs}`);
      assert.deepEqual(none.sent, []);
    }
  }
  // The bound is this challenge's own timeout: at 60 s, two minutes out is
  // claimed and a millisecond more isn't.
  const short = x402Challenge({ maxTimeoutSeconds: 60 });
  const at = (ms: bigint) => statusOf(finalized(summaryOf({ events: [paidEvent(short)], expiresAtMs: now + ms }))).status;
  claims.length = 0;
  const ok60 = await ccdPay({ x402: short, paid_tx: PAID_TX }, { guard: GUARD, node, schema, sponsor: ALICE, sender: sender(new Error("no")).sender, claim, status: at(120_000n) });
  assert.equal(ok60.status, "paid");
  await assert.rejects(
    ccdPay({ x402: short, paid_tx: PAID_TX }, { guard: GUARD, node, schema, sponsor: ALICE, sender: sender(new Error("no")).sender, claim, status: at(120_001n) }),
    /paid a request set to outlast this challenge: .*more than the challenge's 60 s after our node's time$/,
  );
  assert.equal(claims.length, 1);
});

test("x402 with paid_tx: anything but this challenge's payment by the guard is refused before the claim is signed", async () => {
  const { node } = mockNode({ view: ok(returned("view", "typical")) }, TYPICAL_NOW);
  const c = x402Challenge();
  const other = "3LJ1gLe2K1fxnVr66YbkBijJLYGBSp3wmV8VadGzb1TzcXNtAV";
  const cases: [string, ItemStatus | Error, RegExp][] = [
    ["unknown to our node", { kind: "absent" }, new RegExp(`our node doesn't know transaction ${PAID_TX}`)],
    ["not final", { kind: "pending" }, /isn't final yet: call again once it is/],
    ["a summary the SDK can't read", { kind: "finalized", summary: null }, /unknown to this SDK/],
    ["the node fails", new Error("node down"), /node down/],
    ["another transaction's summary", finalized(summaryOf({ events: [paidEvent(c)], hash: "e2".repeat(32) })), /our node answered for another transaction/],
    ["a failed transaction", finalized(summaryOf({ events: [], failed: true })), /is not one payment by the guard: the transaction failed/],
    ["another guard", finalized(summaryOf({ events: [paidEvent(c)], guard: ContractAddress.create(1n, 8n) })), /is not one payment by the guard: the guard didn't run/],
    ["a refusal", finalized(summaryOf({ entrypoint: "pay", events: [event("Refused")] })), /is not one payment by the guard: the guard logged Refused, not one payment/],
    ["another challenge", finalized(summaryOf({ events: [paidEvent(c, { reference: new Uint8Array(32).fill(7) })] })), /didn't pay this challenge: the payment was for another challenge/],
    ["another amount", finalized(summaryOf({ events: [paidEvent(c, { amount: 1n })], amount: 1n })), /didn't pay this challenge: the guard paid another amount/],
    ["another payee", finalized(summaryOf({ events: [paidEvent(c, { to: other })], to: other })), /didn't pay this challenge: the guard paid another account/],
    ["another agent", finalized(summaryOf({ events: [paidEvent(c, { agent: 6n })] })), /didn't pay this challenge: the guard paid for another agent/],
    ["approve logged as autonomous", finalized(summaryOf({ events: [paidEvent(c, { mode: 0 })] })), /approve paid as Autonomous/],
  ];
  for (const [name, answer, why] of cases) {
    const none = sender(new Error("must not be called"));
    claims.length = 0;
    await assert.rejects(
      ccdPay({ x402: c, paid_tx: PAID_TX }, { guard: GUARD, node, schema, sponsor: ALICE, sender: none.sender, claim, status: statusOf(answer).status }),
      why,
      name,
    );
    assert.deepEqual(claims, [], name);
    assert.deepEqual(none.sent, [], name);
  }
  // A challenge the guard can't pay isn't claimed either: it's refused
  // before our node is asked.
  const look = statusOf(new Error("must not be asked"));
  await assert.rejects(
    ccdPay({ x402: x402Challenge({ extra: { agentRegistry: "<12801,0>", agentTokenId: "5" } }), paid_tx: PAID_TX }, { guard: GUARD, node, schema, sponsor: ALICE, sender: sender(new Error("no")).sender, claim, status: look.status }),
    /is not the guard's <12802,0>/,
  );
  assert.deepEqual(look.asked, []);
  // Without a way to read transactions, or to sign a claim, nothing is claimed.
  await assert.rejects(
    ccdPay({ x402: c, paid_tx: PAID_TX }, { guard: GUARD, node, schema, sponsor: ALICE, sender: sender(new Error("no")).sender, claim }),
    /can't read transactions, so it can't claim a payment made earlier/,
  );
  await assert.rejects(
    ccdPay({ x402: c, paid_tx: PAID_TX }, { guard: GUARD, node, schema, sponsor: ALICE, sender: sender(new Error("no")).sender, status: statusOf(finalized(summaryOf({ events: [paidEvent(c)] }))).status }),
    /can't sign a claim/,
  );
});

test("x402 with paid_tx: our badge goes with the claim, and one that fails is a note, since the money has moved", async () => {
  const { node } = mockNode({ view: ok(returned("view", "typical")) }, TYPICAL_NOW);
  const card = ourCard();
  const buyer = { agentTokenId: "1552", card };
  const ask = (required: boolean) => ({
    ...x402Challenge(),
    extensions: { [BUYER_EXTENSION]: { info: { required, registry: "<12802,0>" }, schema: {} } },
  });
  const run = (c: ReturnType<typeof ask>, entry: AgentEntry) =>
    ccdPay({ x402: c, paid_tx: PAID_TX }, {
      guard: GUARD,
      node,
      schema,
      sponsor: ALICE,
      sender: sender(new Error("must not be called")).sender,
      claim,
      buyer,
      readEntry: reader(entry).readEntry,
      status: statusOf(finalized(summaryOf({ events: [paidEvent(c as never)] }))).status,
    });
  // It holds: the badge goes with the claim.
  const good = await run(ask(true), ourEntry(card));
  assert.equal((headerOf(good.text).extensions as Record<string, { info: { card: string } }>)[BUYER_EXTENSION].info.card, Buffer.from(card).toString("base64"));
  assert.doesNotMatch(good.text, /will refuse/);
  // Required, and ours fails now: still claimed, with the reason.
  const revoked = await run(ask(true), ourEntry(card, { status: "Revoked" }));
  assert.equal(revoked.status, "paid");
  assert.match(revoked.text, /\nthe seller sells only to agents with a badge, and ours doesn't hold \(the entry is revoked\): the seller will refuse the resource until it does\nx402 PAYMENT-SIGNATURE /);
  // Asked for, not required: echoed as it came, with no failing badge.
  const optional = ask(false);
  const o = await run(optional, ourEntry(card, { status: "Revoked" }));
  assert.deepEqual(headerOf(o.text).extensions, optional.extensions);
  assert.doesNotMatch(o.text, /will refuse/);
});

test("x402: a payment held for a human says how to claim it once approved; a direct one doesn't", async () => {
  const { node } = mockNode({ view: ok(returned("view", "typical")) }, TYPICAL_NOW);
  const c = x402Challenge();
  const u64 = (n: bigint) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(n);
    return b;
  };
  // Held: request 9, agent 5, to BOB, 1.5 CCD, the first reason, a hash.
  const held = Buffer.concat([Buffer.from([1]), u64(9n), Buffer.from([8]), u64(5n), Buffer.from(AccountAddress.fromBase58(BOB).decodedAddress), u64(1_500_000n), Buffer.from([0]), Buffer.alloc(32, 0x5a)]).toString("hex");
  claims.length = 0;
  const r = await ccdPay({ x402: c }, { guard: GUARD, node, schema, sponsor: ALICE, sender: sender({ kind: "final", events: [held], tx_hash: HASH }).sender, claim });
  assert.equal(r.status, "pending");
  assert.match(r.text, /\nOnce it is approved, call pay with this same x402 challenge and url, and paid_tx set to the approval's transaction hash: that pays nothing again, and gives the PAYMENT-SIGNATURE\.\nx402 reference /);
  assert.doesNotMatch(r.text, /PAYMENT-SIGNATURE [A-Za-z0-9+/=]/);
  assert.deepEqual(claims, []);
  const d = await ccdPay(direct, { guard: GUARD, node, schema, sponsor: ALICE, sender: sender({ kind: "final", events: [held], tx_hash: HASH }).sender });
  assert.doesNotMatch(d.text, /paid_tx/);
});

// ---- x402: the payee's card binds the server --------------------------------

/** The payee's card for agent `id`, owned by BOB, listing `url`. */
function payeeCard(over: { id?: bigint; url?: string; owner?: string } = {}) {
  return sellerCardBytes({
    network: TESTNET,
    registry: REGISTRY,
    cis8: TESTNET_CIS8,
    agentId: over.id ?? 5n,
    owner: over.owner ?? BOB,
    url: over.url ?? "https://api.example.test",
    name: "test seller",
    description: "",
    version: "1",
  });
}

/** The payee's entry, anchoring `card`. */
function payeeEntry(card: Uint8Array, over: Partial<AgentEntry> = {}): AgentEntry {
  return { ...ourEntry(card), tokenId: 5n, owner: BOB, wallet: BOB, ...over };
}

/** A registry with one entry per agent. */
function readerOf(entries: Map<bigint, AgentEntry | Error>) {
  const asked: string[] = [];
  return {
    asked,
    readEntry: async (registry: GuardAddress, id: bigint) => {
      asked.push(`<${registry.index},${registry.subindex}> ${id}`);
      const e = entries.get(id);
      if (e instanceof Error) throw e;
      return e ?? null;
    },
  };
}

/** The test challenge, carrying `card` as agent `shown`'s. */
function withCard(card: Uint8Array, shown = 5n, over: Record<string, unknown> = {}) {
  return { ...x402Challenge(over), extensions: payeeExtension(shown, card) };
}

test("the seller's card lists its origin; origins are https, or http on this machine", () => {
  const card = JSON.parse(Buffer.from(payeeCard()).toString("utf8"));
  assert.deepEqual(card.services, [{ name: "web", endpoint: "https://api.example.test/" }]);
  assert.deepEqual(cardOrigins(card), ["https://api.example.test"]);
  assert.deepEqual(cardOrigins({ services: [{ endpoint: "http://api.example.test/" }, { endpoint: 5 }, "x", { endpoint: "http://[::1]:9/" }] }), ["http://[::1]:9"]);
  assert.deepEqual(cardOrigins({}), []);
  assert.equal(webOrigin("https://API.example.test:443/a?b#c"), "https://api.example.test");
  assert.equal(webOrigin("https://api.example.test:8443/"), "https://api.example.test:8443");
  for (const local of ["http://127.0.0.1:8403/report", "http://localhost:1/", "http://[::1]:2/"]) {
    assert.notEqual(webOrigin(local), null, local);
  }
  for (const bad of ["http://api.example.test/", "http://127.0.0.2/", "ftp://a.test/", "https://u:p@a.test/", "https://u@a.test/", "not a url", "data:text/plain,x"]) {
    assert.equal(webOrigin(bad), null, bad);
  }
  assert.throws(() => payeeCard({ url: "http://api.example.test" }), /https, or http on this machine/);
});

test("x402: the payee's card must back the server that answered, before anything is paid", async () => {
  const { node } = mockNode({ view: ok(returned("view", "typical")) }, TYPICAL_NOW);
  const card = payeeCard();
  const deps = (readEntry: ReturnType<typeof readerOf>["readEntry"], s = sender(new Error("must not be called"))) => ({
    guard: GUARD, node, schema, sponsor: ALICE, sender: s.sender, claim, readEntry, checkPayee: true,
  });
  const honest = readerOf(new Map([[5n, payeeEntry(card)]]));
  const c = withCard(card);
  const r = await ccdPay({ x402: c, url: "https://api.example.test/data?q=1" }, deps(honest.readEntry, sender({ kind: "final", events: [paidFor(c)], tx_hash: HASH })));
  assert.equal(r.status, "paid", r.text);
  assert.deepEqual(honest.asked, ["<12802,0> 5"], "the payee's entry, read from the guard's registry");
  // The seller's card isn't sent back: the seller has it.
  assert.equal(headerOf(r.text).extensions, undefined);
  const ext = withCard(card);
  (ext.extensions as Record<string, unknown>).bazaar = { info: {} };
  const echoed = await ccdPay({ x402: ext, url: "https://api.example.test/data" }, deps(honest.readEntry, sender({ kind: "final", events: [paidFor(ext)], tx_hash: HASH })));
  assert.deepEqual(Object.keys(headerOf(echoed.text).extensions as object), ["bazaar"]);

  // A look-alike at its own origin, naming the real agent and its wallet:
  // the guard would pay the real seller, for nothing.
  const lookalike = readerOf(new Map([[5n, payeeEntry(card)]]));
  // The bench's borrowed badge: a look-alike's own agent 6, its entry
  // anchoring the real seller's card.
  const borrowed = readerOf(new Map([[6n, payeeEntry(card, { tokenId: 6n, owner: ALICE, wallet: ALICE })]]));
  // The bench's changed card: the bytes shown aren't the ones anchored.
  const changed = readerOf(new Map([[5n, payeeEntry(payeeCard({ url: "https://old.example.test" }))]]));
  const cases: [string, unknown, string | undefined, ReturnType<typeof readerOf>, RegExp][] = [
    ["no url", c, undefined, honest, /give url, the URL that answered with this 402/],
    ["a look-alike naming the real agent", c, "https://api-example.test/data", lookalike, /the 402 from https:\/\/api-example\.test sells a resource at https:\/\/api\.example\.test\/data/],
    ["a look-alike that also claims the real resource url", withCard(card), "https://lookalike.test/data", lookalike, /the 402 from https:\/\/lookalike\.test sells a resource/],
    ["a look-alike at its own resource url", { ...withCard(card), resource: { url: "https://lookalike.test/data" } }, "https://lookalike.test/data", lookalike, /agent 5's card lists https:\/\/api\.example\.test, not https:\/\/lookalike\.test/],
    ["a borrowed badge", { ...withCard(card, 6n, { payTo: ALICE, extra: { feePayer: ALICE, agentRegistry: "<12802,0>", agentTokenId: "6" } }) }, "https://api.example.test/data", borrowed, /agent 6: the card has 0 registrations as agent 6/],
    ["a card changed after anchoring", c, "https://api.example.test/data", changed, /agent 5: the card's SHA-256 is/],
    ["a revoked payee", c, "https://api.example.test/data", readerOf(new Map([[5n, payeeEntry(card, { status: "Revoked" })]])), /agent 5: the entry is revoked/],
    ["an unregistered payee", c, "https://api.example.test/data", readerOf(new Map()), /agent 5: agent 5 isn't registered/],
    ["an unreadable entry", c, "https://api.example.test/data", readerOf(new Map([[5n, new Error("node down")]])), /agent 5's entry couldn't be read: node down/],
    ["no card", x402Challenge(), "https://api.example.test/data", honest, /carries no concordium-payee-card extension/],
    ["another agent's card", withCard(card, 7n), "https://api.example.test/data", honest, /the 402 pays agent 5 and shows agent 7's card/],
    ["plain http elsewhere", { ...withCard(card), resource: { url: "http://api.example.test/data" } }, "http://api.example.test/data", honest, /isn't https, or http on this machine/],
    ["not base64", { ...c, extensions: { [PAYEE_EXTENSION]: { info: { agentTokenId: "5", card: "a b" } } } }, "https://api.example.test/data", honest, /card isn't base64/],
  ];
  for (const [name, challenge, url, registry, why] of cases) {
    const none = sender(new Error("must not be called"));
    await assert.rejects(
      ccdPay(url === undefined ? { x402: challenge } : { x402: challenge, url }, deps(registry.readEntry, none)),
      (e: Error) => {
        assert.match(e.message, why, name);
        assert.match(e.message, /[:;] nothing was paid$/, name);
        return true;
      },
      name,
    );
    assert.deepEqual(none.sent, [], name);
  }
  // Without readEntry the check can't run, so nothing is paid.
  await assert.rejects(
    ccdPay({ x402: c, url: "https://api.example.test/data" }, { ...deps(honest.readEntry), readEntry: undefined }),
    /can't read the registry, so it can't check the payee's card/,
  );
  // On this machine, over http, as in the demo.
  const local = payeeCard({ url: "http://127.0.0.1:8403" });
  const lc = { ...withCard(local), resource: { url: "http://127.0.0.1:8403/report" } };
  const l = await ccdPay({ x402: lc, url: "http://127.0.0.1:8403/report" }, deps(readerOf(new Map([[5n, payeeEntry(local)]])).readEntry, sender({ kind: "final", events: [paidFor(lc)], tx_hash: HASH })));
  assert.equal(l.status, "paid", l.text);
  // The seller's quotes come back escaped.
  const quoted = { ...withCard(card), resource: { url: "https://lookalike.test/\u202edata" } };
  await assert.rejects(ccdPay({ x402: quoted, url: "https://api.example.test/" }, deps(honest.readEntry)), (e: Error) => !/\u202e/.test(e.message));
});

test("x402 with paid_tx: the claim goes only to a server the payee's card lists, checked before the transaction is read", async () => {
  // A claim is what lets a seller settle the payment. A look-alike holding
  // it could hand it to the real seller and keep the resource.
  const { node } = mockNode({ view: ok(returned("view", "typical")) }, TYPICAL_NOW);
  const card = payeeCard();
  const c = withCard(card);
  const honest = readerOf(new Map([[5n, payeeEntry(card)]]));
  const none = sender(new Error("must not be called"));
  const deps = (readEntry: ReturnType<typeof readerOf>["readEntry"], status: ReturnType<typeof statusOf>["status"]) => ({
    guard: GUARD, node, schema, sponsor: ALICE, sender: none.sender, claim, readEntry, checkPayee: true, status,
  });
  claims.length = 0;
  const look = statusOf(finalized(summaryOf({ events: [paidEvent(c)] })));
  const r = await ccdPay({ x402: c, url: "https://api.example.test/data", paid_tx: PAID_TX }, deps(honest.readEntry, look.status));
  assert.equal(r.status, "paid", r.text);
  assert.deepEqual(claims, [claimMessage(TESTNET, PAID_TX)]);
  assert.deepEqual(honest.asked, ["<12802,0> 5"]);
  assert.deepEqual(look.asked, [PAID_TX]);

  const elsewhere = { ...withCard(card), resource: { url: "https://lookalike.test/data" } };
  const cases: [string, ReturnType<typeof withCard>, string | undefined, ReturnType<typeof readerOf>, RegExp][] = [
    ["no url", c, undefined, honest, /^give url, the URL that answered with this 402: the payee's card must list its origin; no claim was signed, and nothing was paid again$/],
    ["a look-alike passing on the real 402", c, "https://lookalike.test/data", honest, /the 402 from https:\/\/lookalike\.test sells a resource at https:\/\/api\.example\.test\/data\): no claim was signed, and nothing was paid again$/],
    ["a look-alike at its own resource url", elsewhere, "https://lookalike.test/data", honest, /agent 5's card lists https:\/\/api\.example\.test, not https:\/\/lookalike\.test\): no claim was signed/],
    // Its server may no longer be its own: fail closed, as for a payment.
    ["a payee revoked since", c, "https://api.example.test/data", readerOf(new Map([[5n, payeeEntry(card, { status: "Revoked" })]])), /agent 5: the entry is revoked\): no claim was signed/],
  ];
  for (const [name, challenge, url, registry, why] of cases) {
    claims.length = 0;
    const seen = statusOf(finalized(summaryOf({ events: [paidEvent(challenge)] })));
    await assert.rejects(
      ccdPay(url === undefined ? { x402: challenge, paid_tx: PAID_TX } : { x402: challenge, url, paid_tx: PAID_TX }, deps(registry.readEntry, seen.status)),
      (e: Error) => {
        assert.match(e.message, why, name);
        return true;
      },
      name,
    );
    assert.deepEqual(claims, [], name);
    assert.deepEqual(seen.asked, [], name);
  }
  assert.deepEqual(none.sent, []);
});

test("payeeCardProblems lists every problem of a card that fails as a badge", async () => {
  const card = payeeCard();
  const config = { registry: REGISTRY } as never;
  const from = requestFromChallenge(withCard(card), REGISTRY, 0, ALICE, TESTNET);
  const problems = await payeeCardProblems(
    "https://api.example.test/x",
    withCard(card),
    from,
    readerOf(new Map([[5n, payeeEntry(card, { status: "Revoked", agentUri: null })]])).readEntry,
    TESTNET,
    config,
  );
  assert.deepEqual(problems, ["agent 5: the entry is revoked", "agent 5: the entry has no agent_uri"]);
  assert.deepEqual(await payeeCardProblems("https://api.example.test/x", withCard(card), from, readerOf(new Map([[5n, payeeEntry(card)]])).readEntry, TESTNET, config), []);
  // A card with no services lists no server.
  const buyer = ourCard();
  const fromBuyer = requestFromChallenge(withCard(buyer, 1552n, { extra: { feePayer: ALICE, agentRegistry: "<12802,0>", agentTokenId: "1552" } }), REGISTRY, 0, ALICE, TESTNET);
  assert.deepEqual(
    await payeeCardProblems("https://api.example.test/x", withCard(buyer, 1552n), fromBuyer, readerOf(new Map([[1552n, ourEntry(buyer)]])).readEntry, TESTNET, config),
    ["agent 1552's card lists no server, not https://api.example.test"],
  );
});
