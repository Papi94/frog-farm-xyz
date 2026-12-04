---
slug: activity-and-results
title: Activity and results
eyebrow: Guide 6 of 8
summary: Verified on-chain activity live today, signed decision notes once the runner is live, Farmhand statuses, and results compared with just holding.
readTime: 2 min read
art: pageActivity
ctaLabel: Open Activity
ctaHref: /activity
---

## On-chain activity and signed notes

The **Activity** screen shows verified on-chain events today, with signed decision notes arriving once the hosted runner is live:

1. **Verified on-chain events:** swaps, deposits, withdrawals, permission changes, and revocations read directly from the blockchain today.
2. **Signed decision notes:** plain-sentence entries signed by the hosted Farmhand explaining its decisions. These follow once the hosted runner is live.

Once live, each decision note answers three questions:

- **What it did:** bought, sold, held back, or paused.
- **Why:** the 50-day trend position, dip trigger, News Gate pause, or price check result.
- **What would change its mind:** the exact condition needed for its next action.

## Results compared with just holding

Results are counted directly from on-chain vault events and compared against **just holding** your starting balances without trading.

This comparison makes it clear whether a Farmhand actually helped or fell behind simple holding over the same period.

## What each status means

| Status | Plain meaning |
| --- | --- |
| **Working** | Active permissions in place with trade slots open in the current 6-hour window. |
| **Resting** | Running normally and choosing to hold steady under its rules. |
| **Waiting for its window** | All trades allowed in the current 6-hour window are used; waiting for reset. |
| **Paused by News Gate** | Holding back new buys around Fed or CPI news, a USDC depeg, or a 72-hour shock window. |
| **Blocked by the price check** | Pool fill landed below the Chainlink floor and your vault reverted the swap. |
| **Not running** | No active operator is running for that permission right now. |

## Next step

Check which testnets are live today in [Networks](/docs/networks).
