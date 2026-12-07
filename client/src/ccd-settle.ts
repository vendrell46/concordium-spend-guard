// Our facilitator's x402 `/verify` and `/settle` for guarded payments, by
// transaction hash. A guarded payment is already on chain when the resource
// server sees it: the agent's `pay` tool had it sponsored and read the
// outcome (payment path A). So the PaymentPayload's `payload` is the
// transaction's hash, `{ "txHash": "<64 hex>" }`, and the facilitator
// vouches for what that transaction did:
//
// - it is final on our node, an update of our guard that ran `pay` (paid
//   on its own) or `approve` (paid when a human approved a held request),
//   and nothing else ran in the guard;
// - the guard logged exactly one `Paid`, with the mode that entrypoint
//   pays in, and otherwise only the expiries a full queue pruned first;
// - CCD left the guard once: to `payTo`, for `amount`, the account the
//   `Paid` names;
// - the `Paid` names the requirements' agent, `payTo` and `amount`, and the
//   reference the `pay` tool computed from this challenge (ccd-x402.ts), so
//   a payment for another price, payee or resource doesn't count;
// - its request hasn't expired by chain time (`expiredProblem`). That
//   reference names the resource and its terms, not the moment, so a later
//   challenge for the same thing at the same price has the same one: the
//   expiry, set from the challenge's `maxTimeoutSeconds`, is what keeps an
//   old payment from buying it again;
// - and that expiry is no later than the challenge allows
//   (`lifetimeProblem`): our tool sets it to chain time plus
//   `maxTimeoutSeconds`, but a buyer that calls the guard itself can choose
//   up to the guard's seven days, and its payment would otherwise match
//   every challenge for the same thing at the same price until then;
// - the payload's `claim` is the guard's agent's signature over the hash
//   (ccd-x402.ts), checked against the agent's keys on chain. The hash is
//   public once the payment is final, so without it anyone watching the
//   chain could settle the agent's payment before the agent does.
//
// `/verify` is read-only, as x402 requires. `/settle` checks the same and
// then records the hash, once: a payment buys one settlement, so the same
// hash presented again (or by a second resource server with the same
// requirements) is refused. The record outlives a restart only with a file
// (`fileStore`); a facilitator without the record could settle a hash
// again only until its request expires.

import { appendFile, readFile } from "node:fs/promises";

import {
  AccountAddress,
  ContractAddress,
  Parameter,
  ReceiveName,
  TransactionEventTag,
  TransactionHash,
  TransactionKindString,
  TransactionSummaryType,
  verifyMessageSignature,
} from "@concordium/web-sdk";
import type { AccountInfo, AccountTransactionSignature, BlockItemSummary } from "@concordium/web-sdk";

import { CONTRACT, u64 } from "./ccd-guard.ts";
import type { GuardAddress } from "./ccd-node.ts";
import { submissionOf } from "./ccd-node.ts";
import { type GuardEvent, decodeEvent } from "./ccd-pay.ts";
import type { ItemStatus } from "./ccd-send.ts";
import { canonicalJson, challengeReference, claimMessage, registryJson, requirementsProblem } from "./ccd-x402.ts";
import { plain } from "./display.ts";

export type Paid = Extract<GuardEvent, { kind: "Paid" }>;

/** What a finalized transaction paid through the guard. */
export interface GuardPayment {
  entrypoint: "pay" | "approve";
  paid: Paid;
  /** The request's `expires_at` in ms, read from the call's parameter. */
  expiresAtMs: bigint;
}

const MODE: Record<GuardPayment["entrypoint"], string> = { pay: "Autonomous", approve: "Approved" };

/** The one payment a finalized transaction made through the guard, read
 * exactly. Throws, saying why, for anything else. `types` is the schema's
 * event type (`eventType`). */
export function guardPaymentOf(summary: BlockItemSummary, guard: GuardAddress, types: Uint8Array): GuardPayment {
  if (summary.type !== TransactionSummaryType.AccountTransaction) {
    throw new Error(`not an account transaction: ${summary.type}`);
  }
  if (summary.transactionType === TransactionKindString.Failed) {
    throw new Error("the transaction failed, so nothing moved");
  }
  if (summary.transactionType !== TransactionKindString.Update) {
    throw new Error(`not a contract update: ${summary.transactionType}`);
  }
  const contract = ContractAddress.create(guard.index, guard.subindex);
  // Which entrypoint ran; submissionOf then checks it ran exactly once.
  const ran = summary.events.find(
    (e) => e !== null && e.tag === TransactionEventTag.Updated && ContractAddress.equals(e.address, contract),
  ) as { receiveName: ReceiveName.Type; message: Parameter.Type } | undefined;
  if (ran === undefined) {
    throw new Error("the guard didn't run");
  }
  const name = ran.receiveName.value;
  const entrypoint = name === `${CONTRACT}.pay` ? "pay" : name === `${CONTRACT}.approve` ? "approve" : null;
  if (entrypoint === null) {
    throw new Error(`the guard ran ${plain(name)}, which doesn't pay`);
  }
  const submission = submissionOf(summary, guard, entrypoint);
  if (submission.kind !== "final") {
    throw new Error(submission.why);
  }

  const events = submission.events.map((e) => decodeEvent(types, e));
  const paid = events.filter((e): e is Paid => e.kind === "Paid");
  const rest = events.filter((e) => e.kind !== "Paid" && e.kind !== "Expired");
  if (paid.length !== 1 || rest.length !== 0) {
    const names = events.map((e) => (e.kind === "Other" ? e.name : e.kind)).join(", ");
    throw new Error(`the guard logged ${names || "nothing"}, not one payment`);
  }
  const p = paid[0];
  if (entrypoint === "approve" && events.length !== 1) {
    throw new Error("approve logged more than its payment");
  }
  if (events.some((e) => e.kind === "Expired" && e.requestId === p.requestId)) {
    throw new Error(`request ${p.requestId} both paid and expired`);
  }
  if (p.mode !== MODE[entrypoint]) {
    throw new Error(`${entrypoint} paid as ${p.mode}`);
  }

  // What actually moved. Paid is logged after the transfer, and a failed
  // transfer reverts the whole transaction, but the facilitator vouches for
  // money, so it reads the transfer itself.
  const out = summary.events.filter(
    (e) =>
      e !== null &&
      ((e.tag === TransactionEventTag.Transferred && ContractAddress.equals(e.from, contract)) ||
        (e.tag === TransactionEventTag.Updated &&
          !ContractAddress.equals(e.address, contract) &&
          e.amount.microCcdAmount !== 0n)),
  );
  const payee = AccountAddress.fromBase58(p.payTo);
  if (
    out.length !== 1 ||
    out[0]!.tag !== TransactionEventTag.Transferred ||
    !AccountAddress.equals(out[0]!.to, payee) ||
    out[0]!.amount.microCcdAmount !== p.amount
  ) {
    throw new Error("the CCD that left the guard isn't exactly the payment it logged");
  }
  return { entrypoint, paid: p, expiresAtMs: expiryOf(entrypoint, Buffer.from(Parameter.toHexString(ran.message), "hex")) };
}

/** The request's expiry from the guard's parameter. `pay` takes the request,
 * 89 bytes: the token id (a length byte, 8, then 8 bytes), pay_to, amount,
 * reference and expires_at. `approve` takes the stored payload: the request
 * id, then the same. The guard reads nothing else, so anything else here
 * isn't a call it ran. */
function expiryOf(entrypoint: "pay" | "approve", bytes: Buffer): bigint {
  const at = entrypoint === "pay" ? 0 : 8;
  if (bytes.length !== at + 89 || bytes[at] !== 8) {
    throw new Error(`the guard's ${entrypoint} parameter doesn't read`);
  }
  return bytes.readBigUInt64LE(at + 81);
}

/** Why a payment can no longer buy its resource at chain time `nowMs` (the
 * request it paid has expired, and when), or null while it can. The x402
 * reference names the resource and its terms, not the moment, so every
 * later challenge for the same thing at the same price has the same one,
 * and an old payment would match it. What bounds a payment is its
 * request's expiry, which the tool set from the challenge's
 * `maxTimeoutSeconds`: past it the guard would no longer pay the request,
 * and the payment buys nothing either, as an x402 authorization past its
 * `validBefore`. The guard's own rule: expired once `now >= expires_at`. */
export function expiredProblem(expiresAtMs: bigint, nowMs: number): string | null {
  if (BigInt(Math.floor(nowMs)) < expiresAtMs) {
    return null;
  }
  return `the request it paid expired at ${new Date(Number(expiresAtMs)).toISOString()}`;
}

/** How much later than chain time plus `maxTimeoutSeconds` a request may
 * expire: the tool read its chain time from its own node, a moment before
 * ours, and two nodes' last finalized blocks can differ by a few seconds. */
export const EXPIRY_SLACK_MS = 60_000n;

/** The latest time JavaScript's Date can show. */
const DATE_MAX_MS = 8_640_000_000_000_000n;

/** Why a payment's request lasts longer than the challenge it answers
 * allows (it expires more than `maxTimeoutSeconds`, plus the slack, after
 * chain time `nowMs`), or null. Our tool sets a request's expiry to chain
 * time plus `maxTimeoutSeconds`, so its payments always pass. A buyer that
 * calls the guard itself can choose any expiry up to the guard's seven
 * days; without this, a facilitator that doesn't remember the payment would
 * settle it again for every challenge of the same resource and price until
 * then. With it, such a payment is good only in its last `maxTimeoutSeconds`,
 * as one the tool made. */
export function lifetimeProblem(expiresAtMs: bigint, nowMs: number, maxTimeoutSeconds: number): string | null {
  const latest = BigInt(Math.floor(nowMs)) + BigInt(maxTimeoutSeconds) * 1000n + EXPIRY_SLACK_MS;
  if (expiresAtMs <= latest) {
    return null;
  }
  const at = expiresAtMs <= DATE_MAX_MS ? new Date(Number(expiresAtMs)).toISOString() : `${expiresAtMs} ms`;
  return `the request it paid expires at ${at}, more than the challenge's ${maxTimeoutSeconds} s after our node's time`;
}

// ---- x402 -----------------------------------------------------------------

const PREFIX = "invalid_exact_concordium_guard";

/** Whether a guard payment paid these requirements, for the challenge whose
 * reference (hex) is `reference`: null when it did, or x402's reason and
 * why not. `/verify` and `/settle` read a payment with it, and so does the
 * `pay` tool before it claims a payment made earlier (ccd-pay.ts), so the
 * tool signs a claim only where the facilitator will honour it. The
 * requirements must already have passed `requirementsProblem`. */
export function paymentMismatch(
  paid: Paid,
  req: Record<string, unknown>,
  reference: string,
): { reason: string; message: string } | null {
  const extra = req.extra as Record<string, unknown>;
  if (paid.payTo !== req.payTo) {
    return { reason: `${PREFIX}_recipient_mismatch`, message: "the guard paid another account" };
  }
  if (paid.amount !== u64(req.amount as string, "amount")) {
    return { reason: `${PREFIX}_amount_mismatch`, message: "the guard paid another amount" };
  }
  if (paid.payeeAgent !== u64(extra.agentTokenId as string, "agentTokenId")) {
    return { reason: `${PREFIX}_agent_mismatch`, message: "the guard paid for another agent" };
  }
  if (paid.reference !== reference) {
    return { reason: `${PREFIX}_reference_mismatch`, message: "the payment was for another challenge" };
  }
  return null;
}

export type VerifyResponse =
  | { isValid: true; payer: string }
  | { isValid: false; invalidReason: string; invalidMessage: string; payer?: string };

export type SettleResponse =
  | { success: true; payer: string; transaction: string; network: string }
  | { success: false; errorReason: string; errorMessage: string; transaction: string; network: string; payer?: string };

/** Hashes already settled. `claim` is synchronous, so two settlements of
 * one hash in flight can't both win; `persist` writes it down. */
export interface SettledStore {
  claim(txHash: string): boolean;
  persist(txHash: string): Promise<void>;
}

export function memoryStore(): SettledStore {
  const seen = new Set<string>();
  return {
    claim(txHash) {
      if (seen.has(txHash)) {
        return false;
      }
      seen.add(txHash);
      return true;
    },
    async persist() {},
  };
}

const HASH = /^[0-9a-f]{64}$/;
const SIGNATURE = /^[0-9a-f]{128}$/;
const INDEX = /^(?:0|[1-9]\d{0,2})$/;

/** A claim's shape: credential index to key index to an ed25519 signature
 * in hex, at least one of each. Anything else is refused before it reaches
 * the SDK. */
function claimShape(claim: unknown): claim is AccountTransactionSignature {
  if (!isObject(claim) || Object.keys(claim).length === 0) {
    return false;
  }
  return Object.entries(claim).every(
    ([cred, keys]) =>
      INDEX.test(cred) &&
      isObject(keys) &&
      Object.keys(keys).length > 0 &&
      Object.entries(keys).every(([key, sig]) => INDEX.test(key) && typeof sig === "string" && SIGNATURE.test(sig)),
  );
}

/** A store kept in a file, one hash per line, read once at start. A line
 * that isn't a hash stops the start: a damaged record mustn't be read as
 * "nothing settled". */
export async function fileStore(path: string): Promise<SettledStore> {
  let text = "";
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    if ((e as { code?: unknown }).code !== "ENOENT") {
      throw e;
    }
  }
  const lines = text.split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  for (const [i, line] of lines.entries()) {
    if (!HASH.test(line)) {
      throw new Error(`${path} line ${i + 1} is not a transaction hash`);
    }
  }
  const memory = memoryStore();
  for (const line of lines) {
    memory.claim(line);
  }
  return {
    claim: (txHash) => memory.claim(txHash),
    persist: (txHash) => appendFile(path, `${txHash}\n`, { encoding: "utf8", flush: true }),
  };
}

export interface SettleDeps {
  guard: GuardAddress;
  /** The guard's registry, "<index,subindex>". */
  registry: string;
  /** Our account: a requirement may name it as `extra.feePayer`, no other. */
  sponsor: string;
  /** Our chain's CAIP-2 id. */
  network: string;
  /** The schema's event type. */
  types: Uint8Array;
  /** The guard's agent, as the guard names it: the one account whose key
   * can claim the guard's payments. */
  agent: string;
  /** `chainTimeMs` is chain time, which payments expire by. */
  node: { status(txHash: string): Promise<ItemStatus>; accountInfo(address: string): Promise<AccountInfo>; chainTimeMs(): Promise<number> };
}

type Checked = { ok: true; txHash: string } | { ok: false; reason: string; message: string; txHash: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function no(reason: string, message: string, txHash = ""): Checked {
  return { ok: false, reason, message: plain(message), txHash };
}

async function check(body: unknown, deps: SettleDeps): Promise<Checked> {
  if (!isObject(body) || body.x402Version !== 2) {
    return no("invalid_x402_version", "only x402 version 2 is read");
  }
  const { paymentPayload: payment, paymentRequirements: req } = body;
  if (!isObject(payment) || payment.x402Version !== 2) {
    return no("invalid_x402_version", "the payment payload is not x402 version 2");
  }
  if (!isObject(req)) {
    return no("invalid_payment_requirements", "no payment requirements");
  }
  if (req.scheme !== "exact") {
    return no("unsupported_scheme", "only exact is supported");
  }
  if (req.network !== deps.network) {
    return no("invalid_network", `this facilitator settles on ${deps.network} only`);
  }
  const problem = requirementsProblem(req, deps.registry, deps.sponsor, deps.network);
  if (problem !== null) {
    return no("invalid_payment_requirements", problem);
  }
  const { resource, accepted, payload } = payment;
  try {
    if (canonicalJson(accepted) !== canonicalJson(req)) {
      return no("invalid_payload", "the payment answers other requirements");
    }
  } catch (e) {
    return no("invalid_payload", (e as Error).message);
  }
  if (!isObject(resource) || typeof resource.url !== "string") {
    return no("invalid_payload", "the payment names no resource");
  }
  if (!isObject(payload) || typeof payload.txHash !== "string" || !HASH.test(payload.txHash)) {
    return no("invalid_payload", "payload.txHash is not a transaction hash in lowercase hex");
  }
  const txHash = payload.txHash;
  let reference: string;
  try {
    reference = Buffer.from(challengeReference(2, resource, req)).toString("hex");
  } catch (e) {
    return no("invalid_payload", (e as Error).message, txHash);
  }

  let status: ItemStatus;
  try {
    status = await deps.node.status(txHash);
  } catch (e) {
    return no("unexpected_verify_error", `our node: ${(e as Error).message}`, txHash);
  }
  if (status.kind === "absent") {
    return no("invalid_transaction_state", "our node doesn't know this transaction", txHash);
  }
  if (status.kind === "pending") {
    return no("settlement_pending", "the transaction is not final yet", txHash);
  }
  if (status.summary === null) {
    return no("unexpected_verify_error", "our node's summary is unknown to this SDK", txHash);
  }
  if (TransactionHash.toHexString(status.summary.hash) !== txHash) {
    return no("unexpected_verify_error", "our node answered for another transaction", txHash);
  }
  let made: GuardPayment;
  try {
    made = guardPaymentOf(status.summary, deps.guard, deps.types);
  } catch (e) {
    return no("invalid_transaction_state", (e as Error).message, txHash);
  }
  const mismatch = paymentMismatch(made.paid, req, reference);
  if (mismatch !== null) {
    return no(mismatch.reason, mismatch.message, txHash);
  }
  // A payment answers its own challenge only: without this, a facilitator
  // that doesn't remember an old payment would settle it again.
  let now: number;
  try {
    now = await deps.node.chainTimeMs();
  } catch (e) {
    return no("unexpected_verify_error", `our node's time: ${(e as Error).message}`, txHash);
  }
  const late = expiredProblem(made.expiresAtMs, now);
  if (late !== null) {
    return no(`${PREFIX}_expired`, `${late}, so the payment can no longer buy the resource`, txHash);
  }
  // requirementsProblem has checked maxTimeoutSeconds is a whole number of
  // seconds, at most the guard's seven days.
  const long = lifetimeProblem(made.expiresAtMs, now, req.maxTimeoutSeconds as number);
  if (long !== null) {
    return no(`${PREFIX}_expiry_too_late`, `${long}, so the payment would outlast the challenge`, txHash);
  }
  // Last, so a payment that doesn't match says so first.
  if (!claimShape(payload.claim)) {
    return no("invalid_payload", "payload.claim is not an account signature", txHash);
  }
  let info: AccountInfo;
  try {
    info = await deps.node.accountInfo(deps.agent);
  } catch (e) {
    return no("unexpected_verify_error", `the agent's keys: ${(e as Error).message}`, txHash);
  }
  let claimed: boolean;
  try {
    claimed = await verifyMessageSignature(claimMessage(deps.network, txHash), payload.claim, info);
  } catch {
    // The SDK throws for a credential or key index the account doesn't have.
    claimed = false;
  }
  if (!claimed) {
    return no(`${PREFIX}_claim_invalid`, "the claim isn't signed by the guard's agent", txHash);
  }
  return { ok: true, txHash };
}

/** x402 `/verify`: read-only. */
export async function verifyPayment(body: unknown, deps: SettleDeps): Promise<VerifyResponse> {
  const payer = registryJson(deps.guard);
  const c = await check(body, deps);
  if (!c.ok) {
    // `settlement_pending` is a settlement's code; to /verify, a payment not
    // final yet is simply not valid yet.
    const invalidReason = c.reason === "settlement_pending" ? "invalid_transaction_state" : c.reason;
    return { isValid: false, invalidReason, invalidMessage: c.message, ...(c.txHash ? { payer } : {}) };
  }
  return { isValid: true, payer };
}

/** x402 `/settle`: the checks of `/verify`, then the hash is recorded and
 * can't settle again. If writing it down fails, the answer is a failure and
 * the hash stays claimed: a resource given twice is worse than one a
 * human has to sort out. */
export async function settlePayment(body: unknown, deps: SettleDeps & { store: SettledStore }): Promise<SettleResponse> {
  const { network } = deps;
  const payer = registryJson(deps.guard);
  const c = await check(body, deps);
  if (!c.ok) {
    // `settlement_pending` must carry the hash; the others carry it when
    // there was one to look at.
    return { success: false, errorReason: c.reason, errorMessage: c.message, transaction: c.txHash, network };
  }
  if (!deps.store.claim(c.txHash)) {
    return {
      success: false,
      errorReason: `${PREFIX}_already_settled`,
      errorMessage: "this payment has already been settled once",
      transaction: c.txHash,
      network,
      payer,
    };
  }
  try {
    await deps.store.persist(c.txHash);
  } catch (e) {
    return {
      success: false,
      errorReason: "unexpected_settle_error",
      errorMessage: plain(`the settlement couldn't be recorded: ${(e as Error).message}`),
      transaction: c.txHash,
      network,
      payer,
    };
  }
  return { success: true, payer, transaction: c.txHash, network };
}
