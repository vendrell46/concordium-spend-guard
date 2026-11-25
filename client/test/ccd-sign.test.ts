// The agent's signed `pay` and the facilitator's structural check of it,
// with keys generated here: no account, no node, no funds.

import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";

import { AccountAddress, Transaction, buildBasicAccountSigner } from "@concordium/web-sdk";

import { PAY_ENERGY, checkSignedPay, sameAccount, signPay, transactionHash } from "../src/ccd-sign.ts";

const AGENT = "3Cn4s3SJMEXMTroMva4pEM5WGER1CVKtj1nk6ypKwg7AJV6JqA";
const SPONSOR = "35G83kEaPTNk9DkdkbXtGyRiBvZpxAbqgYSzdLMfJLkKwHU7TE";
const GUARD = { index: 1n, subindex: 7n };
const NOW = 1_795_000_000n;

function key() {
  const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  return {
    signer: buildBasicAccountSigner(Buffer.from(jwk.d!, "base64url").toString("hex")),
    pub: Buffer.from(jwk.x!, "base64url").toString("hex"),
  };
}

/** Account info with one credential holding one key, as the node would
 * give it for a fresh testnet account. */
function accountInfo(address: string, pub: string) {
  return {
    accountAddress: AccountAddress.fromBase58(address),
    accountThreshold: 1,
    accountCredentials: {
      0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: "Ed25519", verifyKey: pub } } } } } },
    },
  } as never;
}

/** An address of the same account: the first 29 bytes kept. */
function alias(address: string, last: number): string {
  const bytes = Buffer.from(AccountAddress.fromBase58(address).decodedAddress);
  bytes[31] = last;
  return AccountAddress.fromBuffer(bytes).address;
}

const agentKey = key();
const tx = { guard: GUARD, agent: AGENT, sponsor: SPONSOR, nonce: 42n, expiryS: NOW + 60n, parameter: Uint8Array.from([1, 2, 3]) };
const expected = { guard: GUARD, agent: AGENT, sponsor: SPONSOR, nowS: NOW, maxTimeoutS: 60n };
const json = await signPay(tx, agentKey.signer);

test("the signed pay has x402's shape: version 1, our sponsor named, its slot empty", () => {
  const v = JSON.parse(json);
  assert.equal(v.version, 1);
  assert.equal(v.header.sender, AGENT);
  assert.deepEqual(v.header.sponsor, { account: SPONSOR, numSignatures: 1 });
  assert.equal(v.header.nonce, 42);
  assert.equal(v.header.expiry, 1_795_000_060);
  assert.equal(v.header.executionEnergyAmount, 5000);
  assert.deepEqual(v.payload, { type: "update", amount: "0", address: { index: 1, subindex: 7 }, receiveName: "ccd_spend_guard.pay", message: "010203" });
  assert.deepEqual(Object.keys(v.signatures), ["sender"]);
  assert.match(v.signatures.sender["0"]["0"], /^[0-9a-f]{128}$/);
});

test("the facilitator's check gives back what was signed, and the agent's key verifies it", async () => {
  const checked = checkSignedPay(json, expected);
  assert.deepEqual(Buffer.from(checked.parameter), Buffer.from([1, 2, 3]));
  assert.equal(checked.nonce, 42n);
  assert.equal(checked.expiryS, NOW + 60n);
  const sig = checked.signable.signatures.sender;
  assert.equal(await Transaction.verifySignature(checked.signable, sig, accountInfo(AGENT, agentKey.pub)), true);
  assert.equal(await Transaction.verifySignature(checked.signable, sig, accountInfo(AGENT, key().pub)), false);
});

test("an expiry at the edge of the window passes, one second further doesn't", async () => {
  assert.equal(checkSignedPay(json, { ...expected, nowS: NOW + 59n }).expiryS, NOW + 60n);
  assert.throws(() => checkSignedPay(json, { ...expected, nowS: NOW + 60n }), /has expired/);
  assert.throws(() => checkSignedPay(json, { ...expected, maxTimeoutS: 59n }), /more than 59 s ahead/);
});

/** The signed JSON with one change, signed again so only that change is wrong. */
async function variant(change: (v: Record<string, any>) => void): Promise<string> {
  const v = JSON.parse(json);
  change(v);
  const rebuilt = Transaction.signableFromJSON(v);
  const resigned = { ...rebuilt, signatures: { sender: {} } } as never;
  return Transaction.toJSONString(await Transaction.sign(resigned, agentKey.signer));
}

const refusals: [string, (v: Record<string, any>) => void, RegExp][] = [
  ["another sender", (v) => (v.header.sender = SPONSOR), /the sender is 35G8.*not the guard's agent/],
  ["an alias of the agent", (v) => (v.header.sender = alias(AGENT, 1)), /not the guard's agent/],
  ["another sponsor", (v) => (v.header.sponsor.account = AGENT), /doesn't name us as its sponsor/],
  ["an alias of our sponsor", (v) => (v.header.sponsor.account = alias(SPONSOR, 9)), /doesn't name us as its sponsor/],
  ["two sponsor signatures", (v) => (v.header.sponsor.numSignatures = 2), /sponsor must sign once/],
  ["another contract", (v) => (v.payload.address = { index: 12802, subindex: 0 }), /isn't to the guard/],
  ["another instance", (v) => (v.payload.address = { index: 1, subindex: 8 }), /isn't to the guard/],
  ["another entrypoint", (v) => (v.payload.receiveName = "ccd_spend_guard.approve"), /calls ccd_spend_guard.approve, not ccd_spend_guard.pay/],
  ["CCD attached", (v) => (v.payload.amount = "1"), /sends CCD to the guard/],
  ["more energy", (v) => (v.header.executionEnergyAmount = Number(PAY_ENERGY) + 1), /asks for 5001 NRG/],
  ["expired", (v) => (v.header.expiry = Number(NOW)), /has expired/],
  ["too far ahead", (v) => (v.header.expiry = Number(NOW) + 61), /more than 60 s ahead/],
];
for (const [name, change, why] of refusals) {
  test(`refused, not sponsored: ${name}`, async () => {
    const edited = await variant(change);
    // The same rebuild with nothing changed passes, so only the change fails.
    assert.equal(checkSignedPay(await variant(() => {}), expected).nonce, 42n);
    assert.throws(() => checkSignedPay(edited, expected), why);
  });
}

test("the sender's own account as the sponsor is refused, at signing and at the check", async () => {
  await assert.rejects(signPay({ ...tx, sponsor: alias(AGENT, 3) }, agentKey.signer), /can't be the agent's own account/);
  const own = { ...expected, sponsor: alias(AGENT, 3) };
  const edited = await variant((v) => (v.header.sponsor.account = alias(AGENT, 3)));
  assert.throws(() => checkSignedPay(edited, own), /can't be the sender's own account/);
});

test("an unsigned, already sponsored, unsponsored or other transaction is refused", async () => {
  const v = JSON.parse(json);
  assert.throws(() => checkSignedPay(JSON.stringify({ ...v, signatures: { sender: {} } }), expected), /hasn't signed/);
  const signable = Transaction.signableFromJSON(v);
  const sponsored = await Transaction.sponsor(signable as never, key().signer);
  assert.throws(() => checkSignedPay(Transaction.toJSONString(sponsored), expected), /already sponsored/);
  const plain = Transaction.toJSONString(
    await Transaction.sign(
      Transaction.updateContract(
        { amount: (signable.payload as any).amount, address: (signable.payload as any).address, receiveName: (signable.payload as any).receiveName, message: (signable.payload as any).message },
        signable.header.executionEnergyAmount,
      )
        .addMetadata({ sender: signable.header.sender, nonce: signable.header.nonce, expiry: signable.header.expiry })
        .build(),
      agentKey.signer,
    ),
  );
  assert.throws(() => checkSignedPay(plain, expected), /not a sponsored \(version 1\) transaction/);
  const transfer = await variant((t) => (t.payload = { type: "transfer", amount: "1", toAddress: SPONSOR }));
  assert.throws(() => checkSignedPay(transfer, expected), /not a contract update/);
  assert.throws(() => checkSignedPay("{", expected), /not a signed transaction/);
  assert.throws(() => checkSignedPay("{}", expected), /not a signed transaction/);
});

test("aliases are the same account; a byte inside the first 29 is another", () => {
  assert.equal(sameAccount(AGENT, alias(AGENT, 0xff)), true);
  assert.equal(sameAccount(AGENT, AGENT), true);
  const bytes = Buffer.from(AccountAddress.fromBase58(AGENT).decodedAddress);
  bytes[28] ^= 1;
  assert.equal(sameAccount(AGENT, AccountAddress.fromBuffer(bytes).address), false);
  assert.equal(sameAccount(AGENT, SPONSOR), false);
});

test("the transaction hash is the node's, from two real testnet transactions", async () => {
  // A plain transfer (version 0) and a sponsored one (version 1), sent to
  // testnet on 25 Nov; nodeHash is what the node answered to the submission
  // and what the finalized summary carries.
  const { readFileSync } = await import("node:fs");
  const vectors = JSON.parse(
    readFileSync(new URL("../../concordium/vectors/testnet-tx-hash.json", import.meta.url), "utf8"),
  ) as { label: string; nodeHash: string; summaryHash: string; transaction: unknown }[];
  assert.deepEqual(
    vectors.map((v) => v.label),
    ["v0 transfer", "v1 sponsored transfer"],
  );
  for (const v of vectors) {
    assert.equal(v.summaryHash, v.nodeHash);
    const finalized = Transaction.finalize(
      Transaction.fromJSONString(JSON.stringify(v.transaction), Transaction.signableFromJSON),
    );
    assert.equal(transactionHash(finalized), v.nodeHash, v.label);
    // The SDK's own function leaves out the block item's tag byte. If a
    // later SDK fixes it, this fails, and transactionHash can go.
    assert.notEqual(Buffer.from(Transaction.getAccountTransactionHash(finalized)).toString("hex"), v.nodeHash);
  }
});
