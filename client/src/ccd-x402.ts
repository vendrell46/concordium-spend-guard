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

/** The x402 PaymentPayload for a guarded payment that is on chain, as the
 * PAYMENT-SIGNATURE header carries it (base64 of its JSON). The payload is
 * the transaction's hash; our facilitator's /verify reads the rest from the
 * chain (ccd-settle.ts). */
export function paymentHeader(resource: unknown, accepted: unknown, txHash: string): string {
  const payment = { x402Version: 2, resource, accepted, payload: { txHash } };
  return Buffer.from(JSON.stringify(payment), "utf8").toString("base64");
}
