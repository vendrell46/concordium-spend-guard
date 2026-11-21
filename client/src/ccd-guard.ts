// The Concordium guard's parameters and answers, through the schema the
// contract was built with (concordium/schema/ccd_spend_guard.schema.b64) and
// @concordium/web-sdk. concordium/vectors/client.json, written from the
// contract's own types, binds this file to the contract: the tests encode
// and decode every vector here.
//
// The SDK reads every number in an answer as a bigint, so request ids stay
// exact past 2^53; this file keeps them as bigints and never as numbers.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import {
  AccountAddress,
  ContractName,
  EntrypointName,
  deserializeReceiveError,
  deserializeReceiveReturnValue,
  serializeUpdateContractParameters,
} from "@concordium/web-sdk";

export const CONTRACT = "ccd_spend_guard";
export const PAYLOAD_DOMAIN = "concordium-spend-guard/payload/v1";
/** The furthest ahead the guard lets a request expire. */
export const MAX_EXPIRY_MS = 7 * 24 * 3_600_000;
const U64_MAX = (1n << 64n) - 1n;
const SCHEMA_PATH = new URL("../../concordium/schema/ccd_spend_guard.schema.b64", import.meta.url);

/** The guard's schema, as committed. Refuses anything but canonical base64,
 * since a lenient decoder would skip stray characters silently. */
export function loadSchema(path: URL | string = SCHEMA_PATH): Buffer {
  const text = readFileSync(path, "utf8").replace(/\n$/, "");
  const bytes = Buffer.from(text, "base64");
  if (bytes.length === 0 || bytes.toString("base64") !== text) {
    throw new Error(`${String(path)}: not a base64 schema`);
  }
  return bytes;
}

/** A u64 from a bigint, a safe integer or a canonical decimal string. */
export function u64(value: bigint | number | string, field: string): bigint {
  let n: bigint;
  if (typeof value === "bigint") {
    n = value;
  } else if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new Error(`${field} must be a safe integer or a bigint, got ${value}`);
    }
    n = BigInt(value);
  } else if (/^(?:0|[1-9]\d*)$/.test(value)) {
    n = BigInt(value);
  } else {
    throw new Error(`${field} must be a decimal string, got ${JSON.stringify(value)}`);
  }
  if (n < 0n || n > U64_MAX) {
    throw new Error(`${field} does not fit in a u64: ${n}`);
  }
  return n;
}

function u64le(n: bigint): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(n);
  return out;
}

/** The registry's token id as the schema writes it: 8 bytes, little-endian,
 * in hex. Agent 5 is "0500000000000000". */
export function agentIdJson(id: bigint | number | string): string {
  return u64le(u64(id, "payee agent")).toString("hex");
}

/** Milliseconds since the epoch as the schema writes a timestamp: RFC 3339
 * with "+00:00", and milliseconds only when there are any. */
export function timestampJson(ms: number): string {
  if (!Number.isSafeInteger(ms) || ms < 0) {
    throw new Error(`a timestamp must be whole milliseconds since 1970, got ${ms}`);
  }
  const date = new Date(ms);
  if (Number.isNaN(date.getTime()) || date.getUTCFullYear() > 9999) {
    throw new Error(`timestamp out of range: ${ms}`);
  }
  return date
    .toISOString()
    .replace(/\.000Z$/, "Z")
    .replace(/Z$/, "+00:00");
}

/** A Concordium account address, checked by the SDK (50 characters,
 * base58check, version byte 1). At that length base58 has one spelling per
 * value, so the string is already canonical. The byte count is checked here
 * too, because the SDK's `fromBase58` takes bytes 1 to 33 without counting. */
export function accountJson(address: string, field: string): string {
  let bytes: Uint8Array;
  try {
    bytes = AccountAddress.toBuffer(AccountAddress.fromBase58(address));
  } catch (e) {
    throw new Error(`${field} is not a Concordium account address: ${JSON.stringify(address)}`, {
      cause: e,
    });
  }
  if (bytes.length !== 32) {
    throw new Error(`${field} does not hold 32 bytes: ${JSON.stringify(address)}`);
  }
  return address;
}

export interface PayRequest {
  /** The payee's agent id in the registry. */
  payeeAgent: bigint | number | string;
  /** Must be the registry's `agent_wallet` for that agent. */
  payTo: string;
  amountMicroCcd: bigint | number | string;
  /** 32 bytes: for x402, the hash of the challenge being answered. */
  reference: Uint8Array;
  expiresAtMs: number;
}

/** The `pay` parameter as JSON for the schema. */
export interface PayJson {
  payee_agent: string;
  pay_to: string;
  amount: string;
  reference: number[];
  expires_at: string;
}

/** The `approve` parameter: the payload as stored, with its request id. */
export interface PaymentPayloadJson extends PayJson {
  request_id: bigint;
}

/** Builds the `pay` parameter's JSON, refusing what the guard would reject
 * anyway (a zero amount, an expiry past or too far ahead) so the agent's
 * tool says why before it spends energy. `now` is for tests. */
export function payJson(req: PayRequest, now: number = Date.now()): PayJson {
  const amount = u64(req.amountMicroCcd, "amount");
  if (amount === 0n) {
    throw new Error("amount must be at least 1 microCCD");
  }
  if (!(req.reference instanceof Uint8Array) || req.reference.length !== 32) {
    throw new Error("reference must be 32 bytes");
  }
  if (req.expiresAtMs <= now) {
    throw new Error("expires_at is not in the future");
  }
  if (req.expiresAtMs > now + MAX_EXPIRY_MS) {
    throw new Error("expires_at is more than 7 days ahead");
  }
  return {
    payee_agent: agentIdJson(req.payeeAgent),
    pay_to: accountJson(req.payTo, "pay_to"),
    amount: amount.toString(),
    reference: Array.from(req.reference),
    expires_at: timestampJson(req.expiresAtMs),
  };
}

/** A parameter's bytes, through the schema. */
export function encodeParameter(schema: Buffer, entrypoint: string, json: unknown): Buffer {
  const parameter = serializeUpdateContractParameters(
    ContractName.fromString(CONTRACT),
    EntrypointName.fromString(entrypoint),
    json,
    schema,
  );
  return Buffer.from(parameter.buffer);
}

/** The SDK's JSON reader (json-bigint) builds objects with no prototype;
 * these come back as plain objects and arrays. */
function plain(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(plain);
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  }
  return value;
}

/** A return value as the SDK reads it: every number a bigint. */
export function decodeReturnValue(schema: Buffer, entrypoint: string, bytes: Uint8Array): unknown {
  return plain(
    deserializeReceiveReturnValue(
      bytes,
      schema,
      ContractName.fromString(CONTRACT),
      EntrypointName.fromString(entrypoint),
    ),
  );
}

/** A rejection's error as the SDK reads it, e.g. `{ NotAgent: [] }`. */
export function decodeError(schema: Buffer, entrypoint: string, bytes: Uint8Array): unknown {
  return plain(
    deserializeReceiveError(
      bytes,
      schema,
      ContractName.fromString(CONTRACT),
      EntrypointName.fromString(entrypoint),
    ),
  );
}

export type Outcome =
  | { kind: "Refused"; requestId: bigint; reason: string }
  | { kind: "Held"; requestId: bigint; reason: string; payloadHash: string }
  | { kind: "Paid"; requestId: bigint; to: string; amount: bigint }
  | { kind: "Expired"; requestId: bigint };

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${what}: expected an object, got ${String(value)}`);
  }
  return value as Record<string, unknown>;
}

/** The one key of a schema enum's JSON, e.g. `{ Paused: [] }`. */
function variant(value: unknown, what: string): [string, unknown] {
  const entries = Object.entries(record(value, what));
  if (entries.length !== 1) {
    throw new Error(`${what}: expected one variant, got ${entries.length}`);
  }
  return entries[0];
}

function bigintField(fields: Record<string, unknown>, name: string): bigint {
  const v = fields[name];
  if (typeof v !== "bigint") {
    throw new Error(`${name}: expected a bigint, got ${typeof v}`);
  }
  return v;
}

/** 32 numbers (bigints, as the SDK reads them) as hex. */
function bytes32(value: unknown, what: string): string {
  if (!Array.isArray(value) || value.length !== 32) {
    throw new Error(`${what}: expected 32 bytes`);
  }
  return Buffer.from(
    value.map((b) => {
      const n = typeof b === "bigint" ? b : -1n;
      if (n < 0n || n > 255n) {
        throw new Error(`${what}: not a byte: ${String(b)}`);
      }
      return Number(n);
    }),
  ).toString("hex");
}

/** Each outcome's size: a tag, the u64 request id, then its fields (a
 * one-byte reason; a reason and 32 bytes; an address and a u64 amount). */
const OUTCOME_BYTES: Record<string, number> = { Refused: 10, Held: 42, Paid: 49, Expired: 9 };

/** What `pay` or `approve` answered. The SDK's reader ignores bytes after
 * the value (12.0.2), so the size is checked here: an answer is read exactly
 * or not at all, as the guard reads the registry's. */
export function decodeOutcome(
  schema: Buffer,
  entrypoint: "pay" | "approve",
  bytes: Uint8Array,
): Outcome {
  const outcome = outcomeFromJson(decodeReturnValue(schema, entrypoint, bytes));
  if (bytes.length !== OUTCOME_BYTES[outcome.kind]) {
    throw new Error(
      `${outcome.kind}: expected ${OUTCOME_BYTES[outcome.kind]} bytes, got ${bytes.length}`,
    );
  }
  return outcome;
}

/** An outcome from its schema JSON as the SDK reads it (numbers as
 * bigints), checked field by field. */
export function outcomeFromJson(json: unknown): Outcome {
  const [kind, body] = variant(json, "outcome");
  const fields = record(body, kind);
  const requestId = bigintField(fields, "request_id");
  switch (kind) {
    case "Refused":
      return { kind, requestId, reason: variant(fields.reason, "reason")[0] };
    case "Held":
      return {
        kind,
        requestId,
        reason: variant(fields.reason, "reason")[0],
        payloadHash: bytes32(fields.payload_hash, "payload_hash"),
      };
    case "Paid": {
      const amount = fields.amount;
      if (typeof amount !== "string") {
        throw new Error("amount: expected a string");
      }
      return {
        kind,
        requestId,
        to: accountJson(String(fields.to), "to"),
        amount: u64(amount, "amount"),
      };
    }
    case "Expired":
      return { kind, requestId };
    default:
      throw new Error(`unknown outcome ${kind}`);
  }
}

/** `sha256(PAYLOAD_DOMAIN ‖ guard address ‖ payload)`, as the guard puts it
 * in `Held` and recomputes in `payloadHash`. The payload's bytes are the
 * `approve` parameter's, through the schema. */
export function payloadHash(
  schema: Buffer,
  guard: { index: bigint; subindex: bigint },
  payload: PaymentPayloadJson,
): string {
  return createHash("sha256")
    .update(PAYLOAD_DOMAIN)
    .update(u64le(u64(guard.index, "guard index")))
    .update(u64le(u64(guard.subindex, "guard subindex")))
    .update(encodeParameter(schema, "approve", payload))
    .digest("hex");
}
