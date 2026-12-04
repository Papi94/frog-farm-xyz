---
slug: safety-and-risks
title: Safety and what can go wrong
eyebrow: Chapter 5 · Safety and rules
summary: What your vault enforces as hard limits on-chain, what is the Farmhand's own promise, and what can still go wrong.
readTime: 3 min read
art: chapterGate
ctaLabel: Open Revoke permissions
ctaHref: /revoke
---

## Hard limits versus Farmhand promises

Frog Farm separates **hard on-chain limits** from **off-chain Farmhand behavior**. Knowing which layer enforces which rule keeps expectations honest.

| Layer | Enforced by | What it guarantees |
| --- | --- | --- |
| **Owner-only withdrawals** | Your vault smart contract | Agents can never move funds out of your vault or hold your keys. |
| **Signed work permit** | Your vault smart contract | Pair, per-trade cap, total budget, 6-hour trade window, and expiry. |
| **The price check** | Your vault smart contract | Fills cannot land worse than the Chainlink price minus your allowed spread. |
| **Signals, rules, model, and safeguards** | The Farmhand software | How the Farmhand decides when to trade, hold back on news, or park itself. |

:::callout rule | The fence is the contract
Your permit and the price check are the hard limits. Everything before that fence is the Farmhand's own promise.
:::

## What agents can never do

Because your vault contract separates owner functions from operator execution, no Farmhand can ever:

- Withdraw or transfer funds out of your vault.
- Create a new permit or raise an existing limit.
- Enable new swap adapters or whitelist new tokens.
- Read, hold, or sign with your owner wallet keys.
- Run owner-only transactions without your direct wallet signature.

## What can still go wrong

Bounded permits reduce blast radius, and they do not eliminate trading risk.

- **Market losses.** A Farmhand can buy an asset fairly and the price can drop afterward. Farmhands can lose money. Your vault limits how much.
- **Bad timing or trailing holding.** A strategy can sit out a rally or trade into a choppy dip and finish behind simply holding your starting balance.
- **Blocked or missed trades.** Stale Chainlink feeds, uneven pool liquidity, or a full 6-hour window can pause or block swaps until conditions clear.
- **Strategy downtime or parked status.** A Farmhand can stop running or park itself after its own loss safeguards trigger, waiting for you to inspect and restart or revoke.

:::callout warning | Size permits for the downside
Only set a total budget and per-trade cap you are comfortable letting an agent risk. You can lower limits or revoke a permit at any time.
:::

## How to stop everything immediately

If you ever want a Farmhand to stop trading right away:

1. Open [Revoke permissions](/revoke) and sign the on-chain revoke transaction. Future trades stop immediately.
2. Open [Withdraw funds](/withdraw) whenever you want to move tokens back to your wallet.

## Next step

Meet each Farmhand on the roster in [Meet the Farmhands](/docs/meet-the-farmhands).
