# The Concordium contracts

This repository started on 19 Nov 2026 as a copy of [near-spend-guard](https://github.com/vendrell46/near-spend-guard) at `9178176`, the commit judged in the NEAR hackathon. Everything after that commit is work for the Concordium Trusted Agents Hackathon. This folder holds the contracts.

| Crate | What it is |
| --- | --- |
| [`guard`](guard/src/lib.rs) (`ccd_spend_guard`) | Holds an AI agent's CCD and pays only under the owner's policy, and only to agents the CIS-8004 Agent Registry lists as active, at the wallet the registry holds |
| [`registry-view`](registry-view/src/lib.rs) | The `agentOf` answer on the wire, checked byte for byte against answers read from the testnet registry |
| [`mock-registry`](mock-registry/src/lib.rs) (`cis8004_mock`) | A test-only CIS-8004 registry for the guard's tests (the deployed registry's source isn't public) |
| [`vectors/agentof-testnet.txt`](vectors/agentof-testnet.txt) | Seven `agentOf` answers from the testnet registry `<12802,0>` |
| [`schema/ccd_spend_guard.schema.b64`](schema/ccd_spend_guard.schema.b64) | The guard's schema (parameters, return values, errors, events), as cargo-concordium 5 builds it |

## What the guard does

The agent calls one entrypoint, `pay`, with the payee's agent id in the registry, the account to pay, the amount, an opaque 32-byte reference (for x402, the hash of the challenge being answered) and an expiry.

1. **Wrong caller or malformed input rejects**, and nothing is recorded: not the agent, a zero amount, an expiry in the past or more than 7 days ahead.
2. **Every other request gets an id and exactly one event**: `Refused`, `Held` or `Paid`. Refusals return `Ok`, so they stay on chain. A held request later gets one more: `Paid`, `Refused`, `Expired`, `Rejected` or `Cancelled`.
3. **The owner's rules:** paused; above `per_payment_max`; paying the agent's own account, at any of its aliases (below).
4. **The registry.** The guard calls `agentOf` on the registry the policy names, read-only, and pays only an `Active` agent, at exactly its `agent_wallet`. It refuses an unknown agent, a revoked one (CIS-8004's `revoke` leaves the wallet set, so the status is what counts), one with no wallet (a transfer clears it), and a `pay_to` that is any other address.
5. **Above `approval_above`, or past `daily_max` in the rolling window, the payment waits for the approver.** The window is 24 one-hour slots, so it covers between 23 and 24 hours. Only the agent's own payments count against `daily_max`.
6. **Otherwise it pays**, if the guard holds enough.

`approve` takes the full payload back and pays only if it equals the stored one, field by field. It asks the registry again first: a revocation, a cleared wallet or a new wallet while the payment waited refuses it and removes the entry. A lowered `per_payment_max` does too. A registry that doesn't answer leaves the entry waiting. `Held` events carry `sha256("concordium-spend-guard/payload/v1" ‖ guard address ‖ payload)` for the approver's tool, and `payloadHash` recomputes it.

The owner can `setPaused`, `setPolicy` and `withdraw`. The owner or the approver can `reject` a held request. The agent can't be the owner or the approver, at any alias. `init` logs `Initialized` with the whole configuration, and every owner call logs an event (`PausedSet`, `PolicySet`, `Withdrawn`, and the three below), so the record can be rebuilt from the events alone and shows every change of rules next to the payments it affected.

### Changing the agent, the approver or the registry

| Owner calls | Held requests | The window's spending |
| --- | --- | --- |
| `setAgent` (a lost or leaked key) | Cancelled (`Cancelled`, `AgentChanged`): the old key may not have been the agent asking | Kept: a new key starts from what was already paid (corpus `CAP_SURVIVES_KEY_ROTATION` and its twin) |
| `setApprover` | Kept, for the new approver to decide. An approval is a transaction from the approver's account, not a signature kept somewhere, so nothing the old approver did can still execute | Kept |
| `setRegistry` | Cancelled (`RegistryChanged`): a request's agent id named an agent in the old registry, and the same id in another one is another agent, even if it lists the same wallet | Kept |

Setting the same value again does the same. The new agent still can't be the owner or the approver, and the new approver can't be the agent. Because `setRegistry` cancels what is waiting, every `payee_agent` in the record names an agent in the registry that was set at that point of the record.

**Replacing a leaked approver key:** `setPaused(true)` first, then `setApprover`, then `setPaused(false)`. While paused, approvals wait (`Paused`), so the old key can't approve anything in between (it can still `reject`, which moves no money). A leaked agent key needs only `setAgent`: the old key's next `pay` is rejected (`NotAgent`).

### Account aliases

Every Concordium account has 2^24 addresses: they share the first 29 bytes, differ in the last 3, and the chain treats each one as the account. So the guard compares roles with `is_alias`, not `==`, wherever it refuses a match: a `pay_to` that is an alias of the agent (`PayToIsAgent`), and an agent that is an alias of the owner or the approver (`InvalidRoles`, at `init`, `setAgent` and `setApprover`). Until 21 Nov these were exact comparisons, so an agent could list an alias of its own account as a payee's wallet in the registry and pay itself (`the_agent_cannot_pay_itself_at_an_alias`). Where the guard requires a match (the caller is the agent, the approver or the owner; `pay_to` is the registry's wallet), it stays exact: another alias is refused, which only fails closed. The approver and the owner send from the exact address the guard holds.

### Expired requests don't block the queue

At most 32 requests wait at once. A request past its expiry can never be paid, so removing it moves no money. Anyone can call `pruneExpired`, which removes every held request whose expiry has passed (by the same rule `approve` uses: `now >= expires_at`) and logs `Expired` for each. A `pay` that has to hold a payment while the queue is full prunes first, so an agent whose approver is away isn't stuck once its requests expire. `pendingIds` lists what is waiting, in order.

### The registry is trusted, and read with suspicion

The registry is the one the owner names, so its answers are trusted. But it's another contract that can be upgraded (the testnet one has `upgrade` and `migrate`), so the guard pays only on an answer it can read exactly. It refuses when the call fails or traps, when the answer doesn't parse, has trailing bytes, or is for another agent. A registry upgrade that changes the answer's layout stops payments rather than misdirecting them.

## What testnet says that the spec doesn't

Read on 19 Nov with read-only `InvokeInstance` calls (no account, no keys) on the testnet registry `<12802,0>`, module `0e574737…d3eb`, and its embedded schema:

- **`agentOf` returns `Option<AgentView>`.** An unknown token id answers `00`, where the CIS-8004 text says the contract "MUST reject with `AgentNotFound`" (-7200). `getAgentWallet` does the same. The guard accepts both forms: the spec's bare `AgentView` always starts with `08` (the token id's length), so the first byte tells them apart.
- **`AgentView` ends with `on_chain_metadata`**, a list of key and value pairs that the spec's grammar for `AgentView` doesn't list.
- **The registry UI's schema has a second external reference kind, `Cis10`**, that the deployed module's schema doesn't. `registry-view` reads both, since they have the same shape.
- **A token id must be 8 bytes.** A 4-byte one rejects with a parse error (`-2147483648`).
- **Registry strings are untrusted.** Testnet agent 11's `agent_uri` is a `<script>` tag. Anything that shows registry data (the record export, a UI) must escape it.

## The schema

Wallets, CCDExplorer and `@concordium/web-sdk` read parameters, return values, errors and events through the module's schema. `scripts/ccd-test.sh` builds it as cargo-concordium 5 does: the guard compiled again with `concordium-std/build-schema` into `target/concordium`, whose schema functions the engine's `generate_contract_schema_v3` runs. `guard/tests/schema.rs` then checks:

- the committed [`schema/ccd_spend_guard.schema.b64`](schema/ccd_spend_guard.schema.b64) is the one built (after a change: `tools/clean env UPDATE_SCHEMA=1 scripts/ccd-test.sh --offline --locked`);
- every `#[receive]` in the source has a schema, and the events do;
- every parameter, return value, error and event goes from bytes to JSON and back to the same bytes, with one of each event and error variant;
- the JSON the agent's `pay` tool sends:

```
{
  "payee_agent": "0500000000000000",
  "pay_to": "3Cn4s3SJMEXMTroMva4pEM5WGER1CVKtj1nk6ypKwg7AJV6JqA",
  "amount": "1500000",
  "reference": [171, 171, …, 171],
  "expires_at": "2026-11-18T12:06:40+00:00"
}
```

`payee_agent` is the registry's 8-byte token id as hex, little-endian (agent 5 here); `amount` is in microCCD, as a string; `reference` is 32 numbers (shortened here), not hex; `expires_at` ends in `+00:00`, not `Z`.

On 20 Nov, `cargo concordium build` (cargo-concordium 5.0.0, installed into a sandbox with its own HOME and CARGO_HOME and no keys) built the same schema, byte for byte, from a copy of this folder. Since 21 Nov, `guard/tests/deployable.rs` checks that the module it builds for deploying embeds exactly the committed schema.

### The client's vectors

[`vectors/client.json`](vectors/client.json) is written by `guard/tests/schema.rs` from the guard's own types: each `pay`, `approve`, `reject` and `viewPending` parameter, each `pay` and `approve` outcome, `viewPending`'s and `view`'s answers, three errors, the events a `pay` logs, every error's reject code, and three payload hashes, as bytes and as the schema's JSON. The cases include every field at its largest, a request id past 2^53 and an expiry with milliseconds. The client's [`ccd-guard.test.ts`](../client/test/ccd-guard.test.ts) encodes each one with `@concordium/web-sdk` and the committed schema, decodes each answer, and recomputes each hash (after a change: `tools/clean env UPDATE_VECTORS=1 scripts/ccd-test.sh --offline --locked`). What the SDK does that the client has to allow for:

- It reads every number in an answer as a `bigint`, and builds objects with no prototype. The client keeps request ids as bigints end to end: read as a plain JSON number, 2^53 + 1 becomes 2^53, another request (a test shows it).
- It ignores bytes after an answer (12.0.2): `Paid` with an extra byte decodes as `Paid`. The client checks each outcome's size, so an answer is read exactly, as the guard reads the registry's.
- Its `AccountAddress.toBase58` returns the string it was given; the address check is its `fromBase58` (50 characters, base58check, version 1).

## The `pay` tool on Concordium

[`client/src/ccd-pay.ts`](../client/src/ccd-pay.ts) is near-spend-guard's `pay` tool for this guard, with the same answers (paid, refused, pending; rejected when the guard refused to run; unknown when nothing says). It takes either a payment field by field (`payee_agent`, `pay_to`, `amount` in CCD, an optional 32-byte `reference`) or an x402 challenge as received. The node is reached through [`client/src/ccd-node.ts`](../client/src/ccd-node.ts), an adapter from the SDK's gRPC client tested against the SDK's own answer shapes. Two facts about Concordium shape it:

- **A finalized transaction has no return value, only events.** The tool reads what `pay` decided from the guard's events, which are split across the `Interrupted` and `Updated` elements whenever the guard calls out (the registry, the transfer). It wants exactly one decision about the payment it sent, with that payee, amount and reference; the only other events allowed are the expiries a full queue prunes first. Anything else is `unknown`, never "nothing moved".
- **A failed transaction changes nothing but the fee.** Unlike NEAR's, every failure is "rejected, nothing changed", named from its reject code (`-1` is `ParseParams`, the first variant; the vectors pin all 18).

It refuses to start unless the guard's agent is this account exactly and the account holds no CCD: Concordium has no key limited to one entrypoint, so the agent's fees are sponsored, and anything it held it could send anywhere.

**The agent's signed `pay`** ([`client/src/ccd-sign.ts`](../client/src/ccd-sign.ts)). The agent signs the guard's `pay` as a V1 sponsored transaction that names our facilitator as sponsor and leaves its signature slot empty, as x402's `exact` clients do with a transfer. The agent's process never holds the sponsor's key, since the sponsor holds CCD and a key in the agent's process could spend it. So every guarded payment, x402 or not, goes through our facilitator. Before it signs, `checkSignedPay` checks the transaction: one call of the guard's `pay` from the guard's agent, no CCD attached, our account as the only sponsor (never the sender's own account or an alias of it), signed by the sender only, expiring within the window, and at most 5,000 NRG (the costliest `pay` on the test chain used 2,534). The dry run and the sender's signature against its on-chain keys come next. SDK 12.0.2 writes the sponsor as `header.sponsor.account` and leaves `signatures.sponsor` out; the x402 spec's example has `sponsor.address` and an empty `signatures.sponsor`.

**x402** ([`client/src/ccd-x402.ts`](../client/src/ccd-x402.ts)). Our extension of the `exact` scheme names the payee's agent in the requirements: `extra.agentRegistry` (`"<12802,0>"`) and `extra.agentTokenId` (decimal). The tool takes the first entry it can pay (scheme `exact`, this chain's network id, CCD, the guard's own registry) and refuses mainnet. The network id comes from the node's genesis block, so on testnet it is testnet's, and on a local chain the challenge must name that chain. The payment expires with the challenge (`maxTimeoutSeconds`), so a payment held for a human can't be approved after the resource is gone. Its `reference` is `sha256("concordium-spend-guard/x402/v1" ‖ JCS({x402Version, resource, accepted}))`: the payment payload without its signed transaction, so a facilitator can recompute it from what it is sent, and an edited challenge gives another reference. A challenge may name our facilitator as `extra.feePayer`, or name none; an entry naming any other fee payer (an alias of ours included) is refused before anything is signed, since any sponsor holding our agent's signed `pay` could submit it whenever it liked before it expires.

**The sender** ([`client/src/ccd-send.ts`](../client/src/ccd-send.ts)) takes one payment at a time:

1. **The agent's next nonce, from our node.** If an earlier transaction of the agent isn't final yet, nothing is signed: that is usually a payment that came back `unknown`, and paying again now could pay twice. Concordium's nonces then do the rest: two transactions with one nonce can't both run.
2. **`signPay`**, sponsored by our configured facilitator, expiring 60 seconds after chain time (sooner when an x402 challenge's `maxTimeoutSeconds` is shorter). That bounds how long a facilitator can sit on it.
3. **The hand-over:** `POST <facilitator>/sponsor` with the signed transaction. `200` carries back the co-signed transaction the facilitator submitted. `409`, or `429` when it is busy or its hourly budget is spent, says why it won't sponsor it, and nothing was submitted (without the sponsor's signature it can't run). `502` means it co-signed and its submission failed: the co-signed transaction comes back, so the sender follows it by hash like a sponsored one, because it may still run. Anything else, or no answer within 30 seconds, is `unknown`: the facilitator holds our signed `pay`.
4. **The co-signed transaction is checked here:** the same sign digest as ours (so the same header, sponsor and payload), our signatures exactly, and a sponsor signature. **Its hash is computed here.** The hash covers both signatures, so another sponsor key gives another transaction; it is never taken from the facilitator.
5. **The finalized summary, read from our own node by that hash,** once a second until the transaction's expiry plus 30 seconds on this machine's clock (chain time trails it, so that is later than the expiry). The summary must be under our hash and from our agent. Past the deadline, the payment is `unknown`, with the hash to check.

From step 3 on, nothing throws: every failure is an answer, because the payment may have happened. Three things in SDK 12.0.2 matter here: `Transaction.sponsor` adds the signature to the object it is given (so a facilitator co-signs a copy), `Transaction.finalize` accepts a sponsored transaction with no sponsor signature (so step 4 checks for one), and a hash the node doesn't know comes back as a `NOT_FOUND` error.

**x402 settles through the tool, not the resource server.** The tool hands every payment to our facilitator itself and reads the outcome, because the model needs its answer (paid, refused, or held for a human), which a hand-over to the resource server can't give. The report carries the x402 reference and the transaction hash, and a paid x402 report ends with `x402 PAYMENT-SIGNATURE <base64>`: the x402 `PaymentPayload` (`x402Version`, the challenge's `resource`, the `accepted` requirements, and `payload: { "txHash": "<64 hex>" }`) for the agent to send with its retried request. The resource server hands it to our facilitator's `/verify` and `/settle`, which read the payment from the chain (below).

**`csg-pay-mcp`** ([`client/bin/csg-pay-mcp.ts`](../client/bin/csg-pay-mcp.ts), with its checks in [`client/src/ccd-main.ts`](../client/src/ccd-main.ts)) serves the tool over stdio. It reads its settings from the environment and drops the key from it:

| Variable | |
| --- | --- |
| `CSG_NODE` | `host:port` of our node's gRPC API; TLS unless it is on this machine (`CSG_NODE_TLS=0` is refused for a remote node) |
| `CSG_GUARD` | the guard, `<index,subindex>` |
| `CSG_AGENT`, `CSG_AGENT_KEY` | the agent's account, and its ed25519 key in hex |
| `CSG_SPONSOR`, `CSG_FACILITATOR_URL` | our facilitator's account, and its URL (https, or http on this machine; no credentials in it) |
| `CSG_AGENT_DUST_MICROCCD` | optional: CCD dust someone else sent the agent, which shouldn't stop the tool |

It refuses to start on mainnet (by the node's genesis block, whose first 32 hex digits are Concordium's CAIP-2 network id), unless the account is the guard's agent and holds no CCD, and when the facilitator's account is the guard's owner or approver. A local chain is neither mainnet nor testnet, so the local-node demo runs.

## Our facilitator

[`client/bin/csg-facilitator.ts`](../client/bin/csg-facilitator.ts) runs it, an HTTP service ([`client/src/ccd-service.ts`](../client/src/ccd-service.ts)) in its own process, with the sponsor's key and none of the agent's. It has two doors.

**`POST /sponsor`, for the `pay` tool** ([`client/src/ccd-facilitator.ts`](../client/src/ccd-facilitator.ts)). The body is `{ "transaction": <the agent's signed pay> }`. It needs no credential: it sponsors only what the guard's agent signed. For each signed `pay`:

1. `checkSignedPay`, against its own chain time. It allows an expiry up to 90 s ahead: the sender's 60 s, plus 30 s because the agent read chain time from its own node, which may be a block or two ahead of ours.
2. A dry run of exactly that call, as the agent. The guard must run it and decide: paid, refused or held. Refused and held requests are sponsored too, so every request leaves its event on chain. A call the guard won't run at all (paused, expired, not the agent) would only spend our fee, so it isn't sponsored.
3. The agent's signature, checked against its keys on chain.
4. **Once only.** Each signed transaction is sponsored at most once until it expires. Anyone watching the chain can strip our signature from a payment and send the agent's signed transaction back; the dry run doesn't look at nonces, so without this every copy would pass and take from the budget.
5. **The sponsorship budget:** at most `CSG_SPONSOR_NRG_PER_HOUR` energy (default 250,000, 50 payments at `pay`'s limit) in any 60 minutes, counted at each transaction's energy limit on a monotonic clock. Refused requests cost the guard nothing, so its caps don't bound them; with a leaked agent key, this is what limits the sponsor's loss to fees.
6. Our signature, then the submission. The answer is the co-signed transaction, which the sender hashes itself.

| Answer | Means |
| --- | --- |
| `200 { transaction, txHash, dryRun }` | sponsored and submitted; `dryRun` is `Paid`, `Refused` or `Held` |
| `409 { refused }` | not sponsored, nothing submitted; this includes a node that failed during the checks, since we never signed |
| `429 { refused, retryAfterS }` and `Retry-After` | the budget is spent, or 8 requests are already in flight; nothing submitted |
| `502 { error, transaction }` | co-signed, and the submission failed: it may still reach the chain |
| `400`, `413`, `415` | a body that isn't one signed transaction as JSON, or over 64 KiB (refused from its declared length before it is read) |

**`POST /verify` and `POST /settle`, x402's facilitator API for resource servers** ([`client/src/ccd-settle.ts`](../client/src/ccd-settle.ts)). They need `Authorization: Bearer <CSG_SETTLE_TOKEN>`: without it, anyone could settle someone else's payment first, and the resource server that was paid would be refused. The request is x402's (`x402Version: 2`, `paymentPayload`, `paymentRequirements`); the payload is the transaction's hash. The facilitator vouches for what that transaction did:

- the requirements are ones the guard can have paid (`exact`, this chain's network, CCD, the guard's registry, our facilitator or no one as fee payer), and the payload's `accepted` is exactly them (compared as canonical JSON);
- the transaction is final on our node, an update of our guard that ran `pay` (paid on its own) or `approve` (paid when a human approved a held request), and nothing else ran in the guard;
- the guard logged exactly one `Paid`, with the mode that entrypoint pays in, and otherwise only the expiries a full queue pruned first;
- CCD left the guard once, to `payTo`, for `amount`, the account its `Paid` names; no call passed CCD on;
- the `Paid` names the requirements' agent, `payTo` and `amount`, and the reference recomputed from the payload's `resource` and the requirements, so a payment for another price, payee or resource doesn't count.

`/verify` only reads, as x402 requires. `/settle` checks the same, then records the hash once: the same hash again is `invalid_exact_concordium_guard_already_settled`. A payment not final yet is `settlement_pending` to `/settle` (with the hash, so the caller can retry) and not valid yet to `/verify`. The record survives a restart only with `CSG_SETTLED_FILE` (one hash per line, appended and flushed; a damaged line stops the start). If writing it fails, the settlement fails and the hash stays taken. The `payer` it reports is the guard, `<index,subindex>`.

**`GET /supported`** lists the one kind: `exact` on this chain, with `extra.feePayer` (our account), `extra.agentRegistry` and `extra.payer` (the guard).

Its settings, from the environment (the key and the token are removed from it once read):

| Variable | |
| --- | --- |
| `CSG_NODE`, `CSG_NODE_TLS` | as for `csg-pay-mcp` |
| `CSG_GUARD` | the guard, `<index,subindex>` |
| `CSG_SPONSOR`, `CSG_SPONSOR_KEY` | our account, and its ed25519 key in hex |
| `CSG_SETTLE_TOKEN` | the bearer token for `/verify` and `/settle`, at least 32 printable characters |
| `CSG_LISTEN` | optional, `127.0.0.1:8402` by default; serve anything beyond this machine through TLS (the tool only talks https to a remote facilitator) |
| `CSG_SPONSOR_NRG_PER_HOUR` | optional, at least 5,000 |
| `CSG_SETTLED_FILE` | optional; without it, settled hashes are kept in memory and a restart forgets them |

It refuses to start on mainnet, when the sponsor's account (or an alias of it) is the guard's agent, owner or approver, and when the key isn't a key of the sponsor's account on chain (it signs a message with it and verifies that against the account). It reads the guard's agent at start, so restart it after `setAgent`: until then it refuses the new agent's payments, and the guard refuses the old key's.

## Running the tests

```sh
cd concordium && ../tools/clean cargo +stable fetch && cd ..
tools/clean scripts/ccd-test.sh --offline --locked
```

**On the module we deploy.** `scripts/ccd-deployable.sh` runs the above, then builds the guard with cargo-concordium 5 (wasm-opt run, the schema embedded) into `target/deployable/ccd_spend_guard.wasm.v1` and runs the guard's whole suite again on that module, with [`guard/tests/deployable.rs`](guard/tests/deployable.rs): the embedded schema is the committed one, and the module under test isn't the plain build. The suite loads the module named by `CARGO_CONCORDIUM_TEST_MODULE_OUTPUT_PATH`, the variable `cargo concordium test --out` sets, so `cargo concordium test` runs it the same way. cargo-concordium is third-party, so install it into a directory of its own and run the script without keys in the environment (we run it on a copy of the repository with its own HOME and CARGO_HOME). CI does both.

The module isn't byte-identical across machines (macOS and Linux built different references from the same source and lockfile on 21 Nov, and both passed). So deploy the very file a passing run of the script produced, `target/deployable/ccd_spend_guard.wasm.v1`, on the machine that deploys. A reference that must match the source, for mainnet, needs cargo-concordium's verifiable build.

`scripts/ccd-test.sh` builds both contracts for `wasm32v1-none` (what cargo-concordium 5 uses; `rust-toolchain.toml` adds the target) and runs the tests. The guard's tests deploy both modules on `concordium-smart-contract-testing`'s chain, which validates them as the real chain does. Each `registry_*` test is the [agent-money-corpus](https://github.com/vendrell46/agent-money-corpus) case of the same name. One test runs the real testnet answers through the guard.

`python3 -I tools/mutate_ccd.py . tools/clean <backup dir>` weakens one check at a time, rebuilds the wasm and expects a test to fail (see [tools/README.md](../tools/README.md)). On 21 Nov: `80 mutants; survived: none` (six of them put `==` back where the guard compares aliases).

**Cost.** On the test chain, which uses the chain's energy model, with the module we deploy (built on macOS on 21 Nov, 65,339 bytes), a `pay` that pays uses 1,785 NRG including the registry call, a held one 1,731, an `approve` that pays 1,828, and a refusal 1,414 (`a_payment_costs_little_energy`). A `pay` that first prunes 32 expired requests and then holds its own uses 2,534 (`a_full_queue_makes_room_from_expired_requests`). The plain build (94,482 bytes) costs 11 NRG more on each. CI's Linux build of the same source is 64,403 bytes, with another module reference, and a paying `pay` uses 1,781 NRG. The registry's own `agentOf` used 597 to 646 NRG when called from an account on testnet.

## Not done yet

- The testnet deploy, which needs Carlos's testnet account.
- Running the tool and the facilitator against a real node. Everything so far is tested against the SDK's own answer shapes, not a node.
- The facilitator has no limit per caller: a flood of forged `/sponsor` requests costs our node up to three calls each (chain time, the dry run, the agent's keys), with 8 in flight at most. Caching the agent's keys would make a forged request cost one.
- On testnet, check that a summary's `sender` is the address the transaction was sent from, as the sender assumes (if the node wrote the canonical address instead, an agent configured under an alias would read every payment as `unknown`; the guard already refuses such an agent).
