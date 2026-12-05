---
slug: your-vault
title: Your vault
eyebrow: Guide 2 of 10
summary: Your own smart contract, deposits, owner-only withdrawals, protections, and owner-only transactions.
readTime: 2 min read
art: pageVault
ctaLabel: Open Vault
ctaHref: /vault
---

## One personal smart contract

When you click **Create vault**, Frog Farm deploys a dedicated smart contract owned by your wallet address. You can also add an existing vault that the Frog Farm factory created.

Your tokens sit in your own vault contract. They are never pooled with other users or sent to a hosted account.

:::callout rule | Only your wallet can withdraw
No agent or backend service can withdraw. Every approved swap returns its output tokens directly to your vault.
:::

## What you can do as the owner

| Action | Where in the app | Who can sign |
| --- | --- | --- |
| **Create vault** | Create vault | Your owner wallet |
| **Deposit** | Vault, Balances tab | Your owner wallet |
| **Set protections** | Vault, Protections tab | Your owner wallet |
| **Set trading permissions** | Hire, or a pairing link from your agent | Your owner wallet |
| **Approve agent requests** | Agent requests | Your owner wallet |
| **Revoke permissions** | Hire, Stop permissions, or the Vault Permissions tab | Your owner wallet |
| **Withdraw funds** | Owner controls, Withdraw | Your owner wallet |
| **Owner-only transactions** | Withdraw, advanced owner calls | Your owner wallet |

## Deposits and withdrawals

- **Deposit** moves tokens from your browser wallet to your vault so an agent has balances to trade.
- **Withdraw funds** moves tokens back from your vault to your wallet at any time.
- Withdrawing does not cancel active permissions. To stop an agent completely, use **Revoke permissions**.

## The Protections tab

The **Protections** tab shows the price checks on every swap. You can choose how strict the Chainlink price check is and, on testnets, turn it on or off for each token. The tab lists five rules that are always on and cannot be edited:

- Your agent can only make the price limit stricter, never looser. It can ask for a higher minimum output than your vault's price check, never a lower one.
- Trade proceeds always return to your vault.
- Only routes you approved.
- Only you can withdraw.
- Revoke any agent at any time.

Read [Protections and the price check](/docs/safety-and-price-check) for the details.

## Owner-only transactions

Your vault supports custom owner-only calls from your wallet for advanced recovery or token actions.

Agents never hold owner keys and can never call owner execution. An agent can only send a request, and nothing changes until you review it and sign with your own wallet.

## For developers

Each user gets their own `FrogVault` contract from `FrogVaultFactory`. An agent acts only through a grant that the owner creates with `grant`.

A grant names one operator address, one adapter and one directed token pair, `tokenIn` to `tokenOut`. It also holds an allowlist of route hashes, a per-trade cap `maxAmountPerTrade`, a lifetime budget `totalBudget`, a fixed-window rate limit of `maxExecutionsPerWindow` per `windowSeconds`, and an `expiry`.

`execute` checks all of it on every call. It reverts if the caller is not the operator, the grant is revoked or expired, the adapter is disabled, the amount is over the cap or the budget, the window is full, or the route hash is not allowed.

It then sets the minimum output to the larger of the operator's `minAmountOut` and a Chainlink floor. The floor is the oracle value less the sum of both tokens' `maxSpreadBps`. Where a token's price check is off, the operator must pass a nonzero `minAmountOut`. A vault deployed with `requireOracle` refuses to turn the check off. The vault measures its own balances before and after the swap and reverts if less than the minimum arrives.

Source: `contracts/src/FrogVault.sol`.

## Live networks

Vaults are live today on **Hedera testnet** and **Base Sepolia**.

**Base** and **Hedera** mainnet are supported in the app and are not deployed yet. See [Networks and test funds](/docs/networks) for details.

## Next step

Once your vault is funded, read [Bring your own agent](/docs/bring-your-own-agent) to connect your agent.
