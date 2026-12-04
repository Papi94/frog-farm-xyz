---
slug: networks-and-test-tokens
title: Networks and test tokens
eyebrow: Chapter 11 · Reference
summary: Where Frog Farm is live today, which mainnets are supported but not deployed yet, and what to expect on each testnet.
readTime: 2 min read
art: chapterVault
ctaLabel: Open Settings and networks
ctaHref: /settings
---

## Network availability today

Frog Farm is live on two testnets right now. Both mainnets are wired into the app and awaiting deployment.

| Network | Status | Test tokens and notes |
| --- | --- | --- |
| **Hedera testnet** | Live testnet | Uses test tokens `tUSDC` and `tWBTC` for full end-to-end vault permits and swaps. |
| **Base Sepolia** | Live testnet | Vaults and permits are live. Public test pool is mispriced, so buys are blocked by the price check. |
| **Base** | Not deployed yet | Supported in the app; contracts are not deployed on mainnet yet. |
| **Hedera** | Not deployed yet | Supported in the app; contracts are not deployed on mainnet yet. |

## Trying Hedera testnet with tUSDC and tWBTC

**Hedera testnet** is the easiest place to try the full loop today:

1. Switch your network selector to **Hedera testnet**.
2. Create your personal vault contract.
3. Deposit test tokens `tUSDC` or `tWBTC` into your vault.
4. Sign a bounded work permit and review events in your Activity ledger.

## Why Base Sepolia buys get blocked by the price check

On **Base Sepolia**, the public Uniswap v3 test pool is heavily mispriced relative to the live Chainlink USD price feeds.

Because your vault checks every swap against the Chainlink price minus your allowed spread, buys on that pool get **blocked by the price check**. That is intentional and lets you see your vault's built-in protection stop a bad fill on-chain before any funds move.

:::callout note | Check live contract addresses anytime
Every checked-in factory address, adapter address, Chainlink feed, and RPC endpoint is listed on the [Settings and networks screen](/settings).
:::

## Next step

Look up any plain or farm term in the [Glossary](/docs/glossary), or jump to common questions in the [FAQ](/docs/faq).
