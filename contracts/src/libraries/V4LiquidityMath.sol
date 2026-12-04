// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {FixedPoint96} from "@uniswap/v4-core/src/libraries/FixedPoint96.sol";
import {SqrtPriceMath} from "@uniswap/v4-core/src/libraries/SqrtPriceMath.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";

/// @notice Liquidity and amount math for one-sided Uniswap v4 positions, rounded the way the PoolManager rounds.
library V4LiquidityMath {
    error ZeroLiquidity();
    error LiquidityOverflow();

    /// @notice The largest liquidity that `amount` of one token can fund over [tickLower, tickUpper] while the price
    /// is outside the range, and the exact amount the PoolManager charges for it.
    /// @dev The PoolManager rounds up what it charges for added liquidity, so `amountUsed` is computed with
    /// `roundUp = true`. Liquidity is rounded down, then reduced until the charge fits in `amount`. The unused part of
    /// `amount` is within a couple of units of liquidity's charge.
    /// @param isToken0 True to deposit token0 (range above the price), false for token1 (range below the price).
    function oneSidedLiquidity(int24 tickLower, int24 tickUpper, uint256 amount, bool isToken0)
        internal
        pure
        returns (uint128 liquidity, uint256 amountUsed)
    {
        uint160 sqrtA = TickMath.getSqrtPriceAtTick(tickLower);
        uint160 sqrtB = TickMath.getSqrtPriceAtTick(tickUpper);
        uint256 l = isToken0
            ? FullMath.mulDiv(amount, FullMath.mulDiv(sqrtA, sqrtB, FixedPoint96.Q96), sqrtB - sqrtA)
            : FullMath.mulDiv(amount, FixedPoint96.Q96, sqrtB - sqrtA);
        if (l > type(uint128).max) revert LiquidityOverflow();
        liquidity = uint128(l);
        while (liquidity != 0) {
            amountUsed = _charge(sqrtA, sqrtB, liquidity, isToken0);
            if (amountUsed <= amount) break;
            --liquidity;
        }
        if (liquidity == 0 || amountUsed == 0) revert ZeroLiquidity();
    }

    function _charge(uint160 sqrtA, uint160 sqrtB, uint128 liquidity, bool isToken0) private pure returns (uint256) {
        return isToken0
            ? SqrtPriceMath.getAmount0Delta(sqrtA, sqrtB, liquidity, true)
            : SqrtPriceMath.getAmount1Delta(sqrtA, sqrtB, liquidity, true);
    }

    /// @notice The principal the PoolManager pays for removing `liquidity` at the given pool state, rounded down as
    /// the PoolManager rounds removals. Fees are not included.
    /// @dev Branches on the pool's tick, exactly like `Pool.modifyLiquidity`.
    function principal(uint160 sqrtPriceX96, int24 tick, int24 tickLower, int24 tickUpper, uint128 liquidity)
        internal
        pure
        returns (uint256 amount0, uint256 amount1)
    {
        if (liquidity == 0) return (0, 0);
        uint160 sqrtA = TickMath.getSqrtPriceAtTick(tickLower);
        uint160 sqrtB = TickMath.getSqrtPriceAtTick(tickUpper);
        if (tick < tickLower) {
            amount0 = SqrtPriceMath.getAmount0Delta(sqrtA, sqrtB, liquidity, false);
        } else if (tick < tickUpper) {
            amount0 = SqrtPriceMath.getAmount0Delta(sqrtPriceX96, sqrtB, liquidity, false);
            amount1 = SqrtPriceMath.getAmount1Delta(sqrtA, sqrtPriceX96, liquidity, false);
        } else {
            amount1 = SqrtPriceMath.getAmount1Delta(sqrtA, sqrtB, liquidity, false);
        }
    }
}
