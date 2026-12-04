---
slug: faq
title: FAQ
eyebrow: Chapter 13 · Reference
summary: Straight answers to common questions about keys, permits, losses, Farmhands, and testnets.
readTime: 3 min read
art: chapterStart
ctaLabel: Open your farms
ctaHref: /
---

## Can a Farmhand withdraw my funds?

No. Only your owner wallet can withdraw tokens from your vault contract. A Farmhand can only swap approved token pairs inside your vault, and every swap output returns straight to your vault.

## Can a Farmhand lose money?

Yes. **Farmhands can lose money. Your vault limits how much.** A permit caps how much a Farmhand can spend per trade and in total, and the price check blocks fills too far below Chainlink, yet market prices can still fall after a trade settles.

## Does Frog Farm hold my keys?

No. Frog Farm connects to your own browser wallet and never holds custody or keys. When Bring your own agent launches, you bring your agent's wallet too; Frog Farm never creates or holds keys for it.

## Do all Farmhands use a decision model?

No. **Weathervane** pairs fixed rules and a published signal score with a decision model that can only confirm or veto. **Trench Digger** and **Balancer** are rules-only and use no decision model.

## What does keep the same total mean when changing limits?

When you edit an active permit, choosing **keep the same total** carries over only your remaining unused budget instead of giving the Farmhand a fresh full budget from zero. For example, if 200 USDC was spent out of 500 USDC, the updated permit carries over 300 USDC remaining.

## What happens when I revoke a permit?

Revoking cancels the permit on-chain immediately. Every later trade attempt under that permit reverts. Revoking cannot undo trades that already settled, and you can always sign a new permit later if you choose.

## Why are buys blocked on Base Sepolia?

The public Uniswap v3 test pool on Base Sepolia is mispriced relative to the Chainlink feeds. Your vault's price check catches that gap and blocks buys on-chain, proving the rule works. For full test swaps today, use **Hedera testnet** with `tUSDC` and `tWBTC`.

## Are Base and Hedera mainnet live yet?

Not yet. Both mainnets are supported in the app and tagged as not deployed yet. Today Frog Farm is live on **Base Sepolia** and **Hedera testnet**.
