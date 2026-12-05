# Frog Farm contracts

Foundry project for `FrogVault`, its factory, and typed swap adapters.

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

## Grant limits

Each grant bounds the operator with a per-trade cap, a total budget, an expiry, allowed route hashes, and a rate limit of `maxExecutionsPerWindow` successful executions per `windowSeconds` fixed window. The recommended default is 4 per 6 hours. `executionsRemaining(grantId)` returns the executions left and when the current window resets.

## Adapters

| Adapter | Route encoding | Venue |
| --- | --- | --- |
| `UniswapV3Adapter` | Packed v3 path `tokenIn \| fee \| ... \| tokenOut` | Uniswap SwapRouter02 `exactInput` |
| `GuardedUniswapV3Adapter` | Same packed v3 path | SwapRouter02 `exactInput` after owner-set pool manipulation checks |
| `UniswapV4Adapter` | `abi.encode(PoolKey)` for one pool (160 bytes) | Uniswap v4 PoolManager `unlock` and `swap` (no Universal Router or Permit2) |
| `OracleSwapAdapter` (demo only) | `abi.encodePacked(tokenIn, tokenOut)` | Own inventory at the Chainlink price less a spread |

The vault forwards only routes whose `keccak256` hash the owner granted. Adapters send output only back to the calling vault and keep no approvals. The Uniswap adapters also keep no balances: each requires receiving exactly `amountIn` (`InputNotReceived` for fee-on-transfer input) and returns whatever input the venue did not consume, measured from its own balance, so a partial fill never strands input and stray dust is never paid out. The demo `OracleSwapAdapter` holds its own fill inventory.

A v4 route hash pins the whole `PoolKey`, including the fee and the hooks contract, so owners allowlist exact pools. The v4 adapter rejects native currency, pays the PoolManager only what the swap owes, and returns unused input to the vault. Hooks can change a swap's price. For example, the owner of the DynamicFee hook used by most Base stock pools can set the LP fee and a hook fee close to 100%. Output from such pools is protected only by the vault's oracle floor, so grant hooked pools only for tokens with the oracle check enabled.

`GuardedUniswapV3Adapter` adds pool manipulation checks that the vault owner sets per vault and the operator cannot change. Before each swap it checks every hop: the pool must be the factory's (its CREATE2 address must have code), its spot tick must be within `maxSpotTwapDeviationBps` of its `twapWindow` mean tick, and the route's spot price must be within `maxSpotOracleDeviationBps` of the vault's own Chainlink prices. In the oracle-optional profile, the Chainlink check is skipped when the vault opts either token out of the oracle check; the production profile reverts `OracleCheckRequired` instead (see the profiles below). The adapter then raises the router's minimum output to the route's TWAP output after pool fees, less `maxSlippageBps`. With the Chainlink check on or off, the operator's minimum can never be looser than the owner's slippage setting. Defaults are 200, 300 and 50 bps with a 300 s window. Bounds are 10 to 1,000, 10 to 2,000 and 1 to 500 bps, and 120 to 3,600 s. The owner can explicitly opt out of the spot/TWAP check. The spot/Chainlink check can be opted out of only in the oracle-optional profile; the production profile refuses it with `OracleOptOutNotAllowed`. The slippage floor always applies. A pool whose observations do not cover the window reverts `ObservationTooShort`; raise its cardinality with `increaseObservationCardinalityNext`. Only the vault's `owner()` can call `setGuardConfig` and `resetGuardConfig`, directly or through `ownerExecute`. `guardSettings`, `twapQuote`, `twapMinOut` and `previewSwap` show the effective floor. The vault's oracle floor and balance check still run after the adapter.

The adapter is deployed in one of two profiles, fixed at construction (`oracleRequired`):

- **Production.** The Chainlink cross-check is mandatory. `setGuardConfig` refuses the opt-out (`OracleOptOutNotAllowed`), and a swap reverts `OracleCheckRequired(token)` while the vault has turned off the oracle check for either swap token. Base mainnet always deploys this profile.
- **Oracle-optional.** The default on testnets. Bots may trade with Chainlink off. Then every reference comes from the pools themselves. A dislocation held for the whole TWAP window in a thin pool moves both the spot and the TWAP, so the spot/TWAP check and the TWAP floor agree with the distorted price. Use this profile only where that risk is accepted.

Token decimals above 36 and feed decimals above 18 revert PriceFloor's `UnsupportedTokenDecimals` or `UnsupportedFeedDecimals`. Quotes and Chainlink conversions use full-precision 512-bit `mulDiv` and revert `QuoteOverflow` rather than panic. The adapter checks it received exactly `amountIn` (`InputNotReceived` for fee-on-transfer input). It returns input the router did not consume to the vault. Only balance above what the adapter held before the swap is returned, so stray dust is never paid out. Because the TWAP floor is computed for the whole input, a fill short by more than the slippage setting reverts anyway. SwapRouter02 checks only its own gross output against the raised minimum, so the adapter also checks the vault's actual `tokenOut` balance increase and reverts `InsufficientOutput` when a token taxed on delivery arrives short.

Gas, from the Base Sepolia fork tests, one hop:

- On a fresh fee-500 pool, `execute` costs 322,189 with `UniswapV3Adapter` and 365,148 with the oracle-optional guarded adapter, so the guard adds 42,959.
- On the live tUSDC/tWBTC pool, which has a 100-slot observation history, it costs 311,994 and 379,462 with the production profile, so the guard adds 67,468.

On mock pools an extra hop adds about 26,000. Run the fork tests with `BASE_SEPOLIA_FORK_TESTS=true forge test --match-path test/fork/BaseSepoliaGuardedV3.fork.t.sol -vv`. One suite creates its own pool. The other runs against the live keeper-maintained pool at a pinned block. `test/fork/BaseSepoliaGuardedDemo.fork.t.sol` runs the deployed adapter `0x21f1…d470` against the live demo vault with its Chainlink check off: a 10% same-block push is blocked, a 1% push is held by the TWAP floor, and the same push through the plain adapter costs the vault 9.7%.

`src/demo/` holds testnet-only contracts for the Hedera permission demo: `DemoToken` (owner-mintable ERC20), `DemoPriceFeed` (owner-set feed for local anvil runs) and `OracleSwapAdapter`. Hedera testnet has no BTC/ETH liquidity we control, so `OracleSwapAdapter` fills swaps from its own inventory. Never enable these in a production vault.

`src/TestnetFaucet.sol` is a testnet-only token faucet: anyone may claim fixed amounts of two pre-minted demo tokens (tUSDC and tWBTC on Hedera testnet) once per address per 24 hours. Its constructor reverts on any chain other than Hedera testnet (296) and Base Sepolia (84532). Never deploy it on a mainnet.

## Mainnet hardening (audit response)

Two independent audits reviewed the testnet release: Codex (findings C1 to C9) and Gemini Neon (C-1 to C-7 and W-1). The contracts deployed on Base Sepolia and Hedera testnet stay as they are. This section describes the next version, for mainnet. The vault stays non-upgradeable; every change below is fixed at deployment.

### ABI changes

- `FrogVault` constructor: `(owner, sequencerUptimeFeed, requireOracle)`. Vaults come from the factory, which sets both values per chain.
- `FrogVault` additions: `requireOracle()`, `MAX_STALENESS()` (2 days), `grantInvalidated(grantId)`, `tokenFirstValidGrantId(token)`, the event `TokenProtectionWeakened(token, firstValidGrantId)`, and the errors `RenounceDisabled`, `OracleCheckRequired(token)`, `GrantInvalidated(grantId)`, and PriceFloor's `UnsupportedTokenDecimals(token, decimals)`, `UnsupportedFeedDecimals(feed, decimals)` and `FloorOverflow`. `renounceOwnership()` now always reverts. `MAX_TOKEN_SPREAD_BPS` is 500 (was 2,500). `getGrant`, `getToken`, `execute` and every existing event keep their shapes, so clients still read the deployed testnet vaults.
- `FrogVaultFactory` additions: `isVault(address)`, `requireOracle()`, `hasSequencer(chainId)`, `isTestnet(chainId)`, `BASE_SEQUENCER_UPTIME_FEED()`, and the errors `SequencerFeedRequired`, `UnexpectedSequencerFeed`, `InvalidSequencerFeed`.
- `UniswapV3Adapter` and `UniswapV4Adapter`: the errors `ZeroAddress` and `InputNotReceived(received, amountIn)`.
- `GuardedUniswapV3Adapter`: the error `InsufficientOutput(amountOut, minAmountOut)`. Its decimals errors are now PriceFloor's, with the same signatures and selectors. `swap` returns the measured output.
- `OracleSwapAdapter` (demo): the error `UnsupportedChain(chainId)`; it deploys only on 296, 84532 and 31337.

### Findings and fixes

| Finding | Severity | Resolution |
| --- | --- | --- |
| Codex C1: oracle opt-out with an ordinary adapter leaves no price bound | High | **Fixed.** The factory sets an immutable `requireOracle` on every chain except 31337, 84532 and 296. Such a vault refuses the per-token oracle opt-out in `setTokens` (`OracleCheckRequired`), and grant creation and `execute` check it again, so every mainnet swap has the vault's Chainlink floor whatever the adapter. Testnets keep the opt-out, where PR #75's off-chain `unbounded-price` block still applies. |
| Codex C2: guarded V3 without Chainlink can agree with a persistently distorted pool | High | **Fixed for mainnet by C1.** A mainnet vault cannot turn the oracle off, and the guarded production profile already makes the Chainlink cross-check mandatory. Oracle-free guarded routes remain testnet-only. Reviewing intermediate route assets and pool liquidity stays part of route approval (off-chain). |
| Codex C3: token setting changes silently change existing grants | Medium | **Fixed.** Disallowing an allowed token permanently invalidates every existing grant using it. For a token with its oracle check on, turning the check off, changing the feed, or raising the spread or feed age also invalidates those grants: execution reverts `GrantInvalidated`, `grantInvalidated(id)` reports it, and `TokenProtectionWeakened(token, firstValidGrantId)` is emitted. Tightening applies to live grants. The owner re-creates any grant still wanted, reviewing it under the new settings. The per-token spread cap is 500 bps, so a pair's floor is at most 10% below the oracle value (was 50%), and the feed age is capped at 2 days. Token and feed decimals are validated at allowlisting. Whether a feed prices the right asset in USD cannot be verified on-chain; that stays in the reviewed chain manifest. |
| Codex C4: immutable sequencer feed and unbounded scaling | Medium | **Fixed.** The factory requires a sequencer feed on Base, OP and Arbitrum, requires Chainlink's published Base feed on Base, and requires any feed to have code and answer like an uptime feed (0 or 1, past start). `PriceFloor` converts in exact full precision without overflowing intermediates and reverts with explicit errors (`UnsupportedTokenDecimals`, `UnsupportedFeedDecimals`, `FloorOverflow`) instead of panicking; a token or feed whose decimals change after allowlisting reverts the same way. Not changed: flooring the expected output before applying the spread lowers the floor by at most one raw unit. Recovery from an immutable misconfiguration is a new factory and an owner-driven migration (see C8). |
| Codex C5: balance deltas and V3 input retention | Medium | **Fixed.** Both Uniswap adapters require receiving exactly `amountIn` and refund unused input from their balance delta. Tests cover fee-on-transfer input, USDT-style no-return tokens with zero-first approvals, partial fills (including a real one against SwapRouter02 on a Base Sepolia fork) and dust. Not changed: rebasing or dishonest tokens can still mislead balance accounting, so mainnet tokens must be vetted conventional ERC-20s. |
| Codex C6: adapter and hook authority must be visible at approval | Medium | **Not a contract change.** The owner already enables exact adapter addresses and route hashes that pin V4 hooks. Pinning the deployed code and dependencies in the chain manifests, reviewing hook fees, and keeping `OracleSwapAdapter` out of production remain release checks; the demo adapter now refuses to deploy outside testnets. |
| Codex C7: Hedera demo coverage does not establish HTS support | High | **Out of contract scope.** A Hedera mainnet factory would set `requireOracle`, and no Hedera mainnet feeds are configured, so no grant can trade there until feeds are qualified. HTS association, custom fees and relay behaviour remain release blockers for Hedera mainnet. |
| Codex C8: renouncing ownership strands grants and funds | Medium | **Fixed.** `renounceOwnership` reverts `RenounceDisabled`, including through `multicall`. Two-step transfer still works. Migration to a new vault stays owner-driven: revoke the old grants, withdraw, deposit into a vault from the new factory, re-create the grants, and re-authorize reporters. |
| Codex C9: fixed-window and per-grant quotas | Low | **Not changed.** The fixed window (up to twice the limit around a boundary) and per-grant budgets are documented behaviour (see Grant limits). The UI should show aggregate exposure across overlapping grants. Grants survive an ownership transfer; a new owner should review them. |
| Gemini C-1: guarded adapter does not check net `tokenOut` | Medium | **Fixed.** The adapter measures the vault's `tokenOut` balance increase and reverts `InsufficientOutput` below the raised minimum. |
| Gemini C-2: V3 adapter traps unspent input; no received check | Medium | **Fixed.** As C5, plus a zero-router check. |
| Gemini C-3: V4 adapter refunds `amountIn - paid`; no received check | Medium | **Fixed.** As C5: refund from the balance delta, plus a zero-PoolManager check. |
| Gemini C-4: `PriceFloor` can overflow for high decimals | Medium | **Fixed.** As C4; the demo `OracleSwapAdapter` uses the same conversion. |
| Gemini C-5: Hedera HTS association for adapters | Low | **Not changed.** Hedera mainnet trading is out of scope (see C7). An adapter build for HTS tokens needs auto-association at deployment or an association entrypoint. |
| Gemini C-6: renounce, and `spent + amountIn` can panic | Low | **Fixed.** Renounce as C8; the budget check is `amountIn > totalBudget - spent`, which cannot overflow. |
| Gemini C-7: feed bounds, immutable sequencer feed, native deposits, demo chain guard | Info | (1) Not changed: aggregator `minAnswer`/`maxAnswer` are not reliably readable through proxies; the spread, the feed-age cap and revocation are the controls. (2) The feed is now validated at construction; replacing it means a new factory (C4). (3) Not changed: native currency is not a trading asset, and `receive` stays minimal so a 2,300-gas transfer still lands. (4) Fixed: `OracleSwapAdapter` reverts `UnsupportedChain` outside 296, 84532 and 31337. |
| Gemini W-1: origin checks depend on a bounded log scan | High | **Fixed.** `FrogVaultFactory.isVault(vault)` is set at creation. The web `verifyVaultOrigin` asks `isVault` first and falls back to the `VaultCreated` log scan only for factories without it (the deployed testnet ones). |

Gas for identical calls on mock venues, before and after (each `execute` and adapter swap is the second on its grant or adapter, so the first-use costs are excluded):

| Call | Before | After | Change |
| --- | ---: | ---: | ---: |
| `createVault` | 2,854,368 | 3,259,659 | +405,291 (larger vault code, and the `isVault` write) |
| `setTokens`, two oracle-checked tokens | 84,311 | 98,532 | +14,221 (token and feed decimals checks) |
| `grant`, one grant | 250,483 | 250,554 | +71 |
| `execute` through a mock adapter, oracle on | 182,738 | 184,236 | +1,498 |
| `execute` through the guarded V3 adapter, production profile | 300,353 | 304,073 | +3,720 |
| `UniswapV3Adapter.swap` | 140,690 | 143,682 | +2,992 |
| `UniswapV4Adapter.swap` | 209,772 | 212,582 | +2,810 |

`MainnetHardening.t.sol` holds the factory, vault and PriceFloor tests; the adapter files and `test/fork/BaseSepoliaPlainV3.fork.t.sol` hold the adapter ones.

## Scripts

| Script | Purpose |
| --- | --- |
| `script/Deploy.s.sol` | Deploys `FrogVaultFactory` and `UniswapV3Adapter` from `deploy/chains.json` |
| `script/DeployGuardedAdapter.s.sol` | Deploys `GuardedUniswapV3Adapter` after checking the router's factory and the pool init code hash against live pools |
| `script/HederaDemo.s.sol` | Hedera testnet (or local anvil) grant, swap, over-limit and revocation demo |
| `script/DeployFaucet.s.sol` | Deploys `TestnetFaucet` on Hedera testnet and mints its tUSDC and tWBTC |

Signers come only from forge flags (`--account <keystore>`). Broadcast runs write records to `deploy/records/<chainId>/`; `foundry.toml` limits script file access to `deploy/chains.json` and `deploy/records`. See [deploy/README.md](../deploy/README.md) for commands and Hedera notes. The default `evm_version = "cancun"` also runs on Hedera.

Run `forge test --match-test testWeakensVectors -vv` from `contracts/` to reproduce the 128-case weakening mask. The `weakens-vectors` log provides the 128 low bits for the Solidity fixture. Both Forge and Vitest compare their results with that same fixture.
