// csg-approve against the guard's own vectors (concordium/vectors/
// client.json), a mock node and keys made here: what it takes from the
// command line and its config, what it shows, the dry run before and after
// the person types the request back, the transaction it signs, and how it
// reads what that transaction did. No account, no node, no funds.

import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  AccountAddress,
  CcdAmount,
  ContractAddress,
  ContractEvent,
  Energy,
  Parameter,
  ReceiveName,
  RejectReasonTag,
  SequenceNumber,
  Transaction,
  TransactionEventTag,
  TransactionExpiry,
  TransactionHash,
  TransactionKindString,
  TransactionSummaryType,
  buildBasicAccountSigner,
} from "@concordium/web-sdk";

import {
  APPROVE_ENERGY,
  type ApproveDeps,
  type ApproverConfig,
  type ApproverNode,
  approveEnd,
  commandFrom,
  configPath,
  describeHeld,
  keyFileProblem,
  listLine,
  type Payee,
  loadApproverKey,
  ownerIdentity,
  parseApproverConfig,
  parseKeyFile,
  payeeLines,
  pendingIds,
  readPayee,
  rejectEnd,
  runApprover,
} from "../src/ccd-approve.ts";
import { encodeParameter, loadSchema, payloadHash } from "../src/ccd-guard.ts";
import { type Invoked, agentEntry, grpcApproverNode, registryAgentOf } from "../src/ccd-node.ts";
import { ReturnValue as ReturnValueOf } from "@concordium/web-sdk";
import { decisionOf, decodeEvent, eventType, heldRequest } from "../src/ccd-pay.ts";
import { parseAgentOf } from "../src/ccd-registry.ts";
import type { ItemStatus } from "../src/ccd-send.ts";
import { followFinal } from "../src/ccd-send.ts";
import { transactionHash } from "../src/ccd-sign.ts";

const ALICE = "35G83kEaPTNk9DkdkbXtGyRiBvZpxAbqgYSzdLMfJLkKwHU7TE"; // 0x11 x 32
const BOB = "3Cn4s3SJMEXMTroMva4pEM5WGER1CVKtj1nk6ypKwg7AJV6JqA"; // 0x22 x 32
const APPROVER = "3LJ1gLe2K1fxnVr66YbkBijJLYGBSp3wmV8VadGzb1TzcXNtAV"; // 0x33 x 32, the "typical" view's
// The "typical" view's agent is BOB, and its owner ALICE.
const SELLER = AccountAddress.fromBuffer(Buffer.alloc(32, 0x44)).address;
const REGISTRY = { index: 12802n, subindex: 0n };
const GUARD = { index: 1n, subindex: 7n };
const TESTNET_GENESIS = "4221332d34e1694168c2a0c0b3fd0f27b0f8c2a1b8e3d4f5a6b7c8d9e0f1a2b3";
const MAINNET_GENESIS = "9dd9ca4d19e9393877d2c44b70f89acbfc0883c2243e5eeaecc0d1cd0503f478";
const EXPIRES_MS = 1_795_003_600_000;
const CHAIN_MS = EXPIRES_MS - 600_000;

interface Vector {
  case: string;
  entrypoint: string;
  json: unknown;
  hex: string;
}
const vectors = JSON.parse(readFileSync(new URL("../../concordium/vectors/client.json", import.meta.url), "utf8")) as {
  return_values: Vector[];
  events: Vector[];
};
const schema = loadSchema();
const types = eventType(schema);
const vector = (list: Vector[], entrypoint: string, c: string) => {
  const v = list.find((x) => x.entrypoint === entrypoint && x.case === c);
  assert.ok(v, `${entrypoint}: ${c}`);
  return v.hex;
};
const eventHex = (c: string) => vector(vectors.events, "event", c);

// ---- Bytes as the guard writes them, built here and checked against the
// vectors, so the tests can say any request, amount or reason. -----------

const u64 = (v: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
};
const addr = (a: string) => Buffer.from(AccountAddress.fromBase58(a).decodedAddress);
const HOLD = { AboveThreshold: 0, DailyCap: 1 };
const REFUSAL = ["Paused", "AbovePerPaymentMax", "PayToIsAgent", "PayeeNotRegistered", "PayeeRevoked"];

interface P {
  id: bigint;
  agent: bigint;
  payTo: string;
  amount: bigint;
  reference: Buffer;
  expiresMs: number;
}
const TYPICAL: P = { id: 258n, agent: 5n, payTo: BOB, amount: 1_500_000n, reference: Buffer.alloc(32, 0xab), expiresMs: EXPIRES_MS };

const payloadBytes = (p: P) =>
  Buffer.concat([u64(p.id), Buffer.from([8]), u64(p.agent), addr(p.payTo), u64(p.amount), p.reference, u64(BigInt(p.expiresMs))]);
const pendingBytes = (p: P, reason: keyof typeof HOLD, heldMs: number) =>
  Buffer.concat([Buffer.from([1]), payloadBytes(p), Buffer.from([HOLD[reason]]), u64(BigInt(heldMs))]);
const outcome = {
  refused: (id: bigint, reason: number) => Buffer.concat([Buffer.from([0]), u64(id), Buffer.from([reason])]),
  paid: (id: bigint, to: string, amount: bigint) => Buffer.concat([Buffer.from([2]), u64(id), addr(to), u64(amount)]),
  expired: (id: bigint) => Buffer.concat([Buffer.from([3]), u64(id)]),
};
const head = (tag: number, p: P) => Buffer.concat([Buffer.from([tag]), u64(p.id), Buffer.from([8]), u64(p.agent), addr(p.payTo), u64(p.amount)]);
const event = {
  refused: (p: P, reason: number) => Buffer.concat([head(0, p), Buffer.from([reason])]).toString("hex"),
  paid: (p: P, approved: boolean) => Buffer.concat([head(2, p), p.reference, Buffer.from([approved ? 1 : 0])]).toString("hex"),
  expired: (id: bigint) => Buffer.concat([Buffer.from([3]), u64(id)]).toString("hex"),
  rejected: (id: bigint, by: string) => Buffer.concat([Buffer.from([4]), u64(id), addr(by)]).toString("hex"),
};
const ids = (list: bigint[]) => {
  const n = Buffer.alloc(4);
  n.writeUInt32LE(list.length);
  return Buffer.concat([n, ...list.map(u64)]);
};
const typicalView = Buffer.from(vector(vectors.return_values, "view", "typical"), "hex");
const viewBytes = (paused = false) => {
  const b = Buffer.from(typicalView);
  b[32 * 3 + 16 + 24] = paused ? 1 : 0;
  return b;
};

// ---- Registry answers, built here and checked against testnet's ---------

interface V {
  id: bigint;
  owner: string;
  uri: string | null;
  wallet: string | null;
  registeredMs: bigint;
  revoked: { atMs: bigint; reason: string | null } | null;
  metadata: [string, Buffer][];
}
const lenPrefixed = (b: Buffer) => {
  const n = Buffer.alloc(4);
  n.writeUInt32LE(b.length);
  return Buffer.concat([n, b]);
};
const str = (text: string) => lenPrefixed(Buffer.from(text, "utf8"));
const some = (b: Buffer | null) => (b === null ? Buffer.from([0]) : Buffer.concat([Buffer.from([1]), b]));
const agentViewBytes = (v: V) => {
  const count = Buffer.alloc(4);
  count.writeUInt32LE(v.metadata.length);
  return Buffer.concat([
    Buffer.from([1, 8]),
    u64(v.id),
    addr(v.owner),
    some(v.uri === null ? null : str(v.uri)),
    Buffer.from([0, 0]), // no metadata hash, no external reference
    some(v.wallet === null ? null : addr(v.wallet)),
    Buffer.from([v.revoked === null ? 0 : 1]),
    u64(v.registeredMs),
    some(v.revoked === null ? null : u64(v.revoked.atMs)),
    some(v.revoked?.reason == null ? null : str(v.revoked.reason)),
    count,
    ...v.metadata.map(([k, value]) => Buffer.concat([str(k), lenPrefixed(value)])),
  ]);
};
const REGISTERED_MS = BigInt(Date.parse("2026-11-25T02:33:05.593Z"));
const DEMO: V = { id: 5n, owner: SELLER, uri: null, wallet: BOB, registeredMs: REGISTERED_MS, revoked: null, metadata: [["name", Buffer.from("Demo seller")]] };
const testnetAgents = new Map(
  readFileSync(new URL("../../concordium/vectors/agentof-testnet.txt", import.meta.url), "utf8")
    .split("\n")
    .filter((l) => l !== "" && !l.startsWith("#"))
    .map((l) => [l.split(" ")[0], l.split(" ")[1]] as const),
);
const entryOf = (v: V) => parseAgentOf(agentViewBytes(v))!;

test("the registry answers built here are testnet's", () => {
  const seller = "38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj";
  assert.equal(
    agentViewBytes({ id: 1491n, owner: seller, uri: null, wallet: seller, registeredMs: REGISTERED_MS, revoked: null, metadata: [["name", Buffer.from("concordium-spend-guard demo seller")]] }).toString("hex"),
    testnetAgents.get("1491"),
  );
  const a11 = parseAgentOf(Buffer.from(testnetAgents.get("11")!, "hex"))!;
  assert.ok(a11.revokedAtMs !== null);
  const rebuilt = agentViewBytes({ id: 11n, owner: a11.owner, uri: a11.agentUri, wallet: a11.wallet, registeredMs: a11.registeredAtMs, revoked: { atMs: a11.revokedAtMs, reason: a11.revocationReason }, metadata: [] });
  // 11 has a metadata hash, which the builder leaves out: compare around it.
  const real = Buffer.from(testnetAgents.get("11")!, "hex");
  const hashAt = 1 + 1 + 8 + 32 + 1 + 4 + a11.agentUri!.length;
  assert.equal(Buffer.concat([real.subarray(0, hashAt), real.subarray(hashAt + 33)]).toString("hex"), Buffer.concat([rebuilt.subarray(0, hashAt), rebuilt.subarray(hashAt + 1)]).toString("hex"));
});

test("the bytes built here are the guard's", () => {
  const above: P = { id: (1n << 53n) + 1n, agent: 256n, payTo: ALICE, amount: 1n, reference: Buffer.alloc(32), expiresMs: 1_795_003_600_123 };
  assert.equal(pendingBytes(above, "DailyCap", 1_795_000_000_000).toString("hex"), vector(vectors.return_values, "viewPending", "held, request id above 2^53"));
  assert.equal(outcome.paid(3n, BOB, 1_500_000n).toString("hex"), vector(vectors.return_values, "approve", "Paid"));
  assert.equal(outcome.expired(4n).toString("hex"), vector(vectors.return_values, "approve", "Expired"));
  assert.equal(event.refused({ ...TYPICAL, id: 1n }, REFUSAL.indexOf("PayeeRevoked")), eventHex("Refused"));
  assert.equal(event.paid(TYPICAL, true), eventHex("Paid, approved"));
  assert.equal(event.paid(TYPICAL, false), eventHex("Paid"));
  assert.equal(event.expired(4n), eventHex("Expired"));
  assert.equal(event.rejected(258n, ALICE), eventHex("Rejected"));
  assert.equal(ids([0n, 256n, (1n << 53n) + 1n]).toString("hex"), vector(vectors.return_values, "pendingIds", "three, one above 2^53"));
  assert.equal(viewBytes(false).toString("hex"), typicalView.toString("hex"));
});

// ---- The command line ------------------------------------------------------

test("only list, a request number, or reject and a request number", () => {
  assert.deepEqual(commandFrom(["list"]), { kind: "list" });
  assert.deepEqual(commandFrom(["0"]), { kind: "approve", id: 0n });
  assert.deepEqual(commandFrom(["258"]), { kind: "approve", id: 258n });
  assert.deepEqual(commandFrom(["18446744073709551615"]), { kind: "approve", id: (1n << 64n) - 1n });
  assert.deepEqual(commandFrom(["reject", "7"]), { kind: "reject", id: 7n });
  for (const bad of [[], ["3", "4"], ["-1"], ["03"], ["1e3"], [" 3"], ["0x3"], ["18446744073709551616"], ["approve", "3"], ["reject"], ["reject", "x"], ["list", "3"], ["reject", "3", "4"]]) {
    assert.throws(() => commandFrom(bad), /^Error: usage: csg-approve/, JSON.stringify(bad));
  }
});

// ---- Config and key --------------------------------------------------------

const CONFIG_JSON = { guard: "<13159,0>", approver: APPROVER, node: "grpc.testnet.concordium.com:20000", key_file: "/keys/owner.json" };

test("the config names the guard, the approver, the node and an absolute key file", () => {
  const c = parseApproverConfig(JSON.stringify(CONFIG_JSON));
  assert.deepEqual(c, {
    guard: { index: 13159n, subindex: 0n },
    approver: APPROVER,
    node: { host: "grpc.testnet.concordium.com", port: 20000, tls: true },
    keyFile: "/keys/owner.json",
  });
  assert.equal(parseApproverConfig(JSON.stringify({ ...CONFIG_JSON, node: "localhost:20000" })).node.tls, false);
  assert.equal(parseApproverConfig(JSON.stringify({ ...CONFIG_JSON, node: "localhost:20000", node_tls: true })).node.tls, true);
  assert.equal(parseApproverConfig(JSON.stringify({ ...CONFIG_JSON, node: "localhost:20000", node_tls: false })).node.tls, false);
  assert.throws(() => parseApproverConfig(JSON.stringify({ ...CONFIG_JSON, node_tls: false })), /the config's node: node_tls=0 is only for a node on this machine/);
  assert.throws(() => parseApproverConfig(JSON.stringify({ ...CONFIG_JSON, node_tls: "no" })), /node_tls must be true or false/);
  assert.throws(() => parseApproverConfig(JSON.stringify({ ...CONFIG_JSON, node: "grpc.testnet.concordium.com" })), /the config's node: node must be host:port/);
  const { key_file: _k, ...noKeyFile } = CONFIG_JSON;
  assert.equal(parseApproverConfig(JSON.stringify(noKeyFile)).keyFile, null);
  assert.throws(() => parseApproverConfig(JSON.stringify({ ...CONFIG_JSON, key_file: "" })), /the config has no key_file/);
  for (const field of ["guard", "approver", "node"]) {
    const { [field as keyof typeof CONFIG_JSON]: _, ...rest } = CONFIG_JSON;
    assert.throws(() => parseApproverConfig(JSON.stringify(rest)), new RegExp(`the config has no ${field}`));
    assert.throws(() => parseApproverConfig(JSON.stringify({ ...rest, [field]: "" })), new RegExp(`the config has no ${field}`));
  }
  assert.throws(() => parseApproverConfig(JSON.stringify({ ...CONFIG_JSON, key_file: "keys/owner.json" })), /absolute path/);
  assert.throws(() => parseApproverConfig(JSON.stringify({ ...CONFIG_JSON, guard: "13159" })), /guard must be a contract address/);
  assert.throws(() => parseApproverConfig(JSON.stringify({ ...CONFIG_JSON, approver: "alice" })), /approver/);
  assert.throws(() => parseApproverConfig("[]"), /must be a JSON object/);
  assert.throws(() => parseApproverConfig("null"), /must be a JSON object/);
});

test("the config lives under XDG_CONFIG_HOME, or ~/.config", () => {
  assert.equal(configPath({ XDG_CONFIG_HOME: "/x" }), "/x/concordium-spend-guard/approver.json");
  assert.match(configPath({}), /\/\.config\/concordium-spend-guard\/approver\.json$/);
});

const SECRET = "5e".repeat(32);

test("the key file is the approver's, exactly, and only its owner can read it", () => {
  assert.equal(keyFileProblem(0o100600), null);
  assert.equal(keyFileProblem(0o100400), null);
  assert.equal(keyFileProblem(0o100640), "readable by others (mode 640)");
  assert.equal(keyFileProblem(0o100604), "readable by others (mode 604)");
  assert.equal(parseKeyFile(JSON.stringify({ address: APPROVER, signKey: SECRET }), APPROVER), SECRET);
  const bytes = addr(APPROVER);
  bytes[31] = 0x34;
  const alias = AccountAddress.fromBuffer(bytes).address;
  for (const [file, why] of [
    [{ address: BOB, signKey: SECRET }, /is for 3Cn4s/],
    [{ address: alias, signKey: SECRET }, /not the approver/],
    [{ address: APPROVER, signKey: SECRET.toUpperCase() }, /64 lowercase hex/],
    [{ address: APPROVER, signKey: SECRET.slice(2) }, /64 lowercase hex/],
    [{ address: APPROVER }, /64 lowercase hex/],
  ] as const) {
    assert.throws(() => parseKeyFile(JSON.stringify(file), APPROVER), (e: Error) => why.test(e.message) && !e.message.includes(SECRET.slice(0, 16)));
  }
  assert.throws(() => parseKeyFile("{", APPROVER), /not JSON/);
  assert.throws(() => parseKeyFile("null", APPROVER), /JSON object/);
});

test("the key comes from CSG_APPROVER_KEY, or else from a private key file", () => {
  const files: Record<string, { mode: number; text: string }> = {
    "/ok": { mode: 0o100600, text: JSON.stringify({ address: APPROVER, signKey: SECRET }) },
    "/open": { mode: 0o100644, text: JSON.stringify({ address: APPROVER, signKey: SECRET }) },
  };
  const src = (envKey: string | undefined, keyFile: string | null) => ({
    envKey,
    keyFile,
    approver: APPROVER,
    mode: (p: string) => files[p].mode,
    read: (p: string) => files[p].text,
  });
  const other = "7a".repeat(32);
  assert.equal(loadApproverKey(src(other, "/ok")), other);
  assert.equal(loadApproverKey(src(undefined, "/ok")), SECRET);
  assert.equal(loadApproverKey(src("", "/ok")), SECRET);
  assert.throws(() => loadApproverKey(src(undefined, "/open")), /\/open is readable by others \(mode 644\)/);
  assert.throws(() => loadApproverKey(src(undefined, null)), /no key: set CSG_APPROVER_KEY, or key_file/);
  for (const bad of [other.toUpperCase(), other.slice(1), `${other}0`]) {
    assert.throws(() => loadApproverKey(src(bad, "/ok")), (e: Error) => /CSG_APPROVER_KEY must be/.test(e.message) && !e.message.includes(bad.slice(0, 16)));
  }
});

// ---- Views and what is shown -----------------------------------------------

function guardNode(answers: Record<string, Invoked>) {
  return {
    invoke: async (entrypoint: string) => answers[entrypoint] ?? { kind: "failed" as const, why: `no ${entrypoint}` },
    chainTimeMs: async () => CHAIN_MS,
    accountMicroCcd: async () => 0n,
  };
}
const ok = (bytes: Buffer): Invoked => ({ kind: "ok", returnValue: Uint8Array.from(bytes) });

test("pendingIds is read exactly: a count, then that many ids, ascending, at most 32", async () => {
  const read = (b: Buffer) => pendingIds(guardNode({ pendingIds: ok(b) }), schema);
  assert.deepEqual(await read(ids([0n, 256n, (1n << 53n) + 1n])), [0n, 256n, (1n << 53n) + 1n]);
  assert.deepEqual(await read(ids([])), []);
  assert.deepEqual(await read(ids(Array.from({ length: 32 }, (_, i) => BigInt(i)))), Array.from({ length: 32 }, (_, i) => BigInt(i)));
  await assert.rejects(read(ids(Array.from({ length: 33 }, (_, i) => BigInt(i)))), /at most 32/);
  await assert.rejects(read(Buffer.concat([ids([1n]), Buffer.from([0])])), /9 bytes|13 bytes/);
  await assert.rejects(read(ids([1n]).subarray(0, 11)), /11 bytes/);
  await assert.rejects(read(Buffer.from([1, 0])), /2 bytes/);
  await assert.rejects(read(ids([2n, 1n])), /ascending/);
  await assert.rejects(read(ids([2n, 2n])), /ascending/);
  await assert.rejects(pendingIds(guardNode({ pendingIds: { kind: "reject", code: -1, returnValue: null } }), schema), /refused pendingIds \(code -1\)/);
  await assert.rejects(pendingIds(guardNode({}), schema), /pendingIds: no pendingIds/);
});

const heldTypical = async (reason: keyof typeof HOLD = "AboveThreshold", p: P = TYPICAL) => {
  const h = await heldRequest(guardNode({ viewPending: ok(pendingBytes(p, reason, CHAIN_MS - 5_000)) }), schema, p.id);
  assert.ok(h);
  return h;
};

const ROLES = { agent: BOB, approver: APPROVER };
const demoPayee = (v: Partial<V> = {}, identity: string | null = 'issued by identity provider 0, "Concordium testnet IP"'): Payee => ({
  kind: "entry",
  entry: entryOf({ ...DEMO, ...v }),
  identity,
});

test("the approver sees every field of the payment, who the payee is, and the hash the agent's tool printed", async () => {
  const held = await heldTypical();
  const hash = payloadHash(schema, GUARD, held.payload);
  assert.deepEqual(describeHeld(GUARD, REGISTRY, held, hash, demoPayee(), ROLES), [
    "Guard      <1,7> (from your config)",
    `Request    258, held for AboveThreshold at ${new Date(CHAIN_MS - 5_000).toISOString()}`,
    "Pay        1.5 CCD",
    "           1500000 microCCD",
    `To         ${BOB}`,
    "Payee      agent 5 in the registry <12802,0>",
    '  name     "Demo seller" (set by its owner: anyone can register any name)',
    `  owner    ${SELLER}`,
    '  identity issued by identity provider 0, "Concordium testnet IP"',
    `  wallet   ${BOB}`,
    "  status   Active, registered 2026-11-25T02:33:05.593Z",
    "  URI      none",
    `Reference  ${"ab".repeat(32)}`,
    `Expires    ${new Date(EXPIRES_MS).toISOString()}`,
    `Hash       ${hash}`,
  ]);
  const agent256 = await heldTypical("DailyCap", { ...TYPICAL, agent: 256n, amount: 1n });
  assert.match(describeHeld(GUARD, REGISTRY, agent256, hash, demoPayee(), ROLES)[5], /agent 256 /);
  assert.match(describeHeld(GUARD, REGISTRY, agent256, hash, demoPayee(), ROLES)[2], /0\.000001 CCD/);
  const none: Payee = { kind: "none" };
  assert.equal(listLine(held, CHAIN_MS, demoPayee()), `258  1.5 CCD to agent 5 "Demo seller" (${BOB}), AboveThreshold, expires ${new Date(EXPIRES_MS).toISOString()}`);
  assert.equal(listLine(held, CHAIN_MS, none), `258  1.5 CCD to agent 5 (not in the registry) (${BOB}), AboveThreshold, expires ${new Date(EXPIRES_MS).toISOString()}`);
  assert.match(listLine(held, CHAIN_MS, { kind: "unreadable", why: "x" }), /to agent 5 \(registry entry unreadable\) \(/);
  assert.match(listLine(held, CHAIN_MS, demoPayee({ metadata: [] })), /to agent 5 \(3Cn4s/);
  assert.match(listLine(held, CHAIN_MS, demoPayee({ revoked: { atMs: 1n, reason: null } })), /to agent 5 "Demo seller" \(revoked\) \(/);
  assert.match(listLine(held, CHAIN_MS, demoPayee({ metadata: [["name", Buffer.from("n".repeat(41))]] })), new RegExp(`"${"n".repeat(40)}" and 1 more characters \\(`));
  assert.match(listLine(held, CHAIN_MS, demoPayee()), / AboveThreshold, expires [^ ]+$/);
  assert.match(listLine(held, EXPIRES_MS, none), / \(expired\)$/);
  assert.doesNotMatch(listLine(held, EXPIRES_MS - 1, none), /expired\)/);
});

test("what in the registry entry should stop a person is said, above the question", () => {
  const lines = (p: Payee, payTo = BOB, roles = ROLES) => payeeLines(p, payTo, roles);
  const warnings = (p: Payee, payTo = BOB, roles = ROLES) => lines(p, payTo, roles).filter((l) => l.startsWith("  WARNING  "));
  assert.deepEqual(warnings(demoPayee()), []);
  assert.deepEqual(lines({ kind: "none" }), ["  WARNING  not in the registry: the guard will refuse this payment"]);
  assert.deepEqual(lines({ kind: "unreadable", why: "agentOf: out of energy" }), ["  WARNING  its registry entry can't be read: agentOf: out of energy"]);
  assert.deepEqual(warnings(demoPayee({ revoked: { atMs: REGISTERED_MS + 1000n, reason: "key\nleaked" } })), [
    '  WARNING  revoked at 2026-11-25T02:33:06.593Z ("key\\nleaked"): the guard will refuse this payment',
  ]);
  assert.deepEqual(warnings(demoPayee({ revoked: { atMs: 0n, reason: null } })), ["  WARNING  revoked at 1970-01-01T00:00:00.000Z: the guard will refuse this payment"]);
  assert.match(lines(demoPayee({ revoked: { atMs: 0n, reason: null } })).join("\n"), /  status   Revoked, registered/);
  assert.deepEqual(warnings(demoPayee({ wallet: null })), ["  WARNING  it has no wallet: the guard will refuse this payment"]);
  assert.ok(lines(demoPayee({ wallet: null })).includes("  wallet   none"));
  assert.deepEqual(warnings(demoPayee(), ALICE), ["  WARNING  its wallet is not the To account: the guard will refuse this payment"]);
  // An alias of To is another address to the guard, which compares exactly.
  const alias = addr(BOB);
  alias[31] ^= 1;
  assert.deepEqual(warnings(demoPayee(), AccountAddress.fromBuffer(alias).address), ["  WARNING  its wallet is not the To account: the guard will refuse this payment"]);
  // Registered by the guard's own agent (or an alias of it): the guard pays
  // it, so only the person can stop it.
  assert.deepEqual(warnings(demoPayee({ owner: BOB })), ["  WARNING  it was registered by the guard's own agent account"]);
  assert.deepEqual(warnings(demoPayee({ owner: AccountAddress.fromBuffer(alias).address })), ["  WARNING  it was registered by the guard's own agent account"]);
  // The approver's own agent, under any alias.
  const mine = addr(APPROVER);
  mine[30] ^= 1;
  assert.ok(lines(demoPayee({ owner: AccountAddress.fromBuffer(mine).address })).includes(`  owner    ${AccountAddress.fromBuffer(mine).address} (your account)`));
  assert.ok(lines(demoPayee()).includes(`  owner    ${SELLER}`));
  // Nothing about identity when it wasn't looked up.
  assert.ok(!lines(demoPayee({}, null)).some((l) => l.startsWith("  identity")));
  // Every name, escaped, up to three; none; a URI, escaped and cut.
  assert.equal(lines(demoPayee({ metadata: [["name", Buffer.from("A")], ["name", Buffer.from("B\u202e")]] }))[0], '  name     "A", "B\\u202e" (set by its owner: anyone can register any name)');
  const crowd = (n: number) => demoPayee({ metadata: Array.from({ length: n }, (_, i) => ["name", Buffer.from(`n${i}`)] as [string, Buffer]) });
  assert.equal(lines(crowd(3))[0], '  name     "n0", "n1", "n2" (set by its owner: anyone can register any name)');
  assert.equal(lines(crowd(500))[0], '  name     "n0", "n1", "n2" and 497 more names (set by its owner: anyone can register any name)');
  assert.equal(lines(demoPayee({ metadata: [["Name", Buffer.from("A")]] }))[0], "  name     none given");
  assert.ok(lines(demoPayee({ uri: '<script src="x">' })).includes('  URI      "<script src=\\"x\\">"'));
  assert.ok(lines(demoPayee({ uri: "u".repeat(100) })).includes(`  URI      "${"u".repeat(80)}" and 20 more characters`));
  // No line from the registry can start a line of its own.
  for (const line of lines(demoPayee({ uri: "a\nb\rc", metadata: [["name", Buffer.from("x\ny")]], revoked: { atMs: 0n, reason: "r\n" } }))) {
    assert.ok(!/[\n\r]/.test(line), line);
  }
});

test("the payee is read from the registry exactly, and what can't be read says why", async () => {
  const node = (answer: Invoked | Error, ips: number[] = [0]) =>
    ({
      agentOf: async () => {
        if (answer instanceof Error) throw answer;
        return answer;
      },
      accountInfo: async (a: string) => accountInfo(a, approverKey.pub, ips),
      identityProviders: async () => new Map([[0, "Concordium testnet IP"], [3, "Digital Trust Solutions TestNet"]]),
    }) as unknown as ApproverNode;
  const entry = await readPayee(node(ok(agentViewBytes(DEMO))), REGISTRY, 5n, true);
  assert.deepEqual(entry, demoPayee());
  assert.deepEqual(await readPayee(node(ok(agentViewBytes(DEMO))), REGISTRY, 5n, false), demoPayee({}, null));
  assert.deepEqual(await readPayee(node(ok(Buffer.from([0]))), REGISTRY, 5n, true), { kind: "none" });
  assert.deepEqual(await readPayee(node({ kind: "reject", code: -7200, returnValue: null }), REGISTRY, 5n, true), { kind: "none" });
  assert.deepEqual(await readPayee(node({ kind: "reject", code: -7201, returnValue: null }), REGISTRY, 5n, true), { kind: "unreadable", why: "the registry refused agentOf (code -7201)" });
  assert.deepEqual(await readPayee(node({ kind: "failed", why: "out\nof energy" }), REGISTRY, 5n, true), { kind: "unreadable", why: "agentOf: out\\nof energy" });
  assert.deepEqual(await readPayee(node(new Error("UNAVAILABLE")), REGISTRY, 5n, true), { kind: "unreadable", why: "the registry didn't answer (UNAVAILABLE)" });
  assert.deepEqual(await readPayee(node(ok(Buffer.concat([agentViewBytes(DEMO), Buffer.from([0])]))), REGISTRY, 5n, true), {
    kind: "unreadable",
    why: "the registry's answer: 1 bytes after the answer",
  });
  assert.deepEqual(await readPayee(node(ok(agentViewBytes({ ...DEMO, id: 6n }))), REGISTRY, 5n, true), { kind: "unreadable", why: "the registry answered for agent 6" });

  // The owner's identity: every provider of its credentials, once, in order.
  assert.equal(await ownerIdentity(node(ok(Buffer.from([0])), [3, 0, 3]), SELLER), 'issued by identity provider 0, "Concordium testnet IP"; 3, "Digital Trust Solutions TestNet"');
  assert.equal(await ownerIdentity(node(ok(Buffer.from([0])), [7]), SELLER), "issued by identity provider 7");
  assert.equal(await ownerIdentity(node(ok(Buffer.from([0])), []), SELLER), "unreadable: the account has no credentials");
  for (const bad of [-1, 1.5, Number.NaN]) {
    assert.equal(await ownerIdentity(node(ok(Buffer.from([0])), [bad]), SELLER), "unreadable: a credential's identity provider is not a number");
  }
  const lost = { accountInfo: async () => Promise.reject(new Error("NOT_FOUND\u001b[2J")) } as unknown as ApproverNode;
  assert.equal(await ownerIdentity(lost, SELLER), "unreadable: NOT_FOUND\\u001b[2J");
  const named = { accountInfo: async (a: string) => accountInfo(a, approverKey.pub), identityProviders: async () => new Map([[0, "IP\nfake line"]]) } as unknown as ApproverNode;
  assert.equal(await ownerIdentity(named, SELLER), 'issued by identity provider 0, "IP\\nfake line"');
});

// ---- What a sent transaction did -------------------------------------------

test("an approval did exactly one thing to exactly this payment", async () => {
  const p = (await heldTypical()).payload;
  assert.deepEqual(approveEnd(types, [event.paid(TYPICAL, true)], p), { kind: "paid", amount: 1_500_000n, payTo: BOB });
  assert.deepEqual(approveEnd(types, [event.refused(TYPICAL, REFUSAL.indexOf("PayeeRevoked"))], p), { kind: "refused", reason: "PayeeRevoked" });
  assert.deepEqual(approveEnd(types, [event.expired(258n)], p), { kind: "expired" });
  const bad: [string[], RegExp][] = [
    [[], /logged 0 events/],
    [[event.paid(TYPICAL, true), event.paid(TYPICAL, true)], /logged 2 events/],
    [[event.paid(TYPICAL, false)], /paid as Autonomous/],
    [[event.paid({ ...TYPICAL, reference: Buffer.alloc(32, 1) }, true)], /with reference 0101/],
    [[event.paid({ ...TYPICAL, id: 259n }, true)], /Paid for request 259/],
    [[event.paid({ ...TYPICAL, amount: 1_500_001n }, true)], /not the payment that was approved/],
    [[event.paid({ ...TYPICAL, payTo: ALICE }, true)], /not the payment that was approved/],
    [[event.paid({ ...TYPICAL, agent: 6n }, true)], /not the payment that was approved/],
    [[event.refused({ ...TYPICAL, amount: 1n }, 4)], /not the payment that was approved/],
    [[event.expired(259n)], /Expired for request 259/],
    [[event.rejected(258n, APPROVER)], /approve logged Rejected/],
    [[eventHex("Deposited")], /approve logged Deposited/],
  ];
  for (const [events, why] of bad) {
    assert.throws(() => approveEnd(types, events, p), why, why.source);
  }
});

test("a rejection is one Rejected event, for this request, by the approver", () => {
  assert.deepEqual(rejectEnd(types, [event.rejected(7n, APPROVER)], 7n, APPROVER), { kind: "rejected" });
  for (const events of [[], [event.rejected(8n, APPROVER)], [event.rejected(7n, ALICE)], [event.rejected(7n, APPROVER), event.rejected(7n, APPROVER)], [event.expired(7n)], [eventHex("Deposited")]]) {
    assert.throws(() => rejectEnd(types, events, 7n, APPROVER), /reject logged .*, not request 7 rejected by the approver/);
  }
});

test("the pay tool's events: Rejected is read, and pay never logs it", () => {
  assert.deepEqual(decodeEvent(types, eventHex("Rejected")), { kind: "Rejected", requestId: 258n, by: ALICE });
  assert.throws(() => decodeEvent(types, `${eventHex("Rejected")}00`), /Rejected: expected 41 bytes, got 42/);
  const sent = { payeeAgent: "5", payTo: BOB, amountMicroCcd: "1500000", reference: new Uint8Array(32).fill(0xab), expiresAtMs: EXPIRES_MS };
  assert.throws(() => decisionOf(types, [eventHex("Rejected"), eventHex("Paid")], sent), /pay logged Rejected/);
  assert.equal(decisionOf(types, [eventHex("Expired"), eventHex("Paid")], sent).kind, "Paid");
});

// ---- The whole tool against a mock node ------------------------------------

function key() {
  const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  return { hex: Buffer.from(jwk.d!, "base64url").toString("hex"), pub: Buffer.from(jwk.x!, "base64url").toString("hex") };
}
const approverKey = key();

function accountInfo(address: string, pub: string, ips: number[] = [0]) {
  return {
    accountAddress: AccountAddress.fromBase58(address),
    accountThreshold: 1,
    accountCredentials: Object.fromEntries(
      ips.map((ip, i) => [i, { value: { contents: { ipIdentity: ip, credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: "Ed25519", verifyKey: pub } } } } } }]),
    ),
  } as never;
}

/** The transaction the tool should send, signed here with `keyHex`: its
 * hash covers the header, the payload and the signature (ed25519 is
 * deterministic), so equal hashes mean the same transaction, same key. */
async function expectedHash(entrypoint: string, parameter: Uint8Array, keyHex = approverKey.hex): Promise<string> {
  const built = Transaction.updateContract(
    {
      amount: CcdAmount.zero(),
      address: ContractAddress.create(GUARD.index, GUARD.subindex),
      receiveName: ReceiveName.fromString(`ccd_spend_guard.${entrypoint}`),
      message: Parameter.fromBuffer(parameter),
    },
    Energy.create(APPROVE_ENERGY),
  )
    .addMetadata({
      sender: AccountAddress.fromBase58(APPROVER),
      nonce: SequenceNumber.create(9n),
      expiry: TransactionExpiry.fromEpochSeconds(BigInt(Math.floor(CHAIN_MS / 1000)) + 60n),
    })
    .build();
  return transactionHash(Transaction.finalize(await Transaction.sign(built, buildBasicAccountSigner(keyHex))));
}

function summary(hash: string, entrypoint: string, events: string[], over: Record<string, unknown> = {}) {
  return {
    type: TransactionSummaryType.AccountTransaction,
    hash: TransactionHash.fromHexString(hash),
    index: 0n,
    energyCost: Energy.create(2100n),
    cost: 1n,
    sender: AccountAddress.fromBase58(APPROVER),
    transactionType: TransactionKindString.Update,
    events: [
      {
        tag: TransactionEventTag.Updated,
        address: ContractAddress.create(GUARD.index, GUARD.subindex),
        instigator: { type: "AddressAccount", address: AccountAddress.fromBase58(APPROVER) },
        amount: CcdAmount.zero(),
        contractVersion: 1,
        message: Parameter.empty(),
        receiveName: ReceiveName.fromString(`ccd_spend_guard.${entrypoint}`),
        events: events.map((e) => ContractEvent.fromHexString(e)),
      },
    ],
    ...over,
  } as never;
}

interface Opts {
  genesis?: string;
  paused?: boolean;
  held?: Buffer | null;
  dry?: Invoked[];
  rejectDry?: Invoked;
  list?: bigint[];
  typed?: string;
  nonce?: { nonce: bigint; allFinal: boolean };
  keyHex?: string;
  submit?: (tx: Transaction.Finalized) => Promise<string>;
  status?: (hash: string, entrypoint: string) => Promise<ItemStatus>;
  events?: string[];
  chainMs?: number;
  /** The registry's answer for the payee; DEMO's entry by default. */
  agentOf?: Invoked | (() => Promise<Invoked>);
}

function world(o: Opts = {}) {
  const log: string[] = [];
  const out: string[] = [];
  const submitted: Transaction.Finalized[] = [];
  const asked: string[] = [];
  const dry = [...(o.dry ?? [ok(outcome.paid(258n, BOB, 1_500_000n)), ok(outcome.paid(258n, BOB, 1_500_000n))])];
  let sent = "";
  const held = o.held === undefined ? pendingBytes(TYPICAL, "AboveThreshold", CHAIN_MS - 5_000) : o.held;
  const node: ApproverNode = {
    guard: {
      async invoke(entrypoint, parameter, invoker) {
        log.push(`invoke ${entrypoint} as ${invoker ?? "nobody"}`);
        switch (entrypoint) {
          case "view":
            return ok(viewBytes(o.paused));
          case "viewPending": {
            const id = Buffer.from(parameter).readBigUInt64LE(0);
            if (held === null) return ok(Buffer.from([0]));
            return ok(id === TYPICAL.id ? held : pendingBytes({ ...TYPICAL, id }, "DailyCap", CHAIN_MS));
          }
          case "pendingIds":
            return ok(ids(o.list ?? []));
          case "approve":
            assert.deepEqual(Buffer.from(parameter), payloadBytes(TYPICAL));
            return dry.shift() ?? { kind: "failed", why: "no more dry runs" };
          case "reject":
            return o.rejectDry ?? ok(Buffer.alloc(0));
          default:
            return { kind: "failed", why: entrypoint };
        }
      },
      chainTimeMs: async () => o.chainMs ?? CHAIN_MS,
      accountMicroCcd: async () => 0n,
    },
    genesisHex: async () => o.genesis ?? TESTNET_GENESIS,
    accountInfo: async (a) => {
      log.push(`accountInfo ${a}`);
      return accountInfo(a, approverKey.pub);
    },
    async agentOf(registry, id) {
      log.push(`agentOf <${registry.index},${registry.subindex}> ${id}`);
      if (typeof o.agentOf === "function") return o.agentOf();
      return o.agentOf ?? ok(agentViewBytes({ ...DEMO, id }));
    },
    async identityProviders() {
      log.push("identityProviders");
      return new Map([[0, "Concordium testnet IP"]]);
    },
    nextNonce: async () => o.nonce ?? { nonce: 9n, allFinal: true },
    async submit(tx) {
      submitted.push(tx);
      const payload = tx.payload as { receiveName: ReceiveName.Type };
      sent = payload.receiveName.value.split(".")[1];
      log.push(`submit ${sent}`);
      return o.submit ? o.submit(tx) : transactionHash(tx);
    },
    async status(hash) {
      log.push("status");
      if (o.status) return o.status(hash, sent);
      return { kind: "finalized", summary: summary(hash, sent, o.events ?? [event.paid(TYPICAL, true)]) };
    },
  };
  const clock = { ms: 1_000_000 };
  let signerCalls = 0;
  const config: ApproverConfig = { guard: GUARD, approver: APPROVER, node: { host: "localhost", port: 1, tls: false }, keyFile: "/k" };
  const deps: ApproveDeps = {
    config,
    schema,
    node,
    out: (line) => out.push(line),
    ask: async (q) => {
      asked.push(q);
      return o.typed ?? "258";
    },
    signer: async () => {
      signerCalls += 1;
      return buildBasicAccountSigner(o.keyHex ?? approverKey.hex);
    },
    pollMs: 1_000,
    sleep: async (ms) => {
      clock.ms += ms;
    },
    now: () => clock.ms,
  };
  return { deps, log, out, submitted, asked, signerCalls: () => signerCalls, clock };
}

test("approve: shown, dry-run, typed back, dry-run again, signed, read from events", async () => {
  const w = world();
  assert.equal(await runApprover(["258"], w.deps), 0);
  assert.deepEqual(w.asked, ["Type 258 to approve this payment (anything else stops): "]);
  assert.equal(w.out[0], "Guard      <1,7> (from your config)");
  assert.ok(w.out.includes("Dry run  the guard pays it if you approve now (it checks the registry and its caps again then)"));
  assert.equal(w.log.filter((l) => l === `invoke approve as ${APPROVER}`).length, 2);
  assert.equal(w.submitted.length, 1);
  const tx = w.submitted[0];
  const hash = transactionHash(tx);
  assert.equal(w.out.at(-2), `Paid 1.5 CCD to ${BOB} (transaction ${hash}).`);
  // How the agent gets its x402 PAYMENT-SIGNATURE for an approved payment.
  assert.equal(w.out.at(-1), `If the agent asked with an x402 challenge, give it ${hash}: its pay tool takes it as paid_tx and answers with the PAYMENT-SIGNATURE.`);
  assert.ok(w.out.includes(`Hash       ${payloadHash(schema, GUARD, (await heldTypical()).payload)}`));

  // The transaction: one update of the guard's approve, nothing attached,
  // the stored payload exactly, from the approver at its next nonce,
  // expiring 60 s after chain time, signed by the approver's key.
  assert.equal(tx.version, 0);
  assert.equal(hash, await expectedHash("approve", payloadBytes(TYPICAL)));
  assert.notEqual(hash, await expectedHash("approve", payloadBytes(TYPICAL), key().hex));
  // The order: view, viewPending, the payee's entry and its owner's
  // identity, two dry runs, the key's check, then submit.
  assert.deepEqual(
    w.log.filter((l) => !l.startsWith("status")),
    [
      `invoke view as nobody`,
      `invoke viewPending as nobody`,
      "agentOf <12802,0> 5",
      `accountInfo ${SELLER}`,
      "identityProviders",
      `invoke approve as ${APPROVER}`,
      `invoke approve as ${APPROVER}`,
      "agentOf <12802,0> 5",
      `accountInfo ${APPROVER}`,
      "submit approve",
    ],
  );
  // Who the payee is comes before the question.
  const at = (prefix: string) => w.out.findIndex((l) => l.startsWith(prefix));
  assert.ok(at('  name     "Demo seller"') > at("Payee      agent 5 in the registry <12802,0>"));
  assert.ok(at("  identity issued by identity provider 0") > 0);
});

test("approve: a payee whose entry can't be read is never asked about", async () => {
  for (const agentOf of [
    { kind: "failed", why: "out of energy" } as Invoked,
    { kind: "reject", code: -1, returnValue: null } as Invoked,
    ok(Buffer.from([2])),
    ok(agentViewBytes({ ...DEMO, id: 6n })),
    () => Promise.reject(new Error("UNAVAILABLE")),
  ]) {
    const w = world({ agentOf });
    await assert.rejects(runApprover(["258"], w.deps), /the payee's registry entry can't be read \(.+\), so nothing was asked: try again later/);
    assert.deepEqual(w.asked, []);
    assert.equal(w.signerCalls(), 0);
    assert.ok(!w.log.some((l) => l.startsWith("invoke approve")), "not even a dry run");
    assert.ok(w.out.some((l) => l.startsWith("  WARNING  its registry entry can't be read: ")));
  }
});

test("approve: what the entry warns of is shown, and the guard's dry run still decides", async () => {
  // Not registered: the warning, then the guard's own refusal stops it.
  const gone = world({ agentOf: ok(Buffer.from([0])), dry: [ok(outcome.refused(258n, REFUSAL.indexOf("PayeeNotRegistered")))] });
  await assert.rejects(runApprover(["258"], gone.deps), /refuse it now \(PayeeNotRegistered\)/);
  assert.ok(gone.out.includes("  WARNING  not in the registry: the guard will refuse this payment"));
  assert.deepEqual(gone.asked, []);
  // Registered by the guard's own agent: the guard would pay, so the
  // person is asked, with the warning right above the question.
  const own = world({ agentOf: ok(agentViewBytes({ ...DEMO, owner: BOB })), typed: "no" });
  assert.equal(await runApprover(["258"], own.deps), 1);
  assert.ok(own.out.includes("  WARNING  it was registered by the guard's own agent account"));
  assert.equal(own.asked.length, 1);
  assert.equal(own.signerCalls(), 0);
});

test("approve: an entry that changes while the person decides stops it before signing", async () => {
  const answers = (second: Invoked) => {
    let n = 0;
    return async () => (n++ === 0 ? ok(agentViewBytes(DEMO)) : second);
  };
  const changes: Invoked[] = [
    ok(agentViewBytes({ ...DEMO, metadata: [["name", Buffer.from("Demo sel1er")]] })),
    ok(agentViewBytes({ ...DEMO, owner: ALICE })),
    ok(agentViewBytes({ ...DEMO, uri: "https://x" })),
    ok(agentViewBytes({ ...DEMO, registeredMs: REGISTERED_MS + 1n })),
    ok(agentViewBytes({ ...DEMO, metadata: [["name", Buffer.from("Demo seller")], ["topic", Buffer.from("x")]] })),
    ok(Buffer.from([0])),
    { kind: "failed", why: "down" },
  ];
  for (const second of changes) {
    const w = world({ agentOf: answers(second) });
    await assert.rejects(runApprover(["258"], w.deps), /entry changed while you were deciding, so nothing was signed/);
    assert.equal(w.asked.length, 1);
    assert.equal(w.signerCalls(), 0);
    assert.equal(w.submitted.length, 0);
  }
  const same = world({ agentOf: answers(ok(agentViewBytes(DEMO))) });
  assert.equal(await runApprover(["258"], same.deps), 0);
});

test("reject: a payee whose entry can't be read can still be dropped", async () => {
  const w = world({ agentOf: { kind: "failed", why: "down" }, events: [event.rejected(258n, APPROVER)] });
  assert.equal(await runApprover(["reject", "258"], w.deps), 0);
  assert.ok(w.out.includes("  WARNING  its registry entry can't be read: agentOf: down"));
  assert.match(w.out.at(-1)!, /^Rejected: the guard dropped it without paying/);
});

test("anything but the request number typed back stops before the key is read", async () => {
  for (const typed of ["", "y", "yes", "259", "25", "258x", "0x102"]) {
    const w = world({ typed });
    assert.equal(await runApprover(["258"], w.deps), 1, typed);
    assert.equal(w.out.at(-1), "Stopped. Nothing was signed.");
    assert.equal(w.signerCalls(), 0);
    assert.equal(w.submitted.length, 0);
  }
  const spaced = world({ typed: "  258 \n" });
  assert.equal(await runApprover(["258"], spaced.deps), 0);
});

test("nothing is asked or signed when the approval could only fail", async () => {
  const cases: [Opts, RegExp][] = [
    [{ genesis: MAINNET_GENESIS }, /refusing to run on mainnet/],
    [{ held: null }, /holds no request 258/],
    [{ chainMs: EXPIRES_MS }, /expired at/],
    [{ paused: true }, /paused, so approvals wait/],
    [{ dry: [{ kind: "reject", code: -15, returnValue: null }] }, /CannotAfford; the guard holds less than this payment/],
    [{ dry: [{ kind: "reject", code: -16, returnValue: null }] }, /RegistryUnavailable; the registry didn't answer/],
    [{ dry: [{ kind: "reject", code: -99, returnValue: null }] }, /the guard refused it \(code -99\)/],
    [{ dry: [{ kind: "failed", why: "out of energy" }] }, /the dry run failed: out of energy/],
    [{ dry: [ok(outcome.refused(258n, REFUSAL.indexOf("PayeeRevoked")))] }, /refuse it now \(PayeeRevoked\).*csg-approve reject 258/],
    [{ dry: [ok(outcome.expired(258n))] }, /has expired/],
    [{ dry: [ok(outcome.paid(258n, BOB, 1_500_001n))] }, /doesn't pay this payment/],
    [{ dry: [ok(outcome.paid(258n, ALICE, 1_500_000n))] }, /doesn't pay this payment/],
    [{ dry: [ok(outcome.paid(259n, BOB, 1_500_000n))] }, /answered for request 259/],
  ];
  for (const [o, why] of cases) {
    const w = world(o);
    await assert.rejects(runApprover(["258"], w.deps), why, why.source);
    assert.deepEqual(w.asked, [], why.source);
    assert.equal(w.signerCalls(), 0, why.source);
    assert.equal(w.submitted.length, 0, why.source);
  }
});

test("the guard is asked again after the person answers, and a change stops it", async () => {
  const w = world({ dry: [ok(outcome.paid(258n, BOB, 1_500_000n)), ok(outcome.refused(258n, REFUSAL.indexOf("PayeeRevoked")))] });
  await assert.rejects(runApprover(["258"], w.deps), /refuse it now \(PayeeRevoked\)/);
  assert.equal(w.asked.length, 1);
  assert.equal(w.signerCalls(), 0);
  assert.equal(w.submitted.length, 0);
});

test("the guard's approver must be the config's, exactly", async () => {
  const w = world();
  w.deps.config = { ...w.deps.config, approver: ALICE };
  await assert.rejects(runApprover(["258"], w.deps), new RegExp(`the guard's approver is ${APPROVER}, not ${ALICE}`));
  await assert.rejects(runApprover(["list"], w.deps), /the guard's approver is/);
});

test("a key that isn't the approver's on chain is refused before anything is sent", async () => {
  const w = world({ keyHex: key().hex });
  await assert.rejects(runApprover(["258"], w.deps), /not a key of the approver's account on chain/);
  assert.equal(w.submitted.length, 0);
});

test("an earlier transaction of the approver that isn't final stops it", async () => {
  const w = world({ nonce: { nonce: 9n, allFinal: false } });
  await assert.rejects(runApprover(["258"], w.deps), /isn't final yet, so nothing was signed/);
  assert.equal(w.submitted.length, 0);
});

test("after the hand-over, every failure is a report, never a throw", async () => {
  const another = world({ submit: async () => "ff".repeat(32) });
  assert.equal(await runApprover(["258"], another.deps), 1);
  assert.match(another.out.at(-1)!, new RegExp(`^Unknown: the node took it under another hash, ${"ff".repeat(32)} \\(transaction [0-9a-f]{64}\\)`));
  assert.ok(!another.log.includes("status"));

  // The submission failed, but the transaction ran: it's read by hash.
  const lost = world({ submit: async () => Promise.reject(new Error("connection reset")) });
  assert.equal(await runApprover(["258"], lost.deps), 0);
  assert.match(lost.out.at(-2)!, /^Paid 1\.5 CCD/);
  assert.match(lost.out.at(-1)!, /paid_tx/);

  const silent = world({ submit: () => new Promise<string>(() => {}), status: async () => ({ kind: "absent" }) });
  silent.deps.submitMs = 5;
  assert.equal(await runApprover(["258"], silent.deps), 1);
  assert.match(silent.out.at(-1)!, /^Unknown: the node didn't answer the submission, and our node hasn't seen the transaction by the deadline/);

  const never = world({ submit: async () => Promise.reject(new Error("connection reset")), status: async () => ({ kind: "absent" }) });
  assert.equal(await runApprover(["258"], never.deps), 1);
  assert.match(never.out.at(-1)!, /^Unknown: the submission failed \(connection reset\), and our node hasn't seen the transaction by the deadline/);
  assert.ok(never.clock.ms >= 1_000_000 + 60_000 + 30_000 - 1_000, "it waits until past the expiry");

  const failed = world({
    status: async (h, e) => ({
      kind: "finalized",
      summary: summary(h, e, [], {
        transactionType: TransactionKindString.Failed,
        rejectReason: {
          tag: RejectReasonTag.RejectedReceive,
          contractAddress: ContractAddress.create(GUARD.index, GUARD.subindex),
          receiveName: ReceiveName.fromString("ccd_spend_guard.approve"),
          rejectReason: -15,
          parameter: Parameter.empty(),
        },
      }),
    }),
  });
  assert.equal(await runApprover(["258"], failed.deps), 1);
  assert.match(failed.out.at(-1)!, /^Not done: the guard refused it: CannotAfford; .* Nothing moved but the fee \(transaction [0-9a-f]{64}\)\.$/);

  const refused = world({ events: [event.refused(TYPICAL, REFUSAL.indexOf("PayeeRevoked"))] });
  assert.equal(await runApprover(["258"], refused.deps), 1);
  assert.match(refused.out.at(-1)!, /^Refused by the guard at approval \(PayeeRevoked\), and dropped\. Nothing was paid/);

  const expired = world({ events: [event.expired(258n)] });
  assert.equal(await runApprover(["258"], expired.deps), 1);
  assert.match(expired.out.at(-1)!, /^Expired before it ran, and dropped/);

  const odd = world({ events: [event.paid(TYPICAL, false)] });
  assert.equal(await runApprover(["258"], odd.deps), 1);
  assert.match(odd.out.at(-1)!, /^Unknown: request 258 was paid as Autonomous/);

  const pending = world({ status: async () => ({ kind: "pending" }) });
  assert.equal(await runApprover(["258"], pending.deps), 1);
  assert.match(pending.out.at(-1)!, /^Unknown: the transaction is not final yet by the deadline/);
});

test("reject: shown, typed back, signed, one Rejected event by the approver", async () => {
  const w = world({ events: [event.rejected(258n, APPROVER)] });
  assert.equal(await runApprover(["reject", "258"], w.deps), 0);
  assert.deepEqual(w.asked, ["Type 258 to drop this payment without paying it (anything else stops): "]);
  assert.equal(w.out.at(-1), `Rejected: the guard dropped it without paying (transaction ${transactionHash(w.submitted[0])}).`);
  assert.equal(transactionHash(w.submitted[0]), await expectedHash("reject", encodeParameter(schema, "reject", 258n)));
  assert.ok(!w.log.some((l) => l.startsWith("invoke approve")));

  // An expired request can still be dropped, and a paused guard still drops.
  const late = world({ chainMs: EXPIRES_MS, paused: true, events: [event.rejected(258n, APPROVER)] });
  assert.equal(await runApprover(["reject", "258"], late.deps), 0);

  const stop = world({ typed: "yes" });
  assert.equal(await runApprover(["reject", "258"], stop.deps), 1);
  assert.equal(stop.submitted.length, 0);

  const refusedDry = world({ rejectDry: { kind: "reject", code: -6, returnValue: null } });
  await assert.rejects(runApprover(["reject", "258"], refusedDry.deps), /NotOwnerOrApprover/);
  assert.equal(refusedDry.asked.length, 0);

  const failedDry = world({ rejectDry: { kind: "failed", why: "x" } });
  await assert.rejects(runApprover(["reject", "258"], failedDry.deps), /the dry run failed: x/);

  const wrong = world({ events: [event.rejected(258n, ALICE)] });
  assert.equal(await runApprover(["reject", "258"], wrong.deps), 1);
  assert.match(wrong.out.at(-1)!, /^Unknown: reject logged Rejected, not request 258 rejected by the approver/);

  const gone = world({ held: null });
  await assert.rejects(runApprover(["reject", "258"], gone.deps), /holds no request 258/);
});

test("list: every held request, read one by one, without a key", async () => {
  const w = world({ list: [258n, 300n], paused: true });
  assert.equal(await runApprover(["list"], w.deps), 0);
  assert.equal(w.out[0], "2 held by <1,7> (paused: approvals wait)");
  assert.match(w.out[1], /^258  1\.5 CCD to agent 5 "Demo seller" \(/);
  assert.match(w.out[2], /^300  1\.5 CCD to agent 5 "Demo seller" \(/);
  assert.equal(w.signerCalls(), 0);
  assert.equal(w.asked.length, 0);
  // One registry read per request, and no identity lookups for a list.
  assert.equal(w.log.filter((l) => l === "agentOf <12802,0> 5").length, 2);
  assert.ok(!w.log.some((l) => l.startsWith("accountInfo") || l === "identityProviders"));

  const unreadable = world({ list: [258n], agentOf: { kind: "failed", why: "down" } });
  assert.equal(await runApprover(["list"], unreadable.deps), 0);
  assert.match(unreadable.out[1], /to agent 5 \(registry entry unreadable\)/);

  const none = world({ list: [] });
  assert.equal(await runApprover(["list"], none.deps), 0);
  assert.deepEqual(none.out, ["0 held by <1,7>"]);

  const gone = world({ list: [258n], held: null });
  assert.equal(await runApprover(["list"], gone.deps), 0);
  assert.equal(gone.out[1], "258  gone since the list was read");
});

test("followFinal reads a summary only from the sender and entrypoint it was given", async () => {
  const f = (sender: string, entrypoint: string, s: unknown) =>
    followFinal(
      { guard: GUARD, sender, entrypoint, node: { status: async () => ({ kind: "finalized", summary: s as never }) }, pollMs: 1, sleep: async () => {}, now: () => 0 },
      "ab".repeat(32),
      10,
    );
  const s = summary("ab".repeat(32), "approve", [event.paid(TYPICAL, true)]);
  assert.equal((await f(APPROVER, "approve", s)).kind, "final");
  assert.deepEqual(await f(BOB, "approve", s), { kind: "unknown", why: "the transaction under our hash is another account's", tx_hash: "ab".repeat(32) });
  assert.equal((await f(APPROVER, "pay", s)).kind, "unknown");
});

test("the gRPC adapter asks the registry the guard names, under the instance's own contract name", async () => {
  const calls: string[] = [];
  const registryAt = ContractAddress.create(12802n, 0n);
  const client = (name: string, result: unknown) =>
    ({
      getInstanceInfo: async (a: ContractAddress.Type) => {
        calls.push(`instance <${a.index},${a.subindex}>`);
        return { name: { value: name } };
      },
      invokeContract: async (c: { contract: ContractAddress.Type; method: ReceiveName.Type; parameter: Parameter.Type; invoker?: unknown }) => {
        calls.push(`invoke <${c.contract.index},${c.contract.subindex}> ${c.method.value} ${Parameter.toHexString(c.parameter)} ${c.invoker === undefined ? "as nobody" : "as someone"}`);
        return result;
      },
    }) as never;
  const bytes = agentViewBytes(DEMO);
  const success = { tag: "success", usedEnergy: Energy.create(600n), returnValue: { buffer: bytes } };
  const answer = await registryAgentOf(client("init_CIS-8004", { ...success, returnValue: (await import("@concordium/web-sdk")).ReturnValue.fromBuffer(bytes) }), REGISTRY, 5n);
  assert.deepEqual(answer, ok(bytes));
  assert.deepEqual(calls, ["instance <12802,0>", "invoke <12802,0> CIS-8004.agentOf 080500000000000000 as nobody"]);

  const rejected = (address: ContractAddress.Type, receive: string, code: number) => ({
    tag: "failure",
    usedEnergy: Energy.create(600n),
    reason: { tag: RejectReasonTag.RejectedReceive, contractAddress: address, receiveName: ReceiveName.fromString(receive), rejectReason: code, parameter: Parameter.empty() },
  });
  assert.deepEqual(await registryAgentOf(client("init_CIS-8004", rejected(registryAt, "CIS-8004.agentOf", -7200)), REGISTRY, 5n), { kind: "reject", code: -7200, returnValue: null });
  // A rejection from somewhere else is not the registry's answer.
  assert.equal((await registryAgentOf(client("init_CIS-8004", rejected(ContractAddress.create(1n, 0n), "CIS-8004.agentOf", -7200)), REGISTRY, 5n)).kind, "failed");
  assert.equal((await registryAgentOf(client("init_CIS-8004", rejected(registryAt, "CIS-8004.view", -7200)), REGISTRY, 5n)).kind, "failed");
  assert.deepEqual(await registryAgentOf(client("CIS-8004", success), REGISTRY, 5n), { kind: "failed", why: "the registry's instance is named CIS-8004" });

  // The entry as the seller and the pay tool read it: parsed, null when
  // the registry says it isn't registered, and an error otherwise.
  const returned = (b: Buffer) => ({ ...success, returnValue: ReturnValueOf.fromBuffer(b) });
  assert.deepEqual(await agentEntry(client("init_CIS-8004", returned(bytes)), REGISTRY, 5n), entryOf(DEMO));
  assert.equal(await agentEntry(client("init_CIS-8004", returned(Buffer.from([0]))), REGISTRY, 5n), null);
  assert.equal(await agentEntry(client("init_CIS-8004", rejected(registryAt, "CIS-8004.agentOf", -7200)), REGISTRY, 5n), null);
  await assert.rejects(agentEntry(client("init_CIS-8004", rejected(registryAt, "CIS-8004.agentOf", -7201)), REGISTRY, 5n), /^Error: the registry refused agentOf \(code -7201\)$/);
  await assert.rejects(agentEntry(client("CIS-8004", success), REGISTRY, 5n), /^Error: the registry's instance is named CIS-8004$/);
  await assert.rejects(agentEntry(client("init_CIS-8004", returned(Buffer.concat([bytes, Buffer.from([0])]))), REGISTRY, 5n), /1 bytes after the answer/);

  const ips = grpcApproverNode(
    {
      async *getIdentityProviders() {
        yield { ipIdentity: 0, ipDescription: { name: "Concordium testnet IP" } };
        yield { ipIdentity: 3, ipDescription: { name: "Digital Trust Solutions TestNet" } };
      },
    } as never,
    GUARD,
  );
  assert.deepEqual(await ips.identityProviders(), new Map([[0, "Concordium testnet IP"], [3, "Digital Trust Solutions TestNet"]]));
});

test("the gRPC adapter gives the node's own hash for a submission", async () => {
  const hash = "cd".repeat(32);
  const n = grpcApproverNode(
    {
      sendTransaction: async () => TransactionHash.fromHexString(hash),
      getConsensusStatus: async () => ({ genesisBlock: { buffer: Buffer.from(TESTNET_GENESIS, "hex") } }),
    } as never,
    GUARD,
  );
  assert.equal(await n.submit({} as never), hash);
});
