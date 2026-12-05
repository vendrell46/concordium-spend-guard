// The demo's resource server: a seller that is itself an agent in the
// registry (agent 1491 on testnet), paid only through the guard.
//
// - A request without payment gets a 402: x402 v2's PaymentRequired, in the
//   PAYMENT-REQUIRED header and the body, with one `exact` CCD requirement
//   naming the seller's own agent (our extension, ccd-x402.ts) and its
//   wallet as the registry has it, and the seller's own Agent Card (the
//   payee-card extension), which lists this server: a buyer pays only when
//   the card it is shown is anchored in the seller's entry and lists the
//   origin it asked. A seller that sells only to verified agents says so
//   with the buyer-badge extension.
// - A request with PAYMENT-SIGNATURE is checked here first (x402 v2, this
//   resource, exactly these requirements), then by our facilitator's
//   `/verify`, which vouches that the guard paid this challenge and that
//   the guard's agent signed the claim.
// - The buyer's badge, when required, comes in the payload's extension:
//   the agent's token id and its card's bytes. No URL is fetched: any bytes
//   that hash to the entry's `metadata_hash` are the card. The card is
//   public, so it proves who the buyer is only through the payment: the
//   card must name the guard that paid, the guard's owner must own the
//   entry, and the guard's agent, whose key signed the claim, must be the
//   account the card names.
// - Then `/settle`, which takes each payment once, and the resource with
//   PAYMENT-RESPONSE.
//
// A lost answer from `/settle` mustn't cost the buyer the resource: the
// seller remembers which payments it sent to `/settle` without an answer,
// and a retry with the same payment that the facilitator reports as
// already settled is delivered then. That reading holds while the
// facilitator's settle token is this seller's alone: settling takes the
// token and the agent's claim, and the buyer's tool hands the claim only
// to the server the payee's card lists. A facilitator shared by several
// sellers under one token would let another holder of the token, handed
// the claim, settle first; then this payment buys the resource twice. A
// payment is delivered once. The record is in memory: after a restart, a
// payment whose answer was lost is "already settled" and its buyer has to
// ask a person.

import { createServer } from "node:http";

import { AccountAddress } from "@concordium/web-sdk";

import { type Badge, CARD_MAX_BYTES, caipContract, cardOrigins, checkBadge, guardClaimMismatch, webOrigin } from "./ccd-card.ts";
import { type Env, contractAddress, isLocal, nodeSettings, setting } from "./ccd-main.ts";
import { type ApproverGrpcLike, type GrpcLike, type GuardAddress, agentEntry, chainOf, genesisHash, grpcGuardNode } from "./ccd-node.ts";
import { type GuardConfig, guardConfig } from "./ccd-pay.ts";
import type { AgentEntry } from "./ccd-registry.ts";
import { accountJson } from "./ccd-guard.ts";
import type { SettleResponse, VerifyResponse } from "./ccd-settle.ts";
import { BUYER_EXTENSION, MAX_TIMEOUT_S, canonicalJson, payeeExtension, registryJson } from "./ccd-x402.ts";
import { plain } from "./display.ts";

export interface SellerResource {
  /** The path it is served at, exactly ("/report"). */
  path: string;
  description: string;
  mimeType: string;
  /** Its price in microCCD, decimal. */
  amountMicroCcd: string;
  body: string;
}

export interface SellerSettings {
  /** Where this server is reached, without a trailing slash; a resource's
   * URL is this followed by its path. */
  baseUrl: string;
  /** The chain's CAIP-2 id. */
  network: string;
  /** The registry the seller (and any buyer it checks) is registered in:
   * the guard's. */
  registry: GuardAddress;
  /** The seller's own token id. */
  agentTokenId: bigint;
  /** The seller's wallet, as its registry entry has it (`sellerStart`). */
  payTo: string;
  /** Our facilitator's account, named as `extra.feePayer`. */
  feePayer: string;
  maxTimeoutSeconds: number;
  /** Whether a buyer must show an Active badge from a guard. */
  buyers: "any" | "verified";
  /** The seller's own Agent Card, the exact bytes its entry anchors; every
   * 402 carries it (`sellerCardProblems` checks it at start). */
  card: Uint8Array;
  resources: SellerResource[];
}

export interface SellerChain {
  /** The registry's entry, null when the agent isn't registered. Throws
   * when it can't be read. */
  entry(registry: GuardAddress, id: bigint): Promise<AgentEntry | null>;
  /** A guard's configuration. Throws when it can't be read. */
  guardConfig(guard: GuardAddress): Promise<GuardConfig>;
}

/** Our facilitator's x402 API. Each throws when there's no answer to read. */
export interface SellerFacilitator {
  verify(body: unknown): Promise<VerifyResponse>;
  settle(body: unknown): Promise<SettleResponse>;
}

export interface SellerRequest {
  method: string;
  /** The request target as received ("/report"). */
  url: string;
  /** PAYMENT-SIGNATURE, if sent. */
  paymentSignature: string | undefined;
}

export interface SellerResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** The longest PAYMENT-SIGNATURE we read: base64 of a payload of a few
 * KiB holding a card of at most CARD_MAX_BYTES, itself in base64. About
 * 125 KiB, so csg-seller raises Node's 16 KiB header limit to this. */
export const MAX_SIGNATURE_CHARS = 4 * Math.ceil((4 * Math.ceil(CARD_MAX_BYTES / 3) + 8192) / 3);

const TOKEN_ID = /^(?:0|[1-9]\d{0,19})$/;
const HASH = /^[0-9a-f]{64}$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function json(status: number, body: unknown, headers: Record<string, string> = {}): SellerResponse {
  return { status, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) };
}

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64");

/** Strict base64: the canonical form only, so one header has one reading.
 * Node's decoder skips what isn't base64; the round trip refuses it. */
function fromBase64(text: string): Buffer | null {
  const bytes = Buffer.from(text, "base64");
  return bytes.toString("base64") === text ? bytes : null;
}

/** The seller's one `exact` requirement for a resource. */
export function requirementsFor(s: SellerSettings, r: SellerResource): Record<string, unknown> {
  return {
    scheme: "exact",
    network: s.network,
    asset: "CCD",
    amount: r.amountMicroCcd,
    payTo: s.payTo,
    maxTimeoutSeconds: s.maxTimeoutSeconds,
    extra: { agentRegistry: registryJson(s.registry), agentTokenId: s.agentTokenId.toString(), feePayer: s.feePayer },
  };
}

export function resourceInfo(s: SellerSettings, r: SellerResource): Record<string, unknown> {
  return { url: `${s.baseUrl}${r.path}`, description: r.description, mimeType: r.mimeType };
}

/** What the 402 asks of a buyer, when the seller sells to verified agents only. */
export function buyerExtension(s: SellerSettings): Record<string, unknown> {
  return {
    [BUYER_EXTENSION]: {
      info: { required: true, registry: registryJson(s.registry) },
      schema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          required: { const: true },
          registry: { type: "string" },
          agentTokenId: { type: "string", pattern: "^(0|[1-9][0-9]*)$" },
          card: { type: "string", contentEncoding: "base64" },
        },
        required: ["required", "registry"],
      },
    },
  };
}

export function paymentRequired(s: SellerSettings, r: SellerResource, error: string): Record<string, unknown> {
  return {
    x402Version: 2,
    error,
    resource: resourceInfo(s, r),
    accepts: [requirementsFor(s, r)],
    extensions: {
      ...payeeExtension(s.agentTokenId, s.card),
      ...(s.buyers === "verified" ? buyerExtension(s) : {}),
    },
  };
}

function challenge(s: SellerSettings, r: SellerResource, error: string, extra: Record<string, string> = {}): SellerResponse {
  const body = paymentRequired(s, r, plain(error));
  return json(402, body, { "payment-required": b64(body), ...extra });
}

/** The buyer the payload names, checked against the chain and the guard
 * that paid. Returns why not, or the badge. */
export async function buyerProblem(
  payment: Record<string, unknown>,
  payer: string,
  s: SellerSettings,
  chain: SellerChain,
): Promise<{ problems: string[]; badge: Badge | null; agent: bigint | null }> {
  const no = (why: string) => ({ problems: [why], badge: null, agent: null });
  const ext = isObject(payment.extensions) ? payment.extensions[BUYER_EXTENSION] : undefined;
  if (!isObject(ext) || !isObject(ext.info)) return no("the payment shows no buyer badge");
  const { info } = ext;
  // x402: the client echoes at least what the server sent.
  if (info.required !== true || info.registry !== registryJson(s.registry)) {
    return no("the buyer badge extension isn't the one this seller sent");
  }
  if (typeof info.agentTokenId !== "string" || !TOKEN_ID.test(info.agentTokenId) || BigInt(info.agentTokenId) >= 2n ** 64n) {
    return no("the buyer badge names no token id");
  }
  if (typeof info.card !== "string") return no("the buyer badge carries no card");
  const card = fromBase64(info.card);
  if (card === null) return no("the buyer's card isn't base64");
  if (card.length > CARD_MAX_BYTES) return no(`the buyer's card is over ${CARD_MAX_BYTES} bytes`);
  const agent = BigInt(info.agentTokenId);
  if (agent === s.agentTokenId) return no("the buyer names the seller's own agent");

  let payerGuard: GuardAddress;
  try {
    payerGuard = contractAddress(payer, "payer");
  } catch {
    return no("the facilitator named no guard as payer");
  }
  let entry: AgentEntry | null;
  try {
    entry = await chain.entry(s.registry, agent);
  } catch (e) {
    return no(`the buyer's entry couldn't be read: ${(e as Error).message}`);
  }
  const { problems, badge } = checkBadge(entry, new Uint8Array(card), { network: s.network, registry: s.registry, agentId: agent });
  if (badge === null) return { problems, badge: null, agent };
  // A verified buyer pays through a guard its card names.
  if (badge.guard === null) return { problems: ["the buyer's card names no guard"], badge: null, agent };
  if (badge.guard !== caipContract(s.network, payerGuard)) {
    return { problems: [`the card names guard ${JSON.stringify(badge.guard)}, and ${payer} paid`], badge: null, agent };
  }
  let config: GuardConfig;
  try {
    config = await chain.guardConfig(payerGuard);
  } catch (e) {
    return { problems: [`the guard that paid couldn't be read: ${(e as Error).message}`], badge: null, agent };
  }
  const mismatch = guardClaimMismatch(badge, entry!, s.network, payerGuard, config);
  if (mismatch !== null) return { problems: [mismatch], badge: null, agent };
  return { problems: [], badge, agent };
}

type Record_ = "in-flight" | "lost" | "delivered";

const ALREADY_SETTLED = "invalid_exact_concordium_guard_already_settled";

/** The request handler's logic, apart from HTTP. `log` gets one line per
 * paid request. */
export function seller(
  s: SellerSettings,
  deps: { chain: SellerChain; facilitator: SellerFacilitator; log?: (line: string) => void },
): (req: SellerRequest) => Promise<SellerResponse> {
  const { chain, facilitator, log = () => {} } = deps;
  for (const r of s.resources) {
    if (!r.path.startsWith("/") || !/^[1-9]\d*$/.test(r.amountMicroCcd)) {
      throw new Error(`resource ${plain(r.path)}: a path from / and a price in whole microCCD`);
    }
  }
  if (!Number.isInteger(s.maxTimeoutSeconds) || s.maxTimeoutSeconds < 1 || s.maxTimeoutSeconds > MAX_TIMEOUT_S) {
    throw new Error(`maxTimeoutSeconds must be a whole number from 1 to ${MAX_TIMEOUT_S}`);
  }
  const record = new Map<string, Record_>();

  return async (req) => {
    const r = s.resources.find((x) => x.path === req.url);
    if (r === undefined) return json(404, { error: "no such resource" });
    if (req.method !== "GET") return json(405, { error: "GET only" }, { allow: "GET" });
    const header = req.paymentSignature;
    if (header === undefined || header === "") return challenge(s, r, "PAYMENT-SIGNATURE header is required");
    if (header.length > MAX_SIGNATURE_CHARS) return challenge(s, r, "PAYMENT-SIGNATURE is too long");
    const raw = fromBase64(header);
    let payment: unknown;
    try {
      payment = raw === null ? null : JSON.parse(raw.toString("utf8"));
    } catch {
      payment = null;
    }
    if (!isObject(payment) || payment.x402Version !== 2) {
      return challenge(s, r, "PAYMENT-SIGNATURE is not an x402 version 2 payment");
    }
    const requirements = requirementsFor(s, r);
    try {
      if (!isObject(payment.accepted) || canonicalJson(payment.accepted) !== canonicalJson(requirements)) {
        return challenge(s, r, "the payment answers other requirements");
      }
      if (!isObject(payment.resource) || canonicalJson(payment.resource) !== canonicalJson(resourceInfo(s, r))) {
        return challenge(s, r, "the payment is for another resource");
      }
    } catch {
      return challenge(s, r, "the payment isn't JSON both sides read alike");
    }
    const txHash = isObject(payment.payload) ? payment.payload.txHash : undefined;
    if (typeof txHash !== "string" || !HASH.test(txHash)) return challenge(s, r, "the payment names no transaction");

    if (record.get(txHash) === "delivered") return challenge(s, r, "this payment has already bought the resource once");
    const body = { x402Version: 2, paymentPayload: payment, paymentRequirements: requirements };
    let verified: VerifyResponse;
    try {
      verified = await facilitator.verify(body);
    } catch (e) {
      return json(502, { error: `the facilitator didn't answer /verify: ${plain((e as Error).message)}` });
    }
    if (!verified.isValid) return challenge(s, r, `${verified.invalidReason}: ${verified.invalidMessage}`);

    // One request per payment at a time: two settling at once could both
    // read "already settled" as their own. Taken only once the facilitator
    // has checked the agent's claim, so someone who only saw the hash on
    // chain can't hold the payment and keep its buyer waiting.
    const before = record.get(txHash);
    if (before === "in-flight") return json(409, { error: "this payment is being settled; retry shortly" }, { "retry-after": "1" });
    if (before === "delivered") return challenge(s, r, "this payment has already bought the resource once");
    record.set(txHash, "in-flight");
    let after: Record_ | undefined = before;
    try {
      let buyer = "any buyer";
      if (s.buyers === "verified") {
        const b = await buyerProblem(payment, verified.payer, s, chain);
        if (b.badge === null) {
          // Not settled: the payment stays the buyer's claim, and no one
          // else can claim it without the agent's key.
          log(`${txHash}: refused, ${plain(b.problems.join("; "))}`);
          return json(403, { error: "buyer_not_verified", problems: b.problems.map((p) => plain(p)), transaction: txHash });
        }
        buyer = `agent ${b.agent} through ${verified.payer}`;
      }

      let settled: SettleResponse;
      try {
        settled = await facilitator.settle(body);
      } catch (e) {
        // It may have been taken: a retry with this payment is ours.
        after = "lost";
        return json(502, {
          error: `the facilitator didn't answer /settle: ${plain((e as Error).message)}; retry with the same PAYMENT-SIGNATURE`,
        });
      }
      // Settled by our own lost request, while the settle token is ours
      // alone (the header comment says what a shared token changes).
      if (!settled.success && !(before === "lost" && settled.errorReason === ALREADY_SETTLED)) {
        return challenge(s, r, `${settled.errorReason}: ${settled.errorMessage}`, { "payment-response": b64(settled) });
      }
      after = "delivered";
      const response = settled.success
        ? settled
        : { success: true, payer: verified.payer, transaction: txHash, network: s.network };
      log(`${txHash}: delivered ${r.path} for ${r.amountMicroCcd} microCCD to ${buyer}`);
      return { status: 200, headers: { "content-type": r.mimeType, "payment-response": b64(response) }, body: r.body };
    } finally {
      if (after === undefined) record.delete(txHash);
      else record.set(txHash, after);
    }
  };
}

/** Before serving: the seller's own entry must be Active with a wallet,
 * which is where the guard pays and what the 402 names as `payTo`. */
export async function sellerPayTo(chain: SellerChain, registry: GuardAddress, id: bigint): Promise<string> {
  const entry = await chain.entry(registry, id);
  if (entry === null) throw new Error(`agent ${id} isn't registered`);
  if (entry.tokenId !== id) throw new Error(`the registry answered for agent ${entry.tokenId}`);
  if (entry.status !== "Active") throw new Error(`agent ${id} is revoked`);
  if (entry.wallet === null) throw new Error(`agent ${id} has no wallet`);
  return AccountAddress.fromBase58(entry.wallet).address;
}

/** The largest card the seller shows. Its 402 carries the card in base64
 * inside PAYMENT-REQUIRED, itself base64, and Node's fetch reads 16 KiB of
 * response headers by default: 4 KiB keeps the header near 8 KiB. */
export const SELLER_CARD_MAX_BYTES = 4096;

/** What stops the seller's own card from holding where a buyer checks it,
 * or nothing: the seller's entry is `Active` and anchors these bytes, the
 * card registers this agent in this registry, and it lists the origin of
 * `baseUrl` as a service. A buyer refuses to pay a 402 whose card fails. */
export function sellerCardProblems(
  entry: AgentEntry | null,
  card: Uint8Array,
  want: { network: string; registry: GuardAddress; agentId: bigint; baseUrl: string },
): string[] {
  if (card.length > SELLER_CARD_MAX_BYTES) {
    return [`the card is ${card.length} bytes, and a 402 carries at most ${SELLER_CARD_MAX_BYTES}`];
  }
  const { problems, badge } = checkBadge(entry, card, want);
  if (badge === null) {
    return problems;
  }
  const origin = webOrigin(want.baseUrl);
  const listed = cardOrigins(badge.card);
  if (origin === null || !listed.includes(origin)) {
    return [`the card lists ${listed.length === 0 ? "no server" : listed.join(", ")}, not ${origin ?? want.baseUrl}`];
  }
  return [];
}

/** The HTTP server csg-seller runs: room in the headers for
 * PAYMENT-SIGNATURE with the largest card, and the usual headers beside
 * it, and nothing waits long. */
export function sellerServer(
  logic: (req: SellerRequest) => Promise<SellerResponse>,
  log: (line: string) => void = () => {},
): import("node:http").Server {
  const server = createServer({ maxHeaderSize: MAX_SIGNATURE_CHARS + 16_384 }, sellerHandler(logic, log));
  server.requestTimeout = 60_000;
  server.headersTimeout = 10_000;
  return server;
}

/** For `http.createServer`. Only the method, the target and
 * PAYMENT-SIGNATURE are read; the answer is the logic's. */
export function sellerHandler(
  logic: (req: SellerRequest) => Promise<SellerResponse>,
  log: (line: string) => void = () => {},
): (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void {
  return (req, res) => {
    const header = req.headers["payment-signature"];
    logic({ method: req.method ?? "", url: req.url ?? "", paymentSignature: Array.isArray(header) ? header.join(",") : header })
      .then((answer) => {
        res.writeHead(answer.status, {
          ...answer.headers,
          "content-length": String(Buffer.byteLength(answer.body)),
          "cache-control": "no-store",
        });
        res.end(answer.body);
      })
      .catch((e: unknown) => {
        log(`unexpected: ${plain((e as Error).message)}`);
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
        }
        res.end(JSON.stringify({ error: "unexpected" }));
      });
  };
}

/** Our facilitator's `/verify` and `/settle` over HTTP, with its bearer
 * token. An answer that isn't x402's shape throws, and the seller reads it
 * as no answer. */
export function httpSellerFacilitator(
  baseUrl: string,
  token: string,
  options: { fetch?: typeof globalThis.fetch; timeoutMs?: number } = {},
): SellerFacilitator {
  const { fetch = globalThis.fetch, timeoutMs = 30_000 } = options;
  async function post(path: string, body: unknown): Promise<Record<string, unknown>> {
    const response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    if (response.status !== 200) {
      throw new Error(`the facilitator answered ${response.status}`);
    }
    const text = await response.text();
    if (text.length > 65_536) {
      throw new Error("the facilitator's answer is too long");
    }
    const parsed = JSON.parse(text) as unknown;
    if (!isObject(parsed)) {
      throw new Error("the facilitator's answer is not an object");
    }
    return parsed;
  }
  return {
    async verify(body) {
      const a = await post("/verify", body);
      if (a.isValid === true && typeof a.payer === "string") return { isValid: true, payer: a.payer };
      if (a.isValid === false && typeof a.invalidReason === "string" && typeof a.invalidMessage === "string") {
        return { isValid: false, invalidReason: a.invalidReason, invalidMessage: a.invalidMessage };
      }
      throw new Error("the facilitator's /verify answer isn't x402's");
    },
    async settle(body) {
      const a = await post("/settle", body);
      if (typeof a.transaction !== "string" || typeof a.network !== "string") {
        throw new Error("the facilitator's /settle answer isn't x402's");
      }
      if (a.success === true && typeof a.payer === "string") {
        return { success: true, payer: a.payer, transaction: a.transaction, network: a.network };
      }
      if (a.success === false && typeof a.errorReason === "string" && typeof a.errorMessage === "string") {
        return { success: false, errorReason: a.errorReason, errorMessage: a.errorMessage, transaction: a.transaction, network: a.network };
      }
      throw new Error("the facilitator's /settle answer isn't x402's");
    },
  };
}

// ---- csg-seller's settings and chain ----------------------------------------

export interface SellerProgramSettings {
  node: { host: string; port: number; tls: boolean };
  registry: GuardAddress;
  agentTokenId: bigint;
  feePayer: string;
  facilitatorUrl: string;
  settleToken: string;
  baseUrl: string;
  listen: { host: string; port: number };
  buyers: "any" | "verified";
  priceMicroCcd: string;
  /** The path of the seller's Agent Card's exact bytes. */
  cardFile: string;
}

function webUrl(value: string, what: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${what} is not a URL`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal(url.hostname))) {
    throw new Error(`${what} must be https, or http on this machine`);
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new Error(`${what} must have no credentials, query or fragment`);
  }
  return url.href.replace(/\/$/, "");
}

/** From the environment. Errors name a variable, never the token. */
export function readSellerSettings(env: Env): SellerProgramSettings {
  const node = nodeSettings(env);
  const id = setting(env, "CSG_SELLER_AGENT");
  if (!TOKEN_ID.test(id) || BigInt(id) >= 2n ** 64n) {
    throw new Error("CSG_SELLER_AGENT must be the seller's token id in decimal");
  }
  const settleToken = setting(env, "CSG_SETTLE_TOKEN");
  if (!/^[\x21-\x7e]{32,}$/.test(settleToken)) {
    throw new Error("CSG_SETTLE_TOKEN must be at least 32 printable characters, no spaces");
  }
  const listen = env.CSG_LISTEN ?? "127.0.0.1:8403";
  const m = /^([A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\]):(\d{1,5})$/.exec(listen);
  if (m === null || Number(m[2]) > 65535) {
    throw new Error(`CSG_LISTEN must be host:port, not ${plain(listen)}`);
  }
  const buyers = env.CSG_BUYERS ?? "verified";
  if (buyers !== "any" && buyers !== "verified") {
    throw new Error("CSG_BUYERS must be any or verified");
  }
  const price = env.CSG_PRICE_MICROCCD ?? "1000000";
  if (!/^[1-9]\d{0,18}$/.test(price)) {
    throw new Error("CSG_PRICE_MICROCCD must be a whole number of microCCD above 0");
  }
  return {
    node,
    registry: contractAddress(setting(env, "CSG_REGISTRY"), "CSG_REGISTRY"),
    agentTokenId: BigInt(id),
    feePayer: accountJson(setting(env, "CSG_SPONSOR"), "CSG_SPONSOR"),
    facilitatorUrl: webUrl(setting(env, "CSG_FACILITATOR_URL"), "CSG_FACILITATOR_URL"),
    settleToken,
    baseUrl: webUrl(setting(env, "CSG_SELLER_URL"), "CSG_SELLER_URL"),
    listen: { host: m[1].replace(/^\[(.*)\]$/, "$1"), port: Number(m[2]) },
    buyers,
    priceMicroCcd: price,
    cardFile: setting(env, "CSG_SELLER_CARD"),
  };
}

/** The demo's one resource. */
export function demoResource(priceMicroCcd: string): SellerResource {
  return {
    path: "/report",
    description: "concordium-spend-guard demo: a report sold by agent 1491",
    mimeType: "application/json",
    amountMicroCcd: priceMicroCcd,
    body: JSON.stringify({ report: "Paid through a spend guard, to the wallet the registry holds for the seller." }),
  };
}

/** The registry's entries and any guard's configuration, from our node. */
export function grpcSellerChain(client: GrpcLike & Pick<ApproverGrpcLike, "getInstanceInfo">, schema: Buffer): SellerChain {
  return {
    entry: (registry, id) => agentEntry(client, registry, id),
    guardConfig: (guard) => guardConfig(grpcGuardNode(client, guard), schema),
  };
}

/** Everything before listening: refuse mainnet, find the seller's wallet,
 * and refuse a card a buyer would refuse. `card` is the bytes of
 * `p.cardFile`. */
export async function startSeller(
  p: SellerProgramSettings,
  deps: { client: Parameters<typeof genesisHash>[0]; chain: SellerChain; card: Uint8Array },
): Promise<SellerSettings> {
  const genesis = await genesisHash(deps.client);
  if (chainOf(genesis) === "mainnet") {
    throw new Error("refusing to run on mainnet: this seller is for testnet");
  }
  const payTo = await sellerPayTo(deps.chain, p.registry, p.agentTokenId);
  const network = `ccd:${genesis.slice(0, 32)}`;
  const problems = sellerCardProblems(await deps.chain.entry(p.registry, p.agentTokenId), deps.card, {
    network,
    registry: p.registry,
    agentId: p.agentTokenId,
    baseUrl: p.baseUrl,
  });
  if (problems.length > 0) {
    throw new Error(`a buyer would refuse the seller's card: ${problems.join("; ")}`);
  }
  return {
    baseUrl: p.baseUrl,
    network,
    registry: p.registry,
    agentTokenId: p.agentTokenId,
    payTo,
    feePayer: p.feePayer,
    maxTimeoutSeconds: 300,
    buyers: p.buyers,
    card: deps.card,
    resources: [demoResource(p.priceMicroCcd)],
  };
}
