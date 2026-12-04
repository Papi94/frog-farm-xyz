// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";

/// @notice The subset of the Uniswap v4 PositionManager (v4-periphery) that the v4 position driver uses.
/// @dev Action ids and parameter encodings follow v4-periphery `Actions` and `CalldataDecoder`.
interface IV4PositionManager {
    /// @param unlockData `abi.encode(bytes actions, bytes[] params)`, one action id byte per entry of `params`.
    function modifyLiquidities(bytes calldata unlockData, uint256 deadline) external payable;

    function nextTokenId() external view returns (uint256);

    /// @return poolKey The position's pool. All fields are zero for a burned or unknown token.
    /// @return info Packed `PositionInfo`: poolId (25 bytes) | tickUpper (24 bits) | tickLower (24 bits) |
    /// hasSubscriber (8 bits).
    function getPoolAndPositionInfo(uint256 tokenId) external view returns (PoolKey memory poolKey, uint256 info);

    function getPositionLiquidity(uint256 tokenId) external view returns (uint128 liquidity);

    function ownerOf(uint256 tokenId) external view returns (address);

    function getApproved(uint256 tokenId) external view returns (address);

    function subscriber(uint256 tokenId) external view returns (address);

    /// @notice The current locker during `modifyLiquidities`, otherwise address(0).
    function msgSender() external view returns (address);

    function poolManager() external view returns (address);

    function permit2() external view returns (address);
}

/// @notice The Permit2 allowance functions the v4 position driver uses.
interface IPermit2Allowance {
    /// @dev `expiration == 0` means the allowance expires at the end of the current block timestamp.
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;

    function allowance(address user, address token, address spender)
        external
        view
        returns (uint160 amount, uint48 expiration, uint48 nonce);
}
