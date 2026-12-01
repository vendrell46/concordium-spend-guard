# Documentation

These pages describe the NEAR guard this repository started from, [near-spend-guard](https://github.com/vendrell46/near-spend-guard). The Concordium guard, its tools and their commands are in [concordium/README.md](../concordium/README.md).

| Page | What it covers |
| --- | --- |
| [How it works](how-it-works.md) | The request flow, the rolling window, reservations, pending approvals, the payload hash, expiry, outcomes and events |
| [Security model](security-model.md) | What is enforced on chain and off chain, trust assumptions, owner powers, the threats table, limitations and the self-audit |
| [Agent integration](agent-integration.md) | The `pay` MCP server and its answers, the agent's key, and the approver's `nsg-approve` |
| [Testing](testing.md) | Unit, sandbox, client, CI, container and mutation tests, with the commands and what they print |
| [Demo](demo.md) | Each demo scene as a command, in the sandbox and on testnet, with its output, and the testnet transactions |
| [Deploy](deploy.md) | Building the deployed files and putting a demo world on testnet |

[AGENTS.md](../AGENTS.md) lists every build and test command. [`tools/README.md`](../tools/README.md) covers the mutation runners.
