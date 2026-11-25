// The agent's side of a guarded payment on Concordium: the guard's `pay`
// as a V1 sponsored transaction, signed by the agent, naming our
// facilitator as sponsor with its signature slot empty. That is what x402's
// `exact` scheme for Concordium has clients send, with a contract update
// where the scheme has a transfer.
//
// The agent's process never holds the sponsor's key: the sponsor has CCD,
// and a key in the agent's process could spend it. So every guarded payment
// goes through our facilitator, which checks the transaction
// (`checkSignedPay` here; then a dry run and the sender's signature against
// its on-chain keys), adds its signature and submits it.

import { createHash } from "node:crypto";

import {
  AccountAddress,
  AccountTransactionType,
  AccountTransactionV1,
  CcdAmount,
  ContractAddress,
  Energy,
  Parameter,
  ReceiveName,
  SequenceNumber,
  Transaction,
  TransactionExpiry,
} from "@concordium/web-sdk";
import type { AccountSigner } from "@concordium/web-sdk";

import { CONTRACT, accountJson } from "./ccd-guard.ts";
import type { GuardAddress } from "./ccd-node.ts";

/** The energy a `pay` may use. The costliest one on the test chain (it
 * prunes 32 expired requests, then holds its own) used 2,534 NRG; this is
 * about twice that. The sponsor must hold the fee for this much. */
export const PAY_ENERGY = 5_000n;

const PAY = `${CONTRACT}.pay`;

export interface PayTx {
  guard: GuardAddress;
  /** The guard's agent, who signs. */
  agent: string;
  /** Our facilitator's account, which will sponsor it. */
  sponsor: string;
  nonce: bigint;
  /** Seconds since 1970. */
  expiryS: bigint;
  /** The `pay` parameter's bytes (ccd-guard.ts). */
  parameter: Uint8Array;
}

/** Concordium's aliases: the same account under another of its 2^24
 * addresses shares the first 29 bytes. */
export function sameAccount(a: string, b: string): boolean {
  const x = AccountAddress.fromBase58(a).decodedAddress;
  const y = AccountAddress.fromBase58(b).decodedAddress;
  return Buffer.from(x.subarray(0, 29)).equals(Buffer.from(y.subarray(0, 29)));
}

/** A transaction's hash as the node gives it: the SHA-256 of the whole
 * block item, its leading tag byte included. web-sdk 12.0.2's
 * `Transaction.getAccountTransactionHash` hashes the block item without
 * that byte, so it never matches the node, for version 0 or version 1
 * (vectors/testnet-tx-hash.json, two testnet transactions, 25 Nov). */
export function transactionHash(finalized: Transaction.Finalized): string {
  return createHash("sha256").update(Transaction.serializeBlockItem(finalized)).digest("hex");
}

/** The sign digest both signatures cover: the header (the sponsor named in
 * it, the nonce, the expiry) and the payload. */
export function signDigest(signable: ReturnType<typeof Transaction.signableFromJSON>): string {
  return Buffer.from(
    AccountTransactionV1.signDigest(Transaction.preFinalized(signable as never) as AccountTransactionV1.Unsigned),
  ).toString("hex");
}

/** The signed transaction, as JSON for the facilitator. */
export async function signPay(tx: PayTx, signer: AccountSigner): Promise<string> {
  accountJson(tx.agent, "agent");
  accountJson(tx.sponsor, "sponsor");
  if (sameAccount(tx.agent, tx.sponsor)) {
    throw new Error("the sponsor can't be the agent's own account");
  }
  const built = Transaction.updateContract(
    {
      amount: CcdAmount.zero(),
      address: ContractAddress.create(tx.guard.index, tx.guard.subindex),
      receiveName: ReceiveName.fromString(PAY),
      message: Parameter.fromBuffer(tx.parameter),
    },
    Energy.create(PAY_ENERGY),
  )
    .addMetadata({
      sender: AccountAddress.fromBase58(tx.agent),
      nonce: SequenceNumber.create(tx.nonce),
      expiry: TransactionExpiry.fromEpochSeconds(tx.expiryS),
    })
    .addSponsor(AccountAddress.fromBase58(tx.sponsor))
    .build();
  return Transaction.toJSONString(await Transaction.sign(built, signer));
}

export interface Expected {
  guard: GuardAddress;
  agent: string;
  sponsor: string;
  nowS: bigint;
  /** The furthest ahead its expiry may be: x402's `maxTimeoutSeconds`. */
  maxTimeoutS: bigint;
}

export interface CheckedPay {
  parameter: Uint8Array;
  nonce: bigint;
  expiryS: bigint;
  /** The energy it may use, which the sponsor pays for. */
  energy: bigint;
  signable: ReturnType<typeof Transaction.signableFromJSON>;
}

/** What our facilitator checks before it sponsors a transaction: one call
 * of the guard's `pay`, with no CCD attached, from the guard's agent, for
 * us to sponsor and nobody else, signed by the sender only, expiring soon,
 * within our energy limit. Anything else could make the sponsor pay for
 * something that isn't a guarded payment. */
export function checkSignedPay(json: string, expected: Expected): CheckedPay {
  let signable: CheckedPay["signable"];
  try {
    signable = Transaction.fromJSONString(json, Transaction.signableFromJSON);
  } catch (e) {
    throw new Error(`not a signed transaction: ${(e as Error).message}`, { cause: e });
  }
  if (signable.version !== 1) {
    throw new Error("not a sponsored (version 1) transaction");
  }
  const { header, payload, signatures } = signable;
  if (!AccountAddress.equals(header.sender, AccountAddress.fromBase58(expected.agent))) {
    throw new Error(`the sender is ${header.sender.address}, not the guard's agent`);
  }
  const sponsor = header.sponsor;
  if (sponsor === undefined || !AccountAddress.equals(sponsor.account, AccountAddress.fromBase58(expected.sponsor))) {
    throw new Error("the transaction doesn't name us as its sponsor");
  }
  // The SDK reads counts as bigints; anything else fails closed.
  if ((sponsor.numSignatures as unknown) !== 1n) {
    throw new Error("the sponsor must sign once");
  }
  if (sameAccount(header.sender.address, expected.sponsor)) {
    throw new Error("the sponsor can't be the sender's own account");
  }
  if (payload.type !== AccountTransactionType.Update) {
    throw new Error("not a contract update");
  }
  const update = payload as unknown as {
    amount: CcdAmount.Type;
    address: ContractAddress.Type;
    receiveName: ReceiveName.Type;
    message: Parameter.Type;
  };
  if (!ContractAddress.equals(update.address, ContractAddress.create(expected.guard.index, expected.guard.subindex))) {
    throw new Error("the update isn't to the guard");
  }
  if (update.receiveName.value !== PAY) {
    throw new Error(`the update calls ${update.receiveName.value}, not ${PAY}`);
  }
  if (update.amount.microCcdAmount !== 0n) {
    throw new Error("the update sends CCD to the guard");
  }
  if (header.executionEnergyAmount.value > PAY_ENERGY) {
    throw new Error(`the update asks for ${header.executionEnergyAmount.value} NRG, more than ${PAY_ENERGY}`);
  }
  const expiryS = header.expiry.expiryEpochSeconds;
  if (expiryS <= expected.nowS) {
    throw new Error("the transaction has expired");
  }
  if (expiryS > expected.nowS + expected.maxTimeoutS) {
    throw new Error(`the transaction expires more than ${expected.maxTimeoutS} s ahead`);
  }
  if (Object.keys(signatures.sender).length === 0) {
    throw new Error("the sender hasn't signed");
  }
  const sponsorSigs = (signatures as { sponsor?: object }).sponsor;
  if (sponsorSigs !== undefined && Object.keys(sponsorSigs).length !== 0) {
    throw new Error("the transaction is already sponsored");
  }
  return {
    parameter: Parameter.toBuffer(update.message),
    nonce: header.nonce.value,
    expiryS,
    energy: header.executionEnergyAmount.value,
    signable,
  };
}
