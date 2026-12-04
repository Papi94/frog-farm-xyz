---
slug: the-price-check
title: The price check
eyebrow: Chapter 4 · Safety and rules
summary: A rule built into your vault contract that compares every fill against the Chainlink price minus your allowed spread.
readTime: 2 min read
art: chapterScale
ctaLabel: Open Swap adapters
ctaHref: /adapters
---

## A contract rule, not an agent

**The price check**, also called Price Guard, is a rule built straight into your vault smart contract.

It is not a person, a backend service, or a Farmhand. Even if a Farmhand proposes a bad swap or a pool has thin liquidity, your vault checks the final output on-chain before allowing the trade to finish.

## How the Chainlink floor works

Before any trade settles, your vault reads the Chainlink USD price feeds for both tokens and calculates a minimum allowed output.

Every trade must fill at no worse than the Chainlink price minus a small allowed spread, about **1% to 2%**. If the pool returns less than that floor, your vault reverts the transaction and your tokens stay untouched.

Drag the pool fill price below and switch between spread sizes to test the floor live.

:::viz price-check
:::

## Default Farmhands require the price check

Default Farmhands only work on grants where the price check is turned on and spreads stay at or below the recommended default.

Turning off the oracle check is an owner-only advanced setting. Default Farmhands refuse to run on unprotected permits.

:::callout note | Watching the price check work on Base Sepolia
On **Base Sepolia**, the public test pool is mispriced compared to the Chainlink feed. When you preview or attempt buys there, the price check blocks them on-chain. That behavior shows the rule working as designed.
:::

## What the price check does not protect against

The price check stops bad execution against the current oracle price at the moment of the swap.

It cannot predict where market prices move after a fair trade settles. Farmhands can lose money. Your vault limits how much.

## Next step

See the full boundary between hard on-chain limits and Farmhand promises in [Safety and what can go wrong](/docs/safety-and-risks).
