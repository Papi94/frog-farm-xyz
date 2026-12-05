---
slug: networks
title: Networks
eyebrow: Guide 7 of 8
summary: Live testnets today, test tokens, why Base Sepolia blocks test buys, and upcoming mainnets.
readTime: 2 min read
art: pageVault
ctaLabel: Open Settings & networks
ctaHref: /settings
---

## Available networks

Frog Farm is live on two testnets today. Mainnets are wired into the app and awaiting deployment.

| Network | Status | Details |
| --- | --- | --- |
| **Hedera testnet** | Live testnet | Uses `tUSDC` and `tWBTC`. Test funds, vaults, permissions, hosted Farmhands, Bring your own agent, and signed checks are live today. |
| **Base Sepolia** | Live testnet | Vaults, permissions, Bring your own agent, and the hosted runner are live. The public Uniswap v3 test pool can be mispriced, so bad fills are blocked by the price check. |
| **Base** | Not deployed yet | Supported in the app, awaiting mainnet deployment. Planned home for **Blue Chip** once live. |
| **Hedera** | Not deployed yet | Supported in the app, awaiting mainnet deployment. |

## Testing on Hedera testnet

Test funds, vaults, permissions, hosted Farmhands, and Bring your own agent are live on Hedera testnet.

1. Switch the network selector to **Hedera testnet** and open [Test funds](/faucet) to get test HBAR, `tUSDC`, and `tWBTC`.
2. Click **Create vault** to deploy your smart contract.
3. **Deposit** test tokens `tUSDC` or `tWBTC` into your vault.
4. Open **Permissions** to hire a hosted Farmhand or pair your own agent, then inspect on-chain trades and signed reports in **Activity**.

## Why Base Sepolia blocks test buys

On **Base Sepolia**, the public Uniswap v3 test pool is heavily mispriced relative to live Chainlink feeds.

Because your vault enforces **the price check** on every trade, buys on that mispriced pool are blocked on-chain. That behavior is expected and confirms your vault stops bad fills before funds move.

:::callout note | Live contract addresses
Every deployed factory, swap adapter, Chainlink feed, and RPC endpoint is listed in [Settings & networks](/settings).
:::

## Next step

Browse the unified term guide and common answers in [FAQ](/docs/faq).
