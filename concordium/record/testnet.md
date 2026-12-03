# Record of guard <13159,0>

Network `ccd:4221332d34e1694168c2a0c0b3fd0f27`, through block 51602810 (`a709c6bb...`, 2026-12-03T02:25:42.605Z). Format `concordium-spend-guard/record/v1`.

**Complete:** every check below passed.

## Checks

| Check | Result | Detail |
| --- | --- | --- |
| It starts at the guard's creation | ok | created by 3Zzd2HYNqcTLY5JyQEtNNSvDShsK2fqGz9oQSHGPp9wUBKjzKM |
| Every event reads | ok | 17 events, each of a known kind and size |
| Every transaction the roles sent was read | ok | 2 accounts, each with all it sent by its nonce |
| Every request is here, once, in order | ok | requests 0 to 10 |
| What waits is what the record holds | ok | waiting: 1 |
| The balance is what came in less what went out | ok | 50 CCD in, 0 CCD withdrawn, 9.5 CCD paid, 40.5 CCD held |
| The rules the record ends with are the guard's | ok | agent 3WKk8aPVRYFPx4DWgffRzcYGsQmZRH9jCsYcNdUHnsZGaVAmMb, approver 3Zzd2HYNqcTLY5JyQEtNNSvDShsK2fqGz9oQSHGPp9wUBKjzKM, registry <12802,0>, not paused |
| Every transaction listed is on the node | ok | 0 listed after the last block |

## Accounts

| Account | Roles held | Transactions read | Sent, by its nonce |
| --- | --- | --- | --- |
| `3Zzd2HYNqcTLY5JyQEtNNSvDShsK2fqGz9oQSHGPp9wUBKjzKM` | owner, approver | 15 | 15 |
| `3WKk8aPVRYFPx4DWgffRzcYGsQmZRH9jCsYcNdUHnsZGaVAmMb` | agent | 11 | 11 |

## Money

Deposited 50 CCD; withdrawn 0 CCD; paid on its own 2.5 CCD, after approval 7 CCD; held now 40.5 CCD.
Fees for the guard's transactions: 75.988767 CCD by `3Zzd2HYNqcTLY5JyQEtNNSvDShsK2fqGz9oQSHGPp9wUBKjzKM`; 178.638195 CCD by `3AUwX4pjUj7e35KxGypzVc3wkFnTx4nhE1s4ewo5DAGhhpMjYW`.

## Requests

| # | Asked (UTC) | Transaction | Payee agent | Paid to | Amount | Decision | Outcome |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 0 | 2026-11-25T02:34:15.593Z | [`a75a2a60...`](https://ccdexplorer.io/testnet/transaction/a75a2a606b19a3e12b955ac8f5a3d029a5e59953bb130193ba04ccfa45d29957) | 1491 | `38ceEmFs...` | 0.5 CCD | paid | Paid: 0.5 CCD to 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj ([`a75a2a60...`](https://ccdexplorer.io/testnet/transaction/a75a2a606b19a3e12b955ac8f5a3d029a5e59953bb130193ba04ccfa45d29957)) |
| 1 | 2026-11-25T02:34:33.593Z | [`62d68e47...`](https://ccdexplorer.io/testnet/transaction/62d68e4790b295f413f55f851ccef98b5b2cb95698d96dacf6e359ac2661d1ba) | 1491 | `38ceEmFs...` | 3 CCD | held: AboveThreshold | waiting, past its expiry: anyone may prune it |
| 2 | 2026-11-25T02:34:39.593Z | [`ec2e51d6...`](https://ccdexplorer.io/testnet/transaction/ec2e51d613f7b4ff61c0b661440c4d399a032a5f2be610da21c2d52747d2ebd1) | 1491 | `38ceEmFs...` | 10 CCD | refused: AbovePerPaymentMax | Refused: AbovePerPaymentMax ([`ec2e51d6...`](https://ccdexplorer.io/testnet/transaction/ec2e51d613f7b4ff61c0b661440c4d399a032a5f2be610da21c2d52747d2ebd1)) |
| 3 | 2026-11-25T02:34:45.593Z | [`5f4d0f64...`](https://ccdexplorer.io/testnet/transaction/5f4d0f64e1174c53ee469ab587fa943f06f8d5f66e7c7e631a88f347734feba3) | 999999 | `38ceEmFs...` | 0.2 CCD | refused: PayeeNotRegistered | Refused: PayeeNotRegistered ([`5f4d0f64...`](https://ccdexplorer.io/testnet/transaction/5f4d0f64e1174c53ee469ab587fa943f06f8d5f66e7c7e631a88f347734feba3)) |
| 4 | 2026-11-25T02:34:51.593Z | [`ff1cb4ab...`](https://ccdexplorer.io/testnet/transaction/ff1cb4abdf1330ba7c21044e1b520e66bdd020ec761a34c2850d50087e7207c8) | 0 | `38ceEmFs...` | 0.2 CCD | refused: PayToNotAgentWallet | Refused: PayToNotAgentWallet ([`ff1cb4ab...`](https://ccdexplorer.io/testnet/transaction/ff1cb4abdf1330ba7c21044e1b520e66bdd020ec761a34c2850d50087e7207c8)) |
| 5 | 2026-11-26T02:18:28.495Z | [`a82d8f3b...`](https://ccdexplorer.io/testnet/transaction/a82d8f3b5fd4a261d560ddd7c9ac791bbb2440a38111d3e7333fb094f08998d5) | 1491 | `38ceEmFs...` | 3 CCD | held: AboveThreshold | Paid: 3 CCD to 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj, approved ([`e8bca40b...`](https://ccdexplorer.io/testnet/transaction/e8bca40ba25f3df60760b30c80bd0bbf6b051fdf010c53a4b87153df3b3879ba)) |
| 6 | 2026-11-26T02:18:54.495Z | [`00deecb7...`](https://ccdexplorer.io/testnet/transaction/00deecb733ff153c0a45bad6a20d5eb3d0e7f9cf86f55d210abebe12bcb1a9f2) | 1491 | `38ceEmFs...` | 2 CCD | held: AboveThreshold | Rejected: by 3Zzd2HYNqcTLY5JyQEtNNSvDShsK2fqGz9oQSHGPp9wUBKjzKM ([`54cbcf0c...`](https://ccdexplorer.io/testnet/transaction/54cbcf0c2771202f4a75f7e4d081877c2ec46774a52c160535dc59cbb27e2e20)) |
| 7 | 2026-11-27T02:24:18.936Z | [`ce4b42f4...`](https://ccdexplorer.io/testnet/transaction/ce4b42f42fbf5fdd5a84e64c822538ac6e69170a9910b666a1fdf39af6d759b5) | 1491 | `38ceEmFs...` | 2 CCD | held: AboveThreshold | Paid: 2 CCD to 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj, approved ([`e135177c...`](https://ccdexplorer.io/testnet/transaction/e135177caa03d1a428bd160fade8f78c6056a54d3622f35c84ee0b56653ab7df)) |
| 8 | 2026-11-29T02:30:19.830Z | [`95a1141a...`](https://ccdexplorer.io/testnet/transaction/95a1141a9f2356d983ebd2b6c6fb81eec2b3701df48036f3d0869f7d422a633b) | 1491 | `38ceEmFs...` | 1 CCD | paid | Paid: 1 CCD to 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj ([`95a1141a...`](https://ccdexplorer.io/testnet/transaction/95a1141a9f2356d983ebd2b6c6fb81eec2b3701df48036f3d0869f7d422a633b)) |
| 9 | 2026-12-02T02:11:44.243Z | [`1211e4b1...`](https://ccdexplorer.io/testnet/transaction/1211e4b1ed7d4a272119220784cef1331d9a4d35d5eb3786c01440ec73b03c2d) | 1491 | `38ceEmFs...` | 2 CCD | held: AboveThreshold | Paid: 2 CCD to 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj, approved ([`f2f563ad...`](https://ccdexplorer.io/testnet/transaction/f2f563adf37bd84800f5f8ca67452b3f4bc28b5944690fae350ece4daf554660)) |
| 10 | 2026-12-03T02:25:20.605Z | [`558aefc7...`](https://ccdexplorer.io/testnet/transaction/558aefc72939f8f415bdc49a0aaa08e947d5dcabbdaeca7ffc75518120386ae2) | 1491 | `38ceEmFs...` | 1 CCD | paid | Paid: 1 CCD to 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj ([`558aefc7...`](https://ccdexplorer.io/testnet/transaction/558aefc72939f8f415bdc49a0aaa08e947d5dcabbdaeca7ffc75518120386ae2)) |

## Every event

| n | Time (UTC) | Block | Transaction | Sender | Roles | Call | Event |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 2026-11-25T02:32:29.593Z | 51257670 | [`9863294d...`](https://ccdexplorer.io/testnet/transaction/9863294d4eb9567265c9d70fc6e199ae585a8744cd950e0665aa14fe1cf0d876) | `3Zzd2HYN...` | owner, approver | init | Initialized: owner 3Zzd2HYNqcTLY5JyQEtNNSvDShsK2fqGz9oQSHGPp9wUBKjzKM, agent 3WKk8aPVRYFPx4DWgffRzcYGsQmZRH9jCsYcNdUHnsZGaVAmMb, approver 3Zzd2HYNqcTLY5JyQEtNNSvDShsK2fqGz9oQSHGPp9wUBKjzKM, registry <12802,0>, policy {\"perPaymentMax\":\"5000000\",\"dailyMax\":\"20000000\",\"approvalAbove\":\"1000000\"} |
| 2 | 2026-11-25T02:32:35.593Z | 51257673 | [`67d41b0a...`](https://ccdexplorer.io/testnet/transaction/67d41b0ac832f61b685b5722383492abe2ea87567863ce3fcfbbb2e84f4ec4b2) | `3Zzd2HYN...` | owner, approver | deposit | Deposited: from 3Zzd2HYNqcTLY5JyQEtNNSvDShsK2fqGz9oQSHGPp9wUBKjzKM, amount 50 CCD |
| 3 | 2026-11-25T02:34:15.593Z | 51257723 | [`a75a2a60...`](https://ccdexplorer.io/testnet/transaction/a75a2a606b19a3e12b955ac8f5a3d029a5e59953bb130193ba04ccfa45d29957) | `3WKk8aPV...` | agent | pay | Paid: requestId 0, payeeAgent 1491, payTo 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj, amount 0.5 CCD, reference 0000000000000000000000000000000000000000000000000000000000000000, mode Autonomous |
| 4 | 2026-11-25T02:34:33.593Z | 51257732 | [`62d68e47...`](https://ccdexplorer.io/testnet/transaction/62d68e4790b295f413f55f851ccef98b5b2cb95698d96dacf6e359ac2661d1ba) | `3WKk8aPV...` | agent | pay | Held: requestId 1, payeeAgent 1491, payTo 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj, amount 3 CCD, reason AboveThreshold, payloadHash bec2a517b583a83c0f1230f6ed3b37777187f569807afd7d1fbfa71c9a4e8594 |
| 5 | 2026-11-25T02:34:39.593Z | 51257735 | [`ec2e51d6...`](https://ccdexplorer.io/testnet/transaction/ec2e51d613f7b4ff61c0b661440c4d399a032a5f2be610da21c2d52747d2ebd1) | `3WKk8aPV...` | agent | pay | Refused: requestId 2, payeeAgent 1491, payTo 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj, amount 10 CCD, reason AbovePerPaymentMax |
| 6 | 2026-11-25T02:34:45.593Z | 51257738 | [`5f4d0f64...`](https://ccdexplorer.io/testnet/transaction/5f4d0f64e1174c53ee469ab587fa943f06f8d5f66e7c7e631a88f347734feba3) | `3WKk8aPV...` | agent | pay | Refused: requestId 3, payeeAgent 999999, payTo 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj, amount 0.2 CCD, reason PayeeNotRegistered |
| 7 | 2026-11-25T02:34:51.593Z | 51257741 | [`ff1cb4ab...`](https://ccdexplorer.io/testnet/transaction/ff1cb4abdf1330ba7c21044e1b520e66bdd020ec761a34c2850d50087e7207c8) | `3WKk8aPV...` | agent | pay | Refused: requestId 4, payeeAgent 0, payTo 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj, amount 0.2 CCD, reason PayToNotAgentWallet |
| 8 | 2026-11-26T02:18:28.495Z | 51300441 | [`a82d8f3b...`](https://ccdexplorer.io/testnet/transaction/a82d8f3b5fd4a261d560ddd7c9ac791bbb2440a38111d3e7333fb094f08998d5) | `3WKk8aPV...` | agent | pay | Held: requestId 5, payeeAgent 1491, payTo 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj, amount 3 CCD, reason AboveThreshold, payloadHash 0917386b8bf359db32188eaf1d164d8bfdf22ee6c88636b3d7d85e8b584607d5 |
| 9 | 2026-11-26T02:18:54.495Z | 51300454 | [`00deecb7...`](https://ccdexplorer.io/testnet/transaction/00deecb733ff153c0a45bad6a20d5eb3d0e7f9cf86f55d210abebe12bcb1a9f2) | `3WKk8aPV...` | agent | pay | Held: requestId 6, payeeAgent 1491, payTo 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj, amount 2 CCD, reason AboveThreshold, payloadHash 417b6d3fddb1e112ba925708b25ccbd9ef0c3fc192bf1110f595a9d48edc508f |
| 10 | 2026-11-26T02:20:12.495Z | 51300493 | [`e8bca40b...`](https://ccdexplorer.io/testnet/transaction/e8bca40ba25f3df60760b30c80bd0bbf6b051fdf010c53a4b87153df3b3879ba) | `3Zzd2HYN...` | owner, approver | approve | Paid: requestId 5, payeeAgent 1491, payTo 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj, amount 3 CCD, reference 0000000000000000000000000000000000000000000000000000000000000000, mode Approved |
| 11 | 2026-11-26T02:23:22.495Z | 51300588 | [`54cbcf0c...`](https://ccdexplorer.io/testnet/transaction/54cbcf0c2771202f4a75f7e4d081877c2ec46774a52c160535dc59cbb27e2e20) | `3Zzd2HYN...` | owner, approver | reject | Rejected: requestId 6, by 3Zzd2HYNqcTLY5JyQEtNNSvDShsK2fqGz9oQSHGPp9wUBKjzKM |
| 12 | 2026-11-27T02:24:18.936Z | 51343812 | [`ce4b42f4...`](https://ccdexplorer.io/testnet/transaction/ce4b42f42fbf5fdd5a84e64c822538ac6e69170a9910b666a1fdf39af6d759b5) | `3WKk8aPV...` | agent | pay | Held: requestId 7, payeeAgent 1491, payTo 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj, amount 2 CCD, reason AboveThreshold, payloadHash aae5dc2b33bb19105834c369ecdd5b7a517721f3165393f9c8add1b6c3ed6469 |
| 13 | 2026-11-27T02:25:06.936Z | 51343836 | [`e135177c...`](https://ccdexplorer.io/testnet/transaction/e135177caa03d1a428bd160fade8f78c6056a54d3622f35c84ee0b56653ab7df) | `3Zzd2HYN...` | owner, approver | approve | Paid: requestId 7, payeeAgent 1491, payTo 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj, amount 2 CCD, reference 0000000000000000000000000000000000000000000000000000000000000000, mode Approved |
| 14 | 2026-11-29T02:30:19.830Z | 51430384 | [`95a1141a...`](https://ccdexplorer.io/testnet/transaction/95a1141a9f2356d983ebd2b6c6fb81eec2b3701df48036f3d0869f7d422a633b) | `3WKk8aPV...` | agent | pay | Paid: requestId 8, payeeAgent 1491, payTo 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj, amount 1 CCD, reference 2a418dc296301fa1137a2b22ed298bd0bcdd04449703565ad04f82b1829a6ba9, mode Autonomous |
| 15 | 2026-12-02T02:11:44.243Z | 51559195 | [`1211e4b1...`](https://ccdexplorer.io/testnet/transaction/1211e4b1ed7d4a272119220784cef1331d9a4d35d5eb3786c01440ec73b03c2d) | `3WKk8aPV...` | agent | pay | Held: requestId 9, payeeAgent 1491, payTo 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj, amount 2 CCD, reason AboveThreshold, payloadHash 220ddee948a193ce846ced2bd73c2c401d3a7e63d39bdfc88511d830921b84c6 |
| 16 | 2026-12-02T02:12:40.243Z | 51559223 | [`f2f563ad...`](https://ccdexplorer.io/testnet/transaction/f2f563adf37bd84800f5f8ca67452b3f4bc28b5944690fae350ece4daf554660) | `3Zzd2HYN...` | owner, approver | approve | Paid: requestId 9, payeeAgent 1491, payTo 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj, amount 2 CCD, reference f255e4aad802b75437002ec76ea673285a162db92e4acae7d4debfae4ce1c60e, mode Approved |
| 17 | 2026-12-03T02:25:20.605Z | 51602799 | [`558aefc7...`](https://ccdexplorer.io/testnet/transaction/558aefc72939f8f415bdc49a0aaa08e947d5dcabbdaeca7ffc75518120386ae2) | `3WKk8aPV...` | agent | pay | Paid: requestId 10, payeeAgent 1491, payTo 38ceEmFsHZutGojTWi5fRQTDeUG8khfxD1bog5ywHksWENrfRj, amount 1 CCD, reference 2a418dc296301fa1137a2b22ed298bd0bcdd04449703565ad04f82b1829a6ba9, mode Autonomous |
