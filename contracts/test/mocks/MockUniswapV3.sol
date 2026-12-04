// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolGuardMath} from "../../src/libraries/PoolGuardMath.sol";
import {ISwapRouter02} from "../../src/adapters/UniswapV3Adapter.sol";
import {MockERC20} from "./MockERC20.sol";

/// @notice Uniswap v3 pool stand-in with a scripted spot price and TWAP. The factory deploys it with CREATE2 from
/// constructor-free init code, so the adapter finds it at the same computed address it would find a real pool.
/// `observe` returns cumulatives whose mean over any window is `twapTick`, and reverts with "OLD" for a window
/// longer than `historySeconds`, like a real pool whose oldest observation is that recent.
contract MockV3Pool {
    address public token0;
    address public token1;
    uint24 public fee;
    address internal immutable deployer;

    uint160 public sqrtPriceX96;
    int24 public spotTick;
    int24 public twapTick;
    uint16 public cardinality = 100;
    uint32 public historySeconds = 1 hours;
    /// @dev Arbitrary negative cumulative so mean ticks also exercise rounding toward negative infinity.
    int56 internal constant BASE_CUMULATIVE = -123_456_789;

    constructor() {
        deployer = msg.sender;
    }

    function initialize(address token0_, address token1_, uint24 fee_) external {
        require(msg.sender == deployer && token0 == address(0), "init");
        (token0, token1, fee) = (token0_, token1_, fee_);
    }

    /// @notice Sets the spot price only, as a large swap in the current block would: the TWAP does not move yet.
    function setSpot(int24 tick) public {
        spotTick = tick;
        sqrtPriceX96 = TickMath.getSqrtPriceAtTick(tick);
    }

    function setTwap(int24 tick) public {
        twapTick = tick;
    }

    /// @notice Sets spot and TWAP together, as a price that has held for the whole window.
    function setPrice(int24 tick) external {
        setSpot(tick);
        setTwap(tick);
    }

    function setHistory(uint16 cardinality_, uint32 historySeconds_) external {
        (cardinality, historySeconds) = (cardinality_, historySeconds_);
    }

    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (sqrtPriceX96, spotTick, 0, cardinality, cardinality, 0, true);
    }

    function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory c, uint160[] memory s) {
        c = new int56[](secondsAgos.length);
        s = new uint160[](secondsAgos.length);
        for (uint256 i; i < secondsAgos.length; ++i) {
            require(secondsAgos[i] <= historySeconds, "OLD");
            c[i] = BASE_CUMULATIVE - int56(twapTick) * int56(uint56(secondsAgos[i]));
        }
    }
}

contract MockV3Factory {
    mapping(address => mapping(address => mapping(uint24 => address))) public getPool;

    function createPool(address a, address b, uint24 fee) external returns (MockV3Pool pool) {
        (address t0, address t1) = a < b ? (a, b) : (b, a);
        pool = new MockV3Pool{salt: keccak256(abi.encode(t0, t1, fee))}();
        pool.initialize(t0, t1, fee);
        getPool[t0][t1][fee] = address(pool);
        getPool[t1][t0][fee] = address(pool);
    }

    function initCodeHash() external pure returns (bytes32) {
        return keccak256(type(MockV3Pool).creationCode);
    }
}

/// @notice SwapRouter02 stand-in: fills an exact-input path at each pool's spot price less its fee and a scripted
/// price impact, by keeping the input and minting the output. Reverts like the real router below the minimum.
contract MockSwapRouter02 {
    address public immutable factory;
    uint256 public impactBps;
    /// @dev Share of amountIn the swap consumes, as a v3 swap that reaches its price limit consumes less.
    uint256 public consumeBps = 10_000;
    uint256 public lastAmountOutMinimum;

    constructor(address factory_) {
        factory = factory_;
    }

    function setImpactBps(uint256 bps) external {
        impactBps = bps;
    }

    function setConsumeBps(uint256 bps) external {
        consumeBps = bps;
    }

    function exactInput(ISwapRouter02.ExactInputParams calldata p) external returns (uint256 amountOut) {
        lastAmountOutMinimum = p.amountOutMinimum;
        address tokenIn = address(bytes20(p.path[:20]));
        amountOut = p.amountIn * consumeBps / 10_000;
        // Like the real router's TransferHelper, accept tokens whose transferFrom returns nothing.
        SafeERC20.safeTransferFrom(IERC20(tokenIn), msg.sender, address(this), amountOut);
        address tokenOut;
        for (uint256 o; o + 20 < p.path.length; o += 23) {
            address a = address(bytes20(p.path[o:o + 20]));
            uint24 fee = uint24(bytes3(p.path[o + 20:o + 23]));
            tokenOut = address(bytes20(p.path[o + 23:o + 43]));
            MockV3Pool pool = MockV3Pool(MockV3Factory(factory).getPool(a, tokenOut, fee));
            amountOut = PoolGuardMath.quoteAtSqrtPrice(
                pool.sqrtPriceX96(), PoolGuardMath.lessFee(amountOut, fee), a < tokenOut
            );
        }
        amountOut = amountOut * (10_000 - impactBps) / 10_000;
        require(amountOut >= p.amountOutMinimum, "Too little received");
        MockERC20(tokenOut).mint(p.recipient, amountOut);
    }
}

/// @notice ERC20 that burns 1% of every transfer, to test the adapter's received-input check.
contract MockFeeERC20 is MockERC20 {
    constructor(string memory name_, string memory symbol_, uint8 decimals_) MockERC20(name_, symbol_, decimals_) {}

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = value / 100;
            super._update(from, address(0), fee);
            value -= fee;
        }
        super._update(from, to, value);
    }
}
