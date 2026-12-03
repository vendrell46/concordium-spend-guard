// Our demo buyer's Agent Card, and the badge check a verifier runs on any
// agent's card (Concordium's Agent Card and badge pages, read 27–28 Nov).
//
// The badge is a convention, not a token: an agent counts as verified when
// the CIS-8004 registry answers `Active` for its token and the SHA-256 of its
// card equals the entry's `metadata_hash`. The card itself is one JSON
// document that is both an ERC-8004 registration file and an A2A Agent Card.
//
// Which bytes `metadata_hash` covers isn't settled by the docs: the card page
// says "the raw response body", the badge page "its canonical bytes", and
// neither defines a canonical form. So the bytes we serve are already
// canonical in RFC 8785's sense (keys sorted by UTF-16 code units, no
// whitespace, integers only), and both readings give the same hash.
//
// Everything in a card is written by whoever owns the registry entry, so the
// check below never trusts a field the chain can't back: the token address,
// the registry and the owner are compared with the entry, and a card that
// names a guard is accepted only when the entry's owner owns that guard.

import { createHash } from "node:crypto";

import { tokenAddressToBase58 } from "@concordium/web-sdk/cis2";

import type { AgentEntry } from "./ccd-registry.ts";
import type { GuardAddress } from "./ccd-node.ts";
import type { GuardConfig } from "./ccd-pay.ts";
import { sameAccount } from "./ccd-sign.ts";

export const REGISTRATION_TYPE = "https://eips.ethereum.org/EIPS/eip-8004#registration-v1";
export const BADGE_EXTENSION = "https://docs.concordium.com/a2a-extensions/concordium-badge/v1";
export const BADGE_DOCS = "https://docs.concordium.com/en/mainnet/technical-reference/agent-registry/concordium-badge.html";
/** Our own A2A extension: which guard pays for this agent, and from which
 * account it signs. The policy isn't in the card, since the owner can change
 * it: a verifier reads it from the guard. */
export const GUARD_EXTENSION = "https://github.com/vendrell46/concordium-spend-guard/tree/main/concordium#the-buyers-agent-card";
/** CIS-8 on testnet, beside CIS-8004 `<12802,0>` (testnet-agent-registry.concordium.com/config.js). */
export const TESTNET_CIS8: GuardAddress = { index: 12801n, subindex: 0n };
/** The most a card may be. Concordium's limits are 128 characters for the
 * name and 2,048 for the description; a whole card is far smaller. */
export const CARD_MAX_BYTES = 64 * 1024;

/** A contract as CAIP-10, the way the card page writes registries:
 * `ccd:<the genesis hash's first 32 hex digits>:<index>.<subindex>`. */
export function caipContract(network: string, c: GuardAddress): string {
  return `${network}:${c.index}.${c.subindex}`;
}

export function caipAccount(network: string, account: string): string {
  return `${network}:${account}`;
}

/** The registry entry's CIS-2 token as CAIP-19, its id the 8 little-endian
 * bytes of the u64 (the badge page's `tokenAddress`). */
export function badgeToken(network: string, registry: GuardAddress, id: bigint): string {
  if (id < 0n || id >= 1n << 64n) {
    throw new Error(`agent ${id} is not a u64`);
  }
  const le = Buffer.alloc(8);
  le.writeBigUInt64LE(id);
  return `${network}/cis-2:${tokenAddressToBase58({ contract: registry, id: le.toString("hex") })}`;
}

function checkNetwork(network: string): void {
  if (!/^ccd:[0-9a-f]{32}$/.test(network)) {
    throw new Error(`not a Concordium CAIP-2 network: ${JSON.stringify(network)}`);
  }
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** RFC 8785 for the values a card holds: objects with keys sorted by UTF-16
 * code units, no whitespace, strings as ECMAScript writes them, and only
 * safe integers, which are their own canonical form. Anything else (a
 * fraction, a bigint, undefined, a lone surrogate) throws rather than be
 * written in a form another implementation might not reproduce. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean") {
    return String(value);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new Error(`${value} is not a safe integer`);
    }
    return String(value);
  }
  if (typeof value === "string") {
    if (!value.isWellFormed()) {
      throw new Error("a string with a lone surrogate");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const o = value as Record<string, unknown>;
    const keys = Object.keys(o).sort();
    return `{${keys.map((k) => `${canonicalJson(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  throw new Error(`a ${typeof value} can't go in a card`);
}

/** What every card of ours says about its entry. */
interface CardCommon {
  /** CAIP-2, `ccd:` and 32 hex digits. */
  network: string;
  registry: GuardAddress;
  cis8: GuardAddress;
  agentId: bigint;
  /** The entry's owner: the accountable human. */
  owner: string;
  name: string;
  description: string;
  version: string;
}

export interface BuyerCardInput extends CardCommon {
  guard: GuardAddress;
  /** The account the agent signs its `pay` calls from. */
  agentAccount: string;
}

export interface SellerCardInput extends CardCommon {
  /** Where the seller's x402 resources are served (https, or http on this
   * machine). The card lists it as a service, and a buyer pays a 402 only
   * when its resource is served from an origin the payee's card lists. */
  url: string;
}

/** A registration file and A2A card for one entry: the badge extension,
 * then `extensions`, with `services` as given. */
function agentCard(c: CardCommon, services: Json[], extensions: Json[]): Json {
  checkNetwork(c.network);
  if (c.agentId > BigInt(Number.MAX_SAFE_INTEGER)) {
    // The card page makes agentId a JSON number, which can't hold more.
    throw new Error(`agent ${c.agentId} is past 2^53 and can't be a JSON number exactly`);
  }
  if (Array.from(c.name).length > 128 || Array.from(c.description).length > 2048) {
    throw new Error("the name is limited to 128 characters and the description to 2,048");
  }
  const registry = caipContract(c.network, c.registry);
  return {
    type: REGISTRATION_TYPE,
    name: c.name,
    description: c.description,
    version: c.version,
    documentationUrl: "https://github.com/vendrell46/concordium-spend-guard",
    supportedInterfaces: [],
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extensions: [
        {
          uri: BADGE_EXTENSION,
          description: "Concordium badge: this agent's entry in a CIS-8004 Agent Registry",
          required: false,
          params: {
            tokenAddress: badgeToken(c.network, c.registry, c.agentId),
            owner: { account: caipAccount(c.network, c.owner) },
            contracts: { cis8004: registry, cis8: caipContract(c.network, c.cis8) },
            verify:
              "Resolve tokenAddress with the CIS-8004 agentOf query; require status Active, and require the SHA-256 of this card, as served at the entry's agent_uri, to equal its metadata_hash.",
            verification: { service: "Concordium Agent Registry", docs: BADGE_DOCS },
          },
        },
        ...extensions,
      ],
    },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [],
    services,
    x402Support: true,
    active: true,
    registrations: [{ agentId: Number(c.agentId), agentRegistry: registry }],
  };
}

/** The buyer's card as a JSON value. It serves nothing, so it lists no
 * services; it says which guard it pays through. */
export function buyerCard(c: BuyerCardInput): Json {
  return agentCard(c, [], [
    {
      uri: GUARD_EXTENSION,
      description: "This agent pays only through a concordium-spend-guard contract owned by the entry's owner",
      required: false,
      params: {
        guard: caipContract(c.network, c.guard),
        agentAccount: caipAccount(c.network, c.agentAccount),
      },
    },
  ]);
}

/** The seller's card as a JSON value: one `web` service, the origin its
 * x402 resources are served from. */
export function sellerCard(c: SellerCardInput): Json {
  const origin = webOrigin(c.url);
  if (origin === null) {
    throw new Error("the seller's url must be https, or http on this machine, with no credentials");
  }
  return agentCard(c, [{ name: "web", endpoint: `${origin}/` }], []);
}

/** The exact bytes of the seller's card. */
export function sellerCardBytes(c: SellerCardInput): Uint8Array {
  return Buffer.from(canonicalJson(sellerCard(c)), "utf8");
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The origin a buyer can trust a 402 from: https, or http on this
 * machine, where nothing between could have rewritten it. Null for
 * anything else, and for a URL with credentials in it. */
export function webOrigin(text: string): string | null {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.username !== "" || url.password !== "") return null;
  if (url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname))) {
    return url.origin;
  }
  return null;
}

/** The origins a card lists as services: each `services[].endpoint` that is
 * a URL `webOrigin` accepts. */
export function cardOrigins(card: Record<string, unknown>): string[] {
  const services = Array.isArray(card.services) ? card.services : [];
  const origins: string[] = [];
  for (const s of services) {
    if (isObject(s) && typeof s.endpoint === "string") {
      const o = webOrigin(s.endpoint);
      if (o !== null) origins.push(o);
    }
  }
  return origins;
}

/** The exact bytes we serve at `agent_uri`, and hash into `metadata_hash`. */
export function cardBytes(c: BuyerCardInput): Uint8Array {
  return Buffer.from(canonicalJson(buyerCard(c)), "utf8");
}

export function cardHash(bytes: Uint8Array): Uint8Array {
  return Uint8Array.from(createHash("sha256").update(bytes).digest());
}

export interface BadgeWant {
  network: string;
  registry: GuardAddress;
  agentId: bigint;
}

/** What the card says, once the badge holds. */
export interface Badge {
  card: Record<string, unknown>;
  /** From our guard extension, when the card has one. */
  guard: string | null;
  agentAccount: string | null;
}

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function extension(card: Record<string, unknown>, uri: string): Record<string, unknown>[] {
  const caps = card.capabilities;
  if (!isObject(caps) || !Array.isArray(caps.extensions)) return [];
  return caps.extensions.filter((e): e is Record<string, unknown> => isObject(e) && e.uri === uri);
}

/** The badge check, as the badge page orders it: the entry is `Active`, the
 * card's SHA-256 is the entry's `metadata_hash`, and the card's own claims
 * (the registration, the token, the registry, the owner) are the entry's.
 * `bytes` is what was served at `agent_uri`, or null when it couldn't be
 * fetched. Returns the problems, or the badge when there are none. */
export function checkBadge(
  entry: AgentEntry | null,
  bytes: Uint8Array | null,
  want: BadgeWant,
): { problems: string[]; badge: Badge | null } {
  checkNetwork(want.network);
  const problems: string[] = [];
  if (entry === null) {
    return { problems: [`agent ${want.agentId} isn't registered`], badge: null };
  }
  if (entry.tokenId !== want.agentId) problems.push(`the registry answered for agent ${entry.tokenId}`);
  if (entry.status !== "Active") problems.push("the entry is revoked");
  if (entry.agentUri === null) problems.push("the entry has no agent_uri");
  if (entry.metadataHash === null) problems.push("the entry has no metadata_hash");
  if (bytes === null) {
    problems.push("the card couldn't be fetched");
    return { problems, badge: null };
  }
  if (bytes.length > CARD_MAX_BYTES) {
    problems.push(`the card is ${bytes.length} bytes, more than ${CARD_MAX_BYTES}`);
    return { problems, badge: null };
  }
  if (entry.metadataHash !== null && !Buffer.from(cardHash(bytes)).equals(Buffer.from(entry.metadataHash))) {
    problems.push(
      `the card's SHA-256 is ${Buffer.from(cardHash(bytes)).toString("hex")}, the entry's metadata_hash ${Buffer.from(entry.metadataHash).toString("hex")}`,
    );
  }
  let card: unknown;
  try {
    card = JSON.parse(UTF8.decode(bytes));
  } catch {
    problems.push("the card isn't JSON in UTF-8");
    return { problems, badge: null };
  }
  if (!isObject(card)) {
    problems.push("the card isn't a JSON object");
    return { problems, badge: null };
  }
  if (card.type !== REGISTRATION_TYPE) problems.push("the card isn't an ERC-8004 registration file");
  if (card.active !== true) problems.push("the card says the agent isn't active");
  const registry = caipContract(want.network, want.registry);
  const regs = Array.isArray(card.registrations) ? card.registrations : [];
  // JSON.parse rounds a number past 2^53, so only a safe integer counts.
  const ours = regs.filter(
    (r) =>
      isObject(r) &&
      r.agentRegistry === registry &&
      typeof r.agentId === "number" &&
      Number.isSafeInteger(r.agentId) &&
      BigInt(r.agentId) === want.agentId,
  );
  if (ours.length !== 1) problems.push(`the card has ${ours.length} registrations as agent ${want.agentId} in ${registry}`);
  const badges = extension(card, BADGE_EXTENSION);
  if (badges.length !== 1) {
    problems.push(`the card has ${badges.length} Concordium badge extensions`);
  } else {
    const p = isObject(badges[0].params) ? badges[0].params : {};
    if (p.tokenAddress !== badgeToken(want.network, want.registry, want.agentId)) {
      problems.push("the badge's tokenAddress isn't this entry's token");
    }
    const contracts = isObject(p.contracts) ? p.contracts : {};
    if (contracts.cis8004 !== registry) problems.push("the badge names another CIS-8004 registry");
    const owner = isObject(p.owner) ? p.owner.account : undefined;
    const prefix = `${want.network}:`;
    let sameOwner = false;
    if (typeof owner === "string" && owner.startsWith(prefix)) {
      try {
        sameOwner = sameAccount(owner.slice(prefix.length), entry.owner);
      } catch {
        sameOwner = false;
      }
    }
    if (!sameOwner) problems.push("the badge's owner isn't the entry's owner");
  }
  const guards = extension(card, GUARD_EXTENSION);
  let guard: string | null = null;
  let agentAccount: string | null = null;
  if (guards.length > 1) {
    problems.push(`the card has ${guards.length} spend-guard extensions`);
  } else if (guards.length === 1) {
    const p = isObject(guards[0].params) ? guards[0].params : {};
    guard = typeof p.guard === "string" ? p.guard : null;
    agentAccount = typeof p.agentAccount === "string" ? p.agentAccount : null;
    if (guard === null || agentAccount === null) problems.push("the spend-guard extension doesn't name a guard and an account");
  }
  return { problems, badge: problems.length === 0 ? { card, guard, agentAccount } : null };
}

/** What's wrong with a card's claim to pay through `guard`, or null. The
 * claim is the card's owner's word, so it holds only when the guard says the
 * same: the entry's owner owns the guard, and the guard's agent is the
 * account the card names. */
export function guardClaimMismatch(
  badge: Badge,
  entry: AgentEntry,
  network: string,
  guard: GuardAddress,
  config: GuardConfig,
): string | null {
  if (badge.guard !== caipContract(network, guard)) {
    return `the card names guard ${JSON.stringify(badge.guard)}, not ${caipContract(network, guard)}`;
  }
  if (!sameAccount(config.owner, entry.owner)) {
    return `the guard's owner ${config.owner} isn't the entry's owner ${entry.owner}`;
  }
  if (badge.agentAccount !== caipAccount(network, config.agent)) {
    return `the card names the account ${JSON.stringify(badge.agentAccount)}, the guard's agent is ${config.agent}`;
  }
  return null;
}
