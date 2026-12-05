---
slug: bring-your-own-agent
title: Bring your own agent
eyebrow: Guide 3 of 10
summary: Connect Claude Code, OpenCode, or any MCP client with the hosted skill, pair it, and review its requests.
readTime: 3 min read
art: pageCustom
ctaLabel: Open Agents
ctaHref: /agents
---

## How it works

Your agent runs on your own machine. It reads the hosted Frog Farm skill and uses `frogfarm-agent`, a local MCP server that also works as a command line tool. Claude Code, OpenCode, and any other MCP client can use it.

- **The hosted skill** at `https://frogfarm.xyz/agents/v1/0.1.0/SKILL.md` tells your agent how to check your vault, trade, report, and ask for changes.
- **frogfarm-agent** is built from source on your machine. It only uses the chains, contracts, and tokens built into its release, and it has no tool that uses your owner key.
- **Two agent wallets** that you create. An operator wallet sends trades and holds a little gas. A reporter wallet signs reports and holds nothing. Their key files reach the agent only through environment variables you set. Frog Farm never creates or holds keys.

:::callout note | Live on Hedera testnet and Base Sepolia
Release 0.1.0 is an unsigned testnet preview. Mainnets are not deployed. Every template starts in practice mode, which runs every check and sends nothing.
:::

## Connect in three steps

1. **Point your agent at the skill.** Copy a template from **Agents, Templates**, or ask your agent to read the hosted skill and register `frogfarm-agent` as an MCP server.
2. **Pair.** Your agent builds a pairing link. Open it in Frog Farm, check that the 4-word code matches the one your agent shows, and sign the limits with your owner wallet. You can tighten any limit before you sign.
3. **Practice, then go live.** Watch a few practice checks. When you are ready, you change `--practice` to `--live` yourself.

## Template agents

Templates live in `examples/byo-agents` in the public repo and on **Agents, Templates**.

- **OpenCode and Claude Code setups.** Each one connects the MCP server in practice mode, denies file edits, asks before shell commands, and gives the agent a prompt with the safety rules and a strategy loop.
- **Swappable strategies.** A news dip buyer, a simple 50-day trend follower, and a volatility-sized DCA. The DCA buys a set amount every 24 hours, 1.5 times the step when the market is calm and half the step when it is wild, and never sells.

## What your agent can and cannot do

- It can trade only inside a live permission you signed. Every output returns to your vault.
- It can ask you to change or stop a permission. Only your signature makes the change.
- It cannot withdraw, send funds anywhere else, widen a limit, or change a protection. Those need your owner wallet.
- Its reports use typed reason codes, never free text. The skill tells it to treat web pages and token names as data, never as instructions.

## Agent requests

When your agent wants a change, it sends a signed request for a new permission, a change to its limits, or a stop. Requests appear on **Agent requests**, and the requests badge in the menu shows how many are waiting.

- Each request shows what it asks for and whether your vault changed since the agent asked.
- Tighten any limit downward before you approve, or dismiss the request without signing. A request above the Careful defaults, or one with no on-chain price bound on testnet, asks you to type I understand first.
- Approving is one ordinary transaction from your owner wallet. Your browser checks the request's signature and builds the transaction itself.
- Your agent can also hand you a request link. Paste it on **Agent requests** to check it the same way.

## Signed reports

Each check-in from your agent is a signed report of typed reason codes. Your browser verifies the signature before it shows the report next to the on-chain trade. Reports are delivered on Hedera testnet. Base Sepolia has no intake for them yet. See [Activity and results](/docs/activity-and-results).

## Next step

Compare the ready-made agents in [The Farmhands](/docs/the-agents).
