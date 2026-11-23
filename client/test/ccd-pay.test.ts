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
} from "../src/ccd-pay.ts";
import { serve } from "../src/mcp.ts";
import { TESTNET } from "../src/ccd-x402.ts";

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

test("pay takes an x402 challenge alone, or a payment field by field", () => {
  assert.deepEqual(parseCcdPayInput({ x402: { any: 1 } }), { x402: { any: 1 } });
  assert.throws(() => parseCcdPayInput({ x402: {}, amount: "1" }), /comes alone/);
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
  const r = await ccdPay({ x402: x402Challenge() }, { guard: GUARD, node, schema, sponsor: ALICE, sender: s.sender });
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
    ccdPay({ x402: elsewhere }, { guard: GUARD, node, schema, sponsor: ALICE, sender: none.sender }),
    /extra\.agentRegistry "<12801,0>" is not the guard's <12802,0>/,
  );
  assert.deepEqual(none.sent, []);
});

test("the signed pay expires within a minute, or sooner when the challenge's timeout is shorter", async () => {
  const { node } = mockNode({ view: ok(returned("view", "typical")) }, TYPICAL_NOW);
  const s = sender({ kind: "final", events: [event("Refused")], tx_hash: HASH });
  await ccdPay(direct, { guard: GUARD, node, schema, sponsor: ALICE, sender: s.sender });
  await ccdPay({ x402: x402Challenge() }, { guard: GUARD, node, schema, sponsor: ALICE, sender: s.sender });
  await ccdPay({ x402: x402Challenge({ maxTimeoutSeconds: 30 }) }, { guard: GUARD, node, schema, sponsor: ALICE, sender: s.sender });
  await ccdPay({ x402: x402Challenge({ maxTimeoutSeconds: 60 }) }, { guard: GUARD, node, schema, sponsor: ALICE, sender: s.sender });
  await ccdPay({ x402: x402Challenge({ maxTimeoutSeconds: 61 }) }, { guard: GUARD, node, schema, sponsor: ALICE, sender: s.sender });
  assert.deepEqual(s.windows, [TX_EXPIRY_S, 60, 30, 60, 60]);
  assert.equal(TX_EXPIRY_S, 60);
});

test("x402: a challenge naming another fee payer is refused before anything is signed", async () => {
  const { node } = mockNode({ view: ok(returned("view", "typical")) }, TYPICAL_NOW);
  const none = sender(new Error("must not be called"));
  await assert.rejects(
    ccdPay({ x402: x402Challenge() }, { guard: GUARD, node, schema, sponsor: BOB, sender: none.sender }),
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
  assert.deepEqual(Object.keys(CCD_PAY_TOOL.inputSchema.properties), ["x402", "payee_agent", "pay_to", "amount", "reference", "expires_in_s"]);
});
