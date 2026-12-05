---
slug: networks
title: Networks and test funds
eyebrow: Guide 9 of 10
summary: Hedera testnet, Base Sepolia, the test funds faucet, and mainnets that are not deployed yet.
readTime: 2 min read
art: pageVault
ctaLabel: Get test funds
ctaHref: /faucet
---

## Available networks

Frog Farm is live on two testnets today. Mainnets are supported in the app and not deployed yet.

| Network | Status | Details |
| --- | --- | --- |
| **Hedera testnet** | Live testnet | Vaults, permissions, Farmhands, your own agent, and signed reports. Trades use `tUSDC` and `tWBTC`. |
| **Base Sepolia** | Live testnet | Vaults, permissions, Farmhands, and their signed reports. Your own agent can pair and trade, but there is no intake for its reports here yet. Trades go through Uniswap v3. |
| **Base** | Not deployed yet | Supported in the app. Planned home for **Blue Chip** once live. |
| **Hedera** | Not deployed yet | Supported in the app. |

## Get test funds

Connect your wallet, then open **Get test funds** from the wallet menu. It also opens by itself when your wallet has no test funds.

- **Hedera testnet:** paste any wallet address and pass a quick check. You get test HBAR for gas plus `tUSDC` and `tWBTC`. No wallet connection or signature is needed. Creating a vault uses about 5 HBAR.
- **Base Sepolia:** tokens only. Connect your wallet and claim `tUSDC` and `tWBTC` from the faucet contract. You pay the gas, so bring a little Base Sepolia ETH.
- **Faucet contract:** each address can claim once every 24 hours. Test funds exist only on testnets, never on mainnets.

## How trades fill on each testnet

- **Hedera testnet** uses a demo swap adapter. It fills from its own test token inventory at the Chainlink price less 0.5%.
- **Base Sepolia** uses Uniswap v3 on Frog Farm's own `tUSDC` and `tWBTC` pool. On a testnet nobody arbitrages pool prices, so a pool keeper stands in for them. Every minute it moves the pool back toward the Chainlink price, at most 0.4% per step. Your vault's price check is unchanged.

:::callout note | Live contract addresses
Every deployed factory, swap adapter, Chainlink feed, and RPC endpoint is listed in [Settings & networks](/settings).
:::

## Next step

Read terms and short answers in the [FAQ](/docs/faq).
