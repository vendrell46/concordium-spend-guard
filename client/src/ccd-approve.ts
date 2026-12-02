// `csg-approve`: what the guard's approver runs, on their own machine, for
// the payments the guard holds above its approval threshold.
//
//   csg-approve list               what the guard holds
//   csg-approve <request_id>       show one, dry-run its approval, approve it
//   csg-approve reject <request_id>  show one and drop it without paying
//
// The request number is the only thing taken from the agent's side. The
// guard comes from the approver's config and the payment from that guard,
// so a compromised agent can't print a command that pays something else:
// `approve` sends back exactly the payload the guard stored, and the guard
// refuses any other (PayloadMismatch). The guard checks the policy and the
// registry again when it runs the approval; the dry run here only shows the
// human what it will decide.
//
// The payee is shown as the registry has it: the entry's name, its owner
// and the identity provider behind the owner's account, its wallet and its
// status, read from the registry the guard trusts (from the guard, not the
// agent). The name is the owner's own claim, since anyone can register; the
// screen says so, and every string from the registry is escaped and cut
// short. An approval stops when the entry can't be read: no one approves a
// payee they can't see. After the person answers, the entry is read again,
// and any change stops it.
//
// Unlike nsg-approve, which hands over to near CLI to sign, this tool signs:
// Concordium has no CLI the demo can rely on to show a contract parameter.
// So nothing is signed until the human types the request number back, and
// the key comes from CSG_APPROVER_KEY or a file only its owner can read, on
// the approver's machine. The agent's process never has it.
//
// Nothing throws once the signed transaction has left the process: from
// then on every failure is reported, because the payment may have happened.

import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import {
  AccountAddress,
  CcdAmount,
  ContractAddress,
  Energy,
  Parameter,
  ReceiveName,
  SequenceNumber,
  Transaction,
  TransactionExpiry,
  signMessage,
  verifyMessageSignature,
} from "@concordium/web-sdk";
import type { AccountInfo, AccountSigner } from "@concordium/web-sdk";

import { formatAmount } from "./amount.ts";
import {
  type PaymentPayloadJson,
  CONTRACT,
  accountJson,
  decodeOutcome,
  decodeReturnValue,
  encodeParameter,
  payloadHash,
} from "./ccd-guard.ts";
import { contractAddress, nodeSettings } from "./ccd-main.ts";
import { type CcdSubmission, type GuardAddress, type GuardNode, type Invoked, chainOf } from "./ccd-node.ts";
import { type GuardEvent, type HeldRequest, CCD_DECIMALS, decodeEvent, errorName, eventType, guardConfig, heldRequest } from "./ccd-pay.ts";
import { type AgentEntry, AGENT_NOT_FOUND, names, parseAgentOf, shown, shownTime } from "./ccd-registry.ts";
import { type ItemStatus, FINALITY_MARGIN_MS, POLL_MS, followFinal } from "./ccd-send.ts";
import { sameAccount, transactionHash } from "./ccd-sign.ts";
import { plain, printable } from "./display.ts";
import { withDeadline } from "./pay.ts";

export const USAGE = "usage: csg-approve list | csg-approve <request_id> | csg-approve reject <request_id>";

/** An approval, with its registry lookup and transfer, used 2,087 NRG on
 * testnet and a rejection 993 (26 Nov); `pay` has the same ceiling. */
export const APPROVE_ENERGY = 5_000n;
/** How long the signed approval may wait to be included, from chain time. */
export const APPROVE_TX_EXPIRY_S = 60n;
/** How long the node may take to answer the submission. */
export const SUBMIT_MS = 30_000;
/** The guard holds at most this many requests (`MAX_PENDING`). */
export const MAX_PENDING = 32;

// ---- Config and key --------------------------------------------------------

export interface ApproverConfig {
  guard: GuardAddress;
  approver: string;
  node: { host: string; port: number; tls: boolean };
  /** A JSON file { "address", "signKey" }, readable only by its owner; or
   * null, when the key comes from CSG_APPROVER_KEY. */
  keyFile: string | null;
}

export function configPath(env: Record<string, string | undefined>): string {
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "concordium-spend-guard", "approver.json");
}

function text(j: Record<string, unknown>, field: string): string {
  const v = j[field];
  if (typeof v !== "string" || v === "") {
    throw new Error(`the config has no ${field}`);
  }
  return v;
}

/** `{ "guard": "<13159,0>", "approver": "<address>", "node":
 * "grpc.testnet.concordium.com:20000" }`, with an optional `"key_file":
 * "/abs/path.json"` and an optional `"node_tls": false` for a node on this
 * machine. */
export function parseApproverConfig(source: string): ApproverConfig {
  const j = JSON.parse(source) as unknown;
  if (typeof j !== "object" || j === null || Array.isArray(j)) {
    throw new Error("the config must be a JSON object");
  }
  const c = j as Record<string, unknown>;
  const tls = c.node_tls;
  if (tls !== undefined && typeof tls !== "boolean") {
    throw new Error("the config's node_tls must be true or false");
  }
  let node: ApproverConfig["node"];
  try {
    node = nodeSettings({ CSG_NODE: text(c, "node"), CSG_NODE_TLS: tls === undefined ? undefined : tls ? "1" : "0" });
  } catch (e) {
    throw new Error(`the config's node: ${(e as Error).message.replace(/CSG_NODE_TLS/g, "node_tls").replace(/CSG_NODE/g, "node")}`);
  }
  const keyFile = c.key_file === undefined ? null : text(c, "key_file");
  if (keyFile !== null && !isAbsolute(keyFile)) {
    throw new Error("the config's key_file must be an absolute path");
  }
  return {
    guard: contractAddress(text(c, "guard"), "the config's guard"),
    approver: accountJson(text(c, "approver"), "the config's approver"),
    node,
    keyFile,
  };
}

/** Why a key file's mode is unsafe, or null: no one but its owner may read it. */
export function keyFileProblem(mode: number): string | null {
  return (mode & 0o077) === 0 ? null : `readable by others (mode ${(mode & 0o777).toString(8)})`;
}

/** The approver's key from its file. The address must be the approver's
 * exactly, since the guard compares its caller exactly. Errors never quote
 * the key. */
export function parseKeyFile(source: string, approver: string): string {
  let j: { address?: unknown; signKey?: unknown };
  try {
    j = JSON.parse(source) as typeof j;
  } catch {
    throw new Error("the key file is not JSON");
  }
  if (typeof j !== "object" || j === null) {
    throw new Error("the key file must be a JSON object");
  }
  if (typeof j.signKey !== "string" || !/^[0-9a-f]{64}$/.test(j.signKey)) {
    throw new Error("the key file's signKey must be 64 lowercase hex characters");
  }
  if (accountJson(String(j.address), "the key file's address") !== approver) {
    throw new Error(`the key file is for ${String(j.address)}, not the approver ${approver}`);
  }
  return j.signKey;
}

export interface KeySource {
  /** CSG_APPROVER_KEY, read once at start and removed from the environment. */
  envKey: string | undefined;
  keyFile: string | null;
  approver: string;
  mode: (path: string) => number;
  read: (path: string) => string;
}

/** The approver's key: CSG_APPROVER_KEY if set, else the config's key file.
 * Either way `checkedSigner` then proves it's a key of the approver's
 * account on chain. Errors never quote the key. */
export function loadApproverKey(k: KeySource): string {
  if (k.envKey !== undefined && k.envKey !== "") {
    if (!/^[0-9a-f]{64}$/.test(k.envKey)) {
      throw new Error("CSG_APPROVER_KEY must be the approver's ed25519 key, 64 lowercase hex characters");
    }
    return k.envKey;
  }
  if (k.keyFile === null) {
    throw new Error("no key: set CSG_APPROVER_KEY, or key_file in the config");
  }
  const problem = keyFileProblem(k.mode(k.keyFile));
  if (problem !== null) {
    throw new Error(`${k.keyFile} is ${problem}`);
  }
  return parseKeyFile(k.read(k.keyFile), k.approver);
}

// ---- Commands --------------------------------------------------------------

export type Command = { kind: "list" } | { kind: "approve"; id: bigint } | { kind: "reject"; id: bigint };

function requestId(text: string | undefined): bigint {
  if (text === undefined || !/^(?:0|[1-9]\d{0,19})$/.test(text) || BigInt(text) >= 1n << 64n) {
    throw new Error(USAGE);
  }
  return BigInt(text);
}

/** Only these three forms. There is no way to pass a guard, an amount or a
 * payload. */
export function commandFrom(argv: string[]): Command {
  if (argv.length === 1 && argv[0] === "list") {
    return { kind: "list" };
  }
  if (argv.length === 1) {
    return { kind: "approve", id: requestId(argv[0]) };
  }
  if (argv.length === 2 && argv[0] === "reject") {
    return { kind: "reject", id: requestId(argv[1]) };
  }
  throw new Error(USAGE);
}

// ---- The node --------------------------------------------------------------

export interface ApproverNode {
  guard: GuardNode;
  genesisHex(): Promise<string>;
  accountInfo(address: string): Promise<AccountInfo>;
  /** The registry's `agentOf` for one agent, read-only, as no one. */
  agentOf(registry: GuardAddress, id: bigint): Promise<Invoked>;
  /** Identity provider number to its name, as the node lists them. */
  identityProviders(): Promise<Map<number, string>>;
  nextNonce(account: string): Promise<{ nonce: bigint; allFinal: boolean }>;
  /** Submits; the hash the node took it under. */
  submit(transaction: Transaction.Finalized): Promise<string>;
  status(txHash: string): Promise<ItemStatus>;
}

/** The guard's `pendingIds`, read exactly: a u32 count, then that many u64s
 * in ascending order, at most `MAX_PENDING`. */
export async function pendingIds(node: GuardNode, schema: Buffer): Promise<bigint[]> {
  const answer = await node.invoke("pendingIds", new Uint8Array());
  if (answer.kind !== "ok") {
    throw new Error(answer.kind === "reject" ? `the guard refused pendingIds (code ${answer.code})` : `pendingIds: ${plain(answer.why)}`);
  }
  const bytes = answer.returnValue;
  if (bytes.length < 4 || bytes.length !== 4 + 8 * Buffer.from(bytes).readUInt32LE(0)) {
    throw new Error(`pendingIds: ${bytes.length} bytes is not a list of ids`);
  }
  const ids = decodeReturnValue(schema, "pendingIds", bytes);
  if (!Array.isArray(ids) || ids.length > MAX_PENDING || !ids.every((id) => typeof id === "bigint")) {
    throw new Error("pendingIds: not a list of at most 32 ids");
  }
  for (let i = 1; i < ids.length; i++) {
    if (ids[i] <= ids[i - 1]) {
      throw new Error("pendingIds: the ids are not in ascending order");
    }
  }
  return ids as bigint[];
}

// ---- What the approver is shown -------------------------------------------

function ccd(micro: bigint | string): string {
  return `${formatAmount(String(micro), CCD_DECIMALS)} CCD`;
}

function iso(rfc3339: string): string {
  const ms = Date.parse(rfc3339);
  if (!Number.isSafeInteger(ms)) {
    throw new Error(`not a time: ${printable(rfc3339)}`);
  }
  return new Date(ms).toISOString();
}

/** The registry's token id from the schema's hex: 8 bytes, little-endian. */
function agentOf(payload: PaymentPayloadJson): bigint {
  if (!/^[0-9a-f]{16}$/.test(payload.payee_agent)) {
    throw new Error("payee_agent: expected 8 bytes of hex");
  }
  return Buffer.from(payload.payee_agent, "hex").readBigUInt64LE(0);
}

function referenceHex(payload: PaymentPayloadJson): string {
  return Buffer.from(payload.reference).toString("hex");
}

/** The payee as the registry has it. `identity` is the line about the
 * owner's identity providers, or null when it wasn't looked up. */
export type Payee =
  | { kind: "entry"; entry: AgentEntry; identity: string | null }
  | { kind: "none" }
  | { kind: "unreadable"; why: string };

/** Who issued the identity behind an account: its credentials' identity
 * providers, by number and by the node's name for them. Never throws. */
export async function ownerIdentity(node: ApproverNode, owner: string): Promise<string> {
  try {
    const info = await node.accountInfo(owner);
    const ips = new Set<number>();
    for (const c of Object.values(info.accountCredentials)) {
      const ip = c.value.contents.ipIdentity;
      if (!Number.isSafeInteger(ip) || ip < 0) {
        throw new Error("a credential's identity provider is not a number");
      }
      ips.add(ip);
    }
    if (ips.size === 0) {
      return "unreadable: the account has no credentials";
    }
    const known = await node.identityProviders();
    const each = [...ips].sort((a, b) => a - b).map((ip) => {
      const name = known.get(ip);
      return name === undefined ? `${ip}` : `${ip}, ${shown(name)}`;
    });
    return `issued by identity provider ${each.join("; ")}`;
  } catch (e) {
    return `unreadable: ${plain((e as Error).message)}`;
  }
}

/** Agent `id`'s entry in `registry`, read exactly. Never throws: what can't
 * be read is `unreadable`, with why. */
export async function readPayee(node: ApproverNode, registry: GuardAddress, id: bigint, withIdentity: boolean): Promise<Payee> {
  let answer: Invoked;
  try {
    answer = await node.agentOf(registry, id);
  } catch (e) {
    return { kind: "unreadable", why: `the registry didn't answer (${plain((e as Error).message)})` };
  }
  if (answer.kind === "reject") {
    return answer.code === AGENT_NOT_FOUND ? { kind: "none" } : { kind: "unreadable", why: `the registry refused agentOf (code ${answer.code})` };
  }
  if (answer.kind === "failed") {
    return { kind: "unreadable", why: `agentOf: ${plain(answer.why)}` };
  }
  let entry: AgentEntry | null;
  try {
    entry = parseAgentOf(answer.returnValue);
  } catch (e) {
    return { kind: "unreadable", why: `the registry's answer: ${plain((e as Error).message)}` };
  }
  if (entry === null) {
    return { kind: "none" };
  }
  if (entry.tokenId !== id) {
    return { kind: "unreadable", why: `the registry answered for agent ${entry.tokenId}` };
  }
  return { kind: "entry", entry, identity: withIdentity ? await ownerIdentity(node, entry.owner) : null };
}

const REFUSES = "the guard will refuse this payment";
/** At most this many names are shown, so a crowded entry can't push the
 * warnings below it off the screen. */
export const NAMES_SHOWN = 3;

/** One entry, field by field, as text: equal exactly when the registry's
 * bytes were. */
function entryKey(e: AgentEntry): string {
  return JSON.stringify(e, (_k, v: unknown) =>
    typeof v === "bigint" ? `${v}n` : v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v,
  );
}

/** Whether the registry still says, field for field, what was shown. */
export function samePayee(shownPayee: Payee, now: Payee): boolean {
  return shownPayee.kind === "entry" && now.kind === "entry" && entryKey(shownPayee.entry) === entryKey(now.entry);
}

/** The lines under `Payee`: the entry, then what in it should stop a
 * person. `roles` are the guard's agent and the approver, for marking them. */
export function payeeLines(payee: Payee, payTo: string, roles: { agent: string; approver: string }): string[] {
  if (payee.kind === "none") {
    return [`  WARNING  not in the registry: ${REFUSES}`];
  }
  if (payee.kind === "unreadable") {
    return [`  WARNING  its registry entry can't be read: ${payee.why}`];
  }
  const e = payee.entry;
  const given = names(e);
  const more = given.length > NAMES_SHOWN ? ` and ${given.length - NAMES_SHOWN} more names` : "";
  const lines = [
    given.length === 0
      ? "  name     none given"
      : `  name     ${given.slice(0, NAMES_SHOWN).map((n) => shown(n)).join(", ")}${more} (set by its owner: anyone can register any name)`,
    `  owner    ${e.owner}${sameAccount(e.owner, roles.approver) ? " (your account)" : ""}`,
  ];
  if (payee.identity !== null) {
    lines.push(`  identity ${payee.identity}`);
  }
  lines.push(
    `  wallet   ${e.wallet ?? "none"}`,
    `  status   ${e.status}, registered ${shownTime(e.registeredAtMs)}`,
    `  URI      ${e.agentUri === null ? "none" : shown(e.agentUri)}`,
  );
  if (e.status !== "Active") {
    const at = e.revokedAtMs === null ? "" : ` at ${shownTime(e.revokedAtMs)}`;
    const why = e.revocationReason === null ? "" : ` (${shown(e.revocationReason)})`;
    lines.push(`  WARNING  revoked${at}${why}: ${REFUSES}`);
  }
  if (e.wallet === null) {
    lines.push(`  WARNING  it has no wallet: ${REFUSES}`);
  } else if (e.wallet !== payTo) {
    lines.push(`  WARNING  its wallet is not the To account: ${REFUSES}`);
  }
  if (sameAccount(e.owner, roles.agent)) {
    lines.push("  WARNING  it was registered by the guard's own agent account");
  }
  return lines;
}

export function describeHeld(
  guard: GuardAddress,
  registry: GuardAddress,
  held: HeldRequest,
  hash: string,
  payee: Payee,
  roles: { agent: string; approver: string },
): string[] {
  const p = held.payload;
  return [
    `Guard      <${guard.index},${guard.subindex}> (from your config)`,
    `Request    ${p.request_id}, held for ${held.reason} at ${new Date(Number(held.heldAtMs)).toISOString()}`,
    `Pay        ${ccd(p.amount)}`,
    `           ${p.amount} microCCD`,
    `To         ${p.pay_to}`,
    `Payee      agent ${agentOf(p)} in the registry <${registry.index},${registry.subindex}>`,
    ...payeeLines(payee, p.pay_to, roles),
    `Reference  ${referenceHex(p)}`,
    `Expires    ${iso(p.expires_at)}`,
    `Hash       ${hash}`,
  ];
}

/** How many characters of a name a line of `list` shows. */
const LIST_NAME_MAX = 40;

function listPayee(payee: Payee): string {
  if (payee.kind === "none") {
    return " (not in the registry)";
  }
  if (payee.kind === "unreadable") {
    return " (registry entry unreadable)";
  }
  const given = names(payee.entry);
  const revoked = payee.entry.status === "Active" ? "" : " (revoked)";
  return `${given.length === 0 ? "" : ` ${shown(given[0], LIST_NAME_MAX)}`}${revoked}`;
}

/** One line of `list`. */
export function listLine(held: HeldRequest, nowMs: number, payee: Payee): string {
  const p = held.payload;
  const expired = nowMs >= Date.parse(p.expires_at) ? " (expired)" : "";
  return `${p.request_id}  ${ccd(p.amount)} to agent ${agentOf(p)}${listPayee(payee)} (${p.pay_to}), ${held.reason}, expires ${iso(p.expires_at)}${expired}`;
}

/** What a rejection of `approve` or `reject` by the guard means for the
 * approver. */
const ADVICE: Record<string, string> = {
  Paused: "the guard is paused, so approvals wait until the owner unpauses it",
  CannotAfford: "the guard holds less than this payment: the request waits until the owner tops the guard up",
  RegistryUnavailable: "the registry didn't answer the guard's check: the request waits; try again later",
  NotApprover: "the guard says this account is not its approver",
  NotOwnerOrApprover: "the guard says this account is neither its owner nor its approver",
  NoSuchRequest: "the guard no longer holds this request",
  PayloadMismatch: "the guard's stored payment is not the one read a moment ago",
};

function refusedWhy(code: number | null): string {
  const name = errorName(code);
  if (name === null) {
    return `the guard refused it (code ${code})`;
  }
  return `the guard refused it: ${name}${ADVICE[name] === undefined ? "" : `; ${ADVICE[name]}`}`;
}

// ---- Reading what a sent transaction did ---------------------------------

export type ApproveEnd =
  | { kind: "paid"; amount: bigint; payTo: string }
  | { kind: "refused"; reason: string }
  | { kind: "expired" }
  | { kind: "rejected" };

/** What one `approve` transaction did to `payload`, from its events: exactly
 * one event, about this request. Paid in `Approved` mode, to its payee, for
 * its amount, with its reference; or refused (the policy or the registry
 * changed); or expired. Anything else throws. */
export function approveEnd(types: Uint8Array, events: string[], payload: PaymentPayloadJson): ApproveEnd {
  const decoded = events.map((e) => decodeEvent(types, e));
  if (decoded.length !== 1) {
    throw new Error(`approve logged ${decoded.length} events`);
  }
  const e = decoded[0];
  if (e.kind === "Other" || e.requestId !== payload.request_id) {
    throw new Error(`approve logged ${e.kind === "Other" ? e.name : `${e.kind} for request ${e.requestId}`}`);
  }
  if (e.kind === "Expired") {
    return { kind: "expired" };
  }
  if (e.kind !== "Paid" && e.kind !== "Refused") {
    throw new Error(`approve logged ${e.kind}`);
  }
  if (e.payeeAgent !== agentOf(payload) || e.payTo !== payload.pay_to || e.amount !== BigInt(payload.amount)) {
    throw new Error(`request ${e.requestId} is not the payment that was approved`);
  }
  if (e.kind === "Refused") {
    return { kind: "refused", reason: e.reason };
  }
  if (e.mode !== "Approved" || e.reference !== referenceHex(payload)) {
    throw new Error(`request ${e.requestId} was paid as ${e.mode} with reference ${e.reference}`);
  }
  return { kind: "paid", amount: e.amount, payTo: e.payTo };
}

/** What one `reject` transaction did: exactly one `Rejected` event, for
 * this request, by the approver. */
export function rejectEnd(types: Uint8Array, events: string[], id: bigint, approver: string): ApproveEnd {
  const decoded: GuardEvent[] = events.map((e) => decodeEvent(types, e));
  const e = decoded[0];
  if (decoded.length !== 1 || e.kind !== "Rejected" || e.requestId !== id || e.by !== approver) {
    const names = decoded.map((d) => (d.kind === "Other" ? d.name : d.kind)).join(", ");
    throw new Error(`reject logged ${names || "nothing"}, not request ${id} rejected by the approver`);
  }
  return { kind: "rejected" };
}

// ---- The tool --------------------------------------------------------------

export interface ApproveDeps {
  config: ApproverConfig;
  schema: Buffer;
  node: ApproverNode;
  out: (line: string) => void;
  /** Asks the person at the terminal; what they typed. */
  ask: (question: string) => Promise<string>;
  /** The approver's signer, read only when something is to be signed. */
  signer: () => Promise<AccountSigner>;
  submitMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** What the guard would do with this approval if it ran now, as the
 * approver. Throws unless it would pay exactly this payment. */
async function dryRunApprove(d: ApproveDeps, held: HeldRequest): Promise<void> {
  const { node, schema, config } = d;
  const p = held.payload;
  const answer = await node.guard.invoke("approve", encodeParameter(schema, "approve", p), config.approver);
  if (answer.kind === "reject") {
    throw new Error(refusedWhy(answer.code));
  }
  if (answer.kind === "failed") {
    throw new Error(`the dry run failed: ${plain(answer.why)}`);
  }
  const o = decodeOutcome(schema, "approve", answer.returnValue);
  if (o.requestId !== p.request_id) {
    throw new Error(`the dry run answered for request ${o.requestId}`);
  }
  if (o.kind === "Refused") {
    throw new Error(
      `the guard would refuse it now (${o.reason}) and drop it, so approving can't pay it. ` +
        `To drop it yourself: csg-approve reject ${p.request_id}`,
    );
  }
  if (o.kind === "Expired") {
    throw new Error(`request ${p.request_id} has expired, so nothing can pay it now`);
  }
  if (o.kind !== "Paid" || o.to !== p.pay_to || o.amount !== BigInt(p.amount)) {
    throw new Error("the dry run doesn't pay this payment");
  }
}

/** The approver's signer, checked against the account's keys on chain. */
async function checkedSigner(d: ApproveDeps, genesis: string): Promise<AccountSigner> {
  const signer = await d.signer();
  const approver = AccountAddress.fromBase58(d.config.approver);
  const probe = `concordium-spend-guard/approver/${genesis}`;
  const proof = await signMessage(approver, probe, signer);
  if (!(await verifyMessageSignature(probe, proof, await d.node.accountInfo(d.config.approver)))) {
    throw new Error("the key file's key is not a key of the approver's account on chain");
  }
  return signer;
}

/** Signs and submits one call of the guard from the approver, and reads it
 * from our node until it's final. Throws only before signing. */
async function send(d: ApproveDeps, signer: AccountSigner, entrypoint: "approve" | "reject", parameter: Uint8Array): Promise<CcdSubmission> {
  const { config, node } = d;
  const now = d.now ?? Date.now;
  const { nonce, allFinal } = await node.nextNonce(config.approver);
  if (!allFinal) {
    throw new Error("the approver's account has a transaction that isn't final yet, so nothing was signed: run this again in a minute");
  }
  const chainS = BigInt(Math.floor((await node.guard.chainTimeMs()) / 1000));
  const built = Transaction.updateContract(
    {
      amount: CcdAmount.zero(),
      address: ContractAddress.create(config.guard.index, config.guard.subindex),
      receiveName: ReceiveName.fromString(`${CONTRACT}.${entrypoint}`),
      message: Parameter.fromBuffer(parameter),
    },
    Energy.create(APPROVE_ENERGY),
  )
    .addMetadata({
      sender: AccountAddress.fromBase58(config.approver),
      nonce: SequenceNumber.create(nonce),
      expiry: TransactionExpiry.fromEpochSeconds(chainS + APPROVE_TX_EXPIRY_S),
    })
    .build();
  const finalized = Transaction.finalize(await Transaction.sign(built, signer));
  const txHash = transactionHash(finalized);
  // On this machine's clock, which chain time trails: later than the expiry.
  const deadlineMs = now() + Number(APPROVE_TX_EXPIRY_S) * 1000 + FINALITY_MARGIN_MS;

  // From here the signed transaction is out: nothing throws.
  let unsure: string | null = null;
  try {
    const theirs = await withDeadline(node.submit(finalized), d.submitMs ?? SUBMIT_MS);
    if (theirs === "timeout") {
      unsure = "the node didn't answer the submission";
    } else if (theirs !== txHash) {
      return { kind: "unknown", why: `the node took it under another hash, ${plain(theirs)}`, tx_hash: txHash };
    }
  } catch (e) {
    unsure = `the submission failed (${plain((e as Error).message)})`;
  }
  const follow = {
    guard: config.guard,
    sender: config.approver,
    entrypoint,
    node,
    pollMs: d.pollMs ?? POLL_MS,
    sleep: d.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    now,
  };
  const outcome = await followFinal(follow, txHash, deadlineMs);
  if (unsure !== null && outcome.kind === "unknown") {
    return { ...outcome, why: `${unsure}, and ${outcome.why}` };
  }
  return outcome;
}

/** Prints what the transaction did. True when it did what was asked. */
function report(
  d: ApproveDeps,
  outcome: CcdSubmission,
  read: (events: string[]) => ApproveEnd,
): boolean {
  const { out } = d;
  const tx = outcome.tx_hash === null ? "" : ` (transaction ${outcome.tx_hash})`;
  if (outcome.kind === "rejected") {
    out(`Not done: ${refusedWhy(outcome.code)}. Nothing moved but the fee${tx}.`);
    return false;
  }
  if (outcome.kind === "unknown") {
    out(`Unknown: ${outcome.why}${tx}. It may still run: look it up before trying again.`);
    return false;
  }
  let end: ApproveEnd;
  try {
    end = read(outcome.events);
  } catch (e) {
    out(`Unknown: ${plain((e as Error).message)}${tx}. Look it up before trying again.`);
    return false;
  }
  switch (end.kind) {
    case "paid":
      out(`Paid ${ccd(end.amount)} to ${end.payTo}${tx}.`);
      if (outcome.tx_hash !== null) {
        // The agent can't find the approval on its own: a node has no
        // index by contract. Its pay tool checks the hash before claiming.
        out(`If the agent asked with an x402 challenge, give it ${outcome.tx_hash}: its pay tool takes it as paid_tx and answers with the PAYMENT-SIGNATURE.`);
      }
      return true;
    case "refused":
      out(`Refused by the guard at approval (${end.reason}), and dropped. Nothing was paid${tx}.`);
      return false;
    case "expired":
      out(`Expired before it ran, and dropped. Nothing was paid${tx}.`);
      return false;
    case "rejected":
      out(`Rejected: the guard dropped it without paying${tx}.`);
      return true;
  }
}

/** Runs one command. Returns the exit code: 0 when done as asked. Throws,
 * before anything is signed, when it can't or shouldn't go ahead. */
export async function runApprover(argv: string[], d: ApproveDeps): Promise<number> {
  const { config, schema, node, out } = d;
  const cmd = commandFrom(argv);
  const genesis = await node.genesisHex();
  if (chainOf(genesis) === "mainnet") {
    throw new Error("refusing to run on mainnet: csg-approve is for testnet");
  }
  const guard = await guardConfig(node.guard, schema);
  if (guard.approver !== config.approver) {
    throw new Error(`the guard's approver is ${guard.approver}, not ${config.approver}`);
  }
  const nowMs = await node.guard.chainTimeMs();

  if (cmd.kind === "list") {
    const ids = await pendingIds(node.guard, schema);
    out(`${ids.length} held by <${config.guard.index},${config.guard.subindex}>${guard.paused ? " (paused: approvals wait)" : ""}`);
    for (const id of ids) {
      const held = await heldRequest(node.guard, schema, id);
      out(held === null ? `${id}  gone since the list was read` : listLine(held, nowMs, await readPayee(node, guard.registry, agentOf(held.payload), false)));
    }
    return 0;
  }

  const id = cmd.id;
  const held = await heldRequest(node.guard, schema, id);
  if (held === null) {
    throw new Error(`the guard holds no request ${id}: it was paid, refused, rejected or expired, or never held`);
  }
  const expired = nowMs >= Date.parse(held.payload.expires_at);
  const payee = await readPayee(node, guard.registry, agentOf(held.payload), true);
  const roles = { agent: guard.agent, approver: config.approver };
  for (const line of describeHeld(config.guard, guard.registry, held, payloadHash(schema, config.guard, held.payload), payee, roles)) {
    out(line);
  }

  if (cmd.kind === "reject") {
    const parameter = encodeParameter(schema, "reject", id);
    const dry = await node.guard.invoke("reject", parameter, config.approver);
    if (dry.kind !== "ok") {
      throw new Error(dry.kind === "reject" ? refusedWhy(dry.code) : `the dry run failed: ${plain(dry.why)}`);
    }
    out("");
    const typed = await d.ask(`Type ${id} to drop this payment without paying it (anything else stops): `);
    if (typed.trim() !== String(id)) {
      out("Stopped. Nothing was signed.");
      return 1;
    }
    const signer = await checkedSigner(d, genesis);
    const outcome = await send(d, signer, "reject", parameter);
    return report(d, outcome, (events) => rejectEnd(eventType(schema), events, id, config.approver)) ? 0 : 1;
  }

  if (expired) {
    throw new Error(`request ${id} expired at ${iso(held.payload.expires_at)}, so nothing can pay it now`);
  }
  if (guard.paused) {
    throw new Error("the guard is paused, so approvals wait until the owner unpauses it");
  }
  if (payee.kind === "unreadable") {
    throw new Error(`the payee's registry entry can't be read (${payee.why}), so nothing was asked: try again later`);
  }
  await dryRunApprove(d, held);
  out("Dry run  the guard pays it if you approve now (it checks the registry and its caps again then)");
  out("");
  const typed = await d.ask(`Type ${id} to approve this payment (anything else stops): `);
  if (typed.trim() !== String(id)) {
    out("Stopped. Nothing was signed.");
    return 1;
  }
  // The person may have taken minutes: ask the guard again, so a fee isn't
  // spent on an approval that can't pay, and the registry, so what they saw
  // is still who is paid. (The guard checks only the wallet and the status
  // when it runs; a name or an owner can change and still pay.)
  await dryRunApprove(d, held);
  if (!samePayee(payee, await readPayee(node, guard.registry, agentOf(held.payload), false))) {
    throw new Error("the payee's registry entry changed while you were deciding, so nothing was signed: run csg-approve again to see it now");
  }
  const signer = await checkedSigner(d, genesis);
  const outcome = await send(d, signer, "approve", encodeParameter(schema, "approve", held.payload));
  return report(d, outcome, (events) => approveEnd(eventType(schema), events, held.payload)) ? 0 : 1;
}
