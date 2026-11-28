// The Agent Card and the badge check (ccd-card.ts): the token address against
// the badge page's own example, the canonical bytes, and every way a card
// can fail to back an entry. No node, no key.

import assert from "node:assert/strict";
import { test } from "node:test";

import { AccountAddress } from "@concordium/web-sdk";

import {
  BADGE_EXTENSION,
  type BuyerCardInput,
  CARD_MAX_BYTES,
  GUARD_EXTENSION,
  REGISTRATION_TYPE,
  TESTNET_CIS8,
  badgeToken,
  buyerCard,
  canonicalJson,
  cardBytes,
  cardHash,
  checkBadge,
  guardClaimMismatch,
} from "../src/ccd-card.ts";
import type { GuardConfig } from "../src/ccd-pay.ts";
import type { AgentEntry } from "../src/ccd-registry.ts";

const TESTNET = "ccd:4221332d34e1694168c2a0c0b3fd0f27";
const MAINNET = "ccd:9dd9ca4d19e9393877d2c44b70f89acb";
const OWNER = "3Zzd2HYNqcTLY5JyQEtNNSvDShsK2fqGz9oQSHGPp9wUBKjzKM";
const AGENT = "3WKk8aPVRYFPx4DWgffRzcYGsQmZRH9jCsYcNdUHnsZGaVAmMb";
const SELLER = "38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj";
const REGISTRY = { index: 12802n, subindex: 0n };
const GUARD = { index: 13159n, subindex: 0n };

function alias(address: string, last = 7): string {
  const bytes = Buffer.from(AccountAddress.fromBase58(address).decodedAddress);
  bytes[31] ^= last;
  return AccountAddress.toBase58(AccountAddress.fromBuffer(bytes));
}

const INPUT: BuyerCardInput = {
  network: TESTNET,
  registry: REGISTRY,
  cis8: TESTNET_CIS8,
  agentId: 1500n,
  owner: OWNER,
  guard: GUARD,
  agentAccount: AGENT,
  name: "concordium-spend-guard demo buyer",
  description: "A test buyer.",
  version: "0.1.0",
};
const WANT = { network: TESTNET, registry: REGISTRY, agentId: 1500n };

function entryFor(bytes: Uint8Array | null, over: Partial<AgentEntry> = {}): AgentEntry {
  return {
    tokenId: 1500n,
    owner: OWNER,
    agentUri: "https://example.org/card.json",
    metadataHash: bytes === null ? null : cardHash(bytes),
    externalKey: null,
    wallet: OWNER,
    status: "Active",
    registeredAtMs: 1_764_300_000_000n,
    revokedAtMs: null,
    revocationReason: null,
    metadata: [],
    ...over,
  };
}

/** Our card with one change, as bytes, and an entry whose hash matches them,
 * so only that change is checked. */
function edited(change: (card: Record<string, any>) => void): { bytes: Uint8Array; entry: AgentEntry } {
  const card = structuredClone(buyerCard(INPUT)) as Record<string, any>;
  change(card);
  const bytes = Buffer.from(JSON.stringify(card), "utf8");
  return { bytes, entry: entryFor(bytes) };
}

const problemsOf = (e: { bytes: Uint8Array; entry: AgentEntry }) => checkBadge(e.entry, e.bytes, WANT).problems;

test("the badge's token address is the badge page's own example for mainnet agent 484", () => {
  assert.equal(badgeToken(MAINNET, { index: 10082n, subindex: 0n }, 484n), `${MAINNET}/cis-2:Mf22soLh1NuZYFgBK8iSs`);
  assert.equal(badgeToken(TESTNET, REGISTRY, 1491n), `${TESTNET}/cis-2:JyP9XsN3VfqeuEeTFPgfP`);
  assert.throws(() => badgeToken(TESTNET, REGISTRY, 1n << 64n), /not a u64/);
  assert.throws(() => badgeToken(TESTNET, REGISTRY, -1n), /not a u64/);
});

test("canonical JSON sorts keys by UTF-16 code units and writes no whitespace", () => {
  // U+1F600 is the surrogate pair D83D DE00, which sorts before U+FFFF in
  // UTF-16 though its code point is larger.
  const keys = { "￿": 1, "\u{1F600}": 2, b: 3, a: 4, B: 5, "é": 6 };
  assert.equal(canonicalJson(keys), '{"B":5,"a":4,"b":3,"é":6,"\u{1F600}":2,"￿":1}');
  assert.equal(canonicalJson({ z: [1, { y: null, x: true }], a: "q\"\\\n" }), '{"a":"q\\"\\\\\\n","z":[1,{"x":true,"y":null}]}');
  assert.equal(canonicalJson(-0), "0");
  assert.equal(canonicalJson(Number.MAX_SAFE_INTEGER), "9007199254740991");
  for (const bad of [1.5, 2 ** 53, Number.NaN, Number.POSITIVE_INFINITY, 1n, undefined, new Date(0), "\ud800", { a: () => 1 }]) {
    assert.throws(() => canonicalJson(bad), undefined, String(bad));
  }
});

test("the card's bytes are canonical, and say who, where and which guard", () => {
  const bytes = cardBytes(INPUT);
  const text = Buffer.from(bytes).toString("utf8");
  const card = JSON.parse(text);
  assert.equal(canonicalJson(card), text, "serving these bytes is serving the canonical form");
  assert.ok(!/\n/.test(text));
  assert.equal(card.type, REGISTRATION_TYPE);
  assert.deepEqual(card.registrations, [{ agentId: 1500, agentRegistry: `${TESTNET}:12802.0` }]);
  assert.equal(card.x402Support, true);
  assert.equal(card.active, true);
  const [badge, guard] = card.capabilities.extensions;
  assert.equal(badge.uri, BADGE_EXTENSION);
  assert.equal(badge.params.tokenAddress, badgeToken(TESTNET, REGISTRY, 1500n));
  assert.equal(badge.params.owner.account, `${TESTNET}:${OWNER}`);
  assert.deepEqual(badge.params.contracts, { cis8004: `${TESTNET}:12802.0`, cis8: `${TESTNET}:12801.0` });
  assert.equal(guard.uri, GUARD_EXTENSION);
  assert.deepEqual(guard.params, { guard: `${TESTNET}:13159.0`, agentAccount: `${TESTNET}:${AGENT}` });
  assert.deepEqual(cardBytes(INPUT), bytes, "the same input, the same bytes");
});

test("a card can't be written for an id past 2^53, another network, or a long name", () => {
  assert.throws(() => cardBytes({ ...INPUT, agentId: 2n ** 53n }), /2\^53/);
  assert.doesNotThrow(() => cardBytes({ ...INPUT, agentId: 2n ** 53n - 1n }));
  assert.throws(() => cardBytes({ ...INPUT, network: "ccd:4221" }), /CAIP-2/);
  assert.throws(() => cardBytes({ ...INPUT, network: "eip155:1" }), /CAIP-2/);
  assert.throws(() => cardBytes({ ...INPUT, name: "n".repeat(129) }), /128/);
  assert.doesNotThrow(() => cardBytes({ ...INPUT, name: "n".repeat(128) }));
  assert.throws(() => cardBytes({ ...INPUT, description: "d".repeat(2049) }), /2,048/);
  assert.doesNotThrow(() => cardBytes({ ...INPUT, description: "d".repeat(2048) }));
});

test("the badge holds for our card on its entry", () => {
  const bytes = cardBytes(INPUT);
  const { problems, badge } = checkBadge(entryFor(bytes), bytes, WANT);
  assert.deepEqual(problems, []);
  assert.equal(badge?.guard, `${TESTNET}:13159.0`);
  assert.equal(badge?.agentAccount, `${TESTNET}:${AGENT}`);
  // An alias of the owner is the same account.
  assert.deepEqual(checkBadge(entryFor(bytes, { owner: alias(OWNER) }), bytes, WANT).problems, []);
});

test("the entry decides: not registered, another token, revoked, no URI, no hash", () => {
  const bytes = cardBytes(INPUT);
  assert.deepEqual(checkBadge(null, bytes, WANT).problems, ["agent 1500 isn't registered"]);
  assert.match(checkBadge(entryFor(bytes, { tokenId: 1501n }), bytes, WANT).problems.join(), /answered for agent 1501/);
  assert.match(checkBadge(entryFor(bytes, { status: "Revoked" }), bytes, WANT).problems.join(), /revoked/);
  assert.match(checkBadge(entryFor(bytes, { agentUri: null }), bytes, WANT).problems.join(), /no agent_uri/);
  const noHash = checkBadge(entryFor(null), bytes, WANT);
  assert.match(noHash.problems.join(), /no metadata_hash/);
  assert.equal(noHash.badge, null);
});

test("the card's bytes must hash to metadata_hash, and be a small UTF-8 JSON object", () => {
  const bytes = cardBytes(INPUT);
  const other = Buffer.concat([Buffer.from(bytes), Buffer.from(" ")]);
  const r = checkBadge(entryFor(bytes), other, WANT);
  assert.match(r.problems.join(), /SHA-256 is [0-9a-f]{64}, the entry's metadata_hash [0-9a-f]{64}/);
  assert.equal(r.badge, null);
  assert.match(checkBadge(entryFor(bytes), null, WANT).problems.join(), /couldn't be fetched/);
  const big = Buffer.alloc(CARD_MAX_BYTES + 1, 0x20);
  assert.match(checkBadge(entryFor(big), big, WANT).problems.join(), /more than 65536/);
  const fits = Buffer.concat([Buffer.from(bytes), Buffer.alloc(CARD_MAX_BYTES - bytes.length, 0x20)]);
  assert.deepEqual(checkBadge(entryFor(fits), fits, WANT).problems, [], "JSON may end in spaces, up to the limit");
  for (const [raw, why] of [
    [Buffer.from([0x7b, 0xff, 0x7d]), /isn't JSON in UTF-8/],
    [Buffer.from("{"), /isn't JSON/],
    [Buffer.from("[]"), /isn't a JSON object/],
    [Buffer.from("null"), /isn't a JSON object/],
  ] as const) {
    assert.match(checkBadge(entryFor(raw), raw, WANT).problems.join(), why);
  }
});

test("the card must be a registration file for an active agent", () => {
  assert.match(problemsOf(edited((c) => (c.type = "https://example.org/other"))).join(), /ERC-8004/);
  assert.match(problemsOf(edited((c) => delete c.type)).join(), /ERC-8004/);
  assert.match(problemsOf(edited((c) => (c.active = false))).join(), /isn't active/);
  assert.match(problemsOf(edited((c) => delete c.active)).join(), /isn't active/);
});

test("the card must register exactly this agent in exactly this registry", () => {
  const cases: [string, (c: Record<string, any>) => void][] = [
    ["none", (c) => delete c.registrations],
    ["empty", (c) => (c.registrations = [])],
    ["not a list", (c) => (c.registrations = { agentId: 1500, agentRegistry: `${TESTNET}:12802.0` })],
    ["another id", (c) => (c.registrations[0].agentId = 1501)],
    ["the id as text", (c) => (c.registrations[0].agentId = "1500")],
    ["a fraction", (c) => (c.registrations[0].agentId = 1500.5)],
    ["another registry", (c) => (c.registrations[0].agentRegistry = `${TESTNET}:12803.0`)],
    ["mainnet's registry", (c) => (c.registrations[0].agentRegistry = `${MAINNET}:12802.0`)],
    ["a comma", (c) => (c.registrations[0].agentRegistry = `${TESTNET}:<12802,0>`)],
    ["twice", (c) => c.registrations.push({ ...c.registrations[0] })],
  ];
  for (const [what, change] of cases) {
    assert.match(problemsOf(edited(change)).join(), /registrations as agent 1500/, what);
  }
  // Another registration beside ours is fine (an ERC-8004 one, say).
  assert.deepEqual(problemsOf(edited((c) => c.registrations.push({ agentId: 7, agentRegistry: "eip155:1:0xabc" }))), []);
});

test("an id from 2^53 never matches, since JSON.parse rounds 2^53 + 1 to it", () => {
  // Agent 2^53 is wanted; the card says 2^53 + 1, which JSON.parse reads as 2^53.
  const want = { ...WANT, agentId: 9007199254740992n };
  const card = structuredClone(buyerCard(INPUT)) as Record<string, any>;
  card.capabilities.extensions[0].params.tokenAddress = badgeToken(TESTNET, REGISTRY, want.agentId);
  const text = JSON.stringify(card).replace('"agentId":1500', '"agentId":9007199254740993');
  assert.equal(JSON.parse(text).registrations[0].agentId, 9007199254740992);
  const bytes = Buffer.from(text);
  const r = checkBadge(entryFor(bytes, { tokenId: want.agentId }), bytes, want);
  assert.deepEqual(r.problems, ["the card has 0 registrations as agent 9007199254740992 in ccd:4221332d34e1694168c2a0c0b3fd0f27:12802.0"]);
});

test("the badge extension must name this entry's token, registry and owner", () => {
  const badge = (c: Record<string, any>) => c.capabilities.extensions[0];
  assert.match(problemsOf(edited((c) => c.capabilities.extensions.shift())).join(), /0 Concordium badge extensions/);
  assert.match(problemsOf(edited((c) => delete c.capabilities)).join(), /0 Concordium badge extensions/);
  assert.match(problemsOf(edited((c) => (c.capabilities.extensions = {}))).join(), /0 Concordium badge extensions/);
  assert.match(problemsOf(edited((c) => c.capabilities.extensions.push(badge(c)))).join(), /2 Concordium badge extensions/);
  assert.match(
    problemsOf(edited((c) => (badge(c).params.tokenAddress = badgeToken(TESTNET, REGISTRY, 1491n)))).join(),
    /tokenAddress isn't this entry's token/,
  );
  assert.match(
    problemsOf(edited((c) => (badge(c).params.tokenAddress = badgeToken(MAINNET, REGISTRY, 1500n)))).join(),
    /tokenAddress/,
  );
  assert.match(problemsOf(edited((c) => delete badge(c).params)).join(), /tokenAddress/);
  assert.match(problemsOf(edited((c) => (badge(c).params.contracts.cis8004 = `${TESTNET}:10082.0`))).join(), /another CIS-8004/);
  assert.match(problemsOf(edited((c) => delete badge(c).params.contracts)).join(), /another CIS-8004/);
  const owners: [string, unknown][] = [
    ["another account", `${TESTNET}:${SELLER}`],
    ["mainnet's prefix", `${MAINNET}:${OWNER}`],
    ["no prefix", OWNER],
    ["not an address", `${TESTNET}:not-an-address`],
    ["not text", 7],
  ];
  for (const [what, value] of owners) {
    assert.match(problemsOf(edited((c) => (badge(c).params.owner.account = value))).join(), /owner isn't the entry's owner/, what);
  }
  assert.match(problemsOf(edited((c) => delete badge(c).params.owner)).join(), /owner isn't/);
  // The card's owner written as an alias of the entry's owner is the same account.
  assert.deepEqual(problemsOf(edited((c) => (badge(c).params.owner.account = `${TESTNET}:${alias(OWNER, 3)}`))), []);
});

test("our guard extension is optional, but if present must be one, naming a guard and an account", () => {
  const without = edited((c) => c.capabilities.extensions.pop());
  const r = checkBadge(without.entry, without.bytes, WANT);
  assert.deepEqual(r.problems, []);
  assert.equal(r.badge?.guard, null);
  assert.equal(r.badge?.agentAccount, null);
  const guardExt = (c: Record<string, any>) => c.capabilities.extensions[1];
  assert.match(problemsOf(edited((c) => c.capabilities.extensions.push(guardExt(c)))).join(), /2 spend-guard extensions/);
  assert.match(problemsOf(edited((c) => delete guardExt(c).params)).join(), /doesn't name a guard/);
  assert.match(problemsOf(edited((c) => (guardExt(c).params.guard = 13159))).join(), /doesn't name a guard/);
  assert.match(problemsOf(edited((c) => delete guardExt(c).params.agentAccount)).join(), /doesn't name a guard/);
});

test("a card's guard claim holds only when the guard says the same", () => {
  const bytes = cardBytes(INPUT);
  const entry = entryFor(bytes);
  const badge = checkBadge(entry, bytes, WANT).badge;
  assert.ok(badge);
  const config: GuardConfig = {
    owner: OWNER,
    agent: AGENT,
    approver: OWNER,
    registry: REGISTRY,
    perPaymentMax: 5_000_000n,
    dailyMax: 20_000_000n,
    approvalAbove: 1_000_000n,
    paused: false,
    nextRequestId: 8n,
    pendingCount: 0n,
    windowSpent: 0n,
  };
  assert.equal(guardClaimMismatch(badge, entry, TESTNET, GUARD, config), null);
  assert.equal(guardClaimMismatch(badge, entry, TESTNET, GUARD, { ...config, owner: alias(OWNER) }), null, "an alias is the owner");
  assert.match(String(guardClaimMismatch(badge, entry, TESTNET, { index: 13160n, subindex: 0n }, config)), /names guard/);
  assert.match(String(guardClaimMismatch(badge, entry, MAINNET, GUARD, config)), /names guard/);
  assert.match(String(guardClaimMismatch(badge, entry, TESTNET, GUARD, { ...config, owner: SELLER })), /guard's owner/);
  assert.match(String(guardClaimMismatch(badge, entry, TESTNET, GUARD, { ...config, agent: SELLER })), /guard's agent/);
  assert.match(String(guardClaimMismatch({ ...badge, guard: null }, entry, TESTNET, GUARD, config)), /names guard null/);
});
