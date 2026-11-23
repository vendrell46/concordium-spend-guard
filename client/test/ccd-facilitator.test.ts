// Our facilitator's `/sponsor` against mocks of its node, with keys made
// here, and then the agent's sender and the facilitator wired together:
// both must arrive at the same transaction hash. No account, no node, no
// funds.

import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  AccountAddress,
  Transaction,
  TransactionHash,
  TransactionKindString,
  TransactionSummaryType,
  buildBasicAccountSigner,
} from "@concordium/web-sdk";

import { loadSchema } from "../src/ccd-guard.ts";
import type { Invoked } from "../src/ccd-node.ts";
import { type FacilitatorNode, MAX_TIMEOUT_S, sponsorPay } from "../src/ccd-facilitator.ts";
import { ccdSender } from "../src/ccd-send.ts";
import type { SenderNode } from "../src/ccd-send.ts";
import { signPay } from "../src/ccd-sign.ts";

const AGENT = "3Cn4s3SJMEXMTroMva4pEM5WGER1CVKtj1nk6ypKwg7AJV6JqA";
const SPONSOR = "35G83kEaPTNk9DkdkbXtGyRiBvZpxAbqgYSzdLMfJLkKwHU7TE";
const GUARD = { index: 1n, subindex: 7n };
const CHAIN_MS = 1_795_000_000_400;
const NOW_S = BigInt(Math.floor(CHAIN_MS / 1000));
const PARAM = Uint8Array.from([1, 2, 3]);
const schema = loadSchema();

const vectors = JSON.parse(readFileSync(new URL("../../concordium/vectors/client.json", import.meta.url), "utf8")) as {
  return_values: { entrypoint?: string; case: string; hex: string }[];
};
const outcome = (c: string) =>
  Buffer.from(vectors.return_values.find((v) => v.entrypoint === "pay" && v.case === c)!.hex, "hex");

function key() {
  const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  return {
    signer: buildBasicAccountSigner(Buffer.from(jwk.d!, "base64url").toString("hex")),
    pub: Buffer.from(jwk.x!, "base64url").toString("hex"),
  };
}
const agentKey = key();
const sponsorKey = key();

/** Account info with one credential holding one key. */
function accountInfo(address: string, pub: string) {
  return {
    accountAddress: AccountAddress.fromBase58(address),
    accountThreshold: 1,
    accountCredentials: {
      0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: "Ed25519", verifyKey: pub } } } } } },
    },
  } as never;
}

function facilitatorNode(over: { dry?: Invoked; pub?: string; submit?: () => Promise<string> } = {}) {
  const calls: string[] = [];
  const submitted: Transaction.Finalized[] = [];
  const node: FacilitatorNode = {
    guard: {
      async invoke(entrypoint, parameter, invoker) {
        calls.push(`invoke ${entrypoint} ${Buffer.from(parameter).toString("hex")} as ${invoker}`);
        return over.dry ?? { kind: "ok", returnValue: outcome("Paid") };
      },
      chainTimeMs: async () => CHAIN_MS,
    },
    async accountInfo(address) {
      calls.push(`keys ${address}`);
      return accountInfo(address, over.pub ?? agentKey.pub);
    },
    async submit(tx) {
      calls.push("submit");
      submitted.push(tx);
      if (over.submit !== undefined) {
        return over.submit();
      }
      return Buffer.from(Transaction.getAccountTransactionHash(tx)).toString("hex");
    },
  };
  return { node, calls, submitted };
}

const options = (node: FacilitatorNode) => ({ guard: GUARD, agent: AGENT, sponsor: SPONSOR, signer: sponsorKey.signer, schema, node });
const signed = await signPay({ guard: GUARD, agent: AGENT, sponsor: SPONSOR, nonce: 42n, expiryS: NOW_S + 60n, parameter: PARAM }, agentKey.signer);

test("a guarded pay that passes: dry-run as the agent, its signature checked, co-signed and submitted", async () => {
  const f = facilitatorNode();
  const r = await sponsorPay(signed, options(f.node));
  assert.equal(r.kind, "sponsored");
  const { transaction, txHash, dryRun } = r as Extract<typeof r, { kind: "sponsored" }>;
  assert.equal(dryRun, "Paid");
  assert.deepEqual(f.calls, [`invoke pay 010203 as ${AGENT}`, `keys ${AGENT}`, "submit"]);
  // What it sends back is what it submitted, with our signature added.
  const back = JSON.parse(transaction);
  assert.deepEqual(back.signatures.sender, JSON.parse(signed).signatures.sender);
  assert.match(back.signatures.sponsor["0"]["0"], /^[0-9a-f]{128}$/);
  assert.equal(txHash, Buffer.from(Transaction.getAccountTransactionHash(f.submitted[0])).toString("hex"));
  // Our signature verifies against our key, over the same digest.
  const t = Transaction.fromJSONString(transaction, Transaction.signableFromJSON) as never as { signatures: { sponsor: never } };
  assert.equal(await Transaction.verifySignature(t as never, t.signatures.sponsor, accountInfo(SPONSOR, sponsorKey.pub)), true);
  // The signed transaction we were given is unchanged.
  assert.equal(JSON.parse(signed).signatures.sponsor, undefined);
});

test("refused and held requests are sponsored too, so each leaves its event", async () => {
  for (const c of ["Refused", "Held"]) {
    const r = await sponsorPay(signed, options(facilitatorNode({ dry: { kind: "ok", returnValue: outcome(c) } }).node));
    assert.equal(r.kind, "sponsored", c);
    assert.equal((r as { dryRun: string }).dryRun, c);
  }
});

test("nothing is signed or submitted for a call the guard won't run, or can't be read", async () => {
  const cases: [string, Invoked, RegExp][] = [
    ["paused", { kind: "reject", code: -14, returnValue: null }, /the guard wouldn't run it: Paused/],
    ["not the agent", { kind: "reject", code: -3, returnValue: null }, /wouldn't run it: NotAgent/],
    ["an unknown code", { kind: "reject", code: -99, returnValue: null }, /wouldn't run it: code -99/],
    ["a failed run", { kind: "failed", why: "OutOfEnergy" }, /the dry run failed: OutOfEnergy/],
    ["an answer with a byte more", { kind: "ok", returnValue: Buffer.concat([outcome("Paid"), Buffer.from([0])]) }, /can't be read: Paid: expected 49 bytes, got 50/],
    ["not an answer", { kind: "ok", returnValue: Uint8Array.from([9]) }, /can't be read/],
    ["Expired, which pay never answers", { kind: "ok", returnValue: outcome("Expired") }, /answered Expired/],
  ];
  for (const [name, dry, why] of cases) {
    const f = facilitatorNode({ dry });
    const r = await sponsorPay(signed, options(f.node));
    assert.equal(r.kind, "refused", name);
    assert.match((r as { why: string }).why, why, name);
    assert.ok(!f.calls.includes("submit"), name);
  }
});

test("a signature that doesn't verify against the agent's keys on chain is refused", async () => {
  const f = facilitatorNode({ pub: key().pub });
  const r = await sponsorPay(signed, options(f.node));
  assert.deepEqual(r, { kind: "refused", why: "the agent's signature doesn't verify against its keys on chain" });
  assert.ok(!f.calls.includes("submit"));
});

test("the structural check comes first: a transaction for another sponsor is never dry-run", async () => {
  const other = await signPay({ guard: GUARD, agent: AGENT, sponsor: AccountAddress.fromBuffer(Buffer.alloc(32, 7)).address, nonce: 1n, expiryS: NOW_S + 60n, parameter: PARAM }, agentKey.signer);
  const f = facilitatorNode();
  const r = await sponsorPay(other, options(f.node));
  assert.equal(r.kind, "refused");
  assert.match((r as { why: string }).why, /doesn't name us as its sponsor/);
  assert.deepEqual(f.calls, []);
  // Expiry against our chain time: the sender's 60 s, with 30 s for its
  // node being ahead of ours.
  assert.equal(MAX_TIMEOUT_S, 90n);
  const at = (s: bigint) => signPay({ guard: GUARD, agent: AGENT, sponsor: SPONSOR, nonce: 1n, expiryS: NOW_S + s, parameter: PARAM }, agentKey.signer);
  assert.equal((await sponsorPay(await at(90n), options(f.node))).kind, "sponsored");
  assert.match((await sponsorPay(await at(91n), options(f.node)) as { why: string }).why, /more than 90 s ahead/);
  assert.equal((await sponsorPay(await at(91n), { ...options(f.node), maxTimeoutS: 91n })).kind, "sponsored");
});

test("a failed submission after co-signing is an error, not a refusal", async () => {
  const f = facilitatorNode({ submit: async () => { throw new Error("UNAVAILABLE"); } });
  await assert.rejects(sponsorPay(signed, options(f.node)), /UNAVAILABLE/);
});

test("the agent's sender and our facilitator arrive at the same hash, and the payment is read from it", async () => {
  const f = facilitatorNode();
  let hashOnChain = "";
  const senderNode: SenderNode = {
    nextNonce: async () => ({ nonce: 42n, allFinal: true }),
    chainTimeMs: async () => CHAIN_MS,
    async status(hash) {
      // Final once the facilitator has submitted it, under the hash it got.
      if (hash !== hashOnChain) {
        return { kind: "absent" };
      }
      return {
        kind: "finalized",
        // A failed run is the simplest summary to build; the decision
        // itself is ccd-pay's to read (tested there).
        summary: {
          type: TransactionSummaryType.AccountTransaction,
          hash: TransactionHash.fromHexString(hash),
          sender: AccountAddress.fromBase58(AGENT),
          transactionType: TransactionKindString.Failed,
          rejectReason: null,
        } as never,
      };
    },
  };
  const sender = ccdSender({
    guard: GUARD,
    agent: AGENT,
    signer: agentKey.signer,
    sponsor: SPONSOR,
    node: senderNode,
    facilitator: {
      async sponsor(tx) {
        const r = await sponsorPay(tx, options(f.node));
        if (r.kind === "sponsored") {
          hashOnChain = r.txHash;
          return { kind: "sponsored", transaction: r.transaction };
        }
        return r;
      },
    },
    pollMs: 1,
  });
  const r = await sender.pay(PARAM, 60);
  assert.notEqual(hashOnChain, "");
  assert.equal(r.tx_hash, hashOnChain);
  assert.equal(r.kind, "rejected");
});
