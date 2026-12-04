---
slug: your-vault
title: Your vault
eyebrow: Chapter 2 · First steps
summary: Your farm is a smart contract owned only by your wallet. Only you can withdraw funds or change permissions.
readTime: 2 min read
art: chapterVault
ctaLabel: Open your vault
ctaHref: /vault
---

## One personal contract per farm

When you create a farm on Frog Farm, the factory deploys a personal vault smart contract with your wallet set as its sole owner.

Frog Farm does not pool your funds with anyone else. Your tokens sit inside your own contract address on-chain.

:::callout rule | Only your wallet holds the keys
Only your wallet can withdraw tokens, enable swap adapters, whitelist tokens, sign a Farmhand permit, revoke access, or run owner-only transactions.
:::

## Deposit and withdraw

- **Deposit**, also called stocking the barn, sends tokens from your wallet into your vault address so an approved Farmhand has a balance to trade.
- **Withdraw**, also called harvesting, moves tokens out of your vault back to your wallet at any time. No Farmhand can block or delay a withdrawal.
- **Owner-only transactions** let you call custom on-chain actions directly from your vault using your own signature. Agents never hold owner keys and never call owner execution on their own.

## What a new vault starts with

Every freshly deployed vault begins completely locked down:

| Setting | Starting state |
| --- | --- |
| **Token balance** | Empty until you deposit |
| **Farmhand permits** | None active |
| **Swap adapters** | None enabled |
| **Withdrawal access** | Your owner wallet only |

## Live networks and upcoming mainnets

You can create real vaults today on two testnets:

- **Base Sepolia** for testing vaults and watching the price check reject a mispriced test pool.
- **Hedera testnet** for running end-to-end vault permits and test swaps with `tUSDC` and `tWBTC`.

**Base** mainnet and **Hedera** mainnet are already supported in the app, and are not deployed yet. See [Networks and test tokens](/docs/networks-and-test-tokens) for the full breakdown.

## Next step

Once your vault is funded, learn how to set bounded trading limits in [Hiring a Farmhand](/docs/hiring-a-farmhand).
