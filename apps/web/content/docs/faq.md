---
slug: faq
title: FAQ
eyebrow: Guide 8 of 8
summary: One plain term guide matching the app, plus straight answers on keys, permissions, risks, and networks.
readTime: 3 min read
art: pageIntro
ctaLabel: Open app
ctaHref: /
---

## Terms used in the app

Every page in these docs uses the same plain terms shown across the app.

:::viz terms-table
:::

## Can a Farmhand withdraw my funds?

No. Only your owner wallet can call **Withdraw funds**. Farmhands can only execute swaps within your signed permissions, and every swap output returns straight to your vault.

## Can a Farmhand lose money?

Yes. **Farmhands can lose money. Your vault limits how much.** Permissions cap per-trade spend, total budget, and trade frequency, and the price check blocks bad fills relative to Chainlink, yet market prices can still fall after a trade settles.

## Does Frog Farm hold my keys?

No. You connect your own browser wallet. When **Bring your own agent** launches, you bring your own wallet for it too. Frog Farm never creates or holds keys.

## Are my Farmhand settings private?

No. Your Farmhand settings travel with the hire transaction and are public on-chain. Do not put private or personal information in notes.

## What does Keep the same total do?

When you change limits on an active permission, clicking **Keep the same total** carries over only your remaining unused budget instead of giving the Farmhand a fresh full budget. For example, if 200 USDC was spent out of 500 USDC, the updated permission carries over 300 USDC remaining.

## What happens when I click Revoke permissions?

Revoking cancels the permission on-chain immediately. Every later trade attempt under that permission reverts. Revoking does not undo trades that already settled, and your tokens remain in your vault.

## What is the News Gate?

The **News Gate** is an off-chain pause used by **Weathervane** and **Trench Digger**. It pauses new buys around Fed and CPI announcements, during a USDC depeg, and for 72 hours after major crypto shocks. It never forces a trade.

## Why are buys blocked on Base Sepolia?

The public Uniswap v3 test pool on Base Sepolia is mispriced relative to Chainlink feeds. Your vault's price check catches that gap and blocks buys on-chain. Permissions, deposits, hires, and the price check are live on **Hedera testnet** with `tUSDC` and `tWBTC`, and hosted Farmhands start trading once the runner is live.

## When will Base and Hedera mainnet launch?

Both mainnets are supported in the app and marked as not deployed yet. **Blue Chip**, the Base tokenized stocks Farmhand, will also launch after Base mainnet goes live.
