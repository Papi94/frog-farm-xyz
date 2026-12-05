# Aave V3 supply adapter (example agent-built adapter)

An example of the "agent-built adapters" flow. An agent built this adapter from the
[adapter template](../template/) rules (the template is added by PR #103; the link works once #103 merges) so that a Frog Farm vault can lend its idle USDC on Aave V3 and take it
back. It is deployed and verified on Base Sepolia. The vault contract did not change: the adapter fits the existing
`ISwapAdapter.swap` interface, and every vault check still applies.

Testnet only. It has not been audited or reviewed by Frog Farm.

## What it does

Aave V3 gives a depositor an aToken that is redeemable 1:1 for the underlying and grows with interest. The adapter
models lending as a swap between the two:

| Direction | Route | tokenIn → tokenOut | What happens |
|---|---|---|---|
| Supply | `abi.encode(uint8(1), pool)` | USDC → aUSDC | `Pool.supply(USDC, amountIn, onBehalfOf = vault)`. The aTokens are minted straight to the vault. |
| Withdraw | `abi.encode(uint8(2), pool)` | aUSDC → USDC | The adapter pulls the aTokens, then calls `Pool.withdraw(USDC, amount, to = vault)`. The USDC goes straight to the vault. |

The vault prices both tokens with the same Chainlink USDC / USD feed, so its oracle floor is 1:1 less the owner's
spread on each leg. One adapter serves one reserve of one Pool. The Pool, the underlying and the aToken are
immutable, and the constructor checks that the aToken's `POOL()` and `UNDERLYING_ASSET_ADDRESS()` match. Each route
is 64 bytes. The adapter checks its length, its direction, which must match the tokens, and its Pool. Because the
owner grants route hashes, a grant pins both the action and the Pool.

It follows the template rules:

- It pays `msg.sender` only.
- It pulls exactly `amountIn`.
- It refunds unused input.
- It validates the route.
- It resets the Pool approval to 0.
- It keeps no balances.
- It has no owner, no `set*` functions, no pause, no proxy, and no `DELEGATECALL`, `CALLCODE` or `SELFDESTRUCT`.

### The aToken rounding catch

Aave V3.5 (Pool revision 10 on Base Sepolia) rounds aToken transfers against the sender. A transfer of X aUSDC can
debit the sender X + 1. On a Base Sepolia fork, 10,000,000 debited 10,000,001 and 5 debited 6. If the adapter simply
pulled `amountIn` aTokens, the vault would sometimes see more than `amountIn` leave and revert with `OverSpent`. So
the withdraw leg works like this:

1. The adapter measures the vault's aToken debit.
2. It sends any excess over `amountIn` straight back.
3. It redeems what it received.

So the vault never loses more than `amountIn`. The supply leg can credit the vault one unit less than `amountIn`
(Aave rounds the mint down). Both cost at most a unit or two of the 6-decimal token, far inside the floor's 2%.
On dust-sized trades, under 100 raw units (0.0001 USDC), that unit is more than 2%, and the vault's floor refuses
the trade.

## Risks

- **Unreviewed testnet adapter.** The vault's own checks bound it, as for any adapter. Within a grant, it can keep at
  most the gap between the oracle value and the floor (2% here) on volume up to the grant's budget. It can never
  withdraw from the vault.
- **Aave risk.** Supplied USDC is lent out on Aave. If the reserve is fully borrowed, a withdrawal can revert until
  liquidity returns. Aave governance can freeze or pause the reserve. The vault does not detect a loss in aUSDC's
  market value: it prices aUSDC with the USDC / USD feed, so if bad debt on Aave made aUSDC worth less than USDC, the
  vault would still value it, hold it and supply into it at par. A withdrawal that Aave pays 1:1 passes the floor
  whatever aUSDC's market value is. Only a withdrawal paid more than 2% below par, or a lack of Pool liquidity, makes
  it revert.
- **Same-feed pricing.** Pricing aUSDC with the USDC / USD feed assumes 1:1 redemption, which Aave maintains while
  the reserve is solvent. Interest makes the aUSDC balance grow; it is not a price change.
- **Collateral flag.** Aave marks the first supply as collateral for the vault. The vault never borrows, so this has
  no effect.

## Addresses (Base Sepolia, 84532)

| | |
|---|---|
| AaveV3SupplyAdapter | [`0x53f83578D4CB189659D8ec6192879Cc6A6f47736`](https://base-sepolia.blockscout.com/address/0x53f83578D4CB189659D8ec6192879Cc6A6f47736) |
| Deploy tx | [`0x4efb6caa88043ae4f334551a49f410107b88e280c85e4e6737c29a00a0fdcee1`](https://sepolia.basescan.org/tx/0x4efb6caa88043ae4f334551a49f410107b88e280c85e4e6737c29a00a0fdcee1), block 67,666,133, 976,882 gas |
| Runtime codehash | `0xfcdae256b595c0c4bdb5d704977fe68c73810739512e067e2333192c938b935b` |
| Source | [Sourcify, exact match](https://repo.sourcify.dev/84532/0x53f83578D4CB189659D8ec6192879Cc6A6f47736); also verified on Blockscout |
| Aave V3 Pool | `0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27` ([bgd-labs/aave-address-book](https://github.com/bgd-labs/aave-address-book/blob/main/src/AaveV3BaseSepolia.sol) `AaveV3BaseSepolia.POOL`) |
| USDC (Aave test token) | `0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f`, 6 decimals. Not Circle's Base Sepolia USDC. |
| aUSDC `aBasSepUSDC` | `0x10F1A9D11CDf50041f3f8cB7191CBE2f31750ACC`, 6 decimals |
| Aave faucet (open) | `0xD9145b5F45Ad4519c7ACcD6E0A4A82e83bB8A6Dc` (from aave/interface `marketsConfig.tsx`) |
| Chainlink USDC / USD | `0xd30e2101a97dcbAeBCBC04F14C3f624E67A35165`, 8 decimals, 24 h heartbeat |

Checked on chain on 2026-12-05: the USDC reserve is active, not frozen, not paused, and has no supply cap. About
72M aUSDC was supplied. The faucet's `isPermissioned()` is false. WETH is not offered: its 1,200 supply cap is
already exceeded, at 1,794 supplied.

## Enable it on a vault

[`OWNER-CALLS.md`](OWNER-CALLS.md) holds the exact owner calldata, decoded, for any Base Sepolia vault:

- `setTokens` for USDC and aUSDC: USDC / USD feed, 90,000 s staleness, 100 bps spread each;
- `setAdapter`;
- two grants, supply and withdraw: 10 USDC per trade, a 30 USDC budget, 4 per 6 h, expiring 2026-12-08 00:00 UTC.

The grants come in two versions, for the BYO agent's operator and for the house operator. The file also has the
ready-to-run faucet mint. `script/PrepareOwnerCalls.s.sol` regenerates it for other values.

## Tests

The project builds with the same compiler settings as `contracts/`: solc 0.8.28, cancun, 200 optimizer runs.

```sh
cd examples/adapters/aave-v3-supply
forge test                                   # unit tests, offline
BASE_SEPOLIA_FORK_TESTS=true forge test -vv  # plus the Base Sepolia fork tests
```

Results on 2026-12-05 (Foundry 1.10.1), 26 passed, 0 failed:

- `test/AaveV3SupplyAdapter.t.sol`: 19 offline unit tests against a mock Pool and aToken with Aave V3.5 rounding.
  - Covers every template rule: pays the caller, exact pull with a looser approval, refund, stray dust, fee-on-transfer input, no admin surface or dangerous opcodes.
  - Route, direction, Pool and constructor checks.
  - The rounding fix at the Base Sepolia index.
  - A 5,000-run fuzz of the round trip (`[fuzz] runs = 5000` in `foundry.toml`).
- `test/AaveV3SupplyAdapter.fork.t.sol`: 7 tests against the real Aave Pool, aUSDC, faucet and Chainlink feed. Owner calls come from `script/OwnerCalls.sol`, the same builder and values as `OWNER-CALLS.md`. Each test funds the vault from the faucet, and has the operator supply 10 USDC and withdraw it. They check that:
  - aUSDC lands in the vault, and the oracle floor is met;
  - the vault pays exactly 10 USDC, and never loses more aUSDC than `amountIn`;
  - no allowance or balance is left.

  The seven tests:
  - `test_fork_ownerCallsFile_exactBytes`: the exact bytes in `OWNER-CALLS.md`, with the deployed adapter and expiry `1796688000`, checked by hash. It applies them to two new factory vaults owned by the demo account and round-trips each through the deployed adapter: the separate calls with the BYO operator (3a), and `setAdapter` then the multicall with the house operator (3b);
  - the deployed adapter's runtime code equals this source.

  The other five use a locally deployed copy of the adapter and an expiry three days after the fork block, so their bytes differ from the file:
  - a new vault from the deployed factory, owned by the demo account, with the BYO operator;
  - the deployed vault `0xdaef…dfac` with the house operator;
  - `FrogVault` from `contracts/src` on main with `requireOracle`;
  - 12 odd withdrawal sizes against the live index;
  - grant scoping (operator, route, cap).

## Rebuild, deploy and verify

Verify from this folder, so the source paths in the metadata are the ones Sourcify holds:

```sh
forge create src/AaveV3SupplyAdapter.sol:AaveV3SupplyAdapter --rpc-url https://sepolia.base.org \
  --account <keystore-account> --broadcast --constructor-args \
  0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27 0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f \
  0x10F1A9D11CDf50041f3f8cB7191CBE2f31750ACC
forge verify-contract <adapter> src/AaveV3SupplyAdapter.sol:AaveV3SupplyAdapter --chain 84532 \
  --verifier sourcify --constructor-args $(cast abi-encode "constructor(address,address,address)" \
  0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27 0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f \
  0x10F1A9D11CDf50041f3f8cB7191CBE2f31750ACC)
```

## Hedera

Bonzo Finance (an Aave v2 fork) has a testnet LendingPool at `0xf67DBe9bD1B331cA379c44b5562EAa1CE831EbC2`. That
address is from a third-party integration, not official docs. On 2026-12-05 it held 6 reserves of HTS tokens, but
every one still had its initial liquidity index and a zero last-update time, so it has never been used. HTS tokens
also need association. A Bonzo version of this adapter would follow the same shape, with v2's `deposit` in place of
`supply`, but it is not built.
