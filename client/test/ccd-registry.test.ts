// The registry's agentOf answer read as the guard reads it, against the
// testnet answers in concordium/vectors/agentof-testnet.txt (the file the
// guard's Rust tests use), and registry text made safe for a terminal.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { AccountAddress } from "@concordium/web-sdk";

import { SHOWN_MAX, agentOfParameter, names, parseAgentOf, shown, shownTime } from "../src/ccd-registry.ts";

const vectors = new Map(
  readFileSync(new URL("../../concordium/vectors/agentof-testnet.txt", import.meta.url), "utf8")
    .split("\n")
    .filter((l) => l !== "" && !l.startsWith("#"))
    .map((l) => {
      const [id, hex] = l.split(" ");
      return [BigInt(id), Buffer.from(hex, "hex")] as const;
    }),
);
const vector = (id: bigint) => {
  const v = vectors.get(id);
  assert.ok(v, `vector ${id}`);
  return v;
};
const account = (hex: string) => AccountAddress.fromBuffer(Buffer.from(hex, "hex")).address;
const OWNER_0 = account("5b22021a5a27dc3a25d9cde2887e208f818b5a55dcfc6b2c3c0271634ab331c9");
const SELLER = "38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj";

test("every testnet answer parses, each for its own agent", () => {
  assert.equal(vectors.size, 8);
  for (const [id, bytes] of vectors) {
    const e = parseAgentOf(bytes);
    if (id === 999999n) {
      assert.equal(e, null);
    } else {
      assert.ok(e, `agent ${id}`);
      assert.equal(e.tokenId, id);
    }
  }
});

test("the testnet answers mean what the vector file says", () => {
  const a0 = parseAgentOf(vector(0n))!;
  assert.equal(a0.owner, OWNER_0);
  assert.equal(a0.wallet, OWNER_0);
  assert.equal(a0.status, "Active");
  assert.equal(a0.agentUri, "https://tippingservice.co.uk/agents/quiet_ledger_63/.well-known/agent-card.json");
  assert.equal(Buffer.from(a0.metadataHash!).toString("hex"), "e1299b4e1de23375342f4d2de6d19858d5d02217b4a87a526aa06deb539fc1fc");
  assert.equal(a0.externalKey, null);
  assert.equal(a0.registeredAtMs, 0x19e670e20c9n);
  assert.deepEqual([a0.revokedAtMs, a0.revocationReason, a0.metadata], [null, null, []]);

  const a5 = parseAgentOf(vector(5n))!;
  assert.equal(a5.externalKey?.kind, "Cis8");
  assert.deepEqual(a5.externalKey?.contract, { index: 12801n, subindex: 0n }, "testnet's CIS-8 registry");
  assert.equal(a5.externalKey?.namespace, "eip155:1");
  assert.equal(a5.externalKey?.keyType, "secp256k1-uncompressed");
  assert.equal(a5.externalKey?.key.length, 65);

  const a11 = parseAgentOf(vector(11n))!;
  assert.equal(a11.status, "Revoked");
  assert.ok(a11.wallet !== null, "revoke leaves the wallet set");
  assert.ok(a11.agentUri?.startsWith("<script"));
  assert.equal(a11.revocationReason, "was just a test, purpously made to be wrong");
  assert.ok(a11.revokedAtMs !== null && a11.revokedAtMs > a11.registeredAtMs);

  const a48 = parseAgentOf(vector(48n))!;
  assert.deepEqual([a48.status, a48.wallet, a48.metadata.length], ["Revoked", null, 4]);
  assert.equal(a48.metadata[0].key, "topic");
  assert.equal(Buffer.from(a48.metadata[0].value).toString(), "technology");
  const a53 = parseAgentOf(vector(53n))!;
  assert.deepEqual([a53.status, a53.wallet, a53.metadata.length], ["Active", null, 3]);
  assert.equal(parseAgentOf(vector(174n))!.metadata.length, 6);
  assert.equal(parseAgentOf(vector(174n))!.externalKey?.namespace, "fetchai");

  const seller = parseAgentOf(vector(1491n))!;
  assert.deepEqual([seller.owner, seller.wallet, seller.status, seller.agentUri], [SELLER, SELLER, "Active", null]);
  assert.deepEqual(names(seller).map((n) => Buffer.from(n).toString()), ["concordium-spend-guard demo seller"]);
  assert.equal(shownTime(seller.registeredAtMs), "2026-11-25T02:33:05.593Z");
});

test("the spec's bare AgentView reads the same as testnet's Some", () => {
  for (const id of [0n, 11n, 1491n]) {
    const bytes = vector(id);
    assert.equal(bytes[0], 1);
    assert.deepEqual(parseAgentOf(bytes.subarray(1)), parseAgentOf(bytes));
  }
});

test("anything the guard would refuse is an error, never a guess", () => {
  for (const [id, bytes] of vectors) {
    for (let n = 0; n < bytes.length; n++) {
      // A prefix of a Some answer that starts with 08 would be read as the
      // bare form, and still run out of bytes.
      assert.throws(() => parseAgentOf(bytes.subarray(0, n)), Error, `agent ${id}, ${n} of ${bytes.length} bytes`);
    }
    assert.throws(() => parseAgentOf(Buffer.concat([bytes, Buffer.from([0])])), /1 bytes after the answer/, `agent ${id} + 1`);
  }
  const at = (id: bigint, i: number, v: number) => {
    const b = Buffer.from(vector(id));
    b[i] = v;
    return b;
  };
  assert.throws(() => parseAgentOf(Buffer.from([2])), /agentOf: tag 2/);
  assert.throws(() => parseAgentOf(at(0n, 1, 7)), /token_id: not 8 bytes long/);
  // 1491: Some, 08, id, owner (32), agent_uri None, metadata_hash None,
  // external_reference None, wallet Some + 32, then status.
  const status = 1 + 1 + 8 + 32 + 3 + 1 + 32;
  assert.equal(vector(1491n)[status], 0);
  assert.throws(() => parseAgentOf(at(1491n, status, 2)), /status: tag 2/);
  assert.throws(() => parseAgentOf(at(1491n, 1 + 1 + 8 + 32, 2)), /agent_uri: tag 2/);
  // 5's external reference kind: after Some, 08, id, owner, uri (1 + 4 + 79),
  // hash (1 + 32), Some, the contract (16).
  const kind = 1 + 1 + 8 + 32 + 1 + 4 + 79 + 1 + 32 + 1 + 16;
  assert.equal(vector(5n)[kind], 0);
  assert.equal(parseAgentOf(at(5n, kind, 1))!.externalKey?.kind, "Cis10");
  assert.throws(() => parseAgentOf(at(5n, kind, 2)), /external_reference kind: tag 2/);
  // A name that isn't UTF-8: the last byte of 1491's name.
  const notUtf8 = at(1491n, vector(1491n).length - 1, 0xff);
  assert.deepEqual(names(parseAgentOf(notUtf8)!).map((n) => n.at(-1)), [0xff], "metadata values are bytes");
  // agent_uri that isn't UTF-8: 0's first character.
  assert.throws(() => parseAgentOf(at(0n, 1 + 1 + 8 + 32 + 1 + 4, 0xc0)), /agent_uri: not UTF-8/);
  // A length past the end.
  assert.throws(() => parseAgentOf(at(0n, 1 + 1 + 8 + 32 + 1 + 3, 0x01)), /agent_uri: \d+ bytes wanted/);
  assert.throws(() => parseAgentOf(Buffer.alloc(0)), /agentOf: 1 bytes wanted at byte 0, 0 left/);
});

test("a leading byte-order mark stays in the text, as Rust keeps it", () => {
  const b = Buffer.from(vector(0n));
  const uriAt = 1 + 1 + 8 + 32 + 1;
  const uri = Buffer.from("﻿x", "utf8");
  const withBom = Buffer.concat([b.subarray(0, uriAt), Buffer.from([uri.length, 0, 0, 0]), uri, b.subarray(uriAt + 4 + 79)]);
  assert.equal(parseAgentOf(withBom)!.agentUri, "﻿x");
  assert.equal(shown("﻿x"), '"\\ufeffx"');
});

test("agentOf's parameter is a CIS-2 TokenIdU64", () => {
  assert.equal(Buffer.from(agentOfParameter(0n)).toString("hex"), "080000000000000000");
  assert.equal(Buffer.from(agentOfParameter(1491n)).toString("hex"), "08d305000000000000");
  assert.equal(Buffer.from(agentOfParameter((1n << 64n) - 1n)).toString("hex"), `08${"ff".repeat(8)}`);
  assert.throws(() => agentOfParameter(-1n), /not a u64/);
  assert.throws(() => agentOfParameter(1n << 64n), /not a u64/);
});

test("registry text can't move the cursor, hide itself or run on", () => {
  assert.equal(shown("Demo seller"), '"Demo seller"');
  assert.equal(shown(Buffer.from("Demo seller")), '"Demo seller"');
  assert.equal(shown('a "quote"'), '"a \\"quote\\""');
  // A newline that would print a fake line, a terminal escape, a
  // right-to-left override, a zero-width space, a Cyrillic look-alike.
  assert.equal(shown("x\nDry run  the guard pays it"), '"x\\nDry run  the guard pays it"');
  assert.equal(shown("\u001b[2Jok"), '"\\u001b[2Jok"');
  assert.equal(shown("pay‮evil"), '"pay\\u202eevil"');
  assert.equal(shown("a​b"), '"a\\u200bb"');
  assert.equal(shown("аpple"), '"\\u0430pple"');
  assert.equal(shown("\u007f"), '"\\u007f"');
  // Cut after SHOWN_MAX characters, counting a character outside the BMP once.
  assert.equal(SHOWN_MAX, 80);
  assert.equal(shown("a".repeat(80)), `"${"a".repeat(80)}"`);
  assert.equal(shown("a".repeat(81)), `"${"a".repeat(80)}" and 1 more characters`);
  assert.equal(shown(`${"a".repeat(79)}\u{1f600}b`), `"${"a".repeat(79)}\\ud83d\\ude00" and 1 more characters`);
  assert.equal(shown("abcdef", 3), '"abc" and 3 more characters');
  // Bytes that aren't UTF-8 are hex.
  assert.equal(shown(Uint8Array.from([0xff, 0x00])), "bytes ff00");
  assert.equal(shown(Uint8Array.from([0xc0, 0x80])), "bytes c080", "overlong");
  assert.equal(shown(Uint8Array.from([0xed, 0xa0, 0x80])), "bytes eda080", "a surrogate");
  assert.equal(shown(Buffer.alloc(81, 0xff)), `bytes ${"ff".repeat(80)} and 1 more`);
  assert.equal(shown(Buffer.alloc(80, 0xff)), `bytes ${"ff".repeat(80)}`);
});

test("registry times", () => {
  assert.equal(shownTime(0n), "1970-01-01T00:00:00.000Z");
  assert.equal(shownTime(8_640_000_000_000_000n), "+275760-09-13T00:00:00.000Z");
  assert.equal(shownTime(8_640_000_000_000_001n), "8640000000000001 ms");
  assert.equal(shownTime((1n << 64n) - 1n), "18446744073709551615 ms");
});

test("only metadata keyed exactly name is a name", () => {
  const e = parseAgentOf(vector(1491n))!;
  const value = (s: string) => Uint8Array.from(Buffer.from(s));
  const more = { ...e, metadata: [{ key: "Name", value: value("x") }, { key: "name", value: value("a") }, { key: "name ", value: value("y") }, { key: "name", value: value("b") }] };
  assert.deepEqual(names(more).map((n) => Buffer.from(n).toString()), ["a", "b"]);
  assert.deepEqual(names({ ...e, metadata: [] }), []);
});
