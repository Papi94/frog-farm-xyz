# Frog Farm

**Let an agent trade for you without handing it your money.**

Your tokens stay in your own vault contract. An agent can make only the trades you allow, and the vault checks every limit on-chain.
Bring your own agent, such as Claude Code or OpenCode, or hire a Farmhand, a trading agent that Frog Farm runs.
Live on Hedera testnet and Base Sepolia. Test tokens have no real value. Agents can lose money, and your vault limits how much.

**For developers:** a per-user vault with scoped operator grants. Each grant binds one operator address to one adapter, one input and output token, allowlisted route hashes, a per-trade cap, a lifetime budget, a fixed-window rate limit and an expiry. `execute` enforces all of it and, by default, sets `minOut` to at least the Chainlink value less a per-token spread in bps.

**Try it at [frogfarm.xyz](https://frogfarm.xyz):**

1. Open [frogfarm.xyz](https://frogfarm.xyz), choose Hedera testnet in the network menu, and connect your wallet. If the wallet has no HBAR or test tokens, a **Get test funds** pop-up offers free HBAR, tUSDC and tWBTC. You can reopen it from the wallet menu.
2. Create a vault and deposit test tUSDC.
3. Open **Agents**. Hire Weathervane under **Ready-made**, or pair your own agent under **Set up**. Trades and signed reports appear on the vault's **Activity** tab.

Demo video: VIDEO_LINK_TBD

<img src="apps/web/public/art/hero-farm.webp" alt="Frog Farm artwork: the owner at the fence while two Farmhands work the field" width="640">

## How it works

- You create a vault and deposit tokens. Only you can withdraw.
- You sign a permission for one agent: which tokens, which route, how much per trade and in total, how often, and until when.
- A price check is an extra layer, on by default: a trade that fills too far below the Chainlink price reverts. It reduces bad fills. The limits above bound the worst case.
- Revoke the permission and the agent's next trade fails.

| Network | What runs there | Swap venue |
| --- | --- | --- |
| Hedera testnet (296) | Vaults, Farmhands, bring-your-own agents, signed reports, indexer | Demo `OracleSwapAdapter`, see [Hedera](#hedera) |
| Base Sepolia (84532) | Vaults, Farmhands, bring-your-own agents, signed reports, indexer. Reports from bring-your-own agents are not collected here yet. | Uniswap v3 on our own tUSDC/tWBTC pool, see [Base Sepolia deployment](#base-sepolia-deployment) |
| Base, Hedera mainnet | Not deployed | |

## Proof on testnet

### Hedera testnet

All transactions below succeeded. Each was checked on the Hedera mirror node and over JSON-RPC. The trade amounts and reasons come from our indexer: raw data for vault [`0xeA9B…Fa57`](https://indexer-hedera.frogfarm.xyz/v1/vaults/0xeA9B64646F18E6fe5970A294Cd92A988E452Fa57/activity), vault [`0x0e68…f74a`](https://indexer-hedera.frogfarm.xyz/v1/vaults/0x0e68d916d13aca69f8138c1f234716a6a8a5f74a/activity) and vault [`0x9c32…0f09`](https://indexer-hedera.frogfarm.xyz/v1/vaults/0x9c3261745f508bf0b25b455e0daa8a6b14770f09/activity). tUSDC has 6 decimals and tWBTC 8. Each vault link in the table opens the vault in the app, no wallet needed.

| What | Agent | Decision | Transaction |
| --- | --- | --- | --- |
| Pairing: the owner signs grant 8 for a bring-your-own agent, 10 tUSDC per trade, 30 total, 2 trades per 6 hours. The same transaction revoked grants 6 and 7. | DeepSeek V4.1 Flash through OpenCode, using only the hosted skill and the local MCP, vault [`0xeA9B…Fa57`](https://frogfarm.xyz/vault/?vault=0xeA9B64646F18E6fe5970A294Cd92A988E452Fa57) | | [`0xb4fb6d…6017`](https://hashscan.io/testnet/transaction/0xb4fb6dae2d35d2e2cb232183224a906951c815c1565f85ca2a358dce82906017) |
| Buy: 10 tUSDC for 0.00020016 tWBTC, floor 0.00019715 | DeepSeek agent | Its own buy signal. No signed report, because the report intake had no DNS record yet. | [`0x314e3e…aa90`](https://hashscan.io/testnet/transaction/0x314e3eb3cc57536d00005ba48c6a5bdaf4f4eb06503d3221c5baef1ce17aca90) |
| Buy: 10 tUSDC for 0.00020252 tWBTC, floor 0.00019947 | DeepSeek agent | `byo-buy-signal` at $49,116.74. Signed `decision.v2` and `execution-context.v2` reports, provider `external` | [`0xa91561…c734`](https://hashscan.io/testnet/transaction/0xa9156155582efea0a99808f3802abf7dbd032afcf96618a5f0cbe141e195c734) |
| Buy: 10 tUSDC for 0.00023898 tWBTC, floor 0.00023779. This is the trade in the demo video. | Bring-your-own agent with the same operator key `0xd24f…92f2` as the buys above, running the [`news-dip-buyer`](examples/byo-agents/strategies/news-dip-buyer.md) strategy, vault [`0x9c32…0f09`](https://frogfarm.xyz/vault/?vault=0x9c3261745f508bf0b25b455e0daa8a6b14770f09) | `byo-buy-signal` at $41,774.34 and `x-dip`: 30.33 percent below the 7-day high. Signed `decision.v2` and `execution-context.v2` reports, provider `external`, strategy `news-dip-buyer` 0.1.0 | [`0x0d8bd2…607e`](https://hashscan.io/testnet/transaction/0x0d8bd2142aa6a270d0d5187f96fa7ab20f121eebcf63003ee2b4c441254c607e) |
| Sell: 0.00198275 tWBTC for 99.01 tUSDC, floor 97.52 | Weathervane, vault [`0x0e68…f74a`](https://frogfarm.xyz/vault/?vault=0x0e68d916d13aca69f8138c1f234716a6a8a5f74a) | `trend-off`: the daily close of $52,752.73 was 26.04 percent below its 50-day average of $71,332.29. Signed `decision.v2` and `execution-context.v2` reports, provider `rules` | [`0x38e12c…a64b`](https://hashscan.io/testnet/transaction/0x38e12c3d968230224656fce121368b891deb693e7594f1e7008d7d84c22ca64b) |
| Buy: 50 tUSDC for 0.00100173 tWBTC, floor 0.00098664 | Trench Digger, vault [`0xeA9B…Fa57`](https://frogfarm.xyz/vault/?vault=0xeA9B64646F18E6fe5970A294Cd92A988E452Fa57) | `below-high`: $49,814.11 was 19.81 percent below the 7-day high of $62,122.55, against an 8 percent trigger. Signed `decision.v2` and `execution-context.v2` reports, provider `rules` | [`0x412002…c818`](https://hashscan.io/testnet/transaction/0x4120020e17cf4aaa7a49554ed1f55500afb1ecf807b08a741eea7edb4de3c818) |

A scripted MetaMask driver signed the pairing as the testnet owner account. The Farmhand trades were decided by rules alone: their signed reports name the provider `rules`, and no model was asked. Trench Digger and the bring-your-own agent traded the same vault one after the other, not side by side, because the pairing replaced Trench Digger's grants with grant 8.

The buy on vault `0x9c32…0f09` was made on 5 December with the `news-dip-buyer` strategy. The agent searches the news of the last 72 hours and holds on a Fed or CPI release, a large hack or a USDT depeg. It buys only when the price is at least 5 percent below its 7-day high and its web price is within 2 percent of the vault's Chainlink price. The signed report records the buy reasons. It does not record the news the agent read.

Signed reports are sent after a trade, and the vault does not require them. Not every trade has one. The first bring-your-own buy above has none, and neither do some early test trades on other vaults.

### Base Sepolia, through Uniswap v3

| What | Agent | Decision | Transaction |
| --- | --- | --- | --- |
| Buy: 10 tUSDC for 0.00020191 tWBTC, floor 0.00020016 | Trench Digger, house operator `0x8959…Fd05b`, vault [`0xdaef…dfac`](https://sepolia.basescan.org/address/0xdaef0be67d14959824d99ed4dc8b51fabd58dfac), grant 5 | `dip-24h`: a 5.53 percent 24-hour drop against a 5 percent trigger. Signed `decision.v2` report, provider `rules` | [`0x7ba9ea…ada9`](https://sepolia.basescan.org/tx/0x7ba9ea63dd31513f0a0510f09a5c85c9824f5f8ea8663bd42b4056baf65aada9) |

The receipt carries the vault's `Executed` event and the pool's `Swap` event. The reports are on the [Base Sepolia indexer](https://indexer-base.frogfarm.xyz/v1/vaults/0xdaef0be67d14959824d99ed4dc8b51fabd58dfac/activity). Two earlier demo swaps and every address are in [Base Sepolia deployment](#base-sepolia-deployment).

Not built: decision records on HCS, paying for data through x402, and ERC-8004 or HCS-14 agent identity. The audit trail is the signed EIP-712 reports, served by our indexer.

### Hedera

On Hedera testnet, swaps go through the demo `OracleSwapAdapter` ([`contracts/src/demo`](contracts/src/demo)). Hedera testnet has no BTC liquidity we control, so the adapter fills from its own inventory of owner-minted test tokens at the Chainlink price less 0.5 percent. The vault's permission, rate limit and price checks are the same code as on Base Sepolia. Deployments: [`deploy/records/296`](deploy/records/296). Factory `0x6b78579c70ea83507a79FC7c8ca881c7aC19272F`, `OracleSwapAdapter` `0xcfe85927E3A426608A8a69B5e907aF6349E172Ee`, tUSDC `0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb`, tWBTC `0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1`, faucet `0xc55a74307c32ba9a4E23b7DAf75536bA09e306cf`.

## Trust model

Unaudited. Testnets only: no mainnet contract is deployed.

- **Verified source.** All 29 deployed testnet contracts, listed below, are exact matches on Sourcify for both creation and runtime bytecode. The factories and vaults were built from commit [`00b429c`](https://github.com/Papi94/frog-farm-xyz/tree/00b429cc95d8bd3709868fad09668d9c06a75902), which has the vault from before the hardening now on `main`. All 14 Base Sepolia contracts are also fully verified on Blockscout, for example the [factory](https://base-sepolia.blockscout.com/address/0x725Ac6355fA3D7D0A722f2b32021916a16837B16?tab=contract) and the [demo vault](https://base-sepolia.blockscout.com/address/0xdaef0be67d14959824d99ed4dc8b51fabd58dfac?tab=contract).
- **No proxy and no upgrade path.** The factory deploys each vault with a plain `new FrogVault` ([`FrogVaultFactory.sol#L18-L21`](https://github.com/Papi94/frog-farm-xyz/blob/00b429cc95d8bd3709868fad09668d9c06a75902/contracts/src/FrogVaultFactory.sol#L18-L21)). The only `delegatecall` is OpenZeppelin `Multicall`, which calls back into the vault itself under the same access checks ([`Multicall.sol#L33`](https://github.com/OpenZeppelin/openzeppelin-contracts/blob/c64a1edb67b6e3f4a15cca8909c9482ad33a02b0/contracts/utils/Multicall.sol#L33)).
- **No admin over vaults.** The factory has no owner and no function that touches a vault after creating it ([`FrogVaultFactory.sol#L9-L22`](https://github.com/Papi94/frog-farm-xyz/blob/00b429cc95d8bd3709868fad09668d9c06a75902/contracts/src/FrogVaultFactory.sol#L9-L22)). Anyone can create a vault for any owner. The vault's owner is its only privileged role, with [`setAdapter`](https://github.com/Papi94/frog-farm-xyz/blob/00b429cc95d8bd3709868fad09668d9c06a75902/contracts/src/FrogVault.sol#L156), [`setTokens`](https://github.com/Papi94/frog-farm-xyz/blob/00b429cc95d8bd3709868fad09668d9c06a75902/contracts/src/FrogVault.sol#L163), [`grant`](https://github.com/Papi94/frog-farm-xyz/blob/00b429cc95d8bd3709868fad09668d9c06a75902/contracts/src/FrogVault.sol#L178), [`revoke`](https://github.com/Papi94/frog-farm-xyz/blob/00b429cc95d8bd3709868fad09668d9c06a75902/contracts/src/FrogVault.sol#L186), [`withdraw`](https://github.com/Papi94/frog-farm-xyz/blob/00b429cc95d8bd3709868fad09668d9c06a75902/contracts/src/FrogVault.sol#L198), [`ownerExecute`](https://github.com/Papi94/frog-farm-xyz/blob/00b429cc95d8bd3709868fad09668d9c06a75902/contracts/src/FrogVault.sol#L206), and the inherited Ownable2Step `transferOwnership`. On the deployed vaults the owner can also call the inherited `renounceOwnership`, which would leave the vault with no owner and its funds locked. The contract on `main` disables it ([`FrogVault.sol#L194-L197`](contracts/src/FrogVault.sol#L194-L197)).
- **No pause and no fees** in the vault or the factory. Tokens leave a vault only through the owner's `withdraw` or `ownerExecute`, or as the input of a swap whose output must come back to the vault ([`FrogVault.sol#L360-L381`](https://github.com/Papi94/frog-farm-xyz/blob/00b429cc95d8bd3709868fad09668d9c06a75902/contracts/src/FrogVault.sol#L360-L381)). Swap venues charge their own pool fees.
- **Operators can only `execute` inside their grant** ([`FrogVault.sol#L234-L252`](https://github.com/Papi94/frog-farm-xyz/blob/00b429cc95d8bd3709868fad09668d9c06a75902/contracts/src/FrogVault.sol#L234-L252)). They cannot withdraw or call `ownerExecute`. For each swap the vault approves the adapter for exactly the trade amount and resets the approval to zero.
- **Deposits are a plain ERC-20 `transfer`** from your wallet to your vault ([`deposit.ts#L30-L38`](apps/web/src/lib/deposit.ts#L30-L38)). The deposit and hire flows never ask for an ERC-20 approval. The **Allow tUSDC** step before a first deposit is not an ERC-20 approval: it is your own `setTokens` call, which adds the token to your vault's allowlist with its price check ([`allowToken.ts#L26-L40`](apps/web/src/lib/allowToken.ts#L26-L40)).

Caveats:

- The deployer key `0x53aa…92c9` owns five demo vaults: [`0xdaef…dfac`](https://repo.sourcify.dev/84532/0xdaef0be67d14959824d99ed4dc8b51fabd58dfac) and [`0xe0af…7345`](https://repo.sourcify.dev/84532/0xe0afedba468492904e9d80edafaa710915d87345) on Base Sepolia, and [`0xc27e…1272`](https://repo.sourcify.dev/296/0xc27ee903d5dba3bb844a3aa15f303231ed9a1272), [`0xc9ba…2e25`](https://repo.sourcify.dev/296/0xc9ba16c1be988e2d541948dcc09f68b096872e25) and [`0x6fb2…045c`](https://repo.sourcify.dev/296/0x6fb24b51a21d2fa820a628207598cafcce89045c) on Hedera testnet. The other six, two on Base Sepolia and four on Hedera testnet, belong to two other testnet owner accounts, `0xE56F…FceF` and `0xed24…d021`.
- On the deployed vaults, an owner can turn the Chainlink price check off for a token on any chain ([`FrogVault.sol#L163-L172`](https://github.com/Papi94/frog-farm-xyz/blob/00b429cc95d8bd3709868fad09668d9c06a75902/contracts/src/FrogVault.sol#L163-L172)). The contract on `main` refuses that outside testnets ([`FrogVault.sol#L435-L438`](contracts/src/FrogVault.sol#L435-L438), [`FrogVaultFactory.sol#L62-L64`](contracts/src/FrogVaultFactory.sol#L62-L64)), and it is not deployed yet.
- The Base Sepolia `UniswapV3Adapter` has no owner: its only state is the immutable router ([`UniswapV3Adapter.sol#L25-L39`](https://github.com/Papi94/frog-farm-xyz/blob/00b429cc95d8bd3709868fad09668d9c06a75902/contracts/src/adapters/UniswapV3Adapter.sol#L25-L39)). The guarded and Aave adapters have no owner either; each vault's owner sets that vault's guard settings ([`GuardedUniswapV3Adapter.sol#L316-L322`](contracts/src/adapters/GuardedUniswapV3Adapter.sol#L316-L322)). Both `OracleSwapAdapter` deployments and all nine test tokens are owned by the deployer. It can change the adapter's [feeds](https://github.com/Papi94/frog-farm-xyz/blob/00b429cc95d8bd3709868fad09668d9c06a75902/contracts/src/demo/OracleSwapAdapter.sol#L75-L80) and [spread](https://github.com/Papi94/frog-farm-xyz/blob/00b429cc95d8bd3709868fad09668d9c06a75902/contracts/src/demo/OracleSwapAdapter.sol#L82-L84), now 50 bps on Hedera, [withdraw the adapter's inventory](https://github.com/Papi94/frog-farm-xyz/blob/00b429cc95d8bd3709868fad09668d9c06a75902/contracts/src/demo/OracleSwapAdapter.sol#L86-L90) and [mint test tokens](https://github.com/Papi94/frog-farm-xyz/blob/00b429cc95d8bd3709868fad09668d9c06a75902/contracts/src/demo/DemoToken.sol#L25). For a token with the price check on, the vault still checks every swap's output against its Chainlink floor. For a token with the check off, it enforces only the operator's own minimum output, which must be non-zero ([`FrogVault.sol#L386-L395`](https://github.com/Papi94/frog-farm-xyz/blob/00b429cc95d8bd3709868fad09668d9c06a75902/contracts/src/FrogVault.sol#L386-L395)).
- Tests at `bf17464`: 260 contract tests, of which 253 pass and 7 fork tests skip without a fork RPC URL (`cd contracts && forge test`). The web app has 216 tests, of which 215 pass and 1 is skipped (`cd apps/web && pnpm test`).

Verified contracts, each linked to its Sourcify match:

| Contract | Base Sepolia (84532) | Hedera testnet (296) |
| --- | --- | --- |
| `FrogVaultFactory` | [`0x725A…7B16`](https://repo.sourcify.dev/84532/0x725Ac6355fA3D7D0A722f2b32021916a16837B16) | [`0x6b78…272F`](https://repo.sourcify.dev/296/0x6b78579c70ea83507a79FC7c8ca881c7aC19272F) |
| `FrogVault` | [`0xdaef…dfac`](https://repo.sourcify.dev/84532/0xdaef0be67d14959824d99ed4dc8b51fabd58dfac), [`0xe0af…7345`](https://repo.sourcify.dev/84532/0xe0afedba468492904e9d80edafaa710915d87345), [`0x62a5…696a`](https://repo.sourcify.dev/84532/0x62a5a7b7bd76269ea61f932cc95e53ce3c9e696a), [`0x5ee2…3c87`](https://repo.sourcify.dev/84532/0x5ee28c79de16f4a8dfe661aaa8d944d6ab733c87) | [`0xc27e…1272`](https://repo.sourcify.dev/296/0xc27ee903d5dba3bb844a3aa15f303231ed9a1272), [`0xc9ba…2e25`](https://repo.sourcify.dev/296/0xc9ba16c1be988e2d541948dcc09f68b096872e25), [`0x6fb2…045c`](https://repo.sourcify.dev/296/0x6fb24b51a21d2fa820a628207598cafcce89045c), [`0x4ce1…9ed8`](https://repo.sourcify.dev/296/0x4ce126154e0b4c3cc13f878117210959cf159ed8), [`0xea9b…fa57`](https://repo.sourcify.dev/296/0xea9b64646f18e6fe5970a294cd92a988e452fa57), [`0x0e68…f74a`](https://repo.sourcify.dev/296/0x0e68d916d13aca69f8138c1f234716a6a8a5f74a), [`0x565b…4d56`](https://repo.sourcify.dev/296/0x565be2b17fe66ed9c623de062e4877f9e8c74d56) |
| Swap adapter | `UniswapV3Adapter` [`0x9a65…71E1`](https://repo.sourcify.dev/84532/0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1); `GuardedUniswapV3Adapter` [`0x21f1…D470`](https://repo.sourcify.dev/84532/0x21f1e528B6e33041dc5C29975D981cDc58aCD470); `AaveV3SupplyAdapter` [`0x53f8…7736`](https://repo.sourcify.dev/84532/0x53f83578D4CB189659D8ec6192879Cc6A6f47736); retired `OracleSwapAdapter` [`0x465b…b468`](https://repo.sourcify.dev/84532/0x465b3696AF146C008809A105dA7CB6A34195b468) | `OracleSwapAdapter` [`0xcfe8…72Ee`](https://repo.sourcify.dev/296/0xcfe85927E3A426608A8a69B5e907aF6349E172Ee) |
| Test tokens | tUSDC [`0x3d69…72C4`](https://repo.sourcify.dev/84532/0x3d69FDCfe14ba14b977EfacD3472aaBac75272C4), tWBTC [`0xa69F…F6B5`](https://repo.sourcify.dev/84532/0xa69Ff65644C5C16DE3b0295d6875F9e5fF7EF6B5); retired tWETH [`0x96B3…cCc8`](https://repo.sourcify.dev/84532/0x96B3a95F5FC8a1797476092122b7144b0987cCc8), tLINK [`0xa4E4…3f7d`](https://repo.sourcify.dev/84532/0xa4E401F23A128C53A10f88851CD0C0d4E7203f7d) | tUSDC [`0x600d…E5fb`](https://repo.sourcify.dev/296/0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb), tWBTC [`0x9a65…71E1`](https://repo.sourcify.dev/296/0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1), tWETH [`0x5F6f…A8b7`](https://repo.sourcify.dev/296/0x5F6fCb60b25A0835C7c2e4bfaa1dE8fA440aA8b7), tHBAR [`0x4Ff2…f441`](https://repo.sourcify.dev/296/0x4Ff2CDD39CE318daA5e7f9E22DF098210840f441), tLINK [`0xCb56…1D59`](https://repo.sourcify.dev/296/0xCb5634fd1f46848175541Ee292D23f7dC9731D59) |
| `TestnetFaucet` | [`0xac25…6EE4`](https://repo.sourcify.dev/84532/0xac2531C63a6745Bce6A65Ca20DFe1A64565d6EE4) | [`0xc55a…06cf`](https://repo.sourcify.dev/296/0xc55a74307c32ba9a4E23b7DAf75536bA09e306cf) |

## Guardrails

The vault contract enforces the first five, including on the deployed testnet vaults, with the price check only where it is on, so they hold even if the agent, its operator key or our backend is compromised. The sixth is in the hardened contract on `main` and applies only to vaults from a factory deployed after it. Operators can act only through `execute`, on a typed adapter the owner enabled.

- **Permissions.** Each grant binds one operator to one adapter, token pair, set of allowed route hashes, per-trade cap, total budget, expiry and rate limit, by default 4 trades per 6 hours. `execute` checks all of them ([`FrogVault.sol#L289-L320`](contracts/src/FrogVault.sol#L289-L320)); grants are created in [`#L378-L424`](contracts/src/FrogVault.sol#L378-L424) and the rate window is counted in [`#L465-L474`](contracts/src/FrogVault.sol#L465-L474). Only the input the swap actually used is charged to the budget.
- **Route allowlist.** The vault accepts a route only if `keccak256(route)` is in the grant ([`FrogVault.sol#L308-L309`](contracts/src/FrogVault.sol#L308-L309)).
- **Price check, an extra layer, on by default.** The minimum output is the larger of the operator's minimum and the Chainlink value of the trade less both tokens' spreads, 100 bps each by default. On the deployed testnet vaults an owner can set up to 2,500 bps per token and any non-zero feed age ([`FrogVault.sol#L25`](https://github.com/Papi94/frog-farm-xyz/blob/00b429cc95d8bd3709868fad09668d9c06a75902/contracts/src/FrogVault.sol#L25), [`#L168-L171`](https://github.com/Papi94/frog-farm-xyz/blob/00b429cc95d8bd3709868fad09668d9c06a75902/contracts/src/FrogVault.sol#L168-L171)); the contract on `main` caps them at 500 bps and 2 days ([`FrogVault.sol#L32-L34`](contracts/src/FrogVault.sol#L32-L34)). Stale or invalid rounds revert, and on L2s the sequencer must be up ([`FrogVault.sol#L502-L536`](contracts/src/FrogVault.sol#L502-L536), [`PriceFloor.sol#L111-L131`](contracts/src/libraries/PriceFloor.sol#L111-L131)). The vault checks its actual balance change against the floor ([`FrogVault.sol#L476-L497`](contracts/src/FrogVault.sol#L476-L497)). Owners can turn the check off per token on testnets only; the contract on `main` refuses that on every other chain. What applies then is in [design.md, "Price check optional"](design.md#price-check-optional). An oracle can be stale or wrong. The grant's caps and budget bound the loss either way. On Base Sepolia, grants through the guarded Uniswap adapter [`0x21f1…d470`](https://repo.sourcify.dev/84532/0x21f1e528B6e33041dc5C29975D981cDc58aCD470) also get an on-chain pool manipulation check against the pool's own TWAP, with or without Chainlink ([Base Sepolia deployment](#base-sepolia-deployment)). It is another optional layer, not a replacement for the limits.
- **Owner-only money.** Only the owner can withdraw ([`FrogVault.sol#L253-L257`](contracts/src/FrogVault.sol#L253-L257)) or make arbitrary calls from the vault ([`#L261-L281`](contracts/src/FrogVault.sol#L261-L281)). No operator, adapter or agent can reach those calls. Adapters send output only back to the calling vault and keep no approvals.
- **Revoke.** One owner transaction revokes grants for every later trade, including ones already proposed ([`FrogVault.sol#L241-L251`](contracts/src/FrogVault.sol#L241-L251)).
- **Weakening ends grants.** In the contract on `main`, removing a token ends every grant that uses it. For a token with the price check on, so does turning the check off, changing its feed, or raising its spread or maximum feed age. The vault emits `TokenProtectionWeakened`. The deployed testnet vaults are older: there, a removed token blocks trades through `TokenNotAllowed` while it stays removed, and the other changes leave grants live.
- **Owner signature.** Every permission, including one a bring-your-own agent asks for with a pairing or change link, takes the owner's own signature. This is a wallet step, not a contract check. Agents never hold owner keys.

## Try to break it

These calls simulate actions as the house operator `0x8959…d05b` against grant 1 on the Weathervane vault on Hedera testnet. Grant 1 lets that operator swap tUSDC for tWBTC, at most 100 tUSDC per trade, until 3 January 2027. `cast call` only simulates, so nothing is signed or sent. Each revert below was checked against the live vault on 5 December 2026.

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

`execute` checks the rate limit before the route, so if grant 1 has used its 4 trades in the current 6-hour window, the second call reverts with `RateLimited(uint256)` instead ([`FrogVault.sol#L303-L309`](contracts/src/FrogVault.sol#L303-L309)).

The app runs the same checks for any vault. On a vault's **Permissions** tab, open **Try to break it**: for the grant you pick, it simulates an over-cap trade, a route the grant does not allow, a withdrawal and a small allowed trade, each as an `eth_call` from the grant's operator. Nothing is signed or sent, no wallet is needed, and each result is decoded from what the chain returns ([`breakIt.ts`](apps/web/src/lib/breakIt.ts), [`BreakItPanel.tsx`](apps/web/src/components/vault/BreakItPanel.tsx)).

## How the agents decide

Every hosted Farmhand goes through the pipeline below. A bring-your-own agent decides with its own model and strategy, described in [Bring your own agent](#bring-your-own-agent). Whatever the decision layer proposes, the vault enforces the owner's permission. A wrong or hostile decision can at most make a trade the permission already allows. Where the price check is on, that trade must also fill near the Chainlink price.

1. **Signals.** Typed readings with a source, a timestamp and a maximum age: Chainlink rounds over RPC, Coinbase Exchange public prices and candles, and the News Gate's sources, which are an FOMC and CPI calendar, DefiLlama hacks, USDT candles and GDELT. Sources bound time and response size and parse strictly ([`backend/farmhand/sdk/sources`](backend/farmhand/sdk/sources)). No headline or free text reaches a decision.
2. **Rules.** Each Farmhand is a versioned rulebook in Go. It reads a snapshot and returns only an intent, to hold, buy or sell the focus asset with a size request, plus typed reasons such as `below-high` with a percentage and a price. It cannot set a route, a minimum output, a recipient or a grant ([`farmhand/sdk/strategy.go`](backend/farmhand/sdk/strategy.go), [`intent.go`](backend/farmhand/sdk/intent.go), [`reason.go`](backend/farmhand/sdk/reason.go)).
3. **Checks before and after the rules.** The SDK engine settles each tick in a fixed order, and the first stage that says no wins: the permission is live, unexpired, has budget left and a trade left in the rate window; then the vault's price feeds, signal freshness, guards, the strategy, checks on its intent, the sizer, the clamp to the permission, a minimum size, and guards after sizing ([`engine.go#L293-L540`](backend/farmhand/sdk/engine.go#L293-L540)).
4. **Vetoes.** Guards can only hold or shrink a trade. The News Gate holds new buys around FOMC and CPI releases, during a stablecoin depeg, and for 72 hours after a large exchange hack. It never holds a sell ([`backend/farmhands/newsgate`](backend/farmhands/newsgate)). An optional decision model can veto a sized buy, never a sell ([`review.go#L138-L219`](backend/farmhand/sdk/review.go#L138-L219)); see [AI usage](#ai-usage).
5. **Permission and price gate.** The runner checks the grant, token settings, rate limit and balance from the tick's on-chain snapshot. It takes the smaller of the engine's size and the grant's limits again, reads on-chain which routes the grant allows, and reads the vault's own oracle floor for that exact amount as the minimum output ([`policy.go#L282-L496`](backend/internal/policy/policy.go#L282-L496)). Preflights hold when gas or adapter inventory would make the trade fail.
6. **Simulation and signing.** The trade is encoded to the strict `decision.v1` action schema ([`schemas/decisions`](schemas/decisions)), simulated with `eth_call` against `FrogVault.execute`, and only then signed with the scoped operator key and sent. The vault checks everything again at execution.
7. **Signed report.** After the audit record is written, a separate reporter key signs an EIP-712 report of the decision, with typed reasons and the checks that passed, and sends it to the indexer ([`report.go#L306-L333`](backend/internal/report/report.go#L306-L333), spec in [`schemas/reports`](schemas/reports/README.md)). Reports use their own payload schemas, `decision.v2`, `hold.v2` and `execution-context.v2` ([`schemas/reports/payloads`](schemas/reports/payloads)). Reporting runs outside the trade path and never changes a decision.
8. **Journal.** The web app verifies each report's signatures in the browser and shows its reason codes as plain sentences next to the on-chain trade. On-chain facts always win over reports.

### Farmhands

- **Weathervane** (`regime-switch-2.0.0`). Holds 60 percent of its budget in the asset while the daily close is in a confirmed uptrend against its 50-day average, and none after the close falls more than 3 percent below it. Inside the 3 percent band it keeps its last state. It rebalances in capped steps inside the permission ([`weathervane.go#L307-L509`](backend/farmhands/weathervane/weathervane.go#L307-L509)).
- **Trench Digger** (`trench-digger-2.0.0`). Buys dips by amounts the owner sets: a 24-hour drop, a distance below the N-day high, or a distance below the N-day average. A cooldown and a daily limit pace it, and its Coinbase price is cross-checked against Chainlink. It never sells unless the owner chose a take-profit exit ([`trenchdigger.go#L197-L239`](backend/farmhands/trenchdigger/trenchdigger.go#L197-L239), backtest in [`RESULTS.md`](backend/farmhands/trenchdigger/backtest/RESULTS.md)).

### Bring your own agent

An owner can point their own agent, such as Claude Code, Codex or OpenCode, at a vault. The agent reads a hosted skill, [`SKILL.md`](https://frogfarm.xyz/agents/v1/0.1.0/SKILL.md), with its source in [`apps/web/public/agents/v1/0.1.0`](apps/web/public/agents/v1/0.1.0/SKILL.md) and the chain manifest at [`/agents/v1/manifest.json`](https://frogfarm.xyz/agents/v1/manifest.json). It runs `frogfarm-agent`, a single Go binary that is both a local stdio MCP server and a CLI with the same tools ([`backend/cmd/frogfarm-agent`](backend/cmd/frogfarm-agent/README.md)). The binary pins the factory, adapters, tokens, feeds and RPC URLs for each chain. It has no tool that uses an owner key, signs raw data or builds arbitrary calldata.

The binary can read the vault and its grants, quote and simulate within a grant, trade with `execute_trade`, authorize its reporter, and sign and send reports. `propose_permission` returns a pairing link for a first permission, or a link to change or revoke one, which the owner opens and signs in their own wallet. The agent holds its own operator key, which can trade only inside that permission, and a separate reporter key. Permission proposals, pairing and the inbox are live at [frogfarm.xyz](https://frogfarm.xyz).

The model makes the trading decision. Example strategies are in [`examples/byo-agents/strategies`](examples/byo-agents/strategies). With [`news-dip-buyer`](examples/byo-agents/strategies/news-dip-buyer.md), the model runs a web search, sorts the news into `rate-event`, `hack`, `usdt-depeg` or `none`, computes the dip from the vault's Chainlink price and a fetched 7-day high, and checks a fetched spot price against the Chainlink price. It buys only on a dip of at least 5 percent with no news risk, and otherwise holds with a typed reason. The strategy forbids putting headline text into a report or a tool argument. The agent then signs a `decision.v2` report with its reasons. The vault still enforces the permission on every trade.

The pairing and the first two bring-your-own buys in the Hedera proof above were run with an agent binary built from commit `aad4074`. A scripted MetaMask driver signed the pairing link as the testnet owner, on a preview build of the web app.

**Signed release.** The agent manifest at [frogfarm.xyz/agents/v1/](https://frogfarm.xyz/agents/v1/manifest.json) pins the source commit, the build command and each binary's SHA-256, and is signed with an ssh-ed25519 release key. The key's fingerprint is:

```
SHA256:YASAMx3dGjRUAvLzgatl/biIef35xokJ1k5nQMQwXcQ
```

To verify, check that the fingerprint in the output matches the one above, which is published here so it does not depend on the site alone:

```sh
curl -fsSO https://frogfarm.xyz/agents/v1/manifest.json
curl -fsSO https://frogfarm.xyz/agents/v1/manifest.json.sig
curl -fsSO https://frogfarm.xyz/agents/v1/allowed_signers
ssh-keygen -Y verify -f allowed_signers -I frogfarm-agent-release-testnet -n frogfarm-agent-manifest -s manifest.json.sig < manifest.json
jq '.binary.source.commit, .binary.source.build, .binary.sha256' manifest.json
```

## Extend it: agent-built adapters

A bring-your-own agent can add a venue or action that the manifest does not list, through an adapter it builds. Adapters Frog Farm has not reviewed are allowed on Hedera testnet and Base Sepolia only.

1. The agent builds the adapter from the [template](examples/adapters/template), deploys it, verifies its source on Sourcify, and calls `propose_adapter`. That signs a request naming the adapter, its code hash, its token pairs and its routes ([`adapter.go#L93`](backend/internal/agent/adapter.go#L93)).
2. The owner's browser re-runs the checks itself, from the chain and Sourcify, and trusts nothing the agent sent except the code hash it promised ([`adapterChecks.ts`](apps/web/src/lib/adapterChecks.ts)):
   - the code hash matches ([`#L181`](apps/web/src/lib/adapterChecks.ts#L181));
   - the source is verified on Sourcify ([`#L202`](apps/web/src/lib/adapterChecks.ts#L202));
   - there is no proxy and no reachable `DELEGATECALL`, `CALLCODE` or `SELFDESTRUCT` ([`#L220`](apps/web/src/lib/adapterChecks.ts#L220));
   - there are no owner, setter or pause functions, a heuristic that reads the function list ([`#L254`](apps/web/src/lib/adapterChecks.ts#L254));
   - the exact `ISwapAdapter.swap` selector is present ([`#L277`](apps/web/src/lib/adapterChecks.ts#L277)).
3. The owner approves it with `setAdapter` on their own vault.
4. A normal permission can then name that adapter. The agent asks for it with `propose_permission`, and the owner signs it. The vault checks every trade through it as for any other adapter: exact input, output back to the vault, and the price check where it is on.

Example: the [Aave V3 supply adapter](examples/adapters/aave-v3-supply) lends a vault's idle USDC on Aave V3 and withdraws it, modelled as a swap between USDC and aUSDC. It is deployed on Base Sepolia at [`0x53f83578D4CB189659D8ec6192879Cc6A6f47736`](https://sepolia.basescan.org/address/0x53f83578D4CB189659D8ec6192879Cc6A6f47736), with its source an exact match on [Sourcify](https://repo.sourcify.dev/84532/0x53f83578D4CB189659D8ec6192879Cc6A6f47736) and fully verified on [Blockscout](https://base-sepolia.blockscout.com/address/0x53f83578D4CB189659D8ec6192879Cc6A6f47736?tab=contract). It is fork-tested against the real Aave Pool. Vault [`0x2263…09b7`](https://sepolia.basescan.org/address/0x2263c96f3b699c8253ab771e7220fbc67a1e09b7) on Base Sepolia enabled it in [`0xe6453e…4ba6`](https://sepolia.basescan.org/tx/0xe6453e14a18e034ce8d2fa695a2f194a15dc0ba16af278554b0c1404b0f84ba6) and supplied 10 USDC for 9.999999 aUSDC in [`0xddc904…70b7`](https://sepolia.basescan.org/tx/0xddc904d22f2d88af2c0aacb225282f811d0c17341101feb5ee4aca5a2fac70b7). Operator `0xd24f…92f2` sent the supply. It has no signed report.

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

From [`deploy/records/84532/deploy-1796327008.json`](deploy/records/84532/deploy-1796327008.json):

| Contract | Address | Deploy transaction |
| --- | --- | --- |
| `FrogVaultFactory` | [`0x725Ac6355fA3D7D0A722f2b32021916a16837B16`](https://sepolia.basescan.org/address/0x725Ac6355fA3D7D0A722f2b32021916a16837B16) | [`0xcd08fd…c8c8`](https://sepolia.basescan.org/tx/0xcd08fdddffbf8fbbf7cbff916f41e3b82a035d734610652c9493fca7a8aec8c8) |
| `UniswapV3Adapter` | [`0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1`](https://sepolia.basescan.org/address/0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1) | [`0x83e8ef…6922`](https://sepolia.basescan.org/tx/0x83e8efac86649d6757e1cb4662ee2ea33f7fe545f12043fb10ebdcf0068c6922) |
| `GuardedUniswapV3Adapter`, oracle-optional profile, [Sourcify exact match](https://repo.sourcify.dev/84532/0x21f1e528B6e33041dc5C29975D981cDc58aCD470) | [`0x21f1e528B6e33041dc5C29975D981cDc58aCD470`](https://sepolia.basescan.org/address/0x21f1e528B6e33041dc5C29975D981cDc58aCD470) | [`0x2cb5d3…b1d8`](https://sepolia.basescan.org/tx/0x2cb5d34fa7d59b17ac29937de0d435e6fdb2ff13e32228babd775f9bc03cb1d8) |
| Uniswap SwapRouter02, the adapter's `router()` | [`0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4`](https://sepolia.basescan.org/address/0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4) | |

The public USDC/WETH v3 pools on Base Sepolia price ETH far from Chainlink, so the vault's floor blocks buys through them. The numbers are in [FEEDBACK.md](FEEDBACK.md). We therefore created our own pool with test tokens. Each item below was checked on Base Sepolia over RPC.

| Item | Address or transaction |
| --- | --- |
| tUSDC, 6 decimals | [`0x3d69FDCfe14ba14b977EfacD3472aaBac75272C4`](https://sepolia.basescan.org/address/0x3d69FDCfe14ba14b977EfacD3472aaBac75272C4) |
| tWBTC, 8 decimals | [`0xa69Ff65644C5C16DE3b0295d6875F9e5fF7EF6B5`](https://sepolia.basescan.org/address/0xa69Ff65644C5C16DE3b0295d6875F9e5fF7EF6B5) |
| Testnet faucet | [`0xac2531C63a6745Bce6A65Ca20DFe1A64565d6EE4`](https://sepolia.basescan.org/address/0xac2531C63a6745Bce6A65Ca20DFe1A64565d6EE4) |
| Uniswap v3 tUSDC/tWBTC pool, 0.05% fee, from the Uniswap v3 factory | [`0x4561155Fb461E7556006aA4172EC57a90CBb2321`](https://sepolia.basescan.org/address/0x4561155Fb461E7556006aA4172EC57a90CBb2321) |
| Demo vault, whose owner is also the operator of its grants 1 and 2 | [`0xe0AfeDbA468492904e9d80EdAFAA710915d87345`](https://sepolia.basescan.org/address/0xe0AfeDbA468492904e9d80EdAFAA710915d87345) |
| Demo buy: 50 tUSDC for 0.00100955 tWBTC, floor 0.00099116, grant 1 | [`0x718114…9fc2`](https://sepolia.basescan.org/tx/0x7181143ad4bc65507a049cb8e86e3582d4bfd5b43756d52b58f7cf7efb319fc2) |
| Demo sell: 0.00100955 tWBTC for 49.949609 tUSDC, floor 48.974134, grant 2 | [`0x64f04f…9ba9`](https://sepolia.basescan.org/tx/0x64f04f4da4d292cd8eec565a08aa20dfdc74093f90e688745e6c0dfb9fb79ba9) |
| Trench Digger buy, from the proof above | [`0x7ba9ea…ada9`](https://sepolia.basescan.org/tx/0x7ba9ea63dd31513f0a0510f09a5c85c9824f5f8ea8663bd42b4056baf65aada9) |

Each swap's receipt carries the vault's `Executed` event and the pool's `Swap` event, and every grant used names `UniswapV3Adapter` `0x9a65…71E1`. The deployer sent the two demo swaps as the demo vault's operator. The hosted Farmhand decided and sent the Trench Digger buy.

On testnet, a keeper moves our pool back toward the Chainlink price every minute, in steps of at most 0.4%. It stands in for arbitrageurs, which testnets lack. The keeper is `backend/cmd/poolkeeper`.

**TWAP guard, an extra layer on top of the limits.** `GuardedUniswapV3Adapter` is deployed on Base Sepolia at `0x21f1…d470` and wired into the web app: the app labels it, links to it from the Protections tab, and counts a grant through it as price-bounded when the price check is off. A grant through it gets on-chain pool checks that do not need Chainlink. Before each swap the adapter blocks it when the pool's spot price is more than 2% from its own 300-second TWAP, and raises the operator's minimum output to the TWAP price less 0.5%. Both are owner settings per vault, within fixed bounds. While the vault's Chainlink check is on, it also compares the pool with Chainlink. A fork test against the live demo vault and pool at a pinned block, with Chainlink off for both tokens, shows a 10% same-block push blocked with `PoolSpotTwapDeviation` and a 1% push held by the TWAP floor, while the same 10% push through the plain adapter costs the vault 9.7% ([`BaseSepoliaGuardedDemo.fork.t.sol`](contracts/test/fork/BaseSepoliaGuardedDemo.fork.t.sol)). Limits: the TWAP lags real moves, so swaps can be blocked until it catches up, and a price held away for the whole window in a thin pool moves the TWAP too. Only grants through the guarded adapter get it. Vault [`0x2263…09b7`](https://sepolia.basescan.org/address/0x2263c96f3b699c8253ab771e7220fbc67a1e09b7) enabled it in [`0x92aab6…df22`](https://sepolia.basescan.org/tx/0x92aab699d05dc95f71b02a3cdb3c75b3ca95fa652a51184a5ffefad3f10fdf22). A bring-your-own agent then made a live swap through it, 5 tUSDC for 0.00011472 tWBTC, in [`0x1ff1ae…4efc`](https://sepolia.basescan.org/tx/0x1ff1ae70d037e92a06f0357e25f72a78bc8d70e5107fec77c40b751d5f044efc): the adapter read the pool's `slot0` and `observe([300, 0])` before `SwapRouter02.exactInput`, and the vault checked the output against its Chainlink floor. The agent held first while its quote was below that floor, then traded once it cleared it. The prepared owner calls are in [`deploy/OWNER-CALLS-guarded-adapter-84532.md`](deploy/OWNER-CALLS-guarded-adapter-84532.md).

## Architecture and setup

```
owner wallet ──signs permissions──▶ FrogVault (one per owner) ──▶ UniswapV3Adapter / UniswapV4Adapter / OracleSwapAdapter
                                       ▲  checks permission, route hash, Chainlink floor (on by default)
Farmhand runner or own agent ──execute()──┘
        │ signed EIP-712 reports
        ▼
     indexer (follows the chain, verifies reports) ◀── web app (verifies again in the browser)
```

- [design.md](design.md): the vault, permissions, price floor, Farmhands, signed reports, indexer and web app in full.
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

This project was built by its owner directing AI coding agents. The sections below say which tools did what. Work went through pull requests. The workflow in [AGENTS.md](AGENTS.md) has a separate agent review each pull request against [REVIEW.md](REVIEW.md). Only some pull requests have that review verdict posted on GitHub.

### Development tools

Each commit written or co-written by an AI agent names the model in a `Co-Authored-By:` trailer, as [AGENTS.md](AGENTS.md) requires. Counts from `git log` on `main` at `bf17464` (5 December 2026), which has 613 commits that are not merges:

| Model and tool | Commits | Main areas |
| --- | --- | --- |
| Claude Opus 5.5 (Claude Code) | 402, plus 1 shared with Gemini | Lead and main builder: the contracts and their tests, the Go orchestrator, the Farmhand SDK and Farmhands, the News Gate, signed reports, the indexer, the hosted fleet, `frogfarm-agent`, schemas and test vectors, design.md and the other docs, deployments |
| Gemini 4 Neon (Antigravity) | 113, plus 1 shared with Claude | Web UI: the game-style screens, the Field Guide docs and their visuals, UI copy, and most of the Farmhand artwork |
| GPT-6.2-Sol (Codex) | 92 | Web data layer: live testnet reads, deposit and vault creation reviews, the Base Sepolia route check, settings validators, browser verification of signed reports, early UI screens and scene artwork |
| No AI trailer | 5 | The first repository setup commits on 4 December and one work-in-progress commit |

DeepSeek V4.1 Flash, run through OpenCode, made independent read-only reviews of pull requests. It wrote no commits.

The planning specs, strategy studies, reviews and the PR review prompt are in [docs/planning](docs/planning/README.md), lightly redacted for publication.

### Runtime AI components

- **Farmhands** decide by deterministic rules. No model starts, sizes or changes a trade.
- **Decision model, optional and off by default.** Liquid's `liquid/d1.3-ultra-20261130` through OpenRouter's Decisions API can veto a Weathervane buy, never a sell. It is asked twice with the options in opposite orders, and it sees four typed facts, such as a trend-distance bucket, never prices, addresses or text ([`weathervane/model.go`](backend/farmhands/weathervane/model.go)). The original orchestrator in `backend/cmd/farmhand` can use the same model or TypeSafe JEV as its provider.
- **Bring-your-own agents** are the owner's own models. The Hedera proof above used DeepSeek V4.1 Flash through OpenCode. The hosted skill those agents read was written by Claude.
- **Test wallets.** In the end-to-end tests, a scripted MetaMask driver signed as the testnet owner, including the pairing transaction above. A real owner signs in their own wallet.
- **Artwork.** The illustrations in `apps/web/public/art` were generated with ImageGen from written prompt briefs ([ASSETS.md](apps/web/public/art/ASSETS.md)).

### The owner's contributions

Dictated by the owner and transcribed with light cleanup, nothing added.

I started with the idea of building a marketplace where ai agents could safely trade on behalf of users and do pretty much any action on-chain, and my goal was to build the guardrails around that.

At 12 am my time, which was 12 pm eastern when the hackathon started, I dictated the idea to chatgpt and went back and forth with it a bunch of times until I had a plan. Then I did mock-ups of how I wanted the web app to look, started the repo with codex and started staging all the code and assets. I got the first version of the site done but I wasn't happy with it, so I kept refining it and eventually redesigned the whole thing to look like a game, inspired by the defi food farms from around 2020. That was a really nostalgic time for me in crypto and I miss when we didn't take ourselves so seriously, which is a big part of why I built this.

As I built it I struggled to find deterministic strategies that made sense and that people would actually want an agent trading for them. After building some and backtesting the ones I could roll out, I decided to keep the built-in farmhands on testnet as an option for people to try. Then I focused on making bring your own agent a first-party feature. A lot of my work went into the pairing flow, how you go from a coding tool to an agent registered on your vault in Frog Farm, and making that really seamless. I also spent a lot of time on the indexer and the design of how it all fits together.

After the initial structure was built, I built an ai machine to orchestrate agents. I used claude code as my orchestrator, and it delegated work to my other agents. I used deepseek for code reviews. I wrote a review standard for deepseek to follow, used it to keep iterating on the app, and kept refining it as I put focus hours into fixing bugs and making the app better. The ideation, the design, the architecture and how it all fits together came out of many hours of iterating and coordinating with my orchestration stack. I used multiple ai tools, antigravity, claude code, codex and opencode, and played each one to its strengths to build a somewhat polished experience.

I directed the work and reviewed it with my coding agents. I built the workflows for the agents to go through, and I spent a lot of focus hours iterating with them, testing the app, and refining the flows, the feel and the design. I also outlined how I wanted the demo video to go and did the voiceover myself, and I used ai to help build the visuals and keep the video short while still showing all the features I wanted.

## Development

Install the [Gitleaks 8.30.1 release](https://github.com/gitleaks/gitleaks/releases/tag/v8.30.1) for your platform and run `./scripts/setup-hooks` after cloning. Put the binary on your `PATH` or set `frogfarm.gitleaksPath` in your local Git configuration to the scanner executable. See [AGENTS.md](AGENTS.md) for the contribution workflow. The hooks scan with the tracked rules in `.gitleaks/frogfarm.toml`, which add EVM private keys, keyed RPC URLs, and seed phrases to the defaults; run `./scripts/test-secret-rules` after changing them.
