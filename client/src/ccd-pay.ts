// The `pay` tool on Concordium: one request to the guard, and what came of
// it, in the statuses near-spend-guard's tool uses (paid, refused, pending;
// rejected when the guard refused to run, unknown when nothing says).
// Only the guard's `pay` is reachable from here: `CcdSender` has no other
// method, and the guard decides.

import { formatAmount, parseAmount } from "./amount.ts";
import {
  type PayJson,
  type PayRequest,
  type PaymentPayloadJson,
  CONTRACT,
  MAX_EXPIRY_MS,
  accountJson,
  decodeReturnValue,
  encodeParameter,
  payJson,
  payloadHash,
  u64,
} from "./ccd-guard.ts";
import type { CcdSubmission, GuardAddress, GuardNode } from "./ccd-node.ts";
import type { ItemStatus } from "./ccd-send.ts";
import { expiredProblem, guardPaymentOf, lifetimeProblem, paymentMismatch } from "./ccd-settle.ts";
import { plain, printable } from "./display.ts";
import {
  type BuyerIdentity,
  type ClaimSignature,
  type FromChallenge,
  buyerAsk,
  claimMessage,
  echoExtensions,
  paymentHeader,
  payeeCardOf,
  registryJson,
  requestFromChallenge,
  TESTNET,
} from "./ccd-x402.ts";
import { cardOrigins, checkBadge, guardClaimMismatch, webOrigin } from "./ccd-card.ts";
import type { AgentEntry } from "./ccd-registry.ts";

import {
  TransactionHash,
  deserializeTypeValue,
  parseRawModuleSchema,
  serializeSchemaType,
} from "@concordium/web-sdk";

export const CCD_DECIMALS = 6;
export const DEFAULT_EXPIRES_IN_S = 600;
/** How long a signed `pay` may wait to be included, from chain time. It
 * bounds how long a facilitator could sit on it: past this, it can never
 * run. An x402 challenge's `maxTimeoutSeconds` shortens it. */
export const TX_EXPIRY_S = 60;

/** Every number in an SDK answer is a bigint and its objects have no
 * prototype; these come back as plain objects. */
function plainJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(plainJson);
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plainJson(v)]));
  }
  return value;
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${what}: expected an object`);
  }
  return value as Record<string, unknown>;
}

function only(value: unknown, what: string): [string, unknown] {
  const entries = Object.entries(record(value, what));
  if (entries.length !== 1) {
    throw new Error(`${what}: expected one variant, got ${entries.length}`);
  }
  return entries[0];
}

function big(fields: Record<string, unknown>, name: string): bigint {
  const v = fields[name];
  if (typeof v !== "bigint") {
    throw new Error(`${name}: expected a bigint`);
  }
  return v;
}

function hex32(value: unknown, what: string): string {
  if (!Array.isArray(value) || value.length !== 32) {
    throw new Error(`${what}: expected 32 bytes`);
  }
  return Buffer.from(
    value.map((b) => {
      if (typeof b !== "bigint" || b < 0n || b > 255n) {
        throw new Error(`${what}: not a byte`);
      }
      return Number(b);
    }),
  ).toString("hex");
}

/** The registry's token id from the schema's hex: 8 bytes, little-endian. */
function agentId(value: unknown): bigint {
  if (typeof value !== "string" || !/^[0-9a-f]{16}$/.test(value)) {
    throw new Error("payee_agent: expected 8 bytes of hex");
  }
  return Buffer.from(value, "hex").readBigUInt64LE();
}

function microCcd(value: unknown, what: string): bigint {
  if (typeof value !== "string") {
    throw new Error(`${what}: expected a string`);
  }
  return u64(value, what);
}

// ---- The guard's events ----------------------------------------------------

/** What `pay` logs about its request and the pruning it may do first, and
 * what `approve` and `reject` log. */
export type GuardEvent =
  | { kind: "Refused"; requestId: bigint; payeeAgent: bigint; payTo: string; amount: bigint; reason: string }
  | {
      kind: "Held";
      requestId: bigint;
      payeeAgent: bigint;
      payTo: string;
      amount: bigint;
      reason: string;
      payloadHash: string;
    }
  | {
      kind: "Paid";
      requestId: bigint;
      payeeAgent: bigint;
      payTo: string;
      amount: bigint;
      reference: string;
      mode: string;
    }
  | { kind: "Expired"; requestId: bigint }
  | { kind: "Rejected"; requestId: bigint; by: string }
  | { kind: "Other"; name: string };

/** Each event's size: its tag, the u64 request id, the token id (a length
 * byte and 8 bytes), an address and a u64 amount, then its own fields. The
 * SDK ignores bytes after a value (12.0.2), so sizes are checked here. */
const EVENT_BYTES: Record<string, number> = { Refused: 59, Held: 91, Paid: 91, Expired: 9, Rejected: 41 };

/** The schema's type for the guard's events. */
export function eventType(schema: Buffer): Uint8Array {
  const parsed = parseRawModuleSchema({ type: "versioned", buffer: schema });
  const contract = (parsed.module.contracts as Map<string, { event?: unknown }>).get(CONTRACT);
  if (contract?.event === undefined) {
    throw new Error("the schema has no event type");
  }
  return serializeSchemaType(contract.event as Parameters<typeof serializeSchemaType>[0]);
}

/** One logged event, read exactly. Events `pay` never logs come back as
 * `Other`, by name, for the caller to refuse. */
export function decodeEvent(types: Uint8Array, hex: string): GuardEvent {
  if (!/^(?:[0-9a-f]{2})+$/.test(hex)) {
    throw new Error("an event is not hex");
  }
  const bytes = Buffer.from(hex, "hex");
  const [name, body] = only(plainJson(deserializeTypeValue(bytes, Buffer.from(types))), "event");
  const expected = EVENT_BYTES[name];
  if (expected === undefined) {
    return { kind: "Other", name };
  }
  if (bytes.length !== expected) {
    throw new Error(`${name}: expected ${expected} bytes, got ${bytes.length}`);
  }
  const f = record(body, name);
  const requestId = big(f, "request_id");
  if (name === "Expired") {
    return { kind: "Expired", requestId };
  }
  if (name === "Rejected") {
    return { kind: "Rejected", requestId, by: accountJson(String(f.by), "by") };
  }
  const common = {
    requestId,
    payeeAgent: agentId(f.payee_agent),
    payTo: accountJson(String(f.pay_to), "pay_to"),
    amount: microCcd(f.amount, "amount"),
  };
  switch (name) {
    case "Refused":
      return { kind: "Refused", ...common, reason: only(f.reason, "reason")[0] };
    case "Held":
      return {
        kind: "Held",
        ...common,
        reason: only(f.reason, "reason")[0],
        payloadHash: hex32(f.payload_hash, "payload_hash"),
      };
    default:
      return {
        kind: "Paid",
        ...common,
        reference: hex32(f.reference, "reference"),
        mode: only(f.mode, "mode")[0],
      };
  }
}

export type Decision = Extract<GuardEvent, { kind: "Refused" | "Held" | "Paid" }>;

/** What one `pay` transaction decided, from its events: exactly one
 * decision, about the request that was sent, and nothing else but the
 * expiries of other requests a full queue pruned first. */
export function decisionOf(types: Uint8Array, events: string[], sent: PayRequest): Decision {
  const decoded = events.map((e) => decodeEvent(types, e));
  const isDecision = (e: GuardEvent): e is Decision => e.kind === "Refused" || e.kind === "Held" || e.kind === "Paid";
  const decisions = decoded.filter(isDecision);
  const other = decoded.find((e) => e.kind !== "Expired" && !isDecision(e));
  if (other !== undefined) {
    throw new Error(`pay logged ${other.kind === "Other" ? other.name : other.kind}`);
  }
  if (decisions.length !== 1) {
    throw new Error(`pay logged ${decisions.length} decisions`);
  }
  const d = decisions[0];
  if (decoded.some((e) => e.kind === "Expired" && e.requestId === d.requestId)) {
    throw new Error(`request ${d.requestId} both decided and expired`);
  }
  if (
    d.payeeAgent !== u64(sent.payeeAgent, "payee agent") ||
    d.payTo !== sent.payTo ||
    d.amount !== u64(sent.amountMicroCcd, "amount")
  ) {
    throw new Error(`request ${d.requestId} is not the payment that was sent`);
  }
  if (d.kind === "Paid" && d.reference !== Buffer.from(sent.reference).toString("hex")) {
    throw new Error(`request ${d.requestId} was paid with another reference`);
  }
  if (d.kind === "Paid" && d.mode !== "Autonomous") {
    throw new Error(`request ${d.requestId} was paid as ${d.mode} by pay`);
  }
  return d;
}

// ---- Views ---------------------------------------------------------------

export interface GuardConfig {
  owner: string;
  agent: string;
  approver: string;
  registry: GuardAddress;
  perPaymentMax: bigint;
  dailyMax: bigint;
  approvalAbove: bigint;
  paused: boolean;
  nextRequestId: bigint;
  pendingCount: bigint;
  windowSpent: bigint;
}

/** Three addresses, a contract address, three amounts, a bool, a u64, a
 * u32 and an amount. */
const CONFIG_BYTES = 32 * 3 + 16 + 8 * 3 + 1 + 8 + 4 + 8;

async function call(node: GuardNode, entrypoint: string, parameter: Uint8Array): Promise<Uint8Array> {
  const answer = await node.invoke(entrypoint, parameter);
  if (answer.kind === "ok") {
    return answer.returnValue;
  }
  throw new Error(
    answer.kind === "reject"
      ? `the guard refused ${entrypoint} (code ${answer.code})`
      : `${entrypoint}: ${plain(answer.why)}`,
  );
}

/** The guard's `view`, read exactly. */
export async function guardConfig(node: GuardNode, schema: Buffer): Promise<GuardConfig> {
  const bytes = await call(node, "view", new Uint8Array());
  if (bytes.length !== CONFIG_BYTES) {
    throw new Error(`view: expected ${CONFIG_BYTES} bytes, got ${bytes.length}`);
  }
  const v = record(decodeReturnValue(schema, "view", bytes), "view");
  const registry = record(v.registry, "registry");
  const policy = record(v.policy, "policy");
  if (typeof v.paused !== "boolean") {
    throw new Error("paused: expected a bool");
  }
  return {
    owner: accountJson(String(v.owner), "owner"),
    agent: accountJson(String(v.agent), "agent"),
    approver: accountJson(String(v.approver), "approver"),
    registry: { index: big(registry, "index"), subindex: big(registry, "subindex") },
    perPaymentMax: microCcd(policy.per_payment_max, "per_payment_max"),
    dailyMax: microCcd(policy.daily_max, "daily_max"),
    approvalAbove: microCcd(policy.approval_above, "approval_above"),
    paused: v.paused,
    nextRequestId: big(v, "next_request_id"),
    pendingCount: big(v, "pending_count"),
    windowSpent: microCcd(v.window_spent, "window_spent"),
  };
}

export interface HeldRequest {
  payload: PaymentPayloadJson;
  reason: string;
  heldAtMs: bigint;
}

/** A tag, then the payload (u64, token id, address, amount, 32 bytes,
 * timestamp), its reason and when it was held. */
const PENDING_BYTES = 1 + (8 + 9 + 32 + 8 + 32 + 8) + 1 + 8;

/** The guard's `viewPending` for one request: what the approver will be
 * shown, or null when nothing waits under that id. */
export async function heldRequest(
  node: GuardNode,
  schema: Buffer,
  requestId: bigint,
): Promise<HeldRequest | null> {
  const id = u64(requestId, "request id");
  const bytes = await call(node, "viewPending", encodeParameter(schema, "viewPending", id));
  if (bytes.length !== 1 && bytes.length !== PENDING_BYTES) {
    throw new Error(`viewPending: expected 1 or ${PENDING_BYTES} bytes, got ${bytes.length}`);
  }
  const [tag, body] = only(decodeReturnValue(schema, "viewPending", bytes), "viewPending");
  if (tag === "None") {
    if (bytes.length !== 1) {
      throw new Error("viewPending: None with a body");
    }
    return null;
  }
  if (tag !== "Some" || bytes.length !== PENDING_BYTES || !Array.isArray(body) || body.length !== 1) {
    throw new Error("viewPending: not an option");
  }
  const pending = record(body[0], "pending");
  const p = record(pending.payload, "payload");
  if (big(p, "request_id") !== id) {
    throw new Error(`viewPending: asked for ${id}, the guard answered for ${String(p.request_id)}`);
  }
  if (typeof pending.held_at !== "string" || typeof p.expires_at !== "string") {
    throw new Error("viewPending: timestamps must be strings");
  }
  const heldAt = Date.parse(pending.held_at);
  if (!Number.isSafeInteger(heldAt)) {
    throw new Error("held_at: not a time");
  }
  return {
    payload: {
      request_id: id,
      payee_agent: String(p.payee_agent),
      pay_to: accountJson(String(p.pay_to), "pay_to"),
      amount: microCcd(p.amount, "amount").toString(),
      reference: Array.from(Buffer.from(hex32(p.reference, "reference"), "hex")),
      expires_at: p.expires_at,
    },
    reason: only(pending.reason, "reason")[0],
    heldAtMs: BigInt(heldAt),
  };
}

/** Refuses a set-up where the guard wouldn't take this account's requests,
 * or where the agent's key could spend outside it. The guard compares its
 * caller with the agent exactly, so an alias of the agent's account would be
 * refused by every call. Concordium has no key limited to one entrypoint
 * (NEAR's function-call key), so the account must hold no CCD of its own:
 * its fees are sponsored, and whatever it holds, it can send anywhere.
 * `allowedMicroCcd` is for dust someone else sent; it defaults to none. */
export async function checkAgent(
  node: GuardNode,
  config: GuardConfig,
  agent: string,
  allowedMicroCcd = 0n,
): Promise<void> {
  if (config.agent !== accountJson(agent, "agent")) {
    throw new Error(`the guard's agent is ${config.agent}, not ${agent}`);
  }
  const balance = await node.accountMicroCcd(agent);
  if (balance > allowedMicroCcd) {
    throw new Error(
      `refusing to run: the agent's account holds ${ccd(balance)}, which it can spend outside the guard; ` +
        `move it to the guard or the owner (allowed: ${ccd(allowedMicroCcd)})`,
    );
  }
}

// ---- The tool --------------------------------------------------------------

export interface DirectInput {
  payee_agent: string;
  pay_to: string;
  /** In CCD, as the invoice writes it ("1.5"). */
  amount: string;
  /** 32 bytes of hex, recorded with the payment; zeros if left out. */
  reference?: string;
  expires_in_s?: number;
}

/** An x402 challenge to pay, with `url`, the URL that answered with it; and
 * with `paid_tx`, one already paid by that transaction (a held payment a
 * person approved, or an earlier `pay` whose answer was lost) to claim
 * without paying again. csg-pay-mcp needs `url` either way. */
export type CcdPayInput = { x402: unknown; url?: string; paid_tx?: string } | DirectInput;

const DIRECT_FIELDS = ["payee_agent", "pay_to", "amount", "reference", "expires_in_s"];

/** `pay`'s input as it arrives from a model: either an x402 challenge, or a
 * payment named field by field. Anything unexpected is refused. */
export function parseCcdPayInput(value: unknown): CcdPayInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("pay takes an object");
  }
  const input = value as Record<string, unknown>;
  const keys = Object.keys(input);
  if (keys.includes("x402")) {
    if (keys.some((key) => key !== "x402" && key !== "paid_tx" && key !== "url")) {
      throw new Error("an x402 challenge comes with url, or with paid_tx: the challenge says what to pay");
    }
    if (input.url !== undefined && (typeof input.url !== "string" || input.url.length > 2048)) {
      throw new Error("url must be the URL that answered with this 402, as text");
    }
    const asked = input.url === undefined ? {} : { url: input.url };
    if (!keys.includes("paid_tx")) {
      return { x402: input.x402, ...asked };
    }
    if (typeof input.paid_tx !== "string" || !/^[0-9a-f]{64}$/.test(input.paid_tx)) {
      throw new Error("paid_tx must be a transaction hash, 64 lowercase hex characters");
    }
    return { x402: input.x402, ...asked, paid_tx: input.paid_tx };
  }
  for (const key of keys) {
    if (!DIRECT_FIELDS.includes(key)) {
      throw new Error(`pay has no input ${printable(key)}`);
    }
  }
  const { payee_agent, pay_to, amount, reference, expires_in_s } = input;
  if (typeof payee_agent !== "string" || !/^(?:0|[1-9]\d*)$/.test(payee_agent)) {
    throw new Error("payee_agent must be the payee's token id in the registry, in decimal");
  }
  if (typeof pay_to !== "string") {
    throw new Error("pay_to must be a Concordium account address");
  }
  if (typeof amount !== "string") {
    throw new Error('amount must be a string such as "1.5", in CCD');
  }
  if (reference !== undefined && (typeof reference !== "string" || !/^[0-9a-f]{64}$/.test(reference))) {
    throw new Error("reference must be 64 lowercase hex characters");
  }
  if (expires_in_s !== undefined && typeof expires_in_s !== "number") {
    throw new Error("expires_in_s must be a number of seconds");
  }
  return {
    payee_agent,
    pay_to,
    amount,
    ...(reference === undefined ? {} : { reference }),
    ...(expires_in_s === undefined ? {} : { expires_in_s }),
  };
}

export interface CcdSender {
  /** The guard's `pay` with these parameter bytes, signed by the agent's
   * account, sponsored by our facilitator, and read back from our own node
   * once final (ccd-send.ts). The transaction expires `expiresInS` after
   * chain time. */
  pay(parameter: Uint8Array, expiresInS: number): Promise<CcdSubmission>;
}

export type CcdPayStatus = "paid" | "refused" | "pending" | "rejected" | "unknown";

export interface CcdPayReport {
  status: CcdPayStatus;
  text: string;
  request_id: string | null;
  tx_hash: string | null;
  /** For x402: the reference the facilitator checks, in hex. */
  reference: string | null;
}

function ccd(micro: bigint): string {
  return `${formatAmount(micro.toString(), CCD_DECIMALS)} CCD`;
}

/** The guard's error names by reject code (-1 is the first variant), as
 * concordium-std's `Reject` derive numbers them; vectors pin the list. */
export const ERROR_NAMES = [
  "ParseParams",
  "LogFailed",
  "NotAgent",
  "NotApprover",
  "NotOwner",
  "NotOwnerOrApprover",
  "ZeroAmount",
  "AlreadyExpired",
  "ExpiryTooFar",
  "InvalidPolicy",
  "InvalidRoles",
  "NoSuchRequest",
  "PayloadMismatch",
  "Paused",
  "CannotAfford",
  "RegistryUnavailable",
  "TransferFailed",
  "Overflow",
];

export function errorName(code: number | null): string | null {
  if (code === null || !Number.isInteger(code) || code > -1 || code < -ERROR_NAMES.length) {
    return null;
  }
  return ERROR_NAMES[-code - 1];
}

function report(
  d: Decision,
  sent: PayRequest,
  json: PayJson,
  deps: { guard: GuardAddress; schema: Buffer },
  txHash: string,
  reference: string | null,
): CcdPayReport {
  const id = d.requestId;
  const to = `${sent.payTo} (agent ${d.payeeAgent})`;
  const lines = ((): string[] => {
    switch (d.kind) {
      case "Paid":
        return [`paid: ${ccd(d.amount)} to ${to} (request ${id})`];
      case "Refused":
        return [`refused (${d.reason}): nothing was sent or reserved (request ${id})`];
      case "Held": {
        // The payload the guard stored, if it is the one sent: the approver
        // compares the same hash.
        const payload: PaymentPayloadJson = { request_id: id, ...json };
        const ours = payloadHash(deps.schema, deps.guard, payload);
        return [
          `pending (${d.reason}): request ${id} waits for a human`,
          `amount    ${ccd(d.amount)} (${d.amount} microCCD)`,
          `receiver  ${to}`,
          `expires   ${json.expires_at}`,
          `reference ${Buffer.from(sent.reference).toString("hex")}`,
          `hash      ${d.payloadHash}`,
          ...(ours === d.payloadHash
            ? []
            : [`WARNING: the guard's hash is not this payload's (${ours}). Do not approve.`]),
          `The approver reads it from the guard (viewPending ${id}) and approves that exact payload.`,
          ...(reference === null
            ? []
            : [
                "Once it is approved, call pay with this same x402 challenge and url, and paid_tx set to the approval's " +
                  "transaction hash: that pays nothing again, and gives the PAYMENT-SIGNATURE.",
              ]),
        ];
      }
    }
  })();
  if (reference !== null) {
    lines.push(`x402 reference ${reference}`);
  }
  lines.push(`transaction ${txHash}`);
  const status = d.kind === "Paid" ? "paid" : d.kind === "Refused" ? "refused" : "pending";
  return { status, text: lines.join("\n"), request_id: id.toString(), tx_hash: txHash, reference };
}

function unknown(why: string, txHash: string | null, reference: string | null): CcdPayReport {
  const tx = txHash === null ? "" : ` Transaction ${txHash}.`;
  return {
    status: "unknown",
    text: `unknown: ${plain(why)}. The payment may still go through.${tx}\nDo not pay again before checking.`,
    request_id: null,
    tx_hash: txHash,
    reference,
  };
}

/** The request a direct input names, against chain time. */
export function directRequest(input: DirectInput, nowMs: number): PayRequest {
  const expiresIn = input.expires_in_s ?? DEFAULT_EXPIRES_IN_S;
  if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn * 1000 > MAX_EXPIRY_MS) {
    throw new Error(`expires_in_s must be a whole number from 1 to ${MAX_EXPIRY_MS / 1000}`);
  }
  return {
    payeeAgent: input.payee_agent,
    payTo: input.pay_to,
    amountMicroCcd: parseAmount(input.amount, CCD_DECIMALS),
    reference: input.reference === undefined ? new Uint8Array(32) : Buffer.from(input.reference, "hex"),
    expiresAtMs: nowMs + expiresIn * 1000,
  };
}

/** Reads an agent's entry from a registry (`agentEntry` in ccd-node.ts). */
export type EntryReader = (registry: GuardAddress, id: bigint) => Promise<AgentEntry | null>;

/** What stops our own badge from holding where a seller will check it, or
 * nothing. A seller that asks for a badge checks it after the payment and
 * refuses the resource when it fails (ccd-seller.ts), so the tool runs the
 * same check first: our entry in the guard's registry is `Active` and its
 * `metadata_hash` is our card's; the card registers this agent there; and
 * the card's guard is this guard, whose owner owns the entry and whose agent
 * is the account the card names. Read fresh for every payment, since the
 * owner may have revoked the entry or changed the agent since the last.
 * The problems may quote the seller and the card: escape them to show them. */
export async function ownBadgeProblems(
  buyer: BuyerIdentity,
  askedRegistry: unknown,
  readEntry: EntryReader,
  network: string,
  guard: GuardAddress,
  config: GuardConfig,
): Promise<string[]> {
  const registry = registryJson(config.registry);
  if (askedRegistry !== registry) {
    return [
      typeof askedRegistry === "string"
        ? `the seller checks badges in ${askedRegistry}, and ours is in ${registry}`
        : `the seller names no registry for badges, and ours is in ${registry}`,
    ];
  }
  const agent = BigInt(buyer.agentTokenId);
  let entry: AgentEntry | null;
  try {
    entry = await readEntry(config.registry, agent);
  } catch (e) {
    return [`our entry couldn't be read: ${(e as Error).message}`];
  }
  const { problems, badge } = checkBadge(entry, buyer.card, { network, registry: config.registry, agentId: agent });
  if (badge === null) {
    return problems;
  }
  const mismatch = guardClaimMismatch(badge, entry!, network, guard, config);
  return mismatch === null ? [] : [mismatch];
}

/** What stops this 402's payee from being the server the agent asked, or
 * nothing. `asked` is the URL that answered with the 402: it must be https
 * (or http on this machine), and the challenge's resource must be at the
 * same origin. The challenge must carry the payee's card
 * (`concordium-payee-card`), for the agent it pays, and the card must hold
 * as a badge (the entry in the guard's registry is `Active`, its
 * `metadata_hash` is the card's, and the card registers this agent there)
 * and list that origin as a service. The entry is read fresh. The problems
 * may quote the seller: escape them to show them. */
export async function payeeCardProblems(
  asked: string,
  challenge: Record<string, unknown>,
  from: FromChallenge,
  readEntry: EntryReader,
  network: string,
  config: GuardConfig,
): Promise<string[]> {
  const origin = webOrigin(asked);
  if (origin === null) {
    return [`the URL asked, ${asked}, isn't https, or http on this machine, without credentials`];
  }
  if (webOrigin(from.resource.url as string) !== origin) {
    return [`the 402 from ${origin} sells a resource at ${from.resource.url as string}`];
  }
  const shown = payeeCardOf(challenge.extensions);
  if (typeof shown === "string") {
    return [shown];
  }
  const payee = from.request.payeeAgent;
  if (shown.agentTokenId !== payee) {
    return [`the 402 pays agent ${payee} and shows agent ${shown.agentTokenId}'s card`];
  }
  const id = BigInt(payee);
  let entry: AgentEntry | null;
  try {
    entry = await readEntry(config.registry, id);
  } catch (e) {
    return [`agent ${payee}'s entry couldn't be read: ${(e as Error).message}`];
  }
  const { problems, badge } = checkBadge(entry, shown.card, { network, registry: config.registry, agentId: id });
  if (badge === null) {
    return problems.map((p) => `agent ${payee}: ${p}`);
  }
  const listed = cardOrigins(badge.card);
  if (!listed.includes(origin)) {
    return [`agent ${payee}'s card lists ${listed.length === 0 ? "no server" : listed.join(", ")}, not ${origin}`];
  }
  return [];
}

/** The extensions an x402 payment carries back, and why a seller that
 * requires our badge would refuse it (null when it wouldn't). A seller that
 * asks for a badge gets ours, checked first as it will check it
 * (`ownBadgeProblems`); one that asks without requiring it gets the
 * extension back as it came when ours fails, rather than a failing badge. */
async function x402Extensions(
  challenge: unknown,
  buyer: BuyerIdentity | null,
  readEntry: EntryReader | undefined,
  network: string,
  guard: GuardAddress,
  config: GuardConfig,
): Promise<{ extensions: Record<string, unknown> | undefined; refusal: string | null }> {
  const asked = (challenge as Record<string, unknown>).extensions;
  let extensions = echoExtensions(asked, buyer);
  const ask = buyerAsk(asked);
  if (buyer === null || ask === null) {
    return { extensions, refusal: null };
  }
  if (readEntry === undefined) {
    throw new Error("this tool can't read the registry, so it can't check its own badge");
  }
  const problems = await ownBadgeProblems(buyer, ask.registry, readEntry, network, guard, config);
  if (problems.length === 0) {
    return { extensions, refusal: null };
  }
  if (ask.required) {
    return { extensions, refusal: `the seller sells only to agents with a badge, and ours doesn't hold (${problems.map(plain).join("; ")})` };
  }
  // Asked for, not required: no badge rather than one that fails.
  extensions = echoExtensions(asked, null);
  return { extensions, refusal: null };
}

/** Claims an x402 payment the guard has already made, without paying
 * again: a held payment that a person approved (the approval's transaction
 * paid it), or an earlier `pay` whose answer was lost. Before the agent's
 * key signs anything, the transaction is read from our node and checked
 * exactly as our facilitator's `/verify` will check it (ccd-settle.ts): a
 * final `pay` or `approve` of this guard that made one payment, and that
 * payment is this challenge's (payee, amount, agent and reference), and its
 * request hasn't expired and isn't set to outlast the challenge. So a claim
 * is signed only for a payment the facilitator will honour, and never for a
 * hash someone merely hands the agent. Throws, saying why, for anything
 * else: nothing moves here either way. */
async function claimPaid(
  txHash: string,
  from: { resource: unknown; accepted: Record<string, unknown>; reference: string },
  extensions: Record<string, unknown> | undefined,
  refusal: string | null,
  deps: {
    guard: GuardAddress;
    schema: Buffer;
    network: string | undefined;
    claim: (message: string) => Promise<ClaimSignature>;
    status: ((txHash: string) => Promise<ItemStatus>) | undefined;
    /** Chain time, which payments expire by. */
    now: number;
  },
): Promise<CcdPayReport> {
  if (deps.status === undefined) {
    throw new Error("this tool can't read transactions, so it can't claim a payment made earlier");
  }
  const status = await deps.status(txHash);
  if (status.kind === "absent") {
    throw new Error(`our node doesn't know transaction ${txHash}`);
  }
  if (status.kind === "pending") {
    throw new Error(`transaction ${txHash} isn't final yet: call again once it is`);
  }
  if (status.summary === null) {
    throw new Error(`our node's summary of ${txHash} is unknown to this SDK`);
  }
  if (TransactionHash.toHexString(status.summary.hash) !== txHash) {
    throw new Error("our node answered for another transaction");
  }
  let made: ReturnType<typeof guardPaymentOf>;
  try {
    made = guardPaymentOf(status.summary, deps.guard, eventType(deps.schema));
  } catch (e) {
    throw new Error(`transaction ${txHash} is not one payment by the guard: ${(e as Error).message}`);
  }
  const p = made.paid;
  const mismatch = paymentMismatch(p, from.accepted, from.reference);
  if (mismatch !== null) {
    throw new Error(`transaction ${txHash} didn't pay this challenge: ${mismatch.message}`);
  }
  // As /verify will: an old payment of the same resource at the same price
  // has this challenge's reference, but it paid an earlier request.
  const late = expiredProblem(made.expiresAtMs, deps.now);
  if (late !== null) {
    throw new Error(`transaction ${txHash} paid an earlier request: ${late}`);
  }
  // As /verify will: a request set to outlast this challenge was made by
  // calling the guard directly (our tool sets the expiry from the
  // challenge), and the facilitator refuses it. requestFromChallenge has
  // checked maxTimeoutSeconds is a whole number of seconds, at most seven
  // days.
  const long = lifetimeProblem(made.expiresAtMs, deps.now, from.accepted.maxTimeoutSeconds as number);
  if (long !== null) {
    throw new Error(`transaction ${txHash} paid a request set to outlast this challenge: ${long}`);
  }
  const how = made.entrypoint === "approve" ? "approved and paid" : "paid";
  const lines = [
    `paid: request ${p.requestId} was ${how}, ${ccd(p.amount)} to ${p.payTo} (agent ${p.payeeAgent}); nothing was paid again`,
    `x402 reference ${from.reference}`,
    `transaction ${txHash}`,
  ];
  if (refusal !== null) {
    // The money has moved, so this is a note, not a refusal: the seller
    // refuses the resource, unsettled, until our badge holds again. The
    // problems in it are escaped already.
    lines.push(`${refusal}: the seller will refuse the resource until it does`);
  }
  const signature = await deps.claim(claimMessage(deps.network ?? TESTNET, txHash));
  lines.push(`x402 PAYMENT-SIGNATURE ${paymentHeader(from.resource, from.accepted, txHash, signature, extensions)}`);
  return { status: "paid", text: lines.join("\n"), request_id: p.requestId.toString(), tx_hash: txHash, reference: from.reference };
}

/** Asks the guard for one payment. Throws, before anything is sent, on
 * input the guard would refuse to read; everything after sending comes back
 * as a report, because by then the payment may have happened. */
export async function ccdPay(
  input: CcdPayInput,
  deps: {
    guard: GuardAddress;
    node: GuardNode;
    schema: Buffer;
    sender: CcdSender;
    sponsor: string;
    /** The chain's CAIP-2 id, which an x402 challenge must name; testnet's
     * unless set. */
    network?: string;
    /** Signs a claim message with the agent's key (ccd-x402.ts). An x402
     * payment can't be paid without it, since its PAYMENT-SIGNATURE would
     * be anyone's to settle. */
    claim?: (message: string) => Promise<ClaimSignature>;
    /** Our agent's badge, for a seller that asks for one. */
    buyer?: BuyerIdentity | null;
    /** Reads our entry, to check our badge before a seller that asks for
     * one is paid. Needed with `buyer`. */
    readEntry?: EntryReader;
    /** A transaction's status on our node, by hash: how `paid_tx` is read. */
    status?: (txHash: string) => Promise<ItemStatus>;
    /** Pay an x402 challenge only when the payee's card lists the origin
     * that answered (`payeeCardProblems`). csg-pay-mcp always sets it. */
    checkPayee?: boolean;
  },
): Promise<CcdPayReport> {
  const { guard, node, schema, sender, sponsor, network, claim, buyer = null, readEntry } = deps;
  // Chain time, not this machine's: the guard checks expiry against it.
  const now = await node.chainTimeMs();
  let request: PayRequest;
  let reference: string | null = null;
  let expiresInS = TX_EXPIRY_S;
  let x402: { resource: unknown; accepted: unknown; extensions: Record<string, unknown> | undefined } | null = null;
  if ("x402" in input) {
    if (claim === undefined) {
      throw new Error("this tool can't sign a claim, so it pays no x402 challenge");
    }
    const config = await guardConfig(node, schema);
    const from = requestFromChallenge(input.x402, config.registry, now, sponsor, network);
    const { extensions, refusal } = await x402Extensions(input.x402, buyer, readEntry, network ?? TESTNET, guard, config);
    // A claim is what lets a seller settle the payment, so it goes only
    // where a payment would: a server the payee's card lists. A look-alike
    // holding it could hand it to the real seller and keep the resource, or
    // settle it first wherever it can settle, and serve the agent anything.
    if (deps.checkPayee === true) {
      const outcome = input.paid_tx === undefined ? "nothing was paid" : "no claim was signed, and nothing was paid again";
      if (deps.readEntry === undefined) {
        throw new Error("this tool can't read the registry, so it can't check the payee's card");
      }
      if (input.url === undefined) {
        throw new Error(`give url, the URL that answered with this 402: the payee's card must list its origin; ${outcome}`);
      }
      const problems = await payeeCardProblems(input.url, input.x402 as Record<string, unknown>, from, deps.readEntry, network ?? TESTNET, config);
      if (problems.length > 0) {
        throw new Error(`the payee's card doesn't back this server (${problems.map((p) => plain(p)).join("; ")}): ${outcome}`);
      }
    }
    if (input.paid_tx !== undefined) {
      return claimPaid(input.paid_tx, from, extensions, refusal, { guard, schema, network, claim, status: deps.status, now });
    }
    // Before anything is paid: a seller that wants a badge we can't show
    // would take the payment and refuse the resource.
    if (refusal !== null) {
      throw new Error(`${refusal}: nothing was paid`);
    }
    x402 = { resource: from.resource, accepted: from.accepted, extensions };
    request = from.request;
    reference = from.reference;
    expiresInS = Math.min(TX_EXPIRY_S, from.accepted.maxTimeoutSeconds as number);
  } else {
    request = directRequest(input, now);
  }
  const json = payJson(request, now);
  const parameter = encodeParameter(schema, "pay", json);

  const sent = await sender.pay(parameter, expiresInS);
  switch (sent.kind) {
    case "rejected": {
      const name = errorName(sent.code);
      return {
        status: "rejected",
        text: `rejected, nothing changed: ${name ?? plain(sent.why)}\ntransaction ${sent.tx_hash}`,
        request_id: null,
        tx_hash: sent.tx_hash,
        reference,
      };
    }
    case "unknown":
      return unknown(sent.why, sent.tx_hash, reference);
    case "final":
      try {
        const decision = decisionOf(eventType(schema), sent.events, request);
        const r = report(decision, request, json, deps, sent.tx_hash, reference);
        if (x402 !== null && decision.kind === "Paid") {
          // What the agent sends back to the resource server. The payment
          // is made, so a claim that can't be signed is a note, not a throw.
          try {
            const signature = await claim!(claimMessage(network ?? TESTNET, sent.tx_hash));
            r.text += `\nx402 PAYMENT-SIGNATURE ${paymentHeader(x402.resource, x402.accepted, sent.tx_hash, signature, x402.extensions)}`;
          } catch (e) {
            r.text += `\nThe claim couldn't be signed (${plain((e as Error).message)}), so there is no PAYMENT-SIGNATURE: do not pay again. To try the claim again, call pay with this x402 challenge and url, and paid_tx ${sent.tx_hash}.`;
          }
        }
        return r;
      } catch (e) {
        return unknown(`the guard's events couldn't be read (${(e as Error).message})`, sent.tx_hash, reference);
      }
  }
}

// ---- The MCP tool ----------------------------------------------------------

export const CCD_SERVER = { name: "concordium-spend-guard", version: "0.1.0" };

export const CCD_PAY_TOOL = {
  name: "pay",
  title: "Pay through concordium-spend-guard",
  description:
    "Ask the spending guard to make one CCD payment to an agent in its registry. The guard " +
    "holds the funds and decides: the answer is paid, refused, or pending (held for a human, " +
    "who approves the exact payment). It pays the registry's wallet for the payee's agent and " +
    "nothing else. Give either `x402` with `url` (the 402 challenge, as received, and the URL that answered with it) or `payee_agent`, " +
    "`pay_to` and `amount`. After a held x402 payment is approved, give the same `x402` with " +
    "`paid_tx`, the approval's transaction hash: that pays nothing again, and gives the " +
    "PAYMENT-SIGNATURE (with `url` too: the claim goes only to a server the payee's card lists). " +
    "This tool can do nothing else, and it cannot approve anything. " +
    "After `unknown`, do not pay again before checking: the payment may have gone through.",
  inputSchema: {
    type: "object",
    properties: {
      x402: {
        type: "object",
        description:
          "An x402 version 2 PaymentRequired challenge, unchanged. Its `exact` CCD requirements " +
          "on Concordium testnet must name the payee in extra.agentRegistry and extra.agentTokenId, " +
          "and it must carry the payee's Agent Card (the concordium-payee-card extension). " +
          "When it's paid, the answer ends with the PAYMENT-SIGNATURE header to retry the request with.",
      },
      url: {
        type: "string",
        description:
          "With x402: the URL you requested that answered with this 402. The payee's card must " +
          "list its origin, or nothing is paid, and no claim is signed.",
      },
      paid_tx: {
        type: "string",
        description:
          "With x402 only: the hash of the transaction that already paid this challenge, such as " +
          "the approver's approval of a held payment. Nothing is paid then: the tool checks that " +
          "transaction on chain and answers with the PAYMENT-SIGNATURE.",
      },
      payee_agent: { type: "string", description: "The payee's token id in the registry, in decimal." },
      pay_to: { type: "string", description: "The payee agent's wallet, as the registry lists it." },
      amount: { type: "string", description: 'In CCD, as the invoice writes it, such as "1.5".' },
      reference: {
        type: "string",
        description: "32 bytes of hex the guard records with the payment, such as an invoice hash.",
      },
      expires_in_s: {
        type: "integer",
        minimum: 1,
        maximum: MAX_EXPIRY_MS / 1000,
        default: DEFAULT_EXPIRES_IN_S,
        description: "How long a human has to approve, if it comes to that.",
      },
    },
    additionalProperties: false,
  },
};
