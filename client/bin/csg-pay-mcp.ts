#!/usr/bin/env node
// The Concordium `pay` MCP server, over stdio. Settings come from the
// environment (client/src/ccd-main.ts lists them). It won't start on
// mainnet, or unless this account is the guard's agent and holds no CCD it
// could spend outside the guard. Every payment is sponsored by our
// facilitator; the agent's process never holds the sponsor's key.

import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";

import { loadSchema } from "../src/ccd-guard.ts";
import { httpFacilitator, readSettings, startCcdPay } from "../src/ccd-main.ts";
import { CCD_PAY_TOOL, CCD_SERVER } from "../src/ccd-pay.ts";
import { plain } from "../src/display.ts";
import { serve } from "../src/mcp.ts";

try {
  const settings = readSettings(process.env);
  delete process.env.CSG_AGENT_KEY;

  const { host, port, tls } = settings.node;
  const client = new ConcordiumGRPCNodeClient(
    host,
    port,
    tls ? credentials.createSsl() : credentials.createInsecure(),
    { timeout: 15_000 },
  );
  const run = await startCcdPay(settings, {
    client,
    schema: loadSchema(),
    facilitator: httpFacilitator(settings.facilitatorUrl),
  });
  await serve(process.stdin, process.stdout, run, CCD_PAY_TOOL, CCD_SERVER);
} catch (e) {
  // Stdout is the protocol's.
  console.error(`csg-pay-mcp: ${plain((e as Error).message)}`);
  process.exitCode = 1;
}
