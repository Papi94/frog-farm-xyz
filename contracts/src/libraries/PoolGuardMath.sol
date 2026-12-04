// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";

/// @notice Price math for GuardedUniswapV3Adapter: Uniswap v3 quotes at a sqrt price or tick, TWAP mean ticks, and
/// deviations in basis points. Every function is pure, so it can be fuzzed on its own.
library PoolGuardMath {
    uint256 internal constant BPS = 10_000;
    /// @dev Uniswap v3 fees are in hundredths of a basis point.
    uint256 internal constant FEE_DENOMINATOR = 1_000_000;
    /// @dev Tick deltas above this are reported at this value. 1.0001^10000 - 1 is about 17,182 bps, far above every
    /// deviation bound the adapter accepts, and it keeps the exact computation free of overflow.
    uint256 internal constant MAX_EXACT_TICK_DELTA = 10_000;

    /// @notice A quote or price conversion whose exact result does not fit in 256 bits.
    error QuoteOverflow();

    /// @notice x * y / denominator in full precision, rounded down. Reverts with QuoteOverflow, rather than a panic,
    /// when the result does not fit in 256 bits; the 512-bit product never overflows.
    function mulDivChecked(uint256 x, uint256 y, uint256 denominator) internal pure returns (uint256) {
        (uint256 high,) = Math.mul512(x, y);
        if (denominator == 0 || high >= denominator) revert QuoteOverflow();
        return Math.mulDiv(x, y, denominator);
    }

    /// @notice Output of `amountIn` of one pool token in the other at `sqrtPriceX96`, without fee or price impact.
    /// Rounds down. The same computation as Uniswap's OracleLibrary.getQuoteAtTick, from a sqrt price. Reverts with
    /// QuoteOverflow when the output does not fit in 256 bits.
    /// @param zeroForOne True when the input is the pool's token0.
    function quoteAtSqrtPrice(uint160 sqrtPriceX96, uint256 amountIn, bool zeroForOne) internal pure returns (uint256) {
        if (sqrtPriceX96 <= type(uint128).max) {
            uint256 ratioX192 = uint256(sqrtPriceX96) * sqrtPriceX96;
            return
                zeroForOne ? mulDivChecked(ratioX192, amountIn, 1 << 192) : mulDivChecked(1 << 192, amountIn, ratioX192);
        }
        uint256 ratioX128 = Math.mulDiv(sqrtPriceX96, sqrtPriceX96, 1 << 64);
        return zeroForOne ? mulDivChecked(ratioX128, amountIn, 1 << 128) : mulDivChecked(1 << 128, amountIn, ratioX128);
    }

    /// @notice `quoteAtSqrtPrice` at a tick.
    function quoteAtTick(int24 tick, uint256 amountIn, bool zeroForOne) internal pure returns (uint256) {
        return quoteAtSqrtPrice(TickMath.getSqrtPriceAtTick(tick), amountIn, zeroForOne);
    }

    /// @notice `amount` less a Uniswap v3 pool fee taken from the input, rounding down.
    function lessFee(uint256 amount, uint24 fee) internal pure returns (uint256) {
        return Math.mulDiv(amount, FEE_DENOMINATOR - fee, FEE_DENOMINATOR);
    }

    /// @notice Arithmetic mean tick between two tick cumulatives `window` seconds apart, rounded toward negative
    /// infinity like Uniswap's OracleLibrary.consult.
    function meanTick(int56 cumulativeStart, int56 cumulativeEnd, uint32 window) internal pure returns (int24 tick) {
        int56 delta = cumulativeEnd - cumulativeStart;
        int56 w = int56(uint56(window));
        tick = int24(delta / w);
        if (delta < 0 && delta % w != 0) tick--;
    }

    /// @notice Price deviation between two ticks in basis points: 1.0001^|a - b| - 1, rounded down. It is symmetric
    /// and saturates at the value for MAX_EXACT_TICK_DELTA.
    function tickDeviationBps(int24 a, int24 b) internal pure returns (uint256) {
        uint256 delta = a > b ? uint256(int256(a) - b) : uint256(int256(b) - a);
        if (delta > MAX_EXACT_TICK_DELTA) delta = MAX_EXACT_TICK_DELTA;
        // sqrt(1.0001^delta) * 2^96 < 1.65 * 2^96, so its square fits in 256 bits.
        uint256 sqrtRatio = TickMath.getSqrtPriceAtTick(int24(int256(delta)));
        uint256 ratioX192 = sqrtRatio * sqrtRatio;
        if (ratioX192 <= 1 << 192) return 0;
        return Math.mulDiv(ratioX192 - (1 << 192), BPS, 1 << 192);
    }

    /// @notice Deviation between two positive amounts in basis points: max / min - 1, rounded down. Symmetric. A zero
    /// amount against a non-zero one is an unbounded deviation (type(uint256).max).
    function amountDeviationBps(uint256 a, uint256 b) internal pure returns (uint256) {
        (uint256 hi, uint256 lo) = a > b ? (a, b) : (b, a);
        if (hi == lo) return 0;
        if (lo == 0) return type(uint256).max;
        return Math.mulDiv(hi - lo, BPS, lo);
    }
}
