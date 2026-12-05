# Deployment

Keep reproducible deployment instructions and configuration here. Record the chain ID, contract addresses, and deployment transaction hashes alongside the relevant release. Verify addresses and network configuration before enabling an adapter.

Inject service credentials and signing access through the deployment environment. Keep the operator signer scoped to its vault grants. Keep the owner signer separate from the orchestrator.

| Path | Purpose |
| --- | --- |
| [`chains.json`](chains.json) | Explicit per-chain settings: RPCs, explorers, sequencer feed, tokens, Chainlink feeds, routers, feature flags |
| [`scripts/chainlist-rpcs.mjs`](scripts/chainlist-rpcs.mjs) | Prints keyless public RPCs from Chainlist for review |
| [`records/`](records/README.md) | Deployment records written by broadcast runs |
| [`../contracts/script/Deploy.s.sol`](../contracts/script/Deploy.s.sol) | Deploys `FrogVaultFactory` and `UniswapV3Adapter` |
| [`../contracts/script/HederaDemo.s.sol`](../contracts/script/HederaDemo.s.sol) | Hedera testnet permission and revocation demo |

## Chain configuration

`chains.json` is keyed by decimal chain ID: Base `8453`, Base Sepolia `84532`, Hedera testnet `296`, Hedera mainnet `295`. Each entry lists public keyless RPC URLs, explorer URL templates, the L2 sequencer uptime feed (Base mainnet only; `null` elsewhere), tokens with their Chainlink USD feeds and recommended vault settings, and the Uniswap or SaucerSwap addresses known so far.

- `null` means not available or not chosen. Scripts treat it as absent.
- Each chain's `verification` block says how its addresses were checked (read-only calls on 2026-12-04) and lists the entries that are still unverified. Verify an address before enabling an adapter or whitelisting a token that uses it.
- `oracleDefaults` holds the recommended token settings: 100 bps spread per token and a maximum feed age of heartbeat + 1 hour (90,000 s for 24 h heartbeat feeds). Default Farmhands act only on grants whose tokens both have the oracle check enabled and a spread at or below 100 bps.
- SaucerSwap V2 on Hedera is a Uniswap v3 SwapRouter fork whose `exactInputSingle` struct has a deadline field (selector `0x414bf389`). `UniswapV3Adapter` does not support it, so Hedera deployments deploy no swap adapter.
- `features.agentProposedTransactions` is the per-chain switch for agent-proposed owner transactions (design.md, "Agent-proposed transactions"). It is `false` everywhere and nothing reads it yet. Keep it `false` until the backend and UI guardrails in the design exist.

### Refreshing RPC URLs from Chainlist

[Chainlist](https://chainlist.org) publishes every chain's RPC list at <https://chainlist.org/rpcs.json>: an array of chains with `chainId`, `name`, `explorers`, and `rpc` entries of the form `{url, tracking}`. The helper prints the HTTPS endpoints that need no API key. It drops `wss://` and `http://` URLs, `${...}` templates, credentials, key query parameters, and paths with embedded hex or UUID tokens. It never edits `chains.json`.

```sh
node deploy/scripts/chainlist-rpcs.mjs 8453 84532 296 295
node deploy/scripts/chainlist-rpcs.mjs --no-tracking 8453          # only tracking=none endpoints
node deploy/scripts/chainlist-rpcs.mjs --json 296                  # machine-readable
node deploy/scripts/chainlist-rpcs.mjs --file rpcs.json 8453       # use a saved copy
node --test deploy/scripts/                                        # helper tests
```

Before adding a URL to `chains.json`, confirm that `cast chain-id --rpc-url <url>` returns the expected ID. Prefer the operator's own endpoint first (`mainnet.base.org`, `sepolia.base.org`, `*.hashio.io`). Note that some public endpoints, `mainnet.base.org` among them, do not serve archive state for fork tests.

## Deploying the factory and adapter

`Deploy.s.sol` reads `chains.json` for the connected chain ID and deploys:

- `FrogVaultFactory` with the chain's sequencer uptime feed, or `address(0)` where none applies (Base Sepolia, Hedera).
- `UniswapV3Adapter` with the chain's `uniswap.v3SwapRouter02`. Chains without one, such as Hedera, skip it.

Environment overrides: `SEQUENCER_UPTIME_FEED` and `UNISWAP_V3_ROUTER` (`0x0000000000000000000000000000000000000000` skips the adapter). An override cannot remove the sequencer check on a chain whose config has a feed. Chains missing from `chains.json` revert, except local anvil (`31337`). The script checks that configured feed and router addresses have code.

The broadcaster key comes only from forge flags. Import it once into an encrypted Foundry keystore. The key stays out of the checkout, the environment, and shell history:

```sh
cast wallet import frog-deployer --interactive
```

Run from `contracts/`. Without `--broadcast` forge only simulates against the live chain:

```sh
cd contracts
forge script script/Deploy.s.sol:Deploy --rpc-url https://sepolia.base.org --account frog-deployer
forge script script/Deploy.s.sol:Deploy --rpc-url https://sepolia.base.org --account frog-deployer --broadcast
```

Use `https://mainnet.base.org` for Base and `https://testnet.hashio.io/api` for Hedera testnet (add `--slow` on Hedera; see the gotchas below). `--private-key` also works for throwaway keys, but never paste a funded key into a command line.

A broadcast run writes `deploy/records/<chainId>/deploy-<timestamp>.json` (see [records/](records/README.md)). Copy the transaction hashes from `contracts/broadcast/` into the record (see [records/](records/README.md); `scripts/record-transactions.mjs` does it for the testnet scripts) and commit it with the release. Vaults are created per user through `FrogVaultFactory.createVault(owner)`; the owner then enables adapters, whitelists tokens, and creates grants in one `multicall`.

## Deploying the guarded Uniswap v3 adapter

`DeployGuardedAdapter.s.sol` deploys `GuardedUniswapV3Adapter` with values pinned in `chains.json` under `uniswap`:

- the router and factory addresses;
- the keccak256 of their runtime code (`v3SwapRouter02CodeHash`, `v3FactoryCodeHash`);
- the pool init code hash (`v3PoolInitCodeHash`).

Before deploying, the script checks both code hashes, that the router's `factory()` is the pinned factory, and that the init code hash reproduces every USDC/WETH pool the factory reports. It reverts on a mismatch, a missing pin, or no pool to check against.

The profile follows the chain's `testnet` flag. Mainnets always deploy the production profile, where the Chainlink cross-check cannot be turned off, and `GUARD_ORACLE_REQUIRED=false` reverts there. Testnets default to the oracle-optional profile; set `GUARD_ORACLE_REQUIRED=true` to deploy the production profile.

The adapter has no owner. Each vault owner opts in:

1. `setAdapter(guarded, true)` on the vault.
2. Optionally `setGuardConfig(vault, config)` on the adapter. Without it, the defaults apply. The owner can send this directly or inside the vault `multicall` as `ownerExecute([adapter.setGuardConfig(...)])`.
3. Revoke the grants on the old adapter and grant the same routes on the guarded adapter (a revoke-and-grant `multicall`). A grant's adapter is fixed when it is created.
4. Optionally `setAdapter(oldAdapter, false)`.

Each pool in a granted route needs observation history covering the TWAP window. Call `increaseObservationCardinalityNext` on new pools; otherwise every swap reverts `ObservationTooShort`.

On the Base Sepolia test pool, the keeper re-centres the price to Chainlink every 5 minutes. Right after a move, the spot sits up to about 1% from the 300 s TWAP. Trades on the side the move went against then fail the 50 bps TWAP floor until the TWAP catches up, while the other side passes. The live-pool fork test pins one such block. Smaller, more frequent keeper steps, or a wider owner slippage setting on testnet, reduce these holds.

```sh
cd contracts
forge script script/DeployGuardedAdapter.s.sol:DeployGuardedAdapter --rpc-url https://sepolia.base.org
forge script script/DeployGuardedAdapter.s.sol:DeployGuardedAdapter --rpc-url https://sepolia.base.org --account frog-deployer --broadcast
```

A broadcast writes `deploy/records/<chainId>/guarded-uniswap-v3-adapter-<timestamp>.json`.

Base Sepolia: `0x21f1e528B6e33041dc5C29975D981cDc58aCD470`, oracle-optional profile, Sourcify exact match ([record](records/84532/guarded-uniswap-v3-adapter-1796458386.json)). The pool `0x4561…2321` already has observation cardinality 100, which covers the 3,600 s maximum window. No vault uses it yet; the owner calls for the demo vault, and the runner and indexer config entries the hosted fleet needs first, are in [OWNER-CALLS-guarded-adapter-84532.md](OWNER-CALLS-guarded-adapter-84532.md).

## Hedera testnet permission demo

Hedera testnet has no BTC/ETH liquidity we control, so the demo uses test assets and a demo-only adapter:

- `DemoToken` (`contracts/src/demo/`): owner-mintable plain ERC20 tokens, tWBTC (8 decimals) and tUSDC (6 decimals). Plain ERC20 contracts on the Hedera EVM need no HTS association.
- `OracleSwapAdapter`: fills swaps from its own inventory at the Chainlink price less a configurable spread (50 bps in the demo), pays output only back to the calling vault (the recipient must be the caller), and accepts only the route `abi.encodePacked(tokenIn, tokenOut)`. It is not a market. Never enable it in a production vault.
- Chainlink testnet feeds from `chains.json`: BTC/USD for tWBTC and USDC/USD for tUSDC, at the default 100 bps spread and a 25 h maximum age.

`HederaDemo.s.sol` runs these steps:

1. The owner deploys tWBTC, tUSDC, the adapter (with 1 tWBTC inventory), a factory without a sequencer feed, and a vault holding 1,000 tUSDC.
2. The owner sends one `multicall`: `setAdapter` + `setTokens` (both tokens oracle-checked) + `grant` (the operator may buy tWBTC with tUSDC, 100 tUSDC per trade, 300 tUSDC total, 1 day expiry, one route).
3. The operator executes a permitted 50 tUSDC swap with the vault's oracle floor as its minimum. tWBTC arrives in the vault.
4. A 150 tUSDC swap by the operator must revert with `AmountAboveTradeLimit`.
5. The owner revokes the grant.
6. The step 3 swap must now revert with `GrantRevokedError`.

Steps 4 and 6 are simulated by the script against the state after the real transactions, because forge does not broadcast reverting transactions. The script fails if either step does not revert with the expected error (`AmountAboveTradeLimit` is selector `0xeeaec8a6`, `GrantRevokedError` is `0xdd80607d`). After the run, reproduce the revoked-grant rejection against the live chain with `cast` as shown below. The vault checks revocation before trade limits, so after step 5 an over-limit call also reports `GrantRevokedError`; the over-limit rejection is shown by the script's simulation and by `forge test`.

### Local run (anvil, mock feeds)

On chain `31337` the script deploys `DemoPriceFeed` mocks (BTC = 100,000 USD, USDC = 1 USD). Use anvil's unlocked default accounts, so no key is needed:

```sh
anvil                                     # separate terminal
cd contracts
DEMO_OPERATOR=0x70997970C51812dc3A010C7d01b50e0d17dc79C8 \
forge script script/HederaDemo.s.sol:HederaDemo --rpc-url http://127.0.0.1:8545 \
  --unlocked --sender 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266 --broadcast
```

Without `--rpc-url` the script runs entirely in memory. `forge test --match-contract HederaDemoTest` runs the same flow against mock feeds.

### Hedera testnet run

You need two Hedera testnet accounts with **ECDSA (secp256k1)** keys: an owner and an operator. ED25519 accounts cannot sign EVM transactions. Create them in the [Hedera portal](https://portal.hedera.com) with the ECDSA key type, or generate a key locally and send testnet HBAR from the [faucet](https://portal.hedera.com/faucet) to its EVM address, which creates a hollow account that completes on its first transaction. Fund the owner with at least 50 testnet HBAR and the operator with at least 5.

Import both keys into encrypted keystores. Never commit them or put them in `.env` files in the checkout:

```sh
cast wallet import frog-hedera-owner --interactive
cast wallet import frog-hedera-operator --interactive
```

Simulate first, then broadcast:

```sh
cd contracts
OWNER=$(cast wallet address --account frog-hedera-owner)
OPERATOR=$(cast wallet address --account frog-hedera-operator)

# Simulation against live Hedera testnet state; sends nothing.
DEMO_OPERATOR=$OPERATOR forge script script/HederaDemo.s.sol:HederaDemo \
  --rpc-url https://testnet.hashio.io/api \
  --account frog-hedera-owner --account frog-hedera-operator --sender $OWNER

# Broadcast, one transaction at a time.
DEMO_OPERATOR=$OPERATOR forge script script/HederaDemo.s.sol:HederaDemo \
  --rpc-url https://testnet.hashio.io/api \
  --account frog-hedera-owner --account frog-hedera-operator --sender $OWNER \
  --broadcast --slow
```

Without `DEMO_OPERATOR` the owner also acts as operator and only `--account frog-hedera-owner` is needed. The script warns in that case, because separate keys make a stronger demo.

The broadcast writes `deploy/records/296/hedera-demo-<timestamp>.json` with every address, the grant ID, the route, and the swap amounts. Reproduce the rejections against the live chain:

```sh
REC=$(ls -t ../deploy/records/296/hedera-demo-*.json | head -1)
VAULT=$(jq -r .frogVault "$REC"); GRANT=$(jq -r .grantId "$REC"); ROUTE=$(jq -r .route "$REC")
RPC=https://testnet.hashio.io/api
SIG='execute(uint256,uint256,uint256,bytes,uint256)'

# Read-only: the vault reverts for the operator with GrantRevokedError(uint256), selector 0xdd80607d.
cast call $VAULT "$SIG" $GRANT 50000000 1 $ROUTE $(( $(date +%s) + 600 )) --from $OPERATOR --rpc-url $RPC
# The grant shows revoked = true and spent = 50000000 from the permitted swap.
cast call $VAULT 'getGrant(uint256)((address,address,address,address,uint256,uint256,uint256,uint64,bool,uint32,uint32,uint64,uint32))' $GRANT --rpc-url $RPC

# Optional: a rejected transaction recorded on chain. The explicit gas limit skips estimation, so the
# transaction is submitted and reverts (status 0). It costs at least 80% of the gas limit in HBAR.
cast send $VAULT "$SIG" $GRANT 50000000 1 $ROUTE $(( $(date +%s) + 600 )) \
  --gas-limit 200000 --account frog-hedera-operator --rpc-url $RPC
```

Look up any address or transaction hash on [HashScan](https://hashscan.io/testnet).

### Hedera testnet basket tokens

Chainlink lists seven USD feeds on Hedera testnet: BTC, ETH, HBAR, LINK, USDC, USDT, and DAI ([directory](https://reference-data-directory.vercel.app/feeds-hedera-testnet.json), the data behind the docs' Hedera testnet tab). All seven answered within their 24 h heartbeat on 2026-12-04, with `description()` and 8 decimals matching the docs. `contracts/script/HederaBasketTokens.s.sol` adds a test token for each volatile asset besides BTC: an owner-mintable `DemoToken` registered with the existing `OracleSwapAdapter` at the real feed (25 h maximum age), with about $1,000 of adapter inventory. The adapter prices any token from its feed, so no contract change is needed. The script reads the adapter, tUSDC, and the feeds from `chains.json`, requires the broadcaster to own the adapter, and after its transactions quotes one whole token into tUSDC through the live feeds, failing on a zero quote.

| Token | Decimals | Feed | Address | Adapter inventory |
| --- | --- | --- | --- | --- |
| tWETH | 18 | ETH / USD `0xb9d461e0b962aF219866aDfA7DD19C52bB9871b9` | `0x5F6fCb60b25A0835C7c2e4bfaa1dE8fA440aA8b7` | 0.65 |
| tHBAR | 8 | HBAR / USD `0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a` | `0x4Ff2CDD39CE318daA5e7f9E22DF098210840f441` | 20,000 |
| tLINK | 18 | LINK / USD `0xF111b70231E89D69eBC9f6C9208e9890383Ef432` | `0xCb5634fd1f46848175541Ee292D23f7dC9731D59` | 120 |

The run is recorded in `records/296/hedera-basket-tokens-1796373774.json`. It took nine transactions and cost the owner about 3.8 HBAR. A vault whitelists a basket token like tWBTC: with `setTokens`, its feed, `maxStaleness` 90000, and `maxSpreadBps` 100. The adapter holds 55 tUSDC, which limits sells into tUSDC until the owner mints more inventory.

```sh
cd contracts
forge test --match-contract HederaBasketTokensTest
forge script script/HederaBasketTokens.s.sol:HederaBasketTokens --rpc-url https://testnet.hashio.io/api \
  --account frog-hedera-owner --sender $OWNER                       # simulation
forge script script/HederaBasketTokens.s.sol:HederaBasketTokens --rpc-url https://testnet.hashio.io/api \
  --account frog-hedera-owner --sender $OWNER --broadcast --slow    # deploys a new set
```

### Hedera testnet token faucet

`contracts/src/TestnetFaucet.sol` lets a visitor get demo tokens with one transaction: `claim()` sends the caller 1,000 tUSDC and 0.01 tWBTC, at most once per address per 24 hours, and the caller pays its own gas. The owner can change the amounts (`setAmounts`), `pause`/`unpause` claims, and `sweep` any token balance. The constructor reverts on every chain except Hedera testnet (296) and Base Sepolia (84532). Never deploy it on a mainnet.

`contracts/script/DeployFaucet.s.sol` reads tUSDC and tWBTC from `chains.json`, requires the broadcaster to own both DemoTokens, deploys the faucet owned by the broadcaster, and mints 1,000,000 tUSDC and 10 tWBTC to it. It takes three transactions. A forked dry run on 2026-12-05 set gas limits of about 0.85 million (faucet creation) plus 0.07 and 0.08 million (mints), about 1.0 million in total, which at the quoted 1,880 gwei costs about 1.5–1.9 HBAR. Forge checks the balance against the doubled max fee, about 3.8 HBAR.

```sh
cd contracts
forge test --match-contract 'TestnetFaucetTest|DeployFaucetTest'
forge script script/DeployFaucet.s.sol:DeployFaucet --rpc-url https://testnet.hashio.io/api \
  --account frog-hedera-owner --sender $OWNER                       # simulation
forge script script/DeployFaucet.s.sol:DeployFaucet --rpc-url https://testnet.hashio.io/api \
  --account frog-hedera-owner --sender $OWNER --broadcast --slow    # deploys and funds a faucet
```

The broadcast writes `records/296/testnet-faucet-<timestamp>.json`. Copy the transaction hashes into it as for the other records, then add its `faucet` address to `apps/web/src/config/deployments.json` under `296`; `deployments.test.ts` checks that the web app ships the latest record's faucet.

### Hedera gas and EVM notes

- **EVM version.** Hedera supports Cancun opcodes since release v0.50 (HIP-865: `TSTORE`, `TLOAD`, `MCOPY`) and now runs the Prague EVM with EIP-7702 disabled. It has no EIP-4844 blobs and rejects type 3 and type 4 transactions ([Hedera docs](https://docs.hedera.com/evm/development/deploying), [HIP-865](https://hips.hedera.com/hip/hip-865)). On 2026-12-04, read-only `eth_call` contract-creation probes on testnet confirmed that `PUSH0`, `MCOPY`, `TSTORE`/`TLOAD` and `BLOBBASEFEE` execute, while an undefined opcode fails. The contracts' `evm_version = "cancun"` therefore works on Hedera unchanged and no separate Foundry profile is needed. A forked dry run of both scripts against testnet also succeeded. If a network ever lacks Cancun, build with `FOUNDRY_EVM_VERSION=shanghai`, which keeps solc from emitting `MCOPY`.
- **Gas price and charging.** The relay quotes gas in weibars. On 2026-12-04 `cast gas-price` returned 1,750 gwei on testnet and 1,670 gwei on mainnet, and forge sets the max fee to about twice that. Hedera charges at least 80% of the gas limit even when less is used, so inflated limits cost real HBAR. Forge's default `--gas-estimate-multiplier 130` is a reasonable balance; raise it only after an out-of-gas failure.
- **Demo cost.** The forked dry run set gas limits totalling about 11.8 million across 12 transactions. The largest are `FrogVaultFactory` creation and `createVault`, about 3.8 million each, under Hedera's 15 million per-transaction limit. At the quoted testnet price the owner pays roughly 17–21 HBAR and the operator's swap (about 0.34 million gas) under 1 HBAR. Forge checks balances against the doubled max fee (about 41 HBAR for the owner), hence the funding amounts above.
- **Large deployments.** `FrogVaultFactory` initcode is about 13 KB, above Hedera's standard 6 KB transaction size. The JSON-RPC relay handles larger Ethereum transactions itself. If it rejects one for size or times out, rerun with `--resume` instead of starting over.
- **Use `--slow`.** The relay and mirror node lag consensus by a few seconds. Sending transactions one at a time avoids nonce errors and reads of stale state. The public hashio endpoint is rate limited, so prefer a dedicated relay for repeated runs.
- **Native value units.** Inside contracts `msg.value` is in tinybars (1 HBAR = 10^8), while JSON-RPC values use weibars (10^18). Owner calls through `ownerExecute` with native value must use tinybars. The demo sends no native value.
- **Feeds.** On 2026-12-04 the testnet BTC/USD and USDC/USD feeds had updated within minutes. Execution reverts with `StalePrice` if a feed is older than the 25 h maximum. `description()` on the BTC/USD feed reverted through the relay while `latestRoundData()` worked, so do not rely on `description()`.
- **No sequencer.** Hedera has no sequencer uptime feed; factories pass `address(0)`.
- **Same address on two chains.** Hedera testnet tWBTC and the Base Sepolia `UniswapV3Adapter` share the address `0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1`. That is not a copy error: the same deployer created both as its nonce-1 contract, and a `CREATE` address depends only on the deployer and its nonce, not on the chain. [`settings-relay-test-67256732.json`](records/84532/settings-relay-test-67256732.json) records the same note.
- **HTS tokens.** Real Hedera Token Service tokens, such as mainnet USDC `0.0.456858`, need an association before an account or contract can receive them. A vault would associate through `ownerExecute`. The demo's plain ERC20 tokens need none.
