---
slug: build-your-own-farmhand
title: Build your own Farmhand
eyebrow: Chapter 10 · Coming soon
summary: Write a strategy that expresses intent only, while the Frog Farm runner handles permits, price checks, simulation, and signing.
readTime: 2 min read
art: chapterBuild
comingSoon: true
ctaLabel: Read Hiring a Farmhand
ctaHref: /docs/hiring-a-farmhand
---

:::callout soon | Coming soon
The public Farmhand SDK and starter template are in progress and not published yet. This page explains the planned shape before it lands.
:::

## Intent stays separate from execution

A custom Farmhand does not build transactions, touch keys, or bypass vault limits.

When the public SDK lands, it will live in `backend/farmhand/sdk` alongside a runnable starter template in `backend/examples/farmhand-template`.

Your strategy code only reads market data and expresses an intent: buy, sell, or hold, with plain-sentence reasons for the journal.

## What the runner enforces for you

Every intent your strategy returns passes through the shared Frog Farm runner before anything reaches the chain.

| Layer | What it owns | What it cannot do |
| --- | --- | --- |
| **Your strategy** | Reads data, evaluates rules, and returns a trade intent plus plain-sentence reasoning. | Never touches keys, never builds raw calldata, never skips checks. |
| **The runner** | Checks active permit limits, checks the Chainlink price floor, simulates the call, and handles signing. | Cannot exceed your vault's signed permit or withdraw funds. |
| **Your vault contract** | Enforces pair, per-trade cap, total budget, 6-hour window, expiry, and the price check on-chain. | Only your owner wallet can change rules or withdraw tokens. |

## Why this split matters

Keeping strategies limited to intent makes custom Farmhands easier to write and safer to review.

- You write small, focused strategy logic without re-implementing wallet signing, nonce handling, or swap encoding.
- Every decision still produces a signed journal entry explaining what happened, why, and what would change its mind.
- Even if a strategy has a bug, the runner and your on-chain vault fence stop out-of-bounds trades before funds move.

:::callout warning | Honest about risk
A custom strategy can still make losing trades inside its allowed limits. Farmhands can lose money. Your vault limits how much.
:::

## While you wait for the SDK

You can already see how on-chain limits guard every Farmhand in [Hiring a Farmhand](/docs/hiring-a-farmhand), or revisit the 60-second overview in [Start here](/docs/start-here).
