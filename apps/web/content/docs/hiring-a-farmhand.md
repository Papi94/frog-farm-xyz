---
slug: hiring-a-farmhand
title: Hiring a Farmhand
eyebrow: Chapter 3 · First steps
summary: What a work permit is, what every number controls on-chain, and how Price Guard protects each fill.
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

## What every number means

Every permit sets five hard limits on-chain. Your vault enforces all five on every trade attempt.

| Permit field | Example | What your vault enforces |
| --- | --- | --- |
| **Token pair** | `USDC` to `tWBTC` | Only these exact tokens and route can be swapped. |
| **Most per trade** | `100 USDC` | No single swap can spend more than this amount. |
| **Total budget** | `500 USDC` | Lifetime input spend across the whole permit. Once spent, trading stops. |
| **Trades per window** | `4 every 6 hours` | Caps how often the Farmhand can trade. Default is 4 trades per 6-hour window. |
| **Expiry** | `30 days` | Exact UTC date and time when the permit stops working for good. |

:::callout note | Pick a preset, then adjust
On the [Permissions screen](/permissions), you can start with a safe preset like Careful, Standard, or Busy, adjust any number, and read the exact decoded contract call before you sign.
:::

## How the price check works with your permit

Alongside your permit limits, your vault runs **Price Guard** on every trade.

Price Guard is a rule built into the vault contract, not a person or an agent. Before a swap finishes, your vault checks the Chainlink USD price feeds and requires the output to be no worse than the Chainlink price minus your allowed spread, about `1%` to `2%`.

Drag the fill price below to see how Price Guard accepts fair fills and reverts bad ones.

:::viz price-check
:::

Default Farmhands only work on grants where Price Guard is active and spreads stay at or below the recommended default. Disabling the oracle check is an owner-only advanced setting that default Farmhands refuse.

## Changing limits or stopping a Farmhand

You stay in full control after signing a permit.

- **Change limits anytime.** You can replace an active permit with tighter or wider caps. Choosing **keep the same total** carries over your unused budget instead of resetting the spend counter back to zero.
- **Revoke anytime.** Opening [Revoke permissions](/revoke) cancels a permit on-chain immediately. No further trades can run under that permit. Revoking does not undo trades that already settled.

:::callout warning | Keep risk bounded
A permit caps how much a Farmhand can spend, not whether market prices rise or fall. Farmhands can lose money. Your vault limits how much.
:::

## Watching your Farmhand after hiring

Once hired, every decision becomes a signed journal entry in plain sentences: what the Farmhand did, why it acted or waited, and what would change its mind.

You can check status badges and verified on-chain results against just holding on your [Activity ledger](/activity). Common statuses are working, resting, waiting for its window, blocked by the price check, parked, and not running.
