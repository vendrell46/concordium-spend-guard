# concordium-spend-guard

A spending guard for AI agents on Concordium. The agent's CCD sits in a contract that pays only under its owner's caps, only to agents the Agent Registry lists as active, and only at the wallet the registry holds for them. Above a threshold, a person approves the exact payment. x402 payments go through it, and every decision is on chain as an event.

Built for the [Concordium Trusted Agents Hackathon](https://www.encodeclub.com/programmes/concordium-trusted-agents-hackathon), 19 Nov to 9 Dec 2026. Testnet only.

## The problem

An agent that pays needs a key, and a Concordium account key can send everything the account holds. There is no key limited to one entrypoint or to an amount. Protocol-Level Locks (protocol 11) aren't released yet, and a basic lock has a recipient list and an expiry but no per-payment or daily cap: Concordium says spending limits come later, through smart contracts.

The other half is who gets paid. An agent can be talked into paying any address. The Agent Registry (CIS-8004) says which agents exist, whether they are active, and where their wallet is, but only if something checks it before the money moves.

## What it is

```
Owner (the accountable human)          Approver
  │ init · setPolicy · setPaused          │ approve(full payload) · reject
  │ setAgent · setApprover · withdraw     │   csg-approve: shows the payee as the registry has it
  ▼                                       ▼
guard contract <13159,0> ── holds CCD ── agentOf(payee) ──▶ CIS-8004 Agent Registry <12802,0>
  ▲  pay(payee_agent, pay_to, amount, reference, expires_at)
  │  a sponsored transaction: our facilitator pays the fee
csg-facilitator ── co-signs and submits; x402 /verify and /settle for sellers
  ▲
csg-pay-mcp: one MCP tool, `pay` ── the agent's key, an account holding no CCD
```

- **The guard** ([`concordium/guard`](concordium/guard/src/lib.rs), Rust, `concordium-std`) holds the agent's CCD. The agent can call `pay` and nothing else that moves money. Each request is refused, held for a person, or paid, and logs exactly one event saying which.
  - **The owner's rules:** a cap per payment, a daily cap over a rolling window, an approval threshold, and a pause.
  - **The registry, inside the payment:** the guard calls `agentOf` on the registry its owner named and pays only an `Active` agent, at exactly its `agent_wallet`. An unknown agent, a revoked one, one without a wallet, and any other `pay_to` are refused.
  - **Approvals of one exact payment:** `approve` carries the full payload back, and the guard compares it field by field with what the agent asked. It asks the registry again first, since the payee may have been revoked, or its wallet changed, while the payment waited.
- **`csg-pay-mcp`** gives any MCP host one tool, `pay`. It takes a payment field by field, or an x402 `402` challenge as received with the URL that answered it, which it pays only when the payee's own Agent Card, anchored in the registry, lists that server. It answers paid, refused, pending (with the hash the approver will see), rejected, or unknown with the transaction to check. Its account holds no CCD and the guard's agent is that account exactly, or it doesn't start.
- **`csg-facilitator`** sponsors the agent's transactions, so the agent's key never holds money: it co-signs only the guard's `pay` from the guard's agent, after a dry run. For sellers it serves x402's `/verify` and `/settle`, reading the payment from the chain.
- **`csg-approve`** is the approver's tool. It reads the held payment from the guard, not from anything the agent printed, shows who the payee is as the registry has it, dry-runs the approval and signs only after the person types the request number back.
- **`csg-seller`** is the demo's resource server: it sells a report as agent 1491, through x402, to buyers that show a badge the chain backs. Its 402 carries its own Agent Card, which lists the server.
- **`csg-record`** writes the guard's record from the chain, with checks that it is complete.

Each of these, with every rule it follows, is in [concordium/README.md](concordium/README.md).

## On testnet

The guard `<13159,0>` has run on testnet since 25 Nov ([module `74272289…8b9f`](concordium/README.md#on-testnet), the file the deployable tests ran on). Its policy: up to 1 CCD pays at once, up to 5 CCD waits for the owner, more is refused, and 20 CCD a day. The payee is the demo seller, agent 1491 in testnet's registry `<12802,0>`. The buyer is our own agent, 1552, registered by the owner with an Agent Card anchored by its hash. Since 3 Dec the seller's own card is anchored too ([`1041bbc1…`](https://ccdexplorer.io/testnet/transaction/1041bbc1942d3f6f8c6adfc6bf595ee5874167cf95cea90ecd57483ea504b792)), listing the one server that sells for it.

| | Outcome | Transaction |
| --- | --- | --- |
| 0.5 CCD to agent 1491 | paid on its own | [`a75a2a60…`](https://ccdexplorer.io/testnet/transaction/a75a2a606b19a3e12b955ac8f5a3d029a5e59953bb130193ba04ccfa45d29957) |
| 10 CCD to agent 1491 | refused, `AbovePerPaymentMax` | [`ec2e51d6…`](https://ccdexplorer.io/testnet/transaction/ec2e51d613f7b4ff61c0b661440c4d399a032a5f2be610da21c2d52747d2ebd1) |
| 0.2 CCD to agent 999999 | refused, `PayeeNotRegistered` | [`5f4d0f64…`](https://ccdexplorer.io/testnet/transaction/5f4d0f64e1174c53ee469ab587fa943f06f8d5f66e7c7e631a88f347734feba3) |
| 0.2 CCD to agent 0, paid to our seller's address | refused, `PayToNotAgentWallet`: agent 0 is someone else's | [`ff1cb4ab…`](https://ccdexplorer.io/testnet/transaction/ff1cb4abdf1330ba7c21044e1b520e66bdd020ec761a34c2850d50087e7207c8) |
| 3 CCD to agent 1491 | held for the owner, `AboveThreshold` | [`a82d8f3b…`](https://ccdexplorer.io/testnet/transaction/a82d8f3b5fd4a261d560ddd7c9ac791bbb2440a38111d3e7333fb094f08998d5) |
| `csg-approve 5` | paid 3 CCD, after the registry was asked again | [`e8bca40b…`](https://ccdexplorer.io/testnet/transaction/e8bca40ba25f3df60760b30c80bd0bbf6b051fdf010c53a4b87153df3b3879ba) |
| `csg-approve reject 6` | dropped, nothing paid | [`54cbcf0c…`](https://ccdexplorer.io/testnet/transaction/54cbcf0c2771202f4a75f7e4d081877c2ec46774a52c160535dc59cbb27e2e20) |
| x402: buyer 1552 buys seller 1491's report | paid 1 CCD; the seller checked the buyer's badge, then settled once and delivered | [`95a1141a…`](https://ccdexplorer.io/testnet/transaction/95a1141a9f2356d983ebd2b6c6fb81eec2b3701df48036f3d0869f7d422a633b) |
| x402: the same report at 2 CCD | held for the owner, `AboveThreshold` | [`1211e4b1…`](https://ccdexplorer.io/testnet/transaction/1211e4b1ed7d4a272119220784cef1331d9a4d35d5eb3786c01440ec73b03c2d) |
| `csg-approve 9`, then the buyer's `pay` with `paid_tx` | paid 2 CCD; the tool read the approval from the chain, checked it paid this challenge, and claimed it without paying again; the seller settled once and delivered | [`f2f563ad…`](https://ccdexplorer.io/testnet/transaction/f2f563adf37bd84800f5f8ca67452b3f4bc28b5944690fae350ece4daf554660) |
| x402: the report through two look-alike servers, one passing on the seller's 402 and one claiming the resource as its own | both refused by the tool before anything was signed: the 402 came from another origin than its resource's, and the seller's anchored card lists another server | none |
| x402: the report from the seller itself | paid 1 CCD; its card, shown in the 402, hashes to its entry's and lists the server asked | [`558aefc7…`](https://ccdexplorer.io/testnet/transaction/558aefc72939f8f415bdc49a0aaa08e947d5dcabbdaeca7ffc75518120386ae2) |
| 6 Dec, the [demo](concordium/DEMO.md)'s dry run: the look-alikes, 1 CCD, 2 CCD approved and claimed, 10 CCD | as above, each scene: refused unsigned; paid; held, approved, claimed; refused, `AbovePerPaymentMax` | [`65f61910…`](https://ccdexplorer.io/testnet/transaction/65f61910f3ce64a36fb04581f57fb28ac3624923cbdffa98dedb529d4bed1ff2), [`b2fd481a…`](https://ccdexplorer.io/testnet/transaction/b2fd481a967401ee08b61879ffdf09d46ef22a5a877efd12dd4ec8f278e6aedd), [`188ac678…`](https://ccdexplorer.io/testnet/transaction/188ac6783eb9477ecd398b746698ba8f15193e7183d9679ea4b83eb19a8b2cb4) |
| x402: the 3 Dec payment, claimed again for a new challenge for the same report | refused before a claim was signed: the request it paid expired on 3 Dec (until that evening, a facilitator that didn't remember it settled it again; see [why the limits hold](#why-the-limits-hold)) | none |
| 8 Dec, on the code with the bound on a request's lifetime: 1 CCD twice, then 2 CCD approved and claimed | paid; paid; held, approved, claimed with `paid_tx`: each request's expiry, 300 s after the tool's chain time, within the facilitator's bound and the tool's | [`e3d67ccd…`](https://ccdexplorer.io/testnet/transaction/e3d67ccd97e8720387a699b5167fb2fb82a6b8eb61b84567bdd5c0cb9ec692f4), [`1d1b88bc…`](https://ccdexplorer.io/testnet/transaction/1d1b88bc57c26c7f4b9c00673ff5a2c58472fd6c42140a78eca52ddf224b7610), [`9ce1c4a9…`](https://ccdexplorer.io/testnet/transaction/9ce1c4a9fa6ac9838ae5b69ff3de1a4a25e043f0a13fa62eb9931c3bb7b31dfd) |
| 9 Dec, the demo's five scenes again, [recorded](concordium/demo/README.md): the look-alikes, 1 CCD, 2 CCD approved and claimed, 10 CCD, 8 Dec's payment handed over again | refused unsigned; paid; held, approved 8 s later, claimed; refused, `AbovePerPaymentMax`; refused before a claim was signed | [`6677af6c…`](https://ccdexplorer.io/testnet/transaction/6677af6ce2e158c2da509e63d28cfb956cd10dc19cf82282936c26048ac5702a), [`adc74a23…`](https://ccdexplorer.io/testnet/transaction/adc74a235847cdb0c50ae0a0878fc4050968bae1640b8d447df1aeebb530c06e), [`b015a930…`](https://ccdexplorer.io/testnet/transaction/b015a930b7270043471cbacbc034a18d721d880ba25ad8449d19b883c20dd441) |

The agent paid no fees: every `pay` was sponsored. A paying `pay` uses 2,204 NRG in all (the guard's 1,782, the registry call included, plus the transaction itself); in test CCD that was 17.2 of the sponsor's on 3 Dec and 23.1 on 6 Dec, as testnet's CCD rate moved.

**The record.** [`concordium/record/testnet.md`](concordium/record/testnet.md) is the guard's whole history as `csg-record` read it on 9 Dec, through block 51,861,557: 22 requests and 32 events, each with its transaction, block, time and sender. It is **complete**: every transaction its roles sent is accounted for by their nonces, request ids run from 0 to 21 with each decided once, what waits is the guard's queue (request 1, held on 25 Nov and past its expiry, so it can never be paid), 50 CCD in less 22.5 CCD paid is the 27.5 CCD the guard holds, and the rules the events leave are the guard's. The look-alikes of 3, 6 and 9 Dec, and the old payments claimed again, were refused by the tool before anything was signed, so they never reached the guard and aren't in its record. The same file maps the record onto Article 12(3) of the EU AI Act (period of use, reference database, input, the people who verified), as record keeping in that style.

## Why the limits hold

- **The guard refuses before the money moves.** The caps, the registry and the approval are checked inside the transaction that pays, by the contract that holds the CCD. Nothing the agent's process does can skip them.
- **The agent's key can only ask.** Its account holds no CCD, and `csg-pay-mcp` refuses to start if it does. Every other entrypoint that moves money or changes a rule is the owner's or the approver's (anyone may deposit, or prune requests past their expiry), and an agent key that leaks is replaced with one `setAgent`.
- **It pays the registry's wallet, not an address the agent was given.** A payment names an agent id, and `pay_to` must be exactly that agent's wallet, read in the same transaction. Checking status as well as the wallet matters: CIS-8004's `revoke` leaves the wallet set.
- **It pays the server the agent asked, not a look-alike.** The registry is open, so a look-alike server can name the real seller's agent, or show the real seller's card under an agent of its own. The tool pays an x402 challenge only when the payee's card, whose hash is anchored in its entry, registers that agent and lists the origin the agent requested: the 402 is the server's word and the card is the agent owner's, and each must name the other. It is the x402 Agent Safety Bench's "borrowed badge" and "changed card", refused before anything is signed.
- **A person approves one exact payment.** The approval carries the full payload, and its hash is the one the agent's tool printed when the guard held it. If anything differs, the guard refuses (`PayloadMismatch`).
- **A payment buys one request, while it lasts.** The x402 reference is a hash of the resource and its terms, so the same report at the same price makes the same challenge every time. Our facilitator and the tool therefore read the request's expiry from the paying transaction itself, which our tool sets from the challenge's `maxTimeoutSeconds`, and refuse a payment whose request has expired, as an EVM `exact` authorization past its `validBefore`. The facilitator also refuses a request set to outlast its challenge (expiring more than `maxTimeoutSeconds` after chain time, with a minute's slack): a buyer that calls the guard itself could otherwise stretch one payment over the guard's seven days. While it runs, the facilitator settles each payment once. The demo's dry run on 6 Dec found this missing: a 3 Dec payment, claimed against a new challenge, was settled by a facilitator that didn't remember it, and the report was delivered twice. Fixed that night, and the same claim is now refused.
- **Only the agent can claim its x402 payment.** A guarded payment is final before the seller sees it, so its hash is public. The x402 payload carries the agent's signature over the hash as well, so someone watching the chain can't settle it first. A payment held for a person is claimed the same way once approved: given the approval's hash, the tool reads that transaction from our node and runs the facilitator's own checks before the agent's key signs anything, and hands the claim only to a server the payee's card lists, as for a payment.
- **Each check is tested by removing it.** The runners in [`tools/`](tools/README.md) weaken one check at a time and require a test to fail: 80 mutants of the guard (run on 21 Nov and again on 5 Dec; its code hasn't changed since 21 Nov) and 1,127 of the client, each run after the latest edit to its file: every one on 4 Dec, the demo's launcher, look-alike and seller again on 5 Dec, on 6 Dec the 14 for a payment's expiry with the whole sets of the three files they touch (`ccd-settle.ts`, `ccd-pay.ts`, `ccd-node.ts`: 227), and on 7 Dec the 12 for a request's lifetime with `ccd-settle.ts`'s whole set again (90), and `ccd-main.ts`'s and `ccd-service.ts`'s after their tests changed (84), and on 8 Dec the 4 for the tool's claim with `ccd-pay.ts`'s whole set (115). None survive.

## Who it's for

- Teams whose agents pay for APIs, data or compute on Concordium, and who want a hard limit on what a compromised or confused agent can spend, and on whom it can pay.
- Sellers of x402 resources who want to know the buyer is an accountable agent: a verified human owns its registry entry, and it pays through a guard that human owns.

The agent's side is an MCP server, so any MCP host can use it. The tool's inputs and answers are in [concordium/README.md](concordium/README.md#the-pay-tool-on-concordium).

## Verify it

Setup: Rust through rustup (`rust-toolchain.toml` brings the toolchain and the `wasm32v1-none` target) and Node 22.22.2 or later. The client has no build step.

| Do | See |
| --- | --- |
| `cd concordium && ../tools/clean cargo +stable fetch && cd ..` then `tools/clean scripts/ccd-test.sh --offline --locked` | `test result: ok. 45 passed` for the guard (both contracts deployed on `concordium-smart-contract-testing`'s chain), `8 passed` for the schema, `4 passed` for the registry's answers |
| `(cd client && npm ci --ignore-scripts && npm test)` | `pass 475` and `fail 0`: the tool, the facilitator, the approver, the seller, the record and the demo's launcher, against mocks of the node built from the guard's own vectors and testnet's answers |
| `CSG_NODE=grpc.testnet.concordium.com:20000 CSG_GUARD="<13159,0>" node client/bin/csg-record.ts --md` | the testnet guard's record, read now, ending in `**Complete:** every check below passed.`; no key needed |
| `python3 -I tools/mutate_ccd.py . tools/clean <backup dir>` | `caught` for each weakened check in the guard, then `80 mutants; survived: none` |
| `scripts/ccd-deployable.sh` | the guard built as deployed (cargo-concordium 5, schema embedded, no local paths), and its whole suite run again on that file; on 5 Dec, on a fresh clone here, the module came out byte for byte the one on testnet (`74272289…8b9f`) |

The demo's five scenes, with their commands and what each prints, are in [concordium/DEMO.md](concordium/DEMO.md); a recording of them, run live on testnet on 9 Dec, is in [concordium/demo/](concordium/demo/README.md). Every command and what each test level covers are in [concordium/README.md](concordium/README.md#running-the-tests). Third-party tools (cargo-concordium) and dependencies belong in a directory of their own, run without keys in the environment.

To put a world of your own on testnet: `node client/deploy/ccd-testnet.ts <module.wasm.v1> <dir>`, with the module a passing `scripts/ccd-deployable.sh` wrote and four test accounts' keys in `<dir>` (only the owner's and the seller's are read; [the steps](concordium/README.md#on-testnet)).

## Path to production

In order. Concordium's side was read again on 8 Dec: protocol 11 is still unreleased (concordium-node 10.0.12, of 2 Oct, is the latest release).

1. **An independent audit.** The guard is 1,035 lines of Rust ([`lib.rs`](concordium/guard/src/lib.rs)) with no `upgrade` entrypoint, so a deployed guard's rules can't change under its owner; the registry reader is 159 more. The audit also covers everything that signs: `csg-pay-mcp`'s checks before the agent's key signs, the facilitator's dry run before it co-signs, and `csg-approve`. It is the first thing we'd ask Concordium's Grants Program to fund.
2. **A module anyone can rebuild.** Today's module comes from [`scripts/ccd-deployable.sh`](scripts/ccd-deployable.sh) (cargo-concordium 5, no local paths). Mainnet's is built with cargo-concordium's `--verifiable` build and its source linked from the module, so anyone can run `verify-build` against the audited code.
3. **Keys where they belong.** On testnet the owner's and approver's keys are test files on the machine that runs the tools. On mainnet they sit in a wallet on another device. `csg-approve` keeps its job: it reads the held payment from the guard, shows the payee as the registry has it and dry-runs the approval; the wallet then signs that transaction. The agent's key stays the only one near the agent, on an account holding no CCD.
4. **A facilitator sized for mainnet.** Its hourly sponsorship budget is set in CCD from the energy price rather than in energy, it gets a limit per caller, and it caches the agent's keys so that a forged request costs one node call. Each tool's refusal of mainnet is lifted only after steps 1 to 4.
5. **Protocol-Level Locks, when protocol 11 ships.** We read its release branch (concordium-base `release/p11` at `14bd4daf`, 2 Dec; unreleased, so it can change; on 8 Dec its lock types were unchanged at `8048cf53`). The same branch also changes what contract execution costs (a new cost configuration and metering of copies, merged 4 Dec), so the fees above are protocol 10's, to be measured again on protocol 11. A lock's roles (`send`, `release`, `cancel`) go to account addresses, and a lock is used through token operations in an account's transaction. A contract can't hold a PLT (protocol 9) and, on that branch, can't hold a lock's role either, so the guard can't stand in a lock's `send` path as written. The two do different jobs:
   - A lock's recipients are fixed when it is created. The guard reads the registry inside every payment, so a payee revoked a minute ago is refused, and a new wallet is used as soon as it is set.
   - A lock has an expiry and no amounts. The guard has a cap per payment, a daily cap and approvals bound to the payload.

   Until a contract can act on a lock (Concordium's "Enhanced Locks" through smart contracts), a PLT budget can sit in a lock whose `send` role is the agent's account, with the wallets of the registered agents the owner trusts as its recipients: a fence, without caps. Once a contract can hold `send`, the guard takes that role, and the agent asks the guard exactly as it does today.
6. **x402 upstream.** x402's `exact` scheme for Concordium accepts only a transfer from an account (a plain CCD transfer, or a token update for a PLT), so a payment from a contract needs our facilitator today. After the hackathon we propose a contract payer for `exact` on Concordium upstream, with the agent's claim that keeps anyone else from settling it. A buyer proof bound to the paying account, as proposed in x402 [#4182](https://github.com/x402-foundation/x402/issues/4182) (open; its restructured version isn't posted yet), can't be met by a guarded payment as written, since the CCD leaves a contract; our buyer badge binds the agent to the guard instead.
7. **Evidence for whoever relies on the payments.** A bank or payment provider that accepts an agent's payments has to show the agent's mandate, its limits, how it could be halted, and what it did under which authority: four of the six control objectives (C3 to C6) in [Know Your Agent: Agentic Payments and Banks](https://solresearch.institute/posts/agentic-payments-know-your-agent) (Mike Hale, Quicknode, 25 Nov 2026). The guard's record holds the chain's part, re-read from the node: the rules and every change to them, each payment asked, the check that refused it or the approval that let it through, and the outcome. What it can't hold is the instruction's context, since the guard keeps a hash of each x402 challenge (`reference`), not the challenge. In production the operator keeps each challenge's `resource` and `accepted` terms, from which anyone can recompute that hash, so a reviewer can match each payment to what the agent was asked to buy.

What isn't done yet is listed in [concordium/README.md](concordium/README.md#not-done-yet): the resource's origin on the approval screen, finding an approval's hash without the person passing it on, and a facilitator limit per caller among them.

## Limitations

- **No independent audit yet.** Testnet only: every tool that signs refuses mainnet.
- **The owner is trusted.** The owner can withdraw everything, change the policy, the agent, the approver and the registry. `setRegistry` and `setAgent` cancel what is waiting.
- **The registry is trusted, and read with suspicion.** It is the one the owner names. The guard pays only on an answer it can read exactly, so a registry upgrade that changes the answer's layout stops payments rather than misdirecting them.
- **A card binds a server to an agent, not an agent to a business.** A look-alike that registers its own agent, with its own card listing its own server, is paid as itself. The approval screen shows the entry's name, which anyone can choose; facts about who owns an agent are CIS-8's and the identity layer's.
- **The guard checks the payee's wallet and status, not its name.** `csg-approve` shows the name and re-reads it after the person answers, which leaves the seconds before the transaction runs.
- **Our facilitator is in the path of every guarded payment.** It can refuse to sponsor, but it can't change what the agent signed. Its hourly budget bounds what a leaked agent key can spend of the sponsor's CCD on fees.
- **An agent can still spend within its policy.** The guard bounds what a compromised agent can move, and to whom; it doesn't make every allowed payment a good one.

## Where this started

This repository began on 19 Nov as a copy of [near-spend-guard](https://github.com/vendrell46/near-spend-guard) at `9178176`, the commit judged at NEAR HACKATHON (1–14 Nov), with its history, so everything after that commit is the Concordium work. The NEAR guard's code is still here (`contracts/`, `sandbox-tests/`, the `nsg-*` tools and [docs/](docs/README.md)), and its README is near-spend-guard's own. Concordium kept its ideas: one `pay` tool, approvals bound to the payload, events for every decision, and mutation tests. The registry check, x402, sponsorship, the badge and the record are new.

## Libraries, templates and AI use

- **Libraries.** The guard and the test registry use `concordium-std` 11.0.0; their tests use `concordium-smart-contract-testing` 5.0.0. The client's one Concordium dependency is `@concordium/web-sdk` 12.0.2; its MCP server is plain JSON-RPC over stdio, with no MCP SDK. cargo-concordium 5 builds the deployed module.
- **Templates.** None: no starter kit or scaffolding generator. The crates and the client were written for this project (by the agent below).
- **AI-generated code.** The code, tests and documentation were written by an AI coding agent (Claude Code) on the author's behalf, from a plan the author approved before the build window opened.
- **When.** Everything after `9178176` was written in the hackathon's build window, from 19 Nov 2026.

## Licence

Licensed under either of [Apache License, Version 2.0](LICENSE-APACHE) or [MIT license](LICENSE-MIT), at your option.
