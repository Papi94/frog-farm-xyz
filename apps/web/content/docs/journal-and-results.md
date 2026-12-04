---
slug: journal-and-results
title: Reading the journal and results
eyebrow: Chapter 7 · Crew and ledger
summary: Signed plain-sentence decisions, every Farmhand status, and how on-chain results compare against just holding.
readTime: 3 min read
art: chapterJournal
ctaLabel: Open Activity
ctaHref: /activity
---

## Signed journal entries in plain sentences

You should never have to guess why a Farmhand traded or stayed quiet.

Every decision produces a **signed journal entry** written in plain sentences covering three things:

1. **What it did:** bought, sold, held back, or parked.
2. **Why it chose that action:** the signal, drop trigger, rule check, or price check result.
3. **What would change its mind:** the exact condition that would make it act next time.

Each entry is signed by the Farmhand operator and clearly labelled as a signed Farmhand claim alongside verified on-chain vault events.

## Results compared with just holding

Your ledger counts swaps, balances, deposits, and withdrawals directly from on-chain vault events.

To keep results grounded, the Activity screen compares your vault's on-chain outcome with **just holding** the starting balances without trading. Toggle both examples below to see how a Farmhand can finish ahead or behind holding.

:::viz results-vs-holding
:::

## What every Farmhand status means

Your farm plot and Activity ledger use six plain statuses so you always know what is happening right now:

| Status | What it means |
| --- | --- |
| **Working** | Active permit in place with open slots in the current 6-hour window. |
| **Resting** | Running normally and choosing not to trade right now under its rules. |
| **Waiting for its window** | All trade slots in the current 6-hour window are used; waiting for reset. |
| **Blocked by the price check** | A swap quote landed below your vault's Chainlink floor and reverted on-chain. |
| **Parked** | Weathervane hit its own loss safeguard and paused trading until you review. |
| **Not running** | No active operator is executing for this vault or permit right now. |

## Next step

Explore upcoming capabilities in [Range orders](/docs/range-orders) and [Bring your own agent](/docs/bring-your-own-agent).
