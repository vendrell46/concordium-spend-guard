#!/usr/bin/env node
// The guard's record, from the chain: every event it logged, with checks
// that nothing is missing (client/src/ccd-record.ts). Read only: no key, no
// account, nothing signed.
//
//   CSG_NODE=grpc.testnet.concordium.com:20000 CSG_GUARD="<13159,0>" csg-record [--md] [hash ...]
//
// Prints the record as JSON, or as Markdown with --md. Hashes given after
// the options are read too (a deposit or a pruneExpired from an account
// that holds no role). CSG_WALLET_PROXY overrides the wallet-proxy the
// network's genesis picks. Exits 0 when the record is complete, 2 when a
// check failed, 1 on an error.

import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";

import { loadSchema } from "../src/ccd-guard.ts";
import { contractAddress, nodeSettings, setting } from "../src/ccd-main.ts";
import { EXPLORERS, WALLET_PROXIES, collectRecord, grpcRecordNode, httpGetJson, renderRecord, walletProxySource } from "../src/ccd-record.ts";
import { plain } from "../src/display.ts";

try {
  const args = process.argv.slice(2);
  const md = args[0] === "--md";
  const extra = md ? args.slice(1) : args;
  for (const hash of extra) {
    if (!/^[0-9a-f]{64}$/.test(hash)) {
      throw new Error(`not a transaction hash: ${plain(hash)}`);
    }
  }
  const { host, port, tls } = nodeSettings(process.env);
  const guard = contractAddress(setting(process.env, "CSG_GUARD"), "CSG_GUARD");
  const client = new ConcordiumGRPCNodeClient(host, port, tls ? credentials.createSsl() : credentials.createInsecure(), { timeout: 15_000 });
  const node = grpcRecordNode(client, guard);
  const network = `ccd:${(await node.genesisHex()).slice(0, 32)}`;
  const base = process.env.CSG_WALLET_PROXY ?? WALLET_PROXIES[network];
  if (base === undefined) {
    throw new Error(`no wallet-proxy for ${network}: set CSG_WALLET_PROXY`);
  }
  const u = new URL(base);
  if (u.protocol !== "https:" || u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "") {
    throw new Error("CSG_WALLET_PROXY must be an https URL without credentials, query or fragment");
  }
  const record = await collectRecord({
    node,
    source: walletProxySource(u.origin + u.pathname.replace(/\/$/, ""), httpGetJson()),
    schema: loadSchema(),
    guard,
    extra,
  });
  process.stdout.write(md ? renderRecord(record, EXPLORERS[network] ?? null) : `${JSON.stringify(record, null, 2)}\n`);
  process.exitCode = record.complete ? 0 : 2;
} catch (e) {
  console.error(`csg-record: ${plain((e as Error).message)}`);
  process.exitCode = 1;
}
