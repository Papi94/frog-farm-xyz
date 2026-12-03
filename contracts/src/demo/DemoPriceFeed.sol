// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IAggregatorV3} from "../interfaces/IAggregatorV3.sol";

/// @title DemoPriceFeed
/// @notice DEMO / LOCAL ONLY. An owner-set Chainlink-style USD price feed so the Hedera demo can run on a local anvil
/// chain, which has no Chainlink feeds. Hedera testnet runs use the real Chainlink testnet feeds instead.
contract DemoPriceFeed is IAggregatorV3, Ownable {
    uint8 public immutable decimals;
    int256 public answer;
    uint256 public updatedAt;
    uint80 public roundId;

    constructor(uint8 decimals_, int256 answer_, address owner_) Ownable(owner_) {
        decimals = decimals_;
        _set(answer_);
    }

    function setAnswer(int256 answer_) external onlyOwner {
        _set(answer_);
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (roundId, answer, updatedAt, updatedAt, roundId);
    }

    function _set(int256 answer_) internal {
        answer = answer_;
        updatedAt = block.timestamp;
        ++roundId;
    }
}
