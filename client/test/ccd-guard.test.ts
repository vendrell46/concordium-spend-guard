import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  MAX_EXPIRY_MS,
  type PaymentPayloadJson,
  accountJson,
  agentIdJson,
  decodeError,
  decodeOutcome,
  decodeReturnValue,
  encodeParameter,
  loadSchema,
  outcomeFromJson,
  payJson,
  payloadHash,
  timestampJson,
  u64,
} from "../src/ccd-guard.ts";

// Written by concordium/guard/tests/schema.rs from the contract's own types.
const VECTORS = new URL("../../concordium/vectors/client.json", import.meta.url);
const text = readFileSync(VECTORS, "utf8");

/** Every number as a bigint, as the SDK reads answers: a JSON number past
 * 2^53 would otherwise change. */
function parseBig(source: string): unknown {
  return JSON.parse(source, (_key, value, context?: { source: string }) =>
    typeof value === "number" ? BigInt(context!.source) : value,
  );
}

interface Vector {
  case: string;
  entrypoint: string;
  json: unknown;
  hex: string;
}
const big = parseBig(text) as {
  contract: string;
  parameters: Vector[];
  return_values: Vector[];
  errors: Vector[];
  payload_hashes: {
    case: string;
    guard: { index: bigint; subindex: bigint };
    payload: PaymentPayloadJson;
    hash: string;
  }[];
};
const plain = JSON.parse(text) as typeof big;
const schema = loadSchema();
const find = (list: Vector[], entrypoint: string, c: string) => {
  const v = list.find((x) => x.entrypoint === entrypoint && x.case === c);
  assert.ok(v, `${entrypoint}: ${c}`);
  return v;
};

test("the vectors cover what the tools send and read", () => {
  assert.equal(big.contract, "ccd_spend_guard");
  assert.deepEqual(new Set(big.parameters.map((v) => v.entrypoint)), new Set(["pay", "approve", "reject", "viewPending"]));
  assert.equal(big.return_values.length, 12);
  assert.equal(big.payload_hashes.length, 3);
});

for (const v of big.parameters) {
  test(`parameter ${v.entrypoint} (${v.case}): the SDK writes the contract's bytes`, () => {
    assert.equal(encodeParameter(schema, v.entrypoint, v.json).toString("hex"), v.hex);
  });
}

test("a request id past 2^53 read as a plain JSON number names another request", () => {
  // Why this file keeps ids as bigints: JSON.parse rounds 2^53 + 1 to 2^53.
  const v = find(plain.parameters, "approve", "request id above 2^53");
  assert.notEqual(encodeParameter(schema, "approve", v.json).toString("hex"), v.hex);
  const safe = find(plain.parameters, "approve", "agent 5");
  assert.equal(encodeParameter(schema, "approve", safe.json).toString("hex"), safe.hex);
});

for (const v of [...big.return_values]) {
  test(`return value ${v.entrypoint} (${v.case}): the SDK reads the contract's JSON`, () => {
    assert.deepEqual(decodeReturnValue(schema, v.entrypoint, Buffer.from(v.hex, "hex")), v.json);
  });
}

for (const v of big.errors) {
  test(`error ${v.entrypoint} (${v.case})`, () => {
    assert.deepEqual(decodeError(schema, v.entrypoint, Buffer.from(v.hex, "hex")), v.json);
  });
}

for (const v of big.payload_hashes) {
  test(`payload hash (${v.case}) is the guard's`, () => {
    assert.equal(payloadHash(schema, v.guard, v.payload), v.hash);
  });
}

test("a payload hash binds every field and the guard", () => {
  const v = big.payload_hashes[0];
  const changed: PaymentPayloadJson[] = [
    { ...v.payload, request_id: v.payload.request_id + 1n },
    { ...v.payload, payee_agent: agentIdJson(6) },
    { ...v.payload, amount: "1500001" },
    { ...v.payload, reference: [...v.payload.reference.slice(1), 0] },
    { ...v.payload, expires_at: timestampJson(1_795_003_600_001) },
  ];
  for (const p of changed) {
    assert.notEqual(payloadHash(schema, v.guard, p), v.hash);
  }
  assert.notEqual(payloadHash(schema, { index: v.guard.index, subindex: 1n }, v.payload), v.hash);
});

const payTo = (v: Vector) => (v.json as { pay_to: string }).pay_to;

test("payJson writes exactly the pinned pay parameter", () => {
  const ref = (n: number) => Uint8Array.from({ length: 32 }, (_, i) => (n < 0 ? i : n));
  const cases: [string, Parameters<typeof payJson>[0]][] = [
    [
      "agent 5",
      {
        payeeAgent: 5n,
        payTo: "3Cn4s3SJMEXMTroMva4pEM5WGER1CVKtj1nk6ypKwg7AJV6JqA",
        amountMicroCcd: 1_500_000n,
        reference: ref(0xab),
        expiresAtMs: 1_795_003_600_000,
      },
    ],
    [
      "agent 256, 1 microCCD, milliseconds",
      {
        payeeAgent: "256",
        payTo: payTo(find(plain.parameters, "pay", "agent 256, 1 microCCD, milliseconds")),
        amountMicroCcd: 1,
        reference: ref(0),
        expiresAtMs: 1_795_003_600_123,
      },
    ],
    [
      "largest",
      {
        payeeAgent: (1n << 64n) - 1n,
        payTo: payTo(find(plain.parameters, "pay", "largest")),
        amountMicroCcd: "18446744073709551615",
        reference: ref(-1),
        expiresAtMs: 253_402_300_799_999,
      },
    ],
  ];
  for (const [c, req] of cases) {
    const v = find(plain.parameters, "pay", c);
    assert.deepEqual(payJson(req, req.expiresAtMs - 3_600_000), v.json, c);
    assert.equal(encodeParameter(schema, "pay", payJson(req, req.expiresAtMs - 1)).toString("hex"), v.hex);
  }
});

test("what the guard answers becomes an outcome, ids exact", () => {
  const out = (entrypoint: "pay" | "approve", c: string) =>
    decodeOutcome(schema, entrypoint, Buffer.from(find(big.return_values, entrypoint, c).hex, "hex"));
  for (const ep of ["pay", "approve"] as const) {
    assert.deepEqual(out(ep, "Refused"), { kind: "Refused", requestId: 1n, reason: "PayToNotAgentWallet" });
    assert.deepEqual(out(ep, "Held"), {
      kind: "Held",
      requestId: (1n << 53n) + 1n,
      reason: "AboveThreshold",
      payloadHash: Buffer.from(Array.from({ length: 32 }, (_, i) => 255 - i)).toString("hex"),
    });
    assert.deepEqual(out(ep, "Paid"), {
      kind: "Paid",
      requestId: 3n,
      to: "3Cn4s3SJMEXMTroMva4pEM5WGER1CVKtj1nk6ypKwg7AJV6JqA",
      amount: 1_500_000n,
    });
    assert.deepEqual(out(ep, "Expired"), { kind: "Expired", requestId: 4n });
  }
});

test("a held payload read back from the guard approves the same bytes", () => {
  // viewPending's answer, as the SDK reads it, is what the approver's tool
  // sends back to approve: the round trip must keep the id past 2^53.
  const v = find(big.return_values, "viewPending", "held, request id above 2^53");
  const read = decodeReturnValue(schema, "viewPending", Buffer.from(v.hex, "hex")) as {
    Some: [{ payload: PaymentPayloadJson }];
  };
  const payload = read.Some[0].payload;
  assert.equal(payload.request_id, (1n << 53n) + 1n);
  assert.equal(
    encodeParameter(schema, "approve", payload).toString("hex"),
    find(big.parameters, "approve", "request id above 2^53").hex,
  );
  assert.equal(payloadHash(schema, { index: 1n, subindex: 7n }, payload), big.payload_hashes[2].hash);
});

test("an answer is read exactly: no bytes after it, none missing", () => {
  for (const ep of ["pay", "approve"] as const) {
    for (const c of ["Refused", "Held", "Paid", "Expired"]) {
      const hex = find(big.return_values, ep, c).hex;
      assert.ok(decodeOutcome(schema, ep, Buffer.from(hex, "hex")));
      assert.throws(() => decodeOutcome(schema, ep, Buffer.from(`${hex}00`, "hex")), /expected/, c);
      assert.throws(() => decodeOutcome(schema, ep, Buffer.from(hex.slice(0, -2), "hex")), undefined, c);
    }
  }
  // The SDK alone takes the extra byte: that is why decodeOutcome checks.
  const paid = find(big.return_values, "pay", "Paid");
  assert.deepEqual(decodeReturnValue(schema, "pay", Buffer.from(`${paid.hex}00`, "hex")), paid.json);
});

test("an outcome's JSON is checked field by field", () => {
  const held = () =>
    structuredClone(
      decodeReturnValue(schema, "pay", Buffer.from(find(big.return_values, "pay", "Held").hex, "hex")),
    ) as { Held: { request_id: unknown; reason: unknown; payload_hash: unknown[] } };
  assert.equal(outcomeFromJson(held()).kind, "Held");
  const bad: [string, unknown][] = [
    ["two variants", { ...held(), Expired: { request_id: 4n } }],
    ["no variant", {}],
    ["unknown variant", { Lost: { request_id: 1n } }],
    ["id as a number", { Expired: { request_id: 4 } }],
    ["an array", [held()]],
    ["two reasons", { Refused: { request_id: 1n, reason: { Paused: [], PayeeRevoked: [] } } }],
    ["amount as a number", { Paid: { request_id: 3n, to: "3Cn4s3SJMEXMTroMva4pEM5WGER1CVKtj1nk6ypKwg7AJV6JqA", amount: 1 } }],
    ["bad payee address", { Paid: { request_id: 3n, to: "3Cn4", amount: "1" } }],
  ];
  for (const [what, json] of bad) {
    assert.throws(() => outcomeFromJson(json), undefined, what);
  }
  for (const [what, b] of [["byte 256", 256n], ["negative byte", -1n], ["byte as a number", 1]] as const) {
    const h = held();
    h.Held.payload_hash[5] = b;
    assert.throws(() => outcomeFromJson(h), /not a byte/, what);
  }
  const short = held();
  short.Held.payload_hash.pop();
  assert.throws(() => outcomeFromJson(short), /32 bytes/);
});

test("u64 takes only exact, canonical values", () => {
  assert.equal(u64("0", "x"), 0n);
  assert.equal(u64((1n << 64n) - 1n, "x"), (1n << 64n) - 1n);
  assert.equal(u64(Number.MAX_SAFE_INTEGER, "x"), 9007199254740991n);
  for (const bad of ["01", "-1", "1.0", "1e3", " 1", "", "18446744073709551616", 2 ** 53, 1.5, -1, -1n, 1n << 64n]) {
    assert.throws(() => u64(bad as never, "x"), undefined, String(bad));
  }
});

test("agent ids are little-endian hex", () => {
  assert.equal(agentIdJson(5), "0500000000000000");
  assert.equal(agentIdJson(256n), "0001000000000000");
  assert.equal(agentIdJson("18446744073709551615"), "ffffffffffffffff");
});

test("timestamps as the schema writes them", () => {
  assert.equal(timestampJson(1_795_003_600_000), "2026-11-18T12:06:40+00:00");
  assert.equal(timestampJson(1_795_003_600_120), "2026-11-18T12:06:40.120+00:00");
  for (const bad of [-1, 1.5, Number.NaN, 253_402_300_800_000]) {
    assert.throws(() => timestampJson(bad), undefined, String(bad));
  }
});

test("account addresses are checked, not passed through", () => {
  const good = "3Cn4s3SJMEXMTroMva4pEM5WGER1CVKtj1nk6ypKwg7AJV6JqA";
  assert.equal(accountJson(good, "pay_to"), good);
  const flipped = good.slice(0, 10) + (good[10] === "a" ? "b" : "a") + good.slice(11);
  for (const bad of [flipped, good.slice(1), `${good}1`, "", good.toLowerCase()]) {
    assert.throws(() => accountJson(bad, "pay_to"), undefined, bad);
  }
});

test("payJson refuses what the guard would reject", () => {
  const now = 1_795_000_000_000;
  const ok = {
    payeeAgent: 5,
    payTo: "3Cn4s3SJMEXMTroMva4pEM5WGER1CVKtj1nk6ypKwg7AJV6JqA",
    amountMicroCcd: 1,
    reference: new Uint8Array(32),
    expiresAtMs: now + 1,
  };
  assert.ok(payJson(ok, now));
  assert.ok(payJson({ ...ok, expiresAtMs: now + MAX_EXPIRY_MS }, now));
  for (const bad of [
    { amountMicroCcd: 0 },
    { reference: new Uint8Array(31) },
    { reference: new Uint8Array(33) },
    { expiresAtMs: now },
    { expiresAtMs: now + MAX_EXPIRY_MS + 1 },
    { payTo: "not an address" },
    { payeeAgent: -1 },
  ]) {
    assert.throws(() => payJson({ ...ok, ...bad }, now), undefined, JSON.stringify(bad));
  }
});

test("the schema file must be clean base64", () => {
  assert.ok(schema.length > 1000);
  const dir = new URL("./", import.meta.url);
  assert.throws(() => loadSchema(new URL("ccd-guard.test.ts", dir)));
});
