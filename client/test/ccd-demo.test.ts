import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { type World, FACILITATOR_URL, SELLER_URL, TESTNET_NODE, USAGE, childEnv, demoPlan, roleKey, settleToken } from "../deploy/ccd-demo.ts";

const WORLD = JSON.parse(readFileSync(new URL("../../concordium/testnet.json", import.meta.url), "utf8")) as World;
const DIRS = { roles: "/r", state: "/r/demo" };
const plan = (...argv: string[]) => demoPlan(argv, WORLD, DIRS, TESTNET_NODE);
const KEY = "ab".repeat(32);

test("ccd demo: each process gets its own settings, and at most its own role's key", () => {
  const f = plan("facilitator");
  assert.equal(f.script, "bin/csg-facilitator.ts");
  assert.deepEqual(f.env, { CSG_NODE: TESTNET_NODE, CSG_GUARD: "<13159,0>", CSG_SPONSOR: WORLD.roles.sponsor, CSG_SETTLED_FILE: "/r/demo/settled.txt" });
  assert.deepEqual(f.key, { role: "sponsor", variable: "CSG_SPONSOR_KEY" });
  assert.equal(f.settleToken, true);

  const s = plan("seller");
  assert.equal(s.script, "bin/csg-seller.ts");
  assert.equal(s.key, null, "the seller signs nothing");
  assert.equal(s.settleToken, true);
  assert.equal(s.env.CSG_SELLER_AGENT, "1491");
  assert.equal(s.env.CSG_SELLER_URL, SELLER_URL);
  assert.equal(s.env.CSG_FACILITATOR_URL, FACILITATOR_URL);
  assert.equal(s.env.CSG_SPONSOR, WORLD.roles.sponsor);
  assert.equal(s.env.CSG_PRICE_MICROCCD, undefined);
  assert.equal(plan("seller", "2000000").env.CSG_PRICE_MICROCCD, "2000000");

  const b = plan("buy", "http://127.0.0.1:8403/report");
  assert.equal(b.script, "deploy/x402-buy.ts");
  assert.deepEqual(b.args, ["http://127.0.0.1:8403/report"]);
  assert.deepEqual(b.key, { role: "agent", variable: "CSG_AGENT_KEY" });
  assert.equal(b.settleToken, false, "the agent never holds the settle token");
  assert.equal(b.env.CSG_AGENT, WORLD.roles.agent);
  assert.equal(b.env.CSG_BUYER_AGENT, "1552");
  const claim = plan("buy", "http://127.0.0.1:8403/report", "f".repeat(64));
  assert.deepEqual(claim.args, ["http://127.0.0.1:8403/report", "f".repeat(64)]);

  const a = plan("approve", "7");
  assert.equal(a.script, "bin/csg-approve.ts");
  assert.equal(a.key, null, "csg-approve reads its key from its file itself");
  assert.equal(a.settleToken, false);
  assert.deepEqual(a.env, { XDG_CONFIG_HOME: "/r/demo/config" });
  assert.deepEqual(a.approverConfig, { guard: "<13159,0>", approver: WORLD.roles.owner, node: TESTNET_NODE, key_file: "/r/owner.json" });
  assert.deepEqual(plan("approve", "list").args, ["list"]);
  assert.deepEqual(plan("approve", "reject", "9").args, ["reject", "9"]);

  const l = plan("look-alike", "8405", "own");
  assert.deepEqual([l.script, l.args, l.env, l.key, l.settleToken], ["deploy/look-alike.ts", ["8405", SELLER_URL, "own"], {}, null, false]);

  const r = plan("record", "--md");
  assert.deepEqual([r.script, r.args, r.env, r.key], ["bin/csg-record.ts", ["--md"], { CSG_NODE: TESTNET_NODE, CSG_GUARD: "<13159,0>" }, null]);
});

test("ccd demo: anything but the forms in its usage is refused", () => {
  for (const argv of [
    [],
    ["facilitator", "x"],
    ["seller", "0"],
    ["seller", "1.5"],
    ["seller", "1", "2"],
    ["look-alike", "8404"],
    ["look-alike", "8404", "steal"],
    ["look-alike", "port", "pass"],
    ["buy"],
    ["buy", "file:///etc/passwd"],
    ["buy", "http://127.0.0.1:8403/report", "not-a-hash"],
    ["approve"],
    ["approve", "-1"],
    ["approve", "01"],
    ["approve", "approve", "7"],
    ["approve", "reject"],
    ["approve", "reject", "x"],
    ["record", "--json"],
    ["sponsor"],
  ]) {
    assert.throws(() => plan(...argv), (e: Error) => e.message === USAGE, argv.join(" "));
  }
});

test("ccd demo: a role's key file must be its owner's alone, and for the world's address", () => {
  const address = WORLD.roles.agent;
  const file = JSON.stringify({ address, credNumber: 0, role: "agent", signKey: KEY });
  assert.equal(roleKey(file, 0o100600, address, "agent"), KEY);
  assert.throws(() => roleKey(file, 0o100644, address, "agent"), /agent\.json is readable by others \(mode 644\)/);
  assert.throws(() => roleKey(file, 0o100640, address, "agent"), /readable by others/);
  const other = (() => {
    try {
      roleKey(file, 0o100600, WORLD.roles.sponsor, "sponsor");
    } catch (e) {
      return (e as Error).message;
    }
    return "";
  })();
  assert.match(other, /sponsor\.json is for 3WKk.*, and testnet\.json's sponsor is 3AUw/);
  assert.ok(!other.includes(KEY), "the error doesn't quote the key");
  assert.throws(() => roleKey("{", 0o100600, address, "agent"), /agent\.json is not JSON/);
  assert.throws(() => roleKey(JSON.stringify({ address, signKey: KEY.toUpperCase() }), 0o100600, address, "agent"), /64 lowercase hex/);
});

test("ccd demo: the child's environment holds nothing of the launcher's", () => {
  process.env.CSG_DEMO_TEST_SECRET = "leak";
  try {
    const env = childEnv(plan("buy", "http://127.0.0.1:8403/report"), "/r/demo", { CSG_AGENT_KEY: KEY });
    assert.deepEqual(Object.keys(env).sort(), [
      "CSG_AGENT",
      "CSG_AGENT_KEY",
      "CSG_BUYER_AGENT",
      "CSG_BUYER_CARD",
      "CSG_FACILITATOR_URL",
      "CSG_GUARD",
      "CSG_NODE",
      "CSG_SPONSOR",
      "HOME",
      "PATH",
      "TMPDIR",
    ]);
    assert.equal(env.HOME, "/r/demo/home");
    assert.ok(!Object.values(env).includes("leak"));
  } finally {
    delete process.env.CSG_DEMO_TEST_SECRET;
  }
});

test("ccd demo: the settle token is made once, readable by its owner only, and a damaged one stops the start", () => {
  const state = mkdtempSync(join(tmpdir(), "ccd-demo-"));
  try {
    const first = settleToken(state);
    assert.match(first, /^[0-9a-f]{64}$/);
    assert.equal(settleToken(state), first, "the second process reads the first one's token");
    assert.equal(statSync(join(state, "settle-token")).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(state), ["settle-token"], "no file of a process's own is left");
    chmodSync(join(state, "settle-token"), 0o644);
    assert.throws(() => settleToken(state), /others can read it/);
    writeFileSync(join(state, "settle-token"), "short", { mode: 0o600 });
    chmodSync(join(state, "settle-token"), 0o600);
    assert.throws(() => settleToken(state), /is not the demo's settle token/);
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});
