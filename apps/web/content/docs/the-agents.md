---
slug: the-agents
title: The Farmhands
eyebrow: Guide 4 of 10
summary: How Weathervane, Trench Digger, Blue Chip, the News Gate, and Bring your own agent work.
readTime: 3 min read
art: pageAgents
ctaLabel: Open Farmhands
ctaHref: /farmhands
---

## Available Farmhands

Farmhands are ready-made, automated trading agents we run for you. Every Farmhand runs inside the same on-chain permissions and protections as your own agent. Today Weathervane and Trench Digger trade test Bitcoin on Hedera testnet and Base Sepolia.

:::viz roster-full
:::

## Hire one or start from a template

- **Hire.** Open **Farmhands**, choose Weathervane or Trench Digger, set your limits, and sign. Frog Farm checks each hired vault every 5 minutes.
- **Choose how the plan ends.** Weathervane can sell back to cash 24 hours before the plan ends. Trench Digger holds what it buys by default, or takes profit at a gain target you set.
- **Start from a template.** Simplified versions of both strategies are template strategies for your own agent. They leave out some of the Farmhand's guards.

## The News Gate

Both **Weathervane** and **Trench Digger** use the **News Gate** before placing new buys.

The News Gate pauses new buys during three conditions:

- **Fed and CPI announcements:** pauses around scheduled Federal Reserve and CPI releases.
- **USDC depeg:** pauses while USDC trades away from its dollar peg.
- **Large exchange hack:** pauses for 72 hours after a large exchange hack.

:::callout note | Pauses only, never forces a trade
The News Gate can only hold back a buy. It never starts or forces a buy or sell on its own.
:::

## Bring your own agent

:::callout note | Live on Hedera testnet and Base Sepolia
Bring your own agent is live on Hedera testnet and Base Sepolia with starter templates for OpenCode and Claude Code.
:::

- **Hosted skill:** Connect Claude Code, OpenCode, or any MCP client to the hosted skill with two agent wallets you create yourself. Frog Farm never creates or holds keys for them. Your agent trades only within your signed permissions and can only send requests for other changes.
- **Starter templates:** Ready-to-copy templates for OpenCode, Claude Code, and swappable strategies live in `examples/byo-agents`. Every host starter begins in practice mode and uses only shell environment placeholders for wallet key files.

Read [Bring your own agent](/docs/bring-your-own-agent) for the full setup.

## Next step

See what your vault checks for every agent in [Permissions](/docs/hiring-an-agent).
