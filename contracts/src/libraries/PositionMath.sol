// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {SqrtPriceMath} from "@uniswap/v4-core/src/libraries/SqrtPriceMath.sol";

/// @notice Price, band and amount math for vault-owned range positions.
/// @dev Offsets and widths are measured in ticks. One tick is a price step of 0.01% (a factor of 1.0001), so a limit
/// of `n` bps is applied as `n` ticks. Ticks are always pool ticks (price of token0 in token1, raw units). Band rules
/// are written in "asset ticks", which equal pool ticks when the asset is token0 and their negation when it is token1,
/// so the same rule covers both token orders.
library PositionMath {
    error OraclePriceOutOfRange();
    error InvalidTickRange();
    error TickNotAligned();
    error BandTooWide();
    error BandWrongSide();
    error BandInsideMinOffset();
    error BandBeyondMaxOffset();

    /// @notice Inputs for the band rules at open.
    /// @param oracleTick Floor of the Chainlink-implied pool tick. The true oracle price lies in
    /// `[oracleTick, oracleTick + 1)`, and the checks use whichever end is stricter.
    /// @param buy True for a buy order: the band lies entirely below the asset's oracle price.
    struct Band {
        int24 tickLower;
        int24 tickUpper;
        int24 tickSpacing;
        int24 oracleTick;
        bool assetIsToken0;
        bool buy;
        uint16 minOffset;
        uint16 maxOffset;
        uint16 maxWidth;
    }

    /// @notice The pool square-root price implied by two USD feeds.
    /// @dev The raw price is token1 units per token0 unit: `(p0 / 10^f0) / (p1 / 10^f1) * 10^d1 / 10^d0`. It is scaled by
    /// 2^192 before the square root when that cannot overflow, otherwise by 2^64 and shifted back, which still keeps
    /// at least 63 significant bits. The result rounds down.
    function oracleSqrtPrice(uint256 p0, uint8 f0, uint8 d0, uint256 p1, uint8 f1, uint8 d1)
        internal
        pure
        returns (uint160)
    {
        uint256 num = p0 * 10 ** (uint256(f1) + d1);
        uint256 den = p1 * 10 ** (uint256(f0) + d0);
        uint256 sqrtPrice;
        if (num / den < 1 << 63) {
            sqrtPrice = Math.sqrt(Math.mulDiv(num, 1 << 192, den));
        } else {
            sqrtPrice = Math.sqrt(Math.mulDiv(num, 1 << 64, den)) << 64;
        }
        if (sqrtPrice < TickMath.MIN_SQRT_PRICE || sqrtPrice >= TickMath.MAX_SQRT_PRICE) {
            revert OraclePriceOutOfRange();
        }
        return uint160(sqrtPrice);
    }

    /// @notice Reverts unless the band satisfies the grant's tick-spacing, width, side and distance rules.
    function checkBand(Band memory b) internal pure {
        if (b.tickLower >= b.tickUpper || b.tickLower < TickMath.MIN_TICK || b.tickUpper > TickMath.MAX_TICK) {
            revert InvalidTickRange();
        }
        if (b.tickLower % b.tickSpacing != 0 || b.tickUpper % b.tickSpacing != 0) revert TickNotAligned();
        if (int256(b.tickUpper) - b.tickLower > int256(uint256(b.maxWidth))) revert BandTooWide();

        // Map the band and the oracle interval into asset ticks, where a higher tick is a higher asset price.
        int256 lo;
        int256 hi;
        int256 oLo;
        int256 oHi;
        if (b.assetIsToken0) {
            (lo, hi) = (b.tickLower, b.tickUpper);
            (oLo, oHi) = (b.oracleTick, int256(b.oracleTick) + 1);
        } else {
            (lo, hi) = (-int256(b.tickUpper), -int256(b.tickLower));
            (oLo, oHi) = (-int256(b.oracleTick) - 1, -int256(b.oracleTick));
        }
        int256 minOff = int256(uint256(b.minOffset));
        int256 maxOff = int256(uint256(b.maxOffset));

        if (b.buy) {
            // Near edge is the band's top. It must sit at least minOffset below the lowest possible oracle price.
            if (hi > oLo) revert BandWrongSide();
            if (hi > oLo - minOff) revert BandInsideMinOffset();
            // Far edge is the band's bottom. It must sit at most maxOffset below the highest possible oracle price.
            if (lo < oHi - maxOff) revert BandBeyondMaxOffset();
        } else {
            if (lo < oHi) revert BandWrongSide();
            if (lo < oHi + minOff) revert BandInsideMinOffset();
            if (hi > oLo + maxOff) revert BandBeyondMaxOffset();
        }
    }

    /// @notice Token amounts a position of `liquidity` holds at `sqrtPriceX96`, rounded down as a withdrawal pays them.
    function principal(uint160 sqrtPriceX96, int24 tickLower, int24 tickUpper, uint128 liquidity)
        internal
        pure
        returns (uint256 amount0, uint256 amount1)
    {
        if (liquidity == 0) return (0, 0);
        uint160 sqrtA = TickMath.getSqrtPriceAtTick(tickLower);
        uint160 sqrtB = TickMath.getSqrtPriceAtTick(tickUpper);
        if (sqrtPriceX96 <= sqrtA) {
            amount0 = SqrtPriceMath.getAmount0Delta(sqrtA, sqrtB, liquidity, false);
        } else if (sqrtPriceX96 < sqrtB) {
            amount0 = SqrtPriceMath.getAmount0Delta(sqrtPriceX96, sqrtB, liquidity, false);
            amount1 = SqrtPriceMath.getAmount1Delta(sqrtA, sqrtPriceX96, liquidity, false);
        } else {
            amount1 = SqrtPriceMath.getAmount1Delta(sqrtA, sqrtB, liquidity, false);
        }
    }

    /// @notice The one-sided deposit a pool charges for `liquidity` across the whole range, rounded up as a mint pays it.
    function oneSidedDeposit(int24 tickLower, int24 tickUpper, uint128 liquidity, bool token0)
        internal
        pure
        returns (uint256)
    {
        uint160 sqrtA = TickMath.getSqrtPriceAtTick(tickLower);
        uint160 sqrtB = TickMath.getSqrtPriceAtTick(tickUpper);
        return token0
            ? SqrtPriceMath.getAmount0Delta(sqrtA, sqrtB, liquidity, true)
            : SqrtPriceMath.getAmount1Delta(sqrtA, sqrtB, liquidity, true);
    }
}
