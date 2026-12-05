// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IAggregatorV3} from "../interfaces/IAggregatorV3.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @notice Computes a minimum swap output from two USD price feeds, independently of any off-chain proposal.
library PriceFloor {
    uint256 internal constant BPS = 10_000;
    /// @dev Chainlink recommends waiting one hour after an L2 sequencer restarts before trusting prices.
    uint256 internal constant SEQUENCER_GRACE_PERIOD = 1 hours;
    /// @notice Largest supported token and Chainlink feed decimals. Together they bound every decimal exponent the
    /// price math uses to [0, 54], so a power of ten always fits in 256 bits. Outside them the library reverts with
    /// UnsupportedTokenDecimals or UnsupportedFeedDecimals instead of overflowing.
    uint8 internal constant MAX_TOKEN_DECIMALS = 36;
    uint8 internal constant MAX_FEED_DECIMALS = 18;

    /// @notice One side of a swap: the token and its decimals, its USD feed, and the maximum feed age.
    struct Side {
        address token;
        uint8 tokenDecimals;
        address feed;
        uint32 maxStaleness;
    }

    error InvalidPrice(address feed);
    error StalePrice(address feed);
    error SequencerDown();
    error SequencerGracePeriod();
    error SpreadTooLarge();
    error UnsupportedTokenDecimals(address token, uint8 decimals);
    error UnsupportedFeedDecimals(address feed, uint8 decimals);
    /// @notice The oracle value of the input does not fit in 256 bits.
    error FloorOverflow();

    /// @notice Returns the minimum `tokenOut` amount for `amountIn` of `tokenIn` at oracle prices less `spreadBps`.
    function minAmountOut(Side memory tokenIn, Side memory tokenOut, uint256 amountIn, uint256 spreadBps)
        internal
        view
        returns (uint256)
    {
        if (spreadBps >= BPS) revert SpreadTooLarge();
        checkTokenDecimals(tokenIn.token, tokenIn.tokenDecimals);
        checkTokenDecimals(tokenOut.token, tokenOut.tokenDecimals);
        (uint256 priceIn, uint8 feedDecimalsIn) = readPrice(tokenIn.feed, tokenIn.maxStaleness);
        (uint256 priceOut, uint8 feedDecimalsOut) = readPrice(tokenOut.feed, tokenOut.maxStaleness);

        uint256 expectedOut = convert(
            amountIn,
            priceIn,
            uint256(tokenIn.tokenDecimals) + feedDecimalsIn,
            priceOut,
            uint256(tokenOut.tokenDecimals) + feedDecimalsOut
        );
        // Never above expectedOut, so it cannot overflow. Flooring expectedOut first lowers the result by at most one
        // raw unit compared with rounding once.
        return Math.mulDiv(expectedOut, BPS - spreadBps, BPS, Math.Rounding.Ceil);
    }

    /// @notice floor(amount * priceIn * 10^expOut / (priceOut * 10^expIn)): `amount` of a token whose USD value is
    /// priceIn / 10^expIn per raw unit, expressed in raw units of a token worth priceOut / 10^expOut.
    /// @dev Exact. Common powers of ten cancel first, so the exponent applied is |expOut - expIn| <= 54. With expOut >=
    /// expIn the result is assembled from the quotient and remainder of amount * priceIn / priceOut, and the function
    /// reverts with FloorOverflow only when the result itself exceeds 256 bits. With expIn > expOut the denominator
    /// priceOut * 10^(expIn - expOut) is used whole when it fits; otherwise the two divisions run in sequence (largest
    /// first, which is exact for integer floors), and FloorOverflow is possible only when amount * priceIn exceeds
    /// 2^256 times the larger divisor, far beyond any real token supply and price. It never panics.
    /// @param expIn tokenIn decimals plus its feed's decimals; expOut likewise. Each at most 54.
    function convert(uint256 amount, uint256 priceIn, uint256 expIn, uint256 priceOut, uint256 expOut)
        internal
        pure
        returns (uint256)
    {
        if (expOut >= expIn) {
            uint256 scale = 10 ** (expOut - expIn);
            // amount * priceIn = q * priceOut + r with r < priceOut, so the result is q * scale + r * scale / priceOut.
            uint256 q = mulDivChecked(amount, priceIn, priceOut);
            uint256 r = mulmod(amount, priceIn, priceOut);
            (bool ok, uint256 whole) = Math.tryMul(q, scale);
            if (!ok) revert FloorOverflow();
            uint256 result;
            // r < priceOut, so this term is below scale and its mulDiv cannot overflow.
            (ok, result) = Math.tryAdd(whole, Math.mulDiv(r, scale, priceOut));
            if (!ok) revert FloorOverflow();
            return result;
        }
        uint256 divisor = 10 ** (expIn - expOut);
        (bool fits, uint256 denominator) = Math.tryMul(priceOut, divisor);
        if (fits) return mulDivChecked(amount, priceIn, denominator);
        (uint256 first, uint256 second) = priceOut > divisor ? (priceOut, divisor) : (divisor, priceOut);
        return mulDivChecked(amount, priceIn, first) / second;
    }

    /// @notice x * y / denominator in full precision, rounded down. Reverts with FloorOverflow, rather than a panic,
    /// when the result does not fit in 256 bits.
    function mulDivChecked(uint256 x, uint256 y, uint256 denominator) internal pure returns (uint256) {
        (uint256 high,) = Math.mul512(x, y);
        if (denominator == 0 || high >= denominator) revert FloorOverflow();
        return Math.mulDiv(x, y, denominator);
    }

    function checkTokenDecimals(address token, uint8 decimals) internal pure {
        if (decimals > MAX_TOKEN_DECIMALS) revert UnsupportedTokenDecimals(token, decimals);
    }

    function checkFeedDecimals(address feed, uint8 decimals) internal pure {
        if (decimals > MAX_FEED_DECIMALS) revert UnsupportedFeedDecimals(feed, decimals);
    }

    /// @notice A fresh, positive answer from `feed` and the feed's decimals, which must be supported.
    function readPrice(address feed, uint32 maxStaleness) internal view returns (uint256 price, uint8 decimals) {
        (uint80 roundId, int256 answer,, uint256 updatedAt, uint80 answeredInRound) =
            IAggregatorV3(feed).latestRoundData();
        if (answer <= 0 || roundId == 0 || answeredInRound < roundId) revert InvalidPrice(feed);
        if (updatedAt == 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > maxStaleness) {
            revert StalePrice(feed);
        }
        decimals = IAggregatorV3(feed).decimals();
        checkFeedDecimals(feed, decimals);
        return (uint256(answer), decimals);
    }

    /// @notice Reverts unless the L2 sequencer is up and past its restart grace period. Skips the check for address(0).
    function checkSequencer(address sequencerFeed) internal view {
        if (sequencerFeed == address(0)) return;
        (, int256 answer, uint256 startedAt,,) = IAggregatorV3(sequencerFeed).latestRoundData();
        if (answer != 0) revert SequencerDown();
        if (startedAt == 0 || startedAt > block.timestamp || block.timestamp - startedAt <= SEQUENCER_GRACE_PERIOD) {
            revert SequencerGracePeriod();
        }
    }
}
