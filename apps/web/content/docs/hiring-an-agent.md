---
slug: hiring-an-agent
title: Hiring a Farmhand
eyebrow: Guide 2 of 8
summary: Every limit enforced on-chain when you hire a Farmhand, changing limits, revoking, and public on-chain settings.
readTime: 3 min read
art: pagePermissions
ctaLabel: Open Permissions
ctaHref: /permissions
---

## What signed permissions enforce

When you hire a Farmhand on **Permissions**, you sign an on-chain transaction specifying exact limits.

Your vault contract checks every single one of these limits before any swap can execute:

| Limit | What your vault checks on-chain |
| --- | --- |
| **Token pair** | Exact input token, output token, swap adapter, and route. |
| **Most per trade** | Maximum input amount spent in any single swap. |
| **Total budget** | Maximum cumulative input spend across the permission lifetime. |
| **Trades per window** | Maximum trades allowed per rolling period, default 4 every 6 hours. |
| **Expiry** | Exact UTC date and time when trading stops automatically. |
| **The price check** | Fill output must stay at or above Chainlink minus your allowed spread. |

Inspect each limit on the example card below.

:::viz permission-card
:::

## Public settings on-chain

:::callout warning | Settings and notes are public on-chain
Your Farmhand settings travel with the hire transaction and are public on-chain. Do not put private or personal information in notes.
:::

Anyone reading the blockchain can see the settings included in your hire transaction. Keep notes plain and free of personal details, emails, or account numbers.

## Changing limits or revoking

You stay in full control after signing permissions:

- **Change limits:** Open an active permission on **Vault** and update your caps or expiry. Clicking **Keep the same total** carries over only your remaining unused budget instead of starting a fresh full budget from zero.
- **Revoke permissions:** Open **Revoke permissions** to cancel an active permission permanently on-chain. Every later trade attempt reverts immediately. Your tokens stay in your vault.

## Next step

Compare how each Farmhand decides when to trade in [The Farmhands](/docs/the-agents).
