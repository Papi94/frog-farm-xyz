# Frog Farm

Frog Farm is a DeFi smart vault that lets owners delegate specific on-chain actions to automated strategies. Each strategy, called a Farmhand, operates under permissions the vault enforces.

An owner deploys a personal vault, deposits tokens, and signs a permit for an agent: which tokens it may swap, through which routes, how much per trade and in total, how often, and until when. The vault checks every trade against that permit and against a Chainlink price floor. Only the owner can withdraw. Revoking a permit stops the agent's next trade. The agent can be a built-in Farmhand that Frog Farm runs, or the owner's own AI agent.

Live on testnets at [frogfarm.xyz](https://frogfarm.xyz). No mainnet is deployed.

| Network | Status | Swap venue |
| --- | --- | --- |
| Hedera testnet (296) | Vaults, built-in Farmhands, bring-your-own agents, signed reports, indexer | Demo `OracleSwapAdapter`, see [Hedera](#hedera) |
| Base Sepolia (84532) | Vaults and the Uniswap v3 adapter; bring-your-own agents in a limited mode | Uniswap v3 through `UniswapV3Adapter` |
| Base, Hedera mainnet | Not deployed | |

## How the agents decide

Every agent goes through the same pipeline. Whatever the decision layer proposes, the vault enforces the owner's permit and the price floor on-chain, so a wrong or hostile decision can at most make a trade the permit already allows.

1. **Signals.** Typed readings with a source, a timestamp and a maximum age: Chainlink rounds over RPC, Coinbase Exchange public prices and candles, and the News Gate's sources (an FOMC and CPI calendar, DefiLlama hacks, USDT candles, GDELT). Sources bound time and response size and parse strictly ([`backend/farmhand/sdk/sources`](backend/farmhand/sdk/sources)). No headline or free text reaches a decision.
2. **Rules.** Each built-in Farmhand is a versioned rulebook in Go. It reads a snapshot and returns only an intent (hold, buy or sell the focus asset, with a size request) and typed reasons such as `below-high` with a percentage and a price. It cannot set a route, a minimum output, a recipient or a grant ([`farmhand/sdk/strategy.go`](backend/farmhand/sdk/strategy.go), [`intent.go`](backend/farmhand/sdk/intent.go), [`reason.go`](backend/farmhand/sdk/reason.go)).
3. **Checks before and after the rules.** The SDK engine settles each tick in a fixed order, and the first stage that says no wins: the permit (live, unexpired, budget left, a trade left in the rate window), the vault's price feeds, signal freshness, guards, the strategy, checks on its intent, the sizer, the clamp to the permit, a minimum size, and guards after sizing ([`engine.go#L275-L505`](backend/farmhand/sdk/engine.go#L275-L505)).
4. **Vetoes.** Guards can only hold or shrink a trade. The News Gate holds new buys around FOMC and CPI releases, during a stablecoin depeg, and for 72 hours after a large exchange hack; it never holds a sell ([`backend/farmhands/newsgate`](backend/farmhands/newsgate)). An optional decision model can veto a sized buy, never a sell ([`review.go#L138-L219`](backend/farmhand/sdk/review.go#L138-L219)); see [AI usage](#ai-usage).
5. **Permit and price gate.** The runner re-reads the grant, token settings, rate limit, route allowlist and balance on-chain. It takes the smaller of the engine's size and the grant's limits again, offers only routes whose hash the grant allows, and sets the minimum output to the vault's own oracle floor for that exact amount ([`policy.go#L359-L387`](backend/internal/policy/policy.go#L359-L387)). Preflights hold when gas or adapter inventory would make the trade fail.
6. **Simulation and signing.** The decision is encoded to the strict `decision.v1` schema, simulated with `eth_call` against `FrogVault.execute`, and only then signed with the scoped operator key and submitted. The vault checks everything again at execution.
7. **Signed report.** After the audit record is written, a separate reporter key signs an EIP-712 report of the decision, with typed reasons and the checks that passed, and sends it to the indexer ([`report.go#L306-L333`](backend/internal/report/report.go#L306-L333), spec in [`schemas/reports`](schemas/reports/README.md)). Reporting runs outside the trade path and never changes a decision.
8. **Journal.** The web app verifies each report's signatures in the browser and renders its reason codes as plain sentences next to the on-chain trade. On-chain facts always win over reports.

### Built-in Farmhands

- **Weathervane** (`regime-switch-2.0.0`). Holds 60 percent of its field in the asset while the daily close is in a confirmed uptrend against its 50-day average, and none after the close falls more than 3 percent below it. Inside the 3 percent band it keeps its last state. It rebalances in capped steps inside the permit ([`weathervane.go#L291-L462`](backend/farmhands/weathervane/weathervane.go#L291-L462)).
- **Trench Digger** (`trench-digger-2.0.0`). Buys dips by amounts the owner sets: a 24-hour drop, a distance below the N-day high, or a distance below the N-day average. A cooldown and a daily limit pace it, and its Coinbase price is cross-checked against Chainlink. It never sells unless the owner chose a take-profit exit ([`trenchdigger.go#L196-L240`](backend/farmhands/trenchdigger/trenchdigger.go#L196-L240), backtest in [`RESULTS.md`](backend/farmhands/trenchdigger/backtest/RESULTS.md)).
- **Blue Chip** (Stock Trader). For tokenized stocks on Base mainnet. It is not deployed, because no mainnet is.

### Bring your own agent

An owner can point their own AI agent, such as Claude Code, Codex or an OpenCode agent, at a vault. The agent reads a hosted skill and runs `frogfarm-agent`, a single Go binary that is a local stdio MCP server and a CLI with the same tools ([`backend/cmd/frogfarm-agent`](backend/cmd/frogfarm-agent/README.md)). The binary pins the factory, adapters, tokens, feeds and RPC URLs for each chain. It has no tool that uses an owner key, signs raw data or builds arbitrary calldata. The agent holds its own operator key, which can only trade inside a permit the owner signs in the web app, and a separate reporter key for signed reports. Anything else, such as a larger permit, is a request the owner reviews and signs.

> **TODO (lead):** the skill (`apps/web/public/agents/v1/0.1.0/SKILL.md`, PR #45) and the trade, report and pairing tools (PR #50) are not on `main` yet, and the `frogfarm-agent` README still lists `execute_trade` as not built. Merge both, or link the branches, before submission. Confirm the public skill URL.

### Proof on Hedera testnet

All transactions below succeeded. Each was checked on the Hedera mirror node, and the trade amounts and reasons come from the [indexer](https://indexer-hedera.frogfarm.xyz/v1/vaults/0xeA9B64646F18E6fe5970A294Cd92A988E452Fa57/activity). tUSDC has 6 decimals and tWBTC 8.

| What | Agent | Decision | Transaction |
| --- | --- | --- | --- |
| Pairing: the owner signs a permit for a bring-your-own agent (grant 8: 10 tUSDC per trade, 30 total, 2 trades per 6 hours) | DeepSeek V4.1 Flash through OpenCode, using only the hosted skill and the local MCP | | [`0xb4fb6d…6017`](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0xb4fb6dae2d35d2e2cb232183224a906951c815c1565f85ca2a358dce82906017) |
| Buy: 10 tUSDC for 0.00020016 tWBTC, floor 0.00019715 | DeepSeek agent | Its own buy signal. No signed report: the report ingest had no DNS record yet | [`0x314e3e…aa90`](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0x314e3eb3cc57536d00005ba48c6a5bdaf4f4eb06503d3221c5baef1ce17aca90) |
| Buy: 10 tUSDC for 0.00020252 tWBTC, floor 0.00019947 | DeepSeek agent | `byo-buy-signal` at $49,116.74, with signed decision and execution reports | [`0xa91561…c734`](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0xa9156155582efea0a99808f3802abf7dbd032afcf96618a5f0cbe141e195c734) |
| Sell: 0.00198275 tWBTC for 99.01 tUSDC, floor 97.52 | Weathervane, vault [`0x0e68…f74a`](https://indexer-hedera.frogfarm.xyz/v1/vaults/0x0e68d916d13aca69f8138c1f234716a6a8a5f74a/activity) | `trend-off`: the daily close of $52,752.73 was 26.04 percent below its 50-day average of $71,332.29. Signed reports | [`0x38e12c…a64b`](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0x38e12c3d968230224656fce121368b891deb693e7594f1e7008d7d84c22ca64b) |
| Buy: 50 tUSDC for 0.00100173 tWBTC, floor 0.00098664 | Trench Digger, vault `0xeA9B…Fa57` | `below-high`: $49,814.11 was 19.81 percent below the 7-day high of $62,122.55, against an 8 percent trigger. Signed reports | [`0x412002…c818`](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0x4120020e17cf4aaa7a49554ed1f55500afb1ecf807b08a741eea7edb4de3c818) |

The built-in Farmhand trades above were decided by rules alone: their reports name the provider `rules`, and no model was asked. Trench Digger and the bring-your-own agent trade the same vault under separate grants and do not coordinate.

Not built: decision records on HCS, paying for data through x402, and ERC-8004 or HCS-14 agent identity. The audit trail is the signed EIP-712 reports described above, served by our indexer.

### Hedera

On Hedera testnet, swaps go through the demo `OracleSwapAdapter` ([`contracts/src/demo`](contracts/src/demo)). Hedera testnet has no BTC liquidity we control, so the adapter fills from its own inventory of owner-minted test tokens at the Chainlink price less 0.5 percent. The vault's permit, rate limit and price floor checks are the same code as on Base. Deployments: [`deploy/records/296`](deploy/records/296). Factory `0x6b78579c70ea83507a79FC7c8ca881c7aC19272F`, `OracleSwapAdapter` `0xcfe85927E3A426608A8a69B5e907aF6349E172Ee`, tUSDC `0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb`, tWBTC `0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1`, faucet `0xc55a74307c32ba9a4E23b7DAf75536bA09e306cf`.

## Guardrails

All of these are enforced by the vault contract, so they hold even if the agent, its operator key or our backend is compromised.

- **Permits.** Each grant binds one operator to one adapter, token pair, set of allowed route hashes, per-trade cap, total budget, expiry, and rate limit (the default is 4 trades per 6 hours). `execute` checks all of them ([`FrogVault.sol#L234-L263`](contracts/src/FrogVault.sol#L234-L263)); grants are created in [`#L300-L346`](contracts/src/FrogVault.sol#L300-L346) and the rate window is counted in [`#L351-L360`](contracts/src/FrogVault.sol#L351-L360). Only the input the swap actually consumed is charged to the budget.
- **Route allowlist.** The vault accepts a route only if `keccak256(route)` is in the grant ([`FrogVault.sol#L251-L252`](contracts/src/FrogVault.sol#L251-L252)).
- **Chainlink price floor.** The minimum output is the larger of the operator's minimum and the value from both tokens' Chainlink feeds less both tokens' spreads (100 bps each by default), and never less than one raw unit. Stale or invalid rounds revert, and on L2s the sequencer must be up ([`FrogVault.sol#L388-L418`](contracts/src/FrogVault.sol#L388-L418), [`PriceFloor.sol#L27-L63`](contracts/src/libraries/PriceFloor.sol#L27-L63)). The vault checks its actual balance change against the floor ([`FrogVault.sol#L362-L383`](contracts/src/FrogVault.sol#L362-L383)). Default Farmhands refuse tokens whose oracle check is off or whose spread is above the default.
- **Owner-only money.** Only the owner can withdraw ([`FrogVault.sol#L198-L202`](contracts/src/FrogVault.sol#L198-L202)) or make arbitrary calls from the vault ([`#L206-L226`](contracts/src/FrogVault.sol#L206-L226)). Adapters send output only back to the calling vault and keep no approvals.
- **Revoke.** One owner transaction revokes grants for every later trade, including ones already proposed ([`FrogVault.sol#L186-L196`](contracts/src/FrogVault.sol#L186-L196)).
- **Human approval.** Every permit, and every change an agent requests, is signed by the owner's own wallet after the web app shows the exact grants and simulates the transaction. Agents never hold owner keys.

## Uniswap integration

Uniswap is the swap venue on Base. Developer feedback is in [FEEDBACK.md](FEEDBACK.md).

| What | Where |
| --- | --- |
| v3 adapter: SwapRouter02 `exactInput` interface | [`UniswapV3Adapter.sol#L8-L18`](contracts/src/adapters/UniswapV3Adapter.sol#L8-L18) |
| v3 adapter: the swap | [`UniswapV3Adapter.sol#L41-L65`](contracts/src/adapters/UniswapV3Adapter.sol#L41-L65) |
| Recipient fixed to the calling vault | [`UniswapV3Adapter.sol#L49`](contracts/src/adapters/UniswapV3Adapter.sol#L49), and the vault passes itself in [`FrogVault.sol#L374`](contracts/src/FrogVault.sol#L374) |
| Path must start at `tokenIn` and end at `tokenOut` | [`UniswapV3Adapter.sol#L50-L52`](contracts/src/adapters/UniswapV3Adapter.sol#L50-L52) |
| Router call with per-trade approval, reset to zero after | [`UniswapV3Adapter.sol#L54-L64`](contracts/src/adapters/UniswapV3Adapter.sol#L54-L64) |
| Route allowlist by hash | [`FrogVault.sol#L251-L252`](contracts/src/FrogVault.sol#L251-L252), stored at [`#L330-L332`](contracts/src/FrogVault.sol#L330-L332) |
| Chainlink floor passed as `amountOutMinimum` and checked on the balance change | [`FrogVault.sol#L362-L418`](contracts/src/FrogVault.sol#L362-L418), [`PriceFloor.sol#L27-L43`](contracts/src/libraries/PriceFloor.sol#L27-L43) |
| v4 adapter: PoolManager `unlock`, one exact `PoolKey`, no Universal Router or Permit2 | [`UniswapV4Adapter.sol#L61-L145`](contracts/src/adapters/UniswapV4Adapter.sol#L61-L145) |
| Go route encodings and strict v3 path validation | [`encoding.go#L18-L27`](backend/internal/route/encoding.go#L18-L27), [`#L83-L110`](backend/internal/route/encoding.go#L83-L110) |
| Go Trading API `/v1/quote` client (quote only) and quote-to-path conversion | [`route.go#L221-L287`](backend/internal/route/route.go#L221-L287), [`#L120-L160`](backend/internal/route/route.go#L120-L160) |
| Go route choice: only routes the grant allows, minimum output from the vault floor | [`policy.go#L359-L387`](backend/internal/policy/policy.go#L359-L387) |
| Web: packed v3 path, single hop, route hash | [`route.ts#L42-L95`](apps/web/src/lib/route.ts#L42-L95) |
| Web: permit routes for a hire | [`basket.ts#L90-L98`](apps/web/src/farmhands/settings/basket.ts#L90-L98), [`#L181-L185`](apps/web/src/farmhands/settings/basket.ts#L181-L185) |
| Web: QuoterV2 quote against the vault floor before signing | [`routeAvailability.ts#L35-L100`](apps/web/src/lib/routeAvailability.ts#L35-L100) |
| Unit tests: changed recipient, ungranted route, output below floor | [`FrogVault.t.sol#L472`](contracts/test/FrogVault.t.sol#L472), [`#L503`](contracts/test/FrogVault.t.sol#L503), [`#L510`](contracts/test/FrogVault.t.sol#L510), [`UniswapV3Adapter.t.sol`](contracts/test/UniswapV3Adapter.t.sol) |
| Fork tests on live Base pools (v3 NVDAc/USDC; v4 with the DynamicFee hook and without hooks) | [`BaseUniswapV3.fork.t.sol#L113-L213`](contracts/test/fork/BaseUniswapV3.fork.t.sol#L113-L213), [`BaseUniswapV4.fork.t.sol`](contracts/test/fork/BaseUniswapV4.fork.t.sol) |

### Base Sepolia deployment

From [`deploy/records/84532/deploy-1796327008.json`](deploy/records/84532/deploy-1796327008.json):

| Contract | Address | Deploy transaction |
| --- | --- | --- |
| `FrogVaultFactory` | [`0x725Ac6355fA3D7D0A722f2b32021916a16837B16`](https://sepolia.basescan.org/address/0x725Ac6355fA3D7D0A722f2b32021916a16837B16) | [`0xcd08fd…c8c8`](https://sepolia.basescan.org/tx/0xcd08fdddffbf8fbbf7cbff916f41e3b82a035d734610652c9493fca7a8aec8c8) |
| `UniswapV3Adapter` | [`0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1`](https://sepolia.basescan.org/address/0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1) | [`0x83e8ef…6922`](https://sepolia.basescan.org/tx/0x83e8efac86649d6757e1cb4662ee2ea33f7fe545f12043fb10ebdcf0068c6922) |
| Uniswap SwapRouter02 (the adapter's `router()`) | [`0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4`](https://sepolia.basescan.org/address/0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4) | |

The public USDC/WETH v3 pools on Base Sepolia price ETH far from Chainlink, so the vault's floor blocks buys through them. The numbers are in [FEEDBACK.md](FEEDBACK.md). We therefore deployed our own pool with test tokens.

> **TODO (lead):** fill in from the base-parity deployment record (`deploy/records/84532/uniswap-pool-*.json`) once it is merged:
>
> | Item | Address or transaction |
> | --- | --- |
> | tUSDC (Base Sepolia) | TODO |
> | tWBTC (Base Sepolia) | TODO |
> | Uniswap v3 tUSDC/tWBTC pool and fee tier | TODO |
> | Pool creation and liquidity transactions | TODO |
> | Vault and grant used for the swap | TODO |
> | Swap through `UniswapV3Adapter` (`Executed` event, amount in, amount out, floor) | TODO |

## Architecture and setup

```
owner wallet ──signs permits──▶ FrogVault (one per owner) ──▶ UniswapV3Adapter / UniswapV4Adapter / OracleSwapAdapter
                                   ▲  checks permit, route hash, Chainlink floor
Farmhand runner or own agent ──execute()──┘
        │ signed EIP-712 reports
        ▼
     indexer (follows the chain, verifies reports) ◀── web app (verifies again in the browser)
```

- [design.md](design.md): the vault, permits, price floor, Farmhands, signed reports, indexer and web app in full.
- [contracts/README.md](contracts/README.md): Foundry build, unit and fork tests, adapters.
- [deploy/README.md](deploy/README.md): chain configuration and deployment, including the Hedera testnet runs.
- [backend/README.md](backend/README.md): the Go orchestrator, routes, fees, preflights, the hosted fleet, and signed reports.
- [backend/farmhand/sdk/README.md](backend/farmhand/sdk/README.md) and [backend/examples/farmhand-template](backend/examples/farmhand-template/README.md): writing a new Farmhand.
- [backend/cmd/indexer/README.md](backend/cmd/indexer/README.md): the indexer and its read API.
- [backend/cmd/frogfarm-agent/README.md](backend/cmd/frogfarm-agent/README.md): the bring-your-own agent binary.
- [apps/web/README.md](apps/web/README.md): the web app.
- [schemas/README.md](schemas/README.md): settings, decision, report and BYO schemas with shared test vectors.

Quick start, with the versions pinned in each README:

```sh
git submodule update --init --recursive
(cd contracts && forge test)
(cd backend && go test ./... && go build -o bin/farmhand ./cmd/farmhand)
(cd apps/web && corepack enable pnpm && pnpm install --frozen-lockfile && pnpm test)
```

## What's new and what's reused

All code, contracts, schemas, docs and artwork in this repository were written during the event. The first commit was made on 4 December 2026 at 00:32 Asia/Bangkok, 32 minutes after hacking began.

> **TODO (owner):** confirm what existed before hacking began. We found only local setup notes outside the repository and a starter `.gitignore`, which went into the first commit.

Reused third-party code and services, none of it modified:

| Area | Dependency | Version |
| --- | --- | --- |
| Contracts | OpenZeppelin Contracts (`contracts/lib/openzeppelin-contracts`) | v5.4.0 |
| Contracts | Uniswap v4-core (`contracts/lib/v4-core`), for the v4 adapter's types and interfaces | v4.0.0 |
| Contracts | forge-std (`contracts/lib/forge-std`) | v1.11.0 |
| Contracts | Foundry and solc | Foundry 1.9 or later for fork tests, solc 0.8.28 |
| Backend | go-ethereum | v1.17.11 |
| Backend | santhosh-tekuri/jsonschema | v6.0.3 |
| Backend | Go toolchain | go1.27.4; indirect modules are listed in [`go.mod`](backend/go.mod) |
| Web | Next.js, `eslint-config-next` | 16.4.6 |
| Web | React, React DOM | 19.3.1 |
| Web | wagmi | 3.7.11 |
| Web | viem | ^2.58.8 |
| Web | TanStack Query | ^5.108.4 |
| Web (dev) | TypeScript ~5.9.3, Vitest ^4.1.12, Vite ^8.4.0, ESLint ^9.39.5, `@types/node`, `@types/react`, `@types/react-dom` | see [`package.json`](apps/web/package.json) |
| Web | TeX Gyre Bonum font | GUST Font License, shipped in `apps/web/public/fonts` |
| Tooling | Gitleaks (secret scanning hooks), pnpm | 8.30.1, 10.34.9 |
| Deployed contracts we call | Uniswap SwapRouter02, QuoterV2 and v4 PoolManager on Base; Chainlink price feeds on Base and Hedera | |
| Services | Coinbase Exchange public market data, DefiLlama, GDELT, Uniswap Trading API (optional), OpenRouter (optional), Hedera JSON-RPC relay and mirror node, Cloudflare | |

## AI usage

This project was built by its owner directing AI coding agents. The sections below say which tools did what. All work went through pull requests, and a second agent reviewed each one against [REVIEW.md](REVIEW.md) before merge.

### Development tools

Each commit written or co-written by an AI agent names the model in a `Co-Authored-By:` trailer, as [AGENTS.md](AGENTS.md) requires. Counts from `git log` on `main` (TODO (lead): refresh before submission). There are 332 commits that are not merges:

| Model and tool | Commits | Main areas |
| --- | --- | --- |
| Claude Opus 5.5 (Claude Code) | 218, plus 1 shared with Gemini | Lead and main builder: the contracts and their tests, the Go orchestrator, the Farmhand SDK and Farmhands, the News Gate, signed reports, the indexer, the hosted fleet, `frogfarm-agent`, schemas and test vectors, design.md and the other docs, deployments |
| Gemini 4 Neon (Antigravity) | 58, plus 1 shared with Claude | Web UI: the game-style screens, the Field Guide docs and their visuals, UI copy, and most of the Farmhand artwork |
| GPT-6.2-Sol (Codex) | 50 | Web data layer: live testnet reads, deposit and vault creation reviews, the Base Sepolia route check, settings validators, browser verification of signed reports, early UI screens and scene artwork |
| No AI trailer | 5 | The first repository setup commits on 4 December and one work-in-progress commit |

DeepSeek V4.1 Flash, run through OpenCode, made independent read-only reviews of pull requests. It wrote no commits.

> **TODO (owner):** the planning specs, prompts and agent briefs used to direct this work go in `docs/planning/` once you decide which to publish and they are redacted. Link the folder here.

### Runtime AI components

- **Built-in Farmhands** decide by deterministic rules. No model starts, sizes or changes a trade.
- **Decision model (optional, off by default).** Liquid's `liquid/d1.3-ultra-20261130` through OpenRouter's Decisions API can veto a Weathervane buy, never a sell. It is asked twice with the options in opposite orders, and it sees four typed facts, such as a trend-distance bucket, never prices, addresses or text ([`weathervane/model.go`](backend/farmhands/weathervane/model.go)). The Stock Trader orchestrator, used only by Blue Chip, can use the same model or TypeSafe JEV as its provider.
- **Bring-your-own agents** are the owner's own models. The Hedera proof above used DeepSeek V4.1 Flash through OpenCode. The hosted skill those agents read was written by Claude.
- **Test wallets.** In the end-to-end tests, a scripted MetaMask driver signed as the testnet owner, including the pairing transaction above. A real owner signs in their own wallet.
- **Artwork.** The illustrations in `apps/web/public/art` were generated with ImageGen from written prompt briefs ([ASSETS.md](apps/web/public/art/ASSETS.md)).

### The owner's contributions

> **TODO (owner): write this section yourself.** For example: the product idea and direction, the design decisions you made and the options you rejected, the art direction, manual testing with your own wallet, reviews and approvals, the demo video recording and your voiceover. These lines were left blank on purpose, so that nothing in them is written by an AI.

## Development

Install the [Gitleaks 8.30.1 release](https://github.com/gitleaks/gitleaks/releases/tag/v8.30.1) for your platform and run `./scripts/setup-hooks` after cloning. Put the binary on your `PATH` or set `frogfarm.gitleaksPath` in your local Git configuration to the scanner executable. See [AGENTS.md](AGENTS.md) for the contribution workflow. The hooks scan with the tracked rules in `.gitleaks/frogfarm.toml`, which add EVM private keys, keyed RPC URLs, and seed phrases to the defaults; run `./scripts/test-secret-rules` after changing them.

See [design.md](design.md) for the vault, Farmhands, and chain integration plan.
