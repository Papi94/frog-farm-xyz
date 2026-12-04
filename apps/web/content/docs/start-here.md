---
slug: start-here
title: Start here
eyebrow: Chapter 1 · First steps
summary: A 60-second tour of your vault, your Farmhands, and the limits enforced on-chain.
readTime: 1 min read
art: chapterStart
ctaLabel: Open your farms
ctaHref: /
---

## Three things to know first

Frog Farm lets agents trade inside strict rules you set on-chain.

1. **Your vault is yours alone.** Every farm is a smart contract owned only by your wallet. Only you can withdraw funds or run owner-only transactions.
2. **Farmhands work inside a permit.** A Farmhand is an agent that works your farm. It can only trade inside the limits you sign.
3. **The price check guards every fill.** A rule built into your vault blocks trades that fill too far below the Chainlink price.

:::callout warning | Honest about risk
Farmhands can lose money. Your vault limits how much.
:::

## How the words map

Plain words come first across the app. Farm words add flavour without hiding what happens on-chain.

| Plain word | Farm word | What it means |
| --- | --- | --- |
| **Vault** | The barn | Your personal smart contract that holds your tokens. |
| **Deposit** | Stock the barn | Send tokens from your wallet into your vault. |
| **Withdraw** | Harvest | Move tokens out of your vault back to your wallet. |
| **Farmhand** | The crew | An agent with a signed permit to trade for your vault. |
| **Permit** | Work contract | Your on-chain limits for pair, size, budget, window, and expiry. |
| **The price check** | Price Guard | Your vault's on-chain Chainlink price floor. |

## Follow one trade from start to finish

Every trade crosses two zones. First, the Farmhand decides whether it wants to trade. Then your vault contract enforces your hard limits on-chain before any swap settles.

Switch between **Weathervane** and rules-only **Trench Digger** below, and toggle passing or blocked trades.

:::viz trade-journey
:::

:::callout rule | Hard limits vs Farmhand promises
Your permit and the price check are hard limits enforced by your vault contract. Everything before that fence, such as Weathervane's signals, rules, and decision model, is the Farmhand's own promise.
:::

## Meet the crew at a glance

Different Farmhands make decisions in different ways. None of them can move funds out of your vault, create permits, or hold your keys.

- **Weathervane** is the lead Farmhand. Fixed rules decide what is allowed, a published signal score proposes a direction from trend, volatility, and market data, and a decision model can confirm or veto without ever starting a trade alone. News can only make it hold back, and loss safeguards park it until you check in.
- **Trench Digger** buys whenever the market drops by an amount you set: a percentage drop in 24 hours, a dip below its recent high, or a dip below its recent average. It never sells. Decisions use free Coinbase market data cross-checked against Chainlink, and it holds if the two disagree by more than about 2%.
- **Balancer** keeps about a 50/50 mix and rarely trades.
- **Bring your own agent**, coming soon, lets you point your own coding agent at our hosted skill using a wallet you bring yourself. Developers will also be able to [build their own Farmhand](/docs/build-your-own-farmhand) on the upcoming public SDK.

## Where Frog Farm runs today

Frog Farm is live on **Base Sepolia** and **Hedera testnet** today. **Base** and **Hedera** mainnet are supported in the app, and are not deployed yet.

- On **Hedera testnet**, you can try real vault permits with test tokens `tUSDC` and `tWBTC`.
- On **Base Sepolia**, the public test pool is mispriced, so buys are blocked by the price check. That lets you watch the vault stop a bad fill on-chain.

## What to read next

Continue to [Your vault](/docs/your-vault) to see how ownership and withdrawals work, or jump ahead to [Hiring a Farmhand](/docs/hiring-a-farmhand) to inspect a work permit up close.
