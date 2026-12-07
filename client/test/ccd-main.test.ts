// What csg-pay-mcp does before serving: its settings, our facilitator over
// HTTP, and the start-up checks (mainnet refused, the agent checked), then
// one payment end to end through mocks of the node and the facilitator.

import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  SequenceNumber,
  Transaction,
  TransactionEventTag,
  TransactionHash,
  TransactionKindString,
  TransactionStatusEnum,
  TransactionSummaryType,
  buildBasicAccountSigner,
} from "@concordium/web-sdk";

import { loadSchema } from "../src/ccd-guard.ts";
import { MAX_ANSWER_CHARS, contractAddress, httpFacilitator, readSettings, startCcdPay } from "../src/ccd-main.ts";
import type { CcdSettings } from "../src/ccd-main.ts";
import type { Facilitator } from "../src/ccd-send.ts";
import { grpcSenderNode } from "../src/ccd-node.ts";
import { eventType } from "../src/ccd-pay.ts";
import { memoryStore, settlePayment, verifyPayment } from "../src/ccd-settle.ts";
import { TESTNET, challengeReference, payeeExtension } from "../src/ccd-x402.ts";
import { TESTNET_CIS8, cardBytes, cardHash, sellerCardBytes } from "../src/ccd-card.ts";
import { agentOfParameter } from "../src/ccd-registry.ts";

const ALICE = "35G83kEaPTNk9DkdkbXtGyRiBvZpxAbqgYSzdLMfJLkKwHU7TE";
const BOB = "3Cn4s3SJMEXMTroMva4pEM5WGER1CVKtj1nk6ypKwg7AJV6JqA";
/** Our facilitator: an account that is neither the owner, the approver nor
 * the agent in the vectors' `view`. */
const SPONSOR = AccountAddress.fromBuffer(randomBytes(32)).address;
const APPROVER = "3LJ1gLe2K1fxnVr66YbkBijJLYGBSp3wmV8VadGzb1TzcXNtAV";
const KEY = "11".repeat(32);

const ENV = {
  CSG_NODE: "grpc.testnet.concordium.com:20000",
  CSG_GUARD: "<1,7>",
  CSG_AGENT: BOB,
  CSG_AGENT_KEY: KEY,
  CSG_SPONSOR: SPONSOR,
  CSG_FACILITATOR_URL: "https://facilitator.example.test/",
};

// ---- Settings --------------------------------------------------------------

test("the settings come from the environment, TLS unless the node is local", () => {
  const s = readSettings(ENV);
  assert.deepEqual(s, {
    node: { host: "grpc.testnet.concordium.com", port: 20000, tls: true },
    guard: { index: 1n, subindex: 7n },
    agent: BOB,
    agentKey: KEY,
    sponsor: SPONSOR,
    facilitatorUrl: "https://facilitator.example.test",
    allowedMicroCcd: 0n,
    buyer: null,
  });
  assert.deepEqual(readSettings({ ...ENV, CSG_BUYER_AGENT: "1552", CSG_BUYER_CARD: "/c/buyer.json" }).buyer, {
    agentTokenId: "1552",
    cardFile: "/c/buyer.json",
  });
  assert.equal(readSettings({ ...ENV, CSG_NODE: "localhost:20100" }).node.tls, false);
  assert.equal(readSettings({ ...ENV, CSG_NODE: "127.0.0.1:20100" }).node.tls, false);
  assert.equal(readSettings({ ...ENV, CSG_NODE: "[::1]:20100" }).node.tls, false);
  assert.equal(readSettings({ ...ENV, CSG_NODE: "localhost:20100", CSG_NODE_TLS: "1" }).node.tls, true);
  assert.equal(readSettings({ ...ENV, CSG_NODE_TLS: "1" }).node.tls, true);
  assert.equal(readSettings({ ...ENV, CSG_FACILITATOR_URL: "http://localhost:8402" }).facilitatorUrl, "http://localhost:8402");
  assert.equal(readSettings({ ...ENV, CSG_FACILITATOR_URL: "http://127.0.0.1:8402/" }).facilitatorUrl, "http://127.0.0.1:8402");
  assert.equal(readSettings({ ...ENV, CSG_AGENT_DUST_MICROCCD: "5" }).allowedMicroCcd, 5n);
  assert.equal(readSettings({ ...ENV, CSG_NODE: "node:1" }).node.port, 1);
  assert.equal(readSettings({ ...ENV, CSG_NODE: "node:65535" }).node.port, 65535);
});

test("a setting that's missing or wrong stops it, and the key never shows in the error", () => {
  const cases: [Record<string, string | undefined>, RegExp][] = [
    [{ CSG_NODE: undefined }, /CSG_NODE is not set/],
    [{ CSG_NODE: "" }, /CSG_NODE is not set/],
    [{ CSG_GUARD: undefined }, /CSG_GUARD is not set/],
    [{ CSG_AGENT: undefined }, /CSG_AGENT is not set/],
    [{ CSG_AGENT_KEY: undefined }, /CSG_AGENT_KEY is not set/],
    [{ CSG_SPONSOR: undefined }, /CSG_SPONSOR is not set/],
    [{ CSG_FACILITATOR_URL: undefined }, /CSG_FACILITATOR_URL is not set/],
    [{ CSG_NODE: "grpc.testnet.concordium.com" }, /CSG_NODE must be host:port/],
    [{ CSG_NODE: "node:0" }, /CSG_NODE must be host:port/],
    [{ CSG_NODE: "node:65536" }, /CSG_NODE must be host:port/],
    [{ CSG_NODE: "http://node:20000" }, /CSG_NODE must be host:port/],
    [{ CSG_NODE_TLS: "0" }, /CSG_NODE_TLS=0 is only for a node on this machine/],
    [{ CSG_NODE_TLS: "yes" }, /CSG_NODE_TLS must be 0 or 1/],
    [{ CSG_AGENT_KEY: "AB".repeat(32) }, /CSG_AGENT_KEY must be the agent's ed25519 key/],
    [{ CSG_AGENT_KEY: "ab".repeat(31) }, /CSG_AGENT_KEY must be/],
    [{ CSG_AGENT_KEY: "ab".repeat(33) }, /CSG_AGENT_KEY must be/],
    [{ CSG_FACILITATOR_URL: "not a url" }, /CSG_FACILITATOR_URL is not a URL/],
    [{ CSG_FACILITATOR_URL: "http://facilitator.example.test" }, /must be https, or http on this machine/],
    [{ CSG_FACILITATOR_URL: "ftp://localhost" }, /must be https, or http on this machine/],
    [{ CSG_FACILITATOR_URL: "https://user:secret@facilitator.example.test" }, /must not hold credentials/],
    [{ CSG_AGENT_DUST_MICROCCD: "-1" }, /CSG_AGENT_DUST_MICROCCD must be a whole number/],
    [{ CSG_AGENT_DUST_MICROCCD: "1.5" }, /CSG_AGENT_DUST_MICROCCD must be a whole number/],
    [{ CSG_AGENT_DUST_MICROCCD: "01" }, /CSG_AGENT_DUST_MICROCCD must be a whole number/],
    [{ CSG_AGENT: "nope" }, /CSG_AGENT.*not a Concordium account/],
    [{ CSG_SPONSOR: BOB }, /CSG_SPONSOR can't be the agent's own account/],
    [{ CSG_GUARD: "1,7" }, /CSG_GUARD must be a contract address/],
    [{ CSG_BUYER_AGENT: "1552" }, /CSG_BUYER_AGENT and CSG_BUYER_CARD go together/],
    [{ CSG_BUYER_CARD: "/c/buyer.json" }, /CSG_BUYER_AGENT and CSG_BUYER_CARD go together/],
    [{ CSG_BUYER_AGENT: "01552", CSG_BUYER_CARD: "/c" }, /CSG_BUYER_AGENT must be the buyer's token id/],
    [{ CSG_BUYER_AGENT: "-1", CSG_BUYER_CARD: "/c" }, /CSG_BUYER_AGENT must be the buyer's token id/],
  ];
  for (const [change, why] of cases) {
    assert.throws(() => readSettings({ ...ENV, ...change }), (e: Error) => {
      assert.match(e.message, why, JSON.stringify(change));
      assert.ok(!e.message.includes(KEY.slice(0, 16)), "the key is in the error");
      assert.ok(!e.message.includes("secret"), "the URL's password is in the error");
      return true;
    });
  }
});

test("the agent's own account under another address can't be the sponsor", () => {
  const bytes = Buffer.from(AccountAddress.fromBase58(BOB).decodedAddress);
  bytes[31] ^= 1;
  const alias = AccountAddress.fromBuffer(bytes).address;
  assert.throws(() => readSettings({ ...ENV, CSG_SPONSOR: alias }), /can't be the agent's own account/);
});

test("contract addresses are read as Concordium writes them, within u64", () => {
  assert.deepEqual(contractAddress("<12802,0>", "x"), { index: 12802n, subindex: 0n });
  const max = "18446744073709551615";
  assert.deepEqual(contractAddress(`<${max},${max}>`, "x"), { index: (1n << 64n) - 1n, subindex: (1n << 64n) - 1n });
  for (const bad of ["<01,0>", "<1, 0>", "<1>", "<-1,0>", "<18446744073709551616,0>", "<0,18446744073709551616>", "<1,0>x", "x<1,0>"]) {
    assert.throws(() => contractAddress(bad, "CSG_GUARD"), /CSG_GUARD must be a contract address/, bad);
  }
});

// ---- The facilitator over HTTP ---------------------------------------------

function fakeFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
}

test("the hand-over is one POST to /sponsor; 200 is sponsored, 409 and 429 refused, 502 unsure", async () => {
  const ok = fakeFetch(200, { transaction: "{cosigned}" });
  const r = await httpFacilitator("https://f.example.test", { fetch: ok.fetch }).sponsor("{signed}");
  assert.deepEqual(r, { kind: "sponsored", transaction: "{cosigned}" });
  assert.equal(ok.calls[0].url, "https://f.example.test/sponsor");
  assert.equal(ok.calls[0].init.method, "POST");
  assert.equal(ok.calls[0].init.redirect, "error");
  assert.deepEqual(JSON.parse(ok.calls[0].init.body as string), { transaction: "{signed}" });
  assert.ok(ok.calls[0].init.signal instanceof AbortSignal);

  const no = fakeFetch(409, { refused: "dry run: Refused" });
  assert.deepEqual(await httpFacilitator("https://f.example.test", { fetch: no.fetch }).sponsor("{signed}"), {
    kind: "refused",
    why: "dry run: Refused",
  });
  const long = fakeFetch(409, { refused: "x".repeat(400) });
  const cut = await httpFacilitator("https://f.example.test", { fetch: long.fetch }).sponsor("{signed}");
  assert.equal((cut as { why: string }).why.length, 300);
  // Busy or over its budget: nothing was submitted, as for a refusal.
  const busy = fakeFetch(429, { refused: "this hour's sponsorship budget is spent; try again in 9 s", retryAfterS: 9 });
  assert.deepEqual(await httpFacilitator("https://f.example.test", { fetch: busy.fetch }).sponsor("{signed}"), {
    kind: "refused",
    why: "this hour's sponsorship budget is spent; try again in 9 s",
  });
  // Co-signed, and its submission failed: the transaction comes back.
  const unsure = fakeFetch(502, { error: "the submission failed: UNAVAILABLE", transaction: "{cosigned}" });
  assert.deepEqual(await httpFacilitator("https://f.example.test", { fetch: unsure.fetch }).sponsor("{signed}"), {
    kind: "unsure",
    transaction: "{cosigned}",
    why: "the submission failed: UNAVAILABLE",
  });
  const quiet = fakeFetch(502, { transaction: "{cosigned}", error: 1 });
  assert.deepEqual(await httpFacilitator("https://f.example.test", { fetch: quiet.fetch }).sponsor("{signed}"), {
    kind: "unsure",
    transaction: "{cosigned}",
    why: "its submission failed",
  });
  const longError = fakeFetch(502, { transaction: "{cosigned}", error: "e".repeat(400) });
  assert.equal(((await httpFacilitator("https://f.example.test", { fetch: longError.fetch }).sponsor("{s}")) as { why: string }).why.length, 300);
  // At the size limit exactly, it's read.
  const edge = fakeFetch(200, `{"transaction":"${"x".repeat(MAX_ANSWER_CHARS - 18)}"}`);
  const big = await httpFacilitator("https://f.example.test", { fetch: edge.fetch }).sponsor("{signed}");
  assert.equal((big as { transaction: string }).transaction.length, MAX_ANSWER_CHARS - 18);
});

test("any other answer is an error, which the sender reads as unknown", async () => {
  const cases: [number, unknown, RegExp][] = [
    [500, { transaction: "{cosigned}" }, /answered 500/],
    [202, { transaction: "{cosigned}" }, /answered 202/],
    [400, { refused: "bad" }, /answered 400/],
    [200, "not json", /JSON/],
    [200, [1], /not an object/],
    [200, null, /not an object/],
    [200, { transaction: 1 }, /sent no transaction/],
    [200, { refused: "no" }, /sent no transaction/],
    [409, {}, /refused without saying why/],
    [409, { transaction: "{cosigned}" }, /refused without saying why/],
    [429, {}, /refused without saying why/],
    [502, { error: "the submission failed" }, /sent no transaction/],
    [503, { refused: "busy" }, /answered 503/],
    [200, { transaction: "x".repeat(MAX_ANSWER_CHARS) }, /over 65536 characters/],
  ];
  for (const [status, body, why] of cases) {
    const f = fakeFetch(status, body);
    await assert.rejects(httpFacilitator("https://f.example.test", { fetch: f.fetch }).sponsor("{s}"), why, `${status} ${JSON.stringify(body)}`);
  }
});

// ---- Start-up and one payment end to end -----------------------------------

interface Vector {
  entrypoint?: string;
  case: string;
  hex: string;
}
const vectors = JSON.parse(readFileSync(new URL("../../concordium/vectors/client.json", import.meta.url), "utf8")) as {
  return_values: Vector[];
  events: Vector[];
};
const viewBytes = Buffer.from(vectors.return_values.find((v) => v.entrypoint === "view" && v.case === "typical")!.hex, "hex");
const paidEvent = vectors.events.find((v) => v.case === "Paid")!.hex;
const schema = loadSchema();
const TESTNET_GENESIS = `4221332d34e1694168c2a0c0b3fd0f27${"00".repeat(16)}`;
const MAINNET_GENESIS = `9dd9ca4d19e9393877d2c44b70f89acb${"00".repeat(16)}`;
// Chain time such that a 600 s expiry lands on the vectors' Paid event.
/** The guard's parameter for `pay`, or `approve` (the request id first), as
 * the facilitator reads it: its size, the token id's length byte and the
 * expiry, here as our tool would set it for a challenge of 60 s, made 20 s
 * before these tests' chain time. */
function guardParameter(entrypoint: string, expiresAtMs = BigInt(CHAIN_MS) + 40_000n): Parameter.Type {
  const b = Buffer.alloc(entrypoint === "approve" ? 97 : 89);
  const at = entrypoint === "approve" ? 8 : 0;
  b[at] = 8;
  b.writeBigUInt64LE(expiresAtMs, at + 81);
  return Parameter.fromBuffer(b);
}

const CHAIN_MS = 1_795_003_600_000 - 600_000;

const AGENT_JWK = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
const AGENT_PUB = Buffer.from(AGENT_JWK.x!, "base64url").toString("hex");
function agentSigner() {
  return buildBasicAccountSigner(Buffer.from(AGENT_JWK.d!, "base64url").toString("hex"));
}

/** A node over the SDK's answer shapes: the vectors' `view` (agent BOB,
 * owner ALICE), BOB's balance, and a transaction that finalizes with
 * `events` on the second look. */
/** Our buyer's card in this test's world: agent 1552 in testnet's
 * registry, owned by the guard's owner (ALICE), paying through guard <1,7>
 * as its agent (BOB). */
const CARD = cardBytes({
  network: TESTNET,
  registry: { index: 12802n, subindex: 0n },
  cis8: TESTNET_CIS8,
  agentId: 1552n,
  owner: ALICE,
  guard: { index: 1n, subindex: 7n },
  agentAccount: BOB,
  name: "test buyer",
  description: "",
  version: "1",
});

/** The registry's `agentOf` answer for agent 1552, anchoring `card`. */
function entryBytes(card: Uint8Array, revoked = false, who: { id: bigint; account: string } = { id: 1552n, account: ALICE }): Buffer {
  const u64 = (n: bigint) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(n);
    return b;
  };
  const uri = Buffer.from("https://example.test/card.json");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(uri.length);
  const alice = Buffer.from(AccountAddress.fromBase58(who.account).decodedAddress);
  return Buffer.concat([
    Buffer.from([1, 8]),
    u64(who.id),
    alice,
    Buffer.from([1]),
    len,
    uri,
    Buffer.from([1]),
    Buffer.from(cardHash(card)),
    Buffer.from([0]), // no external reference
    Buffer.from([1]),
    alice, // the wallet
    Buffer.from([revoked ? 1 : 0]),
    u64(1n),
    Buffer.from([0, 0]), // no revocation time or reason
    Buffer.alloc(4), // no metadata
  ]);
}

/** The payee of the tests' x402 challenges: agent 5, BOB's, serving
 * https://api.example.test, with its card on `network`. */
function payeeCard(network = TESTNET): Uint8Array {
  return sellerCardBytes({
    network,
    registry: { index: 12802n, subindex: 0n },
    cis8: TESTNET_CIS8,
    agentId: 5n,
    owner: BOB,
    url: "https://api.example.test",
    name: "test seller",
    description: "",
    version: "1",
  });
}
const payee = (network = TESTNET) => new Map([[5n, entryBytes(payeeCard(network), false, { id: 5n, account: BOB })]]);
const PAYEE_EXT = (network = TESTNET) => payeeExtension(5n, payeeCard(network));
const ASKED = "https://api.example.test/data";

/** The parameter of the last transaction the facilitator mock was handed:
 * what the tool asked the guard, its expiry included. */
function sentParameter(seen: string[]): Parameter.Type | undefined {
  const last = seen.at(-1);
  return last === undefined ? undefined : (Transaction.fromJSONString(last, Transaction.signableFromJSON).payload as { message: Parameter.Type }).message;
}

/** `entries` answers `agentOf` by token id; `entry` answers any other.
 * `sent` gives the parameter of the transaction the node reports, if the
 * tool sent one; otherwise it reports a payment made earlier. */
function client(
  over: { genesis?: string; balance?: bigint; events?: string[]; entry?: Buffer; entries?: Map<bigint, Buffer>; sent?: () => Parameter.Type | undefined } = {},
) {
  const guardAddr = ContractAddress.create(1n, 7n);
  const calls: string[] = [];
  let looks = 0;
  return {
    calls,
    client: {
      async getConsensusStatus() {
        calls.push("genesis");
        return { genesisBlock: BlockHash.fromHexString(over.genesis ?? TESTNET_GENESIS) } as never;
      },
      async invokeContract(ctx: { method: { toString(): string }; parameter?: Parameter.Type }) {
        calls.push(`invoke ${ctx.method.toString()}`);
        let answer = viewBytes;
        if (ctx.method.toString() === "CIS-8004.agentOf") {
          const asked = ctx.parameter === undefined ? Buffer.alloc(0) : Buffer.from(Parameter.toBuffer(ctx.parameter));
          const id = [...(over.entries?.keys() ?? [])].find((k) => asked.equals(Buffer.from(agentOfParameter(k))));
          answer = id === undefined ? (over.entry ?? Buffer.from([0])) : over.entries!.get(id)!;
        }
        return { tag: "success", usedEnergy: Energy.create(1n), events: [], returnValue: ReturnValue.fromBuffer(answer) } as never;
      },
      async getInstanceInfo(a: ContractAddress.Type) {
        calls.push(`instance <${a.index},${a.subindex}>`);
        return { name: { value: "init_CIS-8004" } } as never;
      },
      async getBlockInfo() {
        return { blockSlotTime: new Date(CHAIN_MS) } as never;
      },
      async getAccountInfo(a: AccountAddress.Type) {
        calls.push(`balance ${a.address}`);
        // The agent's one key, for the facilitator's check of its claims.
        // The node names an account by its canonical address, which needn't
        // be the alias the guard holds: here it never is.
        const bytes = Buffer.from(a.decodedAddress);
        bytes[31] ^= 1;
        return {
          accountAddress: AccountAddress.fromBuffer(bytes),
          accountAmount: CcdAmount.fromMicroCcd(over.balance ?? 0n),
          accountThreshold: 1,
          accountCredentials: {
            0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: "Ed25519", verifyKey: AGENT_PUB } } } } } },
          },
        } as never;
      },
      async getNextAccountNonce(a: AccountAddress.Type) {
        calls.push(`nonce ${a.address}`);
        return { nonce: SequenceNumber.create(9n), allFinal: true } as never;
      },
      async getBlockItemStatus(h: TransactionHash.Type) {
        looks += 1;
        calls.push(`status ${looks}`);
        if (looks === 1) {
          return { status: TransactionStatusEnum.Committed, outcomes: [] } as never;
        }
        return {
          status: TransactionStatusEnum.Finalized,
          outcome: {
            blockHash: BlockHash.fromHexString("ee".repeat(32)),
            summary: {
              type: TransactionSummaryType.AccountTransaction,
              hash: h,
              index: 0n,
              energyCost: Energy.create(1800n),
              cost: 1n,
              sender: AccountAddress.fromBase58(BOB),
              transactionType: TransactionKindString.Update,
              events: [
                // The transfer the vectors' Paid event (and the x402 test's)
                // records: 1.5 CCD from the guard to BOB.
                { tag: TransactionEventTag.Interrupted, address: guardAddr, events: [] },
                { tag: TransactionEventTag.Transferred, from: guardAddr, to: AccountAddress.fromBase58(BOB), amount: CcdAmount.fromMicroCcd(1_500_000n) },
                { tag: TransactionEventTag.Resumed, address: guardAddr, success: true },
                {
                  tag: TransactionEventTag.Updated,
                  address: guardAddr,
                  instigator: { type: "AddressAccount", address: AccountAddress.fromBase58(BOB) },
                  amount: CcdAmount.zero(),
                  contractVersion: 1,
                  message: over.sent?.() ?? guardParameter("pay"),
                  receiveName: ReceiveName.fromString("ccd_spend_guard.pay"),
                  events: (over.events ?? [paidEvent]).map((e) => ContractEvent.fromHexString(e)),
                },
              ],
            },
          },
        } as never;
      },
    },
  };
}

function cosigning(): { facilitator: Facilitator; seen: string[] } {
  const seen: string[] = [];
  const sponsorKey = agentSigner();
  return {
    seen,
    facilitator: {
      async sponsor(signed) {
        seen.push(signed);
        const copy = Transaction.fromJSONString(signed, Transaction.signableFromJSON);
        return { kind: "sponsored", transaction: Transaction.toJSONString(await Transaction.sponsor(copy as never, sponsorKey)) };
      },
    },
  };
}

const settings: CcdSettings = readSettings(ENV);

test("it won't start on mainnet, for another agent, with CCD on the agent, or with the owner as sponsor", async () => {
  const f = cosigning().facilitator;
  const main = client({ genesis: MAINNET_GENESIS });
  await assert.rejects(startCcdPay(settings, { client: main.client as never, schema, facilitator: f }), /refusing to run on mainnet/);
  assert.deepEqual(main.calls, ["genesis"]);
  await assert.rejects(
    startCcdPay({ ...settings, agent: ALICE, sponsor: SPONSOR }, { client: client().client as never, schema, facilitator: f }),
    /the guard's agent is 3Cn4/,
  );
  await assert.rejects(
    startCcdPay(settings, { client: client({ balance: 1n }).client as never, schema, facilitator: f }),
    /holds 0\.000001 CCD/,
  );
  await startCcdPay({ ...settings, allowedMicroCcd: 1n }, { client: client({ balance: 1n }).client as never, schema, facilitator: f });
  await assert.rejects(
    startCcdPay({ ...settings, sponsor: ALICE }, { client: client().client as never, schema, facilitator: f }),
    /the facilitator's account is the guard's owner or approver/,
  );
  // The vectors' approver.
  await assert.rejects(
    startCcdPay({ ...settings, sponsor: APPROVER }, { client: client().client as never, schema, facilitator: f }),
    /the facilitator's account is the guard's owner or approver/,
  );
});

test("a local chain is neither mainnet nor testnet, and it starts", async () => {
  const local = client({ genesis: "12".repeat(32) });
  await startCcdPay(settings, { client: local.client as never, schema, facilitator: cosigning().facilitator });
  assert.deepEqual(local.calls, ["genesis", "invoke ccd_spend_guard.view", `balance ${BOB}`]);
});

test("one payment end to end: signed by the agent, co-signed by our facilitator, read from our node", async () => {
  // The vectors' Paid event is for agent 5 paying BOB (written from the
  // guard's types, not a real payment); the direct input below names it.
  const c = client({ entries: payee() });
  const f = cosigning();
  const run = await startCcdPay(settings, { client: c.client as never, schema, facilitator: f.facilitator, signer: agentSigner() });
  const r = await run({ payee_agent: "5", pay_to: BOB, amount: "1.5", reference: "ab".repeat(32), expires_in_s: 600 });
  assert.equal(r.status, "paid", r.text);
  assert.match(r.text, /^paid: 1\.5 CCD to 3Cn4.* \(agent 5\) \(request \d+\)\ntransaction [0-9a-f]{64}$/);
  assert.equal(f.seen.length, 1);
  const tx = JSON.parse(f.seen[0]);
  assert.equal(tx.header.sender, BOB);
  assert.equal(tx.header.nonce, 9);
  assert.equal(tx.header.sponsor.account, SPONSOR);
  assert.equal(tx.header.expiry, Math.floor(CHAIN_MS / 1000) + 60);
  assert.deepEqual(c.calls.slice(3), [`nonce ${BOB}`, "status 1", "status 2"]);

  // An x402 challenge naming our facilitator as fee payer goes to it; one
  // naming another doesn't. (The vectors' Paid event carries another
  // reference than this challenge's hash, so its outcome reads as unknown.)
  const accepted = { scheme: "exact", network: TESTNET, amount: "1500000", asset: "CCD", payTo: BOB, maxTimeoutSeconds: 60, extra: { feePayer: SPONSOR, agentRegistry: "<12802,0>", agentTokenId: "5" } };
  const challenge = { x402Version: 2, resource: { url: "https://api.example.test/data" }, accepts: [accepted], extensions: PAYEE_EXT() };
  const x = await run({ x402: challenge, url: ASKED });
  assert.equal(f.seen.length, 2);
  assert.equal(x.status, "unknown");
  assert.match(x.text, /another reference/);
  const elsewhere = { ...challenge, accepts: [{ ...accepted, extra: { ...accepted.extra, feePayer: ALICE } }] };
  await assert.rejects(run({ x402: elsewhere, url: ASKED }), /extra\.feePayer "35G8.*" is not our facilitator/);
  assert.equal(f.seen.length, 2);

  // Refused input never reaches the facilitator.
  await assert.rejects(run({ payee_agent: "5", pay_to: BOB, amount: "0" }), /zero|amount/i);
  await assert.rejects(run({ x402: {}, amount: "1" }), /comes with url, or with paid_tx/);
  assert.equal(f.seen.length, 2);
});

/** The guard's `Paid` for agent 5 paying BOB 1.5 CCD, with `reference`,
 * written byte by byte (the vectors pin the layout). */
function paidWith(reference: Uint8Array): string {
  const u64 = (n: bigint) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(n);
    return b;
  };
  return Buffer.concat([
    Buffer.from([2]),
    u64(7n),
    Buffer.from([8]),
    u64(5n),
    Buffer.from(AccountAddress.fromBase58(BOB).decodedAddress),
    u64(1_500_000n),
    Buffer.from(reference),
    Buffer.from([0]),
  ]).toString("hex");
}

test("x402 end to end: the tool pays, and our facilitator verifies and settles its PAYMENT-SIGNATURE once", async () => {
  for (const [genesis, network] of [
    [TESTNET_GENESIS, TESTNET],
    ["12".repeat(32), "ccd:12121212121212121212121212121212"],
  ]) {
    const resource = { url: "https://api.example.test/data", mimeType: "application/json" };
    const accepted = { scheme: "exact", network, amount: "1500000", asset: "CCD", payTo: BOB, maxTimeoutSeconds: 60, extra: { feePayer: SPONSOR, agentRegistry: "<12802,0>", agentTokenId: "5" } };
    // The node reports the transaction the tool sent, its expiry included.
    const f = cosigning();
    const c = client({ genesis, events: [paidWith(challengeReference(2, resource, accepted))], entries: payee(network), sent: () => sentParameter(f.seen) });
    const run = await startCcdPay(settings, { client: c.client as never, schema, facilitator: f.facilitator, signer: agentSigner() });
    const r = await run({ x402: { x402Version: 2, resource, accepts: [accepted], extensions: PAYEE_EXT(network) }, url: ASKED });
    assert.equal(r.status, "paid", r.text);
    // The request expires with the challenge: chain time plus its 60 s,
    // which our facilitator accepts (n19).
    assert.equal(Buffer.from(Parameter.toBuffer(sentParameter(f.seen)!)).readBigUInt64LE(81), BigInt(CHAIN_MS) + 60_000n);
    const m = /\nx402 PAYMENT-SIGNATURE ([A-Za-z0-9+/=]+)$/.exec(r.text);
    assert.ok(m, r.text);
    const payment = JSON.parse(Buffer.from(m[1], "base64").toString("utf8"));
    assert.deepEqual(Object.keys(payment.payload), ["txHash", "claim"]);
    assert.deepEqual({ ...payment, payload: { txHash: payment.payload.txHash } }, { x402Version: 2, resource, accepted, payload: { txHash: r.tx_hash } });

    // The resource server hands it to our facilitator with its own
    // requirements; the facilitator reads the payment from the chain, and
    // the claim against the agent's keys.
    const node = { ...grpcSenderNode(c.client as never), accountInfo: (a: string) => c.client.getAccountInfo(AccountAddress.fromBase58(a)) as never };
    const deps = { guard: settings.guard, registry: "<12802,0>", sponsor: SPONSOR, network, types: eventType(schema), agent: BOB, node };
    const request = { x402Version: 2, paymentPayload: payment, paymentRequirements: accepted };
    assert.deepEqual(await verifyPayment(request, deps), { isValid: true, payer: "<1,7>" }, network);
    const store = memoryStore();
    // Someone who saw the hash on chain, without the agent's key, can't
    // take it first.
    const stripped = { ...request, paymentPayload: { ...payment, payload: { txHash: r.tx_hash } } };
    assert.equal((await settlePayment(stripped, { ...deps, store })).success, false);
    assert.equal((await settlePayment(request, { ...deps, store })).success, true);
    assert.equal((await settlePayment(request, { ...deps, store })).success, false);

    // A challenge naming another chain than this one isn't paid.
    const other = { ...accepted, network: network === TESTNET ? "ccd:12121212121212121212121212121212" : TESTNET };
    await assert.rejects(run({ x402: { x402Version: 2, resource, accepts: [other], extensions: PAYEE_EXT(network) }, url: ASKED }), /network/);
  }
  // With a buyer card configured, a seller asking for a badge gets it, once
  // our entry in the registry backs it.
  const dir = mkdtempSync(join(tmpdir(), "csg-card-"));
  writeFileSync(join(dir, "card.json"), CARD);
  const bResource = { url: "https://api.example.test/data" };
  const bAccepted = { scheme: "exact", network: TESTNET, amount: "1500000", asset: "CCD", payTo: BOB, maxTimeoutSeconds: 60, extra: { agentRegistry: "<12802,0>", agentTokenId: "5" } };
  const asks = { "concordium-buyer-badge": { info: { required: true, registry: "<12802,0>" }, schema: {} } };
  const carding = client({ events: [paidWith(challengeReference(2, bResource, bAccepted))], entry: entryBytes(CARD), entries: payee() });
  const withCard = await startCcdPay(
    { ...settings, buyer: { agentTokenId: "1552", cardFile: join(dir, "card.json") } },
    { client: carding.client as never, schema, facilitator: cosigning().facilitator, signer: agentSigner() },
  );
  const carded = await withCard({ x402: { x402Version: 2, resource: bResource, accepts: [bAccepted], extensions: { ...asks, ...PAYEE_EXT() } }, url: ASKED });
  const sent = JSON.parse(Buffer.from(/\nx402 PAYMENT-SIGNATURE ([A-Za-z0-9+/=]+)$/.exec(carded.text)![1], "base64").toString("utf8"));
  assert.deepEqual(sent.extensions["concordium-buyer-badge"].info, { required: true, registry: "<12802,0>", agentTokenId: "1552", card: Buffer.from(CARD).toString("base64") });
  // Our entry was read from the registry the guard names, as a seller reads it.
  assert.ok(carding.calls.includes("instance <12802,0>"), carding.calls.join("\n"));
  assert.ok(carding.calls.includes("invoke CIS-8004.agentOf"), carding.calls.join("\n"));
  // Revoked by the owner: the same challenge isn't paid.
  const revoked = client({ entry: entryBytes(CARD, true), entries: payee() });
  const run2 = await startCcdPay(
    { ...settings, buyer: { agentTokenId: "1552", cardFile: join(dir, "card.json") } },
    { client: revoked.client as never, schema, facilitator: cosigning().facilitator, signer: agentSigner() },
  );
  await assert.rejects(run2({ x402: { x402Version: 2, resource: bResource, accepts: [bAccepted], extensions: { ...asks, ...PAYEE_EXT() } }, url: ASKED }), /ours doesn't hold \(the entry is revoked\): nothing was paid/);
  assert.ok(!revoked.calls.some((c) => c.startsWith("nonce")), "nothing signed");
  // Without one, the same challenge isn't paid.
  const bare = await startCcdPay(settings, { client: client().client as never, schema, facilitator: cosigning().facilitator, signer: agentSigner() });
  await assert.rejects(bare({ x402: { x402Version: 2, resource: bResource, accepts: [bAccepted], extensions: asks } }), /no Agent Card configured/);

  // A refused x402 payment carries no header.
  const c = client({ events: [vectors.events.find((v) => v.case === "Refused")!.hex], entries: payee() });
  const run = await startCcdPay(settings, { client: c.client as never, schema, facilitator: cosigning().facilitator, signer: agentSigner() });
  const accepted = { scheme: "exact", network: TESTNET, amount: "1500000", asset: "CCD", payTo: BOB, maxTimeoutSeconds: 60, extra: { agentRegistry: "<12802,0>", agentTokenId: "5" } };
  const refused = await run({ x402: { x402Version: 2, resource: { url: ASKED }, accepts: [accepted], extensions: PAYEE_EXT() }, url: ASKED });
  assert.equal(refused.status, "refused", refused.text);
  assert.ok(!refused.text.includes("PAYMENT-SIGNATURE"));
});

test("csg-pay-mcp always checks the payee's card: no card, another server, or no url is never paid", async () => {
  const resource = { url: ASKED };
  const accepted = { scheme: "exact", network: TESTNET, amount: "1500000", asset: "CCD", payTo: BOB, maxTimeoutSeconds: 60, extra: { agentRegistry: "<12802,0>", agentTokenId: "5" } };
  const c = client({ events: [paidWith(challengeReference(2, resource, accepted))], entries: payee() });
  const f = cosigning();
  const run = await startCcdPay(settings, { client: c.client as never, schema, facilitator: f.facilitator, signer: agentSigner() });
  const challenge = { x402Version: 2, resource, accepts: [accepted], extensions: PAYEE_EXT() };
  await assert.rejects(run({ x402: { ...challenge, extensions: undefined } as never, url: ASKED }), /carries no concordium-payee-card extension.*nothing was paid/);
  await assert.rejects(run({ x402: challenge, url: "https://api-example.test/data" }), /the 402 from https:\/\/api-example\.test sells a resource/);
  await assert.rejects(run({ x402: challenge }), /give url/);
  assert.deepEqual(f.seen, [], "nothing went to the facilitator");
  assert.ok(!c.calls.some((x) => x.startsWith("nonce")), "nothing was signed");
  // Those were refused before the registry was asked; this one reads the
  // payee's entry from the guard's registry, through our node.
  assert.ok(!c.calls.includes("invoke CIS-8004.agentOf"), c.calls.join("\n"));
  const r = await run({ x402: challenge, url: ASKED });
  assert.equal(r.status, "paid", r.text);
  assert.equal(f.seen.length, 1);
  assert.ok(c.calls.includes("instance <12802,0>") && c.calls.includes("invoke CIS-8004.agentOf"), c.calls.join("\n"));
});

test("x402 paid_tx end to end: a payment made earlier is read from our node, claimed without signing a transaction, and our facilitator honours the claim", async () => {
  const resource = { url: "https://api.example.test/data" };
  const accepted = { scheme: "exact", network: TESTNET, amount: "1500000", asset: "CCD", payTo: BOB, maxTimeoutSeconds: 60, extra: { feePayer: SPONSOR, agentRegistry: "<12802,0>", agentTokenId: "5" } };
  const c = client({ events: [paidWith(challengeReference(2, resource, accepted))], entries: payee() });
  const f = cosigning();
  const run = await startCcdPay(settings, { client: c.client as never, schema, facilitator: f.facilitator, signer: agentSigner() });
  const challenge = { x402Version: 2, resource, accepts: [accepted], extensions: PAYEE_EXT() };
  const txHash = "e1".repeat(32);
  // A claim settles the payment, so csg-pay-mcp hands one only to a server
  // the payee's card lists: without url, or at another origin, nothing is
  // read or signed.
  await assert.rejects(run({ x402: challenge, paid_tx: txHash }), /give url.*no claim was signed, and nothing was paid again$/);
  await assert.rejects(run({ x402: challenge, url: "https://api-example.test/data", paid_tx: txHash }), /the 402 from https:\/\/api-example\.test sells a resource.*no claim was signed/);
  assert.ok(!c.calls.some((x) => x.startsWith("status")), c.calls.join("\n"));
  // The node's first answer is "not final yet": nothing is claimed.
  await assert.rejects(run({ x402: challenge, url: ASKED, paid_tx: txHash }), /isn't final yet/);
  const r = await run({ x402: challenge, url: ASKED, paid_tx: txHash });
  assert.equal(r.status, "paid", r.text);
  assert.deepEqual(f.seen, [], "nothing went to the facilitator");
  assert.ok(!c.calls.some((x) => x.startsWith("nonce")), "no transaction was signed");
  const payment = JSON.parse(Buffer.from(/\nx402 PAYMENT-SIGNATURE ([A-Za-z0-9+/=]+)$/.exec(r.text)![1], "base64").toString("utf8"));
  assert.equal(payment.payload.txHash, txHash);
  // The claim is the agent's, so our facilitator settles it, once.
  const node = { ...grpcSenderNode(c.client as never), accountInfo: (a: string) => c.client.getAccountInfo(AccountAddress.fromBase58(a)) as never };
  const deps = { guard: settings.guard, registry: "<12802,0>", sponsor: SPONSOR, network: TESTNET, types: eventType(schema), agent: BOB, node };
  const request = { x402Version: 2, paymentPayload: payment, paymentRequirements: accepted };
  assert.deepEqual(await verifyPayment(request, deps), { isValid: true, payer: "<1,7>" });
  const store = memoryStore();
  assert.equal((await settlePayment(request, { ...deps, store })).success, true);
  // Another price is another challenge, which that transaction didn't pay.
  await assert.rejects(run({ x402: { ...challenge, accepts: [{ ...accepted, amount: "1500001" }] }, url: ASKED, paid_tx: txHash }), /didn't pay this challenge: the guard paid another amount/);
});

test("the buyer's card is read at start: 1 byte to 64 KiB, or it doesn't start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "csg-card-"));
  const f = cosigning().facilitator;
  const card = join(dir, "card.json");
  for (const [bytes, ok] of [
    [Buffer.alloc(0), false],
    [Buffer.alloc(1, 0x7b), true],
    [Buffer.alloc(65_536, 0x20), true],
    [Buffer.alloc(65_537, 0x20), false],
  ] as const) {
    writeFileSync(card, bytes);
    const start = startCcdPay({ ...settings, buyer: { agentTokenId: "1552", cardFile: card } }, { client: client().client as never, schema, facilitator: f });
    if (ok) await start;
    else await assert.rejects(start, /CSG_BUYER_CARD must be an Agent Card of 1 to 65536 bytes/, String(bytes.length));
  }
  await assert.rejects(
    startCcdPay({ ...settings, buyer: { agentTokenId: "1552", cardFile: join(dir, "missing.json") } }, { client: client().client as never, schema, facilitator: f }),
    /ENOENT/,
  );
});
