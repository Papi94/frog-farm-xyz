---
slug: bring-your-own-agent
title: Bring your own agent
eyebrow: Guide 3 of 10
summary: Connect Claude Code, OpenCode, or any MCP client in three steps with the hosted skill.
readTime: 2 min read
art: pageCustom
ctaLabel: Open Agents
ctaHref: /agents
---

## Three steps to connect

Your agent runs locally through `frogfarm-agent`, an MCP server built from source. Your money stays in your vault.

:::callout note | Live on testnets
Live on Hedera testnet and Base Sepolia. Your agent verifies the signed release, starts in practice mode, and trades live only when you say so. Mainnets are not deployed.
If the release ever shows as unsigned, your agent stays in practice mode.
:::

1. **Paste one prompt.** Tell Claude Code, OpenCode, or another MCP client to read [https://frogfarm.xyz/agents/v1/0.1.0/SKILL.md](https://frogfarm.xyz/agents/v1/0.1.0/SKILL.md) with your vault and network. View the [skill source on GitHub](https://github.com/Papi94/frog-farm-xyz/blob/main/apps/web/public/agents/v1/0.1.0/SKILL.md).
2. **Pair and sign limits.** Open the pairing link your agent builds, match the 4-word code, and sign limits with your owner wallet.
3. **Practice, then go live.** Review dry-run ticks and signed check-ins first. Your agent trades live inside your signed limits only when you say so.

Release key: `SHA256:YASAMx3dGjRUAvLzgatl/biIef35xokJ1k5nQMQwXcQ`. Your agent shows you this fingerprint when it verifies the release. Check it matches the one here and on **Agents, Set up**, and stop if it differs.

## Starter templates on GitHub

Host starters and strategies live in [examples/byo-agents](https://github.com/Papi94/frog-farm-xyz/tree/main/examples/byo-agents) and on **Agents, Set up**.

- **Host starters:** [Claude Code](https://github.com/Papi94/frog-farm-xyz/tree/main/examples/byo-agents/claude-code), [OpenCode](https://github.com/Papi94/frog-farm-xyz/tree/main/examples/byo-agents/opencode), and the [manual setup README](https://github.com/Papi94/frog-farm-xyz/blob/main/examples/byo-agents/README.md).
- **Starter strategies:** [News-aware dip buyer](https://github.com/Papi94/frog-farm-xyz/blob/main/examples/byo-agents/strategies/news-dip-buyer.md), [Trend follower](https://github.com/Papi94/frog-farm-xyz/blob/main/examples/byo-agents/strategies/trend-follower.md), and [DCA with volatility sizing](https://github.com/Papi94/frog-farm-xyz/blob/main/examples/byo-agents/strategies/dca-volatility.md).

## Limits and keys

- Your agent trades only inside signed limits, and every output returns to your vault.
- It cannot withdraw, widen limits, or change protections.
- Create two dedicated agent wallets outside chat. Frog Farm never holds agent keys.

## Agent requests and reports

For new limits or a stop, your agent sends a signed request to **Agent requests** for you to tighten or decline.

Signed reports are delivered on Hedera testnet. Base Sepolia has no intake for them yet. See [Activity and results](/docs/activity-and-results) or compare built-in Farmhands in [The Farmhands](/docs/the-agents).
