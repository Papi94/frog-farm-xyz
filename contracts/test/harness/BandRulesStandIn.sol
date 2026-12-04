// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";

/// @notice Test-only stand-in for the vault's oracle-anchored band rules (range-order spec, tick rules at open), so
/// driver tests can exercise placement against Chainlink. The vault's own position policy is authoritative; this copy
/// exists only because the driver interface carries no oracle input.
/// @dev One tick is treated as one basis point, as the spec defines. Rules are written in tick space: a token1
/// deposit sits below the price (lower ticks), a token0 deposit above it. Every bound is applied in its conservative
/// direction: the oracle tick is rounded down for bounds below it and up for bounds above it.
library BandRulesStandIn {
    struct Limits {
        uint16 minOffsetBps;
        uint16 maxOffsetBps;
        uint16 maxWidthBps;
        uint16 maxPoolDeviationBps;
    }

    error OraclePriceOutOfRange();
    error PoolOracleDeviation(int24 poolTick, int24 oracleTick);
    error BandTooWide();
    error BandTooClose();
    error BandTooFar();

    /// @notice The pool price implied by two USD feeds, as a v4 sqrtPriceX96 (token1 raw units per token0 raw unit).
    function oracleSqrtPriceX96(
        uint256 price0,
        uint8 feedDecimals0,
        uint8 tokenDecimals0,
        uint256 price1,
        uint8 feedDecimals1,
        uint8 tokenDecimals1
    ) internal pure returns (uint160) {
        uint256 num = price0 * 10 ** (uint256(feedDecimals1) + tokenDecimals1);
        uint256 den = price1 * 10 ** (uint256(feedDecimals0) + tokenDecimals0);
        uint256 ratioX96 = FullMath.mulDiv(num, 1 << 96, den);
        // Use full X192 precision when it fits; otherwise the price is >= 2^64 and an X96 square root is exact enough.
        uint256 s = ratioX96 < (1 << 160) ? Math.sqrt(FullMath.mulDiv(num, 1 << 192, den)) : Math.sqrt(ratioX96) << 48;
        if (s < TickMath.MIN_SQRT_PRICE || s >= TickMath.MAX_SQRT_PRICE) revert OraclePriceOutOfRange();
        return uint160(s);
    }

    /// @return oracleTick The oracle tick, rounded down.
    function check(
        bool depositToken0,
        uint160 oracleSqrtPriceX96_,
        int24 poolTick,
        int24 tickLower,
        int24 tickUpper,
        Limits memory l
    ) internal pure returns (int24 oracleTick) {
        oracleTick = TickMath.getTickAtSqrtPrice(oracleSqrtPriceX96_);
        int256 down = oracleTick;
        int256 up = TickMath.getSqrtPriceAtTick(oracleTick) == oracleSqrtPriceX96_ ? down : down + 1;

        int256 gap = int256(poolTick) - down;
        if (gap < 0) gap = -gap;
        if (gap > int256(uint256(l.maxPoolDeviationBps))) revert PoolOracleDeviation(poolTick, oracleTick);
        if (int256(tickUpper) - tickLower > int256(uint256(l.maxWidthBps))) revert BandTooWide();

        if (depositToken0) {
            // Above the oracle: near edge tickLower, far edge tickUpper.
            if (tickLower < up + int256(uint256(l.minOffsetBps))) revert BandTooClose();
            if (tickUpper > down + int256(uint256(l.maxOffsetBps))) revert BandTooFar();
        } else {
            // Below the oracle: near edge tickUpper, far edge tickLower.
            if (tickUpper > down - int256(uint256(l.minOffsetBps))) revert BandTooClose();
            if (tickLower < up - int256(uint256(l.maxOffsetBps))) revert BandTooFar();
        }
    }
}
