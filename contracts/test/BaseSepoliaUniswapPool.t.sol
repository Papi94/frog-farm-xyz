// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {DemoToken} from "../src/demo/DemoToken.sol";
import {BaseSepoliaUniswapPool} from "../script/BaseSepoliaUniswapPool.s.sol";
import {MockAggregator} from "./mocks/MockAggregator.sol";

/// @notice The pool initialization price equals the Chainlink BTC / USD over USDC / USD price, in either token order.
contract BaseSepoliaUniswapPoolTest is Test {
    BaseSepoliaUniswapPool internal script;
    MockAggregator internal usdcFeed;
    MockAggregator internal btcFeed;

    function setUp() public {
        vm.warp(1_800_000_000);
        script = new BaseSepoliaUniswapPool();
        usdcFeed = new MockAggregator(8, 0.99965747e8);
        btcFeed = new MockAggregator(8, 49_483.91781158e8);
    }

    function _addrs(DemoToken a, DemoToken b) internal view returns (BaseSepoliaUniswapPool.Addrs memory x) {
        x.tUSDC = a;
        x.tWBTC = b;
        x.usdcFeed = address(usdcFeed);
        x.btcFeed = address(btcFeed);
    }

    /// @dev tUSDC (whole) per tWBTC (whole) that a sqrtPriceX96 encodes, scaled by 1e8.
    function _tusdcPerBtcE8(uint160 sqrtP, bool usdcIs0) internal pure returns (uint256) {
        uint256 priceX192 = uint256(sqrtP) * uint256(sqrtP); // token1 raw per token0 raw, Q192
        // usdcIs0: price = tWBTC raw per tUSDC raw, so tUSDC per tWBTC = 100 / price. Otherwise price = tUSDC raw per
        // tWBTC raw, so tUSDC per tWBTC = 100 * price.
        return usdcIs0 ? Math.mulDiv(100 * 1e8, 1 << 192, priceX192) : Math.mulDiv(priceX192, 100 * 1e8, 1 << 192);
    }

    function test_initPriceMatchesChainlinkInBothTokenOrders() public {
        uint256 want = uint256(49_483.91781158e8) * 1e8 / 0.99965747e8;
        address low = address(0x1000);
        address high = address(0xF000);
        for (uint256 i; i < 2; ++i) {
            (address ua, address ub) = i == 0 ? (low, high) : (address(0xF001), address(0x1001));
            deployCodeTo(
                "DemoToken.sol:DemoToken", abi.encode("Frog Farm Demo USDC", "tUSDC", uint8(6), address(this)), ua
            );
            deployCodeTo(
                "DemoToken.sol:DemoToken",
                abi.encode("Frog Farm Demo Wrapped BTC", "tWBTC", uint8(8), address(this)),
                ub
            );
            DemoToken a = DemoToken(ua);
            DemoToken b = DemoToken(ub);
            bool usdcIs0 = i == 0;
            assertEq(usdcIs0, ua < ub);
            (uint160 sqrtP, int256 btc, int256 usdc) = script.sqrtPriceAtOracle(_addrs(a, b));
            assertEq(btc, 49_483.91781158e8);
            assertEq(usdc, 0.99965747e8);
            assertApproxEqRel(_tusdcPerBtcE8(sqrtP, usdcIs0), want, 1e9); // within 1e-9
        }
    }

    function test_staleFeedIsRefused() public {
        DemoToken a = new DemoToken("Frog Farm Demo USDC", "tUSDC", 6, address(this));
        DemoToken b = new DemoToken("Frog Farm Demo Wrapped BTC", "tWBTC", 8, address(this));
        btcFeed.set(49_000e8, block.timestamp - 26 hours);
        vm.expectRevert(abi.encodeWithSelector(BaseSepoliaUniswapPool.BadFeed.selector, address(btcFeed)));
        script.sqrtPriceAtOracle(_addrs(a, b));
    }
}
