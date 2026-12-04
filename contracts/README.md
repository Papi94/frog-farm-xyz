# Frog Farm contracts

Foundry project for `FrogVault`, `FrogVaultV2` (range orders), their factories, typed swap adapters and position drivers.

## Tests

Unit tests run offline. Fork tests are skipped unless `BASE_FORK_TESTS=true`:

```sh
forge test
```

The Base fork tests swap through live Coinbase stock pools with Chainlink price floors at a pinned block: the NVDAc/USDC Uniswap v3 pool, the NVDAc/USDC v4 pool behind the DynamicFee hook, and the hookless GOOGLc/USDC v4 pool. Coinbase stock tokens are Base B20 tokens, so the fork needs Foundry 1.9 or later with the Base network and the Denim hardfork:

```sh
BASE_FORK_TESTS=true forge test --match-path 'test/fork/*' --network base --hardfork base:Denim
```

They read `BASE_RPC_URL` and default to a public archive RPC listed on Chainlist.

`BaseUniswapV3Positions.fork.t.sol` runs FrogVaultV2 range orders against the live v3 NonfungiblePositionManager. It uses the WETH/USDC 0.05% pool, where WETH is token0, and the cbBTC/USDC 0.05% pool, where USDC is token0. It records gas snapshots for open, close, `closeCrossed` and collect in `snapshots/FrogVaultV2-UniswapV3.json`.

`BaseFrogVaultV2Venues.fork.t.sol` runs the real FrogVaultV2 with both drivers. It places v4 orders in the live hookless native-ETH/USDC 0.05% pool, places v3 and v4 orders side by side in one vault, and checks that the DynamicFee stock-pool hook is refused. It records v4 gas snapshots in `snapshots/FrogVaultV2-UniswapV4.json`.

`BaseUniswapV4Positions.fork.t.sol` runs the Uniswap v4 position driver against the live PositionManager, PoolManager and Permit2. It uses the hookless native-ETH/USDC 0.05% and WETH/USDC 0.3% pools, plus hookless pools the test initialises itself, and drives the driver through `test/harness/V4VaultHarness.sol`, a stand-in for how FrogVault v2 delegatecalls it. Its pinned block is recent, so `BASE_RPC_URL=https://mainnet.base.org` also serves it when the default endpoint rate-limits.

## Range orders (FrogVaultV2)

`FrogVaultV2` is `FrogVault` plus the `FrogPositions` module. The range-order logic is in the linked `PositionLogic` library, which forge links automatically in tests and scripts. Venue code sits behind `IPositionDriver` and runs by delegatecall, so the vault owns every position NFT. `UniswapV3PositionDriver` targets the v3 NonfungiblePositionManager (`0x03a5…34f1` on Base). `src/drivers/UniswapV4PositionDriver.sol` implements `IPositionDriver` for one-sided range orders in hookless, static-fee Uniswap v4 pools, including native-ETH pools. FrogVault v2 delegatecalls it; see `design.md` for the guardrails.

| Owner setup | Call |
| --- | --- |
| Enable a venue for new orders | `setVenue(venue, true)` |
| Whitelist both pool tokens with oracle checks (native ETH under `NATIVE_CURRENCY`) | `setTokens` |
| Create grants | `grantPositions(PositionGrantParams[])` |

| Who | Call | When |
| --- | --- | --- |
| Operator | `openPosition(grantId, tickLower, tickUpper, amountIn, deadline)` | Live grant; band, gap, caps and window checks pass |
| Operator or owner | `closePosition`, `collectFees` | Any time |
| Owner | `closeAllPositions(deadline)` | Any time |
| Anyone | `closeCrossed` | The order holds none of its deposit token |
| Anyone | `unwind` | Grant revoked or expired, order too old, venue disabled, or token removed |
| Anyone | `reconcile` | The owner moved the NFT out through `ownerExecute` |

Views: `getPositionGrant`, `getPosition`, `positionStatus`, `unwindable`, `openPositionIds`, `oracleTick`, `grantKind` and `grantOperator`. See `design.md` for the rules.

## Grant limits

Each grant bounds the operator with a per-trade cap, a total budget, an expiry, allowed route hashes, and a rate limit of `maxExecutionsPerWindow` successful executions per `windowSeconds` fixed window. The recommended default is 4 per 6 hours. `executionsRemaining(grantId)` returns the executions left and when the current window resets.

## Adapters

| Adapter | Route encoding | Venue |
| --- | --- | --- |
| `UniswapV3Adapter` | Packed v3 path `tokenIn \| fee \| ... \| tokenOut` | Uniswap SwapRouter02 `exactInput` |
| `UniswapV4Adapter` | `abi.encode(PoolKey)` for one pool (160 bytes) | Uniswap v4 PoolManager `unlock` and `swap` (no Universal Router or Permit2) |
| `OracleSwapAdapter` (demo only) | `abi.encodePacked(tokenIn, tokenOut)` | Own inventory at the Chainlink price less a spread |

The vault forwards only routes whose `keccak256` hash the owner granted. Adapters send output only back to the calling vault and keep no approvals. `UniswapV3Adapter` also keeps no balances; the demo `OracleSwapAdapter` holds its own fill inventory.

A v4 route hash pins the whole `PoolKey`, including the fee and the hooks contract, so owners allowlist exact pools. The v4 adapter rejects native currency, pays the PoolManager only what the swap owes, and returns unused input to the vault. Hooks can change a swap's price. For example, the owner of the DynamicFee hook used by most Base stock pools can set the LP fee and a hook fee close to 100%. Output from such pools is protected only by the vault's oracle floor, so grant hooked pools only for tokens with the oracle check enabled.

`src/demo/` holds testnet-only contracts for the Hedera permission demo: `DemoToken` (owner-mintable ERC20), `DemoPriceFeed` (owner-set feed for local anvil runs) and `OracleSwapAdapter`. Hedera testnet has no BTC/ETH liquidity we control, so `OracleSwapAdapter` fills swaps from its own inventory. Never enable these in a production vault.

## Scripts

| Script | Purpose |
| --- | --- |
| `script/Deploy.s.sol` | Deploys `FrogVaultFactory` and `UniswapV3Adapter` from `deploy/chains.json` |
| `script/HederaDemo.s.sol` | Hedera testnet (or local anvil) grant, swap, over-limit and revocation demo |

Signers come only from forge flags (`--account <keystore>`). Broadcast runs write records to `deploy/records/<chainId>/`; `foundry.toml` limits script file access to `deploy/chains.json` and `deploy/records`. See [deploy/README.md](../deploy/README.md) for commands and Hedera notes. The default `evm_version = "cancun"` also runs on Hedera.
