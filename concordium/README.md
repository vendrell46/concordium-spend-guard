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
3. **The owner's rules:** paused; above `per_payment_max`; paying the agent's own account.
4. **The registry.** The guard calls `agentOf` on the registry the policy names, read-only, and pays only an `Active` agent, at exactly its `agent_wallet`. It refuses an unknown agent, a revoked one (CIS-8004's `revoke` leaves the wallet set, so the status is what counts), one with no wallet (a transfer clears it), and a `pay_to` that is any other address.
5. **Above `approval_above`, or past `daily_max` in the rolling window, the payment waits for the approver.** The window is 24 one-hour slots, so it covers between 23 and 24 hours. Only the agent's own payments count against `daily_max`.
6. **Otherwise it pays**, if the guard holds enough.

`approve` takes the full payload back and pays only if it equals the stored one, field by field. It asks the registry again first: a revocation, a cleared wallet or a new wallet while the payment waited refuses it and removes the entry. A lowered `per_payment_max` does too. A registry that doesn't answer leaves the entry waiting. `Held` events carry `sha256("concordium-spend-guard/payload/v1" ‖ guard address ‖ payload)` for the approver's tool, and `payloadHash` recomputes it.

The owner can `setPaused`, `setPolicy` and `withdraw`. The owner or the approver can `reject` a held request. The agent can't be the owner or the approver. `init` logs `Initialized` with the whole configuration, and every owner call logs an event (`PausedSet`, `PolicySet`, `Withdrawn`, and the three below), so the record can be rebuilt from the events alone and shows every change of rules next to the payments it affected.

### Changing the agent, the approver or the registry

| Owner calls | Held requests | The window's spending |
| --- | --- | --- |
| `setAgent` (a lost or leaked key) | Cancelled (`Cancelled`, `AgentChanged`): the old key may not have been the agent asking | Kept: a new key starts from what was already paid (corpus `CAP_SURVIVES_KEY_ROTATION` and its twin) |
| `setApprover` | Kept, for the new approver to decide. An approval is a transaction from the approver's account, not a signature kept somewhere, so nothing the old approver did can still execute | Kept |
| `setRegistry` | Cancelled (`RegistryChanged`): a request's agent id named an agent in the old registry, and the same id in another one is another agent, even if it lists the same wallet | Kept |

Setting the same value again does the same. The new agent still can't be the owner or the approver, and the new approver can't be the agent. Because `setRegistry` cancels what is waiting, every `payee_agent` in the record names an agent in the registry that was set at that point of the record.

**Replacing a leaked approver key:** `setPaused(true)` first, then `setApprover`, then `setPaused(false)`. While paused, approvals wait (`Paused`), so the old key can't approve anything in between (it can still `reject`, which moves no money). A leaked agent key needs only `setAgent`: the old key's next `pay` is rejected (`NotAgent`).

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

On 20 Nov, `cargo concordium build` (cargo-concordium 5.0.0, installed into a sandbox with its own HOME and CARGO_HOME and no keys) built the same schema, byte for byte, from a copy of this folder. Its module, with wasm-opt and the schema embedded, is 65,632 bytes; the plain build the tests use is 93,716.

## Running the tests

```sh
cd concordium && ../tools/clean cargo +stable fetch && cd ..
tools/clean scripts/ccd-test.sh --offline --locked
```

`scripts/ccd-test.sh` builds both contracts for `wasm32v1-none` (what cargo-concordium 5 uses; `rust-toolchain.toml` adds the target) and runs the tests. The guard's tests deploy both modules on `concordium-smart-contract-testing`'s chain, which validates them as the real chain does. Each `registry_*` test is the [agent-money-corpus](https://github.com/vendrell46/agent-money-corpus) case of the same name. One test runs the real testnet answers through the guard.

`python3 -I tools/mutate_ccd.py . tools/clean <backup dir>` weakens one check at a time, rebuilds the wasm and expects a test to fail (see [tools/README.md](../tools/README.md)). On 20 Nov: `74 mutants; survived: none`.

**Cost.** On the test chain, which uses the chain's energy model, a `pay` that pays uses 1,793 NRG including the registry call, a held one 1,739, an `approve` that pays 1,836, and a refusal 1,422 (`a_payment_costs_little_energy`). A `pay` that first prunes 32 expired requests and then holds its own uses 2,542 (`a_full_queue_makes_room_from_expired_requests`). The registry's own `agentOf` used 597 to 646 NRG when called from an account on testnet.

## Not done yet

- Running the tests against cargo-concordium's optimised module too, before deploying it.
- The testnet deploy, which needs Carlos's testnet account.
- The `pay` MCP tool on `@concordium/web-sdk`, the x402 flow and our facilitator's check of a guard payment.
