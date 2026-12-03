// What `csg-pay-mcp` does before it serves the tool, apart from opening the
// gRPC connection: read its settings, refuse mainnet, check the agent, and
// wire the sender to our facilitator. Kept here, not in bin/, so the tests
// can run all of it against mocks.

import { readFile } from "node:fs/promises";

import { AccountAddress, buildBasicAccountSigner, signMessage } from "@concordium/web-sdk";
import type { AccountSigner } from "@concordium/web-sdk";

import { CARD_MAX_BYTES } from "./ccd-card.ts";

import { accountJson } from "./ccd-guard.ts";
import { type ApproverGrpcLike, type GrpcLike, type GuardAddress, type SenderGrpcLike, agentEntry, chainOf, genesisHash, grpcGuardNode, grpcSenderNode } from "./ccd-node.ts";
import { type CcdPayReport, ccdPay, checkAgent, guardConfig, parseCcdPayInput } from "./ccd-pay.ts";
import { type Facilitator, type Handover, ccdSender } from "./ccd-send.ts";
import { sameAccount } from "./ccd-sign.ts";
import type { BuyerIdentity, ClaimSignature } from "./ccd-x402.ts";
import { printable } from "./display.ts";

export interface CcdSettings {
  node: { host: string; port: number; tls: boolean };
  guard: GuardAddress;
  agent: string;
  /** The agent's ed25519 key, 32 bytes of hex. */
  agentKey: string;
  /** Our facilitator's account, which sponsors every payment. */
  sponsor: string;
  facilitatorUrl: string;
  /** Dust the agent's account may hold, in microCCD; none by default. */
  allowedMicroCcd: bigint;
  /** Our agent's badge for sellers that ask: its token id and the path of
   * its Agent Card's bytes. Both or neither. */
  buyer: { agentTokenId: string; cardFile: string } | null;
}

export type Env = Record<string, string | undefined>;

export function setting(env: Env, name: string): string {
  const value = env[name];
  if (value === undefined || value === "") {
    throw new Error(`${name} is not set`);
  }
  return value;
}

/** "<12802,0>", as Concordium writes a contract address. */
export function contractAddress(value: string, what: string): GuardAddress {
  const m = /^<(0|[1-9]\d{0,19}),(0|[1-9]\d{0,19})>$/.exec(value);
  const max = (1n << 64n) - 1n;
  if (m === null || BigInt(m[1]) > max || BigInt(m[2]) > max) {
    throw new Error(`${what} must be a contract address such as <12802,0>, not ${printable(value)}`);
  }
  return { index: BigInt(m[1]), subindex: BigInt(m[2]) };
}

export function isLocal(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

/** `CSG_NODE` (host:port) and `CSG_NODE_TLS`. */
export function nodeSettings(env: Env): CcdSettings["node"] {
  const nodeSetting = setting(env, "CSG_NODE");
  const nodeMatch = /^([A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\]):(\d{1,5})$/.exec(nodeSetting);
  if (nodeMatch === null || Number(nodeMatch[2]) < 1 || Number(nodeMatch[2]) > 65535) {
    throw new Error(`CSG_NODE must be host:port, not ${printable(nodeSetting)}`);
  }
  const host = nodeMatch[1];
  const port = Number(nodeMatch[2]);
  // TLS unless the node is on this machine; plain text to a remote node
  // would let anyone on the path answer for it.
  const tlsSetting = env.CSG_NODE_TLS;
  if (tlsSetting !== undefined && tlsSetting !== "0" && tlsSetting !== "1") {
    throw new Error("CSG_NODE_TLS must be 0 or 1");
  }
  const tls = tlsSetting === undefined ? !isLocal(host) : tlsSetting === "1";
  if (!tls && !isLocal(host)) {
    throw new Error("CSG_NODE_TLS=0 is only for a node on this machine");
  }
  return { host, port, tls };
}

/** The settings, all from the environment. The key never goes anywhere but
 * the signer: an error names the variable, never its value. */
export function readSettings(env: Env): CcdSettings {
  const node = nodeSettings(env);
  const agentKey = setting(env, "CSG_AGENT_KEY");
  if (!/^[0-9a-f]{64}$/.test(agentKey)) {
    throw new Error("CSG_AGENT_KEY must be the agent's ed25519 key, 64 lowercase hex characters");
  }
  const facilitatorUrl = setting(env, "CSG_FACILITATOR_URL");
  let url: URL;
  try {
    url = new URL(facilitatorUrl);
  } catch {
    throw new Error("CSG_FACILITATOR_URL is not a URL");
  }
  // Not the URL itself in the errors: a key can sit in it.
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal(url.hostname))) {
    throw new Error("CSG_FACILITATOR_URL must be https, or http on this machine");
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error("CSG_FACILITATOR_URL must not hold credentials");
  }
  const dust = env.CSG_AGENT_DUST_MICROCCD ?? "0";
  if (!/^(?:0|[1-9]\d{0,18})$/.test(dust)) {
    throw new Error("CSG_AGENT_DUST_MICROCCD must be a whole number of microCCD");
  }
  const agent = accountJson(setting(env, "CSG_AGENT"), "CSG_AGENT");
  const sponsor = accountJson(setting(env, "CSG_SPONSOR"), "CSG_SPONSOR");
  if (sameAccount(agent, sponsor)) {
    throw new Error("CSG_SPONSOR can't be the agent's own account");
  }
  const buyerAgent = env.CSG_BUYER_AGENT ?? "";
  const cardFile = env.CSG_BUYER_CARD ?? "";
  if ((buyerAgent === "") !== (cardFile === "")) {
    throw new Error("CSG_BUYER_AGENT and CSG_BUYER_CARD go together");
  }
  if (buyerAgent !== "" && !/^(?:0|[1-9]\d{0,19})$/.test(buyerAgent)) {
    throw new Error("CSG_BUYER_AGENT must be the buyer's token id in decimal");
  }
  return {
    node,
    guard: contractAddress(setting(env, "CSG_GUARD"), "CSG_GUARD"),
    agent,
    agentKey,
    sponsor,
    facilitatorUrl: url.href.replace(/\/$/, ""),
    allowedMicroCcd: BigInt(dust),
    buyer: buyerAgent === "" ? null : { agentTokenId: buyerAgent, cardFile },
  };
}

export const MAX_ANSWER_CHARS = 65_536;

/** Our facilitator over HTTP (ccd-service.ts). `POST <url>/sponsor` with
 * the signed transaction:
 * - 200: the co-signed transaction it submitted;
 * - 409, or 429 when it's busy or this hour's budget is spent: why it won't
 *   sponsor it, and nothing was submitted;
 * - 502: it co-signed and the submission failed, so it may still be on
 *   its way; the co-signed transaction comes back, so the sender can look
 *   for it by hash.
 * Anything else is an error, which the sender reads as "unknown". */
export function httpFacilitator(
  baseUrl: string,
  options: { fetch?: typeof globalThis.fetch; timeoutMs?: number } = {},
): Facilitator {
  const { fetch = globalThis.fetch, timeoutMs = 30_000 } = options;
  return {
    async sponsor(signed: string): Promise<Handover> {
      const response = await fetch(`${baseUrl}/sponsor`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ transaction: signed }),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error",
      });
      if (![200, 409, 429, 502].includes(response.status)) {
        throw new Error(`the facilitator answered ${response.status}`);
      }
      // Our facilitator's answer is one transaction, a few KiB.
      const text = await response.text();
      if (text.length > MAX_ANSWER_CHARS) {
        throw new Error(`the facilitator's answer is over ${MAX_ANSWER_CHARS} characters`);
      }
      const body = JSON.parse(text) as unknown;
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        throw new Error("the facilitator's answer is not an object");
      }
      const fields = body as Record<string, unknown>;
      if (response.status === 200 || response.status === 502) {
        if (typeof fields.transaction !== "string") {
          throw new Error("the facilitator sent no transaction");
        }
        if (response.status === 200) {
          return { kind: "sponsored", transaction: fields.transaction };
        }
        const why = typeof fields.error === "string" ? fields.error.slice(0, 300) : "its submission failed";
        return { kind: "unsure", transaction: fields.transaction, why };
      }
      if (typeof fields.refused !== "string") {
        throw new Error("the facilitator refused without saying why");
      }
      return { kind: "refused", why: fields.refused.slice(0, 300) };
    },
  };
}

export interface StartDeps {
  client: GrpcLike & SenderGrpcLike & Pick<ApproverGrpcLike, "getInstanceInfo">;
  schema: Buffer;
  facilitator: Facilitator;
  /** For tests; the agent's key otherwise. */
  signer?: AccountSigner;
}

export type RunPay = (args: unknown) => Promise<CcdPayReport>;

/** Everything before serving: refuse mainnet by its genesis block, refuse
 * a set-up where this account isn't the guard's agent or holds CCD it could
 * spend outside the guard, then build the tool. */
export async function startCcdPay(settings: CcdSettings, deps: StartDeps): Promise<RunPay> {
  const { client, schema, facilitator } = deps;
  const genesis = await genesisHash(client);
  const chain = chainOf(genesis);
  if (chain === "mainnet") {
    throw new Error("refusing to run on mainnet: this tool is for testnet");
  }
  const node = grpcGuardNode(client, settings.guard);
  const config = await guardConfig(node, schema);
  await checkAgent(node, config, settings.agent, settings.allowedMicroCcd);
  if (sameAccount(config.owner, settings.sponsor) || sameAccount(config.approver, settings.sponsor)) {
    // Not a hole in the guard, but a facilitator that is also the owner or
    // approver could approve what it sponsors: keep the roles apart.
    throw new Error("the facilitator's account is the guard's owner or approver");
  }
  const signer = deps.signer ?? buildBasicAccountSigner(settings.agentKey);
  // A claim is checked against the account the node names for these keys,
  // so it is signed for that address, whichever alias the guard holds. Read
  // at the first claim and kept.
  let claimAccount: Promise<AccountAddress.Type> | null = null;
  const claim = async (message: string) => {
    claimAccount ??= client.getAccountInfo(AccountAddress.fromBase58(settings.agent)).then((info) => info.accountAddress);
    return (await signMessage(await claimAccount, message, signer)) as ClaimSignature;
  };
  let buyer: BuyerIdentity | null = null;
  if (settings.buyer !== null) {
    const card = new Uint8Array(await readFile(settings.buyer.cardFile));
    if (card.length === 0 || card.length > CARD_MAX_BYTES) {
      throw new Error(`CSG_BUYER_CARD must be an Agent Card of 1 to ${CARD_MAX_BYTES} bytes`);
    }
    buyer = { agentTokenId: settings.buyer.agentTokenId, card };
  }
  const senderNode = grpcSenderNode(client);
  const sender = ccdSender({
    guard: settings.guard,
    agent: settings.agent,
    signer,
    sponsor: settings.sponsor,
    node: senderNode,
    facilitator,
  });
  // Async, so input it can't read comes back as a rejection like the rest.
  return async (args) =>
    ccdPay(parseCcdPayInput(args), {
      guard: settings.guard,
      node,
      schema,
      sender,
      sponsor: settings.sponsor,
      // An x402 challenge must name this chain: testnet, or a local chain.
      network: `ccd:${genesis.slice(0, 32)}`,
      claim,
      buyer,
      // Our entry, read as a seller reads it, and the payee's.
      readEntry: (registry, id) => agentEntry(client, registry, id),
      // Every x402 payment: the payee's card must list the origin asked.
      checkPayee: true,
      // A payment made earlier (`paid_tx`), read from our own node.
      status: (txHash) => senderNode.status(txHash),
    });
}
