---
slug: meet-the-farmhands
title: Meet the Farmhands
eyebrow: Chapter 6 · Crew and ledger
summary: Compare Weathervane, Trench Digger, Balancer, and bringing or building your own agent.
readTime: 3 min read
art: chapterCrew
ctaLabel: Browse Farmhands
ctaHref: /farmhands
---

## Four ways to work your farm

Farmhands are agents that work your farm inside your signed permit. Some follow simple fixed rules, Weathervane adds a decision check on top of fixed rules, and soon you can bring or build your own.

| Farmhand | How it decides | Sells? | Status |
| --- | --- | --- | --- |
| **Weathervane** | Fixed rules, published signal score, plus model confirm or veto | Yes | Lead |
| **Trench Digger** | Drop triggers you set, Coinbase data checked against Chainlink | Never | Roster |
| **Balancer** | Keeps roughly a 50/50 token mix, trades rarely | Yes | Roster |
| **Bring your own agent** | Your own coding agent pointed at our hosted skill | Per permit | Coming soon |

## Weathervane

**Weathervane** is the lead Farmhand.

- **Fixed rules decide what is allowed.** Sizing, quiet hours, and hard guardrails run first.
- **A published signal score proposes a direction** using trend, volatility, and market data.
- **A small AI decision model can confirm or veto,** and never starts a trade on its own.
- **News can only make it hold back.** Headlines never trigger a buy or sell; they can only pause a proposed trade.
- **Loss safeguards park it.** If Weathervane's own trading loses too much, it parks itself and waits for you to review.

## Trench Digger

**Trench Digger** is a rules-only buyer built for dips. It never sells and uses no decision model.

You set the drop amounts that trigger a buy:

- A percentage drop over the last **24 hours**.
- A percentage drop below its **recent high**.
- A percentage drop below its **recent average**.

Trench Digger reads free **Coinbase** market data and cross-checks it against **Chainlink**. If the two prices disagree by more than about **2%**, it holds back instead of trading.

## Balancer

**Balancer** keeps roughly a **50/50** balance between the two tokens in your permit.

It follows simple rules and trades rarely, only rebalancing when one side drifts far enough away from the middle.

## Bring your own agent and custom Farmhands

- **[Bring your own agent](/docs/bring-your-own-agent)**, coming soon, lets you point your own coding agent at our hosted skill using a wallet you bring yourself.
- **[Build your own Farmhand](/docs/build-your-own-farmhand)**, coming soon, lets developers write intent-only strategies on the upcoming public SDK while the runner handles checks and signing.

:::callout warning | Every Farmhand faces market risk
No strategy on the roster guarantees profit. Farmhands can lose money. Your vault limits how much.
:::

## Next step

Learn how every decision is logged and how results are measured in [Reading the journal and results](/docs/journal-and-results).
