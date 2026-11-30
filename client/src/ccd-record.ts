// The guard's record: every event it logged, read from the chain in order,
// each with its transaction, block, time and sender, and checks that say
// whether anything is missing. It's what the person accountable for the
// agent, or an auditor, reads to see what the agent asked for, what the
// guard decided, and who approved or refused what (concordium/README.md maps
// it onto the EU AI Act's Article 12 record keeping).
//
// Where the transactions come from. A Concordium node has no index by
// contract, so candidates come from an indexer: the wallet-proxy's history
// of every account that ever held a role in the guard. Every candidate is
// read again from the node by its hash, so the indexer can make the record
// incomplete, never wrong. The checks then say whether it is complete:
// - A role's transactions are all here when as many were found, sent by
//   that account, as its nonce at the record's last block says it sent.
// - Anyone may call `deposit` and `pruneExpired`, and no role's history
//   lists those. Both leave marks in the guard's own state (its balance,
//   its queue), and the record is checked against that state at its last
//   block. Such a transaction can be added by hash.
//
// Summaries keep the alias a transaction was sent from, so accounts are
// grouped by their first 29 bytes, never by spelling.

import {
  AccountAddress,
  BlockHash,
  ContractAddress,
  ContractEvent,
  InitName,
  Parameter,
  ReceiveName,
  RejectReasonTag,
  TransactionEventTag,
  TransactionHash,
  TransactionKindString,
  TransactionStatusEnum,
  TransactionSummaryType,
  deserializeTypeValue,
} from "@concordium/web-sdk";
import type { BlockInfo, BlockItemStatus, BlockItemSummary, ContractContext, InstanceInfo, InvokeContractResult, AccountInfo, ConsensusStatus } from "@concordium/web-sdk";

import { formatAmount } from "./amount.ts";
import { pendingIds } from "./ccd-approve.ts";
import { CONTRACT, accountJson } from "./ccd-guard.ts";
import { type GuardAddress, type GuardNode, genesisHash, invokedOf } from "./ccd-node.ts";
import { type GuardConfig, CCD_DECIMALS, decodeEvent, errorName, eventType, guardConfig } from "./ccd-pay.ts";
import { MAINNET, TESTNET, registryJson } from "./ccd-x402.ts";
import { plain } from "./display.ts";

export const RECORD_FORMAT = "concordium-spend-guard/record/v1";

// ---- Every event the guard logs --------------------------------------------

export interface Policy {
  perPaymentMax: bigint;
  dailyMax: bigint;
  approvalAbove: bigint;
}

/** The five events about a request, as `decodeEvent` reads them, and the
 * nine the record also needs: money in and out, the owner's changes, the
 * cancellations and the creation. */
export type RecordEvent =
  | Exclude<ReturnType<typeof decodeEvent>, { kind: "Other" }>
  | { kind: "Deposited"; from: string; amount: bigint }
  | { kind: "Withdrawn"; to: string; amount: bigint }
  | { kind: "PolicySet"; policy: Policy }
  | { kind: "PausedSet"; paused: boolean }
  | { kind: "AgentSet"; agent: string }
  | { kind: "ApproverSet"; approver: string }
  | { kind: "RegistrySet"; registry: string }
  | { kind: "Cancelled"; requestId: bigint; reason: string }
  | { kind: "Initialized"; owner: string; agent: string; approver: string; registry: string; policy: Policy };

/** Each event's size: a tag byte, then its fields (an account is 32 bytes,
 * a contract address 16, an amount or a request id 8, a policy three
 * amounts, an enum without fields 1). The SDK ignores bytes after a value
 * (12.0.2), so sizes are checked here. */
const SIZES: Record<string, number> = {
  Withdrawn: 1 + 32 + 8,
  PolicySet: 1 + 24,
  PausedSet: 1 + 1,
  AgentSet: 1 + 32,
  ApproverSet: 1 + 32,
  RegistrySet: 1 + 16,
  Cancelled: 1 + 8 + 1,
  Initialized: 1 + 32 * 3 + 16 + 24,
};
/** `Deposited`'s `from` is an `Address`: a tag, then an account or a contract. */
const DEPOSITED_FROM: Record<string, number> = { Account: 1 + 1 + 32 + 8, Contract: 1 + 1 + 16 + 8 };

/** The SDK's objects have no prototype; these come back as plain ones. */
function plainJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(plainJson);
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plainJson(v)]));
  }
  return value;
}

function fields(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${what}: expected an object`);
  }
  return value as Record<string, unknown>;
}

function variant(value: unknown, what: string): [string, unknown] {
  const entries = Object.entries(fields(value, what));
  if (entries.length !== 1) {
    throw new Error(`${what}: expected one variant, got ${entries.length}`);
  }
  return entries[0];
}

/** An enum variant without fields, such as `{ AgentChanged: [] }`. */
function bare(value: unknown, what: string): string {
  const [name, body] = variant(value, what);
  if (!Array.isArray(body) || body.length !== 0) {
    throw new Error(`${what}: expected a variant without fields`);
  }
  return name;
}

/** A variant's one unnamed field, such as `{ Account: ["3..."] }`. */
function single(value: unknown, what: string): unknown {
  if (!Array.isArray(value) || value.length !== 1) {
    throw new Error(`${what}: expected one field`);
  }
  return value[0];
}

function u64Field(f: Record<string, unknown>, name: string): bigint {
  const v = f[name];
  if (typeof v !== "bigint" || v < 0n || v >= 1n << 64n) {
    throw new Error(`${name}: expected a u64`);
  }
  return v;
}

function amountField(f: Record<string, unknown>, name: string): bigint {
  const v = f[name];
  if (typeof v !== "string" || !/^(?:0|[1-9]\d{0,19})$/.test(v) || BigInt(v) >= 1n << 64n) {
    throw new Error(`${name}: expected an amount`);
  }
  return BigInt(v);
}

function accountField(f: Record<string, unknown>, name: string): string {
  const v = f[name];
  if (typeof v !== "string") {
    throw new Error(`${name}: expected an account`);
  }
  return accountJson(v, name);
}

function contractOf(value: unknown, what: string): string {
  const c = fields(value, what);
  return registryJson({ index: u64Field(c, "index"), subindex: u64Field(c, "subindex") });
}

function policyOf(value: unknown): Policy {
  const p = fields(value, "policy");
  return {
    perPaymentMax: amountField(p, "per_payment_max"),
    dailyMax: amountField(p, "daily_max"),
    approvalAbove: amountField(p, "approval_above"),
  };
}

function sized(name: string, bytes: Buffer, expected: number): void {
  if (bytes.length !== expected) {
    throw new Error(`${name}: expected ${expected} bytes, got ${bytes.length}`);
  }
}

/** One logged event, any of the guard's fourteen, read exactly. */
export function decodeRecordEvent(types: Uint8Array, hex: string): RecordEvent {
  const known = decodeEvent(types, hex);
  if (known.kind !== "Other") {
    return known;
  }
  const bytes = Buffer.from(hex, "hex");
  const [name, body] = variant(plainJson(deserializeTypeValue(bytes, Buffer.from(types))), "event");
  const f = fields(body, name);
  if (name === "Deposited") {
    const [kind, inner] = variant(f.from, "from");
    const expected = DEPOSITED_FROM[kind];
    if (expected === undefined) {
      throw new Error(`from: not an address: ${plain(kind)}`);
    }
    sized(name, bytes, expected);
    const from = kind === "Account" ? accountJson(String(single(inner, "from")), "from") : contractOf(single(inner, "from"), "from");
    return { kind: "Deposited", from, amount: amountField(f, "amount") };
  }
  const expected = SIZES[name];
  if (expected === undefined) {
    throw new Error(`an event the record doesn't know: ${plain(name)}`);
  }
  sized(name, bytes, expected);
  switch (name) {
    case "Withdrawn":
      return { kind: "Withdrawn", to: accountField(f, "to"), amount: amountField(f, "amount") };
    case "PolicySet":
      return { kind: "PolicySet", policy: policyOf(f.policy) };
    case "PausedSet":
      if (typeof f.paused !== "boolean") {
        throw new Error("paused: expected a bool");
      }
      return { kind: "PausedSet", paused: f.paused };
    case "AgentSet":
      return { kind: "AgentSet", agent: accountField(f, "agent") };
    case "ApproverSet":
      return { kind: "ApproverSet", approver: accountField(f, "approver") };
    case "RegistrySet":
      return { kind: "RegistrySet", registry: contractOf(f.registry, "registry") };
    case "Cancelled":
      return { kind: "Cancelled", requestId: u64Field(f, "request_id"), reason: bare(f.reason, "reason") };
    default:
      return {
        kind: "Initialized",
        owner: accountField(f, "owner"),
        agent: accountField(f, "agent"),
        approver: accountField(f, "approver"),
        registry: contractOf(f.registry, "registry"),
        policy: policyOf(f.policy),
      };
  }
}

// ---- What the agent asked for ----------------------------------------------

export interface PayAsked {
  payeeAgent: bigint;
  payTo: string;
  amount: bigint;
  reference: string;
  expiresAtMs: bigint;
}

/** `pay`'s parameter: the token id (a length byte, 8, then 8 bytes, little-
 * endian), the account to pay, the amount, the 32-byte reference and the
 * expiry in ms. Exactly 89 bytes, or null: the guard rejects anything else,
 * and a rejected call logs nothing. */
export function payAsked(hex: string): PayAsked | null {
  if (!/^[0-9a-f]{178}$/.test(hex)) {
    return null;
  }
  const b = Buffer.from(hex, "hex");
  if (b[0] !== 8) {
    return null;
  }
  return {
    payeeAgent: b.readBigUInt64LE(1),
    payTo: AccountAddress.fromBuffer(b.subarray(9, 41)).address,
    amount: b.readBigUInt64LE(41),
    reference: b.subarray(49, 81).toString("hex"),
    expiresAtMs: b.readBigUInt64LE(81),
  };
}

// ---- Transactions, as the record needs them ---------------------------------

/** One call into the guard within a transaction. */
export interface GuardCall {
  /** The entrypoint, or `init` for the guard's creation. */
  entrypoint: string;
  /** CCD the call brought into the guard, in microCCD. */
  amount: bigint;
  /** Who called the guard: an account, or a contract as `<index,subindex>`. */
  instigator: string;
  /** The parameter's bytes, hex (empty for `init`, whose summary has none). */
  parameter: string;
  /** The guard's events, hex, in the order it logged them. */
  events: string[];
  /** CCD the guard sent to accounts during this call. */
  transfers: { to: string; amount: bigint }[];
}

export interface ChainTx {
  hash: string;
  block: string;
  height: bigint;
  /** Its place in the block. */
  index: bigint;
  /** The block's slot time, in ms. */
  timeMs: number;
  /** The sender as the summary names it: the alias it was sent from. */
  sender: string;
  /** The account that paid the fee: the sponsor, or the sender. */
  feePayer: string;
  /** The fee in microCCD. */
  fee: bigint;
  /** The guard's part: its calls; or the guard's own rejection, which
   * changes nothing but the fee; or nothing to do with the guard. */
  guard: { kind: "calls"; calls: GuardCall[] } | { kind: "rejected"; entrypoint: string; code: number } | { kind: "none" };
}

function addressText(a: { type: string; address: unknown }): string {
  if (a.type === "AddressAccount") {
    return (a.address as AccountAddress.Type).address;
  }
  const c = a.address as ContractAddress.Type;
  return registryJson({ index: c.index, subindex: c.subindex });
}

/** A finalized summary as the record reads it. Anything the SDK couldn't
 * read in a transaction that touches the guard is an error: the record
 * can't leave out what it can't see. */
export function chainTxOf(
  summary: BlockItemSummary,
  block: { hash: string; height: bigint; timeMs: number },
  guard: GuardAddress,
): ChainTx {
  const hash = TransactionHash.toHexString(summary.hash);
  if (summary.type !== TransactionSummaryType.AccountTransaction) {
    throw new Error(`${hash} is not an account transaction`);
  }
  const ours = ContractAddress.create(guard.index, guard.subindex);
  const sponsor = summary.sponsor;
  const base = {
    hash,
    block: block.hash,
    height: block.height,
    index: summary.index,
    timeMs: block.timeMs,
    sender: summary.sender.address,
    feePayer: sponsor === undefined ? summary.sender.address : sponsor.sponsor.address,
    fee: sponsor === undefined ? summary.cost : sponsor.cost.microCcdAmount,
  };
  if (summary.transactionType === TransactionKindString.Failed) {
    const r = summary.rejectReason;
    if (r !== null && r.tag === RejectReasonTag.RejectedReceive && ContractAddress.equals(r.contractAddress, ours)) {
      return { ...base, guard: { kind: "rejected", entrypoint: ReceiveName.toString(r.receiveName).split(".")[1] ?? "", code: r.rejectReason } };
    }
    return { ...base, guard: { kind: "none" } };
  }
  if (summary.transactionType === TransactionKindString.InitContract) {
    const e = summary.contractInitialized;
    if (!ContractAddress.equals(e.address, ours)) {
      return { ...base, guard: { kind: "none" } };
    }
    if (InitName.toString(e.initName) !== `init_${CONTRACT}`) {
      throw new Error(`${hash} created the guard as ${plain(InitName.toString(e.initName))}`);
    }
    return {
      ...base,
      guard: {
        kind: "calls",
        calls: [{ entrypoint: "init", amount: e.amount.microCcdAmount, instigator: base.sender, parameter: "", events: [...e.events], transfers: [] }],
      },
    };
  }
  if (summary.transactionType !== TransactionKindString.Update) {
    return { ...base, guard: { kind: "none" } };
  }
  const calls: GuardCall[] = [];
  let events: string[] = [];
  let transfers: { to: string; amount: bigint }[] = [];
  for (const element of summary.events) {
    if (element === null) {
      throw new Error(`${hash} has an event unknown to this SDK`);
    }
    if (element.tag === TransactionEventTag.Interrupted && ContractAddress.equals(element.address, ours)) {
      events.push(...element.events.map((e) => ContractEvent.toHexString(e)));
    } else if (element.tag === TransactionEventTag.Transferred && ContractAddress.equals(element.from, ours)) {
      transfers.push({ to: element.to.address, amount: element.amount.microCcdAmount });
    } else if (element.tag === TransactionEventTag.Updated && ContractAddress.equals(element.address, ours)) {
      const [contract, entrypoint] = ReceiveName.toString(element.receiveName).split(".");
      if (contract !== CONTRACT || entrypoint === undefined) {
        throw new Error(`${hash} ran ${plain(ReceiveName.toString(element.receiveName))} on the guard`);
      }
      calls.push({
        entrypoint,
        amount: element.amount.microCcdAmount,
        instigator: addressText(element.instigator as { type: string; address: unknown }),
        parameter: Parameter.toHexString(element.message),
        events: [...events, ...element.events.map((e) => ContractEvent.toHexString(e))],
        transfers,
      });
      events = [];
      transfers = [];
    } else if (element.tag === TransactionEventTag.Upgraded && ContractAddress.equals(element.address, ours)) {
      // The guard has no `upgrade`, so this can't happen to ours; if it did,
      // the record would span two contracts' rules.
      throw new Error(`${hash}: the guard's code changed`);
    }
  }
  if (events.length > 0 || transfers.length > 0) {
    throw new Error(`${hash}: the guard's events or transfers outside any call`);
  }
  return { ...base, guard: calls.length === 0 ? { kind: "none" } : { kind: "calls", calls } };
}

// ---- The record ------------------------------------------------------------

/** The account behind an address: its first 29 bytes. */
export function accountKey(address: string): string {
  return Buffer.from(AccountAddress.fromBase58(address).decodedAddress.subarray(0, 29)).toString("hex");
}

export interface RecordState {
  /** The guard's `view` at the last block. */
  config: GuardConfig;
  /** Its `pendingIds` at the last block. */
  pending: bigint[];
  /** Its balance at the last block, in microCCD. */
  balance: bigint;
}

export interface RecordInput {
  network: string;
  guard: GuardAddress;
  through: { block: string; height: bigint; timeMs: number };
  types: Uint8Array;
  /** Every transaction read, finalized at or before `through`. */
  txs: ChainTx[];
  /** Each role account's next nonce at `through`, by any of its addresses. */
  nonces: { account: string; nonce: bigint }[];
  state: RecordState;
  /** Candidates that weren't read: absent from the node, or later. */
  unread: { hash: string; why: string }[];
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

type Json = string | boolean | Json[] | { [k: string]: Json };

export interface RecordEntry {
  n: number;
  time: string;
  height: string;
  block: string;
  tx: string;
  /** The sender's account, as the guard names it when it holds a role. */
  sender: string;
  /** The address it was sent from, when that's another alias. */
  sent_as: string | null;
  /** What the sender was to the guard at that point. */
  roles: string[];
  call: string;
  event: { [k: string]: Json };
}

export interface RequestRow {
  id: string;
  asked: { time: string; tx: string; by: string };
  payee_agent: string;
  pay_to: string;
  amount: string;
  reference: string | null;
  expires_at: string | null;
  decision: string;
  outcome: { kind: string; time: string; tx: string; detail: string } | null;
}

export interface GuardRecord {
  format: string;
  network: string;
  guard: string;
  through: { block: string; height: string; time: string };
  complete: boolean;
  checks: Check[];
  accounts: { account: string; roles: string[]; transactions: string; sent: string }[];
  totals: { deposited: string; withdrawn: string; paid_autonomous: string; paid_approved: string; balance: string; fees: { account: string; microccd: string }[] };
  requests: RequestRow[];
  refused_calls: { time: string; tx: string; sender: string; call: string; error: string }[];
  entries: RecordEntry[];
  unread: { hash: string; why: string }[];
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function jsonOf(e: RecordEvent): { [k: string]: Json } {
  const out: { [k: string]: Json } = {};
  for (const [k, v] of Object.entries(e)) {
    if (typeof v === "bigint") {
      out[k] = v.toString();
    } else if (typeof v === "string" || typeof v === "boolean") {
      out[k] = v;
    } else {
      out[k] = Object.fromEntries(Object.entries(v as unknown as Record<string, bigint>).map(([pk, pv]) => [pk, pv.toString()]));
    }
  }
  return out;
}

function samePolicy(a: Policy, b: Policy): boolean {
  return a.perPaymentMax === b.perPaymentMax && a.dailyMax === b.dailyMax && a.approvalAbove === b.approvalAbove;
}

function ccd(micro: bigint): string {
  return `${formatAmount(micro.toString(), CCD_DECIMALS)} CCD`;
}

/** The record from what was read, and whether it is complete. */
export function buildRecord(input: RecordInput): GuardRecord {
  const { types, state } = input;
  const guardText = registryJson(input.guard);
  const txs = [...new Map(input.txs.map((t) => [t.hash, t])).values()].sort((a, b) =>
    a.height === b.height ? (a.index < b.index ? -1 : a.index > b.index ? 1 : 0) : a.height < b.height ? -1 : 1,
  );
  const problems: { check: string; text: string }[] = [];
  const problem = (check: string, text: string) => problems.push({ check, text });

  // The roles as the record replays them, by account.
  let owner: string | null = null;
  let agent: string | null = null;
  let approver: string | null = null;
  let registry: string | null = null;
  let policy: Policy | null = null;
  let paused = false;
  const everRoles = new Map<string, { address: string; roles: Set<string> }>();
  const holds = (role: string, address: string) => {
    const key = accountKey(address);
    const seen = everRoles.get(key) ?? { address, roles: new Set<string>() };
    seen.roles.add(role);
    everRoles.set(key, seen);
  };
  const rolesOf = (address: string): string[] => {
    const key = accountKey(address);
    const r: string[] = [];
    if (owner !== null && accountKey(owner) === key) r.push("owner");
    if (agent !== null && accountKey(agent) === key) r.push("agent");
    if (approver !== null && accountKey(approver) === key) r.push("approver");
    return r;
  };
  const nameOf = (address: string): string => everRoles.get(accountKey(address))?.address ?? address;

  const entries: RecordEntry[] = [];
  const requests = new Map<bigint, RequestRow>();
  const waiting = new Set<bigint>();
  const refusedCalls: GuardRecord["refused_calls"] = [];
  let nextId = 0n;
  let initialized = 0;
  let deposited = 0n;
  let withdrawn = 0n;
  let paidAutonomous = 0n;
  let paidApproved = 0n;
  const fees = new Map<string, { account: string; fee: bigint }>();

  for (const tx of txs) {
    if (tx.guard.kind === "none") {
      continue;
    }
    const fk = accountKey(tx.feePayer);
    fees.set(fk, { account: fees.get(fk)?.account ?? tx.feePayer, fee: (fees.get(fk)?.fee ?? 0n) + tx.fee });
    if (tx.guard.kind === "rejected") {
      refusedCalls.push({
        time: iso(tx.timeMs),
        tx: tx.hash,
        sender: nameOf(tx.sender),
        call: tx.guard.entrypoint,
        error: errorName(tx.guard.code) ?? `code ${tx.guard.code}`,
      });
      continue;
    }
    for (const call of tx.guard.calls) {
      const at = { time: iso(tx.timeMs), tx: tx.hash, by: nameOf(tx.sender) };
      const decoded: RecordEvent[] = [];
      for (const hex of call.events) {
        try {
          decoded.push(decodeRecordEvent(types, hex));
        } catch (e) {
          problem("events", `${tx.hash}: an event that doesn't read (${plain((e as Error).message)}): ${hex.slice(0, 64)}`);
        }
      }
      // Money: what the guard sent in this call is exactly what its events say.
      const out = decoded.flatMap((e) => (e.kind === "Paid" ? [{ to: e.payTo, amount: e.amount }] : e.kind === "Withdrawn" ? [{ to: e.to, amount: e.amount }] : []));
      const sent = call.transfers.map((t) => `${t.to}:${t.amount}`).sort();
      const said = out.map((t) => `${t.to}:${t.amount}`).sort();
      if (sent.join(",") !== said.join(",")) {
        problem("money", `${tx.hash}: the guard sent ${sent.length} transfers, and its events name ${said.length} that don't match them`);
      }
      const depositedHere = decoded.reduce((s, e) => (e.kind === "Deposited" ? s + e.amount : s), 0n);
      if (call.amount !== depositedHere) {
        problem("money", `${tx.hash}: ${ccd(call.amount)} came in with ${call.entrypoint}, and its events say ${ccd(depositedHere)}`);
      }
      for (const e of decoded) {
        const rolesBefore = rolesOf(tx.sender);
        switch (e.kind) {
          case "Initialized":
            initialized += 1;
            if (call.entrypoint !== "init" || entries.length > 0) {
              problem("start", `${tx.hash}: Initialized logged by ${call.entrypoint}, after ${entries.length} events`);
            }
            owner = e.owner;
            agent = e.agent;
            approver = e.approver;
            registry = e.registry;
            policy = e.policy;
            holds("owner", e.owner);
            holds("agent", e.agent);
            holds("approver", e.approver);
            if (accountKey(e.owner) !== accountKey(tx.sender)) {
              problem("start", `${tx.hash}: the guard names ${e.owner} as its owner, and ${tx.sender} created it`);
            }
            break;
          case "AgentSet":
            agent = e.agent;
            holds("agent", e.agent);
            break;
          case "ApproverSet":
            approver = e.approver;
            holds("approver", e.approver);
            break;
          case "RegistrySet":
            registry = e.registry;
            break;
          case "PolicySet":
            policy = e.policy;
            break;
          case "PausedSet":
            paused = e.paused;
            break;
          case "Deposited":
            deposited += e.amount;
            break;
          case "Withdrawn":
            withdrawn += e.amount;
            break;
          default: {
            const id = e.requestId;
            if (waiting.has(id) && e.kind !== "Held") {
              // A held request comes to an end.
              waiting.delete(id);
              const row = requests.get(id) as RequestRow;
              if (e.kind === "Paid" && e.mode !== "Approved") {
                problem("requests", `request ${id}: paid without an approval after it was held`);
              }
              if (e.kind === "Paid" && !(call.entrypoint === "approve" && rolesBefore.includes("approver"))) {
                problem("requests", `request ${id}: paid by ${call.entrypoint} from ${tx.sender}, not the approver's approve`);
              }
              if (e.kind === "Paid" && (e.payTo !== row.pay_to || e.amount.toString() !== row.amount || e.payeeAgent.toString() !== row.payee_agent)) {
                problem("requests", `request ${id}: paid other than it was held`);
              }
              if (e.kind === "Paid") {
                paidApproved += e.amount;
                if (row.reference === null) {
                  row.reference = e.reference;
                }
              }
              const detail =
                e.kind === "Paid"
                  ? `${ccd(e.amount)} to ${e.payTo}, approved`
                  : e.kind === "Refused"
                    ? e.reason
                    : e.kind === "Rejected"
                      ? `by ${nameOf(e.by)}`
                      : e.kind === "Cancelled"
                        ? e.reason
                        : "past its expiry";
              row.outcome = { kind: e.kind, time: at.time, tx: at.tx, detail };
            } else if ((e.kind === "Refused" || e.kind === "Held" || e.kind === "Paid") && id === nextId && !requests.has(id)) {
              // A new request: the agent's `pay` decided it.
              nextId += 1n;
              if (call.entrypoint !== "pay") {
                problem("requests", `request ${id}: decided by ${call.entrypoint}, not pay`);
              } else if (!rolesBefore.includes("agent")) {
                problem("requests", `request ${id}: asked by ${tx.sender}, not the agent`);
              }
              if (e.kind === "Paid" && e.mode !== "Autonomous") {
                problem("requests", `request ${id}: paid as approved without being held`);
              }
              const asked = call.entrypoint === "pay" ? payAsked(call.parameter) : null;
              if (asked === null) {
                problem("requests", `request ${id}: its pay parameter doesn't read`);
              } else if (asked.payeeAgent !== e.payeeAgent || asked.payTo !== e.payTo || asked.amount !== e.amount) {
                problem("requests", `request ${id}: the guard logged other than the agent asked`);
              }
              if (e.kind === "Paid") {
                paidAutonomous += e.amount;
              }
              const row: RequestRow = {
                id: id.toString(),
                asked: at,
                payee_agent: e.payeeAgent.toString(),
                pay_to: e.payTo,
                amount: e.amount.toString(),
                reference: e.kind === "Paid" ? e.reference : (asked?.reference ?? null),
                expires_at: asked === null || asked.expiresAtMs > 8_640_000_000_000_000n ? null : iso(Number(asked.expiresAtMs)),
                decision: e.kind === "Held" ? `held: ${e.reason}` : e.kind === "Refused" ? `refused: ${e.reason}` : "paid",
                outcome: e.kind === "Held" ? null : { kind: e.kind, time: at.time, tx: at.tx, detail: e.kind === "Paid" ? `${ccd(e.amount)} to ${e.payTo}` : e.reason },
              };
              requests.set(id, row);
              if (e.kind === "Held") {
                waiting.add(id);
              }
            } else {
              problem("requests", `${tx.hash}: ${e.kind} about request ${id}, which ${requests.has(id) ? "had already ended" : `isn't the next one (${nextId})`}`);
            }
          }
        }
        if (e.kind === "Paid" && agent !== null && accountKey(e.payTo) === accountKey(agent)) {
          problem("requests", `request ${e.requestId}: paid to the agent's own account`);
        }
        const sender = nameOf(tx.sender);
        const roles = rolesOf(tx.sender);
        entries.push({
          n: entries.length + 1,
          time: at.time,
          height: tx.height.toString(),
          block: tx.block,
          tx: tx.hash,
          sender,
          sent_as: sender === tx.sender ? null : tx.sender,
          roles,
          call: call.entrypoint,
          event: jsonOf(e),
        });
      }
    }
  }

  const checks: Check[] = [];
  const add = (name: string, key: string, okDetail: string) => {
    const mine = problems.filter((p) => p.check === key).map((p) => p.text);
    checks.push({ name, ok: mine.length === 0, detail: mine.length === 0 ? okDetail : mine.join("; ") });
  };

  // It starts where the guard does.
  if (initialized !== 1) {
    problem("start", initialized === 0 ? "the guard's creation wasn't found" : `Initialized ${initialized} times`);
  }
  add("It starts at the guard's creation", "start", `created by ${owner ?? "?"}`);
  add("Every event reads", "events", `${entries.length} events, each of a known kind and size`);

  // Every role's transactions, by nonce.
  const accounts: GuardRecord["accounts"] = [];
  for (const [key, who] of everRoles) {
    const n = input.nonces.find((x) => accountKey(x.account) === key);
    const found = txs.filter((t) => accountKey(t.sender) === key).length;
    if (n === undefined) {
      problem("roles", `no nonce for ${who.address}`);
    } else if (BigInt(found) !== n.nonce - 1n) {
      problem("roles", `${who.address} sent ${n.nonce - 1n} transactions, and ${found} were found`);
    }
    accounts.push({ account: who.address, roles: [...who.roles], transactions: found.toString(), sent: n === undefined ? "?" : (n.nonce - 1n).toString() });
  }
  add("Every transaction the roles sent was read", "roles", `${accounts.length} accounts, each with all it sent by its nonce`);

  // Requests: every id the guard handed out, once, in order.
  if (nextId !== state.config.nextRequestId) {
    problem("requests", `the guard has handed out ${state.config.nextRequestId} request ids, and the record has ${nextId}`);
  }
  add("Every request is here, once, in order", "requests", `requests 0 to ${nextId - 1n}`);

  // The queue.
  const pending = [...state.pending].sort((a, b) => (a < b ? -1 : 1));
  const open = [...waiting].sort((a, b) => (a < b ? -1 : 1));
  if (pending.join(",") !== open.join(",") || state.config.pendingCount !== BigInt(pending.length)) {
    const gone = open.filter((id) => !state.pending.includes(id));
    const extra = pending.filter((id) => !waiting.has(id));
    problem(
      "queue",
      [
        gone.length > 0 ? `held in the record but no longer waiting: ${gone.join(", ")} (an unread pruneExpired?)` : "",
        extra.length > 0 ? `waiting, but not held in the record: ${extra.join(", ")}` : "",
        state.config.pendingCount !== BigInt(pending.length) ? `the guard counts ${state.config.pendingCount} waiting and lists ${pending.length}` : "",
      ]
        .filter((s) => s !== "")
        .join("; "),
    );
  }
  add("What waits is what the record holds", "queue", open.length === 0 ? "nothing waits" : `waiting: ${open.join(", ")}`);

  // The money.
  const expected = deposited - withdrawn - paidAutonomous - paidApproved;
  if (expected !== state.balance) {
    problem(
      "money",
      expected < state.balance
        ? `the guard holds ${ccd(state.balance)}, ${ccd(state.balance - expected)} more than the record explains (an unread deposit?)`
        : `the guard holds ${ccd(state.balance)}, ${ccd(expected - state.balance)} less than the record explains`,
    );
  }
  add("The balance is what came in less what went out", "money", `${ccd(deposited)} in, ${ccd(withdrawn)} withdrawn, ${ccd(paidAutonomous + paidApproved)} paid, ${ccd(state.balance)} held`);

  // The rules, replayed, are the guard's.
  const c = state.config;
  const differs: string[] = [];
  if (owner === null || accountKey(owner) !== accountKey(c.owner)) differs.push("owner");
  if (agent === null || agent !== c.agent) differs.push("agent");
  if (approver === null || approver !== c.approver) differs.push("approver");
  if (registry === null || registry !== registryJson(c.registry)) differs.push("registry");
  if (policy === null || !samePolicy(policy, c)) differs.push("policy");
  if (paused !== c.paused) differs.push("paused");
  if (differs.length > 0) {
    problem("rules", `the record ends with another ${differs.join(", ")} than the guard holds`);
  }
  add("The rules the record ends with are the guard's", "rules", `agent ${c.agent}, approver ${c.approver}, registry ${registryJson(c.registry)}, ${c.paused ? "paused" : "not paused"}`);

  const absent = input.unread.filter((u) => u.why !== "later");
  if (absent.length > 0) {
    problem("unread", absent.map((u) => `${u.hash}: ${u.why}`).join("; "));
  }
  add("Every transaction listed is on the node", "unread", `${input.unread.length} listed after the last block`);

  return {
    format: RECORD_FORMAT,
    network: input.network,
    guard: guardText,
    through: { block: input.through.block, height: input.through.height.toString(), time: iso(input.through.timeMs) },
    complete: checks.every((x) => x.ok),
    checks,
    accounts,
    totals: {
      deposited: deposited.toString(),
      withdrawn: withdrawn.toString(),
      paid_autonomous: paidAutonomous.toString(),
      paid_approved: paidApproved.toString(),
      balance: state.balance.toString(),
      fees: [...fees.values()].map((f) => ({ account: nameOf(f.account), microccd: f.fee.toString() })),
    },
    requests: [...requests.values()],
    refused_calls: refusedCalls,
    entries,
    unread: input.unread,
  };
}

// ---- For a person ----------------------------------------------------------

/** A table cell: our own text, but escaped anyway, and no `|`. */
function cell(value: string): string {
  return plain(value).replace(/\|/g, "\\|");
}

function short(hex: string): string {
  return `${hex.slice(0, 8)}...`;
}

function amountCell(micro: string): string {
  return `${formatAmount(micro, CCD_DECIMALS)} CCD`;
}

function eventText(e: { [k: string]: Json }): string {
  const { kind, ...rest } = e;
  const parts = Object.entries(rest).map(([k, v]) => {
    if (k === "amount" && typeof v === "string") return `${k} ${amountCell(v)}`;
    if (typeof v === "object") return `${k} ${JSON.stringify(v)}`;
    return `${k} ${String(v)}`;
  });
  return `${String(kind)}${parts.length > 0 ? `: ${parts.join(", ")}` : ""}`;
}

/** The record as Markdown. Every value in it was read from the chain by this
 * file's own readers (addresses, numbers, hashes, and names from the
 * committed schema), and every cell is escaped anyway. */
export function renderRecord(r: GuardRecord, explorer: string | null = null): string {
  const tx = (h: string) => (explorer === null ? `\`${short(h)}\`` : `[\`${short(h)}\`](${explorer}/transaction/${h})`);
  const lines: string[] = [];
  lines.push(`# Record of guard ${r.guard}`);
  lines.push("");
  lines.push(`Network \`${r.network}\`, through block ${r.through.height} (\`${short(r.through.block)}\`, ${r.through.time}). Format \`${r.format}\`.`);
  lines.push("");
  lines.push(r.complete ? "**Complete:** every check below passed." : "**Incomplete:** a check below failed, so something may be missing.");
  lines.push("");
  lines.push("## Checks");
  lines.push("");
  lines.push("| Check | Result | Detail |");
  lines.push("| --- | --- | --- |");
  for (const c of r.checks) {
    lines.push(`| ${cell(c.name)} | ${c.ok ? "ok" : "**failed**"} | ${cell(c.detail)} |`);
  }
  lines.push("");
  lines.push("## Accounts");
  lines.push("");
  lines.push("| Account | Roles held | Transactions read | Sent, by its nonce |");
  lines.push("| --- | --- | --- | --- |");
  for (const a of r.accounts) {
    lines.push(`| \`${cell(a.account)}\` | ${cell(a.roles.join(", "))} | ${a.transactions} | ${a.sent} |`);
  }
  lines.push("");
  lines.push("## Money");
  lines.push("");
  lines.push(`Deposited ${amountCell(r.totals.deposited)}; withdrawn ${amountCell(r.totals.withdrawn)}; paid on its own ${amountCell(r.totals.paid_autonomous)}, after approval ${amountCell(r.totals.paid_approved)}; held now ${amountCell(r.totals.balance)}.`);
  lines.push(`Fees for the guard's transactions: ${r.totals.fees.map((f) => `${amountCell(f.microccd)} by \`${cell(f.account)}\``).join("; ") || "none"}.`);
  lines.push("");
  lines.push("## Requests");
  lines.push("");
  lines.push("| # | Asked (UTC) | Transaction | Payee agent | Paid to | Amount | Decision | Outcome |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const q of r.requests) {
    const outcome = q.outcome === null ? (q.expires_at !== null && q.expires_at <= r.through.time ? "waiting, past its expiry: anyone may prune it" : "waiting") : `${cell(q.outcome.kind)}: ${cell(q.outcome.detail)} (${tx(q.outcome.tx)})`;
    lines.push(`| ${q.id} | ${q.asked.time} | ${tx(q.asked.tx)} | ${q.payee_agent} | \`${cell(short(q.pay_to))}\` | ${amountCell(q.amount)} | ${cell(q.decision)} | ${outcome} |`);
  }
  if (r.refused_calls.length > 0) {
    lines.push("");
    lines.push("## Calls the guard refused to run");
    lines.push("");
    lines.push("A refused call changes nothing but the fee, and logs nothing.");
    lines.push("");
    lines.push("| Time (UTC) | Transaction | Sender | Call | Error |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const f of r.refused_calls) {
      lines.push(`| ${f.time} | ${tx(f.tx)} | \`${cell(short(f.sender))}\` | ${cell(f.call)} | ${cell(f.error)} |`);
    }
  }
  lines.push("");
  lines.push("## Every event");
  lines.push("");
  lines.push("| n | Time (UTC) | Block | Transaction | Sender | Roles | Call | Event |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const e of r.entries) {
    const sender = `\`${cell(short(e.sender))}\`${e.sent_as === null ? "" : ` (as \`${cell(short(e.sent_as))}\`)`}`;
    lines.push(`| ${e.n} | ${e.time} | ${e.height} | ${tx(e.tx)} | ${sender} | ${cell(e.roles.join(", ") || "none")} | ${cell(e.call)} | ${cell(eventText(e.event))} |`);
  }
  if (r.unread.length > 0) {
    lines.push("");
    lines.push("## Listed but not read");
    lines.push("");
    for (const u of r.unread) {
      lines.push(`- \`${u.hash}\`: ${cell(u.why)}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

// ---- Collecting it ---------------------------------------------------------

/** What the record needs from a node, at a fixed block. */
export interface RecordNode {
  genesisHex(): Promise<string>;
  lastFinal(): Promise<{ block: string; height: bigint; timeMs: number }>;
  /** The guard's owner and balance at a block. */
  instance(block: string): Promise<{ owner: string; balance: bigint }>;
  /** The guard's views, run at a block. */
  guardAt(block: string): GuardNode;
  /** An account's next nonce at a block. */
  nonceAt(account: string, block: string): Promise<bigint>;
  /** A transaction by hash: finalized, or not (yet) known as final. */
  tx(hash: string): Promise<ChainTx | "absent" | "pending">;
}

/** Where candidate transactions come from: the hashes an account sent. */
export interface HistorySource {
  sentBy(account: string): Promise<string[]>;
}

/** The most accounts a record follows: every agent and approver the owner
 * ever set, and the owner. */
export const MAX_ACCOUNTS = 64;

/** Reads every candidate, follows every role the events name, then reads
 * the guard's state at the same last block. */
export async function collectRecord(deps: {
  node: RecordNode;
  source: HistorySource;
  schema: Buffer;
  guard: GuardAddress;
  /** More transactions to read, such as a stranger's deposit. */
  extra?: string[];
}): Promise<GuardRecord> {
  const { node, source, schema, guard } = deps;
  const types = eventType(schema);
  const network = `ccd:${(await node.genesisHex()).slice(0, 32)}`;
  const through = await node.lastFinal();
  const instance = await node.instance(through.block);
  const followed = new Map<string, string>();
  const queue = [instance.owner];
  const read = new Map<string, ChainTx>();
  const unread = new Map<string, string>();
  const read1 = async (hash: string) => {
    if (read.has(hash) || unread.has(hash)) {
      return;
    }
    const t = await node.tx(hash);
    if (t === "absent" || t === "pending") {
      unread.set(hash, t === "absent" ? "the node doesn't know it" : "not final yet");
    } else if (t.height > through.height) {
      unread.set(hash, "later");
    } else {
      read.set(hash, t);
      for (const call of t.guard.kind === "calls" ? t.guard.calls : []) {
        for (const hex of call.events) {
          let e: RecordEvent;
          try {
            e = decodeRecordEvent(types, hex);
          } catch {
            continue; // buildRecord reports it
          }
          if (e.kind === "Initialized") queue.push(e.agent, e.approver);
          if (e.kind === "AgentSet") queue.push(e.agent);
          if (e.kind === "ApproverSet") queue.push(e.approver);
        }
      }
    }
  };
  for (const hash of deps.extra ?? []) {
    await read1(hash);
  }
  while (queue.length > 0) {
    const account = queue.shift() as string;
    const key = accountKey(account);
    if (followed.has(key)) {
      continue;
    }
    if (followed.size >= MAX_ACCOUNTS) {
      throw new Error(`the guard names more than ${MAX_ACCOUNTS} accounts`);
    }
    followed.set(key, account);
    for (const hash of await source.sentBy(account)) {
      await read1(hash);
    }
  }
  const nonces = [];
  for (const account of followed.values()) {
    nonces.push({ account, nonce: await node.nonceAt(account, through.block) });
  }
  const at = node.guardAt(through.block);
  const state = { config: await guardConfig(at, schema), pending: await pendingIds(at, schema), balance: instance.balance };
  return buildRecord({
    network,
    guard,
    through,
    types,
    txs: [...read.values()],
    nonces,
    state,
    unread: [...unread].map(([hash, why]) => ({ hash, why })),
  });
}

// ---- The node and the wallet-proxy -----------------------------------------

export type RecordGrpcLike = {
  getConsensusStatus(): Promise<ConsensusStatus>;
  getBlockInfo(blockHash?: BlockHash.Type): Promise<BlockInfo>;
  getInstanceInfo(address: ContractAddress.Type, blockHash?: BlockHash.Type): Promise<InstanceInfo>;
  invokeContract(context: ContractContext, blockHash?: BlockHash.Type): Promise<InvokeContractResult>;
  getAccountInfo(account: AccountAddress.Type, blockHash?: BlockHash.Type): Promise<AccountInfo>;
  getBlockItemStatus(hash: TransactionHash.Type): Promise<BlockItemStatus>;
};

function blockOf(info: BlockInfo): { block: string; height: bigint; timeMs: number } {
  const timeMs = info.blockSlotTime.getTime();
  if (!Number.isSafeInteger(timeMs) || timeMs <= 0) {
    throw new Error("the node's block time is not a time");
  }
  return { block: BlockHash.toHexString(info.blockHash), height: info.blockHeight, timeMs };
}

/** A `RecordNode` over @concordium/web-sdk's gRPC client. */
export function grpcRecordNode(client: RecordGrpcLike, guard: GuardAddress): RecordNode {
  const contract = ContractAddress.create(guard.index, guard.subindex);
  return {
    genesisHex: () => genesisHash(client),
    lastFinal: async () => blockOf(await client.getBlockInfo()),
    async instance(block) {
      const info = await client.getInstanceInfo(contract, BlockHash.fromHexString(block));
      if (info.name.value !== `init_${CONTRACT}`) {
        throw new Error(`${registryJson(guard)} is not a guard: ${plain(info.name.value)}`);
      }
      return { owner: info.owner.address, balance: info.amount.microCcdAmount };
    },
    guardAt(block) {
      return {
        async invoke(entrypoint, parameter) {
          const result = await client.invokeContract(
            { contract, method: ReceiveName.fromString(`${CONTRACT}.${entrypoint}`), parameter: Parameter.fromBuffer(parameter) },
            BlockHash.fromHexString(block),
          );
          return invokedOf(result, guard, entrypoint);
        },
        chainTimeMs: async () => blockOf(await client.getBlockInfo(BlockHash.fromHexString(block))).timeMs,
        accountMicroCcd: () => Promise.reject(new Error("the record reads no balances")),
      };
    },
    async nonceAt(account, block) {
      const info = await client.getAccountInfo(AccountAddress.fromBase58(account), BlockHash.fromHexString(block));
      const nonce = info.accountNonce?.value;
      if (typeof nonce !== "bigint" || nonce < 1n) {
        throw new Error("the node's nonce is not a nonce");
      }
      return nonce;
    },
    async tx(hash) {
      let status: BlockItemStatus;
      try {
        status = await client.getBlockItemStatus(TransactionHash.fromHexString(hash));
      } catch (e) {
        if ((e as { code?: unknown }).code === "NOT_FOUND") {
          return "absent";
        }
        throw e;
      }
      if (status.status !== TransactionStatusEnum.Finalized) {
        return "pending";
      }
      const summary = status.outcome.summary as BlockItemSummary | null;
      if (summary === null || summary === undefined) {
        throw new Error(`${hash}: a summary unknown to this SDK`);
      }
      if (TransactionHash.toHexString(summary.hash) !== hash) {
        throw new Error(`${hash}: the node answered for another transaction`);
      }
      const block = blockOf(await client.getBlockInfo(status.outcome.blockHash));
      return chainTxOf(summary, { hash: block.block, height: block.height, timeMs: block.timeMs }, guard);
    },
  };
}

/** The wallet-proxies Concordium runs, and its explorer, by network. */
export const EXPLORERS: Record<string, string> = {
  [TESTNET]: "https://ccdexplorer.io/testnet",
  [MAINNET]: "https://ccdexplorer.io/mainnet",
};

export const WALLET_PROXIES: Record<string, string> = {
  [TESTNET]: "https://wallet-proxy.testnet.concordium.com",
  [MAINNET]: "https://wallet-proxy.mainnet.concordium.software",
};

const PAGE = 1000;
const MAX_PAGES = 100;
/** At most this much JSON from the wallet-proxy per page. */
export const MAX_PAGE_BYTES = 8 * 1024 * 1024;

/** A JSON GET with a size cap that holds while reading: the body is read in
 * chunks and dropped once it passes the cap, so a proxy can't make this
 * hold an answer of any size. No redirects, and a time limit. */
export function httpGetJson(
  fetchFn: typeof fetch = fetch,
  maxBytes: number = MAX_PAGE_BYTES,
  timeoutMs = 20_000,
): (url: string) => Promise<unknown> {
  return async (url) => {
    const response = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
    if (response.status !== 200) {
      throw new Error(`the wallet-proxy answered ${response.status}`);
    }
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (declared > maxBytes) {
      throw new Error("the wallet-proxy's answer is too long");
    }
    if (response.body === null) {
      throw new Error("the wallet-proxy's answer has no body");
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error("the wallet-proxy's answer is too long");
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  };
}

/** An account's history from a wallet-proxy (`/v1/accTransactions`), page
 * by page: only what the account itself sent, which is what its nonce
 * counts. Anything that isn't the shape expected stops it. */
export function walletProxySource(base: string, getJson: (url: string) => Promise<unknown>): HistorySource {
  return {
    async sentBy(account) {
      const address = accountJson(account, "account");
      const hashes: string[] = [];
      let from: number | null = null;
      for (let page = 0; page < MAX_PAGES; page++) {
        const url = `${base}/v1/accTransactions/${address}?limit=${PAGE}&order=ascending${from === null ? "" : `&from=${from}`}`;
        const body = fields(await getJson(url), "the wallet-proxy's answer");
        const list = body.transactions;
        if (!Array.isArray(list) || list.length > PAGE) {
          throw new Error("the wallet-proxy's answer has no list of transactions");
        }
        for (const item of list) {
          const t = fields(item, "a transaction");
          const id = t.id;
          const hash = t.transactionHash;
          const origin = fields(t.origin, "origin");
          if (typeof id !== "number" || !Number.isSafeInteger(id) || (from !== null && id <= from)) {
            throw new Error("the wallet-proxy's ids don't go up");
          }
          if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) {
            throw new Error("the wallet-proxy listed a transaction without a hash");
          }
          from = id;
          if (origin.type === "self") {
            hashes.push(hash);
          }
        }
        if (list.length < PAGE) {
          return hashes;
        }
      }
      throw new Error(`more than ${MAX_PAGES * PAGE} transactions for one account`);
    },
  };
}
