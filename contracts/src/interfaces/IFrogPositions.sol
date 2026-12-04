// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Types, events and errors of the FrogVault v2 range-order module.
interface IFrogPositions {
    enum Venue {
        UniswapV3,
        UniswapV4
    }

    /// @dev Buy: deposit the quote token in a band below the asset's price. Sell: deposit the asset in a band above it.
    enum Side {
        Buy,
        Sell
    }

    enum GrantKind {
        None,
        Swap,
        Position
    }

    enum PositionState {
        None,
        Open,
        Closed,
        RemovedByOwner
    }

    /// @dev Live classification for keepers and the UI. Resting: holds only the deposit token. InBand: holds both.
    /// Crossed: holds only the other token, so the order is fully filled.
    enum PositionStatus {
        None,
        Resting,
        InBand,
        Crossed,
        Closed,
        RemovedByOwner
    }

    enum CloseReason {
        Operator,
        Owner,
        Crossed,
        Expired,
        Revoked,
        Aged,
        VenueDisabled,
        TokenDisallowed,
        RemovedByOwner
    }

    /// @notice A pinned pool. For v3 the pool is the factory's pool for (token0, token1, fee) and `tickSpacing` must be
    /// its spacing. `hooks` must be `address(0)` on every venue. `address(0)` as token0 is native ETH (v4 only).
    struct PoolRef {
        Venue venue;
        address token0;
        address token1;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
    }

    /// @notice Owner terms for one side of a range-order strategy.
    /// @dev Offsets, width and pool deviation are in ticks of 0.01% (a factor of 1.0001), written as bps. USD amounts
    /// have 6 decimals and are valued at the Chainlink price when an order opens.
    /// @param maxOpenUsdE6 Value that may be posted at once.
    /// @param totalBudgetUsdE6 Value that may be posted over the grant's life. Closing never refunds it.
    /// @param maxOpensPerWindow Opens per fixed window. Closes and collects are never rate-limited.
    /// @param minOffsetBps The band's near edge is at least this far from the oracle price. At least the deviation.
    /// @param maxOffsetBps The band's far edge is at most this far from the oracle price.
    /// @param maxWidthBps Widest allowed band.
    /// @param maxPoolDeviationBps Largest pool-to-oracle gap at which an order may open.
    /// @param maxPositionAge After this many seconds anyone may unwind an order into the vault.
    struct PositionGrantParams {
        address operator;
        PoolRef pool;
        address asset;
        Side side;
        uint128 maxOpenUsdE6;
        uint128 totalBudgetUsdE6;
        uint64 expiry;
        uint32 maxOpensPerWindow;
        uint32 windowSeconds;
        uint8 maxOpenPositions;
        uint16 minOffsetBps;
        uint16 maxOffsetBps;
        uint16 maxWidthBps;
        uint16 maxPoolDeviationBps;
        uint32 maxPositionAge;
    }

    /// @notice Read model of a position grant: its terms followed by its live counters.
    struct PositionGrantView {
        address operator;
        PoolRef pool;
        address asset;
        Side side;
        uint128 maxOpenUsdE6;
        uint128 totalBudgetUsdE6;
        uint64 expiry;
        uint32 maxOpensPerWindow;
        uint32 windowSeconds;
        uint8 maxOpenPositions;
        uint16 minOffsetBps;
        uint16 maxOffsetBps;
        uint16 maxWidthBps;
        uint16 maxPoolDeviationBps;
        uint32 maxPositionAge;
        uint128 spentUsdE6;
        uint128 openUsdE6;
        uint8 openCount;
        bool revoked;
        uint64 windowStart;
        uint32 opensInWindow;
    }

    /// @param amountIn Deposit charged at open, in raw deposit-token units.
    /// @param liquidity Liquidity at open, zeroed at close. Exits use the live liquidity from the position manager.
    struct Position {
        uint256 grantId;
        Venue venue;
        uint256 tokenId;
        int24 tickLower;
        int24 tickUpper;
        uint128 liquidity;
        Side side;
        uint256 amountIn;
        uint256 valueUsdE6;
        uint64 openedAt;
        PositionState state;
    }

    event VenueSet(uint8 venue, bool enabled);
    event PositionGrantCreated(
        uint256 indexed grantId,
        address indexed operator,
        uint8 venue,
        bytes32 indexed poolId,
        address asset,
        address quote,
        uint8 side,
        uint128 maxOpenUsdE6,
        uint128 totalBudgetUsdE6,
        uint64 expiry,
        uint16 minOffsetBps,
        uint16 maxOffsetBps,
        uint16 maxWidthBps,
        uint16 maxPoolDeviationBps,
        uint32 maxPositionAge,
        uint8 maxOpenPositions
    );
    /// @dev `tokenIn` is `address(0)` for native ETH. Ticks are pool ticks.
    event PositionOpened(
        uint256 indexed grantId,
        uint256 indexed positionId,
        address indexed operator,
        uint256 tokenId,
        uint8 side,
        int24 tickLower,
        int24 tickUpper,
        uint128 liquidity,
        address tokenIn,
        uint256 amountIn,
        uint256 valueUsdE6,
        int24 oracleTick,
        int24 poolTick
    );
    event FeesCollected(
        uint256 indexed grantId,
        uint256 indexed positionId,
        address indexed caller,
        uint256 assetFees,
        uint256 quoteFees
    );
    /// @dev `assetOut` and `quoteOut` are principal only; fees are in `FeesCollected`. No USD value, because exits
    /// never read the oracle. `fillBps` is the share of the deposit that was converted.
    event PositionClosed(
        uint256 indexed grantId,
        uint256 indexed positionId,
        address indexed caller,
        uint8 reason,
        uint256 assetOut,
        uint256 quoteOut,
        uint16 fillBps,
        int24 poolTick
    );

    error VenueUnsupported(uint8 venue);
    error VenueNotEnabled(uint8 venue);
    error InvalidPositionGrant();
    error InvalidPool();
    error HooksNotAllowed();
    error OracleCheckRequired(address token);
    error UnknownPositionGrant(uint256 grantId);
    error UnknownPosition(uint256 positionId);
    error PositionNotOpen(uint256 positionId);
    error TooManyOpenPositions();
    error OpenCapExceeded();
    error PositionBudgetExceeded();
    error PoolOracleDeviation(int24 poolTick, int24 oracleTick);
    error PoolInRange(int24 poolTick);
    error OneSidedViolation();
    error DepositMismatch(uint256 spent, uint256 expected);
    error PositionMismatch();
    error CustodyViolation(uint256 tokenId);
    error AllowanceResidue(address currency);
    error NotCrossed(uint256 positionId);
    error NotUnwindable(uint256 positionId);
    error StillHeld(uint256 positionId);
    error NotAuthorized();
    error ProceedsBelowPrincipal();
}
