---
slug: safety-and-price-check
title: Protections and the price check
eyebrow: Guide 6 of 10
summary: What your limits guarantee, what the price check adds, where each can fail, and what agent code only promises.
readTime: 3 min read
art: pagePriceCheck
ctaLabel: Open Vault
ctaHref: /vault?tab=protections
---

## What is on-chain and what is not

Most protections do not depend on an agent behaving well.

- **On-chain in your vault:** the permission limits, which are pair, route, per-trade cap, total budget, trade window, and expiry. Also the price check for tokens with the check on, and a check that your vault actually received at least the minimum output.
- **On-chain in a guarded adapter,** when a swap goes through one: max slippage and the pool safety checks below.
- **Off-chain in the agent:** with the check off and a plain adapter, the only price bound is the agent's own fresh quote less your slippage limit. Your vault then only requires a minimum output above zero, so a faulty or compromised agent could skip that bound.

Only you can change a protection, on the **Protections** tab of your vault.

## The price check

Your limits are the protection that always applies. The price check is a second layer against bad fills. It uses the Chainlink price for each token. An oracle can be stale or wrong. Your limits bound the worst case either way.

The price check is a rule built into your vault smart contract. It is not a person, a backend service, or an agent.

Before any swap finishes, your vault checks the actual output against the latest **Chainlink** price less a small allowed spread. By default a trade may fill up to 2% below Chainlink for the pair. That is 1% per token. Stale Chainlink prices are refused.

If a fill lands worse than that, your vault reverts the transaction and keeps every token untouched.

Drag the fill price slider below to test when your vault allows or blocks a swap.

:::viz price-check
:::

- **On by default, per token.** Each token in your vault has its own price check. It is on unless you turn it off.
- **Choose how strict.** Strict allows up to 1% below Chainlink for the pair. Standard allows 2%. Relaxed allows 4%. Each choice also sets how old a Chainlink price may be.
- **Farmhands hold** when a token's spread is above 1% while the check is on. So they do not trade on the Relaxed setting.

## Max slippage

Max slippage is how far below a fresh quote a trade may fill. Farmhands use the slippage limit you sign in their settings. The default is 0.5%. Your own agent uses 0.5%, or the guarded adapter's limit when your vault has one.

## Pool manipulation guard · TWAP

The guarded Uniswap adapter checks the pool itself before every swap, on-chain. It applies only to permissions that use the guarded adapter. Today that is Base Sepolia, adapter `0x21f1e528B6e33041dc5C29975D981cDc58aCD470`. A permission through the plain adapter gets none of this.

- **Pool live price against its recent average.** The adapter compares the pool's live price with its own average over the last 300 seconds, its TWAP. More than 2% apart, and the swap is blocked.
- **A slippage floor against that average.** The swap must pay at least the TWAP price less 0.5%, whatever minimum the agent asked for.
- **Pool live price against Chainlink.** A third check, run only while the Chainlink check is on for both tokens. The swap is blocked when the pool is more than 3% from Chainlink.

**What it catches.** An untrusted agent, or anyone else, pushing the pool price just before a swap to get your vault a bad fill. A push like that moves the live price but not the 5-minute average, so the swap is blocked.

**It works with the Chainlink check off.** The first two checks use only the pool's own history. In a fork test against the live Base Sepolia pool and demo vault, with Chainlink off, a 10% push blocks the swap; the same push through the plain adapter costs the vault 9.7%.

**Limits.** The average lags real moves too, so after a fast real move, or a keeper step on the testnet pool, swaps can be blocked until the average catches up. A price held away for the whole window, in a thin pool, moves the average too, and the guard then agrees with it. Like the Chainlink check, it is an optional extra layer on top of your permission limits, not a replacement for them.

**Where to set it.** Vault, then **Protections**: turn the pool manipulation guard on or off, and set its maximum deviation, its window, and max slippage, from 0.01% to 5% with a 0.5% default. The section shows the guard only once your vault has turned the guarded adapter on.

## Turning the price check off

Turning the Chainlink check off is an owner-only choice, and only on testnets. Vaults built for mainnet refuse it. The **Protections** tab shows one plain line about what protects trades instead.

- **With a guarded adapter,** trades use your slippage limit and the pool manipulation guard, enforced on-chain. It is deployed on Base Sepolia.
- **With a plain adapter,** the only price bound is the agent's own quote check. When you hire a Farmhand, the app warns that there is no on-chain price bound. When your own agent asks for such a permission, the pairing and request screens ask you to type I understand before you sign.

## On-chain vault limits versus agent rules

| Layer | Enforced by | What it controls |
| --- | --- | --- |
| **Vault contract** | On-chain code | Withdrawals, token pair, route, per-trade cap, total budget, trade window, expiry, and the price check. |
| **Guarded adapter** | On-chain code | Max slippage and the pool safety checks. |
| **Agent code** | Off-chain runner or your own agent | Strategy signals, dip triggers, the News Gate pause, signed reports, and the quote check when the price check is off. |

Even if an agent has a bug, stops running, or submits a bad quote, your vault enforces every on-chain limit before funds move. The price is bound on-chain only by the price check or a guarded adapter.

## What can go wrong

:::callout warning | Agents can lose money
Agents can lose money. Your vault limits how much.
:::

- **Market drops after a trade.** The price check verifies fair pricing at the moment of a swap, not future prices.
- **Lagged rallies and choppy markets.** Trend rules like Weathervane lag simply holding during strong rallies and take repeated small losses in sideways markets.
- **Blocked or paused trades.** Stale Chainlink feeds, thin pool liquidity, a full trade window, or a News Gate pause can stop trades.
- **Public on-chain settings.** Farmhand settings travel with your hire transaction and are visible on-chain.
- **Smart contract and oracle risk.** On-chain code, swap adapters, and price feeds carry technical risk. Start on a testnet.

## Next step

See how trades and signed reports appear in [Activity and results](/docs/activity-and-results).
