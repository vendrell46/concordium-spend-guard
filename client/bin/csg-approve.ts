#!/usr/bin/env node
// The approver's tool for concordium-spend-guard (client/src/ccd-approve.ts
// has the rules). It reads $XDG_CONFIG_HOME/concordium-spend-guard/
// approver.json (or ~/.config/...), and nothing the agent prints can change
// the guard it talks to. It signs only after the person at the terminal
// types the request number back. The key comes from CSG_APPROVER_KEY
// (removed from the environment at start) or the config's key file, read
// only then.

import { readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline/promises";

import { buildBasicAccountSigner } from "@concordium/web-sdk";
import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";

import { configPath, loadApproverKey, parseApproverConfig, runApprover } from "../src/ccd-approve.ts";
import { loadSchema } from "../src/ccd-guard.ts";
import { grpcApproverNode } from "../src/ccd-node.ts";
import { plain } from "../src/display.ts";

const envKey = process.env.CSG_APPROVER_KEY;
delete process.env.CSG_APPROVER_KEY;

try {
  const config = parseApproverConfig(readFileSync(configPath(process.env), "utf8"));
  const { host, port, tls } = config.node;
  const client = new ConcordiumGRPCNodeClient(host, port, tls ? credentials.createSsl() : credentials.createInsecure(), {
    timeout: 15_000,
  });
  process.exitCode = await runApprover(process.argv.slice(2), {
    config,
    schema: loadSchema(),
    node: grpcApproverNode(client, config.guard),
    out: (line) => console.log(line),
    async ask(question) {
      // Not from a pipe: a yes has to come from a person.
      if (!process.stdin.isTTY) {
        throw new Error("nothing is signed without a person at a terminal: run csg-approve in one");
      }
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
    async signer() {
      return buildBasicAccountSigner(
        loadApproverKey({
          envKey,
          keyFile: config.keyFile,
          approver: config.approver,
          mode: (path) => statSync(path).mode,
          read: (path) => readFileSync(path, "utf8"),
        }),
      );
    },
  });
} catch (e) {
  console.error(`csg-approve: ${plain((e as Error).message)}`);
  process.exitCode = 1;
}
// The gRPC channel would keep the process alive: exit once the output is
// written (a pipe on macOS is written asynchronously).
process.stdout.write("", () => process.stderr.write("", () => process.exit()));
