# Frog Farm

**Let an agent trade for you. From your own vault, inside the limits you set.**

[Live app](https://frogfarm.xyz) · Demo video: VIDEO_LINK_TBD · [Docs](docs/DETAILS.md) · [Planning docs](docs/planning/README.md) · [Feedback](FEEDBACK.md)

<img src="apps/web/public/og/frog-farm-1200x630.jpg" alt="Frog Farm artwork: the owner at the fence while two Farmhands work the field" width="720">

## What it is

Frog Farm lets an AI agent trade from a vault contract you own, and the vault checks every trade on-chain against the limits you set. Bring your own agent, such as Claude Code or OpenCode, or hire a Farmhand, a trading agent that Frog Farm runs. Agents can lose money, and your vault limits how much. It is live on Hedera testnet and Base Sepolia, where test tokens have no real value.

## How it works

1. **Deploy a vault.** Create your own vault at [frogfarm.xyz](https://frogfarm.xyz) and deposit test tokens. The **Get test funds** pop-up gives free HBAR, tUSDC and tWBTC.
2. **Set the rules.** Sign one permission per agent: tokens, route, amount per trade and in total, how often, and until when.
3. **Pick an agent.** Hire a Farmhand under **Agents > Ready-made**, or pair your own agent under **Set up**. Trades and signed reports appear on the vault's **Activity** tab.
4. **Extend it.** Your agent can build and propose a new adapter for another venue or action. You approve it before any permission can use it.

Where each part runs, and which swap venue each chain uses, is in [DETAILS.md](docs/DETAILS.md#networks).

## Live proof

Every transaction below succeeded on testnet. The full tables, with each agent's reasons and vault links, are in [DETAILS.md](docs/DETAILS.md#proof-on-testnet).

**Hedera testnet**

| What | Agent | Transaction |
| --- | --- | --- |
| Pairing: the owner signs grant 8, 10 tUSDC per trade, 30 total | Bring-your-own agent, DeepSeek V4.1 Flash through OpenCode | [`0xb4fb6d…6017`](https://hashscan.io/testnet/transaction/0xb4fb6dae2d35d2e2cb232183224a906951c815c1565f85ca2a358dce82906017) |
| Buy: 10 tUSDC for 0.00020016 tWBTC | Bring-your-own agent | [`0x314e3e…ca90`](https://hashscan.io/testnet/transaction/0x314e3eb3cc57536d00005ba48c6a5bdaf4f4eb06503d3221c5baef1ce17aca90) |
| Buy: 10 tUSDC for 0.00020252 tWBTC, with signed reports | Bring-your-own agent | [`0xa91561…c734`](https://hashscan.io/testnet/transaction/0xa9156155582efea0a99808f3802abf7dbd032afcf96618a5f0cbe141e195c734) |
| Buy: 10 tUSDC for 0.00023898 tWBTC, 30.33 percent below the 7-day high. The trade in the demo video. | Bring-your-own agent, [`news-dip-buyer`](examples/byo-agents/strategies/news-dip-buyer.md) strategy | [`0x0d8bd2…607e`](https://hashscan.io/testnet/transaction/0x0d8bd2142aa6a270d0d5187f96fa7ab20f121eebcf63003ee2b4c441254c607e) |
| Sell: 0.00198275 tWBTC for 99.01 tUSDC, trend off | Weathervane (Farmhand) | [`0x38e12c…a64b`](https://hashscan.io/testnet/transaction/0x38e12c3d968230224656fce121368b891deb693e7594f1e7008d7d84c22ca64b) |
| Buy: 50 tUSDC for 0.00100173 tWBTC, 19.81 percent below the 7-day high | Trench Digger (Farmhand) | [`0x412002…c818`](https://hashscan.io/testnet/transaction/0x4120020e17cf4aaa7a49554ed1f55500afb1ecf807b08a741eea7edb4de3c818) |

**Base Sepolia, through Uniswap v3**

| What | Agent | Transaction |
| --- | --- | --- |
| Demo buy: 50 tUSDC for 0.00100955 tWBTC | Deployer, as the demo vault's operator | [`0x718114…9fc2`](https://sepolia.basescan.org/tx/0x7181143ad4bc65507a049cb8e86e3582d4bfd5b43756d52b58f7cf7efb319fc2) |
| Demo sell: 0.00100955 tWBTC for 49.949609 tUSDC | Deployer, as the demo vault's operator | [`0x64f04f…9ba9`](https://sepolia.basescan.org/tx/0x64f04f4da4d292cd8eec565a08aa20dfdc74093f90e688745e6c0dfb9fb79ba9) |
| Buy: 10 tUSDC for 0.00020191 tWBTC on a 5.53 percent 24-hour drop | Trench Digger (Farmhand) | [`0x7ba9ea…ada9`](https://sepolia.basescan.org/tx/0x7ba9ea63dd31513f0a0510f09a5c85c9824f5f8ea8663bd42b4056baf65aada9) |
| Swap through the TWAP-guarded adapter: 5 tUSDC for 0.00011472 tWBTC | Bring-your-own agent | [`0x1ff1ae…4efc`](https://sepolia.basescan.org/tx/0x1ff1ae70d037e92a06f0357e25f72a78bc8d70e5107fec77c40b751d5f044efc) |
| Aave V3 supply through an agent-built adapter: 10 USDC for 9.999999 aUSDC | Operator `0xd24f…92f2` | [`0xddc904…70b7`](https://sepolia.basescan.org/tx/0xddc904d22f2d88af2c0aacb225282f811d0c17341101feb5ee4aca5a2fac70b7) |

## Safety model

Unaudited, testnets only. The limits live in the vault contract, so they hold even if the agent, its key or our backend is compromised.

- **Only the owner withdraws.** No operator, adapter or agent can withdraw or make arbitrary calls from the vault.
- **Limits on-chain.** Each grant sets a per-trade cap, a total budget, a rate limit, an expiry and the allowed routes. `execute` checks all of them.
- **Exact approvals.** For each swap the vault approves the adapter for exactly the trade amount, then resets it to zero. Deposits are a plain transfer with no ERC-20 approval.
- **Output must land in the vault.** Adapters send output only back to the calling vault.
- **Chainlink floor, optional and on by default.** A trade that fills too far below the Chainlink price reverts.
- **TWAP guard on Base.** Grants through the guarded Uniswap adapter also block a pool price pushed away from its own 300-second TWAP.
- **One-transaction revoke.** Revoke a permission and the agent's next trade fails.
- **The agent's wallet holds only gas.** It holds a small gas float and never your funds.

Line-by-line links, the trust model and its caveats, and the verified contracts are in [DETAILS.md](docs/DETAILS.md#trust-model).

### Try to break it

These calls simulate trades as the house operator against grant 1 on the Weathervane vault on Hedera testnet. `cast call` only simulates, so nothing is signed or sent. Each revert was checked against the live vault on 5 December 2026.

```sh
RPC=https://testnet.hashio.io/api
VAULT=0x0e68d916d13aca69f8138c1f234716a6a8a5f74a
OP=0x8959eCE1CC5B6B330598141D82258E96c45Fd05b
TUSDC=0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb
TWBTC=0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1
TWETH=0x5F6fCb60b25A0835C7c2e4bfaa1dE8fA440aA8b7
EXEC="execute(uint256,uint256,uint256,bytes,uint256)"

# The grant: operator, adapter, tokenIn, tokenOut, per-trade cap, budget, spent, expiry, revoked, trades per window, window seconds, ...
cast call $VAULT "getGrant(uint256)((address,address,address,address,uint256,uint256,uint256,uint64,bool,uint32,uint32,uint64,uint32))" 1 --rpc-url $RPC

# Over the per-trade cap, 100.000001 tUSDC: reverts with AmountAboveTradeLimit(), data 0xeeaec8a6
cast call $VAULT "$EXEC" 1 100000001 0 $(cast concat-hex $TUSDC $TWBTC) 1900000000 --from $OP --rpc-url $RPC

# A token the grant does not cover, tUSDC to tWETH: reverts with RouteNotAllowed(bytes32), data 0x09b88399…
cast call $VAULT "$EXEC" 1 10000000 0 $(cast concat-hex $TUSDC $TWETH) 1900000000 --from $OP --rpc-url $RPC

# Withdraw to the operator: reverts with OwnableUnauthorizedAccount(address), data 0x118cdaa7…
cast call $VAULT "withdraw(address,address,uint256)" $TUSDC $OP 1 --from $OP --rpc-url $RPC

# Control: 10 tUSDC through the granted route simulates without a revert and returns the tWBTC output
cast call $VAULT "$EXEC(uint256)" 1 10000000 0 $(cast concat-hex $TUSDC $TWBTC) 1900000000 --from $OP --rpc-url $RPC
```

The app runs the same checks for any vault: open **Try to break it** on a vault's **Permissions** tab. More in [DETAILS.md](docs/DETAILS.md#try-to-break-it).

## How the agents decide

Whatever an agent decides, the vault enforces the owner's permission. A wrong or hostile decision can at most make a trade the permission already allows.

**Farmhands** run on testnet only and decide by deterministic rules. No model starts, sizes or changes a trade.

- **Weathervane** holds 60 percent of its budget in the asset during a confirmed uptrend against the 50-day average, and none after a fall of more than 3 percent below it.
- **Trench Digger** buys dips by amounts the owner sets, paced by a cooldown and a daily limit.
- Each tick passes typed signals, the rulebook, a News Gate veto and the permission and price checks. It is simulated before it is signed, then reported. See [the pipeline](docs/DETAILS.md#how-the-agents-decide).

**Bring your own agent.** Paste one prompt into Claude Code, Codex or OpenCode. The agent reads the hosted [`SKILL.md`](https://frogfarm.xyz/agents/v1/0.1.0/SKILL.md) and runs [`frogfarm-agent`](backend/cmd/frogfarm-agent/README.md), a binary pinned by a signed release manifest that is both a local MCP server and a CLI. It builds a pairing link with a 4-word fingerprint, and you sign the permission in your own wallet. The agent starts in practice mode, goes live only when you say so, and sends signed reports of its decisions. Its model makes the trading decision, for example with the [`news-dip-buyer`](examples/byo-agents/strategies/news-dip-buyer.md) strategy. Details and release verification: [DETAILS.md](docs/DETAILS.md#bring-your-own-agent).

## Extend it

An agent can add a venue or action through an adapter it builds from the [template](examples/adapters/template), deploys and verifies on Sourcify. The owner's browser re-checks the adapter from the chain and Sourcify, and the owner enables it with `setAdapter`. A normal permission can then name it, and the vault checks every trade through it. Example: the [Aave V3 supply adapter](examples/adapters/aave-v3-supply), live on Base Sepolia. Testnets only; see [DETAILS.md](docs/DETAILS.md#extend-it-agent-built-adapters).

## Uniswap integration

Uniswap is the swap venue on Base Sepolia. On Base mainnet, which is not deployed, it is covered only by fork tests against live pools. Developer feedback is in [FEEDBACK.md](FEEDBACK.md).

| What | Where |
| --- | --- |
| v3 adapter: SwapRouter02 `exactInput` interface | [`UniswapV3Adapter.sol#L8-L18`](contracts/src/adapters/UniswapV3Adapter.sol#L8-L18) |
| v3 adapter: the swap | [`UniswapV3Adapter.sol#L46-L77`](contracts/src/adapters/UniswapV3Adapter.sol#L46-L77) |
| Recipient fixed to the calling vault | [`UniswapV3Adapter.sol#L54`](contracts/src/adapters/UniswapV3Adapter.sol#L54), and the vault passes itself in [`FrogVault.sol#L488`](contracts/src/FrogVault.sol#L488) |
| Path must start at `tokenIn` and end at `tokenOut` | [`UniswapV3Adapter.sol#L55-L57`](contracts/src/adapters/UniswapV3Adapter.sol#L55-L57) |
| Router call with per-trade approval, reset to zero after | [`UniswapV3Adapter.sol#L60-L71`](contracts/src/adapters/UniswapV3Adapter.sol#L60-L71) |
| Route allowlist by hash | [`FrogVault.sol#L308-L309`](contracts/src/FrogVault.sol#L308-L309), stored at [`#L408-L410`](contracts/src/FrogVault.sol#L408-L410) |
| Chainlink floor, on by default, passed as `amountOutMinimum` and checked on the balance change | [`FrogVault.sol#L476-L536`](contracts/src/FrogVault.sol#L476-L536), [`PriceFloor.sol#L37-L58`](contracts/src/libraries/PriceFloor.sol#L37-L58) |
| TWAP guard: spot against the 300-second TWAP, per-vault owner settings | [`GuardedUniswapV3Adapter.sol`](contracts/src/adapters/GuardedUniswapV3Adapter.sol), settings at [`#L316-L322`](contracts/src/adapters/GuardedUniswapV3Adapter.sol#L316-L322), fork test [`BaseSepoliaGuardedDemo.fork.t.sol`](contracts/test/fork/BaseSepoliaGuardedDemo.fork.t.sol) |
| v4 adapter, not deployed, fork-tested on Base mainnet: PoolManager `unlock`, one exact `PoolKey`, no Universal Router or Permit2 | [`UniswapV4Adapter.sol#L66-L154`](contracts/src/adapters/UniswapV4Adapter.sol#L66-L154) |
| Go route encodings and strict v3 path validation | [`encoding.go#L18-L27`](backend/internal/route/encoding.go#L18-L27), [`#L83-L110`](backend/internal/route/encoding.go#L83-L110) |
| Go Trading API `/v1/quote` client and quote-to-path conversion. It is optional and unit-tested against the documented response shape. It has not run against the live API. | [`route.go#L221-L287`](backend/internal/route/route.go#L221-L287), [`#L120-L160`](backend/internal/route/route.go#L120-L160) |
| Go route choice: only routes the grant allows, minimum output from the vault floor | [`policy.go#L405-L453`](backend/internal/policy/policy.go#L405-L453), inside the whole decision at [`#L282-L496`](backend/internal/policy/policy.go#L282-L496) |
| Web: packed v3 path, single hop, route hash | [`route.ts#L42-L95`](apps/web/src/lib/route.ts#L42-L95) |
| Web: permission routes for a hire | [`basket.ts#L94-L102`](apps/web/src/farmhands/settings/basket.ts#L94-L102), [`#L201-L205`](apps/web/src/farmhands/settings/basket.ts#L201-L205) |
| Web: QuoterV2 quote against the vault floor before signing | [`routeAvailability.ts#L42-L107`](apps/web/src/lib/routeAvailability.ts#L42-L107) |
| Unit tests: changed recipient, ungranted route, output below floor | [`FrogVault.t.sol#L480`](contracts/test/FrogVault.t.sol#L480), [`#L511`](contracts/test/FrogVault.t.sol#L511), [`#L518`](contracts/test/FrogVault.t.sol#L518), [`UniswapV3Adapter.t.sol`](contracts/test/UniswapV3Adapter.t.sol) |
| Fork tests on live Base pools: v3 NVDAc/USDC, and v4 with and without the DynamicFee hook | [`BaseUniswapV3.fork.t.sol#L113-L213`](contracts/test/fork/BaseUniswapV3.fork.t.sol#L113-L213), [`BaseUniswapV4.fork.t.sol`](contracts/test/fork/BaseUniswapV4.fork.t.sol) |

### Base Sepolia deployment

Core contracts are from [`deploy/records/84532/deploy-1796327008.json`](deploy/records/84532/deploy-1796327008.json); the rest were checked on Base Sepolia over RPC. The public USDC/WETH pools price ETH far from Chainlink, so we created our own pool with test tokens. Pool keeper, demo vault and TWAP guard notes are in [DETAILS.md](docs/DETAILS.md#uniswap-on-base-sepolia).

| Contract | Address | Source | Deploy transaction |
| --- | --- | --- | --- |
| `FrogVaultFactory` | [`0x725Ac6355fA3D7D0A722f2b32021916a16837B16`](https://sepolia.basescan.org/address/0x725Ac6355fA3D7D0A722f2b32021916a16837B16) | [Sourcify](https://repo.sourcify.dev/84532/0x725Ac6355fA3D7D0A722f2b32021916a16837B16) | [`0xcd08fd…c8c8`](https://sepolia.basescan.org/tx/0xcd08fdddffbf8fbbf7cbff916f41e3b82a035d734610652c9493fca7a8aec8c8) |
| `UniswapV3Adapter` | [`0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1`](https://sepolia.basescan.org/address/0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1) | [Sourcify](https://repo.sourcify.dev/84532/0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1) | [`0x83e8ef…6922`](https://sepolia.basescan.org/tx/0x83e8efac86649d6757e1cb4662ee2ea33f7fe545f12043fb10ebdcf0068c6922) |
| `GuardedUniswapV3Adapter`, oracle-optional profile | [`0x21f1e528B6e33041dc5C29975D981cDc58aCD470`](https://sepolia.basescan.org/address/0x21f1e528B6e33041dc5C29975D981cDc58aCD470) | [Sourcify exact match](https://repo.sourcify.dev/84532/0x21f1e528B6e33041dc5C29975D981cDc58aCD470) | [`0x2cb5d3…b1d8`](https://sepolia.basescan.org/tx/0x2cb5d34fa7d59b17ac29937de0d435e6fdb2ff13e32228babd775f9bc03cb1d8) |
| `AaveV3SupplyAdapter` | [`0x53f83578D4CB189659D8ec6192879Cc6A6f47736`](https://sepolia.basescan.org/address/0x53f83578D4CB189659D8ec6192879Cc6A6f47736) | [Sourcify](https://repo.sourcify.dev/84532/0x53f83578D4CB189659D8ec6192879Cc6A6f47736) | |
| tUSDC, 6 decimals | [`0x3d69FDCfe14ba14b977EfacD3472aaBac75272C4`](https://sepolia.basescan.org/address/0x3d69FDCfe14ba14b977EfacD3472aaBac75272C4) | [Sourcify](https://repo.sourcify.dev/84532/0x3d69FDCfe14ba14b977EfacD3472aaBac75272C4) | |
| tWBTC, 8 decimals | [`0xa69Ff65644C5C16DE3b0295d6875F9e5fF7EF6B5`](https://sepolia.basescan.org/address/0xa69Ff65644C5C16DE3b0295d6875F9e5fF7EF6B5) | [Sourcify](https://repo.sourcify.dev/84532/0xa69Ff65644C5C16DE3b0295d6875F9e5fF7EF6B5) | |
| Uniswap v3 tUSDC/tWBTC pool, 0.05% fee, from the Uniswap v3 factory | [`0x4561155Fb461E7556006aA4172EC57a90CBb2321`](https://sepolia.basescan.org/address/0x4561155Fb461E7556006aA4172EC57a90CBb2321) | | |
| Uniswap SwapRouter02, the adapter's `router()` | [`0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4`](https://sepolia.basescan.org/address/0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4) | | |

### Hedera testnet deployment

From [`deploy/records/296`](deploy/records/296). Hedera testnet has no BTC liquidity we control, so swaps fill from the demo `OracleSwapAdapter` at the Chainlink price less 0.5 percent. The vault code is the same as on Base Sepolia.

| Contract | Address |
| --- | --- |
| `FrogVaultFactory` | [`0x6b78579c70ea83507a79FC7c8ca881c7aC19272F`](https://repo.sourcify.dev/296/0x6b78579c70ea83507a79FC7c8ca881c7aC19272F) |
| `OracleSwapAdapter` | [`0xcfe85927E3A426608A8a69B5e907aF6349E172Ee`](https://repo.sourcify.dev/296/0xcfe85927E3A426608A8a69B5e907aF6349E172Ee) |
| tUSDC | [`0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb`](https://repo.sourcify.dev/296/0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb) |
| tWBTC | [`0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1`](https://repo.sourcify.dev/296/0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1) |
| `TestnetFaucet` | [`0xc55a74307c32ba9a4E23b7DAf75536bA09e306cf`](https://repo.sourcify.dev/296/0xc55a74307c32ba9a4E23b7DAf75536bA09e306cf) |

All 29 deployed testnet contracts are exact matches on Sourcify. The full list is in [DETAILS.md](docs/DETAILS.md#verified-contracts).

## Architecture and setup

```
owner wallet ──signs permissions──▶ FrogVault (one per owner) ──▶ UniswapV3Adapter / UniswapV4Adapter / OracleSwapAdapter
                                       ▲  checks permission, route hash, Chainlink floor (on by default)
Farmhand runner or own agent ──execute()──┘
        │ signed EIP-712 reports
        ▼
     indexer (follows the chain, verifies reports) ◀── web app (verifies again in the browser)
```

- **Contracts** ([contracts/README.md](contracts/README.md)): the vault, factory and adapters, with Foundry unit and fork tests. Deployment is in [deploy/README.md](deploy/README.md).
- **frogfarm-agent** ([backend/cmd/frogfarm-agent/README.md](backend/cmd/frogfarm-agent/README.md)): the bring-your-own agent binary, a local MCP server and CLI.
- **Farmhands SDK** ([backend/farmhand/sdk/README.md](backend/farmhand/sdk/README.md), [template](backend/examples/farmhand-template/README.md)): the Go engine and rulebooks behind the hosted Farmhands. The orchestrator and fleet are in [backend/README.md](backend/README.md).
- **Indexer** ([backend/cmd/indexer/README.md](backend/cmd/indexer/README.md)): follows the chain, verifies signed reports and serves the read API.
- **Web app** ([apps/web/README.md](apps/web/README.md)): Next.js app that verifies reports again in the browser.
- **Schemas** ([schemas/README.md](schemas/README.md)) and the full design in [design.md](design.md).

Test, build and run, with the versions pinned in each README:

```sh
git submodule update --init --recursive
(cd contracts && forge test)
(cd backend && go test ./... && go build -o bin/farmhand ./cmd/farmhand)
(cd apps/web && corepack enable pnpm && pnpm install --frozen-lockfile && pnpm test)
(cd apps/web && pnpm dev)   # web app at http://localhost:3000
(cd backend && go build ./cmd/indexer && ./indexer --config config/indexer.example.json)
```

## What's new and what's reused

All first-party code, contracts, schemas, docs and artwork in this repository were committed during the event; the Git history starts with the first commit below. The third-party code below is not ours and is used as published. The first commit was made on 4 December 2026 at 00:32 Asia/Bangkok, 32 minutes after hacking began.

**Before the hackathon** (in the owner's words): Before the hackathon I only had an idea, I picked the name Frog Farm and bought the domain. Nothing was set up on it and no code, designs or notes existed.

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
| Deployed contracts we call | Uniswap SwapRouter02, QuoterV2 and the v3 factory and position manager on Base Sepolia; SwapRouter02 and v4 PoolManager on Base mainnet in fork tests only; Chainlink price feeds on Base Sepolia and Hedera testnet | |
| Services | Coinbase Exchange public market data, DefiLlama, GDELT, Uniswap Trading API (optional), OpenRouter (optional), Hedera JSON-RPC relay and mirror node, Cloudflare | |

## AI usage

The owner built this project by directing AI coding agents. Work went through pull requests. The workflow in [AGENTS.md](AGENTS.md) has a separate agent review each pull request against [REVIEW.md](REVIEW.md). Only some pull requests have that verdict posted on GitHub.

**Development tools.** Each commit an AI agent wrote or co-wrote names the model in a `Co-Authored-By:` trailer. Counts are from `main` at `bf17464`, which has 613 commits that are not merges:

| Model and tool | Commits | Main areas |
| --- | --- | --- |
| Claude Opus 5.5 (Claude Code) | 402, plus 1 shared with Gemini | Lead and main builder: contracts, Go backend, Farmhands, indexer, `frogfarm-agent`, schemas, docs, deployments |
| Gemini 4 Neon (Antigravity) | 113, plus 1 shared with Claude | Web UI, Field Guide docs, UI copy, most Farmhand artwork |
| GPT-6.2-Sol (Codex) | 92 | Web data layer, live testnet reads, report verification in the browser, early UI and scene artwork |
| No AI trailer | 5 | The first setup commits and one work-in-progress commit |

DeepSeek V4.1 Flash, run through OpenCode, made read-only pull request reviews and wrote no commits. The planning docs are in [docs/planning](docs/planning/README.md).

**Runtime AI.** Farmhands decide by rules alone. An optional decision model, off by default, can veto a Weathervane buy, never a sell. Bring-your-own agents use the owner's own model; the Hedera proof used DeepSeek V4.1 Flash, and Claude wrote the hosted skill. A scripted MetaMask driver signed as the testnet owner in tests. The artwork was generated with ImageGen. Full detail: [DETAILS.md](docs/DETAILS.md#ai-usage-in-full).

### My contributions

I started with the idea of building a marketplace where ai agents could safely trade on behalf of users and do pretty much any action on-chain, and my goal was to build the guardrails around that.

At 12 am my time, which was 12 pm eastern when the hackathon started, I dictated the idea to chatgpt and went back and forth with it a bunch of times until I had a plan. Then I did mock-ups of how I wanted the web app to look, started the repo with codex and started staging all the code and assets. I got the first version of the site done but I wasn't happy with it, so I kept refining it and eventually redesigned the whole thing to look like a game, inspired by the defi food farms from around 2020. That was a really nostalgic time for me in crypto and I miss when we didn't take ourselves so seriously, which is a big part of why I built this.

As I built it I struggled to find deterministic strategies that made sense and that people would actually want an agent trading for them. After building some and backtesting the ones I could roll out, I decided to keep the built-in farmhands on testnet as an option for people to try. Then I focused on making bring your own agent a first-party feature. A lot of my work went into the pairing flow, how you go from a coding tool to an agent registered on your vault in Frog Farm, and making that really seamless. I also spent a lot of time on the indexer and the design of how it all fits together.

After the initial structure was built, I built an ai machine to orchestrate agents. I used claude code as my orchestrator, and it delegated work to my other agents. I used deepseek for code reviews. I wrote a review standard for deepseek to follow, used it to keep iterating on the app, and kept refining it as I put focus hours into fixing bugs and making the app better. The ideation, the design, the architecture and how it all fits together came out of many hours of iterating and coordinating with my orchestration stack. I used multiple ai tools, antigravity, claude code, codex and opencode, and played each one to its strengths to build a somewhat polished experience.

I directed the work and reviewed it with my coding agents. I built the workflows for the agents to go through, and I spent a lot of focus hours iterating with them, testing the app, and refining the flows, the feel and the design. I also outlined how I wanted the demo video to go and did the voiceover myself, and I used ai to help build the visuals and keep the video short while still showing all the features I wanted.

## Development

Work goes through pull requests, as [AGENTS.md](AGENTS.md) describes. After cloning, install the [Gitleaks 8.30.1 release](https://github.com/gitleaks/gitleaks/releases/tag/v8.30.1) for your platform, put it on your `PATH` or set `frogfarm.gitleaksPath` in your local Git configuration to the scanner executable, and run `./scripts/setup-hooks`. The hooks scan with the tracked rules in `.gitleaks/frogfarm.toml`, which add EVM private keys, keyed RPC URLs and seed phrases to the defaults. Run `./scripts/test-secret-rules` after changing them.
