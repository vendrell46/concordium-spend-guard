// Our demo buyer in the CIS-8004 registry, after the world is deployed
// (ccd-deploy.ts): the owner registers it, so the accountable human owns the
// entry, and then anchors its Agent Card (ccd-card.ts) with `setAgentURI`.
// The card names the agent's id, so it can only be written after the
// registration; it's committed, and its URL pinned to that commit, before
// it's anchored. Run by client/deploy/ccd-testnet.ts; testnet only.
//
// The entry's wallet stays the owner's account, as `register` sets it. It
// can't be the agent's account: anything paid to the buyer would land where
// the agent's key can spend it outside the guard, and csg-pay-mcp refuses to
// start when that account holds CCD.

import { type BuyerCardInput, type SellerCardInput, TESTNET_CIS8, cardBytes, cardHash, checkBadge, guardClaimMismatch, sellerCardBytes } from "./ccd-card.ts";
import { sellerCardProblems } from "./ccd-seller.ts";
import { type Roles, type World, parseAddress } from "./ccd-deploy.ts";
import { type GuardAddress, chainOf } from "./ccd-node.ts";
import type { GuardConfig } from "./ccd-pay.ts";
import type { AgentEntry } from "./ccd-registry.ts";

export const BUYER = {
  name: "concordium-spend-guard demo buyer",
  description:
    "An AI agent that pays for API calls in CCD over x402, only through a spend guard contract: each payment is capped, larger ones wait for its owner's approval, and it pays only agents that are active in this registry, at the wallet the registry holds. A testnet demo.",
  version: "0.1.0",
};

/** The demo seller's card. The seller registered itself (ccd-deploy.ts),
 * so the seller's account owns its entry and is its wallet. */
export const SELLER = {
  name: "concordium-spend-guard demo seller",
  description:
    "The demo's resource server: it sells one report over x402 for CCD, paid only through the buyer's spend guard, at the wallet this registry holds. Its 402 carries this card, and a buyer pays only when the server that answered is the one listed here. A testnet demo.",
  version: "0.1.0",
};

/** Where the demo seller is served: csg-seller's default, on the machine
 * that runs the demo. A seller in production lists its https origin. */
export const SELLER_URL = "http://127.0.0.1:8403";

/** The seller's card input for this world. */
export function sellerInput(world: World): SellerCardInput {
  const id = savedId(world.sellerAgent, "seller agent");
  if (id === null) {
    throw new Error("the world has no seller agent yet: deploy it first");
  }
  return {
    network: world.network,
    registry: parseAddress(world.registry, "the saved registry"),
    cis8: TESTNET_CIS8,
    agentId: id,
    owner: world.roles.seller,
    url: SELLER_URL,
    ...SELLER,
  };
}

/** The longest `agent_uri` we anchor. */
export const URI_MAX = 512;

/** What the buyer's steps need from the chain. Every send waits for its
 * transaction to be final and throws unless it succeeded. */
export interface BuyerChain {
  genesisHex(): Promise<string>;
  /** The registry's whole entry, read as ccd-registry.ts reads it; null when
   * the agent isn't registered. */
  entry(registry: GuardAddress, id: bigint): Promise<AgentEntry | null>;
  /** null when there's no guard at that address. */
  guardConfig(guard: GuardAddress): Promise<GuardConfig | null>;
  /** From the owner: the new agent's token id. */
  register(registry: GuardAddress, name: string): Promise<{ hash: string; id: bigint }>;
  /** From the owner. */
  setAgentUri(registry: GuardAddress, id: bigint, uri: string, hash: Uint8Array): Promise<string>;
}

export interface BuyerDeps {
  chain: BuyerChain;
  roles: Roles;
  /** The world ccd-deploy.ts saved, with its guard. */
  world: World;
  save(world: World): Promise<void>;
  log(line: string): void;
}

const TOKEN_ID = /^(0|[1-9][0-9]{0,19})$/;

function savedId(text: string | null | undefined, what: string): bigint | null {
  if (text === null || text === undefined) return null;
  if (!TOKEN_ID.test(text) || BigInt(text) >= 2n ** 64n) {
    throw new Error(`the saved ${what} is not a token id: ${JSON.stringify(text)}`);
  }
  return BigInt(text);
}

async function checkWorld(d: BuyerDeps): Promise<{ registry: GuardAddress; guard: GuardAddress; network: string }> {
  const genesis = await d.chain.genesisHex();
  if (chainOf(genesis) !== "testnet") {
    throw new Error(`this is not testnet (genesis ${genesis.slice(0, 32)}): nothing sent`);
  }
  const network = `ccd:${genesis.slice(0, 32)}`;
  if (d.world.network !== network) {
    throw new Error(`the saved world is for ${d.world.network}`);
  }
  for (const n of ["owner", "agent", "sponsor", "seller"] as const) {
    if (d.world.roles[n] !== d.roles[n]) {
      throw new Error(`the saved world's ${n} is ${d.world.roles[n]}, not ${d.roles[n]}`);
    }
  }
  if (d.world.guard === null) {
    throw new Error("the world has no guard yet: deploy it first");
  }
  return { registry: parseAddress(d.world.registry, "the saved registry"), guard: parseAddress(d.world.guard, "the saved guard"), network };
}

/** What's wrong with the buyer's entry, or null. Exact, not by alias: the
 * owner registered it, so the registry holds the owner's own address as both
 * the owner and the wallet. */
export function buyerMismatch(entry: AgentEntry | null, owner: string): string | null {
  if (entry === null) return "the registry doesn't know it";
  if (entry.status !== "Active") return "it is revoked";
  if (entry.owner !== owner) return `its owner is ${entry.owner}`;
  if (entry.wallet !== owner) return entry.wallet === null ? "it has no wallet" : `its wallet is ${entry.wallet}`;
  return null;
}

/** The card's input for this world. */
export function buyerInput(world: World): BuyerCardInput {
  const id = savedId(world.buyerAgent, "buyer agent");
  if (id === null || world.guard === null) {
    throw new Error("the world has no buyer agent yet: register it first");
  }
  return {
    network: world.network,
    registry: parseAddress(world.registry, "the saved registry"),
    cis8: TESTNET_CIS8,
    agentId: id,
    owner: world.roles.owner,
    guard: parseAddress(world.guard, "the saved guard"),
    agentAccount: world.roles.agent,
    ...BUYER,
  };
}

/** A URI we put on chain: https, no user or password, at most `URI_MAX`
 * characters, and exactly what the WHATWG parser makes of it, so no reader
 * can resolve it to another place (a parser strips newlines and tabs,
 * encodes spaces, controls and non-ASCII, lowercases the scheme and drops a
 * default port). That also makes it printable ASCII: a parsed URL's `href`
 * is nothing else. */
export function anchorableUri(uri: string): boolean {
  if (uri.length > URI_MAX) return false;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  return u.protocol === "https:" && u.username === "" && u.password === "" && u.href === uri;
}

/** Registers the buyer from the owner, once. A second run sends nothing. */
export async function registerBuyer(d: BuyerDeps): Promise<World> {
  const { registry } = await checkWorld(d);
  const world = d.world;
  let id = savedId(world.buyerAgent, "buyer agent");
  if (id === null) {
    const r = await d.chain.register(registry, BUYER.name);
    id = r.id;
    world.buyerAgent = id.toString();
    world.txs.push({ step: `register the buyer as agent ${world.buyerAgent}`, hash: r.hash });
    d.log(`register the buyer as agent ${world.buyerAgent}: ${r.hash}`);
    await d.save(world);
  }
  if (world.sellerAgent !== null && savedId(world.sellerAgent, "seller agent") === id) {
    throw new Error(`the buyer and the seller are both agent ${id}`);
  }
  const wrong = buyerMismatch(await d.chain.entry(registry, id), d.roles.owner);
  if (wrong !== null) {
    throw new Error(`the buyer's agent ${id}: ${wrong}`);
  }
  d.log(`ready: buyer agent ${id}, owned by ${d.roles.owner}`);
  return world;
}

/** Anchors the buyer's card: `uri` is where `bytes` are served. The bytes
 * must be exactly this world's card, so a stale or edited file can't be
 * anchored, and the badge must hold on the entry read back afterwards. */
export async function anchorBuyerCard(d: BuyerDeps, uri: string, bytes: Uint8Array): Promise<World> {
  const { registry, guard, network } = await checkWorld(d);
  const world = d.world;
  const input = buyerInput(world);
  if (!Buffer.from(bytes).equals(Buffer.from(cardBytes(input)))) {
    throw new Error("the card file isn't this world's card: write it again");
  }
  if (!anchorableUri(uri)) {
    throw new Error(`the card's URI must be https, printable, without credentials, in its normal form and at most ${URI_MAX} characters`);
  }
  const id = input.agentId;
  const before = await d.chain.entry(registry, id);
  const wrong = buyerMismatch(before, d.roles.owner);
  if (wrong !== null) {
    throw new Error(`the buyer's agent ${id}: ${wrong}`);
  }
  const hash = cardHash(bytes);
  const anchored = (e: AgentEntry | null) =>
    e !== null && e.agentUri === uri && e.metadataHash !== null && Buffer.from(e.metadataHash).equals(Buffer.from(hash));
  if (anchored(before)) {
    d.log(`the buyer's card is already anchored at ${uri}`);
  } else {
    const tx = await d.chain.setAgentUri(registry, id, uri, hash);
    world.txs.push({ step: `anchor the buyer's card`, hash: tx });
    d.log(`anchor the buyer's card: ${tx}`);
    await d.save(world);
  }
  const after = await d.chain.entry(registry, id);
  if (!anchored(after)) {
    throw new Error(`the buyer's entry doesn't hold ${uri} and the card's hash after anchoring`);
  }
  const { problems, badge } = checkBadge(after, bytes, { network, registry, agentId: id });
  if (badge === null || after === null) {
    throw new Error(`the buyer's badge doesn't hold: ${problems.join("; ")}`);
  }
  const config = await d.chain.guardConfig(guard);
  if (config === null) {
    throw new Error(`there's no guard at ${world.guard}`);
  }
  const claim = guardClaimMismatch(badge, after, network, guard, config);
  if (claim !== null) {
    throw new Error(`the buyer's card: ${claim}`);
  }
  world.buyerCard = { uri, sha256: Buffer.from(hash).toString("hex") };
  await d.save(world);
  d.log(`ready: buyer agent ${id}'s card ${world.buyerCard.sha256.slice(0, 8)}… at ${uri}`);
  return world;
}

/** Whether an entry holds `uri` and `hash`. */
function holds(e: AgentEntry | null, uri: string, hash: Uint8Array): boolean {
  return e?.agentUri === uri && e.metadataHash !== null && Buffer.compare(e.metadataHash, hash) === 0;
}

/** Anchors the seller's card, from the seller's key (`d.chain` signs as
 * the seller): `uri` is where `bytes` are served. The bytes must be exactly
 * this world's seller card, the entry must be the seller's own (it
 * registered itself), and the card must hold, read back, as a buyer will
 * check it (`sellerCardProblems`). */
export async function anchorSellerCard(d: BuyerDeps, uri: string, bytes: Uint8Array): Promise<World> {
  const { registry, network } = await checkWorld(d);
  const world = d.world;
  const input = sellerInput(world);
  if (!Buffer.from(bytes).equals(Buffer.from(sellerCardBytes(input)))) {
    throw new Error("the card file isn't this world's seller card: write it again");
  }
  if (!anchorableUri(uri)) {
    throw new Error(`the card's URI must be https, printable, without credentials, in its normal form and at most ${URI_MAX} characters`);
  }
  const id = input.agentId;
  const before = await d.chain.entry(registry, id);
  const wrong = buyerMismatch(before, d.roles.seller);
  if (wrong !== null) {
    throw new Error(`the seller's agent ${id}: ${wrong}`);
  }
  const hash = cardHash(bytes);
  if (holds(before, uri, hash)) {
    d.log(`the seller's card is already anchored at ${uri}`);
  } else {
    const tx = await d.chain.setAgentUri(registry, id, uri, hash);
    world.txs.push({ step: `anchor the seller's card`, hash: tx });
    d.log(`anchor the seller's card: ${tx}`);
    await d.save(world);
  }
  const after = await d.chain.entry(registry, id);
  if (!holds(after, uri, hash)) {
    throw new Error(`the seller's entry doesn't hold ${uri} and the card's hash after anchoring`);
  }
  const problems = sellerCardProblems(after, bytes, { network, registry, agentId: id, baseUrl: SELLER_URL });
  if (problems.length > 0) {
    throw new Error(`a buyer would refuse the seller's card: ${problems.join("; ")}`);
  }
  world.sellerCard = { uri, sha256: Buffer.from(hash).toString("hex") };
  await d.save(world);
  d.log(`ready: seller agent ${id}'s card ${world.sellerCard.sha256.slice(0, 8)}… at ${uri}, listing ${SELLER_URL}`);
  return world;
}
