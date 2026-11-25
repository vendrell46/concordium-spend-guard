// The testnet deploy's steps against a chain kept in memory: what a fresh
// run sends, that a second run sends nothing, that a run which stopped
// half-way finishes without repeating itself, and every case where it must
// stop before sending. The addresses are the demo's public testnet accounts;
// no node, no key.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { AccountAddress } from "@concordium/web-sdk";

import {
  DEMO_PLAN,
  type DeployChain,
  type DeployedGuard,
  GUARD_INIT_NAME,
  type RegistryAgent,
  type Roles,
  type World,
  addressText,
  checkRoles,
  deployWorld,
  guardMismatch,
  moduleRef,
  parseAddress,
  sellerMismatch,
} from "../src/ccd-deploy.ts";
import type { GuardAddress } from "../src/ccd-node.ts";

const ROLES: Roles = {
  owner: "3Zzd2HYNqcTLY5JyQEtNNSvDShsK2fqGz9oQSHGPp9wUBKjzKM",
  agent: "3WKk8aPVRYFPx4DWgffRzcYGsQmZRH9jCsYcNdUHnsZGaVAmMb",
  sponsor: "3AUwX4pjUj7e35KxGypzVc3wkFnTx4nhE1s4ewo5DAGhhpMjYW",
  seller: "38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj",
};
const TESTNET_GENESIS = "4221332d34e1694168c2a0c0b3fd0f27" + "ab".repeat(16);
const MAINNET_GENESIS = "9dd9ca4d19e9393877d2c44b70f89acb" + "cd".repeat(16);
const CCD = 1_000_000n;

/** The same account under another of its addresses (the last 3 bytes). */
function alias(address: string, last = 7): string {
  const bytes = Buffer.from(AccountAddress.fromBase58(address).decodedAddress);
  bytes[31] ^= last;
  return AccountAddress.toBase58(AccountAddress.fromBuffer(bytes));
}

function module(wasm = Buffer.from("0061736d01000000", "hex")): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(1, 0);
  head.writeUInt32BE(wasm.length, 4);
  return Buffer.concat([head, wasm]);
}
const SOURCE = module();
const REF = createHash("sha256").update(SOURCE).digest("hex");

interface Fake {
  chain: DeployChain;
  sent: string[];
  balances: Map<string, bigint>;
  guards: Map<string, DeployedGuard>;
  agents: Map<bigint, RegistryAgent>;
  modules: Set<string>;
  /** Each send consults this first; throwing stops the deploy there. */
  failOn: Set<string>;
}

function fake(genesis = TESTNET_GENESIS): Fake {
  const balances = new Map<string, bigint>([
    [ROLES.owner, 20_000n * CCD],
    [ROLES.agent, 0n],
    [ROLES.sponsor, 0n],
    [ROLES.seller, 0n],
  ]);
  const guards = new Map<string, DeployedGuard>();
  const agents = new Map<bigint, RegistryAgent>();
  const modules = new Set<string>();
  const failOn = new Set<string>();
  const sent: string[] = [];
  let nextIndex = 20_000n;
  let nextAgent = 1491n;
  let n = 0;
  const hash = (what: string) => {
    if (failOn.has(what)) throw new Error(`${what} failed`);
    sent.push(what);
    n += 1;
    return n.toString(16).padStart(64, "0");
  };
  const chain: DeployChain = {
    genesisHex: async () => genesis,
    balance: async (a) => balances.get(a) ?? null,
    moduleDeployed: async (ref) => modules.has(ref),
    guard: async (a) => guards.get(addressText(a)) ?? null,
    agentOf: async (_r, id) => agents.get(id) ?? null,
    async transfer(to, amount) {
      const h = hash(`transfer ${to}`);
      balances.set(to, (balances.get(to) ?? 0n) + amount);
      return h;
    },
    async deployModule(source) {
      const h = hash("deployModule");
      modules.add(createHash("sha256").update(source).digest("hex"));
      return h;
    },
    async initGuard(ref, roles, plan) {
      const h = hash("initGuard");
      const address: GuardAddress = { index: nextIndex++, subindex: 0n };
      guards.set(addressText(address), {
        config: {
          owner: roles.owner,
          agent: roles.agent,
          approver: roles.owner,
          registry: plan.registry,
          perPaymentMax: plan.policy.perPaymentMax,
          dailyMax: plan.policy.dailyMax,
          approvalAbove: plan.policy.approvalAbove,
          paused: false,
          nextRequestId: 0n,
          pendingCount: 0n,
          windowSpent: 0n,
        },
        balance: 0n,
        moduleRef: ref,
        initName: GUARD_INIT_NAME,
      });
      return { hash: h, address };
    },
    async deposit(guard, amount) {
      const h = hash("deposit");
      const g = guards.get(addressText(guard));
      assert.ok(g);
      g.balance += amount;
      return h;
    },
    async register() {
      const h = hash("register");
      const id = nextAgent++;
      agents.set(id, { active: true, wallet: ROLES.seller });
      return { hash: h, id };
    },
  };
  return { chain, sent, balances, guards, agents, modules, failOn };
}

async function run(f: Fake, world: World | null = null, roles = ROLES) {
  const saves: World[] = [];
  const logs: string[] = [];
  const out = await deployWorld({
    chain: f.chain,
    roles,
    plan: DEMO_PLAN,
    source: SOURCE,
    world,
    save: async (w) => {
      saves.push(structuredClone(w));
    },
    log: (l) => logs.push(l),
  });
  return { world: out, saves, logs };
}

test("a fresh run funds, deploys, creates, funds the guard and registers the seller, in that order", async () => {
  const f = fake();
  const { world, saves } = await run(f);
  assert.deepEqual(f.sent, [
    `transfer ${ROLES.sponsor}`,
    `transfer ${ROLES.seller}`,
    "deployModule",
    "initGuard",
    "deposit",
    "register",
  ]);
  assert.equal(f.balances.get(ROLES.sponsor), DEMO_PLAN.sponsor.fill);
  assert.equal(f.balances.get(ROLES.seller), DEMO_PLAN.seller.fill);
  assert.equal(f.guards.get("<20000,0>")?.balance, DEMO_PLAN.guard.fill);
  assert.equal(world.network, "ccd:4221332d34e1694168c2a0c0b3fd0f27");
  assert.equal(world.moduleRef, REF);
  assert.equal(world.guard, "<20000,0>");
  assert.equal(world.sellerAgent, "1491");
  assert.equal(world.registry, "<12802,0>");
  assert.deepEqual(
    world.txs.map((t) => t.step),
    [
      "fund the sponsor",
      "fund the seller",
      "deploy the module",
      "create the guard <20000,0>",
      "fund the guard",
      "register the seller as agent 1491",
    ],
  );
  // Saved after every send, the guard's address before anything else is sent.
  const afterInit = saves.find((s) => s.guard !== null);
  assert.ok(afterInit);
  assert.equal(afterInit.sellerAgent, null);
  assert.deepEqual(saves.at(-1), world);
});

test("a second run sends nothing", async () => {
  const f = fake();
  const { world } = await run(f);
  const before = f.sent.length;
  const again = await run(f, structuredClone(world));
  assert.equal(f.sent.length, before);
  assert.deepEqual(again.world, world);
  assert.match(again.logs.at(-1) ?? "", /^ready: guard <20000,0>/);
});

test("a run that stopped after creating the guard finishes without creating another", async () => {
  const f = fake();
  f.failOn.add("register");
  const saves: World[] = [];
  await assert.rejects(
    deployWorld({
      chain: f.chain,
      roles: ROLES,
      plan: DEMO_PLAN,
      source: SOURCE,
      world: null,
      save: async (w) => {
        saves.push(structuredClone(w));
      },
      log: () => {},
    }),
    /register failed/,
  );
  f.failOn.clear();
  const sentBefore = f.sent.length;
  const { world } = await run(f, saves.at(-1) ?? null);
  assert.deepEqual(f.sent.slice(sentBefore), ["register"]);
  assert.equal(world.guard, "<20000,0>");
  assert.equal(f.guards.size, 1);
});

test("only a balance below its floor is topped up, to the fill", async () => {
  const f = fake();
  f.balances.set(ROLES.sponsor, DEMO_PLAN.sponsor.floor);
  f.balances.set(ROLES.seller, DEMO_PLAN.seller.floor - 1n);
  await run(f);
  assert.ok(!f.sent.includes(`transfer ${ROLES.sponsor}`));
  assert.equal(f.balances.get(ROLES.sponsor), DEMO_PLAN.sponsor.floor);
  assert.equal(f.balances.get(ROLES.seller), DEMO_PLAN.seller.fill);
});

test("a guard with enough CCD isn't funded again", async () => {
  const f = fake();
  const { world } = await run(f);
  const g = f.guards.get("<20000,0>");
  assert.ok(g);
  g.balance = DEMO_PLAN.guard.floor - 1n;
  const before = f.sent.length;
  await run(f, world);
  assert.deepEqual(f.sent.slice(before), ["deposit"]);
  assert.equal(g.balance, DEMO_PLAN.guard.fill);
});

test("mainnet and unknown chains stop before anything is sent", async () => {
  for (const genesis of [MAINNET_GENESIS, "00".repeat(32)]) {
    const f = fake(genesis);
    await assert.rejects(run(f), /this is not testnet/);
    assert.deepEqual(f.sent, []);
  }
});

test("roles that are one account under two addresses stop the deploy", async () => {
  const cases: [Partial<Roles>, RegExp][] = [
    [{ agent: alias(ROLES.owner) }, /the owner and the agent are the same account/],
    [{ sponsor: alias(ROLES.agent) }, /the agent and the sponsor are the same account/],
    [{ seller: alias(ROLES.agent, 1) }, /the agent and the seller are the same account/],
    [{ seller: alias(ROLES.sponsor) }, /the sponsor and the seller are the same account/],
    [{ seller: ROLES.owner }, /the owner and the seller are the same account/],
  ];
  for (const [change, why] of cases) {
    const f = fake();
    await assert.rejects(run(f, null, { ...ROLES, ...change }), why);
    assert.deepEqual(f.sent, []);
  }
  assert.throws(() => checkRoles({ ...ROLES, seller: "not an address" }), /seller/);
});

test("an agent account that holds CCD stops the deploy before anything is sent", async () => {
  const f = fake();
  f.balances.set(ROLES.agent, 1n);
  await assert.rejects(run(f), /the agent's account holds 0\.000001 CCD/);
  assert.deepEqual(f.sent, []);
});

test("a role whose account isn't on chain stops the deploy", async () => {
  for (const n of ["owner", "agent", "sponsor", "seller"] as const) {
    const f = fake();
    f.balances.delete(ROLES[n]);
    await assert.rejects(run(f), new RegExp(`the ${n}'s account .* isn't on chain`));
    assert.deepEqual(f.sent, []);
  }
});

test("a saved world for another network, other accounts or another registry stops the deploy", async () => {
  const f = fake();
  const { world } = await run(f);
  const before = f.sent.length;
  await assert.rejects(run(f, { ...world, network: "ccd:9dd9ca4d19e9393877d2c44b70f89acb" }), /saved world is for/);
  await assert.rejects(run(f, { ...world, roles: { ...world.roles, agent: alias(ROLES.agent) } }), /saved world's agent/);
  await assert.rejects(run(f, { ...world, registry: "<1,0>" }), /saved world's registry/);
  assert.equal(f.sent.length, before);
});

test("a deployed module the chain then doesn't list stops the deploy", async () => {
  const f = fake();
  f.chain.deployModule = async () => "00".repeat(32);
  await assert.rejects(run(f), /doesn't list module/);
  assert.equal(f.guards.size, 0);
});

test("a saved guard on another module, or that isn't there, stops the deploy", async () => {
  const f = fake();
  const { world } = await run(f);
  await assert.rejects(run(f, { ...world, moduleRef: "ff".repeat(32) }), /runs module f{64}, not/);
  await assert.rejects(run(f, { ...world, guard: "<1,0>" }), /there's no contract at <1,0>/);
});

test("a guard that isn't this world's stops the deploy, and a paused one is reported", async () => {
  const f = fake();
  const { world } = await run(f);
  const g = f.guards.get("<20000,0>");
  assert.ok(g);
  const good = structuredClone(g);
  const bad: [(x: DeployedGuard) => void, RegExp][] = [
    [(x) => (x.config.agent = ROLES.sponsor), /its agent is/],
    [(x) => (x.config.owner = ROLES.seller), /its owner is/],
    [(x) => (x.config.approver = ROLES.agent), /its approver is/],
    [(x) => (x.config.registry = { index: 12802n, subindex: 1n }), /its registry is <12802,1>/],
    [(x) => (x.config.registry = { index: 12801n, subindex: 0n }), /its registry is <12801,0>/],
    [(x) => (x.config.perPaymentMax += 1n), /its policy is/],
    [(x) => (x.config.dailyMax += 1n), /its policy is/],
    [(x) => (x.config.approvalAbove -= 1n), /its policy is/],
    [(x) => (x.moduleRef = "ee".repeat(32)), /its module is/],
    [(x) => (x.initName = "init_other"), /it is init_other/],
    [
      (x) => {
        x.initName = "init_CIS-8004";
        x.config = null;
      },
      /it is init_CIS-8004/,
    ],
  ];
  for (const [change, why] of bad) {
    const x = structuredClone(good);
    change(x);
    f.guards.set("<20000,0>", x);
    await assert.rejects(run(f, world), why);
  }
  const paused = structuredClone(good);
  paused.config.paused = true;
  f.guards.set("<20000,0>", paused);
  const { logs } = await run(f, world);
  assert.ok(logs.some((l) => /is paused/.test(l)));
});

test("the seller must be active in the registry at exactly its own address", async () => {
  assert.equal(sellerMismatch({ active: true, wallet: ROLES.seller }, ROLES.seller), null);
  assert.match(sellerMismatch(null, ROLES.seller) ?? "", /doesn't know it/);
  assert.match(sellerMismatch({ active: false, wallet: ROLES.seller }, ROLES.seller) ?? "", /revoked/);
  assert.match(sellerMismatch({ active: true, wallet: null }, ROLES.seller) ?? "", /no wallet/);
  // The guard pays exactly the registry's wallet: an alias would be refused.
  assert.match(sellerMismatch({ active: true, wallet: alias(ROLES.seller) }, ROLES.seller) ?? "", /its wallet is/);

  const f = fake();
  const { world } = await run(f);
  f.agents.set(1491n, { active: false, wallet: ROLES.seller });
  await assert.rejects(run(f, world), /the seller's agent 1491: it is revoked/);
  await assert.rejects(run(f, { ...world, sellerAgent: "1491x" }), /not a token id/);
  await assert.rejects(run(f, { ...world, sellerAgent: (2n ** 64n).toString() }), /not a token id/);
  // A registration that comes back for someone else's wallet is caught too.
  const g = fake();
  g.chain.register = async () => {
    g.agents.set(7n, { active: true, wallet: ROLES.owner });
    return { hash: "00".repeat(32), id: 7n };
  };
  await assert.rejects(run(g), /the seller's agent 7: its wallet is/);
});

test("the module reference is the SHA-256 of the versioned module, and malformed modules are refused", () => {
  assert.equal(moduleRef(SOURCE), REF);
  const v0 = Buffer.from(SOURCE);
  v0.writeUInt32BE(0, 0);
  assert.throws(() => moduleRef(v0), /not a version 1 module/);
  assert.throws(() => moduleRef(SOURCE.subarray(0, 7)), /not a version 1 module/);
  assert.throws(() => moduleRef(SOURCE.subarray(0, SOURCE.length - 1)), /says 8 bytes of Wasm and has 7/);
  assert.throws(() => moduleRef(module(Buffer.from("0061736e01000000", "hex"))), /doesn't start with/);
  const wrongFile = createHash("sha256").update(SOURCE.subarray(8)).digest("hex");
  assert.notEqual(moduleRef(SOURCE), wrongFile);
});

test("contract addresses read back exactly", () => {
  assert.deepEqual(parseAddress("<12802,0>", "x"), { index: 12802n, subindex: 0n });
  assert.equal(addressText({ index: 18446744073709551615n, subindex: 0n }), "<18446744073709551615,0>");
  assert.deepEqual(parseAddress("<18446744073709551615,0>", "x").index, 18446744073709551615n);
  for (const bad of ["<18446744073709551616,0>", "<01,0>", "<1, 0>", "<1,0", "1,0", "<-1,0>", "<1,0>x"]) {
    assert.throws(() => parseAddress(bad, "x"), /not a contract address/, bad);
  }
  assert.equal(
    guardMismatch(
      {
        config: {
          owner: ROLES.owner,
          agent: ROLES.agent,
          approver: ROLES.owner,
          registry: DEMO_PLAN.registry,
          perPaymentMax: DEMO_PLAN.policy.perPaymentMax,
          dailyMax: DEMO_PLAN.policy.dailyMax,
          approvalAbove: DEMO_PLAN.policy.approvalAbove,
          paused: false,
          nextRequestId: 3n,
          pendingCount: 1n,
          windowSpent: 5n,
        },
        balance: 0n,
        moduleRef: REF,
        initName: GUARD_INIT_NAME,
      },
      ROLES,
      DEMO_PLAN,
      REF,
    ),
    null,
  );
});
