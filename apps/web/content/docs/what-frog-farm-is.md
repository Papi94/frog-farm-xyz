---
slug: what-frog-farm-is
title: What Frog Farm is
eyebrow: Guide 1 of 10
summary: A plain overview of your vault, your own agent or a Farmhand, on-chain permissions, and how a trade runs.
readTime: 2 min read
art: pageIntro
ctaLabel: Open app
ctaHref: /
---

## The short version

Frog Farm lets a trading agent work inside limits that your own smart contract enforces. You keep custody the whole time.

- **Your vault** is a personal smart contract that only your wallet controls. Only you can withdraw.
- **Your own agent** comes first. Connect Claude Code, OpenCode, or any MCP client with the hosted Frog Farm skill.
- **Farmhands** are ready-made, automated trading agents we run for you. Weathervane and Trench Digger are live on the testnets. Today they trade test Bitcoin. You can hire one or start your own agent from a matching template.
- **Permissions** are the on-chain limits you sign for an agent: token pair, route, per-trade cap, total budget, trades per window, and expiry. You can revoke them at any time.
- **Protections** are an extra layer on top of your limits. A price check refuses trades that fill far from a fair price. It is on by default and it is not a guarantee.
- **Signed reports** explain what an agent checked and why. Your browser verifies each signature.

:::callout warning | Risk
Agents can lose money. Your vault limits how much.
:::

## Get started

1. **Connect wallet.** Use your own browser wallet. Frog Farm never holds your keys.
2. **Get test funds.** Connect your wallet, then open **Get test funds** from the wallet menu. See [Networks and test funds](/docs/networks).
3. **Create vault.** Deploy your personal vault on **Hedera testnet** or **Base Sepolia**.
4. **Deposit.** Move tokens from your wallet into your vault on the **Vault** screen.
5. **Choose an agent.** Pair your own agent on **Agents**, or hire Weathervane or Trench Digger on **Farmhands**. Either way, you sign the limits.

## How a trade moves from agent to vault

Every trade runs through the agent's own checks first. Then your vault checks its on-chain limits before any tokens move.

The example below uses the two Farmhands. Your own agent goes through the same vault checks. Switch between **Weathervane** and **Trench Digger**, or test a News Gate pause and vault blocks.

:::viz trade-journey
:::

## The agents at a glance

:::viz roster-brief
:::

## Next step

Read [Your vault](/docs/your-vault) to create and fund your vault before you connect an agent.
