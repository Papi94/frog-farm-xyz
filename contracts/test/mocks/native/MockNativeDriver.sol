// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {IPositionDriver, PoolKey} from "../../../src/interfaces/IPositionDriver.sol";
import {PositionMath} from "../../../src/libraries/PositionMath.sol";

/// @notice Minimal position manager for native-ETH accounting tests. A mint is paid in ETH, takes only the
/// liquidity-implied amount, and sweeps the rest plus any stray ETH it holds back to the caller, like a v4 mint with
/// SWEEP. Only token0 = native ETH deposits are supported.
contract MockNativePositionManager {
    struct Pos {
        address owner;
        int24 lower;
        int24 upper;
        uint128 liquidity;
    }

    uint160 public sqrtPriceX96;
    int24 public tick;
    uint256 public nextId = 1;
    mapping(uint256 => Pos) public pos;

    receive() external payable {}

    function setTick(int24 t) external {
        tick = t;
        sqrtPriceX96 = TickMath.getSqrtPriceAtTick(t);
    }

    function mint(int24 lower, int24 upper) external payable returns (uint256 id) {
        require(tick < lower, "in range");
        uint160 a = TickMath.getSqrtPriceAtTick(lower);
        uint160 b = TickMath.getSqrtPriceAtTick(upper);
        uint128 liquidity = uint128(FullMath.mulDiv(msg.value, FullMath.mulDiv(a, b, 1 << 96), b - a));
        uint256 required = PositionMath.oneSidedDeposit(lower, upper, liquidity, true);
        id = nextId++;
        pos[id] = Pos(msg.sender, lower, upper, liquidity);
        // Sweep: everything this contract holds beyond the required amount goes back to the payer.
        (bool ok,) = msg.sender.call{value: address(this).balance - required}("");
        require(ok);
    }

    function burn(uint256 id, address token1) external {
        Pos memory p = pos[id];
        require(p.owner == msg.sender, "owner");
        (uint256 a0, uint256 a1) = PositionMath.principal(sqrtPriceX96, p.lower, p.upper, p.liquidity);
        delete pos[id];
        if (a1 > 0) IERC20(token1).transfer(msg.sender, a1);
        (bool ok,) = msg.sender.call{value: a0}("");
        require(ok);
    }
}

/// @notice Test driver for a hookless native-ETH pool backed by `MockNativePositionManager`.
contract MockNativeDriver is IPositionDriver {
    MockNativePositionManager public immutable pm;
    address private immutable self = address(this);

    constructor(MockNativePositionManager pm_) {
        pm = pm_;
    }

    function validatePool(PoolKey calldata pool) external pure returns (bytes32) {
        return keccak256(abi.encode(pool));
    }

    function poolPrice(PoolKey calldata) external view returns (uint160, int24) {
        return (pm.sqrtPriceX96(), pm.tick());
    }

    function positionInfo(uint256 tokenId) external view returns (bytes32, int24, int24, uint128) {
        (, int24 lower, int24 upper, uint128 liquidity) = pm.pos(tokenId);
        return (poolId, lower, upper, liquidity);
    }

    bytes32 public poolId;

    function setPoolId(bytes32 id) external {
        poolId = id;
    }

    function custody(uint256 tokenId) external view returns (address owner, bool encumbered) {
        (owner,,,) = pm.pos(tokenId);
        return (owner, false);
    }

    function allowancesClear(address, address) external pure returns (bool) {
        return true;
    }

    function owedFees(uint256) external pure returns (uint256, uint256) {
        return (0, 0);
    }

    function mint(MintParams calldata p) external returns (uint256 tokenId, uint128 liquidity) {
        require(address(this) != self, "delegatecall only");
        require(p.pool.token0 == address(0) && p.amount1Desired == 0, "native token0 deposits only");
        tokenId = pm.mint{value: p.amount0Desired}(p.tickLower, p.tickUpper);
        (,,, liquidity) = pm.pos(tokenId);
    }

    function collectFees(PoolKey calldata, uint256, uint256) external view returns (uint256, uint256) {
        require(address(this) != self, "delegatecall only");
        return (0, 0);
    }

    function burn(PoolKey calldata pool, uint256 tokenId, uint128, uint256, uint256, uint256)
        external
        returns (uint256, uint256)
    {
        require(address(this) != self, "delegatecall only");
        pm.burn(tokenId, pool.token1);
        return (0, 0);
    }
}
