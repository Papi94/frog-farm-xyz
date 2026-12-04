// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FrogVault} from "../FrogVault.sol";
import {IFrogPositions} from "../interfaces/IFrogPositions.sol";
import {IPositionDriver, PoolKey} from "../interfaces/IPositionDriver.sol";
import {PriceFloor} from "../libraries/PriceFloor.sol";
import {PositionMath} from "../libraries/PositionMath.sol";

/// @title PositionLogic
/// @notice Range-order logic for FrogVault v2, deployed once and linked into the vault.
/// @dev Every function is external and runs by DELEGATECALL in the vault's context, on storage the vault passes in,
/// so `address(this)` is the vault and `msg.sender` is the vault's caller. The vault checks who may call; this library
/// checks everything else. Keeping it out of the vault's bytecode keeps the vault under the contract size limit.
library PositionLogic {
    uint16 internal constant BPS = 10_000;
    /// @notice Token-config key for native ETH, which pools denote by `address(0)`.
    address internal constant NATIVE_CURRENCY = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;
    uint16 internal constant MAX_OFFSET_BPS = 2_500;
    uint16 internal constant MAX_WIDTH_BPS = 2_000;
    uint16 internal constant MAX_POOL_DEVIATION_BPS = 500;
    uint8 internal constant MAX_OPEN_POSITIONS = 8;
    /// @dev Largest static LP fee in pips. The v4 dynamic-fee flag (0x800000) is above it, so it is rejected too.
    uint24 internal constant MAX_STATIC_FEE = 1_000_000;

    struct PositionGrant {
        IFrogPositions.PositionGrantParams terms;
        bytes32 poolId;
        bool assetIsToken0;
        uint8 openCount;
        uint128 spentUsdE6;
        uint128 openUsdE6;
    }

    /// @notice All range-order state, held in one vault storage struct.
    struct Store {
        mapping(IFrogPositions.Venue venue => bool) venueEnabled;
        mapping(uint256 grantId => PositionGrant) grants;
        mapping(uint256 positionId => IFrogPositions.Position) positions;
        uint256 positionCount;
        uint256[] openIds;
        mapping(uint256 positionId => uint256 indexPlusOne) openIndex;
    }

    /// @notice Immutable vault settings the library needs.
    struct Env {
        address sequencerUptimeFeed;
        address v3Driver;
        address v4Driver;
    }

    /// @dev Prices and ticks read for one open.
    struct Placement {
        PoolKey key;
        address driver;
        bool depositIsToken0;
        int24 oracleTick;
        int24 poolTick;
        uint256 depositPrice;
        uint8 depositFeedDecimals;
        uint8 depositDecimals;
        int24 tickLower;
        int24 tickUpper;
        uint256 tokenId;
        uint128 liquidity;
        uint256 charged;
        uint256 valueUsdE6;
    }

    /// @dev Pre-call reading for an exit: live liquidity, principal at the current price, and the pool tick.
    struct Exit {
        uint128 liquidity;
        uint256 min0;
        uint256 min1;
        int24 poolTick;
    }

    // ---------------------------------------------------------------------
    // Grants
    // ---------------------------------------------------------------------

    /// @notice Validates and stores a position grant under `grantId`, including its swap-grant record.
    /// @dev The swap-grant record has no adapter, so `execute` always reverts for it, and shares revocation, expiry
    /// and the rate window with `revoke` and `executionsRemaining`.
    function createGrant(
        Store storage s,
        mapping(uint256 => FrogVault.Grant) storage grants,
        mapping(address => FrogVault.TokenConfig) storage tokens,
        Env memory env,
        uint256 grantId,
        IFrogPositions.PositionGrantParams calldata p
    ) external {
        if (p.operator == address(0)) revert FrogVault.ZeroAddress();
        if (
            p.expiry <= block.timestamp || p.maxOpensPerWindow == 0 || p.windowSeconds == 0 || p.maxOpenPositions == 0
                || p.maxOpenPositions > MAX_OPEN_POSITIONS || p.maxPositionAge == 0 || p.maxOpenUsdE6 == 0
                || p.maxOpenUsdE6 > p.totalBudgetUsdE6 || p.minOffsetBps < p.maxPoolDeviationBps
                || p.minOffsetBps >= p.maxOffsetBps || p.maxOffsetBps > MAX_OFFSET_BPS || p.maxWidthBps > MAX_WIDTH_BPS
                || p.maxPoolDeviationBps > MAX_POOL_DEVIATION_BPS
        ) revert IFrogPositions.InvalidPositionGrant();

        IFrogPositions.PoolRef calldata pool = p.pool;
        IPositionDriver d = driver(env, pool.venue);
        if (!s.venueEnabled[pool.venue]) revert IFrogPositions.VenueNotEnabled(uint8(pool.venue));
        if (pool.hooks != address(0)) revert IFrogPositions.HooksNotAllowed();
        if (
            pool.token0 >= pool.token1 || pool.fee > MAX_STATIC_FEE || pool.tickSpacing <= 0
                || (p.asset != pool.token0 && p.asset != pool.token1)
        ) revert IFrogPositions.InvalidPool();
        if (int256(pool.tickSpacing) > int256(uint256(p.maxWidthBps))) revert IFrogPositions.InvalidPositionGrant();
        _requireOracleChecked(tokens, pool.token0);
        _requireOracleChecked(tokens, pool.token1);
        bytes32 poolId = d.validatePool(PoolKey(pool.token0, pool.token1, pool.fee, pool.tickSpacing, pool.hooks));

        grants[grantId] = FrogVault.Grant({
            operator: p.operator,
            adapter: address(0),
            tokenIn: address(0),
            tokenOut: address(0),
            maxAmountPerTrade: 0,
            totalBudget: 0,
            spent: 0,
            expiry: p.expiry,
            revoked: false,
            maxExecutionsPerWindow: p.maxOpensPerWindow,
            windowSeconds: p.windowSeconds,
            windowStart: 0,
            executionsInWindow: 0
        });
        PositionGrant storage pg = s.grants[grantId];
        pg.terms = p;
        pg.poolId = poolId;
        pg.assetIsToken0 = p.asset == pool.token0;

        _emitGrantCreated(grantId, pg);
        emit FrogVault.GrantRateLimitSet(grantId, p.maxOpensPerWindow, p.windowSeconds);
    }

    /// @dev Emits `PositionGrantCreated`. The event has more fields than the legacy code generator can keep on the
    /// stack, so its data is encoded in two halves. Every non-indexed field is a static type, so the concatenation is
    /// byte-for-byte the standard ABI encoding of the declared event.
    function _emitGrantCreated(uint256 grantId, PositionGrant storage pg) private {
        IFrogPositions.PositionGrantParams storage t = pg.terms;
        bytes memory data = bytes.concat(
            abi.encode(
                uint8(t.pool.venue),
                t.asset,
                pg.assetIsToken0 ? t.pool.token1 : t.pool.token0,
                uint8(t.side),
                t.maxOpenUsdE6,
                t.totalBudgetUsdE6,
                t.expiry
            ),
            abi.encode(
                t.minOffsetBps,
                t.maxOffsetBps,
                t.maxWidthBps,
                t.maxPoolDeviationBps,
                t.maxPositionAge,
                t.maxOpenPositions
            )
        );
        bytes32 topic0 = IFrogPositions.PositionGrantCreated.selector;
        bytes32 operatorTopic = bytes32(uint256(uint160(t.operator)));
        bytes32 poolTopic = pg.poolId;
        assembly ("memory-safe") {
            log4(add(data, 0x20), mload(data), topic0, grantId, operatorTopic, poolTopic)
        }
    }

    // ---------------------------------------------------------------------
    // Open
    // ---------------------------------------------------------------------

    /// @notice Opens a one-sided position for the grant's operator. See `FrogPositions.openPosition`.
    function open(
        Store storage s,
        mapping(uint256 => FrogVault.Grant) storage grants,
        mapping(address => FrogVault.TokenConfig) storage tokens,
        Env memory env,
        uint256 grantId,
        int24 tickLower,
        int24 tickUpper,
        uint256 amountIn,
        uint256 deadline
    ) external returns (uint256 positionId) {
        PositionGrant storage pg = s.grants[grantId];
        FrogVault.Grant storage g = grants[grantId];
        if (pg.terms.operator == address(0)) revert IFrogPositions.UnknownPositionGrant(grantId);
        if (msg.sender != g.operator) revert FrogVault.NotOperator();
        if (g.revoked) revert FrogVault.GrantRevokedError(grantId);
        if (block.timestamp > g.expiry) revert FrogVault.GrantExpired(grantId);
        if (block.timestamp > deadline) revert FrogVault.DeadlinePassed();
        if (!s.venueEnabled[pg.terms.pool.venue]) revert IFrogPositions.VenueNotEnabled(uint8(pg.terms.pool.venue));
        if (amountIn == 0) revert FrogVault.ZeroAmount();
        _consumeOpen(g);
        if (pg.openCount >= pg.terms.maxOpenPositions) revert IFrogPositions.TooManyOpenPositions();

        Placement memory pl = _checkPlacement(pg, tokens, env, tickLower, tickUpper);
        _mintChecked(pg, pl, amountIn, deadline);
        _charge(pg, pl);
        positionId = _record(s, grantId, pl);
    }

    /// @dev Values the deposit at the oracle price with no spread and charges it to the open cap and the budget.
    function _charge(PositionGrant storage pg, Placement memory pl) private {
        uint256 valueUsdE6 = Math.mulDiv(
            pl.charged,
            pl.depositPrice * 1e6,
            10 ** (uint256(pl.depositDecimals) + pl.depositFeedDecimals),
            Math.Rounding.Ceil
        );
        if (pg.openUsdE6 + valueUsdE6 > pg.terms.maxOpenUsdE6) revert IFrogPositions.OpenCapExceeded();
        if (pg.spentUsdE6 + valueUsdE6 > pg.terms.totalBudgetUsdE6) revert IFrogPositions.PositionBudgetExceeded();
        pg.openUsdE6 += uint128(valueUsdE6);
        pg.spentUsdE6 += uint128(valueUsdE6);
        ++pg.openCount;
        pl.valueUsdE6 = valueUsdE6;
    }

    function _record(Store storage s, uint256 grantId, Placement memory pl) private returns (uint256 positionId) {
        PositionGrant storage pg = s.grants[grantId];
        positionId = ++s.positionCount;
        s.positions[positionId] = IFrogPositions.Position({
            grantId: grantId,
            venue: pg.terms.pool.venue,
            tokenId: pl.tokenId,
            tickLower: pl.tickLower,
            tickUpper: pl.tickUpper,
            liquidity: pl.liquidity,
            side: pg.terms.side,
            amountIn: pl.charged,
            valueUsdE6: pl.valueUsdE6,
            openedAt: uint64(block.timestamp),
            state: IFrogPositions.PositionState.Open
        });
        s.openIds.push(positionId);
        s.openIndex[positionId] = s.openIds.length;
        emit IFrogPositions.PositionOpened(
            grantId,
            positionId,
            msg.sender,
            pl.tokenId,
            uint8(pg.terms.side),
            pl.tickLower,
            pl.tickUpper,
            pl.liquidity,
            pl.depositIsToken0 ? pl.key.token0 : pl.key.token1,
            pl.charged,
            pl.valueUsdE6,
            pl.oracleTick,
            pl.poolTick
        );
    }

    /// @dev Counts one open against the grant's fixed window, with the same rule as swap executions: a window starts
    /// at the first open after the previous window ends, so up to twice the limit can land around a boundary.
    function _consumeOpen(FrogVault.Grant storage g) private {
        if (block.timestamp >= uint256(g.windowStart) + g.windowSeconds) {
            g.windowStart = uint64(block.timestamp);
            g.executionsInWindow = 0;
        }
        if (g.executionsInWindow >= g.maxExecutionsPerWindow) {
            revert FrogVault.RateLimited(uint256(g.windowStart) + g.windowSeconds);
        }
        ++g.executionsInWindow;
    }

    function _checkPlacement(
        PositionGrant storage pg,
        mapping(address => FrogVault.TokenConfig) storage tokens,
        Env memory env,
        int24 tickLower,
        int24 tickUpper
    ) private view returns (Placement memory pl) {
        IFrogPositions.PositionGrantParams storage t = pg.terms;
        pl.key = _key(t.pool);
        pl.driver = address(driver(env, t.pool.venue));
        pl.depositIsToken0 = _depositIsToken0(pg);
        pl.tickLower = tickLower;
        pl.tickUpper = tickUpper;
        (pl.oracleTick, pl.depositPrice, pl.depositFeedDecimals, pl.depositDecimals) =
            _oracleTick(tokens, env, t.pool.token0, t.pool.token1, pl.depositIsToken0);
        (, pl.poolTick) = IPositionDriver(pl.driver).poolPrice(pl.key);

        uint256 gap = pl.poolTick >= pl.oracleTick
            ? uint256(int256(pl.poolTick) - pl.oracleTick)
            : uint256(int256(pl.oracleTick) - pl.poolTick);
        if (gap > t.maxPoolDeviationBps) revert IFrogPositions.PoolOracleDeviation(pl.poolTick, pl.oracleTick);

        PositionMath.checkBand(
            PositionMath.Band({
                tickLower: tickLower,
                tickUpper: tickUpper,
                tickSpacing: t.pool.tickSpacing,
                oracleTick: pl.oracleTick,
                assetIsToken0: pg.assetIsToken0,
                buy: t.side == IFrogPositions.Side.Buy,
                minOffset: t.minOffsetBps,
                maxOffset: t.maxOffsetBps,
                maxWidth: t.maxWidthBps
            })
        );

        // The pool must sit on the deposit side of the band, so the position holds only the deposit token.
        if (pl.depositIsToken0 ? pl.poolTick >= tickLower : pl.poolTick < tickUpper) {
            revert IFrogPositions.PoolInRange(pl.poolTick);
        }
    }

    /// @dev Mints through the driver and verifies the deposit three ways: the other token's maximum is zero, the
    /// other token's balance is unchanged, and the deposit matches the liquidity-implied amount. ERC20 deposits must
    /// match within 1 wei. A native-ETH deposit may come out lower, because the v4 driver sweeps any stray ETH left
    /// in the position manager back to the vault. The budget is charged the larger of measured and computed, so a
    /// donation during the call cannot under-count spend.
    function _mintChecked(PositionGrant storage pg, Placement memory pl, uint256 amountIn, uint256 deadline) private {
        address depositToken = pl.depositIsToken0 ? pl.key.token0 : pl.key.token1;
        uint256 spent;
        (pl.tokenId, spent) = _mintMeasured(pl, amountIn, deadline);

        IPositionDriver d = IPositionDriver(pl.driver);
        pl.liquidity = _checkMinted(d, pg.poolId, pl);
        uint256 expected = PositionMath.oneSidedDeposit(pl.tickLower, pl.tickUpper, pl.liquidity, pl.depositIsToken0);
        if (spent > amountIn || spent > expected + 1 || (depositToken != address(0) && spent + 1 < expected)) {
            revert IFrogPositions.DepositMismatch(spent, expected);
        }
        pl.charged = spent > expected ? spent : expected;

        _checkCustody(d, pl.tokenId);
        if (!d.allowancesClear(address(this), depositToken)) revert IFrogPositions.AllowanceResidue(depositToken);
    }

    /// @dev Runs the driver's mint and returns the measured deposit. The other token's balance must not change.
    function _mintMeasured(Placement memory pl, uint256 amountIn, uint256 deadline)
        private
        returns (uint256 tokenId, uint256 spent)
    {
        (address depositToken, address otherToken) =
            pl.depositIsToken0 ? (pl.key.token0, pl.key.token1) : (pl.key.token1, pl.key.token0);
        uint256 depositBefore = _balance(depositToken);
        uint256 otherBefore = _balance(otherToken);
        IPositionDriver.MintParams memory mp = IPositionDriver.MintParams({
            pool: pl.key,
            tickLower: pl.tickLower,
            tickUpper: pl.tickUpper,
            amount0Desired: pl.depositIsToken0 ? amountIn : 0,
            amount1Desired: pl.depositIsToken0 ? 0 : amountIn,
            deadline: deadline
        });
        bytes memory ret = Address.functionDelegateCall(pl.driver, abi.encodeCall(IPositionDriver.mint, (mp)));
        (tokenId,) = abi.decode(ret, (uint256, uint128));

        if (_balance(otherToken) != otherBefore) revert IFrogPositions.OneSidedViolation();
        uint256 depositAfter = _balance(depositToken);
        if (depositAfter > depositBefore) {
            // Only a native-ETH deposit can end higher: the v4 driver sweeps stray ETH held by the position manager
            // back to the vault. The budget is still charged the liquidity-implied amount.
            if (depositToken != address(0)) revert IFrogPositions.OneSidedViolation();
            return (tokenId, 0);
        }
        spent = depositBefore - depositAfter;
    }

    /// @dev The minted position must be in the granted pool with the requested range and non-zero liquidity.
    function _checkMinted(IPositionDriver d, bytes32 poolId, Placement memory pl) private view returns (uint128) {
        (bytes32 id, int24 lower, int24 upper, uint128 l) = d.positionInfo(pl.tokenId);
        if (id != poolId || lower != pl.tickLower || upper != pl.tickUpper || l == 0) {
            revert IFrogPositions.PositionMismatch();
        }
        return l;
    }

    // ---------------------------------------------------------------------
    // Exits: never read the oracle, always pay the vault
    // ---------------------------------------------------------------------

    /// @notice Collects fees, then removes all liquidity with exact principal minimums computed from the pre-call
    /// pool price, burns the NFT and frees the open notional. Spent budget is never refunded.
    /// @param requireCrossed Only close if the position holds none of its deposit token.
    function close(
        Store storage s,
        Env memory env,
        uint256 positionId,
        uint8 reason,
        uint256 deadline,
        bool requireCrossed
    ) public {
        IFrogPositions.Position storage p = s.positions[positionId];
        if (p.state != IFrogPositions.PositionState.Open) revert IFrogPositions.PositionNotOpen(positionId);
        PositionGrant storage pg = s.grants[p.grantId];
        IPositionDriver d = driver(env, p.venue);
        PoolKey memory key = _key(pg.terms.pool);

        Exit memory e;
        {
            uint160 sqrtPriceX96;
            (sqrtPriceX96, e.poolTick) = d.poolPrice(key);
            (,,, e.liquidity) = d.positionInfo(p.tokenId);
            (e.min0, e.min1) = PositionMath.principal(sqrtPriceX96, p.tickLower, p.tickUpper, e.liquidity);
        }
        if (requireCrossed && (_depositIsToken0(pg) ? e.min0 : e.min1) != 0) {
            revert IFrogPositions.NotCrossed(positionId);
        }

        _collect(s, d, key, positionId, deadline);
        (uint256 out0, uint256 out1) = _burnMeasured(d, key, p.tokenId, e, deadline);
        _finishClose(s, positionId, reason, out0, out1, e.poolTick);
    }

    /// @notice Collects an open position's fees into the vault and rechecks custody.
    function collect(Store storage s, Env memory env, uint256 positionId) external {
        IFrogPositions.Position storage p = s.positions[positionId];
        if (p.state != IFrogPositions.PositionState.Open) revert IFrogPositions.PositionNotOpen(positionId);
        IPositionDriver d = driver(env, p.venue);
        _collect(s, d, _key(s.grants[p.grantId].terms.pool), positionId, block.timestamp);
        _checkCustody(d, p.tokenId);
    }

    /// @notice Closes every open position into the vault, reconciling any whose NFT the owner already moved out.
    function closeAll(Store storage s, Env memory env, uint256 deadline) external {
        while (s.openIds.length > 0) {
            uint256 positionId = s.openIds[s.openIds.length - 1];
            IFrogPositions.Position storage p = s.positions[positionId];
            (address holder,) = driver(env, p.venue).custody(p.tokenId);
            if (holder == address(this)) {
                close(s, env, positionId, uint8(IFrogPositions.CloseReason.Owner), deadline, false);
            } else {
                _reconcile(s, env, positionId);
            }
        }
    }

    /// @notice Records a position whose NFT is no longer held by the vault. It frees the open notional and emits a
    /// close with zero amounts.
    function reconcile(Store storage s, Env memory env, uint256 positionId) external {
        IFrogPositions.Position storage p = s.positions[positionId];
        if (p.state != IFrogPositions.PositionState.Open) revert IFrogPositions.PositionNotOpen(positionId);
        (address holder,) = driver(env, p.venue).custody(p.tokenId);
        if (holder == address(this)) revert IFrogPositions.StillHeld(positionId);
        _reconcile(s, env, positionId);
    }

    /// @dev Burns through the driver and checks that the vault received at least the principal computed beforehand.
    function _burnMeasured(IPositionDriver d, PoolKey memory key, uint256 tokenId, Exit memory e, uint256 deadline)
        private
        returns (uint256 out0, uint256 out1)
    {
        uint256 before0 = _balance(key.token0);
        uint256 before1 = _balance(key.token1);
        Address.functionDelegateCall(
            address(d), abi.encodeCall(IPositionDriver.burn, (key, tokenId, e.liquidity, e.min0, e.min1, deadline))
        );
        out0 = _balance(key.token0) - before0;
        out1 = _balance(key.token1) - before1;
        if (out0 < e.min0 || out1 < e.min1) revert IFrogPositions.ProceedsBelowPrincipal();
    }

    function _finishClose(Store storage s, uint256 positionId, uint8 reason, uint256 out0, uint256 out1, int24 poolTick)
        private
    {
        IFrogPositions.Position storage p = s.positions[positionId];
        PositionGrant storage pg = s.grants[p.grantId];
        uint256 depositOut = _depositIsToken0(pg) ? out0 : out1;
        uint16 fillBps = depositOut >= p.amountIn ? 0 : uint16(Math.mulDiv(p.amountIn - depositOut, BPS, p.amountIn));
        _release(s, positionId, IFrogPositions.PositionState.Closed);

        (uint256 assetOut, uint256 quoteOut) = pg.assetIsToken0 ? (out0, out1) : (out1, out0);
        emit IFrogPositions.PositionClosed(
            p.grantId, positionId, msg.sender, reason, assetOut, quoteOut, fillBps, poolTick
        );
    }

    function _collect(Store storage s, IPositionDriver d, PoolKey memory key, uint256 positionId, uint256 deadline)
        private
    {
        IFrogPositions.Position storage p = s.positions[positionId];
        uint256 before0 = _balance(key.token0);
        uint256 before1 = _balance(key.token1);
        Address.functionDelegateCall(
            address(d), abi.encodeCall(IPositionDriver.collectFees, (key, p.tokenId, deadline))
        );
        uint256 fees0 = _balance(key.token0) - before0;
        uint256 fees1 = _balance(key.token1) - before1;
        (uint256 assetFees, uint256 quoteFees) = s.grants[p.grantId].assetIsToken0 ? (fees0, fees1) : (fees1, fees0);
        emit IFrogPositions.FeesCollected(p.grantId, positionId, msg.sender, assetFees, quoteFees);
    }

    function _reconcile(Store storage s, Env memory env, uint256 positionId) private {
        IFrogPositions.Position storage p = s.positions[positionId];
        (, int24 poolTick) = driver(env, p.venue).poolPrice(_key(s.grants[p.grantId].terms.pool));
        _release(s, positionId, IFrogPositions.PositionState.RemovedByOwner);
        emit IFrogPositions.PositionClosed(
            p.grantId, positionId, msg.sender, uint8(IFrogPositions.CloseReason.RemovedByOwner), 0, 0, 0, poolTick
        );
    }

    /// @dev Frees the position's open notional and count and removes it from the open set.
    function _release(Store storage s, uint256 positionId, IFrogPositions.PositionState state) private {
        IFrogPositions.Position storage p = s.positions[positionId];
        PositionGrant storage pg = s.grants[p.grantId];
        p.state = state;
        p.liquidity = 0;
        pg.openUsdE6 -= uint128(p.valueUsdE6);
        --pg.openCount;

        uint256 index = s.openIndex[positionId] - 1;
        uint256 last = s.openIds[s.openIds.length - 1];
        s.openIds[index] = last;
        s.openIndex[last] = index + 1;
        s.openIds.pop();
        delete s.openIndex[positionId];
    }

    function _checkCustody(IPositionDriver d, uint256 tokenId) private view {
        (address holder, bool encumbered) = d.custody(tokenId);
        if (holder != address(this) || encumbered) revert IFrogPositions.CustodyViolation(tokenId);
    }

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

    /// @notice Live state of a position with its principal and uncollected fees at the current pool price, in raw
    /// token0 and token1 units. Reads no oracle.
    function status(Store storage s, Env memory env, uint256 positionId)
        external
        view
        returns (IFrogPositions.PositionStatus st, uint256 principal0, uint256 principal1, uint256 fees0, uint256 fees1)
    {
        IFrogPositions.Position storage p = s.positions[positionId];
        if (p.state == IFrogPositions.PositionState.None) return (IFrogPositions.PositionStatus.None, 0, 0, 0, 0);
        if (p.state == IFrogPositions.PositionState.Closed) return (IFrogPositions.PositionStatus.Closed, 0, 0, 0, 0);
        if (p.state == IFrogPositions.PositionState.RemovedByOwner) {
            return (IFrogPositions.PositionStatus.RemovedByOwner, 0, 0, 0, 0);
        }
        PositionGrant storage pg = s.grants[p.grantId];
        IPositionDriver d = driver(env, p.venue);
        (uint160 sqrtPriceX96,) = d.poolPrice(_key(pg.terms.pool));
        (,,, uint128 liquidity) = d.positionInfo(p.tokenId);
        (principal0, principal1) = PositionMath.principal(sqrtPriceX96, p.tickLower, p.tickUpper, liquidity);
        (fees0, fees1) = d.owedFees(p.tokenId);
        bool depositIsToken0 = _depositIsToken0(pg);
        uint256 deposit = depositIsToken0 ? principal0 : principal1;
        uint256 other = depositIsToken0 ? principal1 : principal0;
        if (deposit == 0) st = IFrogPositions.PositionStatus.Crossed;
        else if (other == 0) st = IFrogPositions.PositionStatus.Resting;
        else st = IFrogPositions.PositionStatus.InBand;
    }

    /// @notice The Chainlink-implied pool tick for a position grant, rounded down. Reverts on a stale feed or a down
    /// sequencer, exactly as an open would.
    function oracleTick(
        Store storage s,
        mapping(address => FrogVault.TokenConfig) storage tokens,
        Env memory env,
        uint256 grantId
    ) external view returns (int24 tick) {
        PositionGrant storage pg = s.grants[grantId];
        if (pg.terms.operator == address(0)) revert IFrogPositions.UnknownPositionGrant(grantId);
        (tick,,,) = _oracleTick(tokens, env, pg.terms.pool.token0, pg.terms.pool.token1, false);
    }

    // ---------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------

    function driver(Env memory env, IFrogPositions.Venue venue) internal pure returns (IPositionDriver d) {
        d = IPositionDriver(venue == IFrogPositions.Venue.UniswapV3 ? env.v3Driver : env.v4Driver);
        if (address(d) == address(0)) revert IFrogPositions.VenueUnsupported(uint8(venue));
    }

    function configKey(address currency) internal pure returns (address) {
        return currency == address(0) ? NATIVE_CURRENCY : currency;
    }

    function _key(IFrogPositions.PoolRef storage pool) private view returns (PoolKey memory) {
        return PoolKey(pool.token0, pool.token1, pool.fee, pool.tickSpacing, pool.hooks);
    }

    function _depositIsToken0(PositionGrant storage pg) private view returns (bool) {
        return (pg.terms.side == IFrogPositions.Side.Sell) == pg.assetIsToken0;
    }

    function _requireOracleChecked(mapping(address => FrogVault.TokenConfig) storage tokens, address currency)
        private
        view
        returns (FrogVault.TokenConfig storage c)
    {
        address k = configKey(currency);
        c = tokens[k];
        if (!c.allowed) revert FrogVault.TokenNotAllowed(k);
        if (c.oracleCheckDisabled) revert IFrogPositions.OracleCheckRequired(k);
    }

    /// @dev Reads both feeds (with staleness and sequencer checks) and returns the oracle tick plus the deposit
    /// token's price, feed decimals and token decimals for valuing the deposit.
    function _oracleTick(
        mapping(address => FrogVault.TokenConfig) storage tokens,
        Env memory env,
        address token0,
        address token1,
        bool depositIsToken0
    ) private view returns (int24 tick, uint256 depositPrice, uint8 depositFeedDecimals, uint8 depositDecimals) {
        FrogVault.TokenConfig storage c0 = _requireOracleChecked(tokens, token0);
        FrogVault.TokenConfig storage c1 = _requireOracleChecked(tokens, token1);
        PriceFloor.checkSequencer(env.sequencerUptimeFeed);
        (uint256 p0, uint8 f0) = PriceFloor.readPrice(c0.feed, c0.maxStaleness);
        (uint256 p1, uint8 f1) = PriceFloor.readPrice(c1.feed, c1.maxStaleness);
        uint8 d0 = _decimals(token0);
        uint8 d1 = _decimals(token1);
        tick = TickMath.getTickAtSqrtPrice(PositionMath.oracleSqrtPrice(p0, f0, d0, p1, f1, d1));
        (depositPrice, depositFeedDecimals, depositDecimals) = depositIsToken0 ? (p0, f0, d0) : (p1, f1, d1);
    }

    function _balance(address currency) private view returns (uint256) {
        return currency == address(0) ? address(this).balance : IERC20(currency).balanceOf(address(this));
    }

    function _decimals(address currency) private view returns (uint8) {
        return currency == address(0) ? 18 : IERC20Metadata(currency).decimals();
    }
}
