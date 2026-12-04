---
slug: safety-and-price-check
title: Vault limits and the price check
eyebrow: Guide 5 of 8
summary: How the built-in Chainlink price check blocks bad fills, what your vault enforces versus what Farmhand code promises, and honest risks.
readTime: 3 min read
art: pagePriceCheck
ctaLabel: Open Swap adapters
ctaHref: /adapters
---

## The price check

The price check is a rule built directly into your vault smart contract. It is not a person, a backend service, or a Farmhand.

Before any swap finishes, your vault checks the actual fill against the live **Chainlink** price minus a small allowed spread, usually **1% to 2%**.

If a pool quote lands worse than that floor, your vault reverts the transaction on-chain and keeps every token untouched.

Drag the fill price slider below to test when your vault allows or blocks a swap.

:::viz price-check
:::

:::callout rule | Default protection stays on
Default Farmhands only accept permissions whose tokens have the price check enabled with spreads at or below the default. Turning off the oracle check is an owner-only advanced action.
:::

## On-chain vault limits versus Farmhand rules

Always separate what the smart contract enforces on-chain from what off-chain Farmhand software tries to do.

| Layer | Enforced by | What it controls |
| --- | --- | --- |
| **Vault contract** | On-chain code | Withdrawals, token pair, per-trade cap, total budget, 6-hour trade window, expiry, and the price check. |
| **Farmhand code** | Off-chain runner | Strategy signals, dip triggers, the News Gate pause, and signed decision notes. |

Even if a Farmhand has a bug, stops running, or submits a bad quote, your vault contract enforces every on-chain limit before funds move.

## What can go wrong

:::callout warning | Farmhands can lose money
Farmhands can lose money. Your vault limits how much.
:::

- **Market drops after a trade.** The price check verifies fair pricing at the moment of a swap, not future prices. An asset can drop right after a buy fills.
- **Lagged rallies and choppy markets.** Trend rules like Weathervane lag simply holding during strong rallies and suffer repeated small losses during choppy sideways markets.
- **Blocked or paused trades.** Stale Chainlink feeds, thin pool liquidity, a full 6-hour window, or an active News Gate pause can prevent trades from running.
- **Public on-chain settings.** Settings travel with your hire transaction and are visible on-chain. Never include private information in notes.
- **Smart-contract and oracle risk.** On-chain code, swap adapters, and external price feeds carry technical risk. Start on a testnet first.

## Next step

See how trades, decision notes, and results appear in [Activity and results](/docs/activity-and-results).
