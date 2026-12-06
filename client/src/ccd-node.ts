// What the `pay` tool needs from a Concordium node, and the adapter from
// @concordium/web-sdk's gRPC client. The tool's logic sees only `GuardNode`
// and plain bytes, so its tests run against a mock with the SDK's own answer
// shapes, and no other SDK type leaks into it.
//
// Two facts about Concordium shape this file:
// - A finalized transaction carries no return value, only events. The
//   outcome of a submitted `pay` is read from the guard's events (in
//   ccd-pay.ts); only a dry run (`invokeContract`) returns the outcome.
// - A failed transaction changes nothing but the fee: every effect is
//   reverted. So, unlike NEAR's, a failure here is always "nothing moved".

import {
  AccountAddress,
  BlockHash,
  ContractAddress,
  ContractEvent,
  ContractName,
  EntrypointName,
  Parameter,
  ReceiveName,
  RejectReasonTag,
  ReturnValue,
  Transaction,
  TransactionEventTag,
  TransactionKindString,
  TransactionHash,
  TransactionStatusEnum,
  TransactionSummaryType,
} from "@concordium/web-sdk";
import type {
  AccountInfo,
  BlockInfo,
  BlockItemStatus,
  BlockItemSummary,
  ConsensusStatus,
  ContractContext,
  InstanceInfo,
  InvokeContractResult,
  IpInfo,
  NextAccountNonce,
} from "@concordium/web-sdk";

import { CONTRACT } from "./ccd-guard.ts";
import type { ApproverNode } from "./ccd-approve.ts";
import type { FacilitatorNode } from "./ccd-facilitator.ts";
import { type AgentEntry, AGENT_NOT_FOUND, agentOfParameter, parseAgentOf } from "./ccd-registry.ts";
import { MAINNET, TESTNET } from "./ccd-x402.ts";
import type { ItemStatus, SenderNode } from "./ccd-send.ts";
import { transactionHash } from "./ccd-sign.ts";

export interface GuardAddress {
  index: bigint;
  subindex: bigint;
}

/** A dry run's answer. `reject` is the guard's own refusal to run (its
 * error code, and the error's bytes when the node sends them); `failed` is
 * anything else, which says nothing about the guard. */
export type Invoked =
  | { kind: "ok"; returnValue: Uint8Array }
  | { kind: "reject"; code: number; returnValue: Uint8Array | null }
  | { kind: "failed"; why: string };

export interface GuardNode {
  /** Runs an entrypoint of the guard without a transaction. */
  invoke(entrypoint: string, parameter: Uint8Array, invoker?: string): Promise<Invoked>;
  /** The last finalized block's slot time, in ms. The guard checks expiry
   * against the slot time of the block that runs `pay`, which is later. */
  chainTimeMs(): Promise<number>;
  /** An account's whole balance in microCCD, staked and locked included. */
  accountMicroCcd(address: string): Promise<bigint>;
}

/** What a submitted transaction came to, as far as the guard is concerned.
 * `events` are the guard's own, hex, in the order it logged them. */
export type CcdSubmission =
  | { kind: "final"; events: string[]; tx_hash: string }
  | { kind: "rejected"; code: number | null; why: string; tx_hash: string }
  | { kind: "unknown"; why: string; tx_hash: string | null };

export type GrpcLike = {
  invokeContract(context: ContractContext): Promise<InvokeContractResult>;
  getBlockInfo(): Promise<BlockInfo>;
  getAccountInfo(account: AccountAddress.Type): Promise<AccountInfo>;
};

function receiveName(entrypoint: string, contract: string = CONTRACT): ReceiveName.Type {
  return ReceiveName.create(ContractName.fromString(contract), EntrypointName.fromString(entrypoint));
}

function contractOf(guard: GuardAddress): ContractAddress.Type {
  return ContractAddress.create(guard.index, guard.subindex);
}

/** The SDK's answer to `invokeContract`, as an `Invoked`. Only a rejection
 * by the guard itself, in the entrypoint that was called, counts as the
 * guard's: anything else (an unknown reason, another contract, out of
 * energy) is `failed`. */
export function invokedOf(
  result: InvokeContractResult,
  guard: GuardAddress,
  entrypoint: string,
  contract: string = CONTRACT,
): Invoked {
  if (result.tag === "success") {
    if (result.returnValue === undefined) {
      return { kind: "failed", why: "the node sent no return value" };
    }
    return { kind: "ok", returnValue: ReturnValue.toBuffer(result.returnValue) };
  }
  const reason = result.reason;
  if (reason === null) {
    return { kind: "failed", why: "the node's reason is unknown to this SDK" };
  }
  if (
    reason.tag === RejectReasonTag.RejectedReceive &&
    ContractAddress.equals(reason.contractAddress, contractOf(guard)) &&
    ReceiveName.equals(reason.receiveName, receiveName(entrypoint, contract))
  ) {
    const bytes = result.returnValue === undefined ? null : ReturnValue.toBuffer(result.returnValue);
    return { kind: "reject", code: reason.rejectReason, returnValue: bytes };
  }
  return { kind: "failed", why: `the call failed: ${reason.tag}` };
}

/** The guard's events in a finalized transaction's summary. Events logged
 * before the guard calls out (the registry, a transfer) are in an
 * `Interrupted` element, the rest in its `Updated`; both are read, in order.
 * Anything this SDK can't read, or a summary that isn't one update to the
 * guard's `entrypoint`, is `unknown`: it can't be read as "nothing moved". */
export function submissionOf(
  summary: BlockItemSummary,
  guard: GuardAddress,
  entrypoint: string,
): CcdSubmission {
  const tx_hash = TransactionHash.toHexString(summary.hash);
  if (summary.type !== TransactionSummaryType.AccountTransaction) {
    return { kind: "unknown", why: `not an account transaction: ${summary.type}`, tx_hash };
  }
  if (summary.transactionType === TransactionKindString.Failed) {
    const reason = summary.rejectReason;
    const ours =
      reason !== null &&
      reason.tag === RejectReasonTag.RejectedReceive &&
      ContractAddress.equals(reason.contractAddress, contractOf(guard)) &&
      ReceiveName.equals(reason.receiveName, receiveName(entrypoint));
    return {
      kind: "rejected",
      code: ours ? reason.rejectReason : null,
      why: reason === null ? "a reason unknown to this SDK" : reason.tag,
      tx_hash,
    };
  }
  if (summary.transactionType !== TransactionKindString.Update) {
    return { kind: "unknown", why: `not a contract update: ${summary.transactionType}`, tx_hash };
  }
  const contract = contractOf(guard);
  const method = receiveName(entrypoint);
  const events: string[] = [];
  let calls = 0;
  for (const element of summary.events) {
    if (element === null) {
      return { kind: "unknown", why: "an event unknown to this SDK", tx_hash };
    }
    if (element.tag === TransactionEventTag.Updated && ContractAddress.equals(element.address, contract)) {
      if (!ReceiveName.equals(element.receiveName, method)) {
        return { kind: "unknown", why: `the guard ran ${element.receiveName.toString()}`, tx_hash };
      }
      calls += 1;
    }
    if (
      (element.tag === TransactionEventTag.Interrupted || element.tag === TransactionEventTag.Updated) &&
      ContractAddress.equals(element.address, contract)
    ) {
      events.push(...element.events.map((e) => ContractEvent.toHexString(e)));
    }
  }
  if (calls !== 1) {
    return { kind: "unknown", why: `the guard ran ${calls} times in one transaction`, tx_hash };
  }
  return { kind: "final", events, tx_hash };
}

/** The last finalized block's slot time, in ms. */
async function chainTimeOf(client: Pick<GrpcLike, "getBlockInfo">): Promise<number> {
  const ms = (await client.getBlockInfo()).blockSlotTime.getTime();
  if (!Number.isSafeInteger(ms) || ms <= 0) {
    throw new Error(`the node's block time is not a time: ${ms}`);
  }
  return ms;
}

/** A `GuardNode` over @concordium/web-sdk's `ConcordiumGRPCClient`. */
export function grpcGuardNode(client: GrpcLike, guard: GuardAddress): GuardNode {
  const contract = contractOf(guard);
  return {
    async invoke(entrypoint, parameter, invoker) {
      const result = await client.invokeContract({
        contract,
        method: receiveName(entrypoint),
        parameter: Parameter.fromBuffer(parameter),
        ...(invoker === undefined ? {} : { invoker: AccountAddress.fromBase58(invoker) }),
      });
      return invokedOf(result, guard, entrypoint);
    },
    chainTimeMs: () => chainTimeOf(client),
    async accountMicroCcd(address) {
      const info = await client.getAccountInfo(AccountAddress.fromBase58(address));
      // Not `CcdAmount.toMicroCcd`, which returns a big.js number: compared
      // with a bigint, it would never be "more".
      const micro = info.accountAmount?.microCcdAmount;
      if (typeof micro !== "bigint") {
        throw new Error("the node's account balance is not an amount");
      }
      return micro;
    },
  };
}

export type SenderGrpcLike = {
  getNextAccountNonce(account: AccountAddress.Type): Promise<NextAccountNonce>;
  getBlockInfo(): Promise<BlockInfo>;
  getBlockItemStatus(hash: TransactionHash.Type): Promise<BlockItemStatus>;
  getConsensusStatus(): Promise<ConsensusStatus>;
};

/** Which chain a genesis block hash is, by the first 32 hex digits that
 * CAIP-2 uses as Concordium's network id (`ccd:<those digits>`). Anything
 * but testnet or mainnet is a local or private chain. */
export function chainOf(genesisHex: string): "mainnet" | "testnet" | "other" {
  const id = `ccd:${genesisHex.slice(0, 32)}`;
  return id === MAINNET ? "mainnet" : id === TESTNET ? "testnet" : "other";
}

/** The node's genesis block hash, in hex. */
export async function genesisHash(client: Pick<SenderGrpcLike, "getConsensusStatus">): Promise<string> {
  const genesis = (await client.getConsensusStatus()).genesisBlock;
  const hex = BlockHash.toHexString(genesis);
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new Error("the node's genesis block is not a hash");
  }
  return hex;
}

/** A transaction's status, as the sender reads it. A hash the node doesn't
 * know comes back from the SDK as an error with code NOT_FOUND. */
export function itemStatusOf(status: BlockItemStatus): ItemStatus {
  switch (status.status) {
    case TransactionStatusEnum.Received:
    case TransactionStatusEnum.Committed:
      return { kind: "pending" };
    case TransactionStatusEnum.Finalized:
      // `Upward`: null when the node sent a kind this SDK doesn't know.
      return { kind: "finalized", summary: (status.outcome.summary ?? null) as BlockItemSummary | null };
    default:
      throw new Error(`a status unknown to this SDK: ${String((status as { status: unknown }).status)}`);
  }
}

/** A `SenderNode` over @concordium/web-sdk's `ConcordiumGRPCClient`. */
export function grpcSenderNode(client: SenderGrpcLike): SenderNode {
  return {
    async nextNonce(account) {
      const next = await client.getNextAccountNonce(AccountAddress.fromBase58(account));
      const nonce = next.nonce?.value;
      if (typeof nonce !== "bigint" || nonce < 1n || typeof next.allFinal !== "boolean") {
        throw new Error("the node's next nonce is not a nonce");
      }
      return { nonce, allFinal: next.allFinal };
    },
    chainTimeMs: () => chainTimeOf(client),
    async status(txHash) {
      try {
        return itemStatusOf(await client.getBlockItemStatus(TransactionHash.fromHexString(txHash)));
      } catch (e) {
        if ((e as { code?: unknown }).code === "NOT_FOUND") {
          return { kind: "absent" };
        }
        throw e;
      }
    },
  };
}

export type FacilitatorGrpcLike = GrpcLike &
  SenderGrpcLike & {
    sendTransaction(transaction: Transaction.Finalized): Promise<TransactionHash.Type>;
  };

/** Our facilitator's node: the guard's dry runs and chain time, an
 * account's keys, the submission, and a transaction's status for x402's
 * `/verify` and `/settle`. */
export function grpcFacilitatorNode(
  client: FacilitatorGrpcLike,
  guard: GuardAddress,
): FacilitatorNode & { status(txHash: string): Promise<ItemStatus>; chainTimeMs(): Promise<number> } {
  const guardNode = grpcGuardNode(client, guard);
  const sender = grpcSenderNode(client);
  return {
    guard: guardNode,
    accountInfo: (address) => client.getAccountInfo(AccountAddress.fromBase58(address)),
    async submit(transaction) {
      const ours = transactionHash(transaction);
      const theirs = TransactionHash.toHexString(await client.sendTransaction(transaction));
      if (theirs !== ours) {
        throw new Error(`the node took it under another hash, ${theirs}`);
      }
      return ours;
    },
    status: sender.status,
    chainTimeMs: guardNode.chainTimeMs,
  };
}

export type ApproverGrpcLike = FacilitatorGrpcLike & {
  getInstanceInfo(address: ContractAddress.Type): Promise<InstanceInfo>;
  getIdentityProviders(): AsyncIterable<IpInfo>;
};

/** A registry's `agentOf` for one agent, run read-only as no one. The
 * contract's name comes from the instance, so any registry the guard trusts
 * can be asked; a rejection counts as the registry's only when it is that
 * contract's `agentOf`. */
export async function registryAgentOf(
  client: Pick<ApproverGrpcLike, "getInstanceInfo" | "invokeContract">,
  registry: GuardAddress,
  id: bigint,
): Promise<Invoked> {
  const address = contractOf(registry);
  const init = (await client.getInstanceInfo(address)).name.value;
  if (!init.startsWith("init_")) {
    return { kind: "failed", why: `the registry's instance is named ${init}` };
  }
  const contract = init.slice("init_".length);
  const result = await client.invokeContract({
    contract: address,
    method: receiveName("agentOf", contract),
    parameter: Parameter.fromBuffer(agentOfParameter(id)),
  });
  return invokedOf(result, registry, "agentOf", contract);
}

/** An agent's entry, read as the guard reads it: null when the registry
 * says it isn't registered (testnet's `None`, or the spec's `AgentNotFound`).
 * Throws when the registry can't be asked or answers in another shape. The
 * seller reads a buyer's entry with it, and the `pay` tool its own. */
export async function agentEntry(
  client: Pick<ApproverGrpcLike, "getInstanceInfo" | "invokeContract">,
  registry: GuardAddress,
  id: bigint,
): Promise<AgentEntry | null> {
  const answer = await registryAgentOf(client, registry, id);
  if (answer.kind === "ok") return parseAgentOf(answer.returnValue);
  if (answer.kind === "reject" && answer.code === AGENT_NOT_FOUND) return null;
  throw new Error(answer.kind === "reject" ? `the registry refused agentOf (code ${answer.code})` : answer.why);
}

/** The approver's node (csg-approve): the guard's views and dry runs, the
 * registry's entry for a payee, the identity providers, the approver's keys
 * and nonce, the submission, and its status. `submit` gives the node's own
 * hash, for the caller to compare with ours. */
export function grpcApproverNode(client: ApproverGrpcLike, guard: GuardAddress): ApproverNode {
  const sender = grpcSenderNode(client);
  return {
    guard: grpcGuardNode(client, guard),
    genesisHex: () => genesisHash(client),
    accountInfo: (address) => client.getAccountInfo(AccountAddress.fromBase58(address)),
    agentOf: (registry, id) => registryAgentOf(client, registry, id),
    async identityProviders() {
      const names = new Map<number, string>();
      for await (const ip of client.getIdentityProviders()) {
        names.set(ip.ipIdentity, ip.ipDescription.name);
      }
      return names;
    },
    nextNonce: sender.nextNonce,
    submit: async (transaction) => TransactionHash.toHexString(await client.sendTransaction(transaction)),
    status: sender.status,
  };
}
