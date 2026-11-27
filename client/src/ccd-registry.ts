// The CIS-8004 Agent Registry's `agentOf` answer, read byte for byte the way
// the guard reads it (concordium/registry-view/src/lib.rs): testnet's
// `Option<AgentView>` or the spec's bare `AgentView`, told apart by the
// first byte, with no trailing bytes. It's for showing the approver who a
// payee is. The guard makes its own check when it pays.
//
// Everything in an entry is written by whoever registered the agent: the
// registry's `register` is open to anyone, and the caller becomes the owner
// and the wallet. A name is a claim. The owner account, and the identity
// behind it, is what says who answers for the agent.

import { AccountAddress } from "@concordium/web-sdk";

import type { GuardAddress } from "./ccd-node.ts";
import { printable } from "./display.ts";

/** CIS-8004's `AgentNotFound`. The testnet registry answers `None` instead;
 * both mean "not registered" (the guard's `REGISTRY_AGENT_NOT_FOUND`). */
export const AGENT_NOT_FOUND = -7200;

export interface ExternalKey {
  kind: "Cis8" | "Cis10";
  contract: GuardAddress;
  namespace: string;
  keyType: string;
  key: Uint8Array;
}

export interface MetadataEntry {
  key: string;
  value: Uint8Array;
}

export interface AgentEntry {
  tokenId: bigint;
  owner: string;
  agentUri: string | null;
  metadataHash: Uint8Array | null;
  externalKey: ExternalKey | null;
  /** Cleared by a transfer; left set by `revoke`. */
  wallet: string | null;
  status: "Active" | "Revoked";
  registeredAtMs: bigint;
  revokedAtMs: bigint | null;
  revocationReason: string | null;
  metadata: MetadataEntry[];
}

/** `agentOf`'s parameter: a CIS-2 `TokenIdU64`, a length byte 8 and the id
 * as a little-endian u64. */
export function agentOfParameter(id: bigint): Uint8Array {
  if (id < 0n || id >= 1n << 64n) {
    throw new Error(`agent ${id} is not a u64`);
  }
  const b = Buffer.alloc(9);
  b[0] = 8;
  b.writeBigUInt64LE(id, 1);
  return b;
}

// Rust's String::from_utf8 keeps a leading BOM, so this decoder must too.
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** concordium-std's `Deserial`, for the types `AgentView` uses. Each read
 * throws when the bytes run out or a tag is unknown. */
class Reader {
  offset = 0;
  readonly b: Buffer;
  constructor(b: Buffer) {
    this.b = b;
  }

  take(n: number, what: string): Buffer {
    if (n > this.b.length - this.offset) {
      throw new Error(`${what}: ${n} bytes wanted at byte ${this.offset}, ${this.b.length - this.offset} left`);
    }
    const out = this.b.subarray(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }
  u8(what: string): number {
    return this.take(1, what)[0];
  }
  u32(what: string): number {
    return this.take(4, what).readUInt32LE(0);
  }
  u64(what: string): bigint {
    return this.take(8, what).readBigUInt64LE(0);
  }
  /** A u8 tag that must be below `count`. */
  tag(count: number, what: string): number {
    const t = this.u8(what);
    if (t >= count) {
      throw new Error(`${what}: tag ${t}`);
    }
    return t;
  }
  option<T>(what: string, read: () => T): T | null {
    return this.tag(2, what) === 0 ? null : read();
  }
  bytes(what: string): Uint8Array {
    return Uint8Array.from(this.take(this.u32(what), what));
  }
  string(what: string): string {
    const raw = this.take(this.u32(what), what);
    try {
      return UTF8.decode(raw);
    } catch {
      throw new Error(`${what}: not UTF-8`);
    }
  }
  account(what: string): string {
    return AccountAddress.fromBuffer(Uint8Array.from(this.take(32, what))).address;
  }
}

function agentView(r: Reader): AgentEntry {
  if (r.u8("token_id") !== 8) {
    throw new Error("token_id: not 8 bytes long");
  }
  const tokenId = r.u64("token_id");
  const owner = r.account("owner_account");
  const agentUri = r.option("agent_uri", () => r.string("agent_uri"));
  const metadataHash = r.option("metadata_hash", () => Uint8Array.from(r.take(32, "metadata_hash")));
  const externalKey = r.option("external_reference", (): ExternalKey => {
    const contract = { index: r.u64("external_reference"), subindex: r.u64("external_reference") };
    const kind = r.tag(2, "external_reference kind") === 0 ? "Cis8" : "Cis10";
    return { kind, contract, namespace: r.string("namespace"), keyType: r.string("key_type"), key: r.bytes("key") };
  });
  const wallet = r.option("agent_wallet", () => r.account("agent_wallet"));
  const status = r.tag(2, "status") === 0 ? "Active" : "Revoked";
  const registeredAtMs = r.u64("registered_at");
  const revokedAtMs = r.option("revoked_at", () => r.u64("revoked_at"));
  const revocationReason = r.option("revocation_reason", () => r.string("revocation_reason"));
  const count = r.u32("on_chain_metadata");
  const metadata: MetadataEntry[] = [];
  for (let i = 0; i < count; i++) {
    metadata.push({ key: r.string("metadata key"), value: r.bytes("metadata value") });
  }
  return { tokenId, owner, agentUri, metadataHash, externalKey, wallet, status, registeredAtMs, revokedAtMs, revocationReason, metadata };
}

/** A whole `agentOf` answer; null when the agent isn't registered. Throws
 * on anything the guard's `parse_agent_of` would refuse. */
export function parseAgentOf(bytes: Uint8Array): AgentEntry | null {
  const b = Buffer.from(bytes);
  const r = new Reader(b);
  const view = b[0] === 8 ? agentView(r) : r.option("agentOf", () => agentView(r));
  if (r.offset !== b.length) {
    throw new Error(`${b.length - r.offset} bytes after the answer`);
  }
  return view;
}

/** The entry's `name` metadata: what the owner says the agent is called. */
export function names(entry: AgentEntry): Uint8Array[] {
  return entry.metadata.filter((m) => m.key === "name").map((m) => m.value);
}

/** How many characters of registry text a line shows. */
export const SHOWN_MAX = 80;

/** Registry text for a terminal: JSON-quoted with everything outside
 * printable ASCII escaped (`printable`), cut after `max` characters. Bytes
 * that aren't UTF-8 are shown as hex. */
export function shown(value: Uint8Array | string, max = SHOWN_MAX): string {
  let text: string;
  if (typeof value === "string") {
    text = value;
  } else {
    try {
      text = UTF8.decode(value);
    } catch {
      const hex = Buffer.from(value).toString("hex");
      return hex.length > 2 * max ? `bytes ${hex.slice(0, 2 * max)} and ${value.length - max} more` : `bytes ${hex}`;
    }
  }
  const chars = Array.from(text);
  if (chars.length <= max) {
    return printable(text);
  }
  return `${printable(chars.slice(0, max).join(""))} and ${chars.length - max} more characters`;
}

/** A registry time (u64 ms) as ISO 8601, or the number when no date has it. */
export function shownTime(ms: bigint): string {
  return ms <= 8_640_000_000_000_000n ? new Date(Number(ms)).toISOString() : `${ms} ms`;
}
