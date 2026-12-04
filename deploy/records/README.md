# Deployment records

`forge script --broadcast` runs of `contracts/script/Deploy.s.sol`, `contracts/script/HederaDemo.s.sol`, `contracts/script/HederaBasketTokens.s.sol`, `contracts/script/DeployFaucet.s.sol`, `contracts/script/TestnetDemoAssets.s.sol` and `contracts/script/BaseSepoliaUniswapPool.s.sol` write one JSON record per run to `<chainId>/<script>-<block timestamp>.json`. Dry runs write nothing.

A record lists the chain, deployer, block, deployed addresses, and the configuration used. Forge keeps transaction hashes in `contracts/broadcast/<script>/<chainId>/run-latest.json`, which is gitignored, so every committed record carries its transactions as objects, never as a pointer to that file. `TestnetDemoAssets` and `BaseSepoliaUniswapPool` write `"transactions": []`; fill it from the broadcast before committing:

```sh
node deploy/scripts/record-transactions.mjs deploy/records/84532/testnet-demo-<ts>.json \
  contracts/broadcast/TestnetDemoAssets.s.sol/84532/run-latest.json
node deploy/scripts/record-transactions.mjs --faucet deploy/records/84532/testnet-faucet-<ts>.json \
  contracts/broadcast/TestnetDemoAssets.s.sol/84532/run-latest.json      # {deploy, mintTUSDC, mintTWBTC}, as on 296
```

It writes `{contractName, function, hash, contractAddress, to, status, from}` per transaction, refuses a failed receipt or another chain, and refuses a record whose integers above 2^53 are not strings. For the older scripts, copy the hashes the same way:

```sh
jq '[.transactions[] | {contractName, function, hash, contractAddress}]' \
  contracts/broadcast/Deploy.s.sol/<chainId>/run-latest.json
```

If a `BaseSepoliaUniswapPool` broadcast stops on a failed transaction, run its `cleanup()` (see the script notes) to reset any allowance left to the NonfungiblePositionManager, and record those transactions under `followUpTransactions`.

Fields added by hand after a run are annotations, never script output: `explorer`, `status` (which parts are in use or retired), `rejectedOnChain`, and `followUpTransactions` (later owner transactions about the same deployment, in the same object shape plus a `note`).

Commit records for public networks with the release they belong to. Local anvil records (`31337/`) are gitignored.

`settings-relay-test-<block>.json` records the settings relay check (see design.md, "Farmhand settings"): a settings-only owner transaction with an `FFS1` suffix and the byte-for-byte comparison of its input read back over RPC with the signed calldata.
