#!/usr/bin/env node
// Our facilitator: sponsors the guard's agent's signed `pay` transactions
// (`/sponsor`, for the `pay` tool) and vouches for guarded x402 payments
// (`/verify` and `/settle`, for resource servers). Settings come from the
// environment (client/src/ccd-service.ts lists them). It won't start on
// mainnet, with a sponsor that holds one of the guard's roles, or with a
// key that isn't the sponsor's on chain. The sponsor's key and the settle
// token are removed from the environment once read.

import { createServer } from "node:http";

import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";

import { loadSchema } from "../src/ccd-guard.ts";
import { type SettledStore, fileStore, memoryStore } from "../src/ccd-settle.ts";
import { facilitatorHandler, listensLocally, readFacilitatorSettings, startFacilitator } from "../src/ccd-service.ts";
import { plain } from "../src/display.ts";

const log = (line: string) => console.error(`csg-facilitator: ${line}`);

try {
  const settings = readFacilitatorSettings(process.env);
  delete process.env.CSG_SPONSOR_KEY;
  delete process.env.CSG_SETTLE_TOKEN;

  const { host, port, tls } = settings.node;
  const client = new ConcordiumGRPCNodeClient(
    host,
    port,
    tls ? credentials.createSsl() : credentials.createInsecure(),
    { timeout: 15_000 },
  );
  let store: SettledStore;
  if (settings.settledFile === null) {
    log("CSG_SETTLED_FILE is not set: settled payments are kept in memory, and a restart forgets them");
    store = memoryStore();
  } else {
    store = await fileStore(settings.settledFile);
  }
  const started = await startFacilitator(settings, { client, schema: loadSchema(), store, log });
  const server = createServer(facilitatorHandler(started.deps));
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.on("error", (e) => {
    // A port in use, say. The gRPC channel would keep the process alive.
    log(plain(e.message));
    process.exit(1);
  });
  server.listen(settings.listen.port, settings.listen.host, () => {
    const where = `${settings.listen.host}:${settings.listen.port}`;
    log(`on ${started.network}, sponsoring ${started.agent}'s pay to <${settings.guard.index},${settings.guard.subindex}>, listening on ${where}`);
    if (!listensLocally(settings)) {
      log("listening beyond this machine: serve it through TLS");
    }
  });
} catch (e) {
  log(plain((e as Error).message));
  process.exitCode = 1;
}
