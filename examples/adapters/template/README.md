# Adapter template

A small Foundry project to copy when your agent needs a venue or action that the Frog Farm manifest does not list.
It holds a minimal Uniswap v3 adapter and a test harness that checks the rules a Frog Farm vault relies on. The
agent guide for the whole flow is the skill reference
[`adapters.md`](../../../apps/web/public/agents/v1/0.1.0/references/adapters.md).

Unreviewed adapters are for testnets only: Hedera testnet 296 and Base Sepolia 84532.

| Path | What it is |
|---|---|
| `src/ISwapAdapter.sol` | The interface `FrogVault` calls, vendored unchanged from `contracts/src/interfaces/ISwapAdapter.sol`. Never change the `swap` signature. Its selector is `0xb69cbf9f`. |
| `src/TemplateUniswapV3Adapter.sol` | Exact-input swaps through one Uniswap SwapRouter02, built from Frog Farm's `UniswapV3Adapter` rules. |
| `test/AdapterHarness.t.sol` | A vault-shaped harness that does what `FrogVault` does around every adapter call, and the tests that prove the rules. |
| `test/Mocks.sol` | Test tokens, a fee-on-transfer token and a SwapRouter02 stand-in, so the tests run offline. |

## The rules

Every Frog Farm adapter must:

1. Pay `msg.sender` only. The vault passes itself as `recipient`. Revert on anything else, or ignore it and pay
   the caller anyway.
2. Pull exactly `amountIn` with `transferFrom`, and check that exactly `amountIn` arrived.
3. Return any input the venue did not use to the caller, measured from the adapter's own balance.
4. Validate the route: well formed, starting at `tokenIn` and ending at `tokenOut`.
5. Reset every approval it gives a venue to 0, and keep no tokens between calls.
6. Have no owner, no `set*` functions, no pause, no upgrade path, no proxy, no `DELEGATECALL`, no `CALLCODE` and
   no `SELFDESTRUCT`. Use immutables for venue addresses.

The vault checks its own balances after every call, so even a bad adapter cannot take more than `amountIn` or pay
anywhere but the vault. How little it can pay depends on the price check:

- With the price check on for both tokens, the vault requires at least the Chainlink price floor, so a bad adapter
  can keep at most about the two tokens' spreads of each trade, up to the permission's budget.
- With the price check off for either token, which the owner can do on testnets, the vault requires only the
  operator's non-zero minimum. A bad adapter can then keep everything above that minimum, bounded only by the
  per-trade cap and the budget.

So never propose, and never approve, an unreviewed adapter for a token whose price check is off. The owner's browser
checks rule 6 and the `swap` selector again before it offers to enable the adapter. An adapter that fails them is
blocked.

## Build and test

Inside this repository nothing needs installing. `foundry.toml` points at the main contracts' pinned forge-std
v1.11.0 and OpenZeppelin v5.4.0, with the same compiler settings: solc 0.8.28, EVM `cancun`, optimizer 200 runs.

```sh
cd examples/adapters/template
forge build
forge test
```

The harness tests prove, against the mock router:

- output lands in the caller, and a different `recipient` argument either reverts or still pays the caller;
- the adapter pulls exactly `amountIn`, even when the caller approves more, so the vault never sees `OverSpent`;
- unused input is refunded and stray dust in the adapter is never paid out;
- no allowance is left from the vault to the adapter or from the adapter to the router;
- malformed routes, routes that start or end at other tokens, fee-on-transfer input and fills below the minimum
  all revert;
- no EIP-1967 proxy slot is set, common admin functions do not exist, and the runtime code has no `DELEGATECALL`,
  `CALLCODE` or `SELFDESTRUCT`;
- a fuzz test holds all of these for any amount, fill share and dust.

## Make your own

1. Copy this folder and rename the contract.
2. Change `_deployAdapter` and `_route` at the top of `test/AdapterHarness.t.sol` for your adapter and route
   encoding. If your venue is not SwapRouter02 shaped, change the mock router in `test/Mocks.sol` to behave like it.
3. Replace the "Template only" tests at the bottom with tests for your adapter's own errors.
4. Keep every generic test passing. Do not delete one to make the suite pass.

### Use it outside the repository

```sh
cp -R examples/adapters/template my-adapter && cd my-adapter
git init
forge install foundry-rs/forge-std@v1.11.0 OpenZeppelin/openzeppelin-contracts@v5.4.0
```

Then, in `foundry.toml`, delete the `allow_paths` line and set the remappings to:

```toml
remappings = [
    "forge-std/=lib/forge-std/src/",
    "@openzeppelin/contracts/=lib/openzeppelin-contracts/contracts/",
]
```

## Deploy to a testnet

The adapter has no owner, so the deploying wallet gets no power over it. Use a new, low-balance testnet wallet that
the user created as a Foundry keystore account, never the vault owner wallet. The user runs the deploy command in
their own terminal, because Forge asks them for the keystore password. An agent never sees the key or the
password, and never puts a key, password or key file path on a command line.

Base Sepolia, through Uniswap SwapRouter02 `0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4`:

```sh
forge create src/TemplateUniswapV3Adapter.sol:TemplateUniswapV3Adapter \
  --rpc-url https://sepolia.base.org --account <keystore-account> --broadcast \
  --constructor-args 0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4
```

Hedera testnet:

```sh
forge create src/TemplateUniswapV3Adapter.sol:TemplateUniswapV3Adapter \
  --rpc-url https://testnet.hashio.io/api --account <keystore-account> --broadcast --legacy \
  --constructor-args <router>
```

Hedera testnet has no SwapRouter02. SaucerSwap V2's router is a Uniswap v3 fork whose params struct has a
`deadline` field, so this template does not work with it as is. Add the field to `ExactInputParams`, pass
`block.timestamp` as the deadline, and point the mock router at the new struct before you deploy there.

Note the deployed address and the creation transaction from Forge's output.

## Verify the source on Sourcify

Sourcify covers both testnets, and HashScan shows Sourcify's result for Hedera. Run from the project you deployed,
with the same compiler settings:

```sh
forge verify-contract <adapter> src/TemplateUniswapV3Adapter.sol:TemplateUniswapV3Adapter \
  --chain 84532 --verifier sourcify \
  --constructor-args $(cast abi-encode "constructor(address)" <router>)
```

Use `--chain 296` for Hedera testnet. Then check the result. `"match"` must be `"exact_match"` or `"match"`:

```sh
curl -s https://sourcify.dev/server/v2/contract/84532/<adapter>
```

The source link for the proposal is `https://repo.sourcify.dev/<chainId>/<adapter>`.

## Propose it

The agent proposes the adapter to the vault owner with `frogfarm-agent`, which reads the deployed code and computes
the codehash itself. Pair tokens must be tokens the Frog Farm manifest pins for the chain, each with its price check
on in the vault:

```sh
frogfarm-agent propose adapter --chain 84532 --vault <vault> --adapter <adapter> \
  --source https://repo.sourcify.dev/84532/<adapter> --route-encoding uniswap-v3-path \
  --pair <tokenIn>:<tokenOut> --purpose "Trade tUSDC for tWBTC through my pool"
```

The owner reviews it in Frog Farm under Agent requests. Their browser re-runs every check itself, and enabling the
adapter is one `setAdapter(adapter, true)` transaction on their own vault. A permission that uses it is a separate
approval with its normal limits.
