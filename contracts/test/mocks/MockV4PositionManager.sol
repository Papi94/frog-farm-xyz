// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";

/// @notice PoolManager stand-in that serves slot0 through `extsload`, as `StateLibrary` reads it.
contract MockV4PoolManager {
    /// @dev `StateLibrary.POOLS_SLOT`.
    bytes32 internal constant POOLS_SLOT = bytes32(uint256(6));
    mapping(bytes32 slot => bytes32) internal slots;

    function setSlot0(PoolId id, uint160 sqrtPriceX96, int24 tick) external {
        bytes32 slot = keccak256(abi.encodePacked(PoolId.unwrap(id), POOLS_SLOT));
        slots[slot] = bytes32(uint256(sqrtPriceX96) | (uint256(uint24(tick)) << 160));
    }

    function extsload(bytes32 slot) external view returns (bytes32) {
        return slots[slot];
    }
}

/// @notice Permit2 allowance stand-in.
contract MockPermit2 {
    struct Allowance {
        uint160 amount;
        uint48 expiration;
        uint48 nonce;
    }

    mapping(address user => mapping(address token => mapping(address spender => Allowance))) internal allowances;

    function approve(address token, address spender, uint160 amount, uint48 expiration) external {
        allowances[msg.sender][token][spender] =
            Allowance(amount, expiration == 0 ? uint48(block.timestamp) : expiration, 0);
    }

    function allowance(address user, address token, address spender) external view returns (uint160, uint48, uint48) {
        Allowance memory a = allowances[user][token][spender];
        return (a.amount, a.expiration, a.nonce);
    }
}

/// @notice PositionManager stand-in for the driver's views and pre-call checks. `modifyLiquidities` always reverts,
/// so a test that reaches it proves the driver did not refuse the call first. Live calls run on the Base fork tests.
contract MockV4PositionManager {
    address public poolManager;
    address public permit2;
    uint256 public nextTokenId = 1;

    struct Position {
        PoolKey key;
        int24 tickLower;
        int24 tickUpper;
        uint128 liquidity;
        address owner;
        address approved;
        address subscriber;
    }

    mapping(uint256 tokenId => Position) internal positions;

    error Unexpected();

    constructor(address poolManager_, address permit2_) {
        (poolManager, permit2) = (poolManager_, permit2_);
    }

    function setPosition(uint256 tokenId, PoolKey calldata key, int24 lo, int24 hi, uint128 liquidity, address owner)
        external
    {
        Position storage p = positions[tokenId];
        (p.key, p.tickLower, p.tickUpper, p.liquidity, p.owner) = (key, lo, hi, liquidity, owner);
    }

    function setApproved(uint256 tokenId, address a) external {
        positions[tokenId].approved = a;
    }

    function setSubscriber(uint256 tokenId, address s) external {
        positions[tokenId].subscriber = s;
    }

    function modifyLiquidities(bytes calldata, uint256) external payable {
        revert Unexpected();
    }

    function getPoolAndPositionInfo(uint256 tokenId) external view returns (PoolKey memory key, uint256 info) {
        Position storage p = positions[tokenId];
        key = p.key;
        // poolId (25 bytes) | tickUpper (24 bits) | tickLower (24 bits) | hasSubscriber (8 bits)
        info = (uint256(PoolId.unwrap(key.toId())) & ~uint256(type(uint56).max)) | (uint256(uint24(p.tickUpper)) << 32)
            | (uint256(uint24(p.tickLower)) << 8) | (p.subscriber != address(0) ? 1 : 0);
    }

    function getPositionLiquidity(uint256 tokenId) external view returns (uint128) {
        return positions[tokenId].liquidity;
    }

    function ownerOf(uint256 tokenId) external view returns (address owner) {
        owner = positions[tokenId].owner;
        require(owner != address(0), "NOT_MINTED");
    }

    function getApproved(uint256 tokenId) external view returns (address) {
        return positions[tokenId].approved;
    }

    function subscriber(uint256 tokenId) external view returns (address) {
        return positions[tokenId].subscriber;
    }
}
