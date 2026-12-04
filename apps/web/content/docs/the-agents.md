---
slug: the-agents
title: The Farmhands
eyebrow: Guide 3 of 8
summary: How Weathervane, Trench Digger, Blue Chip, the News Gate, and Bring your own agent work.
readTime: 3 min read
art: pageAgents
ctaLabel: Open Farmhands
ctaHref: /farmhands
---

## Available Farmhands

Every Farmhand runs inside the exact same on-chain permissions and price check enforced by your vault.

:::viz roster-full
:::

## The News Gate

Both **Weathervane** and **Trench Digger** use the **News Gate** before placing new buys.

The News Gate pauses new buys during three conditions:

- **Fed and CPI announcements:** pauses around scheduled Federal Reserve and CPI releases.
- **USDC depeg:** pauses while USDC trades away from its dollar peg.
- **Major crypto shocks:** pauses for 72 hours after major crypto market shocks.

:::callout note | Pauses only, never forces a trade
The News Gate can only hold back a buy. It never starts or forces a buy or sell on its own.
:::

## Bring your own agent

:::callout soon | Coming soon
Bring your own agent and the public developer SDK are coming soon.
:::

- **Hosted skill:** Soon you will be able to connect your own coding agent or AI assistant to our hosted skill using a wallet you bring yourself. Frog Farm never creates or holds keys for your wallet. It trades only within your signed permissions and can only suggest other changes for your wallet to approve.
- **Public SDK:** A developer SDK and starter template are planned in `backend/farmhand/sdk` and `backend/examples/farmhand-template`. Custom strategies will express trade intent only, while the runner enforces permissions, the price check, simulation, and signing.

## Next step

See how your vault enforces the Chainlink floor and review honest risks in [Vault limits and the price check](/docs/safety-and-price-check).
