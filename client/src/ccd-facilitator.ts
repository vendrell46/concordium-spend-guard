// Our facilitator's `/sponsor`: what it does with an agent's signed `pay`
// before its own key goes near it. It runs in its own process, with the
// sponsor's key and none of the agent's; the agent's process never holds
// the sponsor's key, because the sponsor holds CCD.
//
// 1. `checkSignedPay`: one call of the guard's `pay` from the guard's agent,
//    no CCD attached, us as the only sponsor, signed by the sender only,
//    expiring soon, within our energy limit.
// 2. A dry run of exactly that call, as the agent, on our node. The guard
//    must run it and answer a decision (paid, refused or held). We sponsor
//    refused and held requests too, so every request leaves its event on
//    chain; a call the guard won't run at all (paused, expired, not the
//    agent) would only spend our fee, so it isn't sponsored.
// 3. The sender's signature, against the agent's keys on chain.
// 4. Our signature and the submission. The answer is the co-signed
//    transaction, so the agent can hash it and read the outcome from its
//    own node. (The SDK's `sponsor` adds our signature to the object it is
//    given: the checked transaction is used for nothing after this.)

import { Transaction } from "@concordium/web-sdk";
import type { AccountInfo, AccountSigner } from "@concordium/web-sdk";

import { decodeOutcome } from "./ccd-guard.ts";
import type { GuardAddress, GuardNode } from "./ccd-node.ts";
import { errorName } from "./ccd-pay.ts";
import { checkSignedPay } from "./ccd-sign.ts";
import { plain } from "./display.ts";

export interface FacilitatorNode {
  /** The guard's entrypoints and chain time (ccd-node.ts). */
  guard: Pick<GuardNode, "invoke" | "chainTimeMs">;
  accountInfo(address: string): Promise<AccountInfo>;
  /** Sends the transaction; its hash in hex. */
  submit(transaction: Transaction.Finalized): Promise<string>;
}

export interface SponsorOptions {
  guard: GuardAddress;
  /** The guard's agent: the only sender we sponsor. */
  agent: string;
  /** Our account, and its key. */
  sponsor: string;
  signer: AccountSigner;
  schema: Buffer;
  node: FacilitatorNode;
  /** How far ahead of our chain time a transaction may expire. */
  maxTimeoutS?: bigint;
}

/** The sender's 60 s, plus 30 s because the agent read chain time from
 * its own node: if ours trails it by a block or two, an expiry the sender
 * set 60 s ahead is more than 60 s ahead of our chain time. */
export const MAX_TIMEOUT_S = 90n;

export type Sponsored =
  | { kind: "sponsored"; transaction: string; txHash: string; dryRun: "Refused" | "Held" | "Paid" }
  | { kind: "refused"; why: string };

function refused(why: string): Sponsored {
  return { kind: "refused", why: plain(why) };
}

/** Checks, dry-runs, co-signs and submits one signed `pay`. A refusal means
 * nothing was signed by us or submitted. Throws only when the submission
 * itself fails, after co-signing: then the caller can't say what happened. */
export async function sponsorPay(signed: string, options: SponsorOptions): Promise<Sponsored> {
  const { guard, agent, sponsor, signer, schema, node, maxTimeoutS = MAX_TIMEOUT_S } = options;
  const nowS = BigInt(Math.floor((await node.guard.chainTimeMs()) / 1000));

  let checked: ReturnType<typeof checkSignedPay>;
  try {
    checked = checkSignedPay(signed, { guard, agent, sponsor, nowS, maxTimeoutS });
  } catch (e) {
    return refused((e as Error).message);
  }

  const dry = await node.guard.invoke("pay", checked.parameter, agent);
  if (dry.kind === "reject") {
    return refused(`the guard wouldn't run it: ${errorName(dry.code) ?? `code ${dry.code}`}`);
  }
  if (dry.kind === "failed") {
    return refused(`the dry run failed: ${dry.why}`);
  }
  let decision: ReturnType<typeof decodeOutcome>;
  try {
    decision = decodeOutcome(schema, "pay", dry.returnValue);
  } catch (e) {
    return refused(`the dry run's answer can't be read: ${(e as Error).message}`);
  }
  if (decision.kind === "Expired") {
    return refused("the dry run answered Expired, which pay never does");
  }

  const info = await node.accountInfo(agent);
  const valid = await Transaction.verifySignature(checked.signable, checked.signable.signatures.sender, info);
  if (!valid) {
    return refused("the agent's signature doesn't verify against its keys on chain");
  }

  // Version 1: checkSignedPay refuses any other.
  const cosigned = await Transaction.sponsor(checked.signable as never, signer);
  const txHash = await node.submit(Transaction.finalize(cosigned));
  return { kind: "sponsored", transaction: Transaction.toJSONString(cosigned), txHash, dryRun: decision.kind };
}
