---
slug: what-frog-farm-is
title: What Frog Farm is
eyebrow: Guide 1 of 8
summary: A plain overview of your vault, automated trading agents, signed permissions, and how a trade runs.
readTime: 2 min read
art: pageIntro
ctaLabel: Open app
ctaHref: /
---

## The short version

Frog Farm lets automated trading agents trade inside limits enforced by your own smart contract.

- **Your vault** is a personal smart contract that only your wallet controls. Only you can withdraw funds.
- **Farmhands** are automated trading agents. Once you hire an agent, it can swap inside the limits you sign and cannot move money anywhere else.
- **Permissions** are the signed rules your vault enforces on-chain: token pair, per-trade cap, total budget, trades per 6-hour window, and expiry.
- **The price check** is a rule built into your vault that blocks trades filling too far below the Chainlink price.

:::callout warning | Honest about risk
Farmhands can lose money. Your vault limits how much.
:::

## Four steps to get started

1. **Connect wallet.** Use your own browser wallet. Frog Farm never holds your keys.
2. **Create vault.** Deploy your personal smart contract on **Base Sepolia** or **Hedera testnet**.
3. **Deposit.** Move tokens from your wallet into your vault on the **Vault** screen.
4. **Set trading permissions.** Choose an agent, set caps and expiry, and sign on **Permissions**.

## How a trade moves from agent to vault

Every trade runs through off-chain agent checks first, then hits your on-chain vault limits before any tokens move.

Switch between **Weathervane** and **Trench Digger**, or test a News Gate pause and vault blocks below.

:::viz trade-journey
:::

## The agents at a glance

:::viz roster-brief
:::

## Next step

Read [Your vault](/docs/your-vault) to see how ownership, deposits, and withdrawals work, or jump to [Hiring an agent](/docs/hiring-an-agent) to inspect every permission limit.
