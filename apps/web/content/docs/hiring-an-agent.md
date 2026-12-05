---
slug: hiring-an-agent
title: Permissions
eyebrow: Guide 5 of 10
summary: Every limit your vault checks on-chain, for your own agent or a Farmhand, and how to change or revoke it.
readTime: 3 min read
art: pagePermissions
ctaLabel: Open Permissions
ctaHref: /permissions
---

## What signed permissions enforce

You sign permissions with your owner wallet in one on-chain transaction. For your own agent, the limits come from its pairing link. For a Farmhand, you set them when you hire it. Your vault checks every limit before any swap can run:

| Limit | What your vault checks on-chain |
| --- | --- |
| **Token pair and route** | Exact input token, output token, swap adapter, and route. |
| **Most per trade** | Maximum input amount spent in any single swap. |
| **Total budget** | Maximum total input spend across the permission lifetime. |
| **Trades per window** | Maximum trades per window. A window starts with the first trade after the last one ended. The Standard choice allows 4 every 6 hours. |
| **Expiry** | Exact UTC date and time when trading stops automatically. |
| **The price check** | For tokens with the check on, output must stay at or above Chainlink less your allowed spread. |

Inspect each limit on the example card below.

:::viz permission-card
:::

## Public settings on-chain

:::callout warning | Settings and notes are public on-chain
Farmhand settings travel with the hire transaction and are public on-chain. Do not put private or personal information in notes.
:::

Anyone reading the blockchain can see the settings included in your hire transaction. Keep notes plain and free of personal details, emails, or account numbers.

## Changing limits or revoking

You stay in control after signing:

- **Change limits:** Open an active permission on **Vault** and update your caps or expiry. Clicking **Keep the same total** carries over only your remaining unused budget instead of starting a fresh full budget.
- **Approve agent requests:** Your own agent can ask for a change on **Agent requests**. You can tighten it or dismiss it.
- **Revoke permissions:** Open **Revoke permissions** to cancel an active permission on-chain. Every later trade attempt reverts. Your tokens stay in your vault.
- **Weaker protections can end permissions.** On vaults from the newest contract, some token changes cancel the permissions that use that token: removing the token, or, while its price check is on, turning the check off, changing its feed, raising its spread, or raising its maximum feed age. The app lists the affected permissions before you sign, and you sign new ones under the new settings. The vaults deployed on the testnets today predate this rule.

## Next step

See how your vault checks prices in [Protections and the price check](/docs/safety-and-price-check).
