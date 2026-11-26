// The sender: one guarded payment at a time, from the agent's key to a
// finalized transaction read from our own node.
//
// 1. The agent's next nonce, from our node, one request at a time. Two
//    payments signed with one nonce, or a later nonce landing first, lose a
//    payment to the client's own timing (near-spend-guard saw it on NEAR).
//    If an earlier transaction of the agent isn't final yet, nothing is
//    signed: that is usually a payment that came back `unknown`, and a
//    second one now could pay twice.
// 2. `signPay`, sponsored by our configured facilitator, expiring
//    `expiresInS` after chain time.
// 3. The hand-over: the facilitator checks it, co-signs it and submits it,
//    and gives back the transaction it submitted.
// 4. That transaction must be ours with the facilitator's signature added
//    and nothing else. Its hash covers both signatures, so it's computed
//    here, from that transaction, never taken from the facilitator's word.
// 5. The finalized summary, read from our own node by that hash, until a
//    deadline. Past it, the payment is `unknown`: it may still run.
//
// Nothing here throws once the signed transaction has left the process:
// from then on every failure is a `CcdSubmission`, because the payment may
// have happened.

import {
  AccountAddress,
  Transaction,
  TransactionHash,
  TransactionSummaryType,
} from "@concordium/web-sdk";
import type { AccountSigner, BlockItemSummary } from "@concordium/web-sdk";

import type { CcdSubmission, GuardAddress } from "./ccd-node.ts";
import { submissionOf } from "./ccd-node.ts";
import type { CcdSender } from "./ccd-pay.ts";
import { signDigest as digest, signPay, transactionHash } from "./ccd-sign.ts";
import { plain } from "./display.ts";
import { withDeadline } from "./pay.ts";

/** A transaction's status on our node. `summary` is null when this SDK
 * can't read it. */
export type ItemStatus =
  | { kind: "absent" }
  | { kind: "pending" }
  | { kind: "finalized"; summary: BlockItemSummary | null };

export interface SenderNode {
  /** The account's next nonce as the node counts it, and whether every
   * transaction before it is final. */
  nextNonce(account: string): Promise<{ nonce: bigint; allFinal: boolean }>;
  /** The last finalized block's slot time, in ms. */
  chainTimeMs(): Promise<number>;
  status(txHash: string): Promise<ItemStatus>;
}

/** What the facilitator did with a signed `pay`. `refused` means it won't
 * sponsor it, so nothing was submitted: without the sponsor's signature the
 * transaction can't run, and it expires unsponsored. `unsure` means it
 * co-signed it and its submission failed, so it may still run. */
export type Handover =
  | { kind: "sponsored"; transaction: string }
  | { kind: "refused"; why: string }
  | { kind: "unsure"; transaction: string; why: string };

export interface Facilitator {
  /** Throws when it can't say (a lost connection, a malformed answer). */
  sponsor(signed: string): Promise<Handover>;
}

export interface SenderOptions {
  guard: GuardAddress;
  agent: string;
  signer: AccountSigner;
  /** Our facilitator's account: the only sponsor the agent signs for. */
  sponsor: string;
  node: SenderNode;
  facilitator: Facilitator;
  /** How long the hand-over may take. */
  handoverMs?: number;
  /** How long to wait for finalization after the transaction expires. */
  finalityMarginMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export const HANDOVER_MS = 30_000;
export const FINALITY_MARGIN_MS = 30_000;
export const POLL_MS = 1_000;

/** Signatures as credential index, key index and hex. The indexes are
 * integer-like keys, which JavaScript always lists in ascending order, so
 * the list doesn't depend on the order the JSON wrote them in. */
function signatureList(map: unknown): string {
  if (typeof map !== "object" || map === null) {
    return "";
  }
  return Object.entries(map as Record<string, Record<string, string>>)
    .flatMap(([c, keys]) => Object.entries(keys).map(([k, sig]) => `${c}/${k}/${sig}`))
    .join(",");
}

/** The transaction the facilitator says it submitted, checked against the
 * one we signed: the same digest (so the same header, our facilitator named
 * as sponsor in it, and the same payload) and our signatures exactly, plus
 * at least one signature of the sponsor's. Gives its hash. */
export function cosignedHash(ours: string, theirs: string): string {
  const mine = Transaction.fromJSONString(ours, Transaction.signableFromJSON);
  let back: ReturnType<typeof Transaction.signableFromJSON>;
  try {
    back = Transaction.fromJSONString(theirs, Transaction.signableFromJSON);
  } catch (e) {
    throw new Error(`the facilitator sent back something that isn't a transaction: ${(e as Error).message}`, {
      cause: e,
    });
  }
  // Ours is version 1: signPay built it with a sponsor.
  if (back.version !== 1) {
    throw new Error("the facilitator sent back a transaction of another version");
  }
  if (digest(back) !== digest(mine)) {
    throw new Error("the facilitator sent back another transaction");
  }
  if (signatureList(back.signatures.sender) !== signatureList(mine.signatures.sender)) {
    throw new Error("the facilitator changed the agent's signature");
  }
  if (signatureList(back.signatures.sponsor) === "") {
    throw new Error("the facilitator sent back the transaction without its signature");
  }
  return transactionHash(Transaction.finalize(back));
}

/** What `followFinal` reads a transaction against. */
export interface Follow {
  guard: GuardAddress;
  /** The account that signed it: a summary from any other isn't ours. */
  sender: string;
  /** The guard's entrypoint it calls. */
  entrypoint: string;
  node: Pick<SenderNode, "status">;
  pollMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

/** Reads the transaction from our node until it's final, or until the
 * deadline. Node errors are retried: the facilitator may submit through
 * another node, and ours may be slow to see it. Never throws. */
export async function followFinal(f: Follow, txHash: string, deadlineMs: number): Promise<CcdSubmission> {
  const { guard, sender, entrypoint, node, pollMs, sleep, now } = f;
  let last = "the transaction never reached our node";
  for (;;) {
    try {
      // A node that doesn't answer mustn't hold the tool past its deadline.
      const status = await withDeadline(node.status(txHash), Math.max(1, deadlineMs - now()));
      if (status === "timeout") {
        return { kind: "unknown", why: "our node didn't answer by the deadline", tx_hash: txHash };
      }
      if (status.kind === "finalized") {
        if (status.summary === null) {
          return { kind: "unknown", why: "our node's summary is unknown to this SDK", tx_hash: txHash };
        }
        const summary = status.summary;
        if (TransactionHash.toHexString(summary.hash) !== txHash) {
          return { kind: "unknown", why: "our node answered for another transaction", tx_hash: txHash };
        }
        if (
          summary.type === TransactionSummaryType.AccountTransaction &&
          !AccountAddress.equals(summary.sender, AccountAddress.fromBase58(sender))
        ) {
          return { kind: "unknown", why: "the transaction under our hash is another account's", tx_hash: txHash };
        }
        return submissionOf(summary, guard, entrypoint);
      }
      last = status.kind === "pending" ? "the transaction is not final yet" : "our node hasn't seen the transaction";
    } catch (e) {
      last = `our node: ${(e as Error).message}`;
    }
    if (now() + pollMs > deadlineMs) {
      return { kind: "unknown", why: `${plain(last)} by the deadline`, tx_hash: txHash };
    }
    await sleep(pollMs);
  }
}

/** A `CcdSender` for the `pay` tool. */
export function ccdSender(options: SenderOptions): CcdSender {
  const {
    guard,
    agent,
    signer,
    sponsor,
    node,
    facilitator,
    handoverMs = HANDOVER_MS,
    finalityMarginMs = FINALITY_MARGIN_MS,
    pollMs = POLL_MS,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = Date.now,
  } = options;

  const finalized = (txHash: string, deadlineMs: number) =>
    followFinal({ guard, sender: agent, entrypoint: "pay", node, pollMs, sleep, now }, txHash, deadlineMs);

  async function send(parameter: Uint8Array, expiresInS: number): Promise<CcdSubmission> {
    if (!Number.isInteger(expiresInS) || expiresInS < 1) {
      throw new Error(`a transaction must expire a whole number of seconds ahead, not ${expiresInS}`);
    }
    // Before anything leaves the process: a throw here is "not sent".
    const { nonce, allFinal } = await node.nextNonce(agent);
    if (!allFinal) {
      throw new Error(
        "an earlier transaction of the agent is not final yet; it may be a payment that came back unknown, " +
          "so nothing was signed. Check it before paying again",
      );
    }
    const chainS = BigInt(Math.floor((await node.chainTimeMs()) / 1000));
    const expiryS = chainS + BigInt(expiresInS);
    const signed = await signPay({ guard, agent, sponsor, nonce, expiryS, parameter }, signer);
    // On this machine's clock. Chain time trails it (the last finalized
    // block), so this is later than the expiry, never earlier.
    const deadlineMs = now() + expiresInS * 1000 + finalityMarginMs;

    // From here the signed transaction is out: nothing throws.
    let handover: Handover | "timeout";
    try {
      handover = await withDeadline(facilitator.sponsor(signed), handoverMs);
    } catch (e) {
      return { kind: "unknown", why: `the facilitator didn't answer: ${(e as Error).message}`, tx_hash: null };
    }
    if (handover === "timeout") {
      return { kind: "unknown", why: `the facilitator didn't answer within ${handoverMs / 1000} s`, tx_hash: null };
    }
    if (handover.kind === "refused") {
      return {
        kind: "rejected",
        code: null,
        why: `the facilitator refused to sponsor it (${plain(handover.why)}); unsponsored, it can't run, and it expires ${new Date(Number(expiryS) * 1000).toISOString()}`,
        tx_hash: null,
      };
    }
    let txHash: string;
    try {
      txHash = cosignedHash(signed, handover.transaction);
    } catch (e) {
      // The facilitator holds our signed pay and may have submitted it.
      return { kind: "unknown", why: (e as Error).message, tx_hash: null };
    }
    // Past its expiry the transaction can't be included; finalization can
    // still take a little longer.
    const outcome = await finalized(txHash, deadlineMs);
    if (handover.kind === "unsure" && outcome.kind === "unknown") {
      return { ...outcome, why: `the facilitator's submission failed (${plain(handover.why)}), and ${outcome.why}` };
    }
    return outcome;
  }

  // One transaction at a time; `send` throws only before signing, and the
  // queue goes on either way.
  let queue: Promise<unknown> = Promise.resolve();
  return {
    pay(parameter, expiresInS) {
      const turn = queue.then(() => send(parameter, expiresInS));
      queue = turn.catch(() => undefined);
      return turn;
    },
  };
}
