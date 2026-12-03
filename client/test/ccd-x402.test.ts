import assert from "node:assert/strict";
import { test } from "node:test";

import { AccountAddress } from "@concordium/web-sdk";

import { MAX_EXPIRY_MS } from "../src/ccd-guard.ts";
import {
  MAINNET,
  MAX_TIMEOUT_S,
  PAYEE_EXTENSION,
  TESTNET,
  canonicalJson,
  challengeReference,
  echoExtensions,
  payeeCardOf,
  payeeExtension,
  registryJson,
  requestFromChallenge,
} from "../src/ccd-x402.ts";

const ALICE = "35G83kEaPTNk9DkdkbXtGyRiBvZpxAbqgYSzdLMfJLkKwHU7TE";

/** An address of the same account: the first 29 bytes kept. */
function alias(address: string, last: number): string {
  const bytes = Buffer.from(AccountAddress.fromBase58(address).decodedAddress);
  bytes[31] = last;
  return AccountAddress.fromBuffer(bytes).address;
}
const BOB = "3Cn4s3SJMEXMTroMva4pEM5WGER1CVKtj1nk6ypKwg7AJV6JqA";
const REGISTRY = { index: 12802n, subindex: 0n };
const NOW = 1_795_000_000_000;

function accepted(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scheme: "exact",
    network: TESTNET,
    amount: "1500000",
    asset: "CCD",
    payTo: BOB,
    maxTimeoutSeconds: 60,
    extra: { feePayer: ALICE, agentRegistry: "<12802,0>", agentTokenId: "5" },
    ...over,
  };
}

function challenge(accepts: unknown[] = [accepted()]): Record<string, unknown> {
  return {
    x402Version: 2,
    error: "payment required",
    resource: {
      url: "https://api.example.test/data",
      description: "Premium data €",
      mimeType: "application/json",
    },
    accepts,
  };
}

test("canonical JSON sorts keys by UTF-16 code units, as RFC 8785's example", () => {
  // RFC 8785 section 3.2.3: the emoji (U+1F600, stored as D83D DE00) sorts
  // before U+FB33, which code-point order would reverse.
  const value = {
    "€": "Euro Sign",
    "\r": "Carriage Return",
    "דּ": "Hebrew Letter Dalet With Dagesh",
    "1": "One",
    "😀": "Emoji: Grinning Face",
    "\u0080": "Control",
    "ö": "Latin Small Letter O With Diaeresis",
  };
  // Read from the text: Object.keys would list "1" first whatever the order.
  const text = canonicalJson(value);
  const keys = [...text.matchAll(/"((?:[^"\\]|\\.)*)":/g)].map((m) => JSON.parse(`"${m[1]}"`) as string);
  assert.deepEqual(keys, ["\r", "1", "\u0080", "ö", "€", "😀", "דּ"]);
  assert.ok(text.startsWith('{"\\r":"Carriage Return","1":"One",'), text);
});

test("canonical JSON has no whitespace and keeps arrays in order", () => {
  assert.equal(canonicalJson({ b: [3, 1, { d: null, c: true }], a: "x" }), '{"a":"x","b":[3,1,{"c":true,"d":null}]}');
  assert.equal(canonicalJson(-0), "0");
  assert.equal(canonicalJson(1.5), "1.5");
  assert.equal(canonicalJson("a \"b"), '"a \\"b"');
  assert.equal(canonicalJson(Object.create(null)), "{}");
});

test("canonical JSON refuses what two parsers may read differently", () => {
  assert.throws(() => canonicalJson(2 ** 53), /rounded/);
  assert.throws(() => canonicalJson(1e21), /rounded/);
  assert.throws(() => canonicalJson(Infinity), /rounded/);
  assert.equal(canonicalJson(2 ** 53 - 1), "9007199254740991");
  assert.throws(() => canonicalJson("\ud800"), /lone surrogate/);
  assert.throws(() => canonicalJson({ "\udc00": 1 }), /lone surrogate/);
  assert.throws(() => canonicalJson(new Date(0)), /not a JSON object/);
  assert.throws(() => canonicalJson(undefined), /not JSON/);
  assert.throws(() => canonicalJson(1n), /not JSON/);
});

test("the reference is sha256 of the domain and the canonical payment, computed independently", () => {
  // The expected hash was computed in Python from a canonical string written
  // by hand (see the night 4 log), not by this code.
  const c = challenge();
  const ref = challengeReference(2, c.resource, accepted());
  assert.equal(Buffer.from(ref).toString("hex"), "304305279fc1ab2527d083a2cd8e9c2b31917ee8c87d5a1ecde0062668d6bc15");
  const from = requestFromChallenge(c, REGISTRY, NOW, ALICE);
  assert.equal(from.reference, "304305279fc1ab2527d083a2cd8e9c2b31917ee8c87d5a1ecde0062668d6bc15");
  assert.deepEqual(Buffer.from(from.request.reference).toString("hex"), from.reference);
});

test("a challenge edited on the way gives another reference", () => {
  const base = requestFromChallenge(challenge(), REGISTRY, NOW, ALICE).reference;
  const edits: Record<string, unknown>[] = [
    challenge([accepted({ amount: "1500001" })]),
    challenge([accepted({ payTo: ALICE })]),
    challenge([accepted({ maxTimeoutSeconds: 61 })]),
    challenge([accepted({ extra: { agentRegistry: "<12802,0>", agentTokenId: "5" } })]),
    { ...challenge(), resource: { url: "https://api.example.test/other" } },
  ];
  for (const c of edits) {
    assert.notEqual(requestFromChallenge(c, REGISTRY, NOW, ALICE).reference, base);
  }
  // The key order the server wrote doesn't matter; `error` isn't hashed.
  const reordered = { accepts: [accepted()], resource: challenge().resource, x402Version: 2 };
  assert.equal(requestFromChallenge(reordered, REGISTRY, NOW, ALICE).reference, base);
});

test("a challenge becomes the guard's request, expiring with the challenge", () => {
  const { request, accepted: chosen } = requestFromChallenge(challenge(), REGISTRY, NOW, ALICE);
  assert.equal(request.payeeAgent, "5");
  assert.equal(request.payTo, BOB);
  assert.equal(request.amountMicroCcd, "1500000");
  assert.equal(request.expiresAtMs, NOW + 60_000);
  assert.deepEqual(chosen, accepted());
});

test("the first entry the guard can pay is taken, and the others are skipped with a reason", () => {
  const usable = accepted({ amount: "7" });
  const c = challenge([accepted({ network: MAINNET }), accepted({ asset: "EURR" }), usable, accepted({ amount: "8" })]);
  const from = requestFromChallenge(c, REGISTRY, NOW, ALICE);
  assert.equal(from.request.amountMicroCcd, "7");
  assert.equal(from.reference, Buffer.from(challengeReference(2, c.resource, usable)).toString("hex"));
});

const refusals: [string, unknown, RegExp][] = [
  ["mainnet", accepted({ network: MAINNET }), /mainnet: this tool pays on testnet only/],
  ["another network", accepted({ network: "eip155:8453" }), /network "eip155:8453"/],
  ["another scheme", accepted({ scheme: "upto" }), /scheme "upto"/],
  ["a PLT", accepted({ asset: "EURR" }), /asset "EURR": the guard pays CCD only/],
  ["zero", accepted({ amount: "0" }), /amount is not a whole number/],
  ["a leading zero", accepted({ amount: "01" }), /amount is not a whole number/],
  ["a fraction", accepted({ amount: "1.5" }), /amount is not a whole number/],
  ["a number", accepted({ amount: 1500000 }), /amount is not a whole number/],
  ["past u64", accepted({ amount: "18446744073709551616" }), /does not fit in a u64/],
  ["a bad payee", accepted({ payTo: "not-an-address" }), /payTo is not a Concordium account/],
  ["no payee", accepted({ payTo: 5 }), /payTo is not a string/],
  ["no timeout", accepted({ maxTimeoutSeconds: 0 }), /maxTimeoutSeconds/],
  ["a fractional timeout", accepted({ maxTimeoutSeconds: 1.5 }), /maxTimeoutSeconds/],
  ["a timeout past 7 days", accepted({ maxTimeoutSeconds: MAX_TIMEOUT_S + 1 }), /maxTimeoutSeconds/],
  ["a string timeout", accepted({ maxTimeoutSeconds: "60" }), /maxTimeoutSeconds/],
  ["no extra", accepted({ extra: undefined }), /no extra/],
  ["another registry", accepted({ extra: { agentRegistry: "<12802,1>", agentTokenId: "5" } }), /<12802,1>" is not the guard's <12802,0>/],
  ["no agent", accepted({ extra: { agentRegistry: "<12802,0>" } }), /agentTokenId is not a decimal token id/],
  ["an agent as a number", accepted({ extra: { agentRegistry: "<12802,0>", agentTokenId: 5 } }), /agentTokenId is not a decimal/],
  ["an agent with a leading zero", accepted({ extra: { agentRegistry: "<12802,0>", agentTokenId: "05" } }), /agentTokenId is not a decimal/],
  ["an agent past u64", accepted({ extra: { agentRegistry: "<12802,0>", agentTokenId: "18446744073709551616" } }), /agentTokenId does not fit/],
  ["not an object", "exact", /not an object/],
  // Only our facilitator may sponsor our agent's pay, so a challenge naming
  // another fee payer is refused before anything is signed.
  ["another fee payer", accepted({ extra: { feePayer: BOB, agentRegistry: "<12802,0>", agentTokenId: "5" } }), /extra\.feePayer "3Cn4.*" is not our facilitator 35G8/],
  ["an alias of our facilitator", accepted({ extra: { feePayer: alias(ALICE, 9), agentRegistry: "<12802,0>", agentTokenId: "5" } }), /is not our facilitator/],
  ["a fee payer that isn't a string", accepted({ extra: { feePayer: 5, agentRegistry: "<12802,0>", agentTokenId: "5" } }), /extra\.feePayer "5" is not our facilitator/],
  ["a null fee payer", accepted({ extra: { feePayer: null, agentRegistry: "<12802,0>", agentTokenId: "5" } }), /extra\.feePayer "null" is not our facilitator/],
];
for (const [name, entry, why] of refusals) {
  test(`refused, nothing sent: ${name}`, () => {
    assert.throws(() => requestFromChallenge(challenge([entry]), REGISTRY, NOW, ALICE), (e: Error) => {
      assert.match(e.message, /^the guard can't pay this challenge: accepts\[0\]: /);
      assert.match(e.message, why);
      return true;
    });
  });
}

test("a challenge may name our facilitator as fee payer, or no fee payer", () => {
  const named = requestFromChallenge(challenge(), REGISTRY, NOW, ALICE);
  const unnamed = requestFromChallenge(challenge([accepted({ extra: { agentRegistry: "<12802,0>", agentTokenId: "5" } })]), REGISTRY, NOW, ALICE);
  assert.equal(named.request.payTo, BOB);
  assert.equal(unnamed.request.payTo, BOB);
  // The same challenge, for a tool whose facilitator is BOB, is refused.
  assert.throws(() => requestFromChallenge(challenge(), REGISTRY, NOW, BOB), /extra\.feePayer "35G8.*" is not our facilitator 3Cn4/);
  // A refused entry doesn't stop a later one the guard can pay.
  const second = challenge([accepted({ extra: { feePayer: BOB, agentRegistry: "<12802,0>", agentTokenId: "5" } }), accepted({ amount: "7" })]);
  assert.equal(requestFromChallenge(second, REGISTRY, NOW, ALICE).request.amountMicroCcd, "7");
});

test("the largest token id and timeout are accepted", () => {
  const c = challenge([
    accepted({
      maxTimeoutSeconds: MAX_TIMEOUT_S,
      amount: "18446744073709551615",
      extra: { agentRegistry: "<12802,0>", agentTokenId: "18446744073709551615" },
    }),
  ]);
  const { request } = requestFromChallenge(c, REGISTRY, NOW, ALICE);
  assert.equal(request.expiresAtMs, NOW + MAX_EXPIRY_MS);
  assert.equal(request.payeeAgent, "18446744073709551615");
  assert.equal(request.amountMicroCcd, "18446744073709551615");
  const zero = challenge([accepted({ extra: { agentRegistry: "<12802,0>", agentTokenId: "0" } })]);
  assert.equal(requestFromChallenge(zero, REGISTRY, NOW, ALICE).request.payeeAgent, "0");
});

test("a challenge that isn't one is refused", () => {
  assert.throws(() => requestFromChallenge([], REGISTRY, NOW, ALICE), /must be an object/);
  assert.throws(() => requestFromChallenge({ ...challenge(), x402Version: 1 }, REGISTRY, NOW, ALICE), /only x402 version 2/);
  assert.throws(() => requestFromChallenge({ ...challenge(), resource: "x" }, REGISTRY, NOW, ALICE), /no resource url/);
  assert.throws(() => requestFromChallenge({ ...challenge(), resource: { url: 1 } }, REGISTRY, NOW, ALICE), /no resource url/);
  assert.throws(() => requestFromChallenge(challenge([]), REGISTRY, NOW, ALICE), /accepts nothing/);
  assert.throws(() => requestFromChallenge({ ...challenge(), accepts: {} }, REGISTRY, NOW, ALICE), /accepts nothing/);
  const both = challenge([accepted({ network: MAINNET }), accepted({ asset: "EURR" })]);
  assert.throws(() => requestFromChallenge(both, REGISTRY, NOW, ALICE), /accepts\[0\]: mainnet.*; accepts\[1\]: asset/);
  const surrogate = { ...challenge(), resource: { url: "https://x.test", description: "\ud800" } };
  assert.throws(() => requestFromChallenge(surrogate, REGISTRY, NOW, ALICE), /lone surrogate/);
});

test("registries are written as Concordium writes a contract address", () => {
  assert.equal(registryJson(REGISTRY), "<12802,0>");
  assert.equal(registryJson({ index: 1n, subindex: 7n }), "<1,7>");
});

test("the payee-card extension: read strictly, at most a card's size, and never echoed", () => {
  const card = new Uint8Array([123, 125]);
  const ext = payeeExtension(1491n, card);
  assert.deepEqual(payeeCardOf(ext), { agentTokenId: "1491", card });
  const info = (over: Record<string, unknown>) => ({ [PAYEE_EXTENSION]: { info: { agentTokenId: "1491", card: "e30=", ...over } } });
  const bad: [unknown, RegExp][] = [
    [undefined, /carries no concordium-payee-card extension/],
    [{}, /carries no concordium-payee-card extension/],
    [[], /carries no/],
    [{ [PAYEE_EXTENSION]: {} }, /has no info/],
    [{ [PAYEE_EXTENSION]: { info: [] } }, /has no info/],
    [info({ agentTokenId: 1491 }), /names no agent in decimal/],
    [info({ agentTokenId: "01491" }), /names no agent in decimal/],
    [info({ agentTokenId: "1".repeat(21) }), /names no agent in decimal/],
    [info({ card: 5 }), /no card of at most 65536 bytes/],
    [info({ card: "A".repeat(4 * Math.ceil(65_536 / 3) + 4) }), /no card of at most 65536 bytes/],
    [info({ card: "e30" }), /isn't base64/],
    [info({ card: "e3 0=" }), /isn't base64/],
  ];
  for (const [extensions, why] of bad) {
    const r = payeeCardOf(extensions);
    assert.equal(typeof r, "string", JSON.stringify(extensions));
    assert.match(r as string, why, JSON.stringify(extensions));
  }
  // The largest card fits.
  const big = Buffer.alloc(65_536, 0x20).toString("base64");
  assert.equal((payeeCardOf(info({ card: big })) as { card: Uint8Array }).card.length, 65_536);
  // Echoed without it; with nothing else, nothing is echoed.
  assert.equal(echoExtensions(ext, null), undefined);
  assert.deepEqual(echoExtensions({ ...ext, other: { info: 1 } }, null), { other: { info: 1 } });
  assert.deepEqual(echoExtensions({}, null), {});
});
