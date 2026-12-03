#!/usr/bin/env node
// The demo's resource server: sells one report as agent CSG_SELLER_AGENT,
// paid through the guard and checked by our facilitator. Settings come from
// the environment (client/src/ccd-seller.ts lists them). It won't start on
// mainnet, or unless the seller's registry entry is Active with a wallet and
// anchors the card at CSG_SELLER_CARD, which lists CSG_SELLER_URL.
// The settle token is removed from the environment once read.

import { readFile } from "node:fs/promises";

import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";

import { loadSchema } from "../src/ccd-guard.ts";
import { isLocal } from "../src/ccd-main.ts";
import { grpcSellerChain, httpSellerFacilitator, readSellerSettings, seller, sellerServer, startSeller } from "../src/ccd-seller.ts";
import { plain } from "../src/display.ts";

const log = (line: string) => console.error(`csg-seller: ${line}`);

try {
  const settings = readSellerSettings(process.env);
  delete process.env.CSG_SETTLE_TOKEN;

  const { host, port, tls } = settings.node;
  const client = new ConcordiumGRPCNodeClient(
    host,
    port,
    tls ? credentials.createSsl() : credentials.createInsecure(),
    { timeout: 15_000 },
  );
  const chain = grpcSellerChain(client, loadSchema());
  const card = new Uint8Array(await readFile(settings.cardFile));
  const s = await startSeller(settings, { client, chain, card });
  const facilitator = httpSellerFacilitator(settings.facilitatorUrl, settings.settleToken);
  const server = sellerServer(seller(s, { chain, facilitator, log }), log);
  server.on("error", (e) => {
    log(plain(e.message));
    process.exit(1);
  });
  server.listen(settings.listen.port, settings.listen.host, () => {
    log(`agent ${s.agentTokenId} on ${s.network}, paid at ${s.payTo}, selling ${s.baseUrl}/report to ${s.buyers} buyers`);
    if (!isLocal(settings.listen.host)) {
      log("listening beyond this machine: serve it through TLS");
    }
  });
} catch (e) {
  log(plain((e as Error).message));
  process.exitCode = 1;
}
