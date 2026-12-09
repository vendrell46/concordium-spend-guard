# The demo, recorded on testnet (9 Dec)

[`demo-2026-12-09.mp4`](demo-2026-12-09.mp4): [DEMO.md](../DEMO.md)'s five scenes, run live on Concordium testnet on 9 Dec 2026 (46 seconds of commands, 02:06:04 to 02:06:50 UTC), in a video of 3 min 40 s (1920×1080, H.264, no sound). Captions follow DEMO.md's narration.

**What's on screen is the run's own output.** [`run-demo.sh`](run-demo.sh) ran each scene's commands through the launcher, with the roles as DEMO.md sets them up, and wrote every line each process printed with the time it printed it into [`capture/`](capture/). [`render.py`](render.py) draws those lines and nothing else: the commands are typed out at a steady speed, and any wait between two lines longer than 1.2 s is cut to 1.2 s (mostly waits for transactions to finalize). The left panel is the agent's terminal, where the person also approves; the right one merges terminals 1 to 3 (the facilitator, the seller, the two look-alikes), each line as that process printed it. Rendering the capture again gives the same file byte for byte (SHA-256 `f2fc7f80905b3648f1477fe97bfa595b42068c4ded1f2b9344a037c739697224`).

| Scene | Request | Outcome | Transaction |
| --- | --- | --- | --- |
| 1. Two look-alikes | none | refused by the tool before anything was signed; nothing reached the facilitator | none |
| 2. The seller at 1 CCD | 19 | paid on its own, verified, settled, delivered | [`6677af6c…`](https://ccdexplorer.io/testnet/transaction/6677af6ce2e158c2da509e63d28cfb956cd10dc19cf82282936c26048ac5702a) |
| 3. The seller at 2 CCD | 20 | held (`AboveThreshold`), approved 8 s later, claimed with `paid_tx`, delivered | [`74826698…`](https://ccdexplorer.io/testnet/transaction/7482669809a332c9ae6b1bcc6b5c574f7d2568cbca0aba72b743b0dd8136364e), approval [`adc74a23…`](https://ccdexplorer.io/testnet/transaction/adc74a235847cdb0c50ae0a0878fc4050968bae1640b8d447df1aeebb530c06e) |
| 4. The seller at 10 CCD | 21 | refused on chain, `AbovePerPaymentMax` | [`b015a930…`](https://ccdexplorer.io/testnet/transaction/b015a930b7270043471cbacbc034a18d721d880ba25ad8449d19b883c20dd441) |
| 4. 8 Dec's payment (request 16) handed over again | none | refused before a claim was signed: the request it paid expired on 8 Dec | none |
| 5. The record | | complete, requests 0 to 21 | |

The record read after the run is [`../record/testnet.md`](../record/testnet.md).

**To make it again**, from the repository's root, with the roles of [DEMO.md](../DEMO.md#before-recording-off-camera) and ports 8402 to 8405 free:

```bash
npm ci --ignore-scripts --prefix client
concordium/demo/run-demo.sh "$ROLES" /tmp/capture
python3 -I concordium/demo/render.py /tmp/capture demo.mp4
```

A run pays 3 CCD from the guard. `render.py`'s captions name this run's request numbers, so edit `CAPTIONS` for another run. `run-demo.sh` is the script that made this capture, tidied since: it takes the roles and the capture folder as arguments instead of this machine's paths, and stops the servers if a step fails. The tidied script hasn't been run again (each run spends test CCD and adds requests to the record).

The recording was made by Claude Code, the AI coding agent that built this repository, on Carlos Vendrell Felici's behalf (Zealynx Security).
