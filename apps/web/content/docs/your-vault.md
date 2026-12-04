---
slug: your-vault
title: Your vault
eyebrow: Guide 2 of 8
summary: Your own smart contract, deposits, owner-only withdrawals, and owner-only transactions.
readTime: 2 min read
art: pageVault
ctaLabel: Open Vault
ctaHref: /vault
---

## One personal smart contract

When you click **Create vault**, Frog Farm deploys a dedicated smart contract owned solely by your wallet address.

Your tokens sit in your own vault contract. They are never pooled with other users or sent to a hosted account.

:::callout rule | Only your wallet can withdraw
No Farmhand, operator, or backend service can call withdraw. Every approved swap returns its output tokens directly to your vault.
:::

## What you can do as the owner

| Action | Where in the app | Who can sign |
| --- | --- | --- |
| **Create vault** | Settings menu, Create vault | Your owner wallet |
| **Deposit** | Vault, Balances tab | Your owner wallet |
| **Withdraw funds** | Settings menu, Withdraw funds | Your owner wallet |
| **Set trading permissions** | Permissions | Your owner wallet |
| **Revoke permissions** | Permissions, Revoke permissions | Your owner wallet |
| **Owner-only transactions** | Withdraw funds, Owner only | Your owner wallet |

## Deposits and withdrawals

- **Deposit** transfers tokens from your browser wallet to your vault contract so a Farmhand has balances to trade.
- **Withdraw funds** moves tokens back from your vault to your wallet at any time.
- Withdrawing does not cancel active permissions automatically. If you want a Farmhand to stop trading completely, use **Revoke permissions**.

## Owner-only transactions

Your vault supports custom owner-only calls directly from your wallet for advanced recovery or token actions.

Farmhands never hold owner keys and can never invoke owner-only execution. Any future suggestion can only reach owner execution if you review and sign it with your own wallet.

## Live networks

Vaults are live today on **Base Sepolia** and **Hedera testnet**.

**Base** and **Hedera** mainnet are supported in the app and are not deployed yet. See [Networks](/docs/networks) for details.

## Next step

Once your vault is funded, read [Hiring a Farmhand](/docs/hiring-an-agent) to choose the permissions you want to grant.
