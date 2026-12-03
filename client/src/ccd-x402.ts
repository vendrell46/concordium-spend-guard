// An x402 v2 challenge for Concordium's `exact` scheme, turned into a
// request to the guard (payment path A in the plan: the guard pays, and our
// facilitator checks the guarded payment by simulating it).
//
// Our extension of `exact`: the requirements name the payee's agent, in
// `extra.agentRegistry` ("<index,subindex>", the CIS-8004 registry) and
// `extra.agentTokenId` (its token id, decimal). The guard then pays the
// registry's wallet for that agent, and refuses when `payTo` isn't it.
//
// The guard records a reference with every payment. For x402 it is
// sha256(REFERENCE_DOMAIN ‖ JCS({x402Version, resource, accepted})): the
// PaymentPayload without its `payload`, so a facilitator can recompute it
// from what it is sent, and a challenge edited on the way (another price,
// another payee, another resource) gives another reference.

import { createHash } from "node:crypto";

import { CARD_MAX_BYTES } from "./ccd-card.ts";
import { type PayRequest, MAX_EXPIRY_MS, accountJson, u64 } from "./ccd-guard.ts";
import { printable } from "./display.ts";

export const TESTNET = "ccd:4221332d34e1694168c2a0c0b3fd0f27";
export const MAINNET = "ccd:9dd9ca4d19e9393877d2c44b70f89acb";
export const REFERENCE_DOMAIN = "concordium-spend-guard/x402/v1";

/** RFC 8785 (JCS) for parsed JSON: keys sorted by UTF-16 code units, no
 * whitespace, strings and numbers as ECMAScript writes them. Refuses what
 * two parsers might read differently: lone surrogates, and integers past
 * 2^53, which this side's JSON.parse has already rounded. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "string") {
    if (!value.isWellFormed()) {
      throw new Error(`a string holds a lone surrogate: ${printable(value)}`);
    }
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
      throw new Error(`a number that may have been rounded: ${value}`);
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error("not a JSON object");
    }
    const entries = Object.entries(value as Record<string, unknown>);
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${canonicalJson(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  throw new Error(`not JSON: ${typeof value}`);
}

/** The 32 bytes the guard records as `reference` for an x402 payment. */
export function challengeReference(x402Version: number, resource: unknown, accepted: unknown): Uint8Array {
  return createHash("sha256")
    .update(REFERENCE_DOMAIN)
    .update(canonicalJson({ x402Version, resource, accepted }), "utf8")
    .digest();
}

/** "<12802,0>", as Concordium writes a contract address. */
export function registryJson(registry: { index: bigint; subindex: bigint }): string {
  return `<${registry.index},${registry.subindex}>`;
}

/** The furthest an x402 payment may be from settling: the guard's own
 * limit on how long a request waits. */
export const MAX_TIMEOUT_S = MAX_EXPIRY_MS / 1000;

export interface FromChallenge {
  request: PayRequest;
  /** The challenge's resource, as received. */
  resource: Record<string, unknown>;
  /** The requirements answered, as received. */
  accepted: Record<string, unknown>;
  /** The reference in hex, for the facilitator and the report. */
  reference: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Why the guard can't answer these requirements, or null if it can.
 * `sponsor` is our facilitator's account: a challenge may name it as
 * `extra.feePayer`, or name no fee payer, but never another one. Any other
 * sponsor holding our agent's signed `pay` could submit it whenever it
 * liked, inside the transaction's expiry. The facilitator checks the same
 * rules before it vouches for a payment (ccd-settle.ts). */
export function requirementsProblem(
  entry: unknown,
  registry: string,
  sponsor: string,
  network: string = TESTNET,
): string | null {
  if (!isObject(entry)) {
    return "not an object";
  }
  const { scheme, asset, amount, payTo, maxTimeoutSeconds, extra } = entry;
  if (scheme !== "exact") {
    return `scheme ${printable(String(scheme))}`;
  }
  if (entry.network === MAINNET) {
    return "mainnet: this tool pays on testnet only";
  }
  if (entry.network !== network) {
    return `network ${printable(String(entry.network))}`;
  }
  if (asset !== "CCD") {
    return `asset ${printable(String(asset))}: the guard pays CCD only`;
  }
  if (typeof amount !== "string" || !/^[1-9]\d*$/.test(amount)) {
    return "amount is not a whole number of microCCD above 0";
  }
  try {
    u64(amount, "amount");
  } catch {
    return "amount does not fit in a u64";
  }
  if (typeof payTo !== "string") {
    return "payTo is not a string";
  }
  try {
    accountJson(payTo, "payTo");
  } catch {
    return `payTo is not a Concordium account: ${printable(payTo)}`;
  }
  if (
    typeof maxTimeoutSeconds !== "number" ||
    !Number.isInteger(maxTimeoutSeconds) ||
    maxTimeoutSeconds < 1 ||
    maxTimeoutSeconds > MAX_TIMEOUT_S
  ) {
    return `maxTimeoutSeconds must be a whole number from 1 to ${MAX_TIMEOUT_S}`;
  }
  if (!isObject(extra)) {
    return "no extra: the payee isn't named in a registry";
  }
  if (extra.feePayer !== undefined && extra.feePayer !== sponsor) {
    return `extra.feePayer ${printable(String(extra.feePayer))} is not our facilitator ${sponsor}`;
  }
  if (extra.agentRegistry !== registry) {
    return `extra.agentRegistry ${printable(String(extra.agentRegistry))} is not the guard's ${registry}`;
  }
  const id = extra.agentTokenId;
  if (typeof id !== "string" || !/^(?:0|[1-9]\d*)$/.test(id)) {
    return "extra.agentTokenId is not a decimal token id";
  }
  try {
    u64(id, "agentTokenId");
  } catch {
    return "extra.agentTokenId does not fit in a u64";
  }
  return null;
}

/** The first of the challenge's `accepts` the guard can pay, as a request.
 * It expires with the challenge: a payment held for a human past
 * `maxTimeoutSeconds` can no longer buy the resource, so it must not be
 * payable later. `nowMs` is chain time; `sponsor` is our facilitator's
 * account, the only fee payer a challenge may name; `network` is the
 * chain's CAIP-2 id (testnet's, or a local chain's). */
export function requestFromChallenge(
  challenge: unknown,
  guardRegistry: { index: bigint; subindex: bigint },
  nowMs: number,
  sponsor: string,
  network: string = TESTNET,
): FromChallenge {
  if (!isObject(challenge)) {
    throw new Error("the x402 challenge must be an object");
  }
  if (challenge.x402Version !== 2) {
    throw new Error(`only x402 version 2 is read, got ${printable(String(challenge.x402Version))}`);
  }
  const { resource, accepts } = challenge;
  if (!isObject(resource) || typeof resource.url !== "string") {
    throw new Error("the challenge has no resource url");
  }
  if (!Array.isArray(accepts) || accepts.length === 0) {
    throw new Error("the challenge accepts nothing");
  }
  const registry = registryJson(guardRegistry);
  const reasons: string[] = [];
  for (const [i, entry] of accepts.entries()) {
    const why = requirementsProblem(entry, registry, sponsor, network);
    if (why !== null) {
      reasons.push(`accepts[${i}]: ${why}`);
      continue;
    }
    const accepted = entry as Record<string, unknown>;
    const extra = accepted.extra as Record<string, unknown>;
    const reference = challengeReference(2, resource, accepted);
    return {
      resource,
      request: {
        payeeAgent: extra.agentTokenId as string,
        payTo: accepted.payTo as string,
        amountMicroCcd: accepted.amount as string,
        reference,
        expiresAtMs: nowMs + (accepted.maxTimeoutSeconds as number) * 1000,
      },
      accepted,
      reference: Buffer.from(reference).toString("hex"),
    };
  }
  throw new Error(`the guard can't pay this challenge: ${reasons.join("; ")}`);
}

// ---- Claiming a payment ------------------------------------------------------
//
// A guarded payment is on chain before the resource server sees it, so its
// hash is public the moment it is final: anyone watching the guard's `Paid`
// events, who has fetched the same 402, can build the PaymentPayload and
// settle it first, and the agent that paid gets "already settled". So the
// payload also carries the guard's agent's signature over the hash, which
// only the holder of the agent's key can make; our facilitator checks it
// against the agent's keys on chain (ccd-settle.ts). It is a Concordium
// account message signature, which the SDK prefixes with the account's
// address and eight zero bytes, so it can never be a transaction.

export const CLAIM_DOMAIN = "concordium-spend-guard/x402/claim/v1";

/** The message the guard's agent signs to claim a payment. */
export function claimMessage(network: string, txHash: string): string {
  return `${CLAIM_DOMAIN}/${network}/${txHash}`;
}

/** A Concordium account signature: credential index, then key index, to
 * the signature in hex. */
export type ClaimSignature = Record<string, Record<string, string>>;

// ---- The buyer's badge, an x402 extension ---------------------------------
//
// A seller may want to know which accountable agent it sells to. It says so
// in its 402 with this extension; the buyer echoes it, appending its agent's
// token id and its Agent Card's bytes (base64). The seller checks the card
// against the registry, and the card's guard against the guard that paid
// (ccd-seller.ts). The card is public, so the bytes alone prove nothing
// about who sent them: the claim signature above does, since it is the
// agent's key that the card and the guard both name.

export const BUYER_EXTENSION = "concordium-buyer-badge";

export interface BuyerIdentity {
  /** The buyer's token id in the guard's registry, decimal. */
  agentTokenId: string;
  /** The Agent Card's exact bytes, whose SHA-256 is the entry's metadata_hash. */
  card: Uint8Array;
}

/** What to echo for the challenge's extensions: the buyer extension with
 * our identity appended, when the challenge asks for it. Throws, before
 * anything is paid, when it asks for a badge we have none to show, or when
 * its info isn't ours to read: paying first would buy nothing. Other
 * extensions are echoed unchanged, as x402 asks, except the seller's own
 * card (below): the seller has it, and PAYMENT-SIGNATURE has room for one
 * card, the buyer's. */
export function echoExtensions(extensions: unknown, buyer: BuyerIdentity | null): Record<string, unknown> | undefined {
  if (extensions === undefined) {
    return undefined;
  }
  if (!isObject(extensions)) {
    throw new Error("the challenge's extensions are not an object");
  }
  const out: Record<string, unknown> = { ...extensions };
  delete out[PAYEE_EXTENSION];
  if (Object.keys(out).length === 0 && PAYEE_EXTENSION in extensions) {
    return undefined;
  }
  const ours = extensions[BUYER_EXTENSION];
  if (ours === undefined) {
    return out;
  }
  if (!isObject(ours) || !isObject(ours.info)) {
    throw new Error(`the challenge's ${BUYER_EXTENSION} extension has no info`);
  }
  if (ours.info.agentTokenId !== undefined || ours.info.card !== undefined) {
    throw new Error(`the challenge's ${BUYER_EXTENSION} extension already names a buyer`);
  }
  if (buyer === null) {
    if (ours.info.required === true) {
      throw new Error("the seller sells only to agents with a badge, and this tool has no Agent Card configured");
    }
    return out;
  }
  out[BUYER_EXTENSION] = {
    ...ours,
    info: { ...ours.info, agentTokenId: buyer.agentTokenId, card: Buffer.from(buyer.card).toString("base64") },
  };
  return out;
}

/** What a challenge's buyer-badge extension asks for, read once
 * `echoExtensions` has accepted it: whether the badge is required, and the
 * registry the seller checks it in. Null when there is no such extension. */
export function buyerAsk(extensions: unknown): { required: boolean; registry: unknown } | null {
  const ours = isObject(extensions) ? extensions[BUYER_EXTENSION] : undefined;
  if (isObject(ours) && isObject(ours.info)) {
    return { required: ours.info.required === true, registry: ours.info.registry };
  }
  return null;
}

// ---- The payee's card, an x402 extension -----------------------------------
//
// A 402 is the word of whoever served it, and the registry is open: anyone
// can register an agent, under any name. So a look-alike server can name
// the real seller's agent, with the real wallet (the guard then pays the
// real seller for a resource the look-alike won't deliver), or register an
// agent of its own and hand over the real seller's card. The seller's card
// closes both: the 402 carries the card's bytes, which must hash to the
// payee entry's metadata_hash, register that agent, and list the origin the
// agent asked. The 402 is the origin's word (https, or this machine) and
// the card is the entry owner's, so each names the other. What is left is
// a look-alike paid as itself, at its own origin, under a name like the
// real one's: the approval screen shows the entry's name and the payee.

export const PAYEE_EXTENSION = "concordium-payee-card";

export interface PayeeCard {
  /** The payee's token id, decimal, as the 402's `extra` names it. */
  agentTokenId: string;
  /** The card's exact bytes, whose SHA-256 is the entry's metadata_hash. */
  card: Uint8Array;
}

/** The longest card text the extension may carry: CARD_MAX_BYTES in base64. */
const PAYEE_CARD_CHARS = 4 * Math.ceil(CARD_MAX_BYTES / 3);

/** The payee's card a challenge carries, or why there is none to check. */
export function payeeCardOf(extensions: unknown): PayeeCard | string {
  const ours = isObject(extensions) ? extensions[PAYEE_EXTENSION] : undefined;
  if (ours === undefined) {
    return `the 402 carries no ${PAYEE_EXTENSION} extension, so nothing ties its server to the payee`;
  }
  const info = isObject(ours) ? ours.info : undefined;
  if (!isObject(info)) {
    return `the 402's ${PAYEE_EXTENSION} extension has no info`;
  }
  const { agentTokenId, card } = info;
  if (typeof agentTokenId !== "string" || !/^(?:0|[1-9]\d{0,19})$/.test(agentTokenId)) {
    return `the 402's ${PAYEE_EXTENSION} names no agent in decimal`;
  }
  if (typeof card !== "string" || card.length > PAYEE_CARD_CHARS) {
    return `the 402's ${PAYEE_EXTENSION} carries no card of at most ${CARD_MAX_BYTES} bytes`;
  }
  const bytes = Buffer.from(card, "base64");
  if (bytes.toString("base64") !== card) {
    return `the 402's ${PAYEE_EXTENSION} card isn't base64`;
  }
  return { agentTokenId, card: Uint8Array.from(bytes) };
}

/** The extension a seller puts in its 402: its token id and its card. */
export function payeeExtension(agentTokenId: bigint, card: Uint8Array): Record<string, unknown> {
  return {
    [PAYEE_EXTENSION]: {
      info: { agentTokenId: agentTokenId.toString(), card: Buffer.from(card).toString("base64") },
      schema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          agentTokenId: { type: "string", pattern: "^(0|[1-9][0-9]*)$" },
          card: { type: "string", contentEncoding: "base64" },
        },
        required: ["agentTokenId", "card"],
      },
    },
  };
}

/** The x402 PaymentPayload for a guarded payment that is on chain, as the
 * PAYMENT-SIGNATURE header carries it (base64 of its JSON). The payload is
 * the transaction's hash and the agent's claim on it; our facilitator's
 * /verify reads the rest from the chain (ccd-settle.ts). */
export function paymentHeader(
  resource: unknown,
  accepted: unknown,
  txHash: string,
  claim: ClaimSignature,
  extensions?: Record<string, unknown>,
): string {
  const payment = {
    x402Version: 2,
    resource,
    accepted,
    payload: { txHash, claim },
    ...(extensions === undefined ? {} : { extensions }),
  };
  return Buffer.from(JSON.stringify(payment), "utf8").toString("base64");
}
