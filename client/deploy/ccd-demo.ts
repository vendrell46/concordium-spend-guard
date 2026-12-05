#!/usr/bin/env node
// The demo's processes on testnet, each started with only the settings it
// needs and at most one key, its own role's. Run from the repository's
// root, one terminal per process ([concordium/DEMO.md](../../concordium/DEMO.md)):
//
//   node client/deploy/ccd-demo.ts <roles dir> facilitator
//   node client/deploy/ccd-demo.ts <roles dir> seller [<price in microCCD>]
//   node client/deploy/ccd-demo.ts <roles dir> look-alike <port> pass|own
//   node client/deploy/ccd-demo.ts <roles dir> buy <url> [<approval's hash>]
//   node client/deploy/ccd-demo.ts <roles dir> approve list | <id> | reject <id>
//   node client/deploy/ccd-demo.ts <roles dir> record [--md]
//
// <roles dir> holds the test accounts' key files, `sponsor.json`,
// `agent.json` and `owner.json` ({ "address", "signKey", ... }), each
// readable by its owner only; their addresses must be the ones in
// concordium/testnet.json, which gives everything else. The seller, the
// look-alike and the record read no key. The approver's key stays in its
// file: csg-approve reads it there itself, after the person types the
// request number back.
//
// Each child gets a fresh environment: PATH, a HOME and TMPDIR of the
// demo's own under <roles dir>/demo, and its settings. Nothing else of
// this shell (API keys, tokens) reaches it, and the key is never on a
// command line. The facilitator and the seller share a random settle
// token, made once in <roles dir>/demo.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const USAGE = `usage: ccd-demo.ts <roles dir> facilitator | seller [<price>] | look-alike <port> pass|own | buy <url> [<hash>] | approve list|<id>|reject <id> | record [--md]`;

export const TESTNET_NODE = "grpc.testnet.concordium.com:20000";
export const FACILITATOR_URL = "http://127.0.0.1:8402";
export const SELLER_URL = "http://127.0.0.1:8403";

export interface World {
  guard: string;
  registry: string;
  roles: { owner: string; agent: string; sponsor: string; seller: string };
  sellerAgent: number | string;
  buyerAgent: number | string;
}

export type Role = "sponsor" | "agent";

/** What to start: a script under client/, its arguments, its settings,
 * and the role whose key it gets, in which variable (none for most). */
export interface Plan {
  script: string;
  args: string[];
  env: Record<string, string>;
  key: { role: Role; variable: string } | null;
  /** The approver's config, written before csg-approve starts. */
  approverConfig: Record<string, unknown> | null;
  /** Whether the shared settle token goes in as CSG_SETTLE_TOKEN. */
  settleToken: boolean;
}

const HASH = /^[0-9a-f]{64}$/;
const ID = /^(?:0|[1-9]\d{0,19})$/;

/** The plan for one process. `state` is <roles dir>/demo, `roles` the
 * roles directory, both absolute; `node` the node to use. Throws USAGE for
 * anything but the forms above. */
export function demoPlan(argv: string[], world: World, dirs: { roles: string; state: string }, node: string): Plan {
  const [what, ...rest] = argv;
  const common = { CSG_NODE: node };
  const plan = (p: Partial<Plan> & Pick<Plan, "script" | "args" | "env">): Plan => ({
    key: null,
    approverConfig: null,
    settleToken: false,
    ...p,
  });
  if (what === "facilitator" && rest.length === 0) {
    return plan({
      script: "bin/csg-facilitator.ts",
      args: [],
      env: { ...common, CSG_GUARD: world.guard, CSG_SPONSOR: world.roles.sponsor, CSG_SETTLED_FILE: join(dirs.state, "settled.txt") },
      key: { role: "sponsor", variable: "CSG_SPONSOR_KEY" },
      settleToken: true,
    });
  }
  if (what === "seller" && (rest.length === 0 || (rest.length === 1 && /^[1-9]\d{0,18}$/.test(rest[0])))) {
    return plan({
      script: "bin/csg-seller.ts",
      args: [],
      env: {
        ...common,
        CSG_REGISTRY: world.registry,
        CSG_SELLER_AGENT: String(world.sellerAgent),
        CSG_SPONSOR: world.roles.sponsor,
        CSG_FACILITATOR_URL: FACILITATOR_URL,
        CSG_SELLER_URL: SELLER_URL,
        CSG_SELLER_CARD: "../concordium/agents/seller.json",
        CSG_BUYERS: "verified",
        ...(rest.length === 1 ? { CSG_PRICE_MICROCCD: rest[0] } : {}),
      },
      settleToken: true,
    });
  }
  if (what === "look-alike" && rest.length === 2 && /^\d{1,5}$/.test(rest[0]) && (rest[1] === "pass" || rest[1] === "own")) {
    return plan({ script: "deploy/look-alike.ts", args: [rest[0], SELLER_URL, rest[1]], env: {} });
  }
  if (what === "buy" && (rest.length === 1 || (rest.length === 2 && HASH.test(rest[1]))) && /^https?:\/\//.test(rest[0])) {
    return plan({
      script: "deploy/x402-buy.ts",
      args: rest,
      env: {
        ...common,
        CSG_GUARD: world.guard,
        CSG_AGENT: world.roles.agent,
        CSG_SPONSOR: world.roles.sponsor,
        CSG_FACILITATOR_URL: FACILITATOR_URL,
        CSG_BUYER_AGENT: String(world.buyerAgent),
        CSG_BUYER_CARD: "../concordium/agents/buyer.json",
      },
      key: { role: "agent", variable: "CSG_AGENT_KEY" },
    });
  }
  if (
    what === "approve" &&
    ((rest.length === 1 && (rest[0] === "list" || ID.test(rest[0]))) || (rest.length === 2 && rest[0] === "reject" && ID.test(rest[1])))
  ) {
    return plan({
      script: "bin/csg-approve.ts",
      args: rest,
      env: { XDG_CONFIG_HOME: join(dirs.state, "config") },
      approverConfig: { guard: world.guard, approver: world.roles.owner, node, key_file: join(dirs.roles, "owner.json") },
    });
  }
  if (what === "record" && (rest.length === 0 || (rest.length === 1 && rest[0] === "--md"))) {
    return plan({ script: "bin/csg-record.ts", args: rest, env: { ...common, CSG_GUARD: world.guard } });
  }
  throw new Error(USAGE);
}

/** A role's key from its file: readable by its owner only, and for the
 * address the world names. Errors never quote the key. */
export function roleKey(source: string, mode: number, address: string, role: Role): string {
  if ((mode & 0o077) !== 0) {
    throw new Error(`${role}.json is readable by others (mode ${(mode & 0o777).toString(8)})`);
  }
  let j: { address?: unknown; signKey?: unknown };
  try {
    j = JSON.parse(source) as typeof j;
  } catch {
    throw new Error(`${role}.json is not JSON`);
  }
  if (typeof j.signKey !== "string" || !/^[0-9a-f]{64}$/.test(j.signKey)) {
    throw new Error(`${role}.json's signKey must be 64 lowercase hex characters`);
  }
  if (j.address !== address) {
    throw new Error(`${role}.json is for ${String(j.address)}, and testnet.json's ${role} is ${address}`);
  }
  return j.signKey;
}

/** The child's whole environment: nothing from this process but the
 * directory of this Node. */
export function childEnv(plan: Plan, state: string, extra: Record<string, string>): Record<string, string> {
  return {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: join(state, "home"),
    TMPDIR: join(state, "tmp"),
    ...plan.env,
    ...extra,
  };
}

/** The token the facilitator and the seller share, made once. Written to a
 * file of this process's own and linked into place, so a process started
 * at the same moment reads the whole token or makes its own, never half. */
export function settleToken(state: string): string {
  const path = join(state, "settle-token");
  const mine = `${path}.${process.pid}`;
  writeFileSync(mine, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
  try {
    linkSync(mine, path);
  } catch (e) {
    if ((e as { code?: unknown }).code !== "EEXIST") {
      throw e;
    }
  } finally {
    unlinkSync(mine);
  }
  const token = readFileSync(path, "utf8");
  if (!/^[0-9a-f]{64}$/.test(token) || (statSync(path).mode & 0o077) !== 0) {
    throw new Error(`${path} is not the demo's settle token, or others can read it`);
  }
  return token;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const [rolesArg, ...argv] = process.argv.slice(2);
    if (rolesArg === undefined || argv.length === 0) {
      throw new Error(USAGE);
    }
    const roles = resolve(rolesArg);
    const client = fileURLToPath(new URL("..", import.meta.url));
    const world = JSON.parse(readFileSync(join(client, "../concordium/testnet.json"), "utf8")) as World;
    const state = join(roles, "demo");
    const plan = demoPlan(argv, world, { roles, state }, process.env.CSG_NODE ?? TESTNET_NODE);
    for (const dir of [state, join(state, "home"), join(state, "tmp"), join(state, "config", "concordium-spend-guard")]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    chmodSync(state, 0o700);
    const extra: Record<string, string> = {};
    if (plan.key !== null) {
      const file = join(roles, `${plan.key.role}.json`);
      extra[plan.key.variable] = roleKey(readFileSync(file, "utf8"), statSync(file).mode, world.roles[plan.key.role], plan.key.role);
    }
    if (plan.settleToken) {
      extra.CSG_SETTLE_TOKEN = settleToken(state);
    }
    if (plan.approverConfig !== null) {
      const keyFile = plan.approverConfig.key_file as string;
      if (!isAbsolute(keyFile)) {
        throw new Error("the approver's key file must be an absolute path");
      }
      writeFileSync(join(state, "config", "concordium-spend-guard", "approver.json"), `${JSON.stringify(plan.approverConfig, null, 2)}\n`, {
        mode: 0o600,
      });
    }
    const child = spawn(process.execPath, [plan.script, ...plan.args], { cwd: client, env: childEnv(plan, state, extra), stdio: "inherit" });
    child.on("exit", (code, signal) => process.exit(code ?? (signal === null ? 1 : 128)));
    for (const sig of ["SIGINT", "SIGTERM"] as const) {
      process.on(sig, () => child.kill(sig));
    }
  } catch (e) {
    console.error(`ccd-demo: ${(e as Error).message}`);
    process.exit(1);
  }
}
