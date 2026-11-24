// The sender against a mock node and a mock facilitator, with keys made
// here: the nonce, the hand-over, the co-signed transaction checked and
// hashed on our side, and the summary read from our own node by that hash.
// No account, no node, no funds.

import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";

import {
  AccountAddress,
  CcdAmount,
  ContractAddress,
  ContractEvent,
  Energy,
  Parameter,
  ReceiveName,
  SequenceNumber,
  Transaction,
  TransactionEventTag,
  TransactionExpiry,
  TransactionHash,
  TransactionKindString,
  TransactionSummaryType,
  buildBasicAccountSigner,
} from "@concordium/web-sdk";

import type { Facilitator, Handover, ItemStatus, SenderNode } from "../src/ccd-send.ts";
import { FINALITY_MARGIN_MS, ccdSender, cosignedHash } from "../src/ccd-send.ts";
import { signPay } from "../src/ccd-sign.ts";

const AGENT = "3Cn4s3SJMEXMTroMva4pEM5WGER1CVKtj1nk6ypKwg7AJV6JqA";
const SPONSOR = "35G83kEaPTNk9DkdkbXtGyRiBvZpxAbqgYSzdLMfJLkKwHU7TE";
const GUARD = { index: 1n, subindex: 7n };
const CHAIN_MS = 1_795_000_000_400;
const PARAM = Uint8Array.from([1, 2, 3]);

function key() {
  const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  return buildBasicAccountSigner(Buffer.from(jwk.d!, "base64url").toString("hex"));
}
const agentKey = key();
const sponsorKey = key();

/** What our facilitator does when it agrees: co-sign a fresh copy (the
 * SDK's `sponsor` adds the signature to the object it's given). */
async function cosign(signed: string, signer = sponsorKey): Promise<string> {
  const copy = Transaction.fromJSONString(signed, Transaction.signableFromJSON);
  return Transaction.toJSONString(await Transaction.sponsor(copy as never, signer));
}

function hashOf(cosigned: string): string {
  const t = Transaction.fromJSONString(cosigned, Transaction.signableFromJSON);
  return Buffer.from(Transaction.getAccountTransactionHash(Transaction.finalize(t))).toString("hex");
}

/** A paying `pay`'s summary, as the node gives it, under `hash`. */
function paidSummary(hash: string, sender = AGENT, events = ["aa"]) {
  return {
    type: TransactionSummaryType.AccountTransaction,
    hash: TransactionHash.fromHexString(hash),
    index: 0n,
    energyCost: Energy.create(1800n),
    cost: 1n,
    sender: AccountAddress.fromBase58(sender),
    transactionType: TransactionKindString.Update,
    events: [
      {
        tag: TransactionEventTag.Updated,
        address: ContractAddress.create(1n, 7n),
        instigator: { type: "AddressAccount", address: AccountAddress.fromBase58(sender) },
        amount: CcdAmount.zero(),
        contractVersion: 1,
        message: Parameter.fromBuffer(PARAM),
        receiveName: ReceiveName.fromString("ccd_spend_guard.pay"),
        events: events.map((e) => ContractEvent.fromHexString(e)),
      },
    ],
  } as never;
}

interface World {
  log: string[];
  signed: string[];
  node: SenderNode;
  facilitator: Facilitator;
  clock: { ms: number };
}

/** A node whose nonce moves on once a transaction is final, and a
 * facilitator that co-signs; either can be overridden. */
function world(
  over: {
    nonce?: () => Promise<{ nonce: bigint; allFinal: boolean }>;
    status?: (hash: string, polls: number) => Promise<ItemStatus>;
    handover?: (signed: string) => Promise<Handover>;
  } = {},
): World {
  const log: string[] = [];
  const signed: string[] = [];
  const clock = { ms: 1_000_000 };
  let next = 42n;
  const polls = new Map<string, number>();
  const node: SenderNode = {
    nextNonce: over.nonce ?? (async () => (log.push(`nonce ${next}`), { nonce: next, allFinal: true })),
    chainTimeMs: async () => CHAIN_MS,
    async status(hash) {
      const n = (polls.get(hash) ?? 0) + 1;
      polls.set(hash, n);
      log.push(`status ${n}`);
      if (over.status !== undefined) {
        return over.status(hash, n);
      }
      if (n === 1) {
        return { kind: "pending" };
      }
      next += 1n;
      return { kind: "finalized", summary: paidSummary(hash) };
    },
  };
  const facilitator: Facilitator = {
    async sponsor(tx) {
      signed.push(tx);
      log.push("handover");
      return over.handover === undefined ? { kind: "sponsored", transaction: await cosign(tx) } : over.handover(tx);
    },
  };
  return { log, signed, node, facilitator, clock };
}

function senderFor(w: World, extra: Record<string, unknown> = {}) {
  return ccdSender({
    guard: GUARD,
    agent: AGENT,
    signer: agentKey,
    sponsor: SPONSOR,
    node: w.node,
    facilitator: w.facilitator,
    pollMs: 1_000,
    now: () => w.clock.ms,
    sleep: async (ms: number) => {
      w.clock.ms += ms;
    },
    ...extra,
  });
}

test("a payment: our nonce, our sponsor, a short expiry, and the outcome read by our own hash", async () => {
  const w = world();
  const r = await senderFor(w).pay(PARAM, 60);
  assert.equal(w.signed.length, 1);
  const tx = JSON.parse(w.signed[0]);
  assert.equal(tx.header.nonce, 42);
  assert.deepEqual(tx.header.sponsor, { account: SPONSOR, numSignatures: 1 });
  assert.equal(tx.header.expiry, Math.floor(CHAIN_MS / 1000) + 60);
  assert.equal(tx.payload.message, "010203");
  assert.equal(tx.signatures.sponsor, undefined);
  // The hash is of the co-signed transaction: computed by us, not told.
  const expected = hashOf(await cosign(w.signed[0]));
  assert.deepEqual(r, { kind: "final", events: ["aa"], tx_hash: expected });
  assert.deepEqual(w.log, ["nonce 42", "handover", "status 1", "status 2"]);
});

test("the hash covers the sponsor's signature: another sponsor key, another transaction", async () => {
  const w = world();
  const signed = await signPay({ guard: GUARD, agent: AGENT, sponsor: SPONSOR, nonce: 1n, expiryS: 100n, parameter: PARAM }, agentKey);
  assert.notEqual(hashOf(await cosign(signed)), hashOf(await cosign(signed, key())));
  assert.equal(cosignedHash(signed, await cosign(signed)), hashOf(await cosign(signed)));
  assert.equal(w.log.length, 0);
});

test("the SDK's sponsor() changes the transaction it's given, so the facilitator must co-sign a copy", async () => {
  const signed = await signPay({ guard: GUARD, agent: AGENT, sponsor: SPONSOR, nonce: 1n, expiryS: 100n, parameter: PARAM }, agentKey);
  const t = Transaction.fromJSONString(signed, Transaction.signableFromJSON);
  await Transaction.sponsor(t as never, sponsorKey);
  assert.equal(Object.keys((t as { signatures: { sponsor?: object } }).signatures.sponsor ?? {}).length, 1);
  // And the SDK finalizes a sponsored transaction with no sponsor signature:
  // the sender's own check is what refuses it.
  assert.doesNotThrow(() => Transaction.finalize(Transaction.fromJSONString(signed, Transaction.signableFromJSON)));
});

test("an earlier transaction not final yet: nothing is signed or handed over", async () => {
  const w = world({ nonce: async () => ({ nonce: 43n, allFinal: false }) });
  await assert.rejects(senderFor(w).pay(PARAM, 60), /not final yet.*nothing was signed/);
  assert.deepEqual(w.signed, []);
});

test("a refusal by the facilitator: nothing can run, and it says when the transaction expires", async () => {
  const w = world({ handover: async () => ({ kind: "refused", why: "dry run: Refused" }) });
  const r = await senderFor(w).pay(PARAM, 60);
  const expiry = new Date((Math.floor(CHAIN_MS / 1000) + 60) * 1000).toISOString();
  assert.deepEqual(r, {
    kind: "rejected",
    code: null,
    why: `the facilitator refused to sponsor it (dry run: Refused); unsponsored, it can't run, and it expires ${expiry}`,
    tx_hash: null,
  });
  assert.ok(!w.log.some((l) => l.startsWith("status")));
});

test("no answer from the facilitator is unknown: it holds our signed pay", async () => {
  const thrown = await senderFor(world({ handover: async () => { throw new Error("socket hang up"); } })).pay(PARAM, 60);
  assert.deepEqual(thrown, { kind: "unknown", why: "the facilitator didn't answer: socket hang up", tx_hash: null });
  const silent = await senderFor(world({ handover: () => new Promise(() => {}) }), { handoverMs: 5 }).pay(PARAM, 60);
  assert.deepEqual(silent, { kind: "unknown", why: "the facilitator didn't answer within 0.005 s", tx_hash: null });
});

test("a co-signed transaction that isn't ours plus the sponsor's signature is unknown, and never looked up", async () => {
  const other = await signPay({ guard: GUARD, agent: AGENT, sponsor: SPONSOR, nonce: 41n, expiryS: 100n, parameter: PARAM }, agentKey);
  const cases: [string, (signed: string) => Promise<string>, RegExp][] = [
    ["not a transaction", async () => "{}", /isn't a transaction/],
    ["another transaction", async () => cosign(other), /another transaction/],
    ["another parameter", async (s) => {
      const v = JSON.parse(s);
      v.payload.message = "010204";
      return cosign(JSON.stringify(v));
    }, /another transaction/],
    ["another sponsor", async (s) => {
      const v = JSON.parse(s);
      v.header.sponsor.account = AGENT;
      return cosign(JSON.stringify(v));
    }, /another transaction/],
    ["no sponsor signature", async (s) => s, /without its signature/],
    ["an unsponsored version 0 transaction", async () => {
      const v0 = Transaction.updateContract(
        { amount: CcdAmount.zero(), address: ContractAddress.create(1n, 7n), receiveName: ReceiveName.fromString("ccd_spend_guard.pay"), message: Parameter.fromBuffer(PARAM) },
        Energy.create(5000n),
      )
        .addMetadata({ sender: AccountAddress.fromBase58(AGENT), nonce: SequenceNumber.create(42n), expiry: TransactionExpiry.fromEpochSeconds(BigInt(Math.floor(CHAIN_MS / 1000) + 60)) })
        .build();
      return Transaction.toJSONString(await Transaction.sign(v0, agentKey));
    }, /a transaction of another version/],
    ["an empty sponsor signature map", async (s) => {
      const v = JSON.parse(s);
      v.signatures.sponsor = {};
      return JSON.stringify(v);
    }, /without its signature|isn't a transaction/],
    ["the agent's signature changed", async (s) => {
      const v = JSON.parse(await cosign(s));
      v.signatures.sender["0"]["0"] = "00".repeat(64);
      return JSON.stringify(v);
    }, /changed the agent's signature/],
    ["the agent's signatures written in another order, one of them changed", async (s) => {
      const v = JSON.parse(await cosign(s));
      v.signatures.sender = { "1": { "0": "00".repeat(64) }, "0": v.signatures.sender["0"] };
      return JSON.stringify(v);
    }, /changed the agent's signature|isn't a transaction/],
    ["an agent signature added", async (s) => {
      const v = JSON.parse(await cosign(s));
      v.signatures.sender["0"]["1"] = "00".repeat(64);
      return JSON.stringify(v);
    }, /changed the agent's signature/],
  ];
  for (const [name, back, why] of cases) {
    const w = world({ handover: async (s) => ({ kind: "sponsored", transaction: await back(s) }) });
    const r = await senderFor(w).pay(PARAM, 60);
    assert.equal(r.kind, "unknown", name);
    assert.match((r as { why: string }).why, why, name);
    assert.equal(r.tx_hash, null, name);
    assert.ok(!w.log.some((l) => l.startsWith("status")), name);
  }
});

test("a submission the facilitator couldn't confirm is followed by our own hash", async () => {
  const unsure = async (tx: string) => ({ kind: "unsure" as const, transaction: await cosign(tx), why: "the submission failed: UNAVAILABLE" });
  // It reached the chain after all: the outcome, as for any payment.
  const w = world({ handover: unsure });
  const r = await senderFor(w).pay(PARAM, 60);
  assert.deepEqual(r, { kind: "final", events: ["aa"], tx_hash: hashOf(await cosign(w.signed[0])) });
  // It never did: unknown, with our hash and the facilitator's reason.
  const gone = world({ handover: unsure, status: async () => ({ kind: "absent" }) });
  const g = await senderFor(gone).pay(PARAM, 60);
  assert.deepEqual(g, {
    kind: "unknown",
    why: "the facilitator's submission failed (the submission failed: UNAVAILABLE), and our node hasn't seen the transaction by the deadline",
    tx_hash: hashOf(await cosign(gone.signed[0])),
  });
  // A failed run is still read as one: nothing changed.
  const failed = world({ handover: unsure, status: async (hash) => ({ kind: "finalized", summary: { ...(paidSummary(hash) as object), transactionType: TransactionKindString.Failed, rejectReason: null } as never }) });
  assert.equal((await senderFor(failed).pay(PARAM, 60)).kind, "rejected");
  // Something that isn't ours co-signed: unknown, never looked up.
  const bad = world({ handover: async () => ({ kind: "unsure", transaction: "{}", why: "x" }) });
  const b = await senderFor(bad).pay(PARAM, 60);
  assert.deepEqual([b.kind, b.tx_hash], ["unknown", null]);
  assert.ok(!bad.log.some((l) => l.startsWith("status")));
});

test("never final by the deadline: unknown, with our hash, after the expiry and the margin", async () => {
  const w = world({ status: async () => ({ kind: "absent" }) });
  const start = w.clock.ms;
  const r = await senderFor(w).pay(PARAM, 60);
  const hash = hashOf(await cosign(w.signed[0]));
  assert.deepEqual(r, { kind: "unknown", why: "our node hasn't seen the transaction by the deadline", tx_hash: hash });
  // Polled until the next poll would pass expiry + margin, on this clock.
  assert.ok(w.clock.ms <= start + 60_000 + FINALITY_MARGIN_MS);
  assert.ok(w.clock.ms + 1_000 > start + 60_000 + FINALITY_MARGIN_MS);
  // Once a second: at 0 s, 1 s, ... 90 s.
  assert.equal(w.log.filter((l) => l.startsWith("status")).length, 91);
  const pending = await senderFor(world({ status: async () => ({ kind: "pending" }) }), { finalityMarginMs: 0 }).pay(PARAM, 5);
  assert.match((pending as { why: string }).why, /not final yet by the deadline/);
});

test("node errors are retried until the deadline, then named", async () => {
  const flaky = world({
    status: async (hash, n) => {
      if (n < 3) {
        throw new Error("UNAVAILABLE");
      }
      return { kind: "finalized", summary: paidSummary(hash) };
    },
  });
  const r = await senderFor(flaky).pay(PARAM, 60);
  assert.equal(r.kind, "final");
  const down = await senderFor(world({ status: async () => { throw new Error("UNAVAILABLE"); } }), { finalityMarginMs: 0 }).pay(PARAM, 3);
  assert.match((down as { why: string }).why, /^our node: UNAVAILABLE by the deadline$/);
});

test("a node that never answers doesn't hold the tool past the deadline", async () => {
  // Real time here: the node's answer never comes, so only the deadline ends it.
  const w = world({ status: () => new Promise(() => {}) });
  const start = Date.now();
  const r = await senderFor(w, { now: Date.now, sleep: undefined, finalityMarginMs: 0 }).pay(PARAM, 1);
  assert.equal(r.kind, "unknown");
  assert.equal((r as { why: string }).why, "our node didn't answer by the deadline");
  assert.notEqual(r.tx_hash, null);
  assert.ok(Date.now() - start < 5_000);
});

test("a finalized summary that can't be ours, or can't be read, is unknown", async () => {
  const cases: [string, (hash: string) => ItemStatus, RegExp][] = [
    ["unknown to the SDK", () => ({ kind: "finalized", summary: null }), /unknown to this SDK/],
    ["for another hash", () => ({ kind: "finalized", summary: paidSummary("cd".repeat(32)) }), /answered for another transaction/],
    ["from another account", (h) => ({ kind: "finalized", summary: paidSummary(h, SPONSOR) }), /another account's/],
  ];
  for (const [name, status, why] of cases) {
    const r = await senderFor(world({ status: async (h) => status(h) })).pay(PARAM, 60);
    assert.equal(r.kind, "unknown", name);
    assert.match((r as { why: string }).why, why, name);
    assert.notEqual(r.tx_hash, null, name);
  }
});

test("one payment at a time: the second reads its nonce after the first is final", async () => {
  const w = world();
  const s = senderFor(w);
  const [a, b] = await Promise.all([s.pay(PARAM, 60), s.pay(PARAM, 60)]);
  assert.equal(a.kind, "final");
  assert.equal(b.kind, "final");
  assert.deepEqual(w.log, ["nonce 42", "handover", "status 1", "status 2", "nonce 43", "handover", "status 1", "status 2"]);
  assert.deepEqual(w.signed.map((t) => JSON.parse(t).header.nonce), [42, 43]);
});

test("a payment refused before signing doesn't stall the next one", async () => {
  let first = true;
  const w = world({
    nonce: async () => {
      if (first) {
        first = false;
        throw new Error("UNAVAILABLE");
      }
      return { nonce: 7n, allFinal: true };
    },
  });
  const s = senderFor(w);
  const [a, b] = await Promise.allSettled([s.pay(PARAM, 60), s.pay(PARAM, 60)]);
  assert.equal(a.status, "rejected");
  assert.equal(b.status, "fulfilled");
  assert.equal(JSON.parse(w.signed[0]).header.nonce, 7);
});

test("an expiry that isn't a whole number of seconds ahead is refused before anything", async () => {
  for (const bad of [0, -1, 1.5, Number.NaN]) {
    const w = world();
    await assert.rejects(senderFor(w).pay(PARAM, bad), /whole number of seconds/);
    assert.deepEqual(w.log, []);
  }
  const w = world();
  assert.equal((await senderFor(w).pay(PARAM, 1)).kind, "final");
  assert.equal(JSON.parse(w.signed[0]).header.expiry, Math.floor(CHAIN_MS / 1000) + 1);
});
