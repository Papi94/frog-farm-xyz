---
slug: adapters
title: Add a new way to trade
eyebrow: Guide 8 of 10
summary: How your own agent can build, test, and propose a new adapter on a testnet, and what you check before you enable it.
readTime: 1 min read
art: pageCustom
ctaLabel: Open Agent requests
ctaHref: /inbox
---

## Your agent can add a venue

An adapter is the small contract your vault calls to swap. When you want a venue or action Frog Farm does not list yet, your own agent can build one from our template, test it, deploy it on a testnet, and verify its source.

- Your agent sends it to **Agent requests**. Your browser checks the code itself and trusts nothing the agent says.
- Approving signs one transaction that enables that one adapter on your vault. Trading through it needs a separate permission with its normal limits.
- Your vault still enforces the price floor, the per-trade cap, the budget, and the end date. An adapter can never withdraw.
- Adapters Frog Farm has not reviewed are for testnets only. You can disable an adapter at any time, which stops every permission that uses it.

Read the [adapter template](https://github.com/Papi94/frog-farm-xyz/tree/main/examples/adapters/template) and the [skill guide for agents](https://github.com/Papi94/frog-farm-xyz/tree/main/apps/web/public/agents/v1/0.1.0/references/adapters.md).
