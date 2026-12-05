# Testnet contract source verification

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.

Checked 2026-12-05 and re-checked later that day after new vaults were deployed. All 28 Frog Farm contracts listed below, deployed on Base Sepolia and Hedera testnet, are verified on Sourcify as **exact matches (full match)**. Both the creation and the runtime bytecode match, including the metadata hash, so the published source is byte-for-byte the source that was compiled. Blockscout (Base Sepolia) shows all 12 Base contracts as fully verified. HashScan reads its verification from Sourcify (`server-verify.hashscan.io` now redirects to `sourcify.dev/server`), and the HashScan pages for FrogVault `0xea9b…` and FrogVaultFactory `0x6b78…` show **VERIFIED**.

**Re-check after new deploys.**
- I rescanned the `VaultCreated` events on both factories (Base `0x725A…7B16` via the Blockscout logs API, Hedera `0x6b78…272F` via the mirror node).
- Base still has 4 vaults. Hedera has 8; the one new vault is `0xc14b…a72a` (owner `0xE56F…FceF`, created in tx `0xa0629010…d609`).
- No new FrogVaultFactory has been deployed: main `e7e41a1` `chains.json` and `deploy/records` still list the same two factories.
- `0xc14b…a72a` has the same runtime bytecode as the other vaults. It is verified with the same `00b429c` metadata as an exact match (creation + runtime), and HashScan shows it as VERIFIED.
- `0x565b…4d56` was already an exact match from the first pass.
- The Aave adapter `0x53f8…7736` and the guarded adapter `0x21f1…D470` were reported as exact matches already. They were skipped as instructed and are not in this table.

BaseScan was skipped. No Etherscan v2 / BaseScan API key was available in the local secret store (only its existence was checked).

No transactions were sent. Nothing was committed to the repo.

## Table

| Contract | Chain | Address | Source commit | Verifier | Status | Explorer |
| --- | --- | --- | --- | --- | --- | --- |
| FrogVaultFactory | Base Sepolia (84532) | `0x725Ac6355fA3D7D0A722f2b32021916a16837B16` | `00b429c` | Sourcify; Blockscout (via Sourcify) | Sourcify exact match (creation + runtime); Blockscout fully verified | [Blockscout](https://base-sepolia.blockscout.com/address/0x725Ac6355fA3D7D0A722f2b32021916a16837B16?tab=contract) / [Sourcify](https://repo.sourcify.dev/84532/0x725Ac6355fA3D7D0A722f2b32021916a16837B16) |
| UniswapV3Adapter | Base Sepolia (84532) | `0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1` | `00b429c` | Sourcify; Blockscout (via Sourcify) | Sourcify exact match (creation + runtime); Blockscout fully verified | [Blockscout](https://base-sepolia.blockscout.com/address/0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1?tab=contract) / [Sourcify](https://repo.sourcify.dev/84532/0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1) |
| FrogVault (demo) | Base Sepolia (84532) | `0xdaef0be67d14959824d99ed4dc8b51fabd58dfac` | `00b429c` | Sourcify; Blockscout (via Sourcify) | Sourcify exact match (creation + runtime); Blockscout fully verified | [Blockscout](https://base-sepolia.blockscout.com/address/0xdaef0be67d14959824d99ed4dc8b51fabd58dfac?tab=contract) / [Sourcify](https://repo.sourcify.dev/84532/0xdaef0be67d14959824d99ed4dc8b51fabd58dfac) |
| FrogVault (pool demo) | Base Sepolia (84532) | `0xe0afedba468492904e9d80edafaa710915d87345` | `00b429c` | Sourcify; Blockscout (via Sourcify) | Sourcify exact match (creation + runtime); Blockscout fully verified | [Blockscout](https://base-sepolia.blockscout.com/address/0xe0afedba468492904e9d80edafaa710915d87345?tab=contract) / [Sourcify](https://repo.sourcify.dev/84532/0xe0afedba468492904e9d80edafaa710915d87345) |
| FrogVault | Base Sepolia (84532) | `0x62a5a7b7bd76269ea61f932cc95e53ce3c9e696a` | `00b429c` | Sourcify; Blockscout (via Sourcify) | Sourcify exact match (creation + runtime); Blockscout fully verified | [Blockscout](https://base-sepolia.blockscout.com/address/0x62a5a7b7bd76269ea61f932cc95e53ce3c9e696a?tab=contract) / [Sourcify](https://repo.sourcify.dev/84532/0x62a5a7b7bd76269ea61f932cc95e53ce3c9e696a) |
| FrogVault | Base Sepolia (84532) | `0x5ee28c79de16f4a8dfe661aaa8d944d6ab733c87` | `00b429c` | Sourcify; Blockscout (via Sourcify) | Sourcify exact match (creation + runtime); Blockscout fully verified | [Blockscout](https://base-sepolia.blockscout.com/address/0x5ee28c79de16f4a8dfe661aaa8d944d6ab733c87?tab=contract) / [Sourcify](https://repo.sourcify.dev/84532/0x5ee28c79de16f4a8dfe661aaa8d944d6ab733c87) |
| DemoToken tUSDC | Base Sepolia (84532) | `0x3d69FDCfe14ba14b977EfacD3472aaBac75272C4` | `f4290cc` | Sourcify; Blockscout (via Sourcify) | Sourcify exact match (creation + runtime); Blockscout fully verified | [Blockscout](https://base-sepolia.blockscout.com/address/0x3d69FDCfe14ba14b977EfacD3472aaBac75272C4?tab=contract) / [Sourcify](https://repo.sourcify.dev/84532/0x3d69FDCfe14ba14b977EfacD3472aaBac75272C4) |
| DemoToken tWBTC | Base Sepolia (84532) | `0xa69Ff65644C5C16DE3b0295d6875F9e5fF7EF6B5` | `f4290cc` | Sourcify; Blockscout (via Sourcify) | Sourcify exact match (creation + runtime); Blockscout fully verified | [Blockscout](https://base-sepolia.blockscout.com/address/0xa69Ff65644C5C16DE3b0295d6875F9e5fF7EF6B5?tab=contract) / [Sourcify](https://repo.sourcify.dev/84532/0xa69Ff65644C5C16DE3b0295d6875F9e5fF7EF6B5) |
| DemoToken tWETH (retired) | Base Sepolia (84532) | `0x96B3a95F5FC8a1797476092122b7144b0987cCc8` | `f4290cc` | Sourcify; Blockscout (via Sourcify) | Sourcify exact match (creation + runtime); Blockscout fully verified | [Blockscout](https://base-sepolia.blockscout.com/address/0x96B3a95F5FC8a1797476092122b7144b0987cCc8?tab=contract) / [Sourcify](https://repo.sourcify.dev/84532/0x96B3a95F5FC8a1797476092122b7144b0987cCc8) |
| DemoToken tLINK (retired) | Base Sepolia (84532) | `0xa4E401F23A128C53A10f88851CD0C0d4E7203f7d` | `f4290cc` | Sourcify; Blockscout (via Sourcify) | Sourcify exact match (creation + runtime); Blockscout fully verified | [Blockscout](https://base-sepolia.blockscout.com/address/0xa4E401F23A128C53A10f88851CD0C0d4E7203f7d?tab=contract) / [Sourcify](https://repo.sourcify.dev/84532/0xa4E401F23A128C53A10f88851CD0C0d4E7203f7d) |
| OracleSwapAdapter (retired) | Base Sepolia (84532) | `0x465b3696AF146C008809A105dA7CB6A34195b468` | `f4290cc` | Sourcify; Blockscout (via Sourcify) | Sourcify exact match (creation + runtime); Blockscout fully verified | [Blockscout](https://base-sepolia.blockscout.com/address/0x465b3696AF146C008809A105dA7CB6A34195b468?tab=contract) / [Sourcify](https://repo.sourcify.dev/84532/0x465b3696AF146C008809A105dA7CB6A34195b468) |
| TestnetFaucet | Base Sepolia (84532) | `0xac2531C63a6745Bce6A65Ca20DFe1A64565d6EE4` | `f4290cc` | Sourcify; Blockscout (via Sourcify) | Sourcify exact match (creation + runtime); Blockscout fully verified | [Blockscout](https://base-sepolia.blockscout.com/address/0xac2531C63a6745Bce6A65Ca20DFe1A64565d6EE4?tab=contract) / [Sourcify](https://repo.sourcify.dev/84532/0xac2531C63a6745Bce6A65Ca20DFe1A64565d6EE4) |
| FrogVaultFactory | Hedera testnet (296) | `0x6b78579c70ea83507a79FC7c8ca881c7aC19272F` | `00b429c` | Sourcify (HashScan reads it) | Sourcify exact match (creation + runtime) | [HashScan](https://hashscan.io/testnet/contract/0x6b78579c70ea83507a79FC7c8ca881c7aC19272F) / [Sourcify](https://repo.sourcify.dev/296/0x6b78579c70ea83507a79FC7c8ca881c7aC19272F) |
| FrogVault | Hedera testnet (296) | `0xc27ee903d5dba3bb844a3aa15f303231ed9a1272` | `00b429c` | Sourcify (HashScan reads it) | Sourcify exact match (creation + runtime) | [HashScan](https://hashscan.io/testnet/contract/0xc27ee903d5dba3bb844a3aa15f303231ed9a1272) / [Sourcify](https://repo.sourcify.dev/296/0xc27ee903d5dba3bb844a3aa15f303231ed9a1272) |
| FrogVault | Hedera testnet (296) | `0xc9ba16c1be988e2d541948dcc09f68b096872e25` | `00b429c` | Sourcify (HashScan reads it) | Sourcify exact match (creation + runtime) | [HashScan](https://hashscan.io/testnet/contract/0xc9ba16c1be988e2d541948dcc09f68b096872e25) / [Sourcify](https://repo.sourcify.dev/296/0xc9ba16c1be988e2d541948dcc09f68b096872e25) |
| FrogVault | Hedera testnet (296) | `0x6fb24b51a21d2fa820a628207598cafcce89045c` | `00b429c` | Sourcify (HashScan reads it) | Sourcify exact match (creation + runtime) | [HashScan](https://hashscan.io/testnet/contract/0x6fb24b51a21d2fa820a628207598cafcce89045c) / [Sourcify](https://repo.sourcify.dev/296/0x6fb24b51a21d2fa820a628207598cafcce89045c) |
| FrogVault | Hedera testnet (296) | `0x4ce126154e0b4c3cc13f878117210959cf159ed8` | `00b429c` | Sourcify (HashScan reads it) | Sourcify exact match (creation + runtime) | [HashScan](https://hashscan.io/testnet/contract/0x4ce126154e0b4c3cc13f878117210959cf159ed8) / [Sourcify](https://repo.sourcify.dev/296/0x4ce126154e0b4c3cc13f878117210959cf159ed8) |
| FrogVault | Hedera testnet (296) | `0xea9b64646f18e6fe5970a294cd92a988e452fa57` | `00b429c` | Sourcify (HashScan reads it) | Sourcify exact match (creation + runtime) | [HashScan](https://hashscan.io/testnet/contract/0xea9b64646f18e6fe5970a294cd92a988e452fa57) / [Sourcify](https://repo.sourcify.dev/296/0xea9b64646f18e6fe5970a294cd92a988e452fa57) |
| FrogVault | Hedera testnet (296) | `0x0e68d916d13aca69f8138c1f234716a6a8a5f74a` | `00b429c` | Sourcify (HashScan reads it) | Sourcify exact match (creation + runtime) | [HashScan](https://hashscan.io/testnet/contract/0x0e68d916d13aca69f8138c1f234716a6a8a5f74a) / [Sourcify](https://repo.sourcify.dev/296/0x0e68d916d13aca69f8138c1f234716a6a8a5f74a) |
| FrogVault | Hedera testnet (296) | `0x565be2b17fe66ed9c623de062e4877f9e8c74d56` | `00b429c` | Sourcify (HashScan reads it) | Sourcify exact match (creation + runtime) | [HashScan](https://hashscan.io/testnet/contract/0x565be2b17fe66ed9c623de062e4877f9e8c74d56) / [Sourcify](https://repo.sourcify.dev/296/0x565be2b17fe66ed9c623de062e4877f9e8c74d56) |
| FrogVault (new since first pass) | Hedera testnet (296) | `0xc14b9b0813d983c056c3902cd83f3cd0f88ca72a` | `00b429c` | Sourcify (HashScan reads it) | Sourcify exact match (creation + runtime); HashScan shows VERIFIED | [HashScan](https://hashscan.io/testnet/contract/0xc14b9b0813d983c056c3902cd83f3cd0f88ca72a) / [Sourcify](https://repo.sourcify.dev/296/0xc14b9b0813d983c056c3902cd83f3cd0f88ca72a) |
| OracleSwapAdapter | Hedera testnet (296) | `0xcfe85927E3A426608A8a69B5e907aF6349E172Ee` | `00b429c` | Sourcify (HashScan reads it) | Sourcify exact match (creation + runtime) | [HashScan](https://hashscan.io/testnet/contract/0xcfe85927E3A426608A8a69B5e907aF6349E172Ee) / [Sourcify](https://repo.sourcify.dev/296/0xcfe85927E3A426608A8a69B5e907aF6349E172Ee) |
| DemoToken tWBTC | Hedera testnet (296) | `0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1` | `00b429c` | Sourcify (HashScan reads it) | Sourcify exact match (creation + runtime) | [HashScan](https://hashscan.io/testnet/contract/0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1) / [Sourcify](https://repo.sourcify.dev/296/0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1) |
| DemoToken tUSDC | Hedera testnet (296) | `0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb` | `00b429c` | Sourcify (HashScan reads it) | Sourcify exact match (creation + runtime) | [HashScan](https://hashscan.io/testnet/contract/0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb) / [Sourcify](https://repo.sourcify.dev/296/0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb) |
| DemoToken tWETH | Hedera testnet (296) | `0x5F6fCb60b25A0835C7c2e4bfaa1dE8fA440aA8b7` | `4a1297c` | Sourcify (HashScan reads it) | Sourcify exact match (creation + runtime) | [HashScan](https://hashscan.io/testnet/contract/0x5F6fCb60b25A0835C7c2e4bfaa1dE8fA440aA8b7) / [Sourcify](https://repo.sourcify.dev/296/0x5F6fCb60b25A0835C7c2e4bfaa1dE8fA440aA8b7) |
| DemoToken tHBAR | Hedera testnet (296) | `0x4Ff2CDD39CE318daA5e7f9E22DF098210840f441` | `4a1297c` | Sourcify (HashScan reads it) | Sourcify exact match (creation + runtime) | [HashScan](https://hashscan.io/testnet/contract/0x4Ff2CDD39CE318daA5e7f9E22DF098210840f441) / [Sourcify](https://repo.sourcify.dev/296/0x4Ff2CDD39CE318daA5e7f9E22DF098210840f441) |
| DemoToken tLINK | Hedera testnet (296) | `0xCb5634fd1f46848175541Ee292D23f7dC9731D59` | `4a1297c` | Sourcify (HashScan reads it) | Sourcify exact match (creation + runtime) | [HashScan](https://hashscan.io/testnet/contract/0xCb5634fd1f46848175541Ee292D23f7dC9731D59) / [Sourcify](https://repo.sourcify.dev/296/0xCb5634fd1f46848175541Ee292D23f7dC9731D59) |
| TestnetFaucet | Hedera testnet (296) | `0xc55a74307c32ba9a4E23b7DAf75536bA09e306cf` | `2f10e42` | Sourcify (HashScan reads it) | Sourcify exact match (creation + runtime) | [HashScan](https://hashscan.io/testnet/contract/0xc55a74307c32ba9a4E23b7DAf75536bA09e306cf) / [Sourcify](https://repo.sourcify.dev/296/0xc55a74307c32ba9a4E23b7DAf75536bA09e306cf) |

All vaults were created by the factory on their chain through `createVault`. All 12 vaults on both chains share identical runtime bytecode, and the two factories are identical too. Sourcify does not auto-match identical bytecode, so each vault was submitted on its own. Blockscout listed the other Base vaults as "verified twin" of `0xdaef…` until each one got its own Sourcify match; all four now show as fully verified.

The address `0x9a65…71E1` holds the UniswapV3Adapter on Base Sepolia and tWBTC on Hedera testnet. The same deployer created both at nonce 1.

## Which source and settings each contract was built with

- **Compiler:** solc 0.8.28+commit.7893614a, optimizer on with 200 runs, evmVersion cancun, bytecodeHash ipfs, no via-IR, as in `contracts/foundry.toml`. The libraries are pinned submodules: OpenZeppelin v5.4.0 `c64a1edb`, v4-core v4.0.0 `e50237c4` and forge-std v1.11.0 `8e40513d`. They have not changed since `d0fe6ce`.
- **`00b429c`** ("Harden RPC key filter, demo adapter input, and chain notes", on `main`). It is the deployed source for both FrogVaultFactory deployments, all 12 FrogVaults, the Base UniswapV3Adapter, the Hedera OracleSwapAdapter and Hedera tUSDC/tWBTC. The deploy-record commits `d587747` (Base) and `928657b` (Hedera) have identical `contracts/src`. The deployed FrogVault is the **pre-hardening** vault. Its `FrogVault.sol` keccak is `0x6c2e06…`. Main's FrogVault (after `e793c70`) is different and has not been deployed.
- **`f4290cc`** (Base Sepolia parity record). It is the source for the Base DemoTokens, the retired Base OracleSwapAdapter and the Base TestnetFaucet.
- **`4a1297c`** (Hedera basket tokens record). It is the source for Hedera tWETH, tHBAR and tLINK.
- **`2f10e42`** (faucet commit). It is the source for the Hedera TestnetFaucet. The record commit `f50caea` has the same `TestnetFaucet.sol`.
- Every source file was taken from `git show <commit>:contracts/<path>` or from the pinned library files. Its keccak256 was checked against the `sources` hashes in the compiled metadata before submission.
- **Why plain `forge verify-contract` gave only partial matches.** The metadata hash also covers the remappings list, and the deploys were built with two Foundry versions:
  - The early deploys (factory, vaults, v3 adapter, Hedera demo) and the Hedera faucet used 9 remappings, without v4-core's context remappings.
  - The later Base and Hedera token and faucet deploys used Foundry 1.10.1, which adds `lib/v4-core/:@openzeppelin/…` context remappings.
  - With local forge 1.3.5 every contract came out as a partial match.
  - Verification was therefore done through the Sourcify v2 `verify/metadata` endpoint. Each request sent the exact metadata.json that reproduces the on-chain bytecode, plus the commit's sources. This is a full match, not a reconstruction. The forge builds matched the code except for metadata (a partial match) at the same commits, which confirms the code itself.
- The scratch artifacts and scripts are in `<tmp>/ffv-work` and `<tmp>/ffv-scripts`, outside the repo.

## Trust facts (checked in source at the deployed commit `00b429c` and at `main` `70050e2`)

File references are `contracts/src/...` at that commit.

1. **Proxy or upgrade path: none.**
   - Each vault is a plain `new FrogVault(...)`: factory `FrogVaultFactory.sol:19` @00b429c and `FrogVaultFactory.sol:51` @main.
   - Neither FrogVault nor FrogVaultFactory contains a proxy, `upgradeTo`, `initialize`, `selfdestruct` or `delegatecall` (grep is empty at both commits).
   - The only delegatecall reachable is OpenZeppelin `Multicall`, which delegatecalls into the vault itself (`lib/openzeppelin-contracts/contracts/utils/Multicall.sol:33`, `functionDelegateCall(address(this), …)`). It only batches the vault's own functions, under their own access checks.
2. **Admin key / owner with powers over user vaults.**
   - The factory has no owner, no admin and no function that touches a vault after creation:
     - @00b429c, `FrogVaultFactory.sol:9-22`: one immutable feed and `createVault`.
     - @main, `FrogVaultFactory.sol:14-76`: adds an immutable `requireOracle` and an `isVault` registry at `:28` and `:52`.
   - `createVault(address owner)` is permissionless, and the vault's owner is whatever address the caller passes (`FrogVaultFactory.sol:18-19` @00b429c, `:50-51` @main; `FrogVault.sol:145` @00b429c and `:176` @main: `Ownable(owner_)`).
   - The only privileged role is that vault's own owner. Its `onlyOwner` functions (@00b429c / @main) are:
     - `setAdapter` (`:156` / `:188`)
     - `setTokens` (`:163` / `:204`)
     - `grant` (`:178` / `:233`)
     - `revoke` (`:186` / `:241`)
     - `withdraw` (`:198` / `:253`)
     - `ownerExecute`, arbitrary calls from the vault (`:206` / `:261`)
     - Ownable2Step `transferOwnership` / `acceptOwnership`, inherited.
   - `renounceOwnership` is inherited and callable @00b429c. At main it is disabled (`FrogVault.sol:195`).
3. **Pause: none** in FrogVault or FrogVaultFactory at either commit. Only the demo TestnetFaucet is pausable (`TestnetFaucet.sol:19, 97-103` @2f10e42), and pausing only stops faucet claims.
4. **Fees: none.**
   - No fee variable, fee recipient or treasury exists in the vault or factory at either commit (word-boundary grep for fee, fees, treasury and protocolFee is empty).
   - Token outflows are limited to:
     - the owner's `withdraw` to an address the owner picks (`:198-202` / `:253-257`)
     - the owner's `ownerExecute`
     - swaps in `execute`, whose output must land back in the vault: recipient `address(this)` (`:372` / `:488`), with a balance-delta check (`:375-380` / `:491-496`).
   - Swap venues charge their own pool fees. The UniswapV3Adapter takes nothing: it has no owner and no state besides the router (`adapters/UniswapV3Adapter.sol:25-39` @00b429c) and pays out only to the caller (`:49`).
5. **Can Frog Farm (the factory deployer) move funds in a user vault? No, unless it is that vault's owner or a grantee.**
   - The deployer has no role in the factory or in vaults it does not own.
   - An operator (a Farmhand or agent key) can only call `execute` for its own unrevoked, unexpired grant:
     - checks at `:239-252` @00b429c and `:294-309` @main
     - through an owner-enabled adapter and an owner-approved route hash
     - within per-trade, total-budget and rate limits
     - with the vault approving exactly `amountIn` and resetting the approval to 0 (`:371-373` / `:487-489`)
     - and with output at least the larger of the operator's minimum and the owner-configured Chainlink floor (`:386-395` / `:502-511`).
   - An operator cannot call `withdraw` or `ownerExecute`.
   - Caveats for the judges' reading:
     - On these testnet demo vaults the deployer key `0x53aa…92c9` **is** the owner of Base `0xdaef…`, `0xe0af…` and Hedera `0xc27e…`, `0xc9ba…`, `0x6fb2…` (checked on-chain with `owner()`). The other vaults (including the new `0xc14b…`) are owned by separate testnet owner accounts `0xE56F…FceF` and `0xed24…d021`.
     - The deployed (pre-hardening) vault lets an owner disable the oracle floor per token on any chain (`setTokens` `:163-172` @00b429c). Main refuses that opt-out when `requireOracle` is set, which is every non-testnet factory (`FrogVault.sol:107, 435-438`; `FrogVaultFactory.sol:47, 62-64`).
     - The demo OracleSwapAdapter has an owner, the deployer, with `setFeed`, `setSpread` and `withdrawInventory` (`demo/OracleSwapAdapter.sol:75, 82, 86` @00b429c). These powers cover only the adapter's own inventory and quotes. The vault still enforces its own output check.
     - DemoTokens are owner-mintable test tokens (`demo/DemoToken.sol:25`).
6. **Deposit: a plain ERC-20 `transfer`, with no approve or transferFrom.**
   - The vault has no deposit function at either commit.
   - The web app's deposit builds `erc20.transfer(vault, amount)` from the owner's wallet (`apps/web/src/lib/deposit.ts:30-37` @main). A native deposit is a plain value send to `receive()` (`deposit.ts:31`; `FrogVault.sol:150` / `:182`).
   - The only approve in the system is the vault's own exact-amount, reset-to-zero approval to the adapter during a swap (fact 5).

**Tests at main (`70050e2`), `forge test` with Foundry 1.10.1:** 27 suites, 259 tests: **253 passed, 0 failed, 6 skipped**. The 6 skipped are the fork suites in `test/fork/` (BaseUniswapV3, BaseUniswapV4, BaseSepoliaGuardedV3 ×2, BaseSepoliaPlainV3 and BaseSepoliaUniswapPool), which skip in `setUp` without a fork RPC URL.
