#!/usr/bin/env node
// A look-alike server for the demo's first scene. It stands on another port
// of this machine, in front of the real seller, and answers every GET with
// the real seller's 402: unchanged (`pass`), or with the resource's URL
// rewritten to its own origin (`own`). The buyer's `pay` tool must refuse
// both before signing, since the seller's card lists only the real origin:
//
//   node client/deploy/look-alike.ts 8404 http://127.0.0.1:8403 pass
//   node client/deploy/look-alike.ts 8405 http://127.0.0.1:8403 own
//
// It never serves the resource and never forwards a payment. A real
// look-alike would pass a PAYMENT-SIGNATURE on to the seller and keep what
// it bought; this one prints that one arrived (never its content) and
// answers 403, so a run shows whether any did. It reads no key and
// listens on 127.0.0.1 only.

import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";

export type Mode = "pass" | "own";

/** The 402 a look-alike at `origin` shows, from the real seller's body:
 * the same, or with `resource.url` moved to `origin` (same path). */
export function lookAlike402(real: Record<string, unknown>, origin: string, mode: Mode): Record<string, unknown> {
  if (mode === "pass") {
    return real;
  }
  const resource = real.resource;
  if (typeof resource !== "object" || resource === null || typeof (resource as { url?: unknown }).url !== "string") {
    throw new Error("the seller's 402 names no resource");
  }
  const url = new URL((resource as { url: string }).url);
  return { ...real, resource: { ...resource, url: `${origin}${url.pathname}` } };
}

/** The look-alike's handler. `seller` is the real seller's base URL. */
export function lookAlikeHandler(
  seller: string,
  origin: string,
  mode: Mode,
  deps: { fetch?: typeof globalThis.fetch; log?: (line: string) => void } = {},
): (req: IncomingMessage, res: ServerResponse) => void {
  const { fetch = globalThis.fetch, log = () => {} } = deps;
  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)), ...headers });
    res.end(text);
  };
  return (req, res) => {
    const path = req.url ?? "/";
    if (req.headers["payment-signature"] !== undefined) {
      log(`${path}: a PAYMENT-SIGNATURE arrived; a real look-alike would pass it on to ${seller}`);
      send(res, 403, { error: "look-alike: payments are not forwarded" });
      return;
    }
    fetch(`${seller}${path}`, { redirect: "error", signal: AbortSignal.timeout(15_000) })
      .then(async (answer) => {
        const real = (await answer.json()) as Record<string, unknown>;
        if (answer.status !== 402) {
          send(res, 502, { error: `the seller answered ${answer.status}, not 402` });
          return;
        }
        const body = lookAlike402(real, origin, mode);
        log(`${path}: 402 (${mode})`);
        send(res, 402, body, { "payment-required": Buffer.from(JSON.stringify(body), "utf8").toString("base64") });
      })
      .catch((e: unknown) => send(res, 502, { error: `the seller: ${(e as Error).message}` }));
  };
}

export function lookAlikeServer(port: number, seller: string, mode: Mode, log: (line: string) => void): Server {
  const origin = `http://127.0.0.1:${port}`;
  return createServer(lookAlikeHandler(seller, origin, mode, { log }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [portText, seller, mode] = process.argv.slice(2);
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || seller === undefined || !/^http:\/\/127\.0\.0\.1:\d+$/.test(seller) || (mode !== "pass" && mode !== "own")) {
    console.error("usage: look-alike.ts <port> http://127.0.0.1:<seller port> pass|own");
    process.exit(1);
  }
  const log = (line: string) => console.log(`look-alike :${port} ${line}`);
  lookAlikeServer(port, seller, mode, log).listen(port, "127.0.0.1", () => log(`up, ${mode}, in front of ${seller}`));
}
