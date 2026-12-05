# FrogVaultV2 range orders: adversarial audit

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.
>
> **Superseded: Range orders are on hold: FrogVaultV2 (PR #26) was not merged, and the shipped vault is FrogVault v1.**

- **Target:** PR #26, branch `feat/vault-v2-range-orders`, head `66da3202e2d99207bf7e3f946ecaafe7e6696253`.
- **Worktree:** `<tmp>/ff-v2-audit/wt`, detached. Nothing was committed or pushed.
- **PoC file:** `<tmp>/ff-v2-audit/wt/contracts/test/fork/AuditPoC.fork.t.sol`. It is new and exists only in the worktree.
- **Fork:** the Base fork at block 65,904,000, through `https://base-rpc.publicnode.com`. Run it with:

  ```
  cd <tmp>/ff-v2-audit/wt/contracts
  BASE_FORK_TESTS=true forge test --match-path test/fork/AuditPoC.fork.t.sol --network base --hardfork base:Denim -vv
  ```

- **Test names:** `F1` is M-1, `F2` is L-1 and `F3` is L-2.
- **Results:** all 5 PoC tests pass. "Pass" means the exploit or the claimed behaviour reproduces. The branch's own suite also passes: 234 passed, 0 failed, and 6 fork suites skipped without the flag.
- **Toolchain:** Foundry 1.10.1 and solc 0.8.28.

**Summary.** I found no Critical or High issue. Custody, allowance hygiene, exit liveness, reentrancy and budget accounting all held against direct attack. One Medium issue is a design gap: the pool-to-oracle gate can be bypassed by the operator, and the PoC shows a profitable extraction when the oracle lags. There are two Low issues and several Info items.

---

## Findings

### M-1: The operator can bypass the pool-to-oracle gate by sandwiching its own open. With a lagging oracle, the vault sells or buys on the wrong side of the market.

- **Where:**
  - `contracts/src/positions/PositionLogic.sol:289-294`: the gate reads the instantaneous pool tick (`poolPrice` is `slot0`).
  - `:311-313`: the `PoolInRange` check.
  - `UniswapV3PositionDriver.sol:181-183` and `UniswapV4PositionDriver.sol:105-107`: `slot0` reads.
- **Claims this breaks:**
  - Spec §1.4: "Only an order on the favourable side of both the oracle and the pool can be placed", and "The worst an attacker achieves is a reverted placement".
  - `design.md`: "a band that passes these checks can never be in range when it opens."

**Attack narrative.** The `maxPoolDeviationBps` gate (Y) and the `PoolInRange` check are evaluated against `slot0` at the moment of the open. The grant's operator is the caller and may be a contract, so it controls the pool price for the whole transaction. Suppose Chainlink lags the real market by more than `minOffsetBps`. This can happen inside the feed's deviation threshold, during a fast move, or under a loose owner `maxStaleness`. The operator then does three things in one transaction:

1. It swaps the pool toward the oracle until the gap is at most Y.
2. It calls `openPosition` with the nearest legal band. For a sell band this is `oracle + minOffset`, which is still below the real market. Every check passes: the band side, the gate, the one-sided mint and the balance deltas.
3. It swaps the pool back to the real price. That swap crosses the vault's fresh band, so the operator buys the vault's asset below market.

Anyone, including the operator, then calls `closeCrossed`. The band stays anchored to the oracle, as designed. The broken invariant is "only on the favourable side of the pool".

**PoC:** `test_poc_F1_selfSandwichBypassesPoolDeviationGate` and `test_poc_F1_selfSandwichProfitableAtSize`. Both pass.

- **Setup:** the real v3 WETH/USDC 0.05% pool. The grant uses `minOffset = 30` and `Y = 30`, as in the branch's fork tests. The ETH/USD feed is mocked 150 ticks (about 1.5%) below the pool. The attacker contract `SandwichOperator` is the grant's operator.
- **Step 1:** an honest open reverts with `PoolOracleDeviation(-202898, -203048)`, as intended.
- **Step 2:** the sandwiched open succeeds. The band lies wholly below the real tick, and the position is `Crossed` straight after the back-run.

| Order | Vault P&L vs. real price | Attacker P&L after all swap fees |
|---|---|---|
| 3 WETH (default $10k cap) | −27.05 USDC | −54.40 USDC (unprofitable: pool fees dominate) |
| 60 WETH (about $92k, grant cap $200k) | **−540.94 USDC** | **+448.56 USDC** |

The attacker's cost is roughly fixed: the fees for moving the pool about 1.2% and back. The gain grows with order size, so the attack is profitable once orders are large relative to pool depth.

**Bounds:**
- Per open, the loss is at most about `(oracle error − minOffset) × notional`, within `maxOpenUsdE6`, `totalBudgetUsdE6` and the rate window.
- It needs oracle error above `minOffsetBps`.
- It is the same class of risk as v1, and smaller. A malicious v1 swap-grant operator can already sell at `oracle × (1 − spreadIn − spreadOut)`.
- The same code path applies to v4 pools (slot0 from the PoolManager). I did not write a separate v4 PoC.
- A third party could in theory sandwich an honest runner's open in the same way. That is theoretical: Base has no public mempool.

**Smallest fix:**
- Stop treating Y as protection against the operator, and correct spec §1.4 and `design.md`.
- Size `minOffsetBps` to at least each feed's deviation threshold plus a latency margin. Enforce it as an owner-set floor per token, and keep `maxStaleness` close to the feed heartbeat.
- If a pool-side gate is still wanted for v3, compare a short TWAP (`observe([N, 0])`) rather than `slot0`. Hookless v4 pools have no on-chain oracle, so for v4 the offset floor is the only real control.

---

### L-1: ETH parked in the Uniswap v3 NPM blocks every WETH-deposit open on v3

- **Where:** `contracts/src/drivers/UniswapV3PositionDriver.sol:237-253`, together with `PositionLogic.sol:329`.

**Narrative.** The v3 NPM's `PeripheryPayments.pay` pays a WETH9 debt from the NPM's own ETH balance whenever `balance >= value`, rather than pulling the vault's WETH. Anyone can park ETH in the NPM through a payable no-op, for example `multicall{value: X}([unwrapWETH9(0, me)])`, and take it back later with `refundETH()`. While it is there, every v3 open that deposits WETH (WETH sell orders, and buy orders where WETH is the quote) pulls 0 WETH from the vault. The open then reverts with `DepositMismatch(0, expected)`. Exits are not affected, and no funds are lost: this blocks opens only.

**PoC:** `test_poc_F2_ethParkedInV3NpmBlocksWethOpens` passes.
- With 10 ETH parked, the open reverts with `DepositMismatch(spent = 0, expected = 2999999999999999887)`.
- After `refundETH()`, the same open succeeds.

**Practicality:** this is griefing only. To target a specific open, the attacker must front-run it. Base has no public mempool. ETH left in the NPM for long also tends to be swept by others.

**Smallest fix:** in `UniswapV3PositionDriver.mint`, call `positionManager.refundETH()` before `mint` when `address(positionManager).balance > 0`. The vault has `receive()`, so the parked ETH becomes a donation and no longer blocks the open. Alternatively, document the behaviour as a known liveness grief.

---

### L-2: Anyone can top up a vault v3 position, which corrupts `PositionClosed` fill reporting

- **Where:** `PositionLogic.sol:463-476`, where `fillBps` is computed from `depositOut` versus `p.amountIn`. The cause is that the v3 NPM's `increaseLiquidity` has no owner check.

**Narrative.** Any address can `increaseLiquidity` on the vault's v3 NFT. This is a donation: the vault gains tokens and its accounting stays safe, because exits use the live liquidity and measured balances. However, the close event compares deposit-token proceeds against the original `amountIn`. A stranger who doubles a resting order and then lets about half the band trade makes a roughly 50% fill appear as almost no fill. `assetOut` and `quoteOut` also include the donor's principal. The spec's "Book v2" P&L and the `order-filled` reporting are built from these events, so a third party can falsify a Farmhand's reported fills. That matters for any scorecard or SLA built on them. The vault loses no funds. v4 is not affected, because PosM `INCREASE_LIQUIDITY` requires approval.

**PoC:** `test_poc_F3_strangerTopUpSkewsFillReporting` passes. The vault's own 3 WETH order plus a stranger's 3 WETH were moved about half-way through the band. The close reported `assetOut = 2.996 WETH`, `quoteOut = 4,662.9 USDC` and `fillBps = 12`, against a true fill of about 5,000.

**Smallest fix:**
- Compute `fillBps` from the price position inside the band, not from amounts. Use the deposit-side principal per unit of liquidity at the pre-call price, divided by the full-range deposit per unit of liquidity. That is independent of how much liquidity is present.
- Also emit the live liquidity next to `Position.liquidity`, so the indexer can detect top-ups.

---

### Info

- **I-1: token-level blocking of permissionless exits (documented residual, confirmed).** A paused or blacklisting pool token makes `closeCrossed`, `unwind` and `closeAllPositions` revert. A token that later turns on a transfer fee would also make every close revert permanently, through `ProceedsBelowPrincipal`. Recovery works: `test_held_pausedTokenBlocksExitsOwnerCanRescueNft` passes. With USDC paused on the fork, the owner moves the NFT out with `ownerExecute`, and a stranger's `reconcile` then frees the slot.
- **I-2: `custody()` ignores `isApprovedForAll` (theoretical).** See `UniswapV3PositionDriver.sol:196-203` and `UniswapV4PositionDriver.sol:122-130`. An operator approval for all NFTs, which only the owner can set through `ownerExecute`, is not reported as `encumbered`, so opens and collects continue. Add `isApprovedForAll(vault, x)` if the "no one else has power" invariant is meant to cover the owner's own mistakes.
- **I-3: the v4 driver clobbers or refuses owner-set allowances.** See `UniswapV4PositionDriver.sol:275-279` and `allowancesClear`. Suppose the owner has given the vault a Permit2 ERC20 allowance or a Permit2→PosM allowance through `ownerExecute`. The open either reverts with `AllowanceResidue`, or the driver silently resets the ERC20→Permit2 allowance to 0. This is a liveness and UX issue only.
- **I-4: read-only reentrancy (theoretical).** During `close`, the views (`positionStatus`, `unwindable`, `getPosition`) show the position as `Open` with zero live liquidity until `_finishClose`. No on-chain consumer exists, and the runner is off-chain. All state-changing entry points that a non-owner can reach are `nonReentrant`.
- **I-5: open-time valuation depends on owner feed settings.** The branch's tests use `maxStaleness = 25 hours` for ETH/USD. A stuck feed within that window removes M-1's bound and mis-values `maxOpenUsdE6`. Recommend `maxStaleness` close to each feed's heartbeat for range-order tokens.
- **I-6: no deployment or linking script for v2.** `Deploy.s.sol` only deploys the v1 factory. `PositionLogic` is an externally linked library that runs by DELEGATECALL with full vault authority. A deployment that links the wrong address is total loss, so the deploy script must deploy and verify the library and pin its address in `chains.json`.
- **I-7: `NATIVE_CURRENCY` (`0xEeee…`) whitelisted for positions also satisfies v1 `_createGrant`.** A swap grant on it can be created but always reverts at `execute`, because there is no code at that address. The effect is harmless, but the permit card or indexer should not show it as usable.
- **I-8: `closeAllPositions` is all-or-nothing, and `V4LiquidityMath.oneSidedLiquidity` loops downward.** The loop can only be made long by the caller's own `amountIn` choice. Both affect only the owner's or operator's own transaction.

---

## Attacks that held

**Custody**
- I found no path that approves, transfers, permits or subscribes the NFT. v3 and v4 `permit` need ERC-1271, and the vault has none and no fallback. Permit2 `permit` likewise.
- `setApprovalForAll` and `transferFrom` are reachable only through `ownerExecute`, which is `onlyOwner` with no delegate path. `multicall` preserves `msg.sender`.
- Drivers revert on direct mutating calls (`self` immutable check). The library has Solidity's call protection.
- Storage layout: `_ps` sits at slot 8 after all v1 state (`forge inspect`). Drivers and the library declare no storage.

**Allowances**
- v3: an exact `forceApprove`, then reset to 0.
- v4: an exact ERC20→Permit2 allowance and a Permit2→PosM allowance with `expiration = block.timestamp`, both reset to 0.
- `allowancesClear` is rechecked after each open.

**Proceeds**
- v3 `collect`, v4 `TAKE_PAIR` and `SWEEP` all name `address(this)`, which is the vault under DELEGATECALL.
- `_burnMeasured` enforces the principal computed beforehand.
- `PositionMath.principal` (branching on sqrt price) matches the core's tick-based branching at both boundary cases, including `tick = T−1` with `sqrtP = sqrt(T)` after a zeroForOne swap. Exact minimums therefore never revert spuriously.

**Manipulated price at close, un-fill and forced cross**
- Anyone who moves the price into or through a band trades with it at band prices. Forcing a cross, an un-fill or a mid-band `unwind` transfers value to the vault, never from it.
- `closeCrossed` cannot be forced without trading through the whole band.

**Budget and accounting**
- The charge is `max(measured, liquidity-implied)`, rounded up in USD, so native sweeps and stray-ETH donations cannot under-count. A net ETH gain charges the implied amount.
- The 1-wei tolerance only ever charges more.
- The open-cap and budget checks run in uint256 before the casts.
- Revoked or expired grants cannot open, and revocation is permanent.
- The rate window is shared with the v1 record, and a reverted open rolls back.
- A position grant's v1 record has `adapter = 0`, so `execute` always reverts with `AdapterDisabled`.

**One-sidedness**
- The other token's maximum is 0, which v3 and v4 enforce. The library checks the other token's balance and the tick side, and the v4 driver rechecks the range and the price side.
- Bands cannot be two-sided at mint.
- The band rules use the stricter end of `[oT, oT+1)` for both orientations. The branch's fuzz tests cover this, and I re-derived it for asset-is-token1.

**Pool validation**
- v4 rejects any non-zero hooks address, the dynamic-fee flag and any fee above 1e6.
- It rejects unsorted currencies and uninitialised pools.
- The tick spacing must be at most the width.
- v3 pools come from the factory using the grant's tokens and fee, and the spacing must match the factory.
- `_checkMinted` ties the NFT's pool and ticks back to the grant.
- PosM, PoolManager and Permit2 are immutables, cross-checked in the constructor.

**Reentrancy**
- Every entry point a non-owner can reach that changes state is `nonReentrant`.
- `receive()` is empty.
- ERC-777 hooks cannot be registered for the vault without `ownerExecute`.

**Gas-griefing `reconcile` through the `try ownerOf` catch**
- This is infeasible. `ownerOf` needs about 2–3k gas, so the 63/64 rule leaves far too little gas for `_reconcile` after a forced out-of-gas.

**Liveness**
- Exits never read an oracle.
- The operator can close after revocation or expiry.
- The owner can always rescue through `ownerExecute`. This is shown under I-1.
- `reconcile` handles NFTs that have been moved out or burned.

**v1**
- `FrogVault.sol` is unchanged against main.
- The v1 suite passes against v2.
- The price floor and `execute` are untouched. The only shared state is the `_grants` record and the grant-id counter, and both are handled.

## Residual risks

- **Oracle trust at open.** M-1 and I-5 apply. The real protection is `minOffsetBps` relative to oracle error, not Y.
- **Adverse selection and stale resting orders** until `maxPositionAge` passes. This is inherent to limit orders.
- **JIT liquidity** dilutes fees but leaves principal intact.
- **Issuer actions** (pause, blacklist, fee switch) on pool tokens block permissionless exits. The owner must step in.
- **Event-derived P&L** can be skewed on v3 by third-party top-ups (L-2).
- **Deployment.** Library linking, driver addresses and factory provenance are not yet scripted (I-6).
