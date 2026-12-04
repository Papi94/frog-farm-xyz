---
slug: glossary
title: Glossary
eyebrow: Chapter 12 · Reference
summary: Every plain word paired with its farm word, plus what happens on-chain.
readTime: 2 min read
art: chapterJournal
ctaLabel: Open your farms
ctaHref: /
---

## Plain word first, farm word second

Across Frog Farm, plain words lead every button, heading, and table. Farm words add warmth without hiding what the smart contracts actually do.

| Plain word | Farm word | Plain meaning |
| --- | --- | --- |
| **Vault** | Farm or barn | Your own personal smart contract that holds your tokens. Only you can withdraw. |
| **Create vault** | Plant a farm | Deploy your own vault contract through the Frog Farm factory. |
| **Deposit** | Stock the barn | Transfer tokens from your wallet into your vault address. |
| **Withdraw** | Harvest | Move tokens out of your vault back to your owner wallet. |
| **Farmhand** | The crew | An automated trading agent with a signed permit to trade for your vault. |
| **Permit** | Work contract | Your signed on-chain rules: pair, per-trade cap, total budget, window, and expiry. |
| **The price check** | Price Guard | A contract rule inside your vault that blocks fills worse than Chainlink minus your allowed spread. |
| **Trade window** | Energy or daylight | Rate limit capping how many trades a Farmhand can run per period, default 4 every 6 hours. |
| **Revoke** | Stop-work gate | Permanently cancel a permit on-chain so no future trades can execute. |
| **Activity** | Farm ledger or journal | On-chain vault events paired with signed plain-sentence Farmhand decisions. |
| **Settings and tools** | Tool shed | Swap adapters, network status, withdraw, revoke, and browser display preferences. |
| **Owner-only transaction** | Owner keys | Custom on-chain vault calls that require your direct wallet signature and are closed to agents. |
| **Range order** | On hold | A resting Uniswap v3 or v4 liquidity band. On hold because plain swaps are cheaper for current Farmhand trade sizes. |

## Farmhand statuses at a glance

- **Working:** permit active with trade slots open in the current window.
- **Resting:** active and choosing to hold under its rules.
- **Waiting for its window:** all slots in the current 6-hour window are spent.
- **Blocked by the price check:** pool quote fell below the Chainlink floor and reverted.
- **Parked:** Weathervane paused itself after hitting its own loss safeguard and waits for you.
- **Not running:** no active operator is running for that permit right now.

## Next step

Have a specific question? Check the [FAQ](/docs/faq).
