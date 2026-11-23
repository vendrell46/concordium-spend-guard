// What `csg-pay-mcp` does before it serves the tool, apart from opening the
// gRPC connection: read its settings, refuse mainnet, check the agent, and
// wire the sender to our facilitator. Kept here, not in bin/, so the tests
// can run all of it against mocks.

import { buildBasicAccountSigner } from "@concordium/web-sdk";
import type { AccountSigner } from "@concordium/web-sdk";

import { accountJson } from "./ccd-guard.ts";
import { type GrpcLike, type GuardAddress, type SenderGrpcLike, chainOf, genesisHash, grpcGuardNode, grpcSenderNode } from "./ccd-node.ts";
import { type CcdPayReport, ccdPay, checkAgent, guardConfig, parseCcdPayInput } from "./ccd-pay.ts";
import { type Facilitator, type Handover, ccdSender } from "./ccd-send.ts";
import { sameAccount } from "./ccd-sign.ts";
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
}

type Env = Record<string, string | undefined>;

function setting(env: Env, name: string): string {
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

function isLocal(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

/** The settings, all from the environment. The key never goes anywhere but
 * the signer: an error names the variable, never its value. */
export function readSettings(env: Env): CcdSettings {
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
  return {
    node: { host, port, tls },
    guard: contractAddress(setting(env, "CSG_GUARD"), "CSG_GUARD"),
    agent,
    agentKey,
    sponsor,
    facilitatorUrl: url.href.replace(/\/$/, ""),
    allowedMicroCcd: BigInt(dust),
  };
}

export const MAX_ANSWER_CHARS = 65_536;

/** Our facilitator over HTTP. `POST <url>/sponsor` with the signed
 * transaction; 200 with the co-signed transaction it submitted, or 409 with
 * why it won't sponsor it (nothing submitted). Anything else is an error,
 * which the sender reads as "unknown". */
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
      if (response.status !== 200 && response.status !== 409) {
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
      if (response.status === 200) {
        if (typeof fields.transaction !== "string") {
          throw new Error("the facilitator sent no transaction");
        }
        return { kind: "sponsored", transaction: fields.transaction };
      }
      if (typeof fields.refused !== "string") {
        throw new Error("the facilitator refused without saying why");
      }
      return { kind: "refused", why: fields.refused.slice(0, 300) };
    },
  };
}

export interface StartDeps {
  client: GrpcLike & SenderGrpcLike;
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
  const chain = chainOf(await genesisHash(client));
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
  const sender = ccdSender({
    guard: settings.guard,
    agent: settings.agent,
    signer: deps.signer ?? buildBasicAccountSigner(settings.agentKey),
    sponsor: settings.sponsor,
    node: grpcSenderNode(client),
    facilitator,
  });
  // Async, so input it can't read comes back as a rejection like the rest.
  return async (args) =>
    ccdPay(parseCcdPayInput(args), { guard: settings.guard, node, schema, sender, sponsor: settings.sponsor });
}
