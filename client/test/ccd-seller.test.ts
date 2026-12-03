// The demo's resource server (ccd-seller.ts): its 402, the payment it reads,
// the buyer's badge checked against the chain and the guard that paid, and
// settling once, a lost answer included. The buyer's card is the one
// anchored on testnet (concordium/agents/buyer.json). No node, no key.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { AccountAddress, BlockHash } from "@concordium/web-sdk";

import { cardHash } from "../src/ccd-card.ts";
import type { GuardAddress } from "../src/ccd-node.ts";
import type { GuardConfig } from "../src/ccd-pay.ts";
import type { AgentEntry } from "../src/ccd-registry.ts";
import {
  MAX_SIGNATURE_CHARS,
  type SellerFacilitator,
  type SellerRequest,
  type SellerSettings,
  buyerExtension,
  demoResource,
  httpSellerFacilitator,
  paymentRequired,
  readSellerSettings,
  requirementsFor,
  resourceInfo,
  seller,
  sellerHandler,
  SELLER_CARD_MAX_BYTES,
  sellerCardProblems,
  sellerPayTo,
  sellerServer,
  startSeller,
} from "../src/ccd-seller.ts";
import { facilitatorHandler } from "../src/ccd-service.ts";
import type { SettleResponse, VerifyResponse } from "../src/ccd-settle.ts";
import { BUYER_EXTENSION, PAYEE_EXTENSION, TESTNET, echoExtensions, payeeCardOf, payeeExtension, paymentHeader, requestFromChallenge } from "../src/ccd-x402.ts";

const OWNER = "3Zzd2HYNqcTLY5JyQEtNNSvDShsK2fqGz9oQSHGPp9wUBKjzKM";
const AGENT = "3WKk8aPVRYFPx4DWgffRzcYGsQmZRH9jCsYcNdUHnsZGaVAmMb";
const SPONSOR = "3AUwX4pjUj7e35KxGypzVc3wkFnTx4nhE1s4ewo5DAGhhpMjYW";
const SELLER = "38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj";
const REGISTRY = { index: 12802n, subindex: 0n };
const GUARD = { index: 13159n, subindex: 0n };
const HASH = "e1".repeat(32);
const SIG = { 0: { 0: "ab".repeat(64) } };
const CARD = new Uint8Array(readFileSync(new URL("../../concordium/agents/buyer.json", import.meta.url)));
/** The seller's own card (agent 1491), which lists http://127.0.0.1:8403. */
const SELLER_CARD = new Uint8Array(readFileSync(new URL("../../concordium/agents/seller.json", import.meta.url)));
const WORLD = JSON.parse(readFileSync(new URL("../../concordium/testnet.json", import.meta.url), "utf8")) as {
  buyerCard: { uri: string; sha256: string };
};

const RESOURCE = demoResource("1000000");

/** The buyer's card without our guard extension, which the badge allows
 * and a verified buyer needs. */
const NO_GUARD = (() => {
  const card = JSON.parse(Buffer.from(CARD).toString("utf8"));
  card.capabilities.extensions = card.capabilities.extensions.filter((e: { uri: string }) => !e.uri.includes("concordium-spend-guard"));
  return new Uint8Array(Buffer.from(JSON.stringify(card), "utf8"));
})();
const S: SellerSettings = {
  baseUrl: "http://127.0.0.1:8403",
  network: TESTNET,
  registry: REGISTRY,
  agentTokenId: 1491n,
  payTo: SELLER,
  feePayer: SPONSOR,
  maxTimeoutSeconds: 300,
  buyers: "verified",
  card: SELLER_CARD,
  resources: [RESOURCE],
};

function entry(over: Partial<AgentEntry> = {}): AgentEntry {
  return {
    tokenId: 1552n,
    owner: OWNER,
    agentUri: WORLD.buyerCard.uri,
    metadataHash: cardHash(CARD),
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

const CONFIG: GuardConfig = {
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

function chain(over: { entries?: Map<bigint, AgentEntry | null | Error>; config?: GuardConfig | Error } = {}) {
  const calls: string[] = [];
  const entries = over.entries ?? new Map<bigint, AgentEntry | null | Error>([[1552n, entry()]]);
  return {
    calls,
    chain: {
      async entry(registry: GuardAddress, id: bigint) {
        calls.push(`entry <${registry.index},${registry.subindex}> ${id}`);
        const e = entries.get(id);
        if (e instanceof Error) throw e;
        return e ?? null;
      },
      async guardConfig(guard: GuardAddress) {
        calls.push(`guard <${guard.index},${guard.subindex}>`);
        const c = over.config ?? CONFIG;
        if (c instanceof Error) throw c;
        return c;
      },
    },
  };
}

const VALID: VerifyResponse = { isValid: true, payer: "<13159,0>" };
const SETTLED: SettleResponse = { success: true, payer: "<13159,0>", transaction: HASH, network: TESTNET };
const ALREADY: SettleResponse = {
  success: false,
  errorReason: "invalid_exact_concordium_guard_already_settled",
  errorMessage: "this payment has already been settled once",
  transaction: HASH,
  network: TESTNET,
  payer: "<13159,0>",
};

type Answer<T> = T | Error | (() => Promise<T>);
function facilitator(verify: Answer<VerifyResponse>[] = [VALID], settle: Answer<SettleResponse>[] = [SETTLED]) {
  const calls: { path: string; body: unknown }[] = [];
  const next = async <T>(list: Answer<T>[]): Promise<T> => {
    const a = list.length > 1 ? list.shift()! : list[0];
    if (a instanceof Error) throw a;
    return typeof a === "function" ? (a as () => Promise<T>)() : a;
  };
  const f: SellerFacilitator = {
    async verify(body) {
      calls.push({ path: "/verify", body });
      return next(verify);
    },
    async settle(body) {
      calls.push({ path: "/settle", body });
      return next(settle);
    },
  };
  return { calls, f };
}

/** The buyer's PaymentPayload as our pay tool writes it (paymentHeader,
 * echoExtensions), with `over` applied to the decoded object. */
function header(over: (p: Record<string, any>) => void = () => {}, buyer: { agentTokenId: string; card: Uint8Array } | null = { agentTokenId: "1552", card: CARD }): string {
  const challenge = paymentRequired(S, RESOURCE, "x");
  const extensions = echoExtensions(challenge.extensions, buyer);
  const p = JSON.parse(Buffer.from(paymentHeader(challenge.resource, (challenge.accepts as unknown[])[0], HASH, SIG, extensions), "base64").toString("utf8"));
  over(p);
  return Buffer.from(JSON.stringify(p), "utf8").toString("base64");
}

const get = (paymentSignature?: string, url = "/report"): SellerRequest => ({ method: "GET", url, paymentSignature });
const decode = (b64: string) => JSON.parse(Buffer.from(b64, "base64").toString("utf8"));

// ---- The 402 ---------------------------------------------------------------

test("without payment: a 402 naming the seller's agent and its wallet, and asking for the buyer's badge", async () => {
  const { f, calls } = facilitator();
  const handle = seller(S, { chain: chain().chain, facilitator: f });
  const r = await handle(get());
  assert.equal(r.status, 402);
  const body = JSON.parse(r.body);
  assert.deepEqual(decode(r.headers["payment-required"]), body);
  assert.deepEqual(body, {
    x402Version: 2,
    error: "PAYMENT-SIGNATURE header is required",
    resource: { url: "http://127.0.0.1:8403/report", description: RESOURCE.description, mimeType: "application/json" },
    accepts: [
      {
        scheme: "exact",
        network: TESTNET,
        asset: "CCD",
        amount: "1000000",
        payTo: SELLER,
        maxTimeoutSeconds: 300,
        extra: { agentRegistry: "<12802,0>", agentTokenId: "1491", feePayer: SPONSOR },
      },
    ],
    extensions: { ...payeeExtension(1491n, SELLER_CARD), ...buyerExtension(S) },
  });
  assert.deepEqual(body.extensions[BUYER_EXTENSION].info, { required: true, registry: "<12802,0>" });
  // The seller's own card, as a buyer reads it.
  assert.deepEqual(payeeCardOf(body.extensions), { agentTokenId: "1491", card: SELLER_CARD });
  assert.deepEqual(calls, []);
  // Our pay tool reads it as a payment of 1 CCD to agent 1491's wallet.
  const from = requestFromChallenge(body, REGISTRY, 0, SPONSOR, TESTNET);
  assert.equal(from.request.payeeAgent, "1491");
  assert.equal(from.request.payTo, SELLER);
  assert.equal(from.request.amountMicroCcd, "1000000");
  // A seller that sells to anyone asks for no badge, and still shows its card.
  const any = await seller({ ...S, buyers: "any" }, { chain: chain().chain, facilitator: f })(get());
  assert.deepEqual(Object.keys(JSON.parse(any.body).extensions), [PAYEE_EXTENSION]);
});

test("only the resource's own path, and only GET", async () => {
  const { f, calls } = facilitator();
  const handle = seller(S, { chain: chain().chain, facilitator: f });
  for (const url of ["/", "/report/", "/report?x=1", "/Report", "/other"]) {
    assert.equal((await handle(get(header(), url))).status, 404, url);
  }
  const post = await handle({ method: "POST", url: "/report", paymentSignature: header() });
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, "GET");
  assert.deepEqual(calls, []);
  assert.throws(() => seller({ ...S, resources: [{ ...RESOURCE, path: "report" }] }, { chain: chain().chain, facilitator: f }), /a path from \//);
  assert.throws(() => seller({ ...S, resources: [{ ...RESOURCE, amountMicroCcd: "0" }] }, { chain: chain().chain, facilitator: f }), /whole microCCD/);
  for (const t of [0, 1.5, 604_801]) {
    assert.throws(() => seller({ ...S, maxTimeoutSeconds: t }, { chain: chain().chain, facilitator: f }), /maxTimeoutSeconds/, String(t));
  }
  assert.doesNotThrow(() => seller({ ...S, maxTimeoutSeconds: 604_800 }, { chain: chain().chain, facilitator: f }));
});

// ---- A verified buyer ------------------------------------------------------

test("a verified buyer: verified, its card checked against the chain and the guard that paid, settled, delivered once", async () => {
  const { f, calls } = facilitator();
  const c = chain();
  const lines: string[] = [];
  const handle = seller(S, { chain: c.chain, facilitator: f, log: (l) => lines.push(l) });
  const h = header();
  const r = await handle(get(h));
  assert.equal(r.status, 200, r.body);
  assert.equal(r.body, RESOURCE.body);
  assert.equal(r.headers["content-type"], "application/json");
  assert.deepEqual(decode(r.headers["payment-response"]), SETTLED);
  // What the facilitator was asked: the buyer's payload and our own requirements.
  const sent = { x402Version: 2, paymentPayload: decode(h), paymentRequirements: requirementsFor(S, RESOURCE) };
  assert.deepEqual(calls, [{ path: "/verify", body: sent }, { path: "/settle", body: sent }]);
  assert.deepEqual(c.calls, ["entry <12802,0> 1552", "guard <13159,0>"]);
  assert.deepEqual(lines, [`${HASH}: delivered /report for 1000000 microCCD to agent 1552 through <13159,0>`]);
  // The same payment again buys nothing, and asks no one.
  const again = await handle(get(h));
  assert.equal(again.status, 402);
  assert.match(JSON.parse(again.body).error, /already bought the resource once/);
  assert.equal(calls.length, 2);
});

test("a PAYMENT-SIGNATURE that isn't a payment for this resource is refused before the facilitator", async () => {
  const cases: [string, string, RegExp][] = [
    ["not base64", "%%%", /not an x402 version 2 payment/],
    ["base64 that isn't canonical", `${header()}A`, /not an x402 version 2 payment/],
    ["base64 without padding", header().replace(/=+$/, ""), /not an x402 version 2 payment/],
    ["not JSON", Buffer.from("{").toString("base64"), /not an x402 version 2 payment/],
    ["an array", Buffer.from("[]").toString("base64"), /not an x402 version 2 payment/],
    ["version 1", header((p) => (p.x402Version = 1)), /not an x402 version 2 payment/],
    ["another price", header((p) => (p.accepted.amount = "1")), /answers other requirements/],
    ["another payee", header((p) => (p.accepted.payTo = OWNER)), /answers other requirements/],
    ["another agent", header((p) => (p.accepted.extra.agentTokenId = "1492")), /answers other requirements/],
    ["no accepted", header((p) => delete p.accepted), /answers other requirements/],
    ["a rounded number", header((p) => (p.accepted.maxTimeoutSeconds = 2 ** 60)), /JSON both sides read alike/],
    ["another resource", header((p) => (p.resource.url = "http://127.0.0.1:8403/other")), /for another resource/],
    ["no resource", header((p) => delete p.resource), /for another resource/],
    ["no payload", header((p) => delete p.payload), /names no transaction/],
    ["an uppercase hash", header((p) => (p.payload.txHash = HASH.toUpperCase())), /names no transaction/],
    ["a short hash", header((p) => (p.payload.txHash = "e1")), /names no transaction/],
    ["too long", "A".repeat(MAX_SIGNATURE_CHARS + 4), /too long/],
    ["one character too long", `${"A".repeat(MAX_SIGNATURE_CHARS)}=`, /too long/],
    ["as long as it may be", "A".repeat(MAX_SIGNATURE_CHARS), /not an x402 version 2 payment/],
    ["empty", "", /PAYMENT-SIGNATURE header is required/],
  ];
  for (const [name, h, why] of cases) {
    const { f, calls } = facilitator();
    const r = await seller(S, { chain: chain().chain, facilitator: f })(get(h));
    assert.equal(r.status, 402, name);
    assert.match(JSON.parse(r.body).error, why, name);
    assert.deepEqual(decode(r.headers["payment-required"]).accepts, [requirementsFor(S, RESOURCE)], name);
    assert.deepEqual(calls, [], name);
  }
  // Key order doesn't matter: both sides compare canonical JSON.
  const reordered = header((p) => (p.accepted = Object.fromEntries(Object.entries(p.accepted).reverse())));
  assert.equal((await seller(S, { chain: chain().chain, facilitator: facilitator().f })(get(reordered))).status, 200);
});

test("the facilitator's word decides the payment: invalid is a 402 with its reason, and nothing is settled", async () => {
  const invalid: VerifyResponse = { isValid: false, invalidReason: "invalid_exact_concordium_guard_claim_invalid", invalidMessage: "the claim isn't signed by the guard's agent" };
  const { f, calls } = facilitator([invalid]);
  const c = chain();
  const handle = seller(S, { chain: c.chain, facilitator: f });
  const r = await handle(get(header()));
  assert.equal(r.status, 402);
  assert.equal(JSON.parse(r.body).error, "invalid_exact_concordium_guard_claim_invalid: the claim isn't signed by the guard's agent");
  assert.deepEqual(calls.map((x) => x.path), ["/verify"]);
  assert.deepEqual(c.calls, []);
  // No answer from /verify: 502, and the payment can be presented again.
  const down = facilitator([new Error("ECONNREFUSED"), VALID]);
  const h2 = seller(S, { chain: chain().chain, facilitator: down.f });
  const lost = await h2(get(header()));
  assert.equal(lost.status, 502);
  assert.match(JSON.parse(lost.body).error, /didn't answer \/verify: ECONNREFUSED/);
  assert.equal((await h2(get(header()))).status, 200);
});

// ---- The buyer's badge -------------------------------------------------------

test("a buyer the chain doesn't back is refused with 403 and not settled, so the payment stays its own", async () => {
  const otherCard = Buffer.from(CARD).toString("utf8").replace("demo buyer", "demo buyex");
  const cases: [string, { h?: string; c?: ReturnType<typeof chain>; v?: VerifyResponse }, RegExp][] = [
    ["no badge", { h: header((p) => delete p.extensions) }, /shows no buyer badge/],
    ["another extension only", { h: header((p) => (p.extensions = { bazaar: { info: {}, schema: {} } })) }, /shows no buyer badge/],
    ["the extension without its info", { h: header((p) => (p.extensions[BUYER_EXTENSION] = { schema: {} })) }, /shows no buyer badge/],
    ["the server's info dropped", { h: header((p) => delete p.extensions[BUYER_EXTENSION].info.required) }, /isn't the one this seller sent/],
    ["another registry echoed", { h: header((p) => (p.extensions[BUYER_EXTENSION].info.registry = "<12801,0>")) }, /isn't the one this seller sent/],
    ["no token id", { h: header((p) => delete p.extensions[BUYER_EXTENSION].info.agentTokenId) }, /names no token id/],
    ["a token id with a leading zero", { h: header((p) => (p.extensions[BUYER_EXTENSION].info.agentTokenId = "01552")) }, /names no token id/],
    ["a token id past u64", { h: header((p) => (p.extensions[BUYER_EXTENSION].info.agentTokenId = (2n ** 64n).toString())) }, /names no token id/],
    ["a number as token id", { h: header((p) => (p.extensions[BUYER_EXTENSION].info.agentTokenId = 1552)) }, /names no token id/],
    ["no card", { h: header((p) => delete p.extensions[BUYER_EXTENSION].info.card) }, /carries no card/],
    ["a card that isn't a string", { h: header((p) => (p.extensions[BUYER_EXTENSION].info.card = 7)) }, /carries no card/],
    ["a card as an array of bytes", { h: header((p) => (p.extensions[BUYER_EXTENSION].info.card = [123, 125])) }, /carries no card/],
    ["a card that isn't base64", { h: header((p) => (p.extensions[BUYER_EXTENSION].info.card = "not base64!")) }, /isn't base64/],
    ["a card past 64 KiB", { h: header(() => {}, { agentTokenId: "1552", card: new Uint8Array(65_537) }) }, /over 65536 bytes/],
    // The largest card fits in the header, and is read (then hashed).
    ["a 64 KiB card", { h: header(() => {}, { agentTokenId: "1552", card: new Uint8Array(65_536) }) }, /the card's SHA-256 is/],
    ["the seller's own agent", { h: header((p) => (p.extensions[BUYER_EXTENSION].info.agentTokenId = "1491")) }, /the seller's own agent/],
    ["another card's bytes", { h: header(() => {}, { agentTokenId: "1552", card: Buffer.from(otherCard) }) }, /the card's SHA-256 is/],
    ["a card that names no guard", { h: header(() => {}, { agentTokenId: "1552", card: NO_GUARD }), c: chain({ entries: new Map([[1552n, entry({ metadataHash: cardHash(NO_GUARD) })]]) }) }, /the buyer's card names no guard/],
    ["not registered", { c: chain({ entries: new Map() }) }, /agent 1552 isn't registered/],
    ["revoked", { c: chain({ entries: new Map([[1552n, entry({ status: "Revoked" })]]) }) }, /the entry is revoked/],
    ["an unreadable entry", { c: chain({ entries: new Map([[1552n, new Error("UNAVAILABLE")]]) }) }, /couldn't be read: UNAVAILABLE/],
    ["another guard paid", { v: { isValid: true, payer: "<13160,0>" } }, /the card names guard .*13159.*, and <13160,0> paid/],
    ["a payer that isn't a guard", { v: { isValid: true, payer: "3Zzd" } }, /named no guard as payer/],
    ["a guard owned by someone else", { c: chain({ config: { ...CONFIG, owner: SELLER } }) }, /the guard's owner .* isn't the entry's owner/],
    ["a guard whose agent isn't the card's", { c: chain({ config: { ...CONFIG, agent: SELLER } }) }, /the card names the account .*, the guard's agent is 38ce/],
    ["an unreadable guard", { c: chain({ config: new Error("UNAVAILABLE") }) }, /the guard that paid couldn't be read: UNAVAILABLE/],
  ];
  for (const [name, o, why] of cases) {
    const { f, calls } = facilitator([o.v ?? VALID]);
    const lines: string[] = [];
    const handle = seller(S, { chain: (o.c ?? chain()).chain, facilitator: f, log: (l) => lines.push(l) });
    const r = await handle(get(o.h ?? header()));
    assert.equal(r.status, 403, `${name}: ${r.body}`);
    const body = JSON.parse(r.body);
    assert.equal(body.error, "buyer_not_verified", name);
    assert.equal(body.transaction, HASH, name);
    assert.ok(body.problems.some((p: string) => why.test(p)), `${name}: ${body.problems}`);
    assert.deepEqual(calls.map((x) => x.path), ["/verify"], name);
    assert.match(lines[0], new RegExp(`^${HASH}: refused, `), name);
    // Not settled, so the buyer can present it again, with the right card.
    if (o.h !== undefined && o.c === undefined) {
      assert.equal((await handle(get(header()))).status, 200, `${name}, then the right card`);
    }
  }
});

test("a seller that sells to anyone reads no badge and asks the chain nothing", async () => {
  const { f, calls } = facilitator();
  const c = chain();
  const lines: string[] = [];
  const handle = seller({ ...S, buyers: "any" }, { chain: c.chain, facilitator: f, log: (l) => lines.push(l) });
  // A payment for the anyone-seller's 402 has no extension.
  const anyChallenge = paymentRequired({ ...S, buyers: "any" }, RESOURCE, "x");
  const h = paymentHeader(anyChallenge.resource, (anyChallenge.accepts as unknown[])[0], HASH, SIG);
  const r = await handle(get(h));
  assert.equal(r.status, 200);
  assert.deepEqual(c.calls, []);
  assert.deepEqual(calls.map((x) => x.path), ["/verify", "/settle"]);
  assert.match(lines[0], /to any buyer$/);
});

// ---- Settling once ------------------------------------------------------------

test("a lost /settle answer: the retry with the same payment is delivered, once", async () => {
  const { f, calls } = facilitator([VALID], [new Error("socket hang up"), ALREADY]);
  const handle = seller(S, { chain: chain().chain, facilitator: f });
  const lost = await handle(get(header()));
  assert.equal(lost.status, 502);
  assert.match(JSON.parse(lost.body).error, /didn't answer \/settle: socket hang up; retry with the same PAYMENT-SIGNATURE/);
  // The facilitator took it the first time: "already settled" is ours.
  const retry = await handle(get(header()));
  assert.equal(retry.status, 200);
  assert.deepEqual(decode(retry.headers["payment-response"]), { success: true, payer: "<13159,0>", transaction: HASH, network: TESTNET });
  const third = await handle(get(header()));
  assert.equal(third.status, 402);
  assert.match(JSON.parse(third.body).error, /already bought/);
  assert.deepEqual(calls.map((x) => x.path), ["/verify", "/settle", "/verify", "/settle"]);
});

test("already settled, and not by a request of ours that lost its answer, is refused", async () => {
  const { f } = facilitator([VALID], [ALREADY]);
  const handle = seller(S, { chain: chain().chain, facilitator: f });
  const r = await handle(get(header()));
  assert.equal(r.status, 402);
  assert.match(JSON.parse(r.body).error, /^invalid_exact_concordium_guard_already_settled: this payment has already been settled once$/);
  assert.deepEqual(decode(r.headers["payment-response"]), ALREADY);
  // And stays refused: no record of ours makes it ours.
  assert.equal((await handle(get(header()))).status, 402);
});

test("settlement_pending, or another failure, is a 402 and the payment can be presented again", async () => {
  const pending: SettleResponse = { success: false, errorReason: "settlement_pending", errorMessage: "the transaction is not final yet", transaction: HASH, network: TESTNET };
  const { f } = facilitator([VALID], [pending, SETTLED]);
  const handle = seller(S, { chain: chain().chain, facilitator: f });
  const r = await handle(get(header()));
  assert.equal(r.status, 402);
  assert.match(JSON.parse(r.body).error, /^settlement_pending: /);
  assert.equal((await handle(get(header()))).status, 200);
  // A lost answer, then a pending one: the record stays "lost", so the
  // later "already settled" is still ours.
  const g = facilitator([VALID], [new Error("reset"), pending, ALREADY]);
  const h2 = seller(S, { chain: chain().chain, facilitator: g.f });
  assert.equal((await h2(get(header()))).status, 502);
  assert.equal((await h2(get(header()))).status, 402);
  assert.equal((await h2(get(header()))).status, 200);
});

test("two requests with one payment at once: one is settled, the other told to retry", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  // Settling waits, so the second request arrives while the first holds it.
  const { f, calls } = facilitator([VALID], [async () => (await gate, SETTLED)]);
  const handle = seller(S, { chain: chain().chain, facilitator: f });
  const first = handle(get(header()));
  await new Promise((r) => setTimeout(r, 10));
  const second = await handle(get(header()));
  assert.equal(second.status, 409);
  assert.equal(second.headers["retry-after"], "1");
  release();
  assert.equal((await first).status, 200);
  assert.deepEqual(calls.map((x) => x.path), ["/verify", "/settle", "/verify"]);
  // Then it is delivered, and a third asks no one.
  assert.equal((await handle(get(header()))).status, 402);
  assert.equal(calls.length, 3);
});

test("a payment delivered while another request for it waited on /verify isn't delivered again", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  // The first request's /verify is slow; the second's isn't, and delivers.
  const { f, calls } = facilitator([async () => (await gate, VALID), VALID], [SETTLED]);
  const handle = seller(S, { chain: chain().chain, facilitator: f });
  const slow = handle(get(header()));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((await handle(get(header()))).status, 200);
  release();
  const late = await slow;
  assert.equal(late.status, 402);
  assert.match(JSON.parse(late.body).error, /already bought the resource once/);
  assert.deepEqual(calls.map((x) => x.path), ["/verify", "/verify", "/settle"]);
});

test("someone with only the hash can't hold a payment: an unclaimed request doesn't keep the buyer waiting", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  // The facilitator refuses a payload without the agent's claim, slowly.
  const invalid: VerifyResponse = { isValid: false, invalidReason: "invalid_payload", invalidMessage: "payload.claim is not an account signature" };
  const f: SellerFacilitator = {
    async verify(body) {
      const claim = (body as { paymentPayload: { payload: { claim?: unknown } } }).paymentPayload.payload.claim;
      if (claim === undefined) {
        await gate;
        return invalid;
      }
      return VALID;
    },
    settle: async () => SETTLED,
  };
  const handle = seller(S, { chain: chain().chain, facilitator: f });
  const stranger = handle(get(header((p) => delete p.payload.claim)));
  await new Promise((r) => setTimeout(r, 10));
  const buyer = await handle(get(header()));
  assert.equal(buyer.status, 200);
  release();
  assert.equal((await stranger).status, 402);
});

// ---- Starting ------------------------------------------------------------------

test("the seller's wallet is its registry entry's: Active, with a wallet, for this agent", async () => {
  const seller1491 = entry({ tokenId: 1491n, owner: SELLER, wallet: SELLER, metadataHash: cardHash(SELLER_CARD) });
  const at = (e: AgentEntry | null) => chain({ entries: new Map([[1491n, e]]) }).chain;
  assert.equal(await sellerPayTo(at(seller1491), REGISTRY, 1491n), SELLER);
  await assert.rejects(sellerPayTo(at(null), REGISTRY, 1491n), /agent 1491 isn't registered/);
  await assert.rejects(sellerPayTo(at({ ...seller1491, status: "Revoked" }), REGISTRY, 1491n), /agent 1491 is revoked/);
  await assert.rejects(sellerPayTo(at({ ...seller1491, wallet: null }), REGISTRY, 1491n), /agent 1491 has no wallet/);
  await assert.rejects(sellerPayTo(at({ ...seller1491, tokenId: 1492n }), REGISTRY, 1491n), /answered for agent 1492/);
  // startSeller refuses mainnet by its genesis block and names the chain otherwise.
  const program = readSellerSettings(ENV);
  const genesis = (hex: string) => ({ async getConsensusStatus() { return { genesisBlock: BlockHash.fromHexString(hex) } as never; } });
  const testnet = genesis(`4221332d34e1694168c2a0c0b3fd0f27${"00".repeat(16)}`) as never;
  const tn = await startSeller(program, { client: testnet, chain: at(seller1491), card: SELLER_CARD });
  assert.equal(tn.network, TESTNET);
  assert.equal(tn.payTo, SELLER);
  assert.deepEqual(tn.card, SELLER_CARD);
  await assert.rejects(
    startSeller(program, { client: genesis(`9dd9ca4d19e9393877d2c44b70f89acb${"00".repeat(16)}`) as never, chain: at(seller1491), card: SELLER_CARD }),
    /refusing to run on mainnet/,
  );
  // A card a buyer would refuse: not the one anchored, or not listing this server.
  await assert.rejects(
    startSeller(program, { client: testnet, chain: at({ ...seller1491, metadataHash: cardHash(CARD) }), card: SELLER_CARD }),
    /a buyer would refuse the seller's card: the card's SHA-256 is/,
  );
  await assert.rejects(
    startSeller({ ...program, baseUrl: "http://127.0.0.1:8404" }, { client: testnet, chain: at(seller1491), card: SELLER_CARD }),
    /a buyer would refuse the seller's card: the card lists http:\/\/127\.0\.0\.1:8403, not http:\/\/127\.0\.0\.1:8404/,
  );
});

test("the seller's own card: anchored in its entry, registering it, listing its server", () => {
  const want = { network: TESTNET, registry: REGISTRY, agentId: 1491n, baseUrl: "http://127.0.0.1:8403" };
  const e = entry({ tokenId: 1491n, owner: SELLER, wallet: SELLER, metadataHash: cardHash(SELLER_CARD) });
  assert.deepEqual(sellerCardProblems(e, SELLER_CARD, want), []);
  // The path doesn't matter; the origin does.
  assert.deepEqual(sellerCardProblems(e, SELLER_CARD, { ...want, baseUrl: "http://127.0.0.1:8403/shop" }), []);
  assert.deepEqual(sellerCardProblems(e, SELLER_CARD, { ...want, baseUrl: "https://seller.example.test" }), ["the card lists http://127.0.0.1:8403, not https://seller.example.test"]);
  assert.deepEqual(sellerCardProblems(e, SELLER_CARD, { ...want, baseUrl: "http://seller.example.test" }), ["the card lists http://127.0.0.1:8403, not http://seller.example.test"]);
  // The buyer's card, anchored as the seller's, registers another agent and lists no server.
  const borrowed = sellerCardProblems({ ...e, metadataHash: cardHash(CARD) }, CARD, want);
  assert.ok(borrowed.some((p) => /0 registrations as agent 1491/.test(p)), borrowed.join("; "));
  assert.deepEqual(sellerCardProblems(null, SELLER_CARD, want), ["agent 1491 isn't registered"]);
  // At most 4 KiB, so the 402's header stays well inside what a Node client reads.
  const padded = (n: number) => {
    const card = JSON.parse(Buffer.from(SELLER_CARD).toString("utf8"));
    card.description += "d".repeat(n - SELLER_CARD.length);
    return new Uint8Array(Buffer.from(JSON.stringify(card), "utf8"));
  };
  const full = padded(SELLER_CARD_MAX_BYTES);
  assert.equal(full.length, SELLER_CARD_MAX_BYTES);
  assert.deepEqual(sellerCardProblems({ ...e, metadataHash: cardHash(full) }, full, want), []);
  const over = padded(SELLER_CARD_MAX_BYTES + 1);
  assert.deepEqual(sellerCardProblems({ ...e, metadataHash: cardHash(over) }, over, want), ["the card is 4097 bytes, and a 402 carries at most 4096"]);
  const header = Buffer.from(JSON.stringify(paymentRequired({ ...S, card: full }, RESOURCE, "x".repeat(512))), "utf8").toString("base64");
  assert.ok(header.length < 12_288, String(header.length));
  assert.match(sellerCardProblems({ ...e, status: "Revoked" }, SELLER_CARD, want).join(), /revoked/);
});

const ENV = {
  CSG_NODE: "grpc.testnet.concordium.com:20000",
  CSG_REGISTRY: "<12802,0>",
  CSG_SELLER_AGENT: "1491",
  CSG_SPONSOR: SPONSOR,
  CSG_FACILITATOR_URL: "http://127.0.0.1:8402",
  CSG_SETTLE_TOKEN: "t".repeat(32),
  CSG_SELLER_URL: "http://127.0.0.1:8403/",
  CSG_SELLER_CARD: "/c/seller.json",
};

test("csg-seller's settings come from the environment, and the token never shows in an error", () => {
  assert.deepEqual(readSellerSettings(ENV), {
    node: { host: "grpc.testnet.concordium.com", port: 20000, tls: true },
    registry: REGISTRY,
    agentTokenId: 1491n,
    feePayer: SPONSOR,
    facilitatorUrl: "http://127.0.0.1:8402",
    settleToken: "t".repeat(32),
    baseUrl: "http://127.0.0.1:8403",
    listen: { host: "127.0.0.1", port: 8403 },
    buyers: "verified",
    priceMicroCcd: "1000000",
    cardFile: "/c/seller.json",
  });
  const s = readSellerSettings({ ...ENV, CSG_BUYERS: "any", CSG_PRICE_MICROCCD: "2500000", CSG_LISTEN: "[::1]:9000" });
  assert.deepEqual([s.buyers, s.priceMicroCcd, s.listen], ["any", "2500000", { host: "::1", port: 9000 }]);
  const cases: [Record<string, string | undefined>, RegExp][] = [
    [{ CSG_SELLER_AGENT: undefined }, /CSG_SELLER_AGENT is not set/],
    [{ CSG_SELLER_CARD: undefined }, /CSG_SELLER_CARD is not set/],
    [{ CSG_SELLER_AGENT: "01491" }, /CSG_SELLER_AGENT must be the seller's token id/],
    [{ CSG_SELLER_AGENT: (2n ** 64n).toString() }, /CSG_SELLER_AGENT must be/],
    [{ CSG_SETTLE_TOKEN: "short-secret" }, /CSG_SETTLE_TOKEN must be at least 32 printable characters/],
    [{ CSG_SETTLE_TOKEN: `${"s".repeat(31)} secret` }, /CSG_SETTLE_TOKEN must be/],
    [{ CSG_REGISTRY: "12802" }, /CSG_REGISTRY must be a contract address/],
    [{ CSG_SPONSOR: "nope" }, /CSG_SPONSOR.*not a Concordium account/],
    [{ CSG_FACILITATOR_URL: "http://facilitator.example.test" }, /CSG_FACILITATOR_URL must be https, or http on this machine/],
    [{ CSG_SELLER_URL: "https://user:secret@seller.example.test" }, /CSG_SELLER_URL must have no credentials, query or fragment/],
    [{ CSG_SELLER_URL: "https://seller.example.test/?q=1" }, /CSG_SELLER_URL must have no credentials, query or fragment/],
    [{ CSG_SELLER_URL: "https://seller.example.test/#f" }, /CSG_SELLER_URL must have no credentials, query or fragment/],
    [{ CSG_SELLER_URL: "not a url" }, /CSG_SELLER_URL is not a URL/],
    [{ CSG_LISTEN: "8403" }, /CSG_LISTEN must be host:port/],
    [{ CSG_LISTEN: "h:65536" }, /CSG_LISTEN must be host:port/],
    [{ CSG_BUYERS: "some" }, /CSG_BUYERS must be any or verified/],
    [{ CSG_PRICE_MICROCCD: "0" }, /CSG_PRICE_MICROCCD must be a whole number of microCCD above 0/],
    [{ CSG_PRICE_MICROCCD: "1.5" }, /CSG_PRICE_MICROCCD must be/],
  ];
  for (const [change, why] of cases) {
    assert.throws(() => readSellerSettings({ ...ENV, ...change }), (e: Error) => {
      assert.match(e.message, why, JSON.stringify(change));
      assert.ok(!e.message.includes("secret"), "a secret is in the error");
      return true;
    });
  }
  assert.equal(readSellerSettings({ ...ENV, CSG_SELLER_URL: "https://seller.example.test" }).baseUrl, "https://seller.example.test");
});

// ---- Over HTTP ------------------------------------------------------------------

async function listen(handler: Parameters<typeof createServer>[1]) {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test("our facilitator's /verify and /settle over HTTP, behind its bearer token", async () => {
  const TOKEN = "k".repeat(40);
  const seen: unknown[] = [];
  const { server, url } = await listen(
    facilitatorHandler({
      sponsor: async () => ({ kind: "refused", why: "no" }),
      verify: async (b) => (seen.push(b), VALID),
      settle: async (b) => (seen.push(b), SETTLED),
      supported: {},
      settleToken: TOKEN,
    }),
  );
  try {
    const client = httpSellerFacilitator(url, TOKEN);
    assert.deepEqual(await client.verify({ a: 1 }), VALID);
    assert.deepEqual(await client.settle({ b: 2 }), SETTLED);
    assert.deepEqual(seen, [{ a: 1 }, { b: 2 }]);
    await assert.rejects(httpSellerFacilitator(url, "x".repeat(40)).verify({}), /answered 401/);
  } finally {
    server.close();
  }
  // Answers that aren't x402's are no answer.
  const answering = (body: unknown, status = 200) =>
    httpSellerFacilitator("http://f.test", "t", { fetch: (async () => new Response(JSON.stringify(body), { status })) as never });
  await assert.rejects(answering({ isValid: "yes" }).verify({}), /\/verify answer isn't x402's/);
  await assert.rejects(answering({ isValid: true }).verify({}), /\/verify answer isn't x402's/);
  await assert.rejects(answering({ isValid: false, invalidReason: "r" }).verify({}), /\/verify answer isn't x402's/);
  await assert.rejects(answering({ success: true, transaction: HASH, payer: "p" }).settle({}), /\/settle answer isn't x402's/);
  await assert.rejects(answering({ success: true, network: TESTNET, payer: "p" }).settle({}), /\/settle answer isn't x402's/);
  await assert.rejects(answering({ success: true, transaction: HASH, network: TESTNET }).settle({}), /\/settle answer isn't x402's/);
  await assert.rejects(answering({ success: false, transaction: HASH, network: TESTNET, errorReason: "r" }).settle({}), /\/settle answer isn't x402's/);
  await assert.rejects(answering([]).verify({}), /not an object/);
  await assert.rejects(answering("x".repeat(70_000)).verify({}), /too long/);
  await assert.rejects(answering(VALID, 500).verify({}), /answered 500/);
  assert.deepEqual(await answering({ isValid: false, invalidReason: "r", invalidMessage: "m", payer: "p" }).verify({}), { isValid: false, invalidReason: "r", invalidMessage: "m" });
  assert.deepEqual(await answering(ALREADY).settle({}), { success: false, errorReason: ALREADY.errorReason, errorMessage: ALREADY.errorMessage, transaction: HASH, network: TESTNET });
});

test("csg-seller over HTTP: the 402's PAYMENT-REQUIRED header, then the resource with PAYMENT-RESPONSE", async () => {
  const { f } = facilitator();
  const { server, url } = await listen(sellerHandler(seller(S, { chain: chain().chain, facilitator: f })));
  try {
    const first = await fetch(`${url}/report`);
    assert.equal(first.status, 402);
    assert.equal(first.headers.get("cache-control"), "no-store");
    assert.deepEqual(decode(first.headers.get("payment-required")!), await first.json());
    const paid = await fetch(`${url}/report`, { headers: { "PAYMENT-SIGNATURE": header() } });
    assert.equal(paid.status, 200);
    assert.equal(await paid.text(), RESOURCE.body);
    assert.deepEqual(decode(paid.headers.get("payment-response")!), SETTLED);
  } finally {
    server.close();
  }
  // A failure inside the logic is a 500, logged, and the server stays up.
  const lines: string[] = [];
  const broken = await listen(sellerHandler(async () => { throw new Error("boom\nline"); }, (l) => lines.push(l)));
  try {
    const r = await fetch(`${broken.url}/report`);
    assert.equal(r.status, 500);
    assert.deepEqual(await r.json(), { error: "unexpected" });
    assert.deepEqual(lines, ["unexpected: boom\\nline"]);
  } finally {
    broken.server.close();
  }
});

test("csg-seller's server reads a PAYMENT-SIGNATURE with the largest card; Node's default would refuse it", async () => {
  const big = header(() => {}, { agentTokenId: "1552", card: new Uint8Array(65_536) });
  assert.ok(big.length > 16_384 * 7, String(big.length));
  const server = sellerServer(seller(S, { chain: chain().chain, facilitator: facilitator().f }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/report`, { headers: { "PAYMENT-SIGNATURE": big } });
    // Read and checked: the card's hash isn't the entry's.
    assert.equal(r.status, 403);
    assert.match((await r.json()).problems.join(), /the card's SHA-256 is/);
  } finally {
    server.close();
  }
  const plainServer = await listen(sellerHandler(seller(S, { chain: chain().chain, facilitator: facilitator().f })));
  try {
    const r = await fetch(`${plainServer.url}/report`, { headers: { "PAYMENT-SIGNATURE": big } });
    assert.equal(r.status, 431);
  } finally {
    plainServer.server.close();
  }
});

test("the buyer we registered on testnet passes the seller's check with the card anchored there", async () => {
  // The committed card is the anchored one: its SHA-256 is testnet.json's.
  assert.equal(Buffer.from(cardHash(CARD)).toString("hex"), WORLD.buyerCard.sha256);
  const { f } = facilitator();
  const r = await seller(S, { chain: chain().chain, facilitator: f })(get(header()));
  assert.equal(r.status, 200);
  // Read as our resource server reads AccountAddress: the payTo is canonical base58.
  assert.equal(AccountAddress.fromBase58(S.payTo).address, SELLER);
});
