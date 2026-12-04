---
slug: range-orders
title: Range orders
eyebrow: Chapter 8 · On hold
summary: We built and tested Uniswap v3 and v4 range orders. For current Farmhand sizes, plain swaps are cheaper, so range orders are on hold.
readTime: 2 min read
art: chapterStart
statusTag: hold
ctaLabel: Open your farms
ctaHref: /
---

:::callout hold | On hold
We built and tested range orders. For the order sizes Farmhands use today, a plain swap is cheaper. Weathervane swaps for now.
:::

## Why range orders are on hold

Two independent studies tested range orders on the `0.05%` pools using the order sizes our Farmhands trade.

In both studies, range orders cost more than plain swaps:

- **They fill when price keeps moving against you.** A resting buy band fills when the market drops straight through it and keeps falling.
- **They miss the moves that matter.** When price turns around just above the band, the order sits unfilled and misses the trade.

Because plain swaps beat range orders on cost for today's order sizes, Weathervane uses plain swaps and range orders stay on hold.

## How range orders work

Instead of swapping immediately, a range order places tokens into a narrow **Uniswap v3 or v4 liquidity band** just outside the current market price.

- A **buy band** sits just below market price and fills step by step if price drops through it.
- Any unfilled portion expires at its deadline and returns to your vault.

Step through the illustration below to see the mechanics of a buy band filling or expiring.

:::viz range-orders
:::

:::callout rule | Proceeds only ever go to your vault
Whether a range order fills completely, fills partially, or expires untouched, every token returns straight to your vault contract. A Farmhand can never route proceeds to another wallet.
:::

## Next step

Explore how external coding agents will connect to your vault in [Bring your own agent](/docs/bring-your-own-agent).
