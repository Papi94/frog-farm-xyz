---
slug: range-orders
title: Range orders
eyebrow: Chapter 8 · Coming soon
summary: Fee-earning Uniswap v3 and v4 liquidity bands that fill as price dips through them and return unfilled funds on expiry.
readTime: 2 min read
art: chapterStart
comingSoon: true
ctaLabel: Open your farms
ctaHref: /
---

:::callout soon | Coming soon
Range orders are in development and not enabled on live vaults yet. This chapter explains how they will work once released.
:::

## Earning fees while waiting for a fill

Instead of swapping immediately at the current market price, **Weathervane** will be able to place fee-earning range orders as **Uniswap v3 or v4 liquidity bands**.

- A **buy range order** sits just below the current market price.
- If the market price drops into the band, traders swap into it and fill your order step by step while paying small pool fees.
- If the price clears the bottom edge of the band, the buy is fully filled.

Step through the example band below to see a partial fill, a full fill, and an unfilled expiry.

:::viz range-orders
:::

## What happens if an order does not fill

Range orders are time-bounded.

If the market never drops through the band before the order expires, the unfilled order closes and the remaining funds come right back to your vault.

:::callout rule | Proceeds only ever go to your vault
Whether a range order fills completely, fills partially, or expires untouched, every token and fee returns straight to your vault contract. A Farmhand can never route proceeds to another wallet.
:::

## Honest tradeoffs

- If the market rallies away from your buy band, the order never fills and you stay in your starting token.
- If the market falls straight through your band and keeps dropping, you buy on the way down. Farmhands can lose money. Your vault limits how much.

## Next step

See how external coding agents will plug into Frog Farm in [Bring your own agent](/docs/bring-your-own-agent).
