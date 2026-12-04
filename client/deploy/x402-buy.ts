#!/usr/bin/env node
// One x402 purchase, as the demo's buyer agent: GET a resource, answer its
// 402 with the `pay` tool (the code csg-pay-mcp serves, started the same
// way), then GET it again with the PAYMENT-SIGNATURE the tool printed. It
// stands in for the model and its fetch tool, so a run shows each step:
//
//   node client/deploy/x402-buy.ts http://127.0.0.1:8403/report
//
// A payment over the approval threshold comes back pending. Once the
// approver has approved it (csg-approve prints the transaction's hash), run
// it again with that hash: the tool then pays nothing, checks the approval
// on chain and gives the PAYMENT-SIGNATURE (`paid_tx`):
//
//   node client/deploy/x402-buy.ts http://127.0.0.1:8403/report <hash>
//
// Settings are csg-pay-mcp's (CSG_NODE, CSG_GUARD, CSG_AGENT, CSG_AGENT_KEY,
// CSG_SPONSOR, CSG_FACILITATOR_URL, and CSG_BUYER_AGENT with CSG_BUYER_CARD
// for a seller that asks for a badge). The key is removed from the
// environment once read and never printed. It pays at most once: whatever
// the tool answers, it doesn't ask it again.

import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";

import { loadSchema } from "../src/ccd-guard.ts";
import { httpFacilitator, readSettings, startCcdPay } from "../src/ccd-main.ts";
import { plain } from "../src/display.ts";

const say = (line: string) => console.log(line);
const decode = (b64: string | null) => (b64 === null ? null : JSON.parse(Buffer.from(b64, "base64").toString("utf8")));

try {
  const url = process.argv[2];
  if (url === undefined || !/^https?:\/\//.test(url)) {
    throw new Error("usage: x402-buy.ts <resource URL> [<hash of the transaction that paid it>]");
  }
  const paidTx = process.argv[3];
  const settings = readSettings(process.env);
  delete process.env.CSG_AGENT_KEY;
  const { host, port, tls } = settings.node;
  const client = new ConcordiumGRPCNodeClient(host, port, tls ? credentials.createSsl() : credentials.createInsecure(), {
    timeout: 15_000,
  });
  const run = await startCcdPay(settings, { client, schema: loadSchema(), facilitator: httpFacilitator(settings.facilitatorUrl) });

  const first = await fetch(url, { redirect: "error" });
  say(`GET ${url}: ${first.status}`);
  if (first.status !== 402) {
    throw new Error(`expected a 402, got ${first.status}`);
  }
  const challenge = decode(first.headers.get("payment-required"));
  const accepted = challenge.accepts[0];
  say(`  asks ${accepted.amount} microCCD for agent ${accepted.extra.agentTokenId}, paid to ${accepted.payTo}`);
  say(`  buyer badge: ${challenge.extensions?.["concordium-buyer-badge"] ? "required" : "not asked"}`);
  say(`  payee card: ${challenge.extensions?.["concordium-payee-card"] ? "shown" : "none"}; resource ${plain(String(challenge.resource?.url))}`);

  const report = await run(paidTx === undefined ? { x402: challenge, url } : { x402: challenge, url, paid_tx: paidTx });
  say(`pay${paidTx === undefined ? "" : ` (claiming ${paidTx})`}: ${report.status}`);
  for (const line of report.text.split("\n")) {
    say(`  ${line.startsWith("x402 PAYMENT-SIGNATURE ") ? "x402 PAYMENT-SIGNATURE <base64>" : line}`);
  }
  const header = /\nx402 PAYMENT-SIGNATURE ([A-Za-z0-9+/=]+)$/.exec(report.text)?.[1];
  if (header === undefined) {
    throw new Error("the tool gave no PAYMENT-SIGNATURE, so there is nothing to retry with");
  }

  const second = await fetch(url, { headers: { "PAYMENT-SIGNATURE": header }, redirect: "error" });
  say(`GET ${url} with PAYMENT-SIGNATURE: ${second.status}`);
  const response = decode(second.headers.get("payment-response"));
  if (response !== null) {
    say(`  PAYMENT-RESPONSE ${JSON.stringify(response)}`);
  }
  say(`  ${plain((await second.text()).slice(0, 400))}`);
  process.exitCode = second.status === 200 ? 0 : 1;
} catch (e) {
  console.error(`x402-buy: ${plain((e as Error).message)}`);
  process.exitCode = 1;
}
// The gRPC channel would keep the process alive.
process.exit();
