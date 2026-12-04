// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PositionMath} from "../../src/libraries/PositionMath.sol";

contract PositionMathHarness {
    function checkBand(PositionMath.Band memory b) external pure {
        PositionMath.checkBand(b);
    }

    function oracleSqrtPrice(uint256 p0, uint8 f0, uint8 d0, uint256 p1, uint8 f1, uint8 d1)
        external
        pure
        returns (uint160)
    {
        return PositionMath.oracleSqrtPrice(p0, f0, d0, p1, f1, d1);
    }
}

/// @notice Property tests for the oracle tick and the band rules, checked against independent formulations.
contract PositionMathTest is Test {
    PositionMathHarness internal h = new PositionMathHarness();

    uint8[3] internal tokenDecimals = [6, 8, 18];
    uint8[2] internal feedDecimals = [8, 18];

    /// @dev Oracle tick: the tick's price never exceeds the feed-implied price, and the next tick's price is above it.
    /// The reference compares `price * 2^96` computed directly from the feeds with each tick's
    /// `sqrtPrice^2 / 2^96`, so it does not reuse the library's square root.
    function testFuzz_oracleTickBracketsFeedPrice(
        uint256 usd0,
        uint256 usd1,
        uint8 d0Index,
        uint8 d1Index,
        uint8 f0Index,
        uint8 f1Index
    ) public view {
        uint8 d0 = tokenDecimals[d0Index % 3];
        uint8 d1 = tokenDecimals[d1Index % 3];
        uint8 f0 = feedDecimals[f0Index % 2];
        uint8 f1 = feedDecimals[f1Index % 2];
        // USD prices from $0.0001 to $10M per whole token, scaled to each feed's decimals.
        usd0 = bound(usd0, 1e4, 1e15);
        usd1 = bound(usd1, 1e4, 1e15);
        uint256 p0 = usd0 * 10 ** f0 / 1e8;
        uint256 p1 = usd1 * 10 ** f1 / 1e8;

        uint160 sqrtP = h.oracleSqrtPrice(p0, f0, d0, p1, f1, d1);
        int24 t = TickMath.getTickAtSqrtPrice(sqrtP);

        uint256 num = p0 * 10 ** (uint256(f1) + d1);
        uint256 den = p1 * 10 ** (uint256(f0) + d0);
        uint256 refX96 = Math.mulDiv(num, 1 << 96, den);
        uint256 lowX96 = _priceX96(TickMath.getSqrtPriceAtTick(t));
        uint256 highX96 = _priceX96(TickMath.getSqrtPriceAtTick(t + 1));
        // Allow two units of 2^-96 for the truncations on each side.
        assertLe(lowX96, refX96 + 2, "tick price above the oracle price");
        assertGe(highX96 + 2, refX96, "next tick price below the oracle price");
    }

    function _priceX96(uint160 sqrtP) internal pure returns (uint256) {
        return Math.mulDiv(sqrtP, sqrtP, 1 << 96);
    }

    function test_oracleTick_wethUsdcAndUsdcCbBtcOrientations() public view {
        // WETH (18) / USDC (6), WETH token0, ETH at $3,000: raw price 3e-9, so tick floor(ln(3e-9) / ln(1.0001)) = -196,257.
        int24 tWeth = TickMath.getTickAtSqrtPrice(h.oracleSqrtPrice(3_000e8, 8, 18, 1e8, 8, 6));
        assertEq(int256(tWeth), -196_257);
        // USDC (6) / cbBTC (8), USDC token0, BTC at $60,000: raw price 1/600, so tick about -63,973.
        int24 tBtc = TickMath.getTickAtSqrtPrice(h.oracleSqrtPrice(1e8, 8, 6, 60_000e8, 8, 8));
        assertApproxEqAbs(int256(tBtc), -63_973, 1);
    }

    /// @dev Band rules (P4) restated in pool ticks without the asset-tick mapping. A band lies below the pool tick when
    /// it buys a token0 asset or sells a token1 asset. With the oracle in `[t, t + 1]`, a band below must have
    /// `upper <= t - minOffset` and `lower >= t + 1 - maxOffset`; a band above must have `lower >= t + 1 + minOffset`
    /// and `upper <= t + maxOffset`. The library must accept exactly the aligned bands within the width that satisfy
    /// these.
    function testFuzz_bandAcceptedIffRulesHold(
        int24 tickLower,
        int24 tickUpper,
        int24 oracleTick,
        bool assetIsToken0,
        bool buy,
        uint16 minOffset,
        uint16 maxOffset,
        uint16 maxWidth,
        uint8 spacingIndex
    ) public view {
        int24[4] memory spacings = [int24(1), 10, 60, 200];
        int24 spacing = spacings[spacingIndex % 4];
        oracleTick = int24(bound(oracleTick, -800_000, 800_000));
        minOffset = uint16(bound(minOffset, 0, 2_499));
        maxOffset = uint16(bound(maxOffset, uint256(minOffset) + 1, 2_500));
        maxWidth = uint16(bound(maxWidth, uint256(uint24(spacing)), 2_000));
        // Mostly near the oracle so both outcomes are common.
        tickLower = int24(bound(tickLower, int256(oracleTick) - 3_000, int256(oracleTick) + 3_000));
        tickUpper = int24(bound(tickUpper, int256(oracleTick) - 3_000, int256(oracleTick) + 3_000));
        if (spacing > 1) {
            tickLower = tickLower / spacing * spacing;
            tickUpper = tickUpper / spacing * spacing;
        }

        PositionMath.Band memory b = PositionMath.Band({
            tickLower: tickLower,
            tickUpper: tickUpper,
            tickSpacing: spacing,
            oracleTick: oracleTick,
            assetIsToken0: assetIsToken0,
            buy: buy,
            minOffset: minOffset,
            maxOffset: maxOffset,
            maxWidth: maxWidth
        });
        bool accepted;
        try h.checkBand(b) {
            accepted = true;
        } catch {}

        int256 lo = tickLower;
        int256 hi = tickUpper;
        int256 t = oracleTick;
        bool shapeOk = lo < hi && lo % spacing == 0 && hi % spacing == 0 && hi - lo <= int256(uint256(maxWidth));
        bool below = buy == assetIsToken0;
        bool rulesOk = below
            ? hi <= t - int256(uint256(minOffset)) && lo >= t + 1 - int256(uint256(maxOffset))
            : lo >= t + 1 + int256(uint256(minOffset)) && hi <= t + int256(uint256(maxOffset));
        assertEq(accepted, shapeOk && rulesOk);
        if (accepted) {
            // An accepted band never contains the oracle interval and stays within the offsets.
            assertTrue(below ? hi <= t : lo >= t + 1);
        }
    }

    /// @dev The deposit a mint charges (rounded up) and the principal a withdrawal pays on the deposit side (rounded
    /// down) differ by at most one unit, so an untouched order returns its deposit less at most one unit.
    function testFuzz_depositAndPrincipalAgree(int24 lower, uint24 width, uint128 liquidity, bool token0) public pure {
        lower = int24(bound(lower, -800_000, 800_000));
        width = uint24(bound(width, 1, 2_000));
        int24 upper = lower + int24(width);
        liquidity = uint128(bound(liquidity, 1, 1e30));
        uint256 deposit = PositionMath.oneSidedDeposit(lower, upper, liquidity, token0);
        uint160 outside = token0 ? TickMath.getSqrtPriceAtTick(lower) : TickMath.getSqrtPriceAtTick(upper);
        (uint256 a0, uint256 a1) = PositionMath.principal(outside, lower, upper, liquidity);
        uint256 back = token0 ? a0 : a1;
        assertEq(token0 ? a1 : a0, 0);
        assertLe(back, deposit);
        assertLe(deposit - back, 1);
    }
}
