# Range orders for Farmhands: spec v0.1 (2026-12-04, for owner approval)

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.
>
> **Superseded: range orders are on hold and did not ship (FrogVaultV2, PR #26, was not merged). The quant studies (see `agents-and-strategies/studies/RANGE-ORDERS-VS-SWAPS*.md`) found swaps on the 0.05% pool cheaper.**

Status: a design for approval. Nothing here is built and nothing in `repo/` was changed. It extends `FARMHANDS-STRATEGIES.md` (strategies, which wins on per-Farmhand detail) and `FARMHANDS-DECISION-MODEL-SPEC.md` (engine). Repo facts were read from `contracts/src/FrogVault.sol`, both Uniswap adapters, `libraries/PriceFloor.sol`, `design.md` and `deploy/chains.json`. On-chain addresses marked "checked" were read with `cast call` against `mainnet.base.org` at block 65,897,501 on 2026-12-04.

**In one paragraph.** A Farmhand can carry out the same decision ("buy a little BTC on this pullback", "trim a little") as a **range order** instead of a swap. It posts one-token liquidity in a narrow Uniswap band just below the price (to buy) or just above it (to trim). The order fills only if the market trades through the band, and it earns the pool's swap fee instead of paying it. A new **position grant** in **FrogVault v2** bounds what the operator can post: which pool, which side, how far from the Chainlink price, how wide, how much at once, how much in total, how often and for how long. The vault itself owns every position, so nobody else ever holds the NFT or an approval for it. The order is always placed as a one-token deposit, so placement never trades at a manipulated pool price. Exits are deliberately easy: the operator and owner can always withdraw to the vault, **anyone** can withdraw an order that has fully filled, and anyone can unwind an order after its time limit or after the permit ends.

**Numbers that depend on the quant study** are written as ⟨Qn⟩ and listed in §0. The contract hard caps in §1 are not placeholders.

---


> **Owner decision (2026-12-04): the first version covers Uniswap v3 AND v4 on Base, with v4 restricted to pools that have no hooks** (`hooks == address(0)`; static fee). This replaces the earlier "v3 first, v4 later" ordering.
>
> **What it implies:**
> - Most hookless v4 ETH/USDC liquidity is in **native ETH** (`currency0 == address(0)`), so v1 must support native-ETH positions: the vault holds and pays native ETH into PositionManager calls, and settles it back to the vault.
> - Native-ETH positions need their own accounting and tests. Hookless WETH pools stay allowed wherever they have liquidity.
> - **v4 PositionManager facts that apply:**
>   - its Permit2 allowance reset (the allowance must not linger);
>   - the `subscribe` notifier, which is never granted;
>   - native settlement via `SETTLE_PAIR`/`TAKE_PAIR`, with sweeping of any leftover native ETH.
>   - All of these need explicit invariants and fork tests.
> - **Effort:** roughly +5 engineer-days over the v3-only estimate, back to about 37.

## 0. Placeholders for the quant study

| Id | Parameter | Where used | What the study should give |
|---|---|---|---|
| Q1 | Near-edge offset `d_near` (bps below/above the anchor price) | runner R30 | per asset and weather bucket; fill rate vs price improvement |
| Q2 | Band width `w` (bps, snapped to tick spacing) | runner R30, grant `maxWidthBps` | per asset; fill-time distribution |
| Q3 | Order time limit (TTL) | runner R33, grant `maxPositionAge` | the fill probability curve against time |
| Q4 | `Y`, maximum pool-to-oracle gap at placement (bps) | grant `maxPoolDeviationBps`; runner R31 uses a tighter value | the distribution of the gap between the Base pool and Chainlink |
| Q5 | `X`, maximum far-edge offset from the oracle (bps) | grant `maxOffsetBps` | it bounds stale or far orders |
| Q6 | `N`, withdrawal deadline after a full cross (minutes) | runner SLA, alerting | the probability of a re-cross within N minutes of a full cross |
| Q7 | Fee tier per pair (0.05% vs 0.3%) | pool choice in the rulebook | net of fee income, fill rate and adverse selection |
| Q8 | Gas cap `G` (bps of notional) and the minimum order size | runner R32 | Base gas for an open plus a close vs fee income at $10–150 |
| Q9 | Go / no-go per Farmhand: does range mode beat swap mode after adverse selection? | §6, decision D5 | the fill-conditional forward return; "vs market order at placement" |
| Q10 | `k`, the total-budget multiple (total = k × open cap) | grant defaults | the expected number of re-posts per permit |
| Q11 | `minOffsetBps` (≥ Q4) | grant | it must be at least Y, so a band can never be in range at placement |

---

## 1. On-chain: the position grant

### 1.1 Architecture choice: extend FrogVault (v2) with built-in Uniswap drivers

I considered three options.

| Option | Custody of the position | Problem |
|---|---|---|
| **A. A pluggable LP adapter** (like `ISwapAdapter`). The vault approves the adapter for the NFT during the call. | The vault, but the adapter holds `approve(tokenId)` during every call | Decreasing, collecting and burning all require the NFT owner or an approved address as the caller. Any external adapter must therefore be given exactly the custody power we want only the vault to have: it could transfer or burn the NFT, or `TAKE` proceeds to itself. To prove it didn't, the vault would need its own venue-specific readers for ownership, liquidity, ticks and fee growth. Once it has those, the adapter adds risk and saves no code. v4 adds a second hole: an approved address can `subscribe` a notifier that can later block liquidity changes. |
| **B. A separate position sub-vault** per owner, funded through `ownerExecute` | A second contract | Two custody contracts, two token whitelists, two oracle configs and two withdraw paths. The Farmhand's book is split across them, and the owner has to move funds back and forth. |
| **C. FrogVault v2 with a position module and fixed drivers** for the Uniswap v3 NonfungiblePositionManager (NPM) and the v4 PositionManager (PosM), built as linked libraries fixed at deployment | The vault is the only owner and the only caller. No NFT approval is ever granted. | Adding a venue such as SaucerSwap needs a new vault version. That is acceptable because Hedera is deferred (§3). |

**Recommendation: C.** It is the only option where "the NFT is never transferable by the operator" follows from construction rather than from post-checks. The vault is `msg.sender` to the position manager, so every `recipient` is `address(this)` by construction. Reuse is high: the same `Ownable2Step`, `ReentrancyGuard`, `TokenConfig` with feeds and staleness, sequencer check, grant ID counter, `revoke`, rate window and `ownerExecute` recovery all apply. Base mainnet already needs a **FrogVault v2** for on-chain park, `minSecondsBetween` and the cost cap (decision-model spec §8b and question 5). The position module ships in that bytecode behind a backend/UI feature flag `rangeOrders`, off by default, as `design.md` and `AGENTS.md` require for risky features.

Implementation notes:
- **Size.** Put `PositionPolicy` (oracle tick, band checks), `UniV3Driver` and `UniV4Driver` in external libraries linked at deploy (delegatecall, fixed code, not owner-changeable). This keeps `FrogVault` under 24 KiB. Code the module as an abstract `FrogPositions` contract inherited by `FrogVault`, so the audit scope is separable.
- **Immutables.** The factory passes the venue addresses as immutables: v3 factory and NPM, v4 PoolManager, PosM and Permit2. The owner only enables or disables each venue per vault.
- **v4 alternative, considered and not chosen.** The vault could hold v4 positions natively in the PoolManager (`modifyLiquidity` with salt = positionId, with no NFT at all). That is attractive for custody, but it makes the vault an unlock-callback receiver and hides positions from standard tooling. We use PosM, as the brief asks, and revisit after v3 ships.

### 1.2 Grant struct

Position grants share `nextGrantId` with swap grants, so reports, revocation and the indexer key everything by one `grantId`. A new view, `grantKind(grantId) → {None, Swap, Position}`, lets the indexer and reporter checks generalise `getGrant(id).operator` to `grantOperator(id)`. Like swap grants, **one grant covers one side**, so a Farmhand holds a buy-order grant and a trim-order grant.

```solidity
enum Venue { UniswapV3, UniswapV4 }
enum Side  { Buy, Sell }        // Buy: deposit the quote, band below the price. Sell: deposit the asset, band above.

struct PoolRef {                // v3: token0, token1, fee (the pool is derived from the immutable factory).
    Venue venue;                // v4: the full PoolKey (tickSpacing and hooks are used only for v4).
    address token0; address token1; uint24 fee; int24 tickSpacing; address hooks;
}

struct PositionGrantParams {
    address operator;
    PoolRef pool;
    address asset;              // token0 or token1; the other token is the quote
    Side side;
    uint128 maxOpenUsdE6;       // notional posted at once, valued at the oracle at mint
    uint128 totalBudgetUsdE6;   // cumulative notional posted over the grant's life (not refunded on close)
    uint64  expiry;
    uint32  maxOpensPerWindow;  // counts opens only; closes and collects are never rate-limited
    uint32  windowSeconds;
    uint8   maxOpenPositions;   // recommended 1 at launch (no ladders)
    uint16  minOffsetBps;       // Q11: the band's near edge is at least this far from the oracle (>= maxPoolDeviationBps)
    uint16  maxOffsetBps;       // X (Q5): the band's far edge is at most this far from the oracle
    uint16  maxWidthBps;        // Q2 upper bound
    uint16  maxPoolDeviationBps;// Y (Q4)
    uint32  maxPositionAge;     // Q3: after this, anyone may unwind (the "cancel unfilled after a time limit" rule)
}
```

**Checks at grant creation (`grantPositions(PositionGrantParams[])`, owner only, batchable with `multicall`):**
- The venue is enabled. Both tokens are `allowed` with the oracle check **enabled**. Position grants have no oracle opt-out, and this is a hard on-chain rule.
- **v3:** `factory.getPool(token0, token1, fee) != 0`, the tokens are sorted and the asset is one of them.
- **v4:** the PoolKey is sorted; native ETH (`currency0 == address(0)`) **is allowed** per the owner's v1 scope decision, with dedicated native settlement and sweep invariants, and the pool is initialised (`sqrtPriceX96 != 0`). Hook policy:
  - **Default:** `hooks == address(0)` and a static fee (`fee != 0x800000`, `LPFeeLibrary.DYNAMIC_FEE_FLAG`).
  - **Always rejected, with no override:** a hooks address with any of `BEFORE_REMOVE_LIQUIDITY_FLAG` (1<<9), `AFTER_REMOVE_LIQUIDITY_FLAG` (1<<8), `BEFORE_SWAP_RETURNS_DELTA_FLAG` (1<<3), `AFTER_SWAP_RETURNS_DELTA_FLAG` (1<<2), `AFTER_ADD_LIQUIDITY_RETURNS_DELTA_FLAG` (1<<1) or `AFTER_REMOVE_LIQUIDITY_RETURNS_DELTA_FLAG` (1<<0). Flag values are from the vendored `v4-core/src/libraries/Hooks.sol`. Remove-path hooks can revert and trap the position. Return-delta hooks can take value from LPs or route swaps around the curve, so the order would never fill even though the price moves.
  - **Owner-allowlisted only** (`setAllowedHook(hooks, allowDynamicFee)`): other hooks, for example add-liquidity or swap observers. Hook permissions are fixed by address bits, so even an upgradeable hook can never gain the forbidden callbacks.
- **Bounds:** `minOffsetBps >= maxPoolDeviationBps`; `minOffsetBps < maxOffsetBps <= 2_500`; `maxWidthBps <= 2_000`; `maxPoolDeviationBps <= 500`; `maxOpenPositions` between 1 and 8; `maxPositionAge > 0`; `maxOpenUsdE6 <= totalBudgetUsdE6`; and the rate-limit fields as for swap grants. These caps are contract constants, deliberately loose. Defaults come from §0.

### 1.3 Tick-bound rules relative to the Chainlink price

**Oracle tick.** `PositionPolicy.oracleTick(pool)` reads both USD feeds with the existing `PriceFloor.readPrice` (staleness and sequencer checks included). It forms the raw pool price `P = token1Raw / token0Raw = (p0 / 10^f0) / (p1 / 10^f1) × 10^(d1 − d0)`, converts it to `sqrtPriceX96` with `Math.mulDiv` and a two-step square root, and maps that to a tick with `TickMath.getTickAtSqrtPrice`. One tick is a factor of 1.0001, about 1 bp, so every bps limit is applied as the same number of ticks: `ceil(bps)` for "at least" and `floor(bps)` for "at most".

**Orientation.** If the asset is token0 (WETH/USDC on Base: WETH is token0, checked), the asset price rises with the tick. If the asset is token1 (cbBTC/USDC: USDC is token0, checked), the asset price falls as the tick rises. The policy is written once in "asset price" terms and mapped through `assetIsToken0`. Fork tests cover both orientations.

**Rules at open** (`t_o` = oracle tick, `t_p` = pool tick from `slot0`; for v4, read through `StateLibrary.getSlot0` on the PoolManager):

| Rule | Buy band (deposit the quote) | Sell band (deposit the asset) |
|---|---|---|
| Side | the band lies entirely below the oracle price: near edge ≤ oracle × (1 − minOffset) | the band lies entirely above it: near edge ≥ oracle × (1 + minOffset) |
| Distance | far edge ≥ oracle × (1 − maxOffset) | far edge ≤ oracle × (1 + maxOffset) |
| Width | `tickUpper − tickLower ≤ maxWidthBps` in ticks, `≥ tickSpacing`, both edges multiples of `tickSpacing` | same |
| Pool sanity (Y) | `|t_p − t_o| ≤ maxPoolDeviationBps` | same |
| One-sided now | the pool's current tick is on the deposit side of the band, so the position holds only the deposit token | same |
| One-sided deposit, measured | the vault's other-token balance is unchanged, and the deposit-token decrease equals the amount computed from the liquidity (`LiquidityAmounts`) within 1 wei | same |

The band is anchored to **Chainlink, not to the pool**, so a manipulated pool cannot move where the order sits. The pool tick only gates placement.

### 1.4 Manipulation: sandwich and JIT

**What placement can and cannot be hit by.**
- *Mint sandwich (the classic attack).* An attacker pushes the pool price into or past our band right before our mint. A normal two-sided mint would then deposit both tokens at the manipulated ratio, and the attacker's back-run would trade against them at a bad price for us. **Bounded:**
  - (1) The mint is one-sided by construction. The other token's maximum is 0 (v3 `amountXDesired = 0`; v4 `amountXMax = 0`), so a pool price inside or beyond the band makes the mint revert.
  - (2) The vault rechecks with balance deltas.
  - (3) The `Y` gate refuses placement when pool and oracle disagree, for whatever reason.
  - (4) `minOffset ≥ Y` means that, whenever the gate passes, the band cannot be in range.

  The worst an attacker achieves is a reverted placement, which the runner treats as a hold.
- *Oracle lag.* Chainlink can lag a real move. A stale-low oracle could put a "sell" band below the real price. The pool would then be above the band, the deposit would need the quote token, and the mint reverts. Only an order on the favourable side of both the oracle and the pool can be placed.

**Why exits need no price gate (a deliberate change from the brief).** While a position is in range, its withdrawal amounts depend on the pool price. However, anyone who moves the price into or through our band trades against our liquidity at band prices. Measured against the true price, they lose and we gain. A front-run of our withdrawal therefore cannot take value from us. It can only reverse or complete part of the fill, at prices inside the band we chose. Fully crossed or untouched positions return amounts that do not depend on the price at all. A price gate on exits would add no value protection, and it would recreate the main range-order risk: being unable to withdraw a crossed order, for example when a stock feed is stale over a weekend. So:
- Exits never need a fresh oracle.
- The vault computes exact principal minimums from the pre-call `slot0` and the position's liquidity (`LiquidityAmounts.getAmountsForLiquidity`) and passes them as `amount0Min`/`amount1Min`. This guards against anything unexpected inside the call.
- `PositionClosed` records the pool tick, so the indexer can flag a close that happened while the pool was far from the oracle.

If the owner prefers the brief's literal rule, decision D3 offers it. I recommend against it.

**JIT liquidity.** JIT LPs add liquidity just before a large swap and remove it right after. This **dilutes our fee share**; it does not touch principal. A JIT position stacked inside our band can also make a given swap cross it more slowly, which only slows fills. Fee income is therefore reported as earned, never forecast, and the quant study (Q7, Q9) measures realised fee capture rather than assuming it.

**Swap MEV.** A range order contains no swap, so it has no swap-sandwich exposure. That is one of its advantages over market orders.

**Adverse selection** is the real economic risk, not manipulation. Buy orders below the price fill exactly when the price is falling, and are often followed by further falls. It is ranked #2 in §5 and measured in Q9.

### 1.5 Custody

- **v3.** `NPM.mint` uses `_mint`, not `_safeMint`, with `recipient = address(this)`. No receiver callback is needed and none is implemented. The vault approves the deposit token to the NPM for the exact amount and resets the approval to 0 afterwards, as `_swapAndVerify` does today. Close runs `decreaseLiquidity`, then `collect(recipient = this, max, max)`, then `burn`, all called by the vault.
- **v4.** `PosM.modifyLiquidities(abi.encode(actions, params), deadline)`:
  - open: `MINT_POSITION` + `SETTLE_PAIR` with `owner = this`;
  - close: `BURN_POSITION` + `TAKE_PAIR(recipient = this)`;
  - fees: `DECREASE_LIQUIDITY(0)` + `TAKE_PAIR(this)`.

  PosM pulls tokens through Permit2. Per call, the vault sets an exact ERC20 approval to Permit2 and `Permit2.approve(token, PosM, amount, expiration = block.timestamp)`, and resets both to 0 after the call.
- **The vault never calls** `approve`, `setApprovalForAll`, `transferFrom`, `safeTransferFrom`, `permit` or `subscribe` on a position manager from any operator, keeper or anyone path. Only `ownerExecute` can move an NFT, which is the owner's right.
- **The vault never implements EIP-1271.** The v3 NPM's `permit` accepts contract signatures through `isValidSignature`, so adding 1271 later would create an NFT-approval path. This is invariant P15.
- **Post-checks after every position call:**
  - `ownerOf(tokenId) == this`;
  - `getApproved(tokenId) == 0`;
  - v4: `subscriber(tokenId) == 0`;
  - the Permit2 allowance is 0;
  - the ERC20 allowance is 0.
- **The owner moved an NFT out** (through `ownerExecute`): `reconcile(positionId)`, callable by anyone, sees `ownerOf != this`. It marks the position `RemovedByOwner`, frees its open notional and emits `PositionClosed(reason = RemovedByOwner)` with zero amounts.

### 1.6 Functions and withdrawal rules

```solidity
function openPosition(uint256 grantId, int24 tickLower, int24 tickUpper, uint256 amountIn, uint256 deadline)
    external nonReentrant returns (uint256 positionId);          // operator only, live grant only
function closePosition(uint256 positionId, uint256 deadline) external nonReentrant;   // grant operator or owner, any time
function collectFees(uint256 positionId) external nonReentrant;                       // grant operator or owner
function closeCrossed(uint256 positionId) external nonReentrant;                      // ANYONE, only if fully crossed
function unwind(uint256 positionId) external nonReentrant;                            // ANYONE, only if eligible (below)
function reconcile(uint256 positionId) external nonReentrant;                         // ANYONE, only if the NFT has left the vault
function setVenue(Venue v, bool enabled) external onlyOwner;
function setAllowedHook(address hooks, bool allowed, bool allowDynamicFee) external onlyOwner;
// views: getPositionGrant, getPosition, positionStatus(id) -> (state, principal0, principal1, fees0, fees1),
//        grantKind, grantOperator, oracleTick(grantId), openNotional(grantId)
```

**Open** (operator; the grant is live, not revoked and not expired; the venue is enabled; both tokens are still allowed and oracle-checked; the sequencer is up; the deadline has not passed):
1. Counts against the rate window, using the same fixed-window logic as `_consumeExecution`.
2. Checks `openCount < maxOpenPositions`.
3. Applies the §1.3 rules.
4. Values the deposit at the oracle: `valueUsdE6 = amountIn × price(tokenIn)` with no spread. Requires `openUsd + value ≤ maxOpenUsd` and `spentUsd + value ≤ totalBudget`. The vault uses the larger of the measured balance delta and the amount computed from the liquidity, so a mid-call donation cannot under-count spend.
5. Mints, runs the post-checks, stores `Position {grantId, venue, tokenId, tickLower, tickUpper, liquidity, side, amountIn, valueUsdE6, openedAt}` and emits `PositionOpened`.

**Withdrawal rules:**

| Who | When | Where proceeds go | Oracle needed? |
|---|---|---|---|
| Operator (`closePosition`, `collectFees`) | any time, **including after revoke or expiry**, so a revoke never strands an order | vault only | no |
| Owner (`closePosition`, `collectFees`, or anything through `ownerExecute`) | any time, any state, even with the venue disabled or a stale oracle | vault (or anywhere through `ownerExecute`) | no |
| Anyone (`closeCrossed`) | the position is **fully crossed**: a buy order holds only the asset, a sell order only the quote | vault only | no; amounts are fixed by the ticks |
| Anyone (`unwind`) | the grant is revoked or expired; or `block.timestamp > openedAt + maxPositionAge`; or the venue is disabled; or a token is no longer allowed | vault only | no |

Why letting anyone close a crossed order is safe:
- It does exactly what the strategy wants.
- The amounts can't be manipulated: to make an order "crossed", an attacker has to trade through our whole band at band prices.
- It lets a key-less keeper protect against un-fills, so the operator key never has to be on the keeper host.

**No keeper bounty on-chain.** A bounty would be a drain vector. Frog Farm pays keeper gas, as it pays operator gas.

**Close sequence.**
1. Read `slot0` and the liquidity, then compute principal and minimums.
2. Collect fees first and emit `FeesCollected`.
3. Remove the liquidity and burn.
4. Run the post-checks. The received amounts must be at least the principal plus fees.
5. Decrement `openUsd` by the position's `valueUsdE6` from mint.
6. Emit `PositionClosed`.

### 1.7 Accounting and events

- **Spend against the budget** is the oracle value of the deposit at mint, in USD E6. It is cumulative and is not refunded on close or cancel, so churn burns budget (D4). **Open notional** is the sum of the mint-time values of open positions, freed at close.
- **Proceeds** go back to the vault's free balance. They are then available to the owner, and to the Farmhand's swap grants or a new order under the remaining budget.
- **Events.** All amounts are raw token units. Fees are reported separately from principal.

```solidity
event PositionGrantCreated(uint256 indexed grantId, address indexed operator, uint8 venue, bytes32 indexed poolId,
    address asset, address quote, uint8 side, uint128 maxOpenUsdE6, uint128 totalBudgetUsdE6, uint64 expiry,
    uint16 minOffsetBps, uint16 maxOffsetBps, uint16 maxWidthBps, uint16 maxPoolDeviationBps, uint32 maxPositionAge,
    uint8 maxOpenPositions);                    // GrantRateLimitSet is reused for the window
event PositionOpened(uint256 indexed grantId, uint256 indexed positionId, address indexed operator,
    uint256 tokenId, uint8 side, int24 tickLower, int24 tickUpper, uint128 liquidity,
    address tokenIn, uint256 amountIn, uint256 valueUsdE6, int24 oracleTick, int24 poolTick);
event FeesCollected(uint256 indexed grantId, uint256 indexed positionId, address indexed caller,
    uint256 assetFees, uint256 quoteFees);
event PositionClosed(uint256 indexed grantId, uint256 indexed positionId, address indexed caller,
    uint8 reason,                               // Operator | Owner | Crossed | Expired | Revoked | Aged | VenueDisabled | TokenDisallowed | RemovedByOwner
    uint256 assetOut, uint256 quoteOut,         // principal only
    uint16 fillBps, int24 poolTick);
event VenueSet(uint8 venue, bool enabled);
event HookAllowed(address indexed hooks, bool allowed, bool allowDynamicFee);
```

`poolId` is `keccak256(abi.encode(PoolKey))` for v4, which is the v4 PoolId, and `bytes32(uint256(uint160(pool)))` for v3. `fillBps` is computed on-chain: for a buy order, `(amountIn − quoteOut) × 10⁴ / amountIn`. `PositionClosed` deliberately carries no USD value, because exits must not depend on the oracle. The indexer values every leg with the Chainlink round current at its block, exactly as the existing Book does.

**Per-position and per-grant P&L, from events only.** Prices are in quote per asset at the close block (`P_c`) and the open block (`P_o`), from Chainlink rounds. Buy order: deposit D of the quote; principal out is `a` of the asset plus `q` of the quote; fees are `f_a` and `f_q`.

| Line | Formula (buy; sell is the mirror) |
|---|---|
| Filled | `fillBps`; quote spent `D − q`; average fill price `(D − q) / a` |
| **Fees earned** | `f_a·P_c + f_q` |
| **Price effect** | `a·P_c − (D − q)`, the mark on what was bought. Afterwards the Book keeps marking any asset still held. |
| **vs just holding the deposit** | `(a·P_c + q + fees) − D` = price effect + fees |
| vs a market order at placement (layer 2; the quant study's key metric) | `(a − a_swap)·P_c` with `a_swap = (D − q) / (P_o·(1 + c))`, where c is the pool fee plus the measured impact |
| Gas | from receipts; paid by Frog Farm and kept out of the owner's result, as today |

The grant's P&L is the sum over its positions. **Book v2:** a closed order enters the strategy Book (strategies §0.2) as a synthetic trade of `D − q` for `a` at the average fill price, plus fee income. An open order is marked at its pool-price principal valued at Chainlink. Weathervane's same-average-holding benchmark counts filled units from the fill block on.

### 1.8 Interaction with swap grants and the oracle floor

- **Swap grants are unchanged.** `execute`, `_effectiveMinOut` and `_swapAndVerify` behave exactly as in v1, and the v1 test suite must pass unmodified against v2 (P10). `execute` measures balance deltas inside its own call, so positions never distort it.
- **What replaces the oracle floor for orders.** A swap is protected at execution by "output ≥ oracle value − spread". An order is protected **at placement in price terms**: every fill happens at a band price that was at least `minOffset` better than the oracle when the order was placed, and placement itself never trades (it is one-sided). There is **no value floor at exit**, by design. A filled buy order whose price keeps falling is a market loss on the position the strategy chose ("can take a loss"), not money burnt through trading. A floor at exit would trap positions.
- **Shared state.** The `TokenConfig` (feeds, staleness, `allowed`), the sequencer feed, `revoke`, `nonReentrant` (one guard across `execute`, the position functions and `ownerExecute`) and `Ownable2Step` are all shared.
- **Combined worst case.** A Farmhand holding swap and position grants for the same side can spend up to both budgets. The permit card shows the sum, and the runner splits the strategy budget between them (§2).
- **Reports and indexer.** Ingest checks change from `getGrant(id).operator` to `grantOperator(id)`. Everything else is unchanged.

### 1.9 Invariants as testable properties

| # | Property |
|---|---|
| P1 | **Custody:** after any external call to the vault, every tracked position that is not marked `RemovedByOwner` has `ownerOf(tokenId) == vault`, `getApproved(tokenId) == 0` and no `isApprovedForAll(vault, ·)`. For v4, also `subscriber(tokenId) == 0`. |
| P2 | **No allowance residue:** after any vault call, the ERC20 allowances from the vault to the NPM, PosM and Permit2, and the Permit2 allowances from the vault, are all 0. |
| P3 | **One-sided placement:** an open changes the vault's other-token balance by exactly 0, and decreases the deposit token by the liquidity-implied amount (within 1 wei). |
| P4 | **Band rule:** every opened position satisfies the §1.3 side, distance and width rules against the oracle tick read in that transaction, for both token orientations. |
| P5 | **Pool sanity at open:** `|poolTick − oracleTick| ≤ Y` holds at every successful open. |
| P6 | **Limits:** for every position grant, `openUsd ≤ maxOpenUsd`, `spentUsd ≤ totalBudget`, `openCount ≤ maxOpenPositions`, and opens per window ≤ the limit. `spentUsd` equals the sum of `PositionOpened.valueUsdE6`. `openUsd` equals that sum over positions still open. |
| P7 | **Exit liveness:** the owner can close any vault-held position regardless of the grant, venue, token whitelist, oracle or sequencer state. Anyone can close a fully crossed position and unwind an eligible one. No exit path reads the oracle. |
| P8 | **Revocation:** after `revoke`, `openPosition` reverts, while `closePosition` by the operator and `unwind` by anyone still succeed. |
| P9 | **Proceeds to the vault:** every token leaving a position manager in a vault-initiated call arrives at the vault, and the received amount is at least the principal (computed before the call) plus fees. |
| P10 | **Swap grants are unaffected:** the v1 `FrogVault.t.sol` suite passes unchanged on v2. Position calls never change any swap grant's `spent`, window or state, and the reverse also holds. |
| P11 | **Oracle requirement:** a position grant cannot be created, and an order cannot be opened, if either token has `oracleCheckDisabled`. An open reverts on a stale feed or a down sequencer. |
| P12 | **Reentrancy:** no state-changing vault function is reachable during a call to a position manager, pool, hook or token. |
| P13 | **Hook policy:** no position exists in a v4 pool whose hooks address has any forbidden flag, or that is non-zero and not allowlisted, or that has a dynamic fee without `allowDynamicFee`. |
| P14 | **Operator power:** across any sequence of operator, keeper and anyone calls, the vault's total value at current pool prices (free balances + position principal + fees owed) never decreases except through price movement. Equivalently, no such call sends value outside the vault. |
| P15 | **No EIP-1271:** the vault does not implement `isValidSignature`. A CI selector check enforces this. |

### 1.10 Required Foundry tests

**Unit and fuzz tests** (local v3 core and periphery, and a local v4 PoolManager and PosM):
- **Grant creation:** every validation; the hook-mask matrix (each forbidden flag rejected even when allowlisted; zero hook accepted; dynamic fee only with the flag); the oracle opt-out rejected.
- **Oracle tick:** differential fuzz against an off-chain reference (`ffi` to a Python or Go reference, or a precomputed vector file) across decimals 6/8/18, both token orders and feed decimals 8/18. Rounding never puts a band inside `minOffset`.
- **Band rules:** a buy band above the oracle; touching the oracle; inside `minOffset`; beyond `maxOffset`; too wide; misaligned to tick spacing; `tickLower >= tickUpper`. Each reverts with a distinct error.
- **Limits:** open cap, budget, count, rate window (including the 2× burst at a window edge, documented as for swaps), expiry, revoke and deadline.
- **Lifecycle:** open → swap partly into the band → `closePosition` (partial `fillBps`, fees separated) → events. Open → full cross → `closeCrossed` by a random address. Un-fill: cross, re-cross, close → principal returned, fees > 0, `fillBps` 0. `unwind` after `maxPositionAge`, after expiry, and after revoke. `reconcile` after the owner transfers the NFT out through `ownerExecute`.
- **Exit liveness (P7):** stale feed, sequencer down, venue disabled and token disallowed → the owner and operator can still close. `closeCrossed` and `unwind` work with a reverting feed.
- **Invariant tests** (a handler with operator, keeper, owner, swapper and attacker actors): P1, P2, P6, P8, P9, P12 and P14.
- **Gas snapshots** for open, close and collect on both venues.

**Adversarial tests:**
- **Manipulated pool price:**
  - a swap moves the pool by more than Y just before the open → `PoolOracleDeviation`;
  - a swap moves the pool into the band → the one-sided check reverts;
  - a swap moves the pool beyond the band → reverts;
  - a sandwich around the close → the vault value at the true price is no lower than without the attack (an assertion on P14 over the sequence).
- **Out-of-band ticks:** fuzz `(tickLower, tickUpper)` over the whole tick range, for both sides and both orientations. Every accepted pair satisfies P4.
- **NFT transfer attempts:**
  - the operator calls the NPM or PosM `transferFrom`, `approve` or `safeTransferFrom` directly → reverts (not the owner);
  - the operator tries `multicall` on the vault with crafted calldata → reaches only public functions;
  - v3 NPM `permit` with arbitrary signature bytes → reverts (no 1271);
  - v4 `subscribe` by the operator → reverts;
  - the owner's `ownerExecute` transfer works, and the vault reconciles.
- **Reentrancy through hooks** (local v4 with hooks mined by `HookMiner` to exact flags):
  - a `beforeAddLiquidity` hook, owner-allowlisted, that re-enters `openPosition`, `closePosition`, `execute`, `withdraw` and `ownerExecute` → all revert with `ReentrancyGuardReentrantCall`;
  - a hook with each forbidden flag → grant creation reverts;
  - a malicious ERC20 (ERC777-style callback) as a whitelisted token re-entering → reverts.
- **Fee-on-transfer and odd tokens:**
  - a fee-on-transfer token in a local v3 pool → mint reverts in the pool callback (`M0`/`M1`) or on the vault's P3 check;
  - in v4 → `CurrencyNotSettled` or the P3 check;
  - a rebasing mock → P3 or P9 trips;
  - a token that blocks transfers (pausable) → the close reverts, and the owner can still `ownerExecute` once it is unpaused. Documented as a residual risk.
- **Donation griefing:** tokens donated to the vault in the middle of an open (through a hook) do not reduce `spentUsd` (max of measured and computed).

**Fork tests on Base mainnet** (pinned block; `BASE_FORK_TESTS=true`; reuse the existing fork harness):
- **v3 WETH/USDC 0.05%** `0xd0b53D9277642d899DF5C87A3966A349A798F224` (checked; WETH is token0, tick spacing 10): buy and sell orders, a `deal`'d taker crosses them, `closeCrossed`, and fees separated.
- **v3 cbBTC/USDC 0.05%** `0xfBB6Eed8e7aa03B138556eeDaF5D271A5E1e43ef` (checked; USDC is token0, so the inverted orientation is covered): the same.
- **Feeds** (checked descriptions): ETH/USD `0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70`, cbBTC/USD `0x07DA0E54543a844a80ABE69c8A12F22B3aA59f9D`, BTC/USD `0x64c911996D3c6aC71f9b455B1E8E7266BcbD848F`, USDC/USD and the sequencer feed from `chains.json`.
- **v4 on Base PosM** `0x7c5f5a4bbd8fd63184577525326123b519429bdc` (checked: `poolManager()` = `0x4985…2b2b`, `permit2()` = `0x0000…78BA3`): initialise our own hookless WETH/USDC pool on the forked PoolManager, then open, cross, close and collect, including the Permit2 allowance reset.
- **The real DynamicFee stock hook** `0x81f9…00C4` (from `chains.json`) → grant creation rejected without `allowDynamicFee`. Also check its flags against the mask.
- **Stale and sequencer cases on the fork:** warp past the feed age → open reverts, close works.
- **NVDAc v3 0.3%** (`chains.json`; `--hardfork base:Denim`): open and close inside a session; close after the feed goes stale.

---

## 2. Off-chain runner

### 2.1 From Weathervane's decision to an order

Range mode is an **execution mode**, not a new strategy. Steps S0–S9 are unchanged: rules, almanac, model, tier and `amountIn`. A rulebook field, `execution: {buy: swap|range, sell: swap|range}`, is part of `paramsHash`. In range mode, S10 and S11 become "plan order, simulate, open", and these rules are added to the rulebook. Each has a catalog sentence, like R1–R28:

| Id | Stage | Sentence | Exact threshold | Effect |
|---|---|---|---|---|
| R30 | plan | Places a buy order just below the price, or a trim order just above it. | anchor = min(Chainlink, REF, pool) for buys, max for sells. Near edge = anchor × (1 ∓ d_near ⟨Q1⟩). Width w ⟨Q2⟩, snapped **away** from the price to tick spacing. Clamped inside the grant's min/max offset and width. | the band |
| R31 | pre | Doesn't place an order when the pool is out of line. | \|pool − Chainlink\| or \|pool − REF\| > Y_runner (< the on-chain Y ⟨Q4⟩) | hold `pool-off-oracle` |
| R32 | pre | Doesn't place an order that gas would eat. | estimated gas for open + close (L2 execution + L1 data fee) > G ⟨Q8⟩ bps of notional, or notional < the minimum ⟨Q8⟩ | hold `order-too-small` (no silent switch to swap) |
| R33 | manage | Cancels an order that hasn't filled in time. | age ≥ TTL ⟨Q3⟩ (≤ the grant's `maxPositionAge`) → close, whatever the fill | journal: cancelled or partly filled |
| R34 | manage | Cancels a resting order when its side becomes blocked. | any pre-rule (R2, R3, R5, R7, R18–R25), guard (PAUSED, BUYS PAUSED, PARKED, G4) or WAITING blocks the order's side now | close; reason = the rule id |
| R35 | pre | Counts resting orders as if filled. | R5's band and the Weathervane sizing caps use share-if-filled | side blocked |
| R36 | pre | Doesn't place an order if nobody could collect it. | keeper heartbeat older than 2K s (K = keeper interval) | hold `keeper-down` |
| R37 | pre / manage (stocks) | Rests orders only in market hours. | place ≥ 10:00 ET; close all by 15:45 ET (half days 12:45); close on any R21 halt or R22 earnings window | close; hold `market-closed` |

Notes:
- **No chasing.** A changed lean does not cancel an order; only R33 or R34 does. After a TTL cancel, re-posting needs a fresh firm lean on a later tick, and a lean episode allows at most ⟨Q10-derived⟩ re-posts. Each re-post uses budget (D4).
- **One resting order per side** (`maxOpenPositions = 1`) at launch. Ladders come later.
- **Parking never sells**, and it still holds in range mode. PARKED closes resting orders (R34), which returns the unfilled deposit and keeps any filled part as held units. It never sells those units.
- **Which Farmhands.**
  - **Weathervane** is first: pullback buys and trims are its mandate.
  - **Balancer** is a later candidate (a buy band at the 45% edge and a sell band at the 55% edge), only after Q9.
  - **Hopper never:** "whatever the price" DCA must not depend on fills.
  - **Blue Chip** only after its launch blockers clear, and with R37.
- **Final gate.** S10 re-reads the grant, simulates `openPosition` with `eth_call` at the planned ticks, and checks the remaining `openUsd`, budget and window.

### 2.2 Monitoring and the withdrawal loop

- **Order state machine** (persisted next to the audit log, rebuilt from the chain on restart):

  `PLANNED → SUBMITTED → RESTING ⇄ IN_BAND → CROSSED → CLOSING → {FILLED | CANCELLED | PARTIAL | REVERSED | UNWOUND | OWNER_CLOSED | FAILED}`

- **Watching.** Subscribe to `Swap` logs (v3 pool or v4 PoolManager filtered by PoolId) with a per-block `slot0` poll fallback, about 2 s on Base. Classify each order from the pool tick:
  - deposit side of the band → RESTING;
  - inside the band → IN_BAND, with the live fill fraction;
  - beyond the band → CROSSED.
- **Withdraw on cross.** On the first block seen CROSSED, send `closeCrossed`, or `closePosition`, which is equivalent. Target: next block. **SLA: within N ⟨Q6⟩ minutes**; breaching it alerts the owner and is counted on the card.
  - Retries: rebroadcast with bumped priority up to a gas ceiling.
  - If the order has already re-crossed, journal REVERSED (an un-fill).
- **Partial fills.** IN_BAND orders stay open until they cross, hit TTL, or are cancelled by R34. On TTL the partial fill is kept: the close returns a mix, and the journal says "Filled 60%".
- **Fees** are collected at close. A separate `collectFees` is used only for orders resting longer than ⟨Q3⟩/2 with fees above a dust threshold, which in practice is rare.

### 2.3 Gas budgeting

- Per-order check R32, plus a **per-Farmhand daily gas budget** in USD.
- When the budget is spent: hold `operator-gas-low`, which reuses the existing hold code. Exits are always funded first: the runner reserves gas for closing every open order before it opens a new one.
- Gas is measured from receipts, including the L1 data fee on Base, and journalled as "paid by Frog Farm", as today.

### 2.4 When the runner is down: unwatched exposure and the keeper

- **What an un-fill costs.** A crossed order that is not withdrawn and then re-crossed returns **the original deposit plus fees**. Liquidity is constant and the amounts depend only on the price. So the failure mode is **"the trade didn't happen"**, not a loss of principal against holding the deposit. What is lost is the intended position, and with it the strategy's timing.
- **Unwatched exposure U** = the sum of mint-time notional of a Farmhand's open orders while its runner's monitor heartbeat is older than H (default 2 × the block poll, at least 60 s). Bounds:
  1. U ≤ `maxOpenUsd` per grant (on-chain).
  2. The duration of any order is ≤ `maxPositionAge` (on-chain), after which anyone can unwind it.
  3. While the keeper is up, a crossed order stays unwithdrawn for at most K s plus one block.
  4. R36: no new order while the keeper is down. If both are down, the worst case is one cap's worth of orders that may fill and then un-fill, for at most `maxPositionAge`.
- **Keeper fallback.** A small separate service, on a different host from the runner (for example next to the indexer):
  - It uses its **own EOA with no vault permissions**. It never holds the operator key, so its compromise moves nothing.
  - Every K s (default 30) it lists open positions from the indexer, verifies each on-chain with `positionStatus`, sends `closeCrossed` for crossed ones and `unwind` for eligible ones, and signs a heartbeat that the runner reads (R36).
  - **Later option:** Chainlink Automation or Gelato calling the same permissionless functions.
- **Restart.** Rebuild open orders from `PositionOpened` events minus `PositionClosed`, classify them, close crossed orders immediately, apply R33 and R34, then resume. If the indexer is unreachable: WAITING, but crossed orders are still closed from direct chain reads.

### 2.5 Signed report kinds (typed fields only)

These are new EIP-712 `kind` strings under the existing `FarmhandReport` envelope (unchanged). Each payload is a versioned schema in `schemas/reports/payloads/`, with integers as decimal strings (prices E8, USD E6, ratios bps) and **no free text**. Like `execution-context`, the reports are **non-authoritative**: each must name a `txHash`. The indexer shows a report only beside the matching on-chain event from that transaction, with the same vault, grant and operator. Amounts are displayed only from the chain.

| Kind | Payload fields |
|---|---|
| `order-placed` (`order-placed.v1`) | `txHash`, `positionId`, `decisionSequence`, `side` (buy\|sell), `venue` (uniswap-v3\|uniswap-v4), `poolId`, `feePips`, `tickLower`, `tickUpper`, `bandLowE8`, `bandHighE8` (quote per asset), `anchor` {`src` (chainlink\|ref\|pool), `priceE8`}, `oracle` {`feed`, `roundId`, `priceE8`}, `ref` {`priceE8`, `ageS`}, `poolGapBps`, `nearOffsetBps`, `widthBps`, `amountIn`, `notionalE6`, `ttlS`, `cancelAt`, `gasEstE6`, `paramsHash`, `rules[]` (R30–R37 rows as in `assessment.rules`) |
| `order-filled` (`order-filled.v1`) | `txHash` (the close), `positionId`, `fillBps`, `crossedAtBlock`, `detectedAtBlock`, `closedAtBlock`, `latencyS`, `closedBy` (operator\|keeper\|anyone\|owner), `avgFillE8`, `recrossed` (bool), `slaMet` (bool) |
| `order-cancelled` (`order-cancelled.v1`) | `txHash`, `positionId`, `reason` (ttl\|rule-block\|guard\|parked\|revoked\|expired\|keeper-unwind\|owner\|restart), `decidedBy` (rule or guard id), `fillBps`, `closedBy` |
| `fees-collected` (`fees-collected.v1`) | `txHash`, `positionId`, `assetFees`, `quoteFees`, `feesE6` (advisory), `during` (close\|collect) |

Supporting changes:
- **Hold codes** added to the `hold.v2` enum and the catalog: `order-resting`, `pool-off-oracle`, `order-too-small`, `keeper-down`.
- **`decision.v2`** gains `execution {mode: swap|range, positionId?}`.
- **Indexer:**
  - index the `PositionGrantCreated`, `PositionOpened`, `FeesCollected` and `PositionClosed` events;
  - add a `positions` table and the per-grant P&L split (§1.7) at `/v1/pnl`;
  - add order state derived from pool ticks for the UI;
  - generalise the operator check to `grantOperator`.

All four payloads stay under 2 KB, well inside the 8192 B cap. The payload CI test is extended to cover them.

---

## 3. Chains

### 3.1 Base mainnet (first)

| Item | Detail |
|---|---|
| v3 | NPM `0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1` (checked: `factory()` = `0x3312…FdfD`, which matches `chains.json`). Pools (checked at block 65,897,501): WETH/USDC 0.05% `0xd0b5…F224` (tick spacing 10, about $0.64M USDC), WETH/USDC 0.3% `0x6c56…1372` (spacing 60, about $15.8M USDC), cbBTC/USDC 0.05% `0xfBB6…43ef` (about $0.72M USDC), cbBTC/USDC 0.3% `0xeC55…c27D` (about $1.1M USDC). The 0.05% pools allow 10-tick (about 0.1%) bands. Which tier is better is Q7. |
| v4 | PoolManager `0x4985…2b2b`, PosM `0x7c5f…9bdc`, StateView `0xa3c0…7a71`, Permit2 `0x0000…78BA3` (docs + checked). The deep v4 ETH/USDC liquidity uses **native ETH**, which our v4 code rejects, as the v4 swap adapter does. **Owner decision: v4 hookless pools are in v1, including native-ETH pools**, so native-ETH support is part of v1 scope and review. |
| Tokens and feeds | WETH, cbBTC (`0xcbB7…33Bf`, 8 decimals, checked), USDC. ETH/USD, cbBTC/USD and BTC/USD feeds as in §1.10. Use **cbBTC/USD** for cbBTC (it prices the wrapper), with BTC/USD and REF as cross-checks in R7. |
| Tokenized stocks (NVDAc and others, Coinbase B20) | Only after Blue Chip's blockers clear (strategies §5). The v3 NVDAc/USDC 0.3% pool is usable. **The v4 stock pools use the DynamicFee hook, whose owner can change fees; the grant rejects them by default.** Feeds are 24/5, and the pool trades 24/7. Orders must be **pulled outside US market hours** (R37): weekend and overnight pool moves and Monday gaps fill resting orders at exactly the wrong time (adverse selection). On-chain backstop: `maxPositionAge` ≤ one session, so a keeper can unwind. Issuer controls (pause, freeze, multiplier changes) can block an exit transfer; the oracle-registry gate (S4) is a hold for new orders, and the owner keeps `ownerExecute`. |

### 3.2 Hedera

- There is **no Uniswap on Hedera.** **SaucerSwap V2** is a Uniswap v3 fork for concentrated liquidity.
  - **Mainnet:** NonfungiblePositionManager `0.0.4053945`, LP NFT `0.0.4054027`, factory `0.0.3946833`, router `0.0.3949434`.
  - **A testnet exists:** factory `0.0.1197038`, NonfungiblePositionManager `0.0.1308184`, LP NFT `0.0.1310436`, router `0.0.1414040`, QuoterV2 `0.0.1390002`.

  The docs list Hedera IDs only. EVM addresses come from the mirror node or HashScan.
- **Differences that matter for a vault driver** (from the SaucerSwap docs):
  - `mint` is payable and needs an **HBAR mint fee**;
  - the recipient must be **associated with the LP NFT token** first, which the vault would do through `ownerExecute`;
  - the params carry a `deadline`;
  - `burn` needs an HTS NFT allowance to the manager;
  - HBAR pools use WHBAR.

  This would be a third driver and a new vault version.
- **Blockers:**
  - Our Hedera testnet demo tokens are plain ERC20 contracts, not HTS tokens. Whether SaucerSwap V2 pools accept non-HTS tokens is **unverified**, and I would assume not.
  - Hedera mainnet has no Chainlink feeds configured yet (`chains.json`).
  - **Recommendation:** defer Hedera range orders. Keep Hedera on swaps through the OracleSwapAdapter.

### 3.3 Testnet demo plan: Base Sepolia (mechanics only, honestly labelled)

Base Sepolia v3 (docs): factory `0x4752…aD24` (matches `chains.json`), NPM `0x27F971cb582BF9E50F397e4d29a5C7A34f11faA2`, SwapRouter02 `0x94cC…2bc4`. v4 (docs): PoolManager `0x05E7…3408`, PosM `0x4b2c…ca80`, which is optional for a later v4 demo.

1. **Tokens.** Deploy `DemoToken` tUSDC (6 decimals) and tWETH (18 decimals). Whitelist them with Base Sepolia ETH/USD `0x4aDC…7cb1` and USDC/USD `0xd30e…5165`. Verify both heartbeats first; they are listed as unverified in `chains.json`.
2. **Pool.** Create a v3 tWETH/tUSDC 0.05% pool with `createAndInitializePoolIfNecessary`, at the sqrtPrice computed from Chainlink ETH/USD. This uses the same `oracleTick` code path as the vault.
3. **Background liquidity.** A wide band (about ±20%) owned by a Frog Farm demo wallet, not the vault, so takers have depth.
4. **Scripted taker ("mirror bot").** A separate key that every minute swaps the pool toward the current Chainlink ETH/USD price through SwapRouter02. It also has a `sweep --through <band>` command that moves the price through an order on demand, then back.
5. **Vault v2** through the factory, with the sequencer feed set to `address(0)`. A position grant on the demo pool. Weathervane in range mode with tiny sizes. The keeper is running.
6. **Scenes:**
   - placed → filled by real ETH movement through the mirror bot → withdrawn;
   - a forced cross with the runner stopped → the keeper's `closeCrossed`;
   - an un-fill (runner and keeper paused, sweep there and back) → "deposit back plus fees";
   - TTL cancel;
   - revoke → `unwind`;
   - owner close with the feed warped stale (on anvil only).
7. **Label everywhere:** "Demo pool created and priced by Frog Farm. Trades in it come from our own script, which follows the Chainlink ETH price. Fees are paid by our script. This shows how range orders work, not what they would earn."

This also fixes the Base Sepolia problem noted in strategies §2, where every buy failed the floor because the existing pools are not priced at the oracle.

---

## 4. UX and explainability

**One-sentence permit wording** (the contract terms rendered from `getPositionGrant`; numbers are illustrative placeholders):
> "Weathervane may keep up to **$50 of your USDC** posted as **buy orders** in the Uniswap WETH/USDC 0.05% pool, only **between 0.2% and 3% below the Chainlink ETH price** and **no wider than 1%**, spending at most **$500 in total** until **18 Dec**. Orders and everything they earn stay in your vault, anyone may collect a filled order into your vault, any order older than **24 hours** can be cancelled by anyone, and you can cancel all of them at any time."

**Card line (habit, not limit):** "Instead of buying at the market price, it posts a small buy order just below the price and earns the trading fee if the price dips through it. It may not fill. A filled order is collected within a few minutes."

**Journal entries** (catalog sentences from typed fields; the "Chain says" figures come from events):
- **Placed** · 12:05 — "Placed a buy order for 50 USDC between $2,950 and $3,000 (0.3–1.9% below the Chainlink price $3,007). It cancels itself after 24 h if it hasn't filled."
- **Partly filled** · 15:40 — "The price is inside your order: 60% filled so far (bought 0.0100 ETH at about $2,988)."
- **Filled and collected** · 16:02 — "Filled: bought 0.0168 ETH for 50 USDC at an average of $2,975, 1.1% below the price when placed. Earned $0.04 in fees. Collected into your vault 1 block after the price passed the order."
- **Cancelled (TTL)** — "Cancelled after 24 h: filled 60%. Bought 0.0100 ETH for 30 USDC; 20 USDC is back in your vault. Earned $0.04 in fees."
- **Cancelled (rule)** — "Cancelled the resting buy order: rule R2 blocks buys in stormy markets. Nothing had filled; your 50 USDC is back."
- **Un-filled** — "The price passed through your order and came back before it could be collected. It un-filled: your 50 USDC is back, plus $0.06 in fees. No purchase was made." The card counts these.
- **Collected by the keeper** — "Your Farmhand was offline. Frog Farm's keeper collected the filled order into your vault (it can't do anything else)."
- **Waiting** — "Held instead of placing an order: the Uniswap price is 0.8% away from Chainlink (limit 0.3%)." (R31)

**Status states** (one pill each, with a fill bar for IN_BAND):

| State | Pill | Meaning |
|---|---|---|
| RESTING | Waiting for price | not reached; still fully in the deposit token |
| IN_BAND | Filling · 60% | the price is inside the band |
| CROSSED | Filled · collecting | fully converted, close pending (shows the SLA timer) |
| FILLED | Filled | collected into the vault |
| PARTIAL | Partly filled | closed at TTL or by a rule, with the fill fraction |
| CANCELLED | Cancelled | closed unfilled |
| REVERSED | Un-filled | crossed and came back before collection |
| UNWOUND | Collected by keeper | closed by the permissionless keeper (crossed, expired or revoked) |
| OWNER_CLOSED | Closed by you | the owner's close or transfer |
| FAILED | Couldn't place | the tx reverted (the reason code is shown) |

**P&L split** (Harvest ledger, layer 2, per order and per permit, all from the chain):
- **Fees earned:** "+$0.04 (paid to you by traders)".
- **Price effect:** "−$0.31 (ETH fell after your order filled)".
- **vs just holding your USDC:** "−$0.27".
- **vs buying at the market when placed:** "+$0.55 (bought 1.1% cheaper)". This is the honest test of whether orders beat swaps.
- **Gas:** "$0.01, paid by Frog Farm".

Layer 1 keeps the existing headline (result since hire and the timing result). Rules for these figures:
- The order lines never claim an "edge" until Q9 and the out-of-sample run exist.
- "Earned fees" is never annualised.
- Fewer than 5 closed orders → "Too few orders to judge yet."

---

## 5. Safety review (ranked)

| # | Risk | Severity | Mitigations |
|---|---|---|---|
| 1 | **Not withdrawn after a full cross**, so it un-fills (runner down, RPC lag, gas spike). The strategy's intended position silently doesn't happen. | High (frequency), low (principal) | Anyone can call `closeCrossed`; a key-less keeper on a separate host; the R36 no-post rule while the keeper is down; on-chain `maxPositionAge`; SLA N ⟨Q6⟩ with alerts; an un-fill returns deposit + fees (journalled honestly as "no purchase"). |
| 2 | **Adverse selection:** orders fill when informed flow moves the price, so buy fills are followed by further falls. Orders can underperform market orders despite fees. | High (economic) | Q9 go/no-go per Farmhand before any launch; R34 cancels on stormy, news or guard states; wider `d_near` in bad weather (Q1); the "vs market order" line shown openly; swap stays the default mode (D5). |
| 3 | **v4 hooks:** value extraction through return deltas, trapping liquidity through remove hooks, owner-controlled dynamic fees, re-entry. | High if allowed | Default `hooks == 0` and static fee; the forbidden-flag mask on-chain with no override; allowlist only for others; `nonReentrant` on all paths; P12/P13 tests with mined malicious hooks. |
| 4 | **Placement at a manipulated or misread price** (sandwich, wrong token orientation or decimals in the oracle tick, a lagging oracle). | High if wrong | One-sided deposit enforced three ways (other-token max 0, tick check, balance delta); band anchored to Chainlink; Y gate; `minOffset ≥ Y`; differential fuzz of `oracleTick` across decimals and orientations; fork tests on both WETH (token0) and cbBTC (token1) pools. A sign error would make mints revert rather than misplace, because of the one-sided check. |
| 5 | **Custody leak:** NFT approval, Permit2 residue, v4 subscriber, EIP-1271 permit path. | High if present | No approvals by construction (option C); post-checks P1/P2 on every call; no 1271 (P15); no `subscribe`; the owner is the only one who can move NFTs. |
| 6 | **Exit blocked** (stale oracle, sequencer down, paused stock token, disabled venue). | Medium | Exits never read the oracle (P7); the owner can always close or `ownerExecute`; R37 pulls stock orders before the close; residual risk: an issuer freeze on a B20 token, which also affects plain holdings. |
| 7 | **Churn and gas:** many small orders cost more in gas than they earn. | Medium | R32 gas cap ⟨Q8⟩ and minimum size; the cumulative budget is not refunded (D4); opens are rate-limited; one order per side; a daily gas budget with exits funded first. |
| 8 | **Accounting mismatch:** the Book and P&L omit open orders, and the strategy's exposure rules ignore resting orders. | Medium | Book v2 marks open orders; R35 share-if-filled; the indexer's P&L recomputed in the browser from events. |
| 9 | **Bigger vault, bigger audit surface,** on the v2 vault that also gets park and cost caps. | Medium | A separate `FrogPositions` module and libraries; feature flag off; external review before mainnet caps above a small amount; DeepSeek PR reviews per `AGENTS.md`; v3 first, v4 later. |
| 10 | **Fee-on-transfer, rebasing or odd tokens.** | Low | Tokens are owner-whitelisted with feeds; pools reject fee-on-transfer (v3 `M0`/`M1`, v4 `CurrencyNotSettled`); P3/P9 checks; tests. |
| 11 | **Combined swap + order budgets** give a bigger worst case than the owner expects. | Low | The permit card shows the summed worst case; the runner splits one strategy budget across modes. |

---

## 6. Effort and sequencing

Engineer-days, using the lanes of the decision-model spec: **C** = Claude (contracts and Go), **X** = Codex (schemas, indexer, TS twins, second-pass contract tests), **G** = Gemini (UI), **O** = owner. Reviews by DeepSeek per `private/AGENTS.md` run in parallel and are not counted.

| # | Work | Who | Days |
|---|---|---|---|
| 1 | Quant study → fill §0; go/no-go per Farmhand (Q9) | quant agent (running) | — |
| 2 | `FrogPositions` module: grants, open, close, collect, `closeCrossed`, `unwind`, `reconcile`, accounting, events | C | 4 |
| 3 | `PositionPolicy`: oracle tick, band rules, orientation; differential fuzz vectors | C (+X vectors) | 1.5 |
| 4 | `UniV3Driver` (NPM) | C | 1.5 |
| 5 | `UniV4Driver` (PosM, Permit2, hook mask, subscriber check) | C | 2.5 |
| 6 | Unit, invariant and adversarial tests (mined hooks, fee-on-transfer pools, re-entrancy) | C + X | 4.5 |
| 7 | Base fork tests (v3 WETH and cbBTC, v4 own pool, stock hook rejection) | X | 2 |
| 8 | Size and gas tuning, review fixes | C | 1.5 |
| 9 | Runner: execution mode, R30–R37, planner, order state machine, monitor, SLA, gas budget, restart | C | 5 |
| 10 | Keeper service + heartbeat | C | 1.5 |
| 11 | Shadow mode for orders ("would have placed", fills simulated from pool tick history) | C | 1.5 |
| 12 | Schemas: four report kinds, hold codes, `decision.v2.execution`; vectors; payload CI | X | 1.5 |
| 13 | Indexer: position events, `grantKind`/`grantOperator`, positions table, P&L split, order state | X | 3 |
| 14 | UI: permit card and preview, order pills, journal entries, P&L split, owner "cancel all orders" | G | 4 |
| 15 | Base Sepolia demo: tokens, pool, seeding, mirror bot, runbook | C | 1.5 |
| 16 | `design.md` guardrails section (required before the flag is enabled) | C | 0.5 |
| | **Total** | | **≈ 37** (v3-only MVP without item 5 and the v4 parts of 6/7: **≈ 32**) |

**Calendar:** about 2.5–3 weeks with the three lanes in parallel, plus the wall-clock time for shadow mode and an external review.

**Sequencing (after the swap-based launch):**
1. **Now:** the swap-based launch continues unchanged (Hopper, Balancer and Weathervane Phase A on Hedera testnet). Range orders take no time from it.
2. **Quant study lands** → fill §0 → owner decisions D1–D6.
3. **Contracts, v3 only** (items 2–4, 6–8) and the Base Sepolia demo (15).
4. **Runner, indexer and UI** (9–14). Order **shadow mode** on Base mainnet data for at least 2 weeks, compared against swap mode on the same decisions.
5. **Base mainnet vault v2** (with park, flip spacing and cost cap) **including the position module, with the flag off.** Weathervane range mode with tiny caps on WETH/USDC v3, after Q9 passes and an external review.
6. cbBTC/USDC; then hookless v4 (item 5); Balancer range mode only if Q9 supports it.
7. Stocks only after Blue Chip's blockers clear, with R37. Hedera and SaucerSwap only if the owner asks (a third driver and HTS token work).

If the Base mainnet v2 vault must ship before step 3 is reviewed, ship it without the module and accept one migration later (D1).

---

## 7. Decisions for the owner

1. **Architecture: FrogVault v2 with built-in Uniswap drivers**, rather than a pluggable LP adapter or a separate sub-vault, shipped in the Base mainnet v2 vault behind an off-by-default flag. *Recommended: yes.* It is the only option where no contract other than the vault ever holds power over the position. If the mainnet v2 vault can't wait for the module's review, ship without it and accept one vault migration.
2. **DECIDED by the owner: v1 covers Uniswap v3 AND v4 on Base. v4 is limited to hookless, static-fee pools, native ETH included.** Pairs: WETH or ETH/USDC and cbBTC/USDC, one order per side. Stocks wait for Blue Chip. Hedera and SaucerSwap are deferred. *Recommended: yes.*
3. **Exits favour liveness over price checks.** No oracle or pool-price gate on withdrawal (a deliberate change from the brief, with the reasoning in §1.4). Anyone may collect a fully filled order, or unwind an order after its time limit or after the permit ends, always into the vault. *Recommended: yes.* The alternative (the brief's literal rule, which gates exits on the pool being within Y of the oracle) can trap a filled order exactly when it most needs collecting.
4. **Budget semantics:** spend = the oracle value of each order at placement, **cumulative and not refunded** on cancel, plus a separate cap on what is posted at once. The total budget is k ⟨Q10⟩ × the open cap. *Recommended: yes.* It bounds churn without trusting the runner.
5. **Who gets range mode and when:** Weathervane only, opt-in as "patient orders". Swap stays the default. It is enabled only after the quant study's go (Q9) and at least 2 weeks of order shadow mode. Hopper never. *Recommended: yes.*
6. **Keeper:** Frog Farm runs a permissionless keeper with no vault permissions on a separate host, and runners refuse to post orders while it is down (R36). *Recommended: yes.* Hosted automation (Chainlink Automation or Gelato) can be revisited later.

---

## Sources

Checked by fetching on 2026-12-04:
- Uniswap, Range orders (concept): https://docs.uniswap.org/concepts/protocol/range-orders (now served at developers.uniswap.org). Quoted: the order is "unfilled if the spot price crosses the given range and then reverses to recross in the opposite direction", and you must "manually remove your liquidity when the order has been filled".
- Uniswap v3 Base deployments (NPM, factory, SwapRouter02, Permit2; Base and Base Sepolia): https://docs.uniswap.org/contracts/v3/reference/deployments/base-deployments
- Uniswap v4 deployments (PoolManager, PositionManager, StateView, Permit2; Base and Base Sepolia): https://docs.uniswap.org/contracts/v4/deployments
- Uniswap v4 PositionManager guide (`modifyLiquidities`; `MINT_POSITION`, `SETTLE_PAIR`, `DECREASE_LIQUIDITY`, `BURN_POSITION`, `TAKE_PAIR`; fees collected by "DECREASE_LIQUIDITY with zero liquidity"): https://docs.uniswap.org/contracts/v4/guides/position-manager
- Uniswap v4 hooks concept (permission flags encoded in the hook address): https://docs.uniswap.org/contracts/v4/concepts/hooks
- Uniswap v3 managing liquidity guides (mint, decrease, collect): https://developers.uniswap.org/docs/protocols/v3/guides/managing-liquidity/getting-started
- v4 mint flow through Permit2 (two-step approval): https://docs.uniswap.org/contracts/v4/quickstart/manage-liquidity/mint-position ; OpenZeppelin v4 periphery audit: https://www.openzeppelin.com/news/uniswap-v4-periphery-and-universal-router-audit
- SaucerSwap contract IDs (mainnet and testnet): https://docs.saucerswap.finance/developers/contracts
- SaucerSwap V2 new position (payable mint fee, LP NFT association, `deadline`): https://docs.saucerswap.finance/developers/v2/liquidity/new-liquidity-position
- SaucerSwap V2 decreasing liquidity and collect (multicall, burn needs an NFT allowance): https://docs.saucerswap.finance/developers/v2/liquidity/decreasing-liquidity ; fees: https://docs.saucerswap.finance/developers/v2/liquidity/claiming-fees

Standard references, not re-fetched for this spec:
- v3 NonfungiblePositionManager reference: https://docs.uniswap.org/contracts/v3/reference/periphery/NonfungiblePositionManager
- v4 PositionManager reference: https://docs.uniswap.org/contracts/v4/reference/periphery/PositionManager
- Permit2: https://docs.uniswap.org/contracts/permit2/overview
- v3 whitepaper (liquidity math, one-sided ranges): https://app.uniswap.org/whitepaper-v3.pdf
- v3-periphery `LiquidityAmounts` / `PositionValue`: https://github.com/Uniswap/v3-periphery/tree/main/contracts/libraries
- Chainlink L2 sequencer uptime feeds: https://docs.chain.link/data-feeds/l2-sequencer-feeds

Repo and chain facts: hook flag values come from the vendored `contracts/lib/v4-core/src/libraries/Hooks.sol` and `LPFeeLibrary.sol`. Pool, token, feed and PosM wiring were read with `cast call` on Base mainnet (block 65,897,501).
