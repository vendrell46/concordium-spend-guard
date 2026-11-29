// Our facilitator as an HTTP service (bin/csg-facilitator.ts runs it).
//
// - `POST /sponsor` is the `pay` tool's door: `{ "transaction": <the
//   agent's signed pay> }`. 200 with the co-signed transaction it
//   submitted, its hash and the dry run's decision; 409 when it won't
//   sponsor it; 429 when it's busy or this hour's sponsorship budget is
//   spent (with Retry-After); 502 when it co-signed and the submission
//   failed, with the co-signed transaction, since it may still run. Every
//   answer but 200 and 502 means nothing was submitted. It needs no
//   credential: it sponsors only what the guard's agent signed.
// - `POST /verify` and `POST /settle` are x402's facilitator API for
//   resource servers (ccd-settle.ts), and need the bearer token
//   `CSG_SETTLE_TOKEN`: anyone could otherwise settle someone else's
//   payment first, and the resource server that was paid would be refused.
// - `GET /supported` lists the one kind it settles.
//
// It listens on this machine by default; put it behind TLS to serve
// anything else (the `pay` tool only talks https to a remote facilitator).

import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { AccountAddress, buildBasicAccountSigner, signMessage, verifyMessageSignature } from "@concordium/web-sdk";
import type { AccountSigner } from "@concordium/web-sdk";

import { type Budget, type Sponsored, energyBudget, onceUntilExpiry, sponsorPay } from "./ccd-facilitator.ts";
import { accountJson } from "./ccd-guard.ts";
import { type Env, contractAddress, isLocal, nodeSettings, setting } from "./ccd-main.ts";
import { type FacilitatorGrpcLike, type GuardAddress, chainOf, genesisHash, grpcFacilitatorNode, grpcGuardNode } from "./ccd-node.ts";
import { eventType, guardConfig } from "./ccd-pay.ts";
import { type SettleResponse, type SettledStore, type VerifyResponse, settlePayment, verifyPayment } from "./ccd-settle.ts";
import { PAY_ENERGY, sameAccount } from "./ccd-sign.ts";
import { registryJson } from "./ccd-x402.ts";
import { plain, printable } from "./display.ts";

/** A request body: one signed transaction, or an x402 request holding a
 * payment payload and its requirements. A few KiB each. */
export const MAX_BODY_BYTES = 65_536;
export const MAX_IN_FLIGHT = 8;

export interface ServiceDeps {
  sponsor(signed: string): Promise<Sponsored>;
  verify(body: unknown): Promise<VerifyResponse>;
  settle(body: unknown): Promise<SettleResponse>;
  supported: unknown;
  /** The bearer token for /verify and /settle. */
  settleToken: string;
  maxInFlight?: number;
  log?: (line: string) => void;
}

const ROUTES: Record<string, string> = {
  "/sponsor": "POST",
  "/verify": "POST",
  "/settle": "POST",
  "/supported": "GET",
};

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(text)),
    "cache-control": "no-store",
    ...headers,
  });
  res.end(text);
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The body as JSON, at most MAX_BODY_BYTES. */
async function readJson(req: IncomingMessage): Promise<unknown> {
  const type = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") {
    throw new HttpError(415, "the body must be application/json");
  }
  const declared = req.headers["content-length"];
  if (declared !== undefined && Number(declared) > MAX_BODY_BYTES) {
    throw new HttpError(413, `the body is over ${MAX_BODY_BYTES} bytes`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, `the body is over ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "the body is not JSON");
  }
}

/** Compares digests, so neither the length nor the content of the token
 * leaks through timing. */
function tokenMatches(header: string | undefined, token: string): boolean {
  const m = /^Bearer (\S+)$/.exec(header ?? "");
  if (m === null) {
    return false;
  }
  const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();
  return timingSafeEqual(digest(m[1]), digest(token));
}

function sponsorAnswer(res: ServerResponse, r: Sponsored): void {
  switch (r.kind) {
    case "sponsored":
      return send(res, 200, { transaction: r.transaction, txHash: r.txHash, dryRun: r.dryRun });
    case "refused":
      return send(res, 409, { refused: r.why });
    case "over-budget":
      return send(res, 429, { refused: r.why, retryAfterS: r.retryAfterS }, { "retry-after": String(r.retryAfterS) });
    case "unsure":
      return send(res, 502, { error: r.why, transaction: r.transaction });
  }
}

/** The request handler, for `http.createServer`. */
export function facilitatorHandler(deps: ServiceDeps): (req: IncomingMessage, res: ServerResponse) => void {
  const { maxInFlight = MAX_IN_FLIGHT, log = () => {} } = deps;
  if (deps.settleToken.length < 32) {
    throw new Error("the settle token must be at least 32 characters");
  }
  let inFlight = 0;

  async function handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    if (path === "/supported") {
      return send(res, 200, deps.supported);
    }
    if ((path === "/verify" || path === "/settle") && !tokenMatches(req.headers.authorization, deps.settleToken)) {
      return send(res, 401, { error: "a bearer token is required" }, { "www-authenticate": "Bearer" });
    }
    const body = await readJson(req);
    if (path === "/sponsor") {
      const fields = body as { transaction?: unknown } | null;
      if (typeof fields !== "object" || fields === null || typeof fields.transaction !== "string") {
        throw new HttpError(400, "the body must be { \"transaction\": <the signed pay> }");
      }
      return sponsorAnswer(res, await deps.sponsor(fields.transaction));
    }
    return send(res, 200, path === "/verify" ? await deps.verify(body) : await deps.settle(body));
  }

  return (req, res) => {
    const started = performance.now();
    const path = (req.url ?? "").split("?")[0];
    res.on("finish", () => {
      log(`${plain(req.method ?? "")} ${plain(path).slice(0, 80)} ${res.statusCode} ${Math.round(performance.now() - started)} ms`);
    });
    const method = ROUTES[path];
    if (method === undefined) {
      return send(res, 404, { error: "no such path" });
    }
    if (req.method !== method) {
      return send(res, 405, { error: `${path} takes ${method}` }, { allow: method });
    }
    if (inFlight >= maxInFlight) {
      // 429 like a spent budget: the `pay` tool reads it as "not sponsored".
      return send(res, 429, { refused: "the facilitator is busy; try again in 1 s", retryAfterS: 1 }, { "retry-after": "1" });
    }
    inFlight += 1;
    handle(req, res, path)
      .catch((e: unknown) => {
        if (res.headersSent) {
          return;
        }
        if (e instanceof HttpError) {
          return send(res, e.status, { error: e.message });
        }
        // Not sponsorPay, which doesn't throw: a verify or settle whose
        // node failed, or a request that broke off.
        return send(res, 500, { error: plain(`the facilitator failed: ${(e as Error).message}`) });
      })
      .finally(() => {
        inFlight -= 1;
      });
  };
}

// ---- Settings and start ----------------------------------------------------

export interface FacilitatorSettings {
  node: { host: string; port: number; tls: boolean };
  guard: GuardAddress;
  /** Our account, which sponsors every payment, and its key. */
  sponsor: string;
  sponsorKey: string;
  settleToken: string;
  listen: { host: string; port: number };
  /** The energy sponsored in any hour, at most. */
  energyPerHour: bigint;
  /** Where settled hashes are kept; memory only if unset. */
  settledFile: string | null;
}

/** 50 payments at `pay`'s energy limit. */
export const DEFAULT_ENERGY_PER_HOUR = 50n * PAY_ENERGY;

/** The settings, all from the environment. Errors name a variable, never
 * the value of the key or the token. */
export function readFacilitatorSettings(env: Env): FacilitatorSettings {
  const node = nodeSettings(env);
  const sponsorKey = setting(env, "CSG_SPONSOR_KEY");
  if (!/^[0-9a-f]{64}$/.test(sponsorKey)) {
    throw new Error("CSG_SPONSOR_KEY must be the sponsor's ed25519 key, 64 lowercase hex characters");
  }
  const settleToken = setting(env, "CSG_SETTLE_TOKEN");
  if (!/^[\x21-\x7e]{32,}$/.test(settleToken)) {
    throw new Error("CSG_SETTLE_TOKEN must be at least 32 printable characters, no spaces");
  }
  const listen = env.CSG_LISTEN ?? "127.0.0.1:8402";
  const m = /^([A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\]):(\d{1,5})$/.exec(listen);
  if (m === null || Number(m[2]) > 65535) {
    throw new Error(`CSG_LISTEN must be host:port, not ${printable(listen)}`);
  }
  const perHour = env.CSG_SPONSOR_NRG_PER_HOUR ?? String(DEFAULT_ENERGY_PER_HOUR);
  if (!/^[1-9]\d{0,18}$/.test(perHour) || BigInt(perHour) < PAY_ENERGY) {
    throw new Error(`CSG_SPONSOR_NRG_PER_HOUR must be a whole number of NRG, at least ${PAY_ENERGY}`);
  }
  const settledFile = env.CSG_SETTLED_FILE === undefined || env.CSG_SETTLED_FILE === "" ? null : env.CSG_SETTLED_FILE;
  return {
    node,
    guard: contractAddress(setting(env, "CSG_GUARD"), "CSG_GUARD"),
    sponsor: accountJson(setting(env, "CSG_SPONSOR"), "CSG_SPONSOR"),
    sponsorKey,
    settleToken,
    listen: { host: m[1].replace(/^\[(.*)\]$/, "$1"), port: Number(m[2]) },
    energyPerHour: BigInt(perHour),
    settledFile,
  };
}

export interface FacilitatorStart {
  client: FacilitatorGrpcLike;
  schema: Buffer;
  store: SettledStore;
  /** For tests; the sponsor's key otherwise. */
  signer?: AccountSigner;
  budget?: Budget;
  log?: (line: string) => void;
}

export interface Started {
  deps: ServiceDeps;
  /** Our chain's CAIP-2 id. */
  network: string;
  agent: string;
}

/** Everything before listening: refuse mainnet, read the guard's roles,
 * keep the sponsor apart from them, and check the key is the sponsor's on
 * chain, so a wrong key fails here and not at the first payment. */
export async function startFacilitator(settings: FacilitatorSettings, start: FacilitatorStart): Promise<Started> {
  const { client, schema, store } = start;
  const genesis = await genesisHash(client);
  if (chainOf(genesis) === "mainnet") {
    throw new Error("refusing to run on mainnet: this facilitator is for testnet");
  }
  const network = `ccd:${genesis.slice(0, 32)}`;
  const config = await guardConfig(grpcGuardNode(client, settings.guard), schema);
  for (const [role, account] of [
    ["agent", config.agent],
    ["owner", config.owner],
    ["approver", config.approver],
  ] as const) {
    // The agent's account paying its own fees could spend outside the
    // guard; an owner or approver sponsoring could approve what it sponsors.
    if (sameAccount(account, settings.sponsor)) {
      throw new Error(`the sponsor's account is the guard's ${role}`);
    }
  }
  const signer = start.signer ?? buildBasicAccountSigner(settings.sponsorKey);
  const probe = `concordium-spend-guard/facilitator/${genesis}`;
  const info = await client.getAccountInfo(AccountAddress.fromBase58(settings.sponsor));
  const proof = await signMessage(AccountAddress.fromBase58(settings.sponsor), probe, signer);
  if (!(await verifyMessageSignature(probe, proof, info))) {
    throw new Error("CSG_SPONSOR_KEY is not a key of CSG_SPONSOR's account on chain");
  }

  const node = grpcFacilitatorNode(client, settings.guard);
  const budget = start.budget ?? energyBudget(settings.energyPerHour);
  const once = onceUntilExpiry();
  const registry = registryJson(config.registry);
  const settleDeps = {
    guard: settings.guard,
    registry,
    sponsor: settings.sponsor,
    network,
    types: eventType(schema),
    // Read once at start, like the agent /sponsor accepts: restart after
    // setAgent, or the new agent's claims are refused.
    agent: config.agent,
    node,
  };
  const deps: ServiceDeps = {
    sponsor: (signed) =>
      sponsorPay(signed, { guard: settings.guard, agent: config.agent, sponsor: settings.sponsor, signer, schema, node, budget, once }),
    verify: (body) => verifyPayment(body, settleDeps),
    settle: (body) => settlePayment(body, { ...settleDeps, store }),
    supported: {
      kinds: [
        {
          x402Version: 2,
          scheme: "exact",
          network,
          extra: { feePayer: settings.sponsor, agentRegistry: registry, payer: registryJson(settings.guard) },
        },
      ],
      extensions: [],
      signers: { [network]: [settings.sponsor] },
    },
    settleToken: settings.settleToken,
    ...(start.log === undefined ? {} : { log: start.log }),
  };
  return { deps, network, agent: config.agent };
}

/** For the start-up line: whether the address it listens on is only this
 * machine's. */
export function listensLocally(settings: FacilitatorSettings): boolean {
  return isLocal(settings.listen.host);
}
