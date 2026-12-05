---
slug: faq
title: FAQ
eyebrow: Guide 10 of 10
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

## Can an agent withdraw my funds?

No. Only your owner wallet can call **Withdraw funds**. Your own agent and every Farmhand can only run swaps within your signed permissions, and every swap output returns straight to your vault.

## Can an agent lose money?

Yes. **Agents can lose money. Your vault limits how much.** Permissions cap per-trade spend, total budget, and trade frequency, and for tokens with it on, the price check blocks bad fills relative to Chainlink. Market prices can still fall after a trade settles.

## Does Frog Farm hold my keys?

No. You connect your own browser wallet. If you bring your own agent, you create its two wallets yourself. Frog Farm never creates or holds keys.

## Do I have to trust the agent?

Not for your limits. Your vault checks the pair, route, caps, budget, window, and expiry on every trade, whatever the agent says, and only your signature changes them. Prices are bound on-chain when the token's Chainlink check is on. If you turn the check off on a testnet with a plain adapter, the only price bound is the agent's own quote check, so there you do trust the agent.

## What is an agent request?

A signed message from your own agent asking for a new permission, a change to its limits, or a stop. It waits on **Agent requests** until you approve it with your owner wallet, tighten it, or dismiss it.

## Do I need to sign in?

Not today. Sign-in signs a message, not a transaction, and moves no funds. It is there for private agent details. On both testnets those details are currently public.

## Are my Farmhand settings private?

No. Farmhand settings travel with the hire transaction and are public on-chain. Do not put private or personal information in notes.

## What does Keep the same total do?

When you change limits on an active permission, clicking **Keep the same total** carries over only your remaining unused budget instead of giving the agent a fresh full budget. For example, if 200 USDC was spent out of 500 USDC, the updated permission carries over 300 USDC remaining.

## What happens when I click Revoke permissions?

Revoking cancels the permission on-chain immediately. Every later trade attempt under that permission reverts. Revoking does not undo trades that already settled, and your tokens remain in your vault.

## What is the News Gate?

The **News Gate** is an off-chain pause used by **Weathervane** and **Trench Digger**. It pauses new buys around Fed and CPI announcements, during a USDC depeg, and for 72 hours after major crypto shocks. It never forces a trade.

## How do I get test funds?

Open **Test funds**. On Hedera testnet, paste any address to get test HBAR plus `tUSDC` and `tWBTC`. On Base Sepolia, claim `tUSDC` and `tWBTC` from the faucet contract with your connected wallet.

## When will Base and Hedera mainnet launch?

Both mainnets are supported in the app and marked as not deployed yet. **Blue Chip**, the Base tokenized stocks Farmhand, will launch after Base mainnet goes live.
