---
slug: what-frog-farm-is
title: What Frog Farm is
eyebrow: Guide 1 of 8
summary: A plain overview of your vault, Farmhands, signed permissions, and how a trade runs.
readTime: 2 min read
art: pageIntro
ctaLabel: Open app
ctaHref: /
---

## The short version

Frog Farm lets automated Farmhands trade inside limits enforced by your own smart contract.

- **Your vault** is a personal smart contract that only your wallet controls. Only you can withdraw funds.
- **Farmhands** are automated traders. Once you hire a Farmhand, it can swap inside the limits you sign and cannot move money anywhere else.
- **Permissions** are the signed rules your vault enforces on-chain: token pair, per-trade cap, total budget, trades per 6-hour window, and expiry.
- **The price check** is a rule built into your vault that blocks trades filling too far below the Chainlink price.

:::callout warning | Honest about risk
Farmhands can lose money. Your vault limits how much.
:::

## Four steps to get started

1. **Connect wallet.** Use your own browser wallet. Frog Farm never holds your keys.
2. **Create vault.** Deploy your personal smart contract on **Base Sepolia** or **Hedera testnet**.
3. **Deposit.** Move tokens from your wallet into your vault on the **Vault** screen.
4. **Hire a Farmhand.** Choose a Farmhand, set caps and expiry, and sign on **Permissions**.

## How a trade moves from Farmhand to vault

Every trade runs through off-chain Farmhand checks first, then hits your on-chain vault limits before any tokens move.

Switch between **Weathervane** and **Trench Digger**, or test a News Gate pause and vault blocks below.

:::viz trade-journey
:::

## The Farmhands at a glance

:::viz roster-brief
:::

## Next step

Read [Hiring a Farmhand](/docs/hiring-an-agent) to inspect every permission limit, or jump to [The Farmhands](/docs/the-agents) to compare strategies.
