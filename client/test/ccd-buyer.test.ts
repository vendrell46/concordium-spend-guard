// Our buyer's steps (ccd-buyer.ts) against a registry kept in memory: the
// owner registers it once, its card is anchored once, and every case where a
// step must stop before sending, or after, when what's on chain isn't what
// was meant. The addresses are the demo's public testnet accounts; no node,
// no key.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  BUYER,
  type BuyerChain,
  URI_MAX,
  anchorBuyerCard,
  anchorableUri,
  buyerInput,
  buyerMismatch,
  registerBuyer,
  SELLER_URL,
  anchorSellerCard,
  sellerInput,
} from "../src/ccd-buyer.ts";
import { cardBytes, cardHash, cardOrigins, checkBadge, guardClaimMismatch, sellerCardBytes } from "../src/ccd-card.ts";
import type { Roles, World } from "../src/ccd-deploy.ts";
import { type GuardAddress } from "../src/ccd-node.ts";
import type { GuardConfig } from "../src/ccd-pay.ts";
import { type AgentEntry, parseAgentOf } from "../src/ccd-registry.ts";

const ROLES: Roles = {
  owner: "3Zzd2HYNqcTLY5JyQEtNNSvDShsK2fqGz9oQSHGPp9wUBKjzKM",
  agent: "3WKk8aPVRYFPx4DWgffRzcYGsQmZRH9jCsYcNdUHnsZGaVAmMb",
  sponsor: "3AUwX4pjUj7e35KxGypzVc3wkFnTx4nhE1s4ewo5DAGhhpMjYW",
  seller: "38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj",
};
const TESTNET_GENESIS = "4221332d34e1694168c2a0c0b3fd0f27" + "ab".repeat(16);
const MAINNET_GENESIS = "9dd9ca4d19e9393877d2c44b70f89acb" + "cd".repeat(16);
const URI = "https://raw.githubusercontent.com/vendrell46/concordium-spend-guard/0123456789abcdef0123456789abcdef01234567/concordium/agents/buyer.json";

function world(): World {
  return {
    network: "ccd:4221332d34e1694168c2a0c0b3fd0f27",
    roles: { ...ROLES },
    registry: "<12802,0>",
    moduleRef: "74272289ac2ae85e347c20889919f7f2e43876f5d1ce8e9883a43d3ec1a28b9f",
    guard: "<13159,0>",
    sellerAgent: "1491",
    txs: [],
  };
}

const CONFIG: GuardConfig = {
  owner: ROLES.owner,
  agent: ROLES.agent,
  approver: ROLES.owner,
  registry: { index: 12802n, subindex: 0n },
  perPaymentMax: 5_000_000n,
  dailyMax: 20_000_000n,
  approvalAbove: 1_000_000n,
  paused: false,
  nextRequestId: 8n,
  pendingCount: 0n,
  windowSpent: 0n,
};

interface Fake {
  chain: BuyerChain;
  sent: string[];
  entries: Map<bigint, AgentEntry>;
  guards: Map<string, GuardConfig>;
  /** The registry takes `setAgentURI` and changes nothing. */
  ignoreSet: boolean;
  nextAgent: bigint;
}

function fake(genesis = TESTNET_GENESIS): Fake {
  const f: Fake = {
    sent: [],
    entries: new Map(),
    guards: new Map([["<13159,0>", { ...CONFIG }]]),
    ignoreSet: false,
    nextAgent: 1500n,
    chain: undefined as unknown as BuyerChain,
  };
  let n = 0;
  const hash = (what: string) => {
    f.sent.push(what);
    n += 1;
    return n.toString(16).padStart(64, "0");
  };
  f.chain = {
    genesisHex: async () => genesis,
    entry: async (_r, id) => {
      const e = f.entries.get(id);
      return e === undefined ? null : structuredClone(e);
    },
    guardConfig: async (g: GuardAddress) => f.guards.get(`<${g.index},${g.subindex}>`) ?? null,
    async register(_r, name) {
      const h = hash(`register ${name}`);
      const id = f.nextAgent++;
      f.entries.set(id, {
        tokenId: id,
        owner: ROLES.owner,
        agentUri: null,
        metadataHash: null,
        externalKey: null,
        wallet: ROLES.owner,
        status: "Active",
        registeredAtMs: 1_764_300_000_000n,
        revokedAtMs: null,
        revocationReason: null,
        metadata: [{ key: "name", value: Buffer.from(name) }],
      });
      return { hash: h, id };
    },
    async setAgentUri(_r, id, uri, h) {
      const tx = hash(`setAgentUri ${id}`);
      const e = f.entries.get(id);
      assert.ok(e);
      if (!f.ignoreSet) {
        e.agentUri = uri;
        e.metadataHash = Uint8Array.from(h);
      }
      return tx;
    },
  };
  return f;
}

async function register(f: Fake, w: World, roles = ROLES) {
  const saves: World[] = [];
  const logs: string[] = [];
  const out = await registerBuyer({ chain: f.chain, roles, world: w, save: async (x) => void saves.push(structuredClone(x)), log: (l) => logs.push(l) });
  return { world: out, saves, logs };
}

async function anchor(f: Fake, w: World, uri = URI, bytes?: Uint8Array) {
  const saves: World[] = [];
  const logs: string[] = [];
  const out = await anchorBuyerCard(
    { chain: f.chain, roles: ROLES, world: w, save: async (x) => void saves.push(structuredClone(x)), log: (l) => logs.push(l) },
    uri,
    bytes ?? cardBytes(buyerInput(w)),
  );
  return { world: out, saves, logs };
}

test("the owner registers the buyer once, and a second run sends nothing", async () => {
  const f = fake();
  const w = world();
  const first = await register(f, w);
  assert.deepEqual(f.sent, [`register ${BUYER.name}`]);
  assert.equal(first.world.buyerAgent, "1500");
  assert.deepEqual(first.world.txs.map((t) => t.step), ["register the buyer as agent 1500"]);
  assert.equal(first.saves.length, 1);
  assert.equal(first.saves[0].buyerAgent, "1500", "saved as soon as it's sent");
  const second = await register(f, first.world);
  assert.deepEqual(f.sent, [`register ${BUYER.name}`]);
  assert.equal(second.saves.length, 0);
  assert.match(second.logs.at(-1) ?? "", /ready: buyer agent 1500/);
});

test("registering stops before sending off testnet, without a guard, or for another world", async () => {
  await assert.rejects(register(fake(MAINNET_GENESIS), world()), /not testnet/);
  const otherNet = { ...world(), network: "ccd:9dd9ca4d19e9393877d2c44b70f89acb" };
  await assert.rejects(register(fake(), otherNet), /saved world is for/);
  await assert.rejects(register(fake(), { ...world(), guard: null }), /no guard yet/);
  for (const n of ["owner", "agent", "sponsor", "seller"] as const) {
    const f = fake();
    await assert.rejects(register(f, world(), { ...ROLES, [n]: ROLES.sponsor === ROLES[n] ? ROLES.owner : ROLES.sponsor }), new RegExp(`saved world's ${n}`));
    assert.deepEqual(f.sent, []);
  }
  await assert.rejects(register(fake(), { ...world(), buyerAgent: "01500" }), /not a token id/);
  await assert.rejects(register(fake(), { ...world(), buyerAgent: (2n ** 64n).toString() }), /not a token id/);
});

test("the buyer's entry must be the owner's, active, with the owner's wallet", async () => {
  const cases: [string, Partial<AgentEntry>, RegExp][] = [
    ["revoked", { status: "Revoked" }, /revoked/],
    ["another owner", { owner: ROLES.seller }, /its owner is/],
    ["no wallet", { wallet: null }, /no wallet/],
    ["the agent's wallet", { wallet: ROLES.agent }, /its wallet is 3WKk/],
  ];
  for (const [what, over, why] of cases) {
    const f = fake();
    const w = (await register(f, world())).world;
    f.entries.set(1500n, { ...(f.entries.get(1500n) as AgentEntry), ...over });
    await assert.rejects(register(f, w), why, what);
  }
  const f = fake();
  await assert.rejects(register(f, { ...world(), buyerAgent: "1777" }), /doesn't know it/);
  assert.deepEqual(f.sent, []);
  assert.equal(buyerMismatch(null, ROLES.owner), "the registry doesn't know it");
});

test("the buyer can't be the seller's agent", async () => {
  const f = fake();
  f.nextAgent = 1491n;
  await assert.rejects(register(f, world()), /both agent 1491/);
});

test("the card is anchored once, the badge read back, and a second run sends nothing", async () => {
  const f = fake();
  const w = (await register(f, world())).world;
  const bytes = cardBytes(buyerInput(w));
  const first = await anchor(f, w);
  assert.deepEqual(f.sent, [`register ${BUYER.name}`, "setAgentUri 1500"]);
  const e = f.entries.get(1500n);
  assert.equal(e?.agentUri, URI);
  assert.deepEqual(e?.metadataHash, cardHash(bytes));
  assert.deepEqual(first.world.buyerCard, { uri: URI, sha256: Buffer.from(cardHash(bytes)).toString("hex") });
  assert.deepEqual(first.world.txs.map((t) => t.step), ["register the buyer as agent 1500", "anchor the buyer's card"]);
  assert.equal(first.saves[0].txs.length, 2, "saved as soon as it's sent");
  assert.deepEqual(first.saves.at(-1)?.buyerCard, first.world.buyerCard, "and saved with the card");
  const second = await anchor(f, first.world);
  assert.equal(f.sent.length, 2);
  assert.match(second.logs[0], /already anchored/);
});

test("a new URI, or the same URI with another hash, is anchored again", async () => {
  const f = fake();
  const w = (await anchor(f, (await register(f, world())).world)).world;
  await anchor(f, w, `${URI}?v=2`);
  assert.equal(f.sent.length, 3);
  (f.entries.get(1500n) as AgentEntry).metadataHash = new Uint8Array(32);
  await anchor(f, w, `${URI}?v=2`);
  assert.equal(f.sent.length, 4);
});

test("only this world's card can be anchored", async () => {
  const f = fake();
  const w = (await register(f, world())).world;
  const good = Buffer.from(cardBytes(buyerInput(w)));
  const variants: [string, Uint8Array][] = [
    ["a trailing newline", Buffer.concat([good, Buffer.from("\n")])],
    ["pretty-printed", Buffer.from(JSON.stringify(JSON.parse(good.toString()), null, 2))],
    ["another agent's", cardBytes({ ...buyerInput(w), agentId: 1501n })],
    ["another guard's", cardBytes({ ...buyerInput(w), guard: { index: 13160n, subindex: 0n } })],
    ["empty", new Uint8Array()],
  ];
  for (const [what, bytes] of variants) {
    await assert.rejects(anchor(f, w, URI, bytes), /isn't this world's card/, what);
  }
  assert.deepEqual(f.sent, [`register ${BUYER.name}`]);
  await assert.rejects(anchor(f, world()), /no buyer agent yet/);
});

test("the URI must be https, printable, without credentials, and bounded", async () => {
  const f = fake();
  const w = (await register(f, world())).world;
  const bad = [
    "http://example.org/card.json",
    "https://",
    "https://example.org/a card.json",
    "https://example.org/card.json\n",
    "https://example.org/café.json",
    "https://user:pass@example.org/card.json",
    "https://user@example.org/card.json",
    "HTTPS://example.org/card.json",
    "ipfs://bafy",
    `https://example.org/${"a".repeat(URI_MAX)}`,
    `https://example.org/${"a".repeat(URI_MAX - 19)}`,
    "https://:pass@example.org/card.json",
    "https://example.org",
    "https://EXAMPLE.org/card.json",
    "https://example.org/a/../card.json",
    "https://example.org:443/card.json",
    "https://example.org\\card.json",
    "https://example.org/c\u0000rd.json",
    "https://exa mple.org/card.json",
  ];
  for (const uri of bad) {
    await assert.rejects(anchor(f, w, uri), /must be https/, JSON.stringify(uri));
    assert.equal(anchorableUri(uri), false, JSON.stringify(uri));
  }
  const longest = `https://example.org/${"a".repeat(URI_MAX - 20)}`;
  assert.equal(longest.length, URI_MAX);
  await anchor(f, w, longest);
  await anchor(f, w, "https://example.org/a@b/card.json");
  await anchor(f, w, "https://example.org/card.json?x@y");
  assert.equal(f.sent.length, 4, "an @ in the path or the query is not a credential");
  assert.equal(anchorableUri(URI), true);
});

test("anchoring stops when the entry isn't the buyer's before, or doesn't hold the card after", async () => {
  {
    const f = fake();
    const w = (await register(f, world())).world;
    (f.entries.get(1500n) as AgentEntry).owner = ROLES.seller;
    await assert.rejects(anchor(f, w), /its owner is/);
    assert.equal(f.sent.length, 1);
  }
  {
    const f = fake();
    const w = (await register(f, world())).world;
    f.ignoreSet = true;
    const saves: World[] = [];
    await assert.rejects(
      anchorBuyerCard({ chain: f.chain, roles: ROLES, world: w, save: async (x) => void saves.push(structuredClone(x)), log: () => {} }, URI, cardBytes(buyerInput(w))),
      /entry doesn't hold/,
    );
    assert.equal(saves.length, 1, "the transaction is saved even when the entry didn't change");
    assert.equal(saves[0].buyerCard, undefined);
  }
  {
    const f = fake();
    const w = (await register(f, world())).world;
    const real = f.chain.entry;
    let reads = 0;
    f.chain.entry = async (r, id) => {
      const e = await real(r, id);
      reads += 1;
      if (reads === 2 && e !== null) e.status = "Revoked";
      return e;
    };
    await assert.rejects(anchor(f, w), /badge doesn't hold: the entry is revoked/);
  }
});

test("anchoring stops when the guard doesn't back the card", async () => {
  for (const [what, change, why] of [
    ["no guard", (f: Fake) => f.guards.clear(), /no guard at/],
    ["another owner", (f: Fake) => ((f.guards.get("<13159,0>") as GuardConfig).owner = ROLES.seller), /guard's owner/],
    ["another agent", (f: Fake) => ((f.guards.get("<13159,0>") as GuardConfig).agent = ROLES.sponsor), /guard's agent/],
  ] as const) {
    const f = fake();
    const w = (await register(f, world())).world;
    change(f);
    await assert.rejects(anchor(f, w), why, what);
    assert.equal(w.buyerCard, undefined, what);
  }
});

test("anchoring stops off testnet before reading anything", async () => {
  const f = fake();
  const w = (await register(f, world())).world;
  const g = fake(MAINNET_GENESIS);
  g.entries = f.entries;
  await assert.rejects(anchor(g, w), /not testnet/);
  assert.deepEqual(g.sent, []);
});

test("the committed card is the testnet world's buyer card, byte for byte", () => {
  const dir = new URL("../../concordium/", import.meta.url);
  const w = JSON.parse(readFileSync(new URL("testnet.json", dir), "utf8")) as World;
  const bytes = readFileSync(new URL("agents/buyer.json", dir));
  assert.equal(w.buyerAgent, "1552");
  assert.deepEqual(bytes, Buffer.from(cardBytes(buyerInput(w))), "write it again with `ccd-testnet.ts card`, then anchor it");
  const sha = createHash("sha256").update(bytes).digest("hex");
  assert.equal(w.buyerCard?.sha256, sha, "the anchored hash is this file's");
  assert.match(w.buyerCard?.uri ?? "", /^https:\/\/raw\.githubusercontent\.com\/vendrell46\/concordium-spend-guard\/[0-9a-f]{40}\/concordium\/agents\/buyer\.json$/);
});

test("agent 1552's real testnet entry backs the committed card", () => {
  const dir = new URL("../../concordium/", import.meta.url);
  const w = JSON.parse(readFileSync(new URL("testnet.json", dir), "utf8")) as World;
  const bytes = readFileSync(new URL("agents/buyer.json", dir));
  const line = readFileSync(new URL("vectors/agentof-testnet.txt", dir), "utf8")
    .split("\n")
    .find((l) => l.startsWith("1552 "));
  assert.ok(line);
  const entry = parseAgentOf(Buffer.from(line.slice(5), "hex"));
  assert.equal(buyerMismatch(entry, ROLES.owner), null);
  assert.equal(entry?.agentUri, w.buyerCard?.uri);
  const want = { network: w.network, registry: { index: 12802n, subindex: 0n }, agentId: 1552n };
  const { problems, badge } = checkBadge(entry, bytes, want);
  assert.deepEqual(problems, []);
  assert.ok(badge && entry);
  assert.equal(guardClaimMismatch(badge, entry, w.network, { index: 13159n, subindex: 0n }, CONFIG), null);
  // The same entry doesn't back another agent's card, or a card one byte off.
  assert.notDeepEqual(checkBadge(entry, Buffer.concat([bytes, Buffer.from(" ")]), want).problems, []);
  assert.notDeepEqual(checkBadge(entry, bytes, { ...want, agentId: 1491n }).problems, []);
});

test("the committed seller card is the testnet world's, byte for byte, and lists csg-seller's default URL", () => {
  const dir = new URL("../../concordium/", import.meta.url);
  const w = JSON.parse(readFileSync(new URL("testnet.json", dir), "utf8")) as World;
  const bytes = readFileSync(new URL("agents/seller.json", dir));
  assert.equal(w.sellerAgent, "1491");
  assert.deepEqual(bytes, Buffer.from(sellerCardBytes(sellerInput(w))), "write it again with `ccd-testnet.ts seller-card`, then anchor it");
  const card = JSON.parse(bytes.toString("utf8"));
  assert.equal(SELLER_URL, "http://127.0.0.1:8403");
  assert.deepEqual(cardOrigins(card), [SELLER_URL]);
  assert.deepEqual(card.registrations, [{ agentId: 1491, agentRegistry: "ccd:4221332d34e1694168c2a0c0b3fd0f27:12802.0" }]);
  // The seller registered itself, so its account owns the entry.
  const entry: AgentEntry = {
    tokenId: 1491n, owner: w.roles.seller, agentUri: "https://example.test/seller.json", metadataHash: cardHash(bytes),
    externalKey: null, wallet: w.roles.seller, status: "Active", registeredAtMs: 1n, revokedAtMs: null, revocationReason: null, metadata: [],
  };
  assert.deepEqual(checkBadge(entry, bytes, { network: w.network, registry: { index: 12802n, subindex: 0n }, agentId: 1491n }).problems, []);
  assert.notDeepEqual(checkBadge({ ...entry, owner: w.roles.owner }, bytes, { network: w.network, registry: { index: 12802n, subindex: 0n }, agentId: 1491n }).problems, []);
  assert.throws(() => sellerInput({ ...w, sellerAgent: null }), /no seller agent yet/);
  // Anchored on 3 Dec at the commit that added it.
  assert.equal(w.sellerCard?.sha256, createHash("sha256").update(bytes).digest("hex"), "the anchored hash is this file's");
  assert.match(w.sellerCard?.uri ?? "", /^https:\/\/raw\.githubusercontent\.com\/vendrell46\/concordium-spend-guard\/[0-9a-f]{40}\/concordium\/agents\/seller\.json$/);
});

test("the seller's card is anchored from its own entry, read back as a buyer checks it, and once", async () => {
  const f = fake();
  const sellerUri = URI.replace("buyer.json", "seller.json");
  const seller1491 = {
    tokenId: 1491n, owner: ROLES.seller, agentUri: null, metadataHash: null, externalKey: null, wallet: ROLES.seller,
    status: "Active" as const, registeredAtMs: 1n, revokedAtMs: null, revocationReason: null, metadata: [],
  };
  f.entries.set(1491n, structuredClone(seller1491));
  const w = world();
  const saved: World[] = [];
  const deps = { chain: f.chain, roles: ROLES, world: w, save: async (x: World) => void saved.push(structuredClone(x)), log: () => {} };
  const bytes = sellerCardBytes(sellerInput(w));
  const out = await anchorSellerCard(deps, sellerUri, bytes);
  assert.deepEqual(f.sent, ["setAgentUri 1491"]);
  assert.deepEqual(out.sellerCard, { uri: sellerUri, sha256: Buffer.from(cardHash(bytes)).toString("hex") });
  assert.deepEqual(out.txs.map((t) => t.step), ["anchor the seller's card"]);
  assert.ok(saved.length >= 2, "saved after sending and after checking");
  // A second run sends nothing.
  await anchorSellerCard(deps, sellerUri, bytes);
  assert.deepEqual(f.sent, ["setAgentUri 1491"]);
  // The same URI with another hash, or another URI with this hash, is anchored again.
  f.entries.get(1491n)!.metadataHash = new Uint8Array(32);
  await anchorSellerCard(deps, sellerUri, bytes);
  assert.deepEqual(f.sent, ["setAgentUri 1491", "setAgentUri 1491"]);
  await anchorSellerCard(deps, `${sellerUri}?v=2`, bytes);
  assert.deepEqual(f.sent, ["setAgentUri 1491", "setAgentUri 1491", "setAgentUri 1491"]);
  assert.equal(f.entries.get(1491n)!.agentUri, `${sellerUri}?v=2`);

  // Refused before sending: another file, a URI we don't anchor, an entry
  // that isn't the seller's own.
  const g = fake();
  g.entries.set(1491n, structuredClone(seller1491));
  const gd = { ...deps, chain: g.chain, world: world() };
  await assert.rejects(anchorSellerCard(gd, sellerUri, Buffer.concat([bytes, Buffer.from(" ")])), /isn't this world's seller card/);
  await assert.rejects(anchorSellerCard(gd, "http://example.test/seller.json", bytes), /must be https/);
  g.entries.set(1491n, { ...structuredClone(seller1491), owner: ROLES.owner });
  await assert.rejects(anchorSellerCard(gd, sellerUri, bytes), /the seller's agent 1491: its owner is 3Zzd/);
  g.entries.set(1491n, { ...structuredClone(seller1491), status: "Revoked" });
  await assert.rejects(anchorSellerCard(gd, sellerUri, bytes), /the seller's agent 1491: it is revoked/);
  assert.deepEqual(g.sent, []);
  // Sent, but not read back.
  g.entries.set(1491n, structuredClone(seller1491));
  g.ignoreSet = true;
  await assert.rejects(anchorSellerCard(gd, sellerUri, bytes), /doesn't hold .* and the card's hash after anchoring/);
  assert.deepEqual(g.sent, ["setAgentUri 1491"]);
  // Off testnet, nothing is read or sent.
  const m = fake(MAINNET_GENESIS);
  await assert.rejects(anchorSellerCard({ ...deps, chain: m.chain, world: world() }, sellerUri, bytes), /not testnet/);
  assert.deepEqual(m.sent, []);
});
