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
| `UniswapV4Adapter` | `abi.encode(PoolKey)` for one pool (160 bytes) | Uniswap v4 PoolManager `unlock` and `swap` (no Universal Router or Permit2) |
| `OracleSwapAdapter` (demo only) | `abi.encodePacked(tokenIn, tokenOut)` | Own inventory at the Chainlink price less a spread |

The vault forwards only routes whose `keccak256` hash the owner granted. Adapters send output only back to the calling vault and keep no approvals. `UniswapV3Adapter` also keeps no balances; the demo `OracleSwapAdapter` holds its own fill inventory.

A v4 route hash pins the whole `PoolKey`, including the fee and the hooks contract, so owners allowlist exact pools. The v4 adapter rejects native currency, pays the PoolManager only what the swap owes, and returns unused input to the vault. Hooks can change a swap's price. For example, the owner of the DynamicFee hook used by most Base stock pools can set the LP fee and a hook fee close to 100%. Output from such pools is protected only by the vault's oracle floor, so grant hooked pools only for tokens with the oracle check enabled.

`src/demo/` holds testnet-only contracts for the Hedera permission demo: `DemoToken` (owner-mintable ERC20), `DemoPriceFeed` (owner-set feed for local anvil runs) and `OracleSwapAdapter`. Hedera testnet has no BTC/ETH liquidity we control, so `OracleSwapAdapter` fills swaps from its own inventory. Never enable these in a production vault.

`src/TestnetFaucet.sol` is a testnet-only token faucet: anyone may claim fixed amounts of two pre-minted demo tokens (tUSDC and tWBTC on Hedera testnet) once per address per 24 hours. Its constructor reverts on any chain other than Hedera testnet (296) and Base Sepolia (84532). Never deploy it on a mainnet.

## Scripts

| Script | Purpose |
| --- | --- |
| `script/Deploy.s.sol` | Deploys `FrogVaultFactory` and `UniswapV3Adapter` from `deploy/chains.json` |
| `script/HederaDemo.s.sol` | Hedera testnet (or local anvil) grant, swap, over-limit and revocation demo |
| `script/DeployFaucet.s.sol` | Deploys `TestnetFaucet` on Hedera testnet and mints its tUSDC and tWBTC |

Signers come only from forge flags (`--account <keystore>`). Broadcast runs write records to `deploy/records/<chainId>/`; `foundry.toml` limits script file access to `deploy/chains.json` and `deploy/records`. See [deploy/README.md](../deploy/README.md) for commands and Hedera notes. The default `evm_version = "cancun"` also runs on Hedera.
