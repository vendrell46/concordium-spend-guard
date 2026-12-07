// Our facilitator as an HTTP service on 127.0.0.1, with its parts stubbed
// or mocked: the routes and their answers, the settle token, the limits,
// the `pay` tool's own HTTP client against it, then the settings and the
// start-up checks against a mock node. No account, no node, no funds.

import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { type Server, createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  AccountAddress,
  BlockHash,
  CcdAmount,
  ContractAddress,
  ContractEvent,
  Energy,
  Parameter,
  ReceiveName,
  ReturnValue,
  Transaction,
  TransactionEventTag,
  TransactionHash,
  TransactionKindString,
  TransactionStatusEnum,
  TransactionSummaryType,
  buildBasicAccountSigner,
  signMessage,
} from "@concordium/web-sdk";

import type { Sponsored } from "../src/ccd-facilitator.ts";
import { loadSchema } from "../src/ccd-guard.ts";
import { httpFacilitator } from "../src/ccd-main.ts";
import { memoryStore } from "../src/ccd-settle.ts";
import { transactionHash } from "../src/ccd-sign.ts";
import {
  DEFAULT_ENERGY_PER_HOUR,
  MAX_BODY_BYTES,
  type ServiceDeps,
  facilitatorHandler,
  listensLocally,
  readFacilitatorSettings,
  startFacilitator,
} from "../src/ccd-service.ts";
import { TESTNET, challengeReference, claimMessage } from "../src/ccd-x402.ts";

const TOKEN = "t".repeat(40);
const ALICE = "35G83kEaPTNk9DkdkbXtGyRiBvZpxAbqgYSzdLMfJLkKwHU7TE";
const BOB = "3Cn4s3SJMEXMTroMva4pEM5WGER1CVKtj1nk6ypKwg7AJV6JqA";
const APPROVER = "3LJ1gLe2K1fxnVr66YbkBijJLYGBSp3wmV8VadGzb1TzcXNtAV";

function stubs(over: Partial<ServiceDeps> = {}): ServiceDeps & { seen: string[] } {
  const seen: string[] = [];
  return {
    seen,
    async sponsor(signed) {
      seen.push(`sponsor ${signed}`);
      return { kind: "sponsored", transaction: "{cosigned}", txHash: "ab".repeat(32), dryRun: "Paid" };
    },
    async verify(body) {
      seen.push(`verify ${JSON.stringify(body)}`);
      return { isValid: true, payer: "<1,7>" };
    },
    async settle(body) {
      seen.push(`settle ${JSON.stringify(body)}`);
      return { success: true, payer: "<1,7>", transaction: "ab".repeat(32), network: TESTNET };
    },
    supported: { kinds: [{ x402Version: 2, scheme: "exact", network: TESTNET }] },
    settleToken: TOKEN,
    ...over,
  };
}

async function serve(deps: ServiceDeps): Promise<{ url: string; server: Server }> {
  const server = createServer(facilitatorHandler(deps));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

async function call(url: string, path: string, init: RequestInit = {}) {
  const r = await fetch(`${url}${path}`, init);
  return { status: r.status, headers: r.headers, body: (await r.json()) as Record<string, unknown> };
}
const post = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});
const auth = { authorization: `Bearer ${TOKEN}` };

test("the routes: /supported, and the wrong path or method", async () => {
  const { url, server } = await serve(stubs());
  try {
    const s = await call(url, "/supported");
    assert.equal(s.status, 200);
    assert.deepEqual(s.body, { kinds: [{ x402Version: 2, scheme: "exact", network: TESTNET }] });
    assert.equal(s.headers.get("cache-control"), "no-store");
    assert.equal((await call(url, "/supported?x=1")).status, 200);
    const nope = await call(url, "/nope");
    assert.equal(nope.status, 404);
    const wrong = await call(url, "/supported", post({}));
    assert.equal(wrong.status, 405);
    assert.equal(wrong.headers.get("allow"), "GET");
    const get = await call(url, "/sponsor");
    assert.equal(get.status, 405);
    assert.equal(get.headers.get("allow"), "POST");
  } finally {
    server.close();
  }
});

test("/sponsor answers each outcome with its status; only 200 and 502 mean something was submitted", async () => {
  const outcomes: [Sponsored, number, Record<string, unknown>, string | null][] = [
    [{ kind: "sponsored", transaction: "{c}", txHash: "ab".repeat(32), dryRun: "Held" }, 200, { transaction: "{c}", txHash: "ab".repeat(32), dryRun: "Held" }, null],
    [{ kind: "refused", why: "the dry run failed" }, 409, { refused: "the dry run failed" }, null],
    [{ kind: "over-budget", why: "spent", retryAfterS: 42 }, 429, { refused: "spent", retryAfterS: 42 }, "42"],
    [{ kind: "unsure", transaction: "{c}", why: "the submission failed: x" }, 502, { error: "the submission failed: x", transaction: "{c}" }, null],
  ];
  for (const [outcome, status, answer, retry] of outcomes) {
    const deps = stubs({ sponsor: async () => outcome });
    const { url, server } = await serve(deps);
    try {
      const r = await call(url, "/sponsor", post({ transaction: "{signed}" }));
      assert.equal(r.status, status, outcome.kind);
      assert.deepEqual(r.body, answer, outcome.kind);
      assert.equal(r.headers.get("retry-after"), retry, outcome.kind);
    } finally {
      server.close();
    }
  }
});

test("bodies that aren't one signed transaction are refused before anything runs", async () => {
  const deps = stubs();
  const { url, server } = await serve(deps);
  try {
    const cases: [RequestInit, number][] = [
      [{ method: "POST", headers: { "content-type": "text/plain" }, body: "{}" }, 415],
      [{ method: "POST", body: "{}" }, 415],
      [{ method: "POST", headers: { "content-type": "application/json" }, body: "{" }, 400],
      [post({}), 400],
      [post({ transaction: 1 }), 400],
      [post(null), 400],
      [post({ transaction: "x".repeat(MAX_BODY_BYTES) }), 413],
    ];
    for (const [init, status] of cases) {
      assert.equal((await call(url, "/sponsor", init)).status, status, String(init.body).slice(0, 40));
    }
    assert.equal((await call(url, "/sponsor", { ...post({}), headers: { "content-type": "application/json; charset=utf-8" } })).status, 400);
    // At the limit exactly, it's read.
    const edge = JSON.stringify({ transaction: "x".repeat(MAX_BODY_BYTES - 18) });
    assert.equal(Buffer.byteLength(edge), MAX_BODY_BYTES);
    assert.equal((await call(url, "/sponsor", { method: "POST", headers: { "content-type": "application/json" }, body: edge })).status, 200);
    assert.equal(deps.seen.length, 1);
  } finally {
    server.close();
  }
});

test("a body over the limit is cut off even when it doesn't declare its length", async () => {
  const deps = stubs();
  const { url, server } = await serve(deps);
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(`${url}/sponsor`, { method: "POST", headers: { "content-type": "application/json", "transfer-encoding": "chunked" } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.write(`{"transaction":"${"x".repeat(MAX_BODY_BYTES)}`);
      req.end('"}');
    });
    assert.equal(status, 413);
    assert.deepEqual(deps.seen, []);
  } finally {
    server.close();
  }
});

test("a body that declares more than the limit is refused before it's read", async () => {
  const deps = stubs();
  const { url, server } = await serve(deps);
  try {
    // Nothing of the body is sent: only the header can have refused it.
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(`${url}/sponsor`, { method: "POST", headers: { "content-type": "application/json", "content-length": String(MAX_BODY_BYTES + 1) } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.setTimeout(2_000, () => reject(new Error("no answer before the body")));
      req.flushHeaders();
    });
    assert.equal(status, 413);
    assert.deepEqual(deps.seen, []);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("/verify and /settle need the settle token; /sponsor doesn't", async () => {
  const deps = stubs();
  const { url, server } = await serve(deps);
  try {
    for (const path of ["/verify", "/settle"]) {
      const before = deps.seen.length;
      for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: `Bearer ${TOKEN}x` }, { authorization: TOKEN }, { authorization: `Basic ${TOKEN}` }]) {
        const r = await call(url, path, post({ x402Version: 2 }, headers));
        assert.equal(r.status, 401, `${path} ${JSON.stringify(headers)}`);
        assert.equal(r.headers.get("www-authenticate"), "Bearer");
      }
      assert.equal(deps.seen.length, before, path);
      const ok = await call(url, path, post({ x402Version: 2 }, auth));
      assert.equal(ok.status, 200, path);
    }
    assert.deepEqual((await call(url, "/verify", post({ a: 1 }, auth))).body, { isValid: true, payer: "<1,7>" });
    assert.equal((await call(url, "/settle", post({ a: 1 }, auth))).body.success, true);
    assert.equal((await call(url, "/sponsor", post({ transaction: "{s}" }))).status, 200);
    assert.throws(() => facilitatorHandler(stubs({ settleToken: "short" })), /at least 32 characters/);
  } finally {
    server.close();
  }
});

test("a verify whose node fails is a 500, and the service goes on", async () => {
  let fail = true;
  const deps = stubs({
    async verify() {
      if (fail) {
        throw new Error("UNAVAILABLE‮");
      }
      return { isValid: true, payer: "<1,7>" };
    },
  });
  const { url, server } = await serve(deps);
  try {
    const r = await call(url, "/verify", post({}, auth));
    assert.equal(r.status, 500);
    assert.equal(r.body.error, "the facilitator failed: UNAVAILABLE\\u202e");
    fail = false;
    assert.equal((await call(url, "/verify", post({}, auth))).status, 200);
  } finally {
    server.close();
  }
});

test("too many requests at once: the next is a 429 the pay tool reads as not sponsored", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const logged: string[] = [];
  const deps = stubs({
    async sponsor() {
      await held;
      return { kind: "refused", why: "done" };
    },
    maxInFlight: 1,
    log: (line) => logged.push(line),
  });
  const { url, server } = await serve(deps);
  try {
    const first = call(url, "/sponsor", post({ transaction: "{s}" }));
    await new Promise((r) => setTimeout(r, 50));
    const busy = await call(url, "/sponsor", post({ transaction: "{s}" }));
    assert.equal(busy.status, 429);
    assert.equal(busy.headers.get("retry-after"), "1");
    assert.deepEqual(await httpFacilitator(url).sponsor("{s}"), { kind: "refused", why: "the facilitator is busy; try again in 1 s" });
    release();
    assert.equal((await first).status, 409);
    // The slot is free again.
    assert.equal((await call(url, "/sponsor", post({ transaction: "{s}" }))).status, 409);
    assert.ok(logged.some((l) => /^POST \/sponsor 429 \d+ ms$/.test(l)), logged.join("\n"));
  } finally {
    server.close();
  }
});

test("the pay tool's client reads each answer of the real service", async () => {
  const cases: [Sponsored, unknown][] = [
    [{ kind: "sponsored", transaction: "{c}", txHash: "ab".repeat(32), dryRun: "Paid" }, { kind: "sponsored", transaction: "{c}" }],
    [{ kind: "refused", why: "no" }, { kind: "refused", why: "no" }],
    [{ kind: "over-budget", why: "spent; try again in 9 s", retryAfterS: 9 }, { kind: "refused", why: "spent; try again in 9 s" }],
    [{ kind: "unsure", transaction: "{c}", why: "the submission failed: x" }, { kind: "unsure", transaction: "{c}", why: "the submission failed: x" }],
  ];
  for (const [outcome, read] of cases) {
    const { url, server } = await serve(stubs({ sponsor: async () => outcome }));
    try {
      assert.deepEqual(await httpFacilitator(url).sponsor("{signed}"), read, outcome.kind);
    } finally {
      server.close();
    }
  }
});

// ---- Settings ----------------------------------------------------------------

const SPONSOR = AccountAddress.fromBuffer(randomBytes(32)).address;
const KEY = "22".repeat(32);
const ENV = {
  CSG_NODE: "grpc.testnet.concordium.com:20000",
  CSG_GUARD: "<1,7>",
  CSG_SPONSOR: SPONSOR,
  CSG_SPONSOR_KEY: KEY,
  CSG_SETTLE_TOKEN: TOKEN,
};

test("the facilitator's settings come from the environment, listening on this machine by default", () => {
  const s = readFacilitatorSettings(ENV);
  assert.deepEqual(s, {
    node: { host: "grpc.testnet.concordium.com", port: 20000, tls: true },
    guard: { index: 1n, subindex: 7n },
    sponsor: SPONSOR,
    sponsorKey: KEY,
    settleToken: TOKEN,
    listen: { host: "127.0.0.1", port: 8402 },
    energyPerHour: DEFAULT_ENERGY_PER_HOUR,
    settledFile: null,
  });
  assert.equal(DEFAULT_ENERGY_PER_HOUR, 250_000n);
  assert.equal(listensLocally(s), true);
  const other = readFacilitatorSettings({ ...ENV, CSG_LISTEN: "0.0.0.0:9000", CSG_SPONSOR_NRG_PER_HOUR: "5000", CSG_SETTLED_FILE: "/var/lib/csg/settled" });
  assert.deepEqual(other.listen, { host: "0.0.0.0", port: 9000 });
  assert.equal(listensLocally(other), false);
  assert.equal(other.energyPerHour, 5000n);
  assert.equal(other.settledFile, "/var/lib/csg/settled");
  assert.deepEqual(readFacilitatorSettings({ ...ENV, CSG_LISTEN: "[::1]:8402" }).listen, { host: "::1", port: 8402 });
  assert.equal(listensLocally(readFacilitatorSettings({ ...ENV, CSG_LISTEN: "[::1]:8402" })), true);
  assert.equal(readFacilitatorSettings({ ...ENV, CSG_SETTLED_FILE: "" }).settledFile, null);
});

test("a facilitator setting that's missing or wrong stops it, and no secret shows in the error", () => {
  const cases: [Record<string, string | undefined>, RegExp][] = [
    [{ CSG_SPONSOR_KEY: undefined }, /CSG_SPONSOR_KEY is not set/],
    [{ CSG_SPONSOR_KEY: "AB".repeat(32) }, /CSG_SPONSOR_KEY must be the sponsor's ed25519 key/],
    [{ CSG_SPONSOR_KEY: "ab".repeat(31) }, /CSG_SPONSOR_KEY must be/],
    [{ CSG_SETTLE_TOKEN: undefined }, /CSG_SETTLE_TOKEN is not set/],
    [{ CSG_SETTLE_TOKEN: "x".repeat(31) }, /CSG_SETTLE_TOKEN must be at least 32/],
    [{ CSG_SETTLE_TOKEN: `${"x".repeat(32)} y` }, /CSG_SETTLE_TOKEN must be/],
    [{ CSG_LISTEN: "8402" }, /CSG_LISTEN must be host:port/],
    [{ CSG_LISTEN: "localhost:65536" }, /CSG_LISTEN must be host:port/],
    [{ CSG_SPONSOR_NRG_PER_HOUR: "4999" }, /at least 5000/],
    [{ CSG_SPONSOR_NRG_PER_HOUR: "0" }, /CSG_SPONSOR_NRG_PER_HOUR must be/],
    [{ CSG_SPONSOR_NRG_PER_HOUR: "1e6" }, /CSG_SPONSOR_NRG_PER_HOUR must be/],
    [{ CSG_SPONSOR: "nope" }, /CSG_SPONSOR.*not a Concordium account/],
    [{ CSG_GUARD: "1,7" }, /CSG_GUARD must be a contract address/],
    [{ CSG_NODE_TLS: "0" }, /CSG_NODE_TLS=0 is only for a node on this machine/],
  ];
  for (const [change, why] of cases) {
    assert.throws(() => readFacilitatorSettings({ ...ENV, ...change }), (e: Error) => {
      assert.match(e.message, why, JSON.stringify(change));
      assert.ok(!e.message.includes(KEY.slice(0, 16)), "the key is in the error");
      assert.ok(!e.message.includes("xxxxxxxxxxxxxxxx"), "the token is in the error");
      return true;
    });
  }
});

// ---- Start-up --------------------------------------------------------------

const vectors = JSON.parse(readFileSync(new URL("../../concordium/vectors/client.json", import.meta.url), "utf8")) as {
  return_values: { entrypoint?: string; case: string; hex: string }[];
};
// The vectors' `view`: owner ALICE, agent BOB, approver APPROVER, registry <12802,0>.
const viewBytes = Buffer.from(vectors.return_values.find((v) => v.entrypoint === "view" && v.case === "typical")!.hex, "hex");
const schema = loadSchema();
const TESTNET_GENESIS = `4221332d34e1694168c2a0c0b3fd0f27${"00".repeat(16)}`;
const MAINNET_GENESIS = `9dd9ca4d19e9393877d2c44b70f89acb${"00".repeat(16)}`;

function keyPair() {
  const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  return {
    signer: buildBasicAccountSigner(Buffer.from(jwk.d!, "base64url").toString("hex")),
    pub: Buffer.from(jwk.x!, "base64url").toString("hex"),
  };
}
const sponsorKey = keyPair();

function accountInfo(address: string, pub: string) {
  return {
    accountAddress: AccountAddress.fromBase58(address),
    accountThreshold: 1,
    accountCredentials: {
      0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: "Ed25519", verifyKey: pub } } } } } },
    },
  } as never;
}

const payReturn = (c: string) => Buffer.from(vectors.return_values.find((v) => v.entrypoint === "pay" && v.case === c)!.hex, "hex");

/** A finalized `pay` of the guard <1,7> paying ALICE 1 microCCD for agent 5,
 * with `reference`, as our node would report it. */
function paidSummary(hash: string, reference: Uint8Array) {
  const guard = ContractAddress.create(1n, 7n);
  const u64 = (n: bigint) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(n);
    return b;
  };
  const paid = Buffer.concat([
    Buffer.from([2]),
    u64(3n),
    Buffer.from([8]),
    u64(5n),
    Buffer.from(AccountAddress.fromBase58(ALICE).decodedAddress),
    u64(1n),
    Buffer.from(reference),
    Buffer.from([0]),
  ]).toString("hex");
  return {
    status: TransactionStatusEnum.Finalized,
    outcome: {
      blockHash: BlockHash.fromHexString("ee".repeat(32)),
      summary: {
        type: TransactionSummaryType.AccountTransaction,
        hash: TransactionHash.fromHexString(hash),
        index: 0n,
        energyCost: Energy.create(1800n),
        cost: 1n,
        sender: AccountAddress.fromBase58(BOB),
        transactionType: TransactionKindString.Update,
        events: [
          { tag: TransactionEventTag.Interrupted, address: guard, events: [] },
          { tag: TransactionEventTag.Transferred, from: guard, to: AccountAddress.fromBase58(ALICE), amount: CcdAmount.fromMicroCcd(1n) },
          { tag: TransactionEventTag.Resumed, address: guard, success: true },
          {
            tag: TransactionEventTag.Updated,
            address: guard,
            instigator: { type: "AddressAccount", address: AccountAddress.fromBase58(BOB) },
            amount: CcdAmount.zero(),
            contractVersion: 1,
            message: guardParameter("pay"),
            receiveName: ReceiveName.fromString("ccd_spend_guard.pay"),
            events: [ContractEvent.fromHexString(paid)],
          },
        ],
      },
    },
  };
}

/** The guard's parameter for `pay`, or `approve` (the request id first), as
 * the facilitator reads it: its size, the token id's length byte and the
 * expiry, here as our tool sets it: this mock's chain time plus the tests'
 * `maxTimeoutSeconds`, 60 s. */
function guardParameter(entrypoint: string, expiresAtMs = 1_795_000_060_000n): Parameter.Type {
  const b = Buffer.alloc(entrypoint === "approve" ? 97 : 89);
  const at = entrypoint === "approve" ? 8 : 0;
  b[at] = 8;
  b.writeBigUInt64LE(expiresAtMs, at + 81);
  return Parameter.fromBuffer(b);
}

function mockClient(over: { genesis?: string; pub?: string; sentHash?: string; status?: unknown } = {}) {
  const calls: string[] = [];
  return {
    calls,
    client: {
      async getConsensusStatus() {
        calls.push("genesis");
        return { genesisBlock: BlockHash.fromHexString(over.genesis ?? TESTNET_GENESIS) } as never;
      },
      async invokeContract(ctx: { method: { toString(): string } }) {
        calls.push(`invoke ${ctx.method.toString()}`);
        const bytes = ctx.method.toString() === "ccd_spend_guard.pay" ? payReturn("Held") : viewBytes;
        return { tag: "success", usedEnergy: Energy.create(1n), events: [], returnValue: ReturnValue.fromBuffer(bytes) } as never;
      },
      async getBlockInfo() {
        return { blockSlotTime: new Date(1_795_000_000_000) } as never;
      },
      async getAccountInfo(a: AccountAddress.Type) {
        calls.push(`keys ${a.address}`);
        // One key for every account here: the agent's signature in the
        // wiring test below is made with it.
        return accountInfo(a.address, over.pub ?? sponsorKey.pub);
      },
      async getNextAccountNonce() {
        throw new Error("not used");
      },
      async getBlockItemStatus() {
        if (over.status !== undefined) return over.status as never;
        throw Object.assign(new Error("not found"), { code: "NOT_FOUND" });
      },
      async sendTransaction(tx: Transaction.Finalized) {
        calls.push("send");
        return TransactionHash.fromHexString(over.sentHash ?? transactionHash(tx));
      },
    },
  };
}

const settings = readFacilitatorSettings(ENV);

test("start-up refuses mainnet, a sponsor holding one of the guard's roles, and a key that isn't the sponsor's", async () => {
  const start = (s: typeof settings, c = mockClient()) => startFacilitator(s, { client: c.client as never, schema, store: memoryStore(), signer: sponsorKey.signer });
  const main = mockClient({ genesis: MAINNET_GENESIS });
  await assert.rejects(start(settings, main), /refusing to run on mainnet/);
  assert.deepEqual(main.calls, ["genesis"]);
  for (const [account, role] of [[BOB, "agent"], [ALICE, "owner"], [APPROVER, "approver"]]) {
    await assert.rejects(start({ ...settings, sponsor: account }), new RegExp(`the sponsor's account is the guard's ${role}`));
  }
  // The agent's account under another of its addresses.
  const alias = Buffer.from(AccountAddress.fromBase58(BOB).decodedAddress);
  alias[31] ^= 1;
  await assert.rejects(start({ ...settings, sponsor: AccountAddress.fromBuffer(alias).address }), /the guard's agent/);
  await assert.rejects(start(settings, mockClient({ pub: keyPair().pub })), /CSG_SPONSOR_KEY is not a key of CSG_SPONSOR's account/);
});

test("started: one kind on our chain, our fee payer, and the guard's agent and registry", async () => {
  const c = mockClient();
  const s = await startFacilitator(settings, { client: c.client as never, schema, store: memoryStore(), signer: sponsorKey.signer });
  assert.equal(s.network, TESTNET);
  assert.equal(s.agent, BOB);
  assert.deepEqual(s.deps.supported, {
    kinds: [{ x402Version: 2, scheme: "exact", network: TESTNET, extra: { feePayer: SPONSOR, agentRegistry: "<12802,0>", payer: "<1,7>" } }],
    extensions: [],
    signers: { [TESTNET]: [SPONSOR] },
  });
  assert.equal(s.deps.settleToken, TOKEN);
  assert.deepEqual(c.calls, ["genesis", "invoke ccd_spend_guard.view", `keys ${SPONSOR}`]);
  // A local chain is its own network.
  const local = await startFacilitator(settings, { client: mockClient({ genesis: "12".repeat(32) }).client as never, schema, store: memoryStore(), signer: sponsorKey.signer });
  assert.equal(local.network, "ccd:12121212121212121212121212121212");
  // Its verify asks our node: a hash it doesn't know isn't valid.
  const v = await s.deps.verify({
    x402Version: 2,
    paymentPayload: {
      x402Version: 2,
      resource: { url: "https://a.example.test" },
      accepted: { scheme: "exact", network: TESTNET, asset: "CCD", amount: "1", payTo: ALICE, maxTimeoutSeconds: 60, extra: { agentRegistry: "<12802,0>", agentTokenId: "5" } },
      payload: { txHash: "ab".repeat(32) },
    },
    paymentRequirements: { scheme: "exact", network: TESTNET, asset: "CCD", amount: "1", payTo: ALICE, maxTimeoutSeconds: 60, extra: { agentRegistry: "<12802,0>", agentTokenId: "5" } },
  });
  assert.deepEqual(v, { isValid: false, invalidReason: "invalid_transaction_state", invalidMessage: "our node doesn't know this transaction", payer: "<1,7>" });
});

test("started, /verify checks a payment's claim against the guard's agent's keys", async () => {
  const resource = { url: "https://a.example.test" };
  const req = { scheme: "exact", network: TESTNET, asset: "CCD", amount: "1", payTo: ALICE, maxTimeoutSeconds: 60, extra: { agentRegistry: "<12802,0>", agentTokenId: "5" } };
  const hash = "ab".repeat(32);
  const c = mockClient({ status: paidSummary(hash, challengeReference(2, resource, req)) });
  const s = await startFacilitator(settings, { client: c.client as never, schema, store: memoryStore(), signer: sponsorKey.signer });
  // Every account in this mock has sponsorKey's key, so the agent's claim
  // is made with it, as BOB, the guard's agent.
  const claimAs = async (who: string) => signMessage(AccountAddress.fromBase58(who), claimMessage(TESTNET, hash), sponsorKey.signer);
  const body = (claim: unknown) => ({
    x402Version: 2,
    paymentPayload: { x402Version: 2, resource, accepted: req, payload: { txHash: hash, claim } },
    paymentRequirements: req,
  });
  c.calls.length = 0;
  assert.deepEqual(await s.deps.verify(body(await claimAs(BOB))), { isValid: true, payer: "<1,7>" });
  assert.deepEqual(c.calls, [`keys ${BOB}`]);
  const asSponsor = await s.deps.verify(body(await claimAs(SPONSOR)));
  assert.equal((asSponsor as { invalidReason: string }).invalidReason, "invalid_exact_concordium_guard_claim_invalid");
});

test("started, /sponsor sponsors the guard's agent's pay through our node, within the budget", async () => {
  const { signPay } = await import("../src/ccd-sign.ts");
  const c = mockClient();
  const taken: bigint[] = [];
  let room = true;
  const budget = { take: (e: bigint) => (taken.push(e), room ? { ok: true as const } : { ok: false as const, retryAfterMs: 1_000 }) };
  const s = await startFacilitator(settings, { client: c.client as never, schema, store: memoryStore(), signer: sponsorKey.signer, budget });
  const signed = await signPay(
    { guard: settings.guard, agent: BOB, sponsor: SPONSOR, nonce: 3n, expiryS: 1_795_000_000n + 60n, parameter: Uint8Array.from([1]) },
    sponsorKey.signer,
  );
  const r = await s.deps.sponsor(signed);
  assert.equal(r.kind, "sponsored");
  assert.equal((r as { dryRun: string }).dryRun, "Held");
  assert.deepEqual(taken, [5_000n]);
  assert.ok(c.calls.includes("send"));
  // The same transaction again, as anyone watching the chain could send it.
  assert.deepEqual(await s.deps.sponsor(signed), { kind: "refused", why: "this transaction has already been sponsored once" });
  assert.equal(taken.length, 1);
  room = false;
  const next = await signPay(
    { guard: settings.guard, agent: BOB, sponsor: SPONSOR, nonce: 4n, expiryS: 1_795_000_000n + 60n, parameter: Uint8Array.from([1]) },
    sponsorKey.signer,
  );
  assert.deepEqual(await s.deps.sponsor(next), { kind: "over-budget", why: "this hour's sponsorship budget is spent; try again in 1 s", retryAfterS: 1 });
  // Another sender than the guard's agent is never dry-run.
  const before = c.calls.length;
  const other = await signPay({ guard: settings.guard, agent: ALICE, sponsor: SPONSOR, nonce: 3n, expiryS: 1_795_000_000n + 60n, parameter: Uint8Array.from([1]) }, sponsorKey.signer);
  assert.match(((await s.deps.sponsor(other)) as { why: string }).why, /not the guard's agent/);
  assert.equal(c.calls.length, before);
});
