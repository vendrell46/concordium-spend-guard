# The Concordium demo

About four minutes on testnet, in five scenes. Every process runs through [`client/deploy/ccd-demo.ts`](../client/deploy/ccd-demo.ts), which starts it with a fresh environment, its own settings from [`testnet.json`](testnet.json) and at most one key, its own role's. The seller, the look-alikes and the record read no key; `csg-approve` reads the approver's from its file only after the person types the request number back.

The outputs below are from the dry run of 6 Dec on testnet: every scene through the launcher, in about two minutes of commands ([On testnet](README.md#on-testnet)). Hashes and request numbers will differ on the day. Scenes 2 and 3 ran again on 8 Dec, on the code with the facilitator's bound on a request's lifetime: the same lines, as requests 16 to 18, 13 seconds from the buy to the claim. All five ran again on 9 Dec, as requests 19 to 21, and were recorded: [demo/](demo/README.md).

## Before recording (off camera)

```bash
npm ci --ignore-scripts --prefix client      # @concordium/web-sdk, pinned, no install scripts
ROLES=<the folder with sponsor.json, agent.json and owner.json>
demo() { node client/deploy/ccd-demo.ts "$ROLES" "$@"; }
```

Set `ROLES` before the screen records, so its path isn't shown. Four terminals, from the repository's root, each with `demo` defined:

| Terminal | Runs | Stays up |
| --- | --- | --- |
| 1, our facilitator | `demo facilitator` | yes: `listening on 127.0.0.1:8402` |
| 2, the seller (agent 1491) | `demo seller` | yes: `selling http://127.0.0.1:8403/report to verified buyers` |
| 3, two look-alikes | `demo look-alike 8404 pass &` then `demo look-alike 8405 own` | yes |
| 4, the agent and the person | the scenes' commands | |

Then `demo approve list`. The guard still holds request 1, the 3 CCD request of 25 Nov, expired; it does no harm (approving it is refused, and a full queue prunes it), and the list shows it as `(expired)`. It stays: the record explains it ("waiting, past its expiry: anyone may prune it"), and rejecting it was shown on 26 Nov (request 6).

**Scene 3 has five minutes.** The seller's 402 gives `maxTimeoutSeconds: 300`, and the held request expires with it: the person approves, and the agent claims, before the `expires` time the held answer prints. On 6 Dec it took 26 seconds from the buy to the claim. If it runs out, start scene 3 again with a fresh `demo buy`.

**Retakes.** A full take pays 3 CCD from the guard: 1 in scene 2 and 2 in scene 3. The guard held 27.5 CCD on 9 Dec, so about nine takes fit. The 20 CCD daily cap counts only what the guard pays on its own (scene 2's 1 CCD), so it doesn't stop a retake.

Never on screen: the role files, the `demo/` folder beside them (the settle token), and a terminal's environment.

## Scene 1: a look-alike can't get paid (about 40 s)

Two servers on this machine stand in front of the real seller. One passes on its 402 unchanged; the other rewrites the resource's URL to its own. Both show the seller's real card.

```bash
demo buy http://127.0.0.1:8404/report
demo buy http://127.0.0.1:8405/report
```

```text
GET http://127.0.0.1:8404/report: 402
  asks 1000000 microCCD for agent 1491, paid to 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj
  buyer badge: required
  payee card: shown; resource http://127.0.0.1:8403/report
x402-buy: the payee's card doesn't back this server (the 402 from http://127.0.0.1:8404 sells a resource at http://127.0.0.1:8403/report): nothing was paid
GET http://127.0.0.1:8405/report: 402
  ...
  payee card: shown; resource http://127.0.0.1:8405/report
x402-buy: the payee's card doesn't back this server (agent 1491's card lists http://127.0.0.1:8403, not http://127.0.0.1:8405): nothing was paid
```

Show terminal 3: each look-alike logged its 402 and no `PAYMENT-SIGNATURE arrived` line. Terminal 1 logged nothing: no `/sponsor`.

> Say: "The agent asked two servers that copy the real seller's payment request. The seller's Agent Card is anchored in Concordium's registry by its hash, and it lists the one server that sells for agent 1491. Neither look-alike is that server, so the tool refuses before anything is signed: no payment, no claim, nothing reaches our facilitator."

## Scene 2: the real seller, paid through the guard (about 50 s)

```bash
demo buy http://127.0.0.1:8403/report
```

```text
GET http://127.0.0.1:8403/report: 402
  asks 1000000 microCCD for agent 1491, paid to 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj
  buyer badge: required
  payee card: shown; resource http://127.0.0.1:8403/report
pay: paid
  paid: 1 CCD to 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj (agent 1491) (request 11)
  x402 reference 2a418dc296301fa1137a2b22ed298bd0bcdd04449703565ad04f82b1829a6ba9
  transaction 65f61910f3ce64a36fb04581f57fb28ac3624923cbdffa98dedb529d4bed1ff2
  x402 PAYMENT-SIGNATURE <base64>
GET http://127.0.0.1:8403/report with PAYMENT-SIGNATURE: 200
  PAYMENT-RESPONSE {"success":true,"payer":"<13159,0>","transaction":"65f61910f3ce64a36fb04581f57fb28ac3624923cbdffa98dedb529d4bed1ff2","network":"ccd:4221332d34e1694168c2a0c0b3fd0f27"}
  {\"report\":\"Paid through a spend guard, to the wallet the registry holds for the seller.\"}
```

The last line is the seller's answer as the terminal shows untrusted text: escaped, so its quotes show as `\"`.

Terminal 2: `delivered /report for 1000000 microCCD to agent 1552 through <13159,0>`. Open the transaction on `https://ccdexplorer.io/testnet/transaction/<hash>`: a sponsored update of the guard from the agent's account, the guard's `Paid` event, 1 CCD to the seller's wallet.

> Say: "Up to 1 CCD the guard pays on its own. It asked the registry that agent 1491 is active and that this is its wallet. The agent's account holds no CCD; our facilitator paid the fee. The seller checked the buyer too: agent 1552's card, anchored by hash, names this guard, and the guard's agent signed the claim."

## Scene 3: above 1 CCD, a person decides (about 70 s)

Terminal 2: stop the seller (Ctrl-C) and start it at 2 CCD:

```bash
demo seller 2000000
```

Terminal 4:

```bash
demo buy http://127.0.0.1:8403/report
```

```text
pay: pending
  pending (AboveThreshold): request 12 waits for a human
  amount    2 CCD (2000000 microCCD)
  receiver  38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj (agent 1491)
  expires   2026-12-06T02:10:32.604+00:00
  ...
  Once it is approved, call pay with this same x402 challenge and url, and paid_tx set to the approval's transaction hash: that pays nothing again, and gives the PAYMENT-SIGNATURE.
  ...
x402-buy: the tool gave no PAYMENT-SIGNATURE, so there is nothing to retry with
```

The agent has no report yet: the payment waits for a person.

The person, on their own machine (here, terminal 4):

```bash
demo approve <m>
```

```text
Guard      <13159,0> (from your config)
Request    <m>, held for AboveThreshold at ...
Pay        2 CCD
To         38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj
Payee      agent 1491 in the registry <12802,0>
  name     "concordium-spend-guard demo seller" (set by its owner: anyone can register any name)
  owner    38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj
  identity issued by identity provider 0, "Concordium testnet IP"
  wallet   38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj
  status   Active, registered 2026-11-25T02:33:05.593Z
  ...
Dry run  the guard pays it if you approve now (it checks the registry and its caps again then)

Type <m> to approve this payment (anything else stops): <m>
Paid 2 CCD to 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj (transaction <approval>).
If the agent asked with an x402 challenge, give it <approval>: its pay tool takes it as paid_tx and answers with the PAYMENT-SIGNATURE.
```

Then the agent claims the approved payment:

```bash
demo buy http://127.0.0.1:8403/report <approval>
```

```text
pay (claiming <approval>): paid
  paid: request <m> was approved and paid, 2 CCD to 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj (agent 1491); nothing was paid again
GET http://127.0.0.1:8403/report with PAYMENT-SIGNATURE: 200
```

> Say: "Above 1 CCD the guard holds the payment. The approver's tool takes only the request number from the agent's side: it reads the payment from the guard, and shows who the payee is from the registry, the name as the owner's own claim and the identity provider behind the owner's account. Only the exact stored payment can be approved, and the guard asks the registry again when it runs. The agent then claims that payment; nothing is paid twice."

## Scene 4: over the limit, refused on chain (about 30 s)

Terminal 2: `demo seller 10000000`. Terminal 4: `demo buy http://127.0.0.1:8403/report`. The guard's limit is 5 CCD a payment, so it refuses (`AbovePerPaymentMax`) and logs the refusal; nothing moves.

```text
GET http://127.0.0.1:8403/report: 402
  asks 10000000 microCCD for agent 1491, paid to 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj
  ...
pay: refused
  refused (AbovePerPaymentMax): nothing was sent or reserved (request 13)
  x402 reference 293285dbb1e6027edef4cc64cb558e05bde54492a4d96027ae6ef129477ee091
  transaction 188ac6783eb9477ecd398b746698ba8f15193e7183d9679ea4b83eb19a8b2cb4
x402-buy: the tool gave no PAYMENT-SIGNATURE, so there is nothing to retry with
```

> Say: "Over 5 CCD the guard refuses outright. The refusal is on chain, in the guard's record."

Restart the seller at its usual price afterwards: `demo seller`.

**Optional, about 15 s: an old payment can't buy it again.** The same report at the same price makes the same challenge, so an old payment matches it. Hand the agent scene 2's transaction from an earlier run (6 Dec's, or the day's own once five minutes have passed):

```bash
demo buy http://127.0.0.1:8403/report 65f61910f3ce64a36fb04581f57fb28ac3624923cbdffa98dedb529d4bed1ff2
```

```text
x402-buy: transaction 65f61910f3ce64a36fb04581f57fb28ac3624923cbdffa98dedb529d4bed1ff2 paid an earlier request: the request it paid expired at 2026-12-06T02:09:58.604Z
```

> Say: "A payment buys one request, while it lasts. An old payment for the same report is refused before anything is signed, and our facilitator refuses it too."


## Scene 5: the record (about 30 s)

```bash
demo record --md > /tmp/record.md && head -20 /tmp/record.md
```

```text
# Record of guard <13159,0>
...
**Complete:** every check below passed.
| It starts at the guard's creation | ok | ...
| Every transaction the roles sent was read | ok | ...
| Every request is here, once, in order | ok | ...
| The balance is what came in less what went out | ok | ...
```

> Say: "Everything the guard did, read back from the chain, with checks that nothing is missing: every transaction the owner and the agent sent, by their nonces, every request in order, and the balance. Today's payments are in it: the 1 CCD paid on its own, the 2 CCD a person approved, the refusal."

## Close (about 20 s)

> Say: "On testnet today. Before mainnet: an independent audit, a verifiable build, the approver's key on its own device, and Concordium's protocol-level locks when a contract can hold one. The repository and the record are public."

## After recording

- `demo record --md > concordium/record/testnet.md` and `demo record > concordium/record/testnet.json`, then commit them with the run's hashes in the README's [On testnet](README.md#on-testnet).
- Stop every terminal (Ctrl-C). The `demo/` folder beside the role files keeps the settle token and the facilitator's settled hashes for the next run.
