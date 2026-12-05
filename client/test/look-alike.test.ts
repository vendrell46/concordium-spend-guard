import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import { lookAlike402, lookAlikeHandler } from "../deploy/look-alike.ts";

const REAL = {
  x402Version: 2,
  error: "PAYMENT-SIGNATURE header is required",
  resource: { url: "http://127.0.0.1:8403/report", description: "a report", mimeType: "application/json" },
  accepts: [{ scheme: "exact", payTo: "seller" }],
  extensions: { "concordium-payee-card": { info: { agentTokenId: "1491", card: "e30=" } } },
};

test("look-alike: pass shows the seller's 402 as it is; own moves only the resource's URL", () => {
  assert.deepEqual(lookAlike402(REAL, "http://127.0.0.1:8405", "pass"), REAL);
  const own = lookAlike402(REAL, "http://127.0.0.1:8405", "own");
  assert.deepEqual(own, { ...REAL, resource: { ...REAL.resource, url: "http://127.0.0.1:8405/report" } });
  assert.equal(REAL.resource.url, "http://127.0.0.1:8403/report");
  assert.throws(() => lookAlike402({ x402Version: 2 }, "http://127.0.0.1:8405", "own"), /names no resource/);
});

async function serve(handler: ReturnType<typeof lookAlikeHandler>): Promise<{ base: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test("look-alike: answers with the seller's 402 in the body and PAYMENT-REQUIRED, and forwards no payment", async () => {
  const asked: string[] = [];
  const lines: string[] = [];
  const fetch = (async (url: string) => {
    asked.push(url);
    return new Response(JSON.stringify(REAL), { status: 402, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  const s = await serve(lookAlikeHandler("http://127.0.0.1:8403", "http://127.0.0.1:8405", "own", { fetch, log: (l) => lines.push(l) }));
  try {
    const first = await globalThis.fetch(`${s.base}/report`);
    assert.equal(first.status, 402);
    const want = lookAlike402(REAL, "http://127.0.0.1:8405", "own");
    assert.deepEqual(await first.json(), want);
    assert.deepEqual(JSON.parse(Buffer.from(first.headers.get("payment-required")!, "base64").toString("utf8")), want);
    assert.deepEqual(asked, ["http://127.0.0.1:8403/report"]);

    const paid = await globalThis.fetch(`${s.base}/report`, { headers: { "payment-signature": "c2VjcmV0LWNsYWlt" } });
    assert.equal(paid.status, 403);
    await paid.text();
    assert.deepEqual(asked, ["http://127.0.0.1:8403/report"], "a payment never reaches the seller");
    assert.equal(lines.length, 2);
    assert.match(lines[1], /a PAYMENT-SIGNATURE arrived/);
    assert.ok(!lines.join("\n").includes("c2VjcmV0"), "the payment itself isn't printed");
  } finally {
    await s.close();
  }
});

test("look-alike: a seller that doesn't answer 402 gets a 502", async () => {
  const fetch = (async () => new Response(JSON.stringify({ report: "free" }), { status: 200 })) as unknown as typeof globalThis.fetch;
  const s = await serve(lookAlikeHandler("http://127.0.0.1:8403", "http://127.0.0.1:8404", "pass", { fetch }));
  try {
    const answer = await globalThis.fetch(`${s.base}/report`);
    assert.equal(answer.status, 502);
    assert.match((await answer.json()).error, /answered 200, not 402/);
  } finally {
    await s.close();
  }
});
