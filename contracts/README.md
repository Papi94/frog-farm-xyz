# Frog Farm contracts

Foundry project for `FrogVault`, its factory, and typed swap adapters.

## Tests

Unit tests run offline. Fork tests are skipped unless `BASE_FORK_TESTS=true`:

```sh
forge test
```

The Base fork tests swap through the live Coinbase NVDAc/USDC Uniswap v3 pool with Chainlink price floors at a pinned block. Coinbase stock tokens are Base B20 tokens, so the fork needs Foundry 1.9 or later with the Base network and the Denim hardfork:

```sh
BASE_FORK_TESTS=true forge test --match-path 'test/fork/*' --network base --hardfork base:Denim
```

They read `BASE_RPC_URL` and default to a public archive RPC listed on Chainlist.

## Adapters

| Adapter | Route encoding | Venue |
| --- | --- | --- |
| `UniswapV3Adapter` | Packed v3 path `tokenIn \| fee \| ... \| tokenOut` | Uniswap SwapRouter02 `exactInput` |

The vault forwards only routes whose `keccak256` hash the owner granted. Adapters send output only to the vault and keep no approvals or balances.
