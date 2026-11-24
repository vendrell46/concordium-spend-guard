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
// 4. Once only: a signed transaction is sponsored at most once until it
//    expires. Anyone watching the chain can strip our signature from a
//    payment and send the agent's signed transaction back to us; the dry run
//    doesn't look at the nonce, so without this each copy would pass and
//    take from the budget below.
// 5. The sponsorship budget: the energy we sponsor in any hour is capped,
//    so a leaked agent key can't spend the sponsor's CCD on the fees of
//    request after refused request. Refused requests cost the guard
//    nothing, so the guard's caps don't bound them; this does.
// 6. Our signature and the submission. The answer is the co-signed
//    transaction, so the agent can hash it and read the outcome from its
//    own node. (The SDK's `sponsor` adds our signature to the object it is
//    given: the checked transaction is used for nothing after this.)
//
// Everything before the submission is "nothing was submitted": a node that
// fails during the checks is a refusal, because we never signed. Only the
// submission itself can leave us not knowing, and then the answer carries
// the co-signed transaction, so the agent can look for it by its hash.

import { Transaction } from "@concordium/web-sdk";
import type { AccountInfo, AccountSigner } from "@concordium/web-sdk";

import { decodeOutcome } from "./ccd-guard.ts";
import type { GuardAddress, GuardNode } from "./ccd-node.ts";
import { errorName } from "./ccd-pay.ts";
import { PAY_ENERGY, checkSignedPay, signDigest } from "./ccd-sign.ts";
import { plain } from "./display.ts";

export interface FacilitatorNode {
  /** The guard's entrypoints and chain time (ccd-node.ts). */
  guard: Pick<GuardNode, "invoke" | "chainTimeMs">;
  accountInfo(address: string): Promise<AccountInfo>;
  /** Sends the transaction; its hash in hex. */
  submit(transaction: Transaction.Finalized): Promise<string>;
}

/** The energy we may still sponsor. `take` is synchronous, so two requests
 * in flight can't both take the last of it. */
export interface Budget {
  take(energy: bigint): { ok: true } | { ok: false; retryAfterMs: number };
}

/** What we have sponsored and when it expires. `claim` is synchronous, so
 * two copies in flight can't both pass. */
export interface Once {
  claim(digest: string, expiryS: bigint, nowS: bigint): boolean;
}

/** Remembers each transaction until it expires; past its expiry, the chain
 * itself refuses it, and so does `checkSignedPay`. */
export function onceUntilExpiry(): Once {
  const seen = new Map<string, bigint>();
  return {
    claim(digest, expiryS, nowS) {
      for (const [d, until] of seen) {
        if (until <= nowS) {
          seen.delete(d);
        }
      }
      if (seen.has(digest)) {
        return false;
      }
      seen.set(digest, expiryS);
      return true;
    },
  };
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
  budget?: Budget;
  once?: Once;
}

/** The sender's 60 s, plus 30 s because the agent read chain time from
 * its own node: if ours trails it by a block or two, an expiry the sender
 * set 60 s ahead is more than 60 s ahead of our chain time. */
export const MAX_TIMEOUT_S = 90n;

export const HOUR_MS = 3_600_000;

export type Sponsored =
  | { kind: "sponsored"; transaction: string; txHash: string; dryRun: "Refused" | "Held" | "Paid" }
  | { kind: "refused"; why: string }
  | { kind: "over-budget"; why: string; retryAfterS: number }
  /** Co-signed, and the submission failed: it may have reached the chain. */
  | { kind: "unsure"; transaction: string; why: string };

function refused(why: string): Sponsored {
  return { kind: "refused", why: plain(why) };
}

/** At most `perHour` energy sponsored in any 60 minutes, on a monotonic
 * clock (a wall clock set back would hand out a second hour's budget). */
export function energyBudget(perHour: bigint, now: () => number = () => performance.now()): Budget {
  if (perHour < PAY_ENERGY) {
    throw new Error(`a budget under ${PAY_ENERGY} NRG an hour can't sponsor one payment`);
  }
  const spent: { at: number; energy: bigint }[] = [];
  let total = 0n;
  return {
    take(energy) {
      const t = now();
      while (spent.length > 0 && spent[0].at + HOUR_MS <= t) {
        total -= spent.shift()!.energy;
      }
      if (energy > perHour) {
        return { ok: false, retryAfterMs: HOUR_MS };
      }
      if (total + energy <= perHour) {
        spent.push({ at: t, energy });
        total += energy;
        return { ok: true };
      }
      // When enough of what was taken has aged out.
      let free = perHour - total;
      let i = 0;
      while (free < energy) {
        free += spent[i].energy;
        i += 1;
      }
      return { ok: false, retryAfterMs: spent[i - 1].at + HOUR_MS - t };
    },
  };
}

/** Checks, dry-runs, co-signs and submits one signed `pay`. Every answer
 * but `sponsored` and `unsure` means nothing was signed by us or submitted.
 * It doesn't throw. */
export async function sponsorPay(signed: string, options: SponsorOptions): Promise<Sponsored> {
  const { guard, agent, sponsor, signer, schema, node, maxTimeoutS = MAX_TIMEOUT_S, budget, once } = options;
  let cosigned: Awaited<ReturnType<typeof Transaction.sponsor>>;
  let dryRun: "Refused" | "Held" | "Paid";
  try {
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
    dryRun = decision.kind;

    const info = await node.accountInfo(agent);
    const valid = await Transaction.verifySignature(checked.signable, checked.signable.signatures.sender, info);
    if (!valid) {
      return refused("the agent's signature doesn't verify against its keys on chain");
    }

    if (once !== undefined && !once.claim(signDigest(checked.signable), checked.expiryS, nowS)) {
      return refused("this transaction has already been sponsored once");
    }
    if (budget !== undefined) {
      const took = budget.take(checked.energy);
      if (!took.ok) {
        // Never 0: what is still counted ages out strictly later than now.
        const retryAfterS = Math.ceil(took.retryAfterMs / 1000);
        return {
          kind: "over-budget",
          why: `this hour's sponsorship budget is spent; try again in ${retryAfterS} s`,
          retryAfterS,
        };
      }
    }
    // Version 1: checkSignedPay refuses any other.
    cosigned = await Transaction.sponsor(checked.signable as never, signer);
  } catch (e) {
    return refused(`the facilitator couldn't check it: ${(e as Error).message}`);
  }
  const transaction = Transaction.toJSONString(cosigned);
  try {
    const txHash = await node.submit(Transaction.finalize(cosigned));
    return { kind: "sponsored", transaction, txHash, dryRun };
  } catch (e) {
    return { kind: "unsure", transaction, why: plain(`the submission failed: ${(e as Error).message}`) };
  }
}
