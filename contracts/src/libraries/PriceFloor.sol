// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IAggregatorV3} from "../interfaces/IAggregatorV3.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @notice Computes a minimum swap output from two USD price feeds, independently of any off-chain proposal.
library PriceFloor {
    uint256 internal constant BPS = 10_000;
    /// @dev Chainlink recommends waiting one hour after an L2 sequencer restarts before trusting prices.
    uint256 internal constant SEQUENCER_GRACE_PERIOD = 1 hours;

    error InvalidPrice(address feed);
    error StalePrice(address feed);
    error SequencerDown();
    error SequencerGracePeriod();

    /// @notice Returns the minimum `tokenOut` amount for `amountIn` of `tokenIn` at oracle prices less `maxSlippageBps`.
    function minAmountOut(
        address feedIn,
        address feedOut,
        uint256 amountIn,
        uint8 decimalsIn,
        uint8 decimalsOut,
        uint16 maxSlippageBps,
        uint32 maxStaleness
    ) internal view returns (uint256) {
        (uint256 priceIn, uint8 feedDecimalsIn) = readPrice(feedIn, maxStaleness);
        (uint256 priceOut, uint8 feedDecimalsOut) = readPrice(feedOut, maxStaleness);

        // expectedOut = amountIn * priceIn / 10^(decimalsIn + feedDecimalsIn) * 10^(decimalsOut + feedDecimalsOut) / priceOut
        uint256 expectedOut = Math.mulDiv(
            amountIn,
            priceIn * 10 ** (uint256(decimalsOut) + feedDecimalsOut),
            priceOut * 10 ** (uint256(decimalsIn) + feedDecimalsIn)
        );
        return Math.mulDiv(expectedOut, BPS - maxSlippageBps, BPS, Math.Rounding.Ceil);
    }

    function readPrice(address feed, uint32 maxStaleness) internal view returns (uint256 price, uint8 decimals) {
        (, int256 answer,, uint256 updatedAt,) = IAggregatorV3(feed).latestRoundData();
        if (answer <= 0) revert InvalidPrice(feed);
        if (updatedAt == 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > maxStaleness) {
            revert StalePrice(feed);
        }
        return (uint256(answer), IAggregatorV3(feed).decimals());
    }

    /// @notice Reverts unless the L2 sequencer is up and past its restart grace period. Skips the check for address(0).
    function checkSequencer(address sequencerFeed) internal view {
        if (sequencerFeed == address(0)) return;
        (, int256 answer, uint256 startedAt,,) = IAggregatorV3(sequencerFeed).latestRoundData();
        if (answer != 0) revert SequencerDown();
        if (startedAt == 0 || block.timestamp - startedAt <= SEQUENCER_GRACE_PERIOD) revert SequencerGracePeriod();
    }
}
