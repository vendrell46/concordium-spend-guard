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

[`client/src/ccd-pay.ts`](../client/src/ccd-pay.ts) is near-spend-guard's `pay` tool for this guard, with the same answers (paid, refused, pending; rejected when the guard refused to run; unknown when nothing says). It takes either a payment field by field (`payee_agent`, `pay_to`, `amount` in CCD, an optional 32-byte `reference`) or an x402 challenge as received, with the URL that answered it. The node is reached through [`client/src/ccd-node.ts`](../client/src/ccd-node.ts), an adapter from the SDK's gRPC client tested against the SDK's own answer shapes. Two facts about Concordium shape it:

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

**x402 settles through the tool, not the resource server.** The tool hands every payment to our facilitator itself and reads the outcome, because the model needs its answer (paid, refused, or held for a human), which a hand-over to the resource server can't give. The report carries the x402 reference and the transaction hash, and a paid x402 report ends with `x402 PAYMENT-SIGNATURE <base64>`: the x402 `PaymentPayload` (`x402Version`, the challenge's `resource`, the `accepted` requirements, and `payload: { "txHash": "<64 hex>", "claim": <signature> }`) for the agent to send with its retried request. The resource server hands it to our facilitator's `/verify` and `/settle`, which read the payment from the chain (below).

**The claim.** A guarded payment is final before the resource server sees it, so its hash is public: anyone watching the guard's `Paid` events who has fetched the same 402 (they are the same for everyone) can build the payload and settle it first, and the agent that paid gets "already settled". So the payload also carries `claim`, the agent's signature over `concordium-spend-guard/x402/claim/v1/<network>/<txHash>`, made with Concordium's account message signing (the SDK prefixes the account address and eight zero bytes, so it can never be a transaction). Only the holder of the agent's key can make it. The tool signs it for the address the node names for the account, so it holds whichever alias the guard was given. If signing fails after the payment, the report says so and that the agent must not pay again. An x402 challenge isn't paid at all by a tool that can't sign claims.

**A payment made earlier: `paid_tx`.** A held x402 payment is paid later, by the approver's `approve`, so the `pay` call that asked for it ends `pending` with no `PAYMENT-SIGNATURE`. Its answer says what to do next: once it is approved, call `pay` again with the same `x402` challenge and `paid_tx`, the approval's transaction hash (`csg-approve` prints it). The same works for an earlier `pay` whose answer was lost (`unknown`) or whose claim couldn't be signed. Nothing is paid then. `csg-pay-mcp` needs `url` here too, and runs the payee-card check below before anything else: the claim is what lets a seller settle the payment, so it goes only where a payment would. A look-alike holding it could hand it to the real seller and keep the resource, or settle it first wherever it can settle. (Until 4 Dec claims skipped that check; the self-audit found it.) Then, before the agent's key signs a claim, the tool reads that transaction from our node and runs the checks our facilitator's `/verify` will run (`guardPaymentOf`, `paymentMismatch`, `expiredProblem` and `lifetimeProblem` in [`ccd-settle.ts`](../client/src/ccd-settle.ts)): final, under that hash, a `pay` or `approve` of this guard that made exactly one payment, that payment is this challenge's payee, amount, agent and reference, the request it paid hasn't expired (an older payment of the same report at the same price has this challenge's reference, but paid an earlier request: "paid an earlier request: the request it paid expired at …"), and it isn't set to outlast this challenge, by more than the facilitator's minute of slack (a request made by calling the guard directly: "paid a request set to outlast this challenge: …"; since 8 Dec, so the tool doesn't sign a claim the facilitator would refuse). Anything else is refused, saying why, and nothing is signed. So a claim is only ever signed for a payment the facilitator will honour, never for a hash someone merely hands the agent. A seller's badge request is answered as for a payment, except that a badge which no longer holds is a note in the answer, not a refusal: the money has already moved, and the seller refuses the resource, unsettled, until the badge holds again.

**The seller's card: the server is the payee's.** A 402 is the word of whoever served it, and the registry is open: anyone can register an agent, under any name. So a look-alike server can name the real seller's agent with the real wallet (the guard then pays the real seller, for a resource the look-alike won't deliver), or register an agent of its own and hand over the real seller's card (the x402 Agent Safety Bench's "borrowed badge"). So the tool pays an x402 challenge only when the payee's own card says this server sells for it (`payeeCardProblems` in [`ccd-pay.ts`](../client/src/ccd-pay.ts)), checked before anything is signed:

- **`url`, the URL the agent requested,** comes with the challenge: the 402's `resource.url` is the server's own word, so it can't stand in for where the agent went. It must be https, or http on this machine, with no credentials, and the resource must be at the same origin.
- **The challenge carries the payee's card** in the x402 extension `concordium-payee-card`: `info` is `{ "agentTokenId": "<decimal>", "card": "<base64>" }`. The token id must be the agent the requirements pay. No URL is fetched: as on the seller's side, any bytes whose SHA-256 is the entry's `metadata_hash` are the card.
- **The card must hold as a badge** (`checkBadge`), against the payee's entry read fresh from the guard's registry: `Active`, its `metadata_hash` the card's, the card registering exactly this agent there, with one badge naming the entry's owner.
- **It must list the origin asked** as a service: some `services[].endpoint` whose origin is the requested URL's.

The 402 is the origin's word (over TLS, or on this machine) and the card is the entry owner's, anchored on chain, so each names the other. A look-alike naming the real agent is refused (the card lists the real origin, not its own), and so is one that borrows the real card under an agent of its own (the card registers another agent), or whose card changed after anchoring (the hash). What is left is a look-alike paid as itself, at its own origin, under a name like the real one's; the registry entry's name and the payee are on the approval screen. The seller's card isn't echoed back in `PAYMENT-SIGNATURE` (the seller has it, and the header has room for one card, the buyer's). `csg-pay-mcp` always runs the check; a direct payment (`payee_agent`, `pay_to`, `amount`) has no server, so it doesn't. A claim (`paid_tx`) gets the same check: no claim is signed for a server the card doesn't list, or for a payee revoked since it was paid (its server may no longer be its own), though the money has moved.

**The buyer's badge.** A seller may sell only to verified agents. It says so with the x402 extension `concordium-buyer-badge`, whose `info` is `{ "required": true, "registry": "<12802,0>" }`. The tool echoes it, appending its agent's `agentTokenId` and its Agent Card's exact bytes as `card` (base64), and echoes every other extension unchanged, as x402 asks, except the seller's own card. With `required` and no card configured, it refuses before anything is paid, since the seller would take the payment and refuse the resource. It also refuses an extension without `info`, or one that already names a buyer.

**It checks its own badge first**, as the seller will (`ownBadgeProblems` in [`ccd-pay.ts`](../client/src/ccd-pay.ts)), reading our entry fresh for every payment that asks, with the same reader the seller uses (`agentEntry`): the seller names the guard's registry; our entry there is `Active` and its `metadata_hash` is our card's; the card registers this agent in that registry, with one badge naming the entry's owner; and the card's guard is this guard, whose owner owns the entry and whose agent is the account the card names. A revoked entry, a card changed after anchoring, a new agent account after `setAgent`, an entry the registry can't answer for, or a seller checking another registry: with `required`, nothing is paid and the answer says why; without it, the extension goes back as it came, with no badge rather than one that fails. Before 1 Dec the tool paid first, and the seller then took the payment and refused the resource (403, unsettled).

**`csg-pay-mcp`** ([`client/bin/csg-pay-mcp.ts`](../client/bin/csg-pay-mcp.ts), with its checks in [`client/src/ccd-main.ts`](../client/src/ccd-main.ts)) serves the tool over stdio. It reads its settings from the environment and drops the key from it:

| Variable | |
| --- | --- |
| `CSG_NODE` | `host:port` of our node's gRPC API; TLS unless it is on this machine (`CSG_NODE_TLS=0` is refused for a remote node) |
| `CSG_GUARD` | the guard, `<index,subindex>` |
| `CSG_AGENT`, `CSG_AGENT_KEY` | the agent's account, and its ed25519 key in hex |
| `CSG_SPONSOR`, `CSG_FACILITATOR_URL` | our facilitator's account, and its URL (https, or http on this machine; no credentials in it) |
| `CSG_AGENT_DUST_MICROCCD` | optional: CCD dust someone else sent the agent, which shouldn't stop the tool |
| `CSG_BUYER_AGENT`, `CSG_BUYER_CARD` | optional, both or neither: our agent's token id in the registry, and the file holding its Agent Card's exact bytes (1 byte to 64 KiB, read at start), for sellers that ask for a badge |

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

**`POST /verify` and `POST /settle`, x402's facilitator API for resource servers** ([`client/src/ccd-settle.ts`](../client/src/ccd-settle.ts)). They need `Authorization: Bearer <CSG_SETTLE_TOKEN>`: without it, anyone could settle someone else's payment first, and the resource server that was paid would be refused. The request is x402's (`x402Version: 2`, `paymentPayload`, `paymentRequirements`); the payload is the transaction's hash and the agent's claim on it. The facilitator vouches for what that transaction did:

- the requirements are ones the guard can have paid (`exact`, this chain's network, CCD, the guard's registry, our facilitator or no one as fee payer), and the payload's `accepted` is exactly them (compared as canonical JSON);
- the transaction is final on our node, an update of our guard that ran `pay` (paid on its own) or `approve` (paid when a human approved a held request), and nothing else ran in the guard;
- the guard logged exactly one `Paid`, with the mode that entrypoint pays in, and otherwise only the expiries a full queue pruned first;
- CCD left the guard once, to `payTo`, for `amount`, the account its `Paid` names; no call passed CCD on;
- the `Paid` names the requirements' agent, `payTo` and `amount`, and the reference recomputed from the payload's `resource` and the requirements, so a payment for another price, payee or resource doesn't count;
- the request it paid hasn't expired by chain time: its `expires_at`, read from the transaction's own parameter (`pay`'s request, or the payload `approve` carried back), which our tool sets from the challenge's `maxTimeoutSeconds`, and isn't set to outlast that challenge: an expiry more than `maxTimeoutSeconds` after chain time, with a minute's slack for two nodes' clocks, is refused as `invalid_exact_concordium_guard_expiry_too_late`, since a buyer that calls the guard itself can choose any expiry up to the guard's seven days (added 7 Dec, from the self-review). The reference names the resource and its terms, not the moment, so every later challenge for the same report at the same price has the same one: without this, an old payment would match a new challenge, and a facilitator that doesn't remember it would settle it again. Past its expiry a payment buys nothing, as an EVM `exact` authorization past its `validBefore`: `invalid_exact_concordium_guard_expired`, with the time it expired. (Until 6 Dec this wasn't checked; the demo's dry run found it. Our own tool claimed a 3 Dec payment of the same report against a new challenge, and a facilitator with a fresh settled file delivered the report again.);
- the payload's `claim` is the guard's agent's signature over the hash (above), checked against the agent's keys on our node. A claim is refused before the SDK sees it unless it maps credential indexes to key indexes to 128 lowercase hex digits, with indexes written without leading zeros: the SDK counts signatures with `Object.keys` and finds keys with `Number()`, so `"0"` and `"00"` would count one key twice toward a threshold. The agent is the one the facilitator read at start, like `/sponsor`'s, so restart it after `setAgent`. A wrong claim is `invalid_exact_concordium_guard_claim_invalid`, and it takes nothing: the agent's own claim still settles the payment.

`/verify` only reads, as x402 requires. `/settle` checks the same, then records the hash once: the same hash again is `invalid_exact_concordium_guard_already_settled`. Together with the expiry, a payment buys one settlement: the record keeps it from settling twice while its request runs, and the expiry once it has ended. A payment not final yet is `settlement_pending` to `/settle` (with the hash, so the caller can retry) and not valid yet to `/verify`. The record survives a restart only with `CSG_SETTLED_FILE` (one hash per line, appended and flushed; a damaged line stops the start). If writing it fails, the settlement fails and the hash stays taken. The `payer` it reports is the guard, `<index,subindex>`.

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

## Approving a held payment: `csg-approve`

A payment above the approval threshold, or past the daily cap, waits in the guard for its approver. [`client/bin/csg-approve.ts`](../client/bin/csg-approve.ts) is what the approver runs, on their own machine ([`ccd-approve.ts`](../client/src/ccd-approve.ts) has the rules):

```sh
csg-approve list                # what the guard holds
csg-approve <request_id>        # show one, dry-run its approval, approve it
csg-approve reject <request_id> # show one and drop it without paying
```

It reads `$XDG_CONFIG_HOME/concordium-spend-guard/approver.json` (or `~/.config/...`):

```json
{
  "guard": "<13159,0>",
  "approver": "3Zzd2HYNqcTLY5JyQEtNNSvDShsK2fqGz9oQSHGPp9wUBKjzKM",
  "node": "grpc.testnet.concordium.com:20000",
  "key_file": "/absolute/path/to/approver-key.json"
}
```

The key comes from `CSG_APPROVER_KEY` (64 hex characters, removed from the environment at start, as `csg-pay-mcp` and `csg-facilitator` do with theirs), or else from `key_file`: `{ "address", "signKey" }`, readable by its owner only (the tool refuses any other mode), with the approver's address exactly.

- **The request number is the only thing taken from the agent's side.** The guard comes from the config and the payment from that guard (`viewPending`), so a compromised agent can't print a command that pays something else. `approve` sends back exactly the payload the guard stored, and the guard refuses any other (`PayloadMismatch`).
- **It shows every field before anything is signed:** the amount in CCD and in microCCD, the account paid, the payee's agent id and registry, the reference, the expiry, and the payload hash. The hash is the one the agent's `pay` tool printed when the guard held it, so the two can be compared.
- **It shows who the payee is, as the registry has it** ([`ccd-registry.ts`](../client/src/ccd-registry.ts)): the entry's name, its owner, the identity provider that issued the owner account's credentials, its wallet, its status and its URI. The registry is the one the guard names, not the agent. The entry is read byte for byte as the guard reads it (testnet's `Option<AgentView>` or the spec's bare form, no trailing bytes), against the same testnet vectors. Below it go warnings: not registered, revoked (with its reason), no wallet, a wallet that isn't the account paid, and an entry registered by the guard's own agent account. The guard refuses the first four itself. The last it would pay, so only the person can stop it.
- **The name is a claim.** `register` is open to anyone, so the screen says the owner set it. Every string from the registry (names, the URI, a revocation reason) and from the node (identity provider names, errors) is shown JSON-quoted with everything outside printable ASCII escaped, so a newline, a terminal escape, a right-to-left override or a look-alike letter shows as an escape, not as text. Each is cut after 80 characters, and at most three names are shown, so a crowded entry can't push the warnings off the screen. Bytes that aren't UTF-8 are shown as hex. The URI is shown, never fetched.
- **An approval stops when the entry can't be read** (the registry is down, answers for another agent, or answers in a shape the guard's parser would refuse): nobody approves a payee they can't see. `reject` still works then, and `list` marks the entry unreadable.
- **It dry-runs the approval as the approver** and goes on only if the guard would pay exactly this payment now. Otherwise it says why and stops: the guard would refuse it (the registry or the policy changed; `reject` drops it), it expired, the guard is paused, or the guard holds less than the amount (the request waits for a top-up).
- **Nothing is signed until the person types the request number back**, at a terminal: the tool refuses input from a pipe. Then it dry-runs again, since the person may have taken minutes, and reads the registry entry again: if any field differs from what was shown, it stops. The guard checks only the wallet and the status when it pays, so a changed name or owner would otherwise pay unseen. Then it reads the key, and checks that the key is a key of the approver's account on chain before it signs. A change in the seconds between that last read and the transaction running is still possible; the guard would catch a new wallet or a revocation, but not a new name.
- **After a paid approval it prints the transaction's hash for the agent.** The agent's `pay` tool takes it as `paid_tx` to claim an x402 payment it asked for (above); it checks the transaction itself, so a wrong hash is refused.
- **It reads the outcome from the transaction's events**, from our own node, by our own hash: exactly one event about this request, `Paid` in `Approved` mode to its payee for its amount with its reference, or `Refused`, or `Expired`. Anything else is `unknown`. After the submission nothing throws: a lost answer is followed by hash until the transaction's expiry plus 30 seconds.
- **Running it again is safe.** An approved entry is gone, so a second run finds no request. A run while the first is still pending stops, because the approver's earlier transaction isn't final.
- **It signs**, unlike near-spend-guard's `nsg-approve`, which hands over to near CLI. Concordium has no CLI the demo can rely on to show a contract parameter, so the confirmation is ours. The key never reaches the agent's process.

`list` and `reject` don't depend on expiry: an expired request is marked in the list and can still be rejected (or anyone can prune it). Rejecting works while the guard is paused.

## The buyer's Agent Card

Our demo buyer is in the registry too, so both sides of a payment are agents a verifier can look up: the seller (agent 1491) is paid only at the wallet the registry holds, and the buyer (agent 1552) carries an Agent Card that says which guard it pays through. The steps are in [`client/src/ccd-buyer.ts`](../client/src/ccd-buyer.ts), the card and the check in [`client/src/ccd-card.ts`](../client/src/ccd-card.ts).

**The badge is a convention, not a token** ([Concordium's badge page](https://docs.concordium.com/en/mainnet/technical-reference/agent-registry/concordium-badge.html)): an agent counts as verified when `agentOf` answers `Active` for its CIS-2 token, and the SHA-256 of the card served at the entry's `agent_uri` equals its `metadata_hash`. The card is one JSON document that is both an ERC-8004 registration file and an A2A Agent Card. Ours is [`agents/buyer.json`](agents/buyer.json):

- `registrations`: agent 1552 in `ccd:4221332d34e1694168c2a0c0b3fd0f27:12802.0` (CAIP-10, with the dot the card page uses).
- The Concordium badge extension: the token address as CAIP-19 (the SDK's encoding, checked against the badge page's own example: mainnet agent 484 is `Mf22soLh1NuZYFgBK8iSs`), the owner, and testnet's CIS-8004 and CIS-8 registries. No `verifyUrl`: the badge-check service the docs name is mainnet's.
- Our own extension, `…/concordium#the-buyers-agent-card` (this section): the guard it pays through, `<13159,0>`, and the account it signs from. Not the policy, which the owner can change: a verifier reads it from the guard.
- `x402Support: true`, no services or skills (the buyer serves nothing), `active: true`.

**Which bytes.** The card page says the hash covers "the raw response body", the badge page "its canonical bytes", and neither defines a canonical form. So the bytes we serve are already canonical in RFC 8785's sense (keys sorted by UTF-16 code units, no whitespace, integers only, no trailing newline), and both readings give the same hash. `.gitattributes` marks the file `-text` so no checkout rewrites it, and a test fails if the committed file isn't exactly the card the code writes for [`testnet.json`](testnet.json)'s world.

**Who owns it.** The owner registered the buyer, so the accountable human owns the entry. The entry's wallet stays the owner's account, as `register` sets it: it can't be the agent's account, since anything paid to the buyer would land where the agent's key can spend it outside the guard (and `csg-pay-mcp` refuses to start when that account holds CCD).

**What a verifier checks** (`checkBadge`), in the badge page's order: the entry is registered, for this token, `Active`, with a URI and a hash; the served bytes (at most 64 KiB) hash to `metadata_hash`; the card is a UTF-8 JSON object, a registration file, `active`; it registers exactly this agent in exactly this registry, with `agentId` a safe integer (`JSON.parse` rounds anything past 2^53, so a larger id never matches); exactly one badge extension, naming this entry's token, this registry and the entry's owner (any alias of it). Our guard extension is optional, but there may be only one. Everything in a card is the entry owner's word, so a card's claim to pay through a guard holds only when the guard says the same (`guardClaimMismatch`): the entry's owner owns the guard, and the guard's agent is the account the card names.

**Where it's served.** The card's URL is the raw file at the commit that added it, so its content can't change under the hash. It works once the repo is public, at submission; until then the hash pins what it will serve.

```bash
node client/deploy/ccd-testnet.ts buyer <dir>                 # the owner registers the buyer, once
node client/deploy/ccd-testnet.ts card <dir> > concordium/agents/buyer.json
# commit and push the card, then pin its URL to that commit:
node client/deploy/ccd-testnet.ts anchor <dir> concordium/agents/buyer.json <uri>
```

`anchor` refuses a file that isn't exactly this world's card, a URI that isn't https, printable, free of credentials and at most 512 characters, and an entry that isn't the owner's, active, with the owner's wallet. It sends `setAgentURI` only when the entry doesn't already hold this URI and hash, reads the entry back, and stops unless the badge and the guard claim both hold.

## The seller: `csg-seller`

The demo's resource server ([`client/bin/csg-seller.ts`](../client/bin/csg-seller.ts), rules in [`client/src/ccd-seller.ts`](../client/src/ccd-seller.ts)). It sells one report as agent 1491, the seller registered on night 7, and is paid only through a guard, checked by our facilitator.

- **The 402.** `GET /report` without payment gets x402 v2's `PaymentRequired` in the `PAYMENT-REQUIRED` header and the body: one `exact` CCD requirement naming agent 1491 (`extra.agentRegistry`, `extra.agentTokenId`), its wallet as `payTo`, our facilitator as `extra.feePayer`, 300 seconds; its own Agent Card in the `concordium-payee-card` extension; and, when it sells to verified agents only, the `concordium-buyer-badge` extension.
- **Its own card is checked at start** (`sellerCardProblems`), as a buyer will check it: the entry anchors exactly these bytes, the card registers agent 1491 in this registry, and it lists `CSG_SELLER_URL`'s origin. The card is at most 4 KiB, so `PAYMENT-REQUIRED`, which carries it base64 inside base64, stays near 8 KiB, inside the 16 KiB of headers Node's fetch reads by default. The wallet is read from the seller's own registry entry at start, which must be `Active` with a wallet; restart it after the wallet changes, or the guard refuses the stale `payTo`.
- **The paid request.** `PAYMENT-SIGNATURE` is read as strict base64 (the canonical form only, so one header has one reading) of x402 v2 JSON whose `accepted` and `resource` are exactly this resource's (compared as canonical JSON), with a transaction hash. Only then does it ask our facilitator's `/verify`, with its own requirements and the bearer token. An invalid payment gets the 402 again with the facilitator's reason.
- **The buyer's badge, from bytes it hands over.** No URL is fetched: any bytes whose SHA-256 is the entry's `metadata_hash` are the card. The seller checks the echoed extension (`required` and its registry, as sent), the token id (decimal, at most a u64, not the seller's own), and the card (base64, at most 64 KiB). Then `checkBadge` against the buyer's entry, read from our node. The card is public, so the bytes prove nothing about who sent them; the payment does. The card must name a guard, the guard that paid (the facilitator's `payer`), and `guardClaimMismatch` must hold for that guard: its owner owns the entry, and its agent is the account the card names. The facilitator has already checked that account's key signed the claim, so the request comes from the agent the card describes.
- **A buyer the chain doesn't back gets 403** `buyer_not_verified`, with the problems and the hash, and the payment is not settled: no one else can claim it without the agent's key, so the buyer can present it again with the right card.
- **Settling once.** Then `/settle`, and the resource with `PAYMENT-RESPONSE`. A payment is delivered once. The seller takes a payment for one request at a time (a second gets 409 with `Retry-After`), but only once `/verify` has checked its claim, so someone who saw the hash on chain can't hold it and keep the buyer waiting. If `/settle` doesn't answer, the seller remembers it and answers 502: a retry with the same payment that the facilitator calls already settled is delivered then. That holds while the settle token is this seller's alone: settling takes the token and the agent's claim, and the buyer's tool hands the claim only to the server the payee's card lists. Already settled without such a loss is refused. The record is in memory, so after a restart a payment whose answer was lost needs a person.
- **Headers up to about 125 KiB**, so a 64 KiB card fits in `PAYMENT-SIGNATURE` (base64 inside base64); Node's default is 16 KiB.

| Variable | |
| --- | --- |
| `CSG_NODE`, `CSG_NODE_TLS` | as for `csg-pay-mcp` |
| `CSG_REGISTRY` | the registry the seller and its buyers are in, `<12802,0>` on testnet |
| `CSG_SELLER_AGENT` | the seller's token id, `1491` |
| `CSG_SPONSOR` | our facilitator's account, named as `extra.feePayer` |
| `CSG_FACILITATOR_URL`, `CSG_SETTLE_TOKEN` | our facilitator, and its bearer token for `/verify` and `/settle` (removed from the environment once read) |
| `CSG_SELLER_URL` | where buyers reach this server (https, or http on this machine), the base of the resource's URL; the seller's card must list its origin |
| `CSG_SELLER_CARD` | the file holding the seller's Agent Card's exact bytes, the ones its entry anchors ([`agents/seller.json`](agents/seller.json)) |
| `CSG_LISTEN` | optional, `127.0.0.1:8403` by default |
| `CSG_BUYERS` | optional: `verified` (the default) or `any` |
| `CSG_PRICE_MICROCCD` | optional, `1000000` (1 CCD) by default |

It refuses to start on mainnet, unless the seller's entry is `Active` with a wallet, and unless that entry anchors the card at `CSG_SELLER_CARD` and the card lists `CSG_SELLER_URL`.

**The seller's card** is [`agents/seller.json`](agents/seller.json), written like the buyer's (canonical bytes, `-text` in `.gitattributes`): agent 1491 in testnet's registry, the badge naming the seller's account (the seller registered itself, so it owns its entry and is its wallet), and one `web` service, `http://127.0.0.1:8403/`, csg-seller's default address. That origin means "the demo's seller on the machine running the demo", which is where the demo's buyer asks; a seller in production lists its https origin. A test fails if the committed file isn't exactly the card the code writes for [`testnet.json`](testnet.json)'s world.

```bash
node client/deploy/ccd-testnet.ts seller-card <dir> > concordium/agents/seller.json
# commit and push the card, then pin its URL to that commit; only the seller's key is read:
node client/deploy/ccd-testnet.ts anchor-seller <dir> concordium/agents/seller.json <uri>
```

## The record: `csg-record`

`csg-record` (`client/src/ccd-record.ts`) writes the guard's record from the chain: every event it logged, in order, each with its transaction, block, time and sender, and a table of requests from what the agent asked to how each one ended. It reads only: no key, no account, nothing signed.

```
CSG_NODE=grpc.testnet.concordium.com:20000 CSG_GUARD="<13159,0>" node client/bin/csg-record.ts --md > record.md
```

Without `--md` it prints the record as JSON (format `concordium-spend-guard/record/v1`). It exits 0 when the record is complete, 2 when a check failed, 1 on an error. [`record/testnet.md`](record/testnet.md) and [`record/testnet.json`](record/testnet.json) are the testnet guard's, written on 6 Dec after the demo's dry run.

**Where it reads from.** A Concordium node has no index by contract, so the transactions come from the wallet-proxy's history of each account that ever held a role in the guard: the owner, every agent and every approver its events name (`CSG_WALLET_PROXY` overrides the proxy the network's genesis picks). Every hash it lists is read again from our node, so the proxy can leave something out, but it can't put anything in. The checks then say whether anything was left out:

| Check | What it shows |
| --- | --- |
| It starts at the guard's creation | exactly one `Initialized`, the first event, logged by `init` from the account that owns the guard |
| Every event reads | each of the fourteen kinds read at its exact size, checked against the guard's own vectors |
| Every transaction the roles sent was read | for each role's account, as many transactions found, sent by it, as its nonce at the last block says it sent (by account, so an alias counts) |
| Every request is here, once, in order | request ids 0 to `next_request_id - 1`, each decided once by the agent's `pay`, logged as the agent asked (the parameter is read from the chain), and each held one ended at most once, by the approver's `approve` for a payment |
| What waits is what the record holds | the held requests that haven't ended are exactly the guard's `pendingIds` |
| The balance is what came in less what went out | deposits less withdrawals and payments equal the guard's balance, and each call's transfers out are exactly the `Paid` and `Withdrawn` events it logged |
| The rules the record ends with are the guard's | the agent, approver, registry, policy and pause the events leave are the guard's `view` |
| Every transaction listed is on the node | no hash the proxy listed is missing from the node |

Everything is read at one block, the last final one when it starts: the state, the nonces, and only transactions up to it. Anyone can call `deposit` and `pruneExpired`, and no role's history lists those. They show anyway, as a balance the record doesn't explain or a request that stopped waiting, and the record says it's incomplete; their hashes can be given after the options to read them too.

**For Article 12.** The EU AI Act's [Article 12](https://artificialintelligenceact.eu/article/12/) asks high-risk AI systems to log events automatically over their lifetime, so their working can be traced. Its paragraph 3 lists, for one class of systems, the period of each use, the reference database the input was checked against, the input, and the people who verified the results. The record maps onto those as:

| Article 12(3) | In the record |
| --- | --- |
| period of each use | the block and its time, for every request and every event |
| reference database | the registry the guard checked (`Initialized` and `RegistrySet`) and the payee's agent id in it |
| input data | the agent's own `pay` parameter, read from the chain: payee, account, amount, reference, expiry |
| persons verifying the results | the approver's account on every approval and rejection, and the owner's on every change of rules |

This is record keeping in that style, not a claim that the guard or its agent is a high-risk system under the Act.

**What it doesn't show.** Only what the guard logged. A payment the facilitator or the seller refused before the guard saw it (night 11's refused claims, a buyer without a badge) is in their logs, not in the guard's record. Our node is trusted, as by every other tool here.

## On testnet

The demo world has been on testnet since 25 Nov ([`testnet.json`](testnet.json): the accounts, the module, the guard, the seller's registry entry and every transaction that made them).

The demo video's script, with each scene's commands, is [DEMO.md](DEMO.md); [demo/](demo/README.md) has a recording of it, run live on 9 Dec, with the capture it was drawn from. [`client/deploy/ccd-demo.ts`](../client/deploy/ccd-demo.ts) starts each process with a fresh environment and at most its own role's key, and [`client/deploy/look-alike.ts`](../client/deploy/look-alike.ts) stands in front of the seller as the first scene's look-alikes.

| | |
| --- | --- |
| Guard | `<13159,0>`, module `74272289…8b9f` (the file `ccd-deployable.sh` tested, 64,351 bytes), policy: up to 1 CCD pays at once, up to 5 CCD waits for the owner, more is refused, 20 CCD a day |
| Registry | testnet's CIS-8004, `<12802,0>` |
| Seller (the demo API) | `38ceEmFs…WENrfRj`, registered as agent 1491; the registry holds its own address as the wallet |
| Buyer (our agent's entry) | agent 1552, registered by the owner on 28 Nov; the owner's address is the wallet, and its Agent Card is anchored ([the card](#the-buyers-agent-card)) |
| Agent | `3WKk8aPV…AVAmMb`, holds no CCD |
| Sponsor (our facilitator) | `3AUwX4pj…pMjYW` |
| Owner and approver | `3Zzd2HYN…zKM` |

The four accounts are test accounts under one testnet identity from the Concordium testnet IP's sample data (no real person), held by Zealynx.

`node client/deploy/ccd-testnet.ts <module.wasm.v1> <dir>` builds the world (the steps are in [`client/src/ccd-deploy.ts`](../client/src/ccd-deploy.ts)): it funds the sponsor and the seller, deploys the module, creates and funds the guard, and registers the seller. Every step reads the chain first and acts only if its result isn't there, so a run that stops half-way finishes on the next one, and a run with everything in place sends nothing. It refuses anything but testnet, roles that share an account under any alias, an agent account that holds CCD, and a saved guard whose module, roles, registry or policy differ. Only the owner's and the seller's keys are read.

**What the first payments showed** (25 Nov, `csg-pay-mcp` over stdio and `csg-facilitator` on this machine, against `grpc.testnet.concordium.com`):

| Request | Outcome | Energy | Sponsor's fee |
| --- | --- | --- | --- |
| 0.5 CCD to agent 1491 | paid ([`a75a2a60…`](https://ccdexplorer.io/testnet/transaction/a75a2a606b19a3e12b955ac8f5a3d029a5e59953bb130193ba04ccfa45d29957)) | 2,142 NRG | 17.66 CCD |
| 3 CCD to agent 1491 | held for the owner (`AboveThreshold`) | 2,088 NRG | 17.21 CCD |
| 10 CCD to agent 1491 | refused (`AbovePerPaymentMax`) | 1,165 NRG | 9.60 CCD |
| 0.2 CCD to agent 999999 | refused (`PayeeNotRegistered`) | | |
| 0.2 CCD to agent 0, paid to our seller | refused (`PayToNotAgentWallet`): agent 0 is someone else's, with another wallet | | |

Each took 5 to 7 seconds from the tool call to the final outcome, read from our own node. The agent paid nothing.

**Approvals** (26 Nov): two more payments held through `csg-pay-mcp` and `csg-facilitator` as requests 5 and 6, then `csg-approve` as the owner:

| | Outcome | Energy | Fee |
| --- | --- | --- | --- |
| `pay` 3 CCD to agent 1491 | held as request 5 ([`a82d8f3b…`](https://ccdexplorer.io/testnet/transaction/a82d8f3b5fd4a261d560ddd7c9ac791bbb2440a38111d3e7333fb094f08998d5)) | 2,106 NRG | the sponsor's |
| `pay` 2 CCD to agent 1491 | held as request 6 ([`00deecb7…`](https://ccdexplorer.io/testnet/transaction/00deecb733ff153c0a45bad6a20d5eb3d0e7f9cf86f55d210abebe12bcb1a9f2)) | 2,100 NRG | the sponsor's |
| `csg-approve 5` | paid 3 CCD to the seller ([`e8bca40b…`](https://ccdexplorer.io/testnet/transaction/e8bca40ba25f3df60760b30c80bd0bbf6b051fdf010c53a4b87153df3b3879ba)): the registry was asked again, then the transfer | 2,087 NRG | 17.20 CCD, the owner's |
| `csg-approve reject 6` | dropped without paying ([`54cbcf0c…`](https://ccdexplorer.io/testnet/transaction/54cbcf0c2771202f4a75f7e4d081877c2ec46774a52c160535dc59cbb27e2e20)) | 993 NRG | 8.18 CCD, the owner's |

The hash `csg-approve` showed for request 5 (`0917386b…07d5`) is the one the `pay` tool printed when the guard held it. Request 1, held on 25 Nov, shows in `list` as expired. Piped input was refused, and the confirmation went in through a terminal.

**The payee on the approval screen** (27 Nov): one more payment held, then approved with the registry entry shown:

| | Outcome | Energy | Fee |
| --- | --- | --- | --- |
| `pay` 2 CCD to agent 1491 | held as request 7 ([`ce4b42f4…`](https://ccdexplorer.io/testnet/transaction/ce4b42f42fbf5fdd5a84e64c822538ac6e69170a9910b666a1fdf39af6d759b5)) | 2,106 NRG | the sponsor's |
| `csg-approve 7` | paid 2 CCD to the seller ([`e135177c…`](https://ccdexplorer.io/testnet/transaction/e135177caa03d1a428bd160fade8f78c6056a54d3622f35c84ee0b56653ab7df)) | 2,084 NRG | 16.47 CCD, the owner's |

What the approver saw for request 7:

```text
Payee      agent 1491 in the registry <12802,0>
  name     "concordium-spend-guard demo seller" (set by its owner: anyone can register any name)
  owner    38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj
  identity issued by identity provider 0, "Concordium testnet IP"
  wallet   38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj
  status   Active, registered 2026-11-25T02:33:05.593Z
  URI      none
```

The hash it showed (`aae5dc2b…6469`) is the one the `pay` tool printed. Read the same way, testnet agent 11's `<script>` URI shows quoted and cut after 80 characters, with its revocation reason and two warnings. On testnet every identity provider is a test one (the node lists Concordium testnet IP, Notabene (Staging), Digital Trust Solutions TestNet, Global FinReg Testnet and Dataspike), and the Concordium testnet IP issues identities without an ID check, so here the line shows only where the owner's identity came from. On mainnet it names the provider that checked the person.

**What testnet showed that the tests couldn't:**
- **web-sdk 12.0.2's `Transaction.getAccountTransactionHash` isn't the node's hash.** It hashes the block item without its leading tag byte. The node's hash is the SHA-256 of the whole block item, for version 0 and for version 1 transactions. The node takes the transaction either way. But the facilitator would then have reported every submission as failed (502, "the node took it under another hash"), and the tool would have followed it under a hash the node never knows. So every payment, paid or not, would have read as `unknown`, with the money already moved. The unit tests used the SDK's function on both sides, so they agreed with each other. `transactionHash` in [`ccd-sign.ts`](../client/src/ccd-sign.ts) is now the only hash, and two real testnet transactions pin it ([`vectors/testnet-tx-hash.json`](vectors/testnet-tx-hash.json)). The test also fails if a later SDK fixes its function.
- **Fees are about 8,240 microCCD per NRG** (a 501 NRG transfer cost 4.13 CCD). A paying `pay` costs the sponsor about 17.7 CCD, and deploying the module cost 585 CCD (70,955 NRG). The node also wants the fee for the most energy a transaction may use up front, so the deploy dry-runs the registry's `register` and sends it with what it used plus a quarter.
- **A summary's `sender` keeps the alias a transaction was sent from.** The owner sent from an alias of its account (`…p9wX7TZ3Ly`, [`1263b520…`](https://ccdexplorer.io/testnet/transaction/1263b520ddca3aba44e6946732fae0100fa393d3007d1c240c9c58f845a1caa4)), and the summary named that alias, not the account's canonical address. So the sender's exact check of the agent is right, and the record export must group addresses by account (`is_alias`), not by spelling.
- **The registry's `register` is open to any account**, and makes the caller the agent's owner and its wallet. It logs a CIS-2 mint (tag 254) with the new token id, which is how the deploy reads the id: a final transaction carries no return value.

**The buyer in the registry** (28 Nov), both from the owner:

| | Outcome | Energy | Fee |
| --- | --- | --- | --- |
| `ccd-testnet.ts buyer` | registered agent 1552, `"concordium-spend-guard demo buyer"` ([`be5e3261…`](https://ccdexplorer.io/testnet/transaction/be5e326123aeddfb6ed398ea6e1cd5acd0e73a5ea74cf634e79997841ce8be87)) | 2,255 NRG | 17.91 CCD |
| `ccd-testnet.ts anchor` | `setAgentURI`: the card at commit `3256471`, `metadata_hash` `8a14ea1d…7374` ([`31ccb2b9…`](https://ccdexplorer.io/testnet/transaction/31ccb2b931188c8b94a50a07d7d515670025cee779928c468f26b231cb1d4671)) | 2,193 NRG | 17.42 CCD |

The card's 2,062 bytes on GitHub at that commit hash to the same value as the file written here. The entry read back held the URI and the hash, the badge check passed, and the guard confirmed the claim (its owner owns the entry, its agent is the account the card names). A second `anchor` sent nothing. The entry's `agentOf` answer joined [`vectors/agentof-testnet.txt`](vectors/agentof-testnet.txt), so the guard's Rust parser, the client's reader and the badge check all run against it. Until the repo is public the URL answers 404; the hash already pins what it will serve.

**The first x402 sale** (29 Nov). `csg-facilitator` and `csg-seller` on this machine, against testnet; `client/deploy/x402-buy.ts` as the buyer agent, standing in for the model and its fetch tool:

```text
GET http://127.0.0.1:8403/report: 402
  asks 1000000 microCCD for agent 1491, paid to 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj
  buyer badge: required
pay: paid
  paid: 1 CCD to 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj (agent 1491) (request 8)
  x402 reference 2a418dc296301fa1137a2b22ed298bd0bcdd04449703565ad04f82b1829a6ba9
  transaction 95a1141a9f2356d983ebd2b6c6fb81eec2b3701df48036f3d0869f7d422a633b
GET http://127.0.0.1:8403/report with PAYMENT-SIGNATURE: 200
```

- The payment ([`95a1141a…`](https://ccdexplorer.io/testnet/transaction/95a1141a9f2356d983ebd2b6c6fb81eec2b3701df48036f3d0869f7d422a633b)) is a sponsored `pay` from the agent, 2,142 NRG, no fee to the agent.
- The seller read agent 1552's entry from testnet's registry, checked the anchored card's bytes the buyer handed over against its `metadata_hash`, and checked guard `<13159,0>`, the payer, against the card: its owner owns the entry, and its agent is the account the card names. Then `/settle` took the hash once and the seller delivered: `delivered /report for 1000000 microCCD to agent 1552 through <13159,0>`.
- On the same transaction, a fresh facilitator (nothing settled) refused the hash alone (`invalid_payload`) and a claim signed with the seller's key as the agent (`invalid_exact_concordium_guard_claim_invalid`), on `/verify` and `/settle`, and settled nothing.

**A held x402 sale, approved, then claimed** (2 Dec). The same three processes, with the report at 2 CCD, above the 1 CCD approval threshold:

```text
GET http://127.0.0.1:8403/report: 402
  asks 2000000 microCCD for agent 1491, paid to 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj
pay: pending
  pending (AboveThreshold): request 9 waits for a human
  ...
  Once it is approved, call pay with this same x402 challenge and paid_tx set to the approval's transaction hash: ...
  transaction 1211e4b1ed7d4a272119220784cef1331d9a4d35d5eb3786c01440ec73b03c2d

$ csg-approve 9                      # typed 9 at the prompt
Paid 2 CCD to 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj (transaction f2f563adf37bd84800f5f8ca67452b3f4bc28b5944690fae350ece4daf554660).
If the agent asked with an x402 challenge, give it f2f563ad…4660: its pay tool takes it as paid_tx and answers with the PAYMENT-SIGNATURE.

$ x402-buy.ts http://127.0.0.1:8403/report f2f563ad…4660
pay (claiming f2f563ad…4660): paid
  paid: request 9 was approved and paid, 2 CCD to 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj (agent 1491); nothing was paid again
GET http://127.0.0.1:8403/report with PAYMENT-SIGNATURE: 200
  PAYMENT-RESPONSE {"success":true,"payer":"<13159,0>","transaction":"f2f563ad…4660",...}
```

- The held `pay` ([`1211e4b1…`](https://ccdexplorer.io/testnet/transaction/1211e4b1ed7d4a272119220784cef1331d9a4d35d5eb3786c01440ec73b03c2d)) and the approval ([`f2f563ad…`](https://ccdexplorer.io/testnet/transaction/f2f563adf37bd84800f5f8ca67452b3f4bc28b5944690fae350ece4daf554660)) are request 9's two transactions in the [record](record/testnet.md). The claim itself sent nothing: our facilitator saw one `/sponsor` (the held `pay`), then the seller's `/verify` and `/settle` of the approval.
- Given the held `pay`'s own hash, the tool refused: "is not one payment by the guard: the guard logged Held, not one payment". Given night 11's 1 CCD sale, it refused: "didn't pay this challenge: the guard paid another amount". Neither signed a claim or reached the facilitator.

**The seller's card, and two look-alikes** (3 Dec). The seller anchored its card from its own key: `ccd-testnet.ts anchor-seller`, `setAgentURI` with the card at commit `ec1a1ad`, `metadata_hash` `04aab6ed…dd39` ([`1041bbc1…`](https://ccdexplorer.io/testnet/transaction/1041bbc1942d3f6f8c6adfc6bf595ee5874167cf95cea90ecd57483ea504b792)), read back and checked as a buyer checks it. Then the same three processes, and two look-alikes on this machine in front of the real seller: one on port 8404 passing on its 402 unchanged, one on 8405 rewriting the resource's URL to its own:

```text
GET http://127.0.0.1:8404/report: 402
  payee card: shown; resource http://127.0.0.1:8403/report
x402-buy: the payee's card doesn't back this server (the 402 from http://127.0.0.1:8404 sells a resource at http://127.0.0.1:8403/report): nothing was paid
GET http://127.0.0.1:8405/report: 402
  payee card: shown; resource http://127.0.0.1:8405/report
x402-buy: the payee's card doesn't back this server (agent 1491's card lists http://127.0.0.1:8403, not http://127.0.0.1:8405): nothing was paid
GET http://127.0.0.1:8403/report: 402
  payee card: shown; resource http://127.0.0.1:8403/report
pay: paid
  paid: 1 CCD to 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj (agent 1491) (request 10)
GET http://127.0.0.1:8403/report with PAYMENT-SIGNATURE: 200
```

- The look-alikes were refused by the tool before anything was signed; our facilitator saw one `/sponsor` all run, the real seller's ([`558aefc7…`](https://ccdexplorer.io/testnet/transaction/558aefc72939f8f415bdc49a0aaa08e947d5dcabbdaeca7ffc75518120386ae2), request 10 in the [record](record/testnet.md)). They never reached the guard, so the record doesn't show them.

**The demo's dry run, and an old payment refused** (6 Dec). Every scene of [DEMO.md](DEMO.md) through `client/deploy/ccd-demo.ts`, from a sandbox copy, about two minutes of commands: both look-alikes refused before signing; 1 CCD paid on its own (request 11, [`65f61910…`](https://ccdexplorer.io/testnet/transaction/65f61910f3ce64a36fb04581f57fb28ac3624923cbdffa98dedb529d4bed1ff2)); 2 CCD held (request 12, [`cf545ae1…`](https://ccdexplorer.io/testnet/transaction/cf545ae1d26766cb6a9f1edac369977f0b134ab0d4c5cae19f7247310fbcf692)), approved 12 seconds later ([`b2fd481a…`](https://ccdexplorer.io/testnet/transaction/b2fd481a967401ee08b61879ffdf09d46ef22a5a877efd12dd4ec8f278e6aedd)) and claimed; 10 CCD refused on chain, `AbovePerPaymentMax` (request 13, [`188ac678…`](https://ccdexplorer.io/testnet/transaction/188ac6783eb9477ecd398b746698ba8f15193e7183d9679ea4b83eb19a8b2cb4)); the record complete.

The record showed request 11 with request 10's reference: the same report at the same price makes the same challenge. So our tool, given request 10's 3 Dec payment as `paid_tx`, claimed it against tonight's challenge, and tonight's facilitator, whose settled file didn't hold it, settled it: the report was delivered a second time for one payment. Nothing was paid; the money was ours on both sides. Now the facilitator and the tool read the request's expiry from the transaction's parameter and refuse a payment whose request has expired (above). On the fixed code, the same evening:

```text
$ demo buy http://127.0.0.1:8403/report 558aefc7…6ae2
x402-buy: transaction 558aefc7…6ae2 paid an earlier request: the request it paid expired at 2026-12-03T02:30:14.605Z
$ demo buy http://127.0.0.1:8403/report b2fd481a…aedd
x402-buy: transaction b2fd481a…aedd paid an earlier request: the request it paid expired at 2026-12-06T02:10:32.604Z
```

Then scenes 2 and 3 again on it, to read a real `pay` and a real `approve` parameter: 1 CCD paid and delivered (request 14, [`ab91cae0…`](https://ccdexplorer.io/testnet/transaction/ab91cae00d77de8ce31f0ec3a759fa019586d0c8a9387ea1d2d09a1ee836fcb7)); 2 CCD held (request 15, [`2f9a5a59…`](https://ccdexplorer.io/testnet/transaction/2f9a5a59a56f6d09261ecd81a316b1df6a6f5a81ec2e47573f5c1dafccc319e2)), approved ([`44ad6c80…`](https://ccdexplorer.io/testnet/transaction/44ad6c8048720015c5edff0ae7055ff34eb09c9c02436a803c11f06bee0d1cfa)), claimed and delivered.

**Scenes 2 and 3 on the bound** (8 Dec). After the facilitator's bound on a request's lifetime was merged, and the tool's claim given the same check, scenes 2 and 3 ran again from a sandbox copy, on that code: 1 CCD paid on its own twice (requests 16 and 17, [`e3d67ccd…`](https://ccdexplorer.io/testnet/transaction/e3d67ccd97e8720387a699b5167fb2fb82a6b8eb61b84567bdd5c0cb9ec692f4) and [`1d1b88bc…`](https://ccdexplorer.io/testnet/transaction/1d1b88bc57c26c7f4b9c00673ff5a2c58472fd6c42140a78eca52ddf224b7610); the second because our script's restart of the seller at 2 CCD failed, so it sold at 1 CCD again), then 2 CCD held (request 18, [`5406d57e…`](https://ccdexplorer.io/testnet/transaction/5406d57e3224bc1febadcb08c46462b573d90df2f2d3de5e342f8dd5640d60bf)), approved 6 seconds later ([`9ce1c4a9…`](https://ccdexplorer.io/testnet/transaction/9ce1c4a9fa6ac9838ae5b69ff3de1a4a25e043f0a13fa62eb9931c3bb7b31dfd)) and claimed with `paid_tx`, 13 seconds from the buy to the claim. Each request expires 300 s after the tool's chain time, inside both bounds; the facilitator verified and settled each once, and the seller delivered each. The record, read again, is complete through block 51,818,355: requests 0 to 18, 28 events, 30.5 CCD held. Its columns were read for repeats and gaps: no transaction or expiry appears twice, and a reference repeats only across payments for the same report at the same price (requests 16 and 17 have 8, 10, 11 and 14's; 18 has 9, 12 and 15's), each bounded by its own expiry.

**The five scenes, recorded** (9 Dec). All five ran again through the launcher, each line captured with its time, and [demo/](demo/README.md) holds the video drawn from that capture: the look-alikes refused unsigned; 1 CCD paid on its own (request 19, [`6677af6c…`](https://ccdexplorer.io/testnet/transaction/6677af6ce2e158c2da509e63d28cfb956cd10dc19cf82282936c26048ac5702a)); 2 CCD held (request 20, [`74826698…`](https://ccdexplorer.io/testnet/transaction/7482669809a332c9ae6b1bcc6b5c574f7d2568cbca0aba72b743b0dd8136364e)), approved 8 seconds later ([`adc74a23…`](https://ccdexplorer.io/testnet/transaction/adc74a235847cdb0c50ae0a0878fc4050968bae1640b8d447df1aeebb530c06e)) and claimed with `paid_tx`; 10 CCD refused on chain (request 21, [`b015a930…`](https://ccdexplorer.io/testnet/transaction/b015a930b7270043471cbacbc034a18d721d880ba25ad8449d19b883c20dd441)); and 8 Dec's request-16 payment refused before a claim was signed. The facilitator settled each payment once (its settled file holds 10 hashes, none twice). The record, read again, is complete through block 51,861,557: requests 0 to 21, 32 events, 27.5 CCD held. Its columns were read for repeats and gaps: no transaction or expiry appears twice, ids run without a gap, and a reference repeats only across payments for the same report at the same price (19 has 8, 10, 11, 14, 16 and 17's; 20 has 9, 12, 15 and 18's; 21 has 13's).

## Running the tests

```sh
cd concordium && ../tools/clean cargo +stable fetch && cd ..
tools/clean scripts/ccd-test.sh --offline --locked
```

**On the module we deploy.** `scripts/ccd-deployable.sh` runs the above, then builds the guard with cargo-concordium 5 (wasm-opt run, the schema embedded) into `target/deployable/ccd_spend_guard.wasm.v1` and runs the guard's whole suite again on that module, with [`guard/tests/deployable.rs`](guard/tests/deployable.rs): the embedded schema is the committed one, and the module under test isn't the plain build. The suite loads the module named by `CARGO_CONCORDIUM_TEST_MODULE_OUTPUT_PATH`, the variable `cargo concordium test --out` sets, so `cargo concordium test` runs it the same way. cargo-concordium is third-party, so install it into a directory of its own and run the script without keys in the environment (we run it on a copy of the repository with its own HOME and CARGO_HOME). CI does both.

**The module carries no local path.** Until 25 Nov it did: the registry crates' panic locations are absolute paths under CARGO_HOME, so the module named this machine's folders (its user name among them), would have published them on chain, and differed from one machine to the next (macOS and Linux built different references on 21 Nov). The script now maps CARGO_HOME to `/cargo` for that build (`--remap-path-prefix`), and `the_deployable_module_carries_no_local_path` refuses a module with a registry path anywhere else, or with `/Users/`, `/home/`, `/private/`, `/tmp/`, HOME, CARGO_HOME or USER in it. Run on the 25 Nov module built without the remap, it fails. Still deploy the very file a passing run produced, `target/deployable/ccd_spend_guard.wasm.v1`; a reference anyone can rebuild, for mainnet, needs cargo-concordium's verifiable build.

`scripts/ccd-test.sh` builds both contracts for `wasm32v1-none` (what cargo-concordium 5 uses; `rust-toolchain.toml` adds the target) and runs the tests. The guard's tests deploy both modules on `concordium-smart-contract-testing`'s chain, which validates them as the real chain does. Each `registry_*` test is the [agent-money-corpus](https://github.com/vendrell46/agent-money-corpus) case of the same name. One test runs the real testnet answers through the guard.

`python3 -I tools/mutate_ccd.py . tools/clean <backup dir>` weakens one check at a time, rebuilds the wasm and expects a test to fail (see [tools/README.md](../tools/README.md)). On 21 Nov, and again on 5 Dec on a fresh clone: `80 mutants; survived: none` (six of them put `==` back where the guard compares aliases).

**Cost.** On the test chain, which uses the chain's energy model, with the module on testnet (64,351 bytes, reference `74272289…8b9f`), a `pay` that pays uses 1,782 NRG including the registry call, a held one 1,728, an `approve` that pays 1,825, and a refusal 1,411 (`a_payment_costs_little_energy`). A `pay` that first prunes 32 expired requests and then holds its own uses 2,531 (`a_full_queue_makes_room_from_expired_requests`). On 21 Nov the module built before the path remap (65,339 bytes) used 3 NRG more on each, and the plain build 11 more than that.

**The module on testnet rebuilds byte for byte here.** On 5 Dec, `ccd-deployable.sh` on a fresh clone, with a fresh CARGO_HOME and cargo-concordium 5.0.0 built from source, gave the module reference on testnet, `74272289…8b9f`, and the whole suite passed on it. So the remap makes the module independent of where the crates sit on this machine. Whether another machine or OS builds the same reference hasn't been checked since the remap (CI's Linux build differed on 21 Nov, before it); cargo-concordium's verifiable build is what settles that. CI's Linux build of the same source is 64,403 bytes, with another module reference, and a paying `pay` uses 1,781 NRG. The registry's own `agentOf` used 597 to 646 NRG when called from an account on testnet.

## Not done yet

- The guard binds a payment to the registry's wallet and status, not to the entry's name or owner. `csg-approve` re-reads the entry after the person answers, which narrows the gap to the seconds before the transaction runs. Closing it would mean the guard comparing a hash of the entry the approver saw, at the cost of a module redeploy.
- The seller's card lists `http://127.0.0.1:8403`, the demo's address on the machine that runs it. It binds the demo's buyer to the demo's seller there; on mainnet a card lists an https origin, and a loopback origin would bind nothing between machines.
- `csg-approve` doesn't show the resource's origin: the guard holds the request's reference (a hash of the challenge), not its URL. The tool checked the card when it asked, so a held payment's server is backed; showing the origin to the approver would need the challenge handed over with the request id.
- The `url` the tool checks is the model's word: it guards an honest agent against a look-alike server, not against a model that lies about where it went (the caps and the approval bound that).
- An approved x402 payment is claimed with the approval's hash, which the person passes on from `csg-approve`: the tool can't find it alone, since a node has no index by contract. Reading the approver's history from the wallet-proxy, as `csg-record` does, would remove that step.
- A claim is one signature from the agent's account, so an agent account with more than one key or a threshold above one can't claim. Ours has one key.
- A claim is the agent's signature over the payment's hash, and names no server, so whoever holds it can use it. The tool hands it only to a server the payee's card lists (payments since 3 Dec, claims of earlier payments since 4 Dec), and our facilitator settles only for callers holding its token.
- The seller counts a payment as delivered when its answer is handed to the HTTP layer, not when the buyer has read it. A buyer whose connection drops after `/settle` paid for a report it didn't receive, and a retry with the same payment is refused as already bought: paid isn't delivered. The fix is for the server to mark it delivered only once the response finished, and as lost (so a retry is delivered) when the connection closed first.
- A payment settles once while its request runs only for a facilitator that keeps its settled hashes (`CSG_SETTLED_FILE`). One without them, or a second facilitator for the same guard, could settle a payment again until its request expires: at most the challenge's `maxTimeoutSeconds` (5 minutes for the demo's seller) and a minute's slack, since the facilitator refuses a request set to last longer. Facilitators for one guard should share one record, and a production one should refuse to start without it.
- A payment must be claimed and settled before its request expires. A person who approves in the request's last seconds, or a seller whose `maxTimeoutSeconds` is a few seconds, can leave a payment made but expired before `/settle`: paid, not delivered, as with any x402 timeout. `csg-approve` shows the expiry but doesn't warn when too little of it is left for the agent to claim.
- Our facilitator has one settle token and doesn't tie a settlement to a seller. Shared by several sellers, any of them holding a claim could settle it, and a seller whose `/settle` answer was lost would then deliver a payment another had settled. A facilitator for many sellers gives each its own token and settles only payments to that seller's `payTo`.
- `checkBadge` accepts only the badge as an extension. The badge page says verifiers also accept older cards with a top-level `concordium` object; we refuse those, since the page gives no shape for them.
- A card with a key twice is read as `JSON.parse` reads it (the last one wins), and another parser may read the first. Every field the check relies on is compared with the chain, so a duplicate can't make it accept a claim the chain doesn't back.
- A card names the guard's agent account, so it goes stale when the owner changes the agent: the guard claim then fails, and the owner writes and anchors a new card.
- The record doesn't say who a payee is beyond its agent id and account. The registry entry's name can change, so `csg-approve` shows it at approval time; the record could add the entry as it was at each payment's block.
- The record reads the guard alone. NEAR's guard logs the same kinds of events, and one record across both chains is a later step.
- If the guard is ever called from inside another call to it, the record would give the inner call the outer one's earlier events. The guard calls only the registry, read-only, so it can't happen today.
- The facilitator has no limit per caller: a flood of forged `/sponsor` requests costs our node up to three calls each (chain time, the dry run, the agent's keys), with 8 in flight at most. Caching the agent's keys would make a forged request cost one.
- The facilitator reads chain time from its node's last finalized block. A node that has fallen behind makes a payment whose request has expired look current for as long as it lags (it knows only payments from before its last block). A production facilitator should refuse to check payments while its node's last block is more than a minute old.
- The hourly sponsorship budget is in energy (250,000 NRG, about 2,060 CCD at testnet's price). A leaked agent key can spend that much of the sponsor's CCD each hour on refused requests; on mainnet the budget should be set from the price.
- If the deploy stops between a send and its save (a crash while waiting for finality), the next run creates a second guard or a second registry entry (the seller's or the buyer's). The first is left unused; it costs test CCD only.
