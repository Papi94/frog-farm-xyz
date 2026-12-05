---
slug: safety-and-price-check
title: Protections and the price check
eyebrow: Guide 6 of 9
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

Only your owner wallet can change a protection, on the **Protections** tab of your vault.

## The price check

Your limits are the protection that always applies. The price check is a second layer against bad fills. It uses a Chainlink price, or on some pools the pool's own recent average. An oracle can be stale or wrong, and an average can lag. Your limits bound the worst case either way.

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

## Pool safety checks

The guarded Uniswap adapter adds two checks on every swap, on-chain:

- **Pool live price against its recent average.** A swap is refused when the pool price is too far from its average over the last few minutes.
- **Pool live price against Chainlink.** A swap is refused when the pool price is too far from the Chainlink price.

With the guarded adapter, max slippage is enforced on-chain from 0.01% to 5%, with a 0.5% default. The guarded adapter is not deployed on the testnets yet, so the **Protections** tab shows pool safety as coming.

## Turning the price check off

Turning the Chainlink check off is an owner-only choice, and only on testnets. Vaults built for mainnet refuse it. The **Protections** tab shows one plain line about what protects trades instead.

- **With a guarded adapter,** trades use your slippage limit and the pool safety checks, enforced on-chain. No guarded adapter is deployed on the testnets yet.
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
