---
slug: bring-your-own-agent
title: Bring your own agent
eyebrow: Chapter 8 · Coming soon
summary: Point your own coding agent at our hosted skill using a wallet you bring yourself, bounded strictly by your vault permit.
readTime: 2 min read
art: chapterBuild
comingSoon: true
ctaLabel: Open Permissions
ctaHref: /permissions
---

:::callout soon | Coming soon
Bring your own agent via the hosted skill is coming soon. This page explains the planned flow and safety boundaries.
:::

## Use your own agent and your own wallet

You do not have to rely only on Frog Farm's built-in crew.

Soon you will be able to point your own coding agent at our **hosted skill** so it can read your vault state, check quotes, and execute swaps inside your permit.

- **You bring the agent's wallet.** Frog Farm never creates, stores, or holds keys for your agent or your vault.
- **You grant it a normal work permit.** You paste its operator address on your vault and set the exact token pair, per-trade cap, total budget, 6-hour trade window, expiry, and price check.

## Trading inside the fence, suggesting outside it

Your vault enforces the exact same hard limits on your own agent as on Weathervane or Trench Digger.

| Action | Can your agent execute it? |
| --- | --- |
| **Swap inside your permit and price check** | Yes, directly within your on-chain caps. |
| **Change permit limits or add a new token** | No. It can only suggest a change for you to review and sign. |
| **Withdraw funds or run owner-only calls** | Never. Only your owner wallet signature can authorize these. |

:::callout rule | Suggestions always wait for your signature
Agent-proposed changes never touch owner execution directly. They stay behind off-by-default guardrails and can only run if you review the exact transaction and sign it with your own wallet.
:::

## Want to write a full strategy module instead?

If you prefer building a reusable strategy on top of the Frog Farm runner rather than wiring your own execution loop, read [Build your own Farmhand](/docs/build-your-own-farmhand).
