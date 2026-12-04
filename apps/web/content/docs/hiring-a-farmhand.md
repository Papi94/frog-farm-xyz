---
slug: hiring-a-farmhand
title: Hiring a Farmhand
eyebrow: Chapter 3 · First steps
summary: What a work permit is, what every number enforces on-chain, how the 6-hour trade window resets, and how to change or revoke limits.
readTime: 3 min read
art: chapterPermit
ctaLabel: Open Permissions
ctaHref: /permissions
---

## A permit is your fence

When you hire a Farmhand, you sign an on-chain permit on your vault contract.

You do not hand over your keys. You do not send funds to another wallet. Your tokens stay in your vault, and the contract checks every single swap against your permit before allowing it.

:::callout rule | What a Farmhand can never do
A Farmhand can never withdraw tokens out of your vault, create or widen permits, enable swap adapters, or touch your owner keys.
:::

## What every number enforces on-chain

Every permit sets five hard limits on-chain alongside the price check. Hover, focus, or tap any clause on the example permit below to inspect what your vault checks.

:::viz permit-card
:::

:::callout note | Pick a preset, then adjust
On the [Permissions screen](/permissions), you can start with a safe preset such as Careful, Standard, or Busy, adjust any number, and inspect the exact decoded contract call before you sign.
:::

## The 6-hour trade window

In addition to per-trade and total caps, every permit limits how many trades can run inside a rolling time window.

The default is **4 trades every 6 hours**. Try running trades and scrubbing the clock below to see how slots fill and reset.

:::viz rate-window
:::

## Changing limits or revoking a permit

You stay in full control after signing a permit.

- **Change limits anytime.** You can replace an active permit with tighter or wider numbers. Choosing **keep the same total** carries over your unused budget instead of resetting your total spend counter back to zero.
- **Revoke anytime.** Opening [Revoke permissions](/revoke) cancels a permit on-chain immediately. No later trades can execute under that permit. Revoking does not undo trades that already settled.

:::callout warning | Keep risk bounded
A permit caps how much a Farmhand can spend, not whether market prices rise or fall. Farmhands can lose money. Your vault limits how much.
:::

## Next step

Every permit works alongside your vault's built-in Chainlink floor. Read [The price check](/docs/the-price-check) next to test how fills pass or get blocked.
