# Deployment records

`forge script --broadcast` runs of `contracts/script/Deploy.s.sol`, `contracts/script/HederaDemo.s.sol`, `contracts/script/HederaBasketTokens.s.sol` and `contracts/script/DeployFaucet.s.sol` write one JSON record per run to `<chainId>/<script>-<block timestamp>.json`. Dry runs write nothing.

A record lists the chain, deployer, block, deployed addresses, and the configuration used. Forge keeps transaction hashes in `contracts/broadcast/<script>/<chainId>/run-latest.json`, which is gitignored. Copy the hashes into the record before committing it:

```sh
jq '[.transactions[] | {contractName, function, hash, contractAddress}]' \
  contracts/broadcast/Deploy.s.sol/<chainId>/run-latest.json
```

Commit records for public networks with the release they belong to. Local anvil records (`31337/`) are gitignored.

`settings-relay-test-<block>.json` records the settings relay check (see design.md, "Farmhand settings"): a settings-only owner transaction with an `FFS1` suffix and the byte-for-byte comparison of its input read back over RPC with the signed calldata.
