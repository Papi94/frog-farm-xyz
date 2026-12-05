---
slug: activity-and-results
title: Activity and results
eyebrow: Guide 7 of 10
summary: On-chain trade history, signed reports checked in your browser, plan status, results against holding, and wallet sign-in.
readTime: 3 min read
art: pageActivity
ctaLabel: Open Activity
ctaHref: /activity
---

## On-chain activity and signed reports

The **Activity** screen pairs two kinds of records:

1. **On-chain events:** swaps, deposits, withdrawals, permission changes, and revocations, read from the blockchain.
2. **Signed reports:** each check an agent makes, signed by its reporter wallet with EIP-712. Hosted Farmhands send them on both testnets. Your own agent can send them on Hedera testnet. Base Sepolia has no intake for your own agent's reports yet.

Each report says what the agent did, such as bought, sold, or held, and why, in typed reason codes that the app turns into plain sentences. It can also say what the agent is watching for next.

:::callout rule | Verified in your browser
Before the app marks a report verified, your browser checks the reporter's signature, the operator's approval of that reporter, and the order of reports. On-chain facts always win. A verified report proves who signed it, not that its reasoning is right.
:::

## Plan status

Each set of permissions you sign starts a plan. The plan card shows where it stands:

| Status | Plain meaning |
| --- | --- |
| **Starting** | Your permissions are live. Waiting for the first signed check. |
| **Running** | The agent is checking on schedule. The card may say **Buying**, **Selling**, **Holding**, **Paused**, **Sell-only**, or **Needs cash** instead. |
| **Parked** | A safeguard paused the agent. A parked Weathervane stops trading at once by default. If you chose to sell to cash when it parks, it first sells back to cash within your permission, then stops. It stays parked until you resume it. |
| **Finished** | The plan was stopped, used its budget, reached its end date, took profit, or was replaced. Your tokens stay in your vault. |

A second badge tracks signed checks. **Live** means checks arrive on time, **Check late** means one is overdue, and **Quiet** means none has arrived for a while.

## Results compared with just holding

Results are counted from on-chain vault events and compared against **just holding** your deposits without trading. This shows whether an agent helped or fell behind simple holding over the same period.

## Wallet sign-in

**Sign in** proves to Frog Farm that you own your vault. You sign a message with your wallet. It is not a transaction, costs no gas, and moves no funds.

Sign-in is for private agent details, such as the reasons inside reports and your agent requests. Today these details are public on both testnets, so you can see them without signing in. If a network keeps them private, the app asks you to sign in with the owner wallet to see them. Sign-in never approves a trade or a permission.

## Next step

Check which networks are live and how to get test funds in [Networks and test funds](/docs/networks).
