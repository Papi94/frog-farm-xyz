// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {DemoToken} from "../src/demo/DemoToken.sol";
import {TestnetFaucet} from "../src/TestnetFaucet.sol";
import {TestnetDemoAssets} from "../script/TestnetDemoAssets.s.sol";
import {MockAggregator} from "./mocks/MockAggregator.sol";

/// @notice Runs the testnet demo asset deployment on Base Sepolia's chain ID against mock feeds with the prices of
/// the Base Sepolia Chainlink feeds on 2026-12-05. Nothing is broadcast.
contract TestnetDemoAssetsTest is Test {
    address internal owner = makeAddr("owner");
    address internal visitor = makeAddr("visitor");

    TestnetDemoAssets internal script;
    MockAggregator internal usdcFeed;
    MockAggregator internal btcFeed;
    MockAggregator internal ethFeed;
    MockAggregator internal linkFeed;

    function setUp() public {
        vm.chainId(84_532);
        vm.warp(1_800_000_000);
        script = new TestnetDemoAssets();
        usdcFeed = new MockAggregator(8, 0.99965747e8);
        btcFeed = new MockAggregator(8, 49_028.40789907e8);
        ethFeed = new MockAggregator(8, 1_540.28030878e8);
        linkFeed = new MockAggregator(8, 8.19467791e8);
    }

    function _assets() internal view returns (TestnetDemoAssets.Asset[] memory) {
        return script.assets(address(usdcFeed), address(btcFeed), address(ethFeed), address(linkFeed));
    }

    function _deploy() internal returns (TestnetDemoAssets.Result memory r) {
        r = script.deploy(owner, address(0), _assets());
    }

    function test_matchesTheHederaTokenSet() public view {
        TestnetDemoAssets.Asset[] memory a = _assets();
        assertEq(a.length, 4);
        string[4] memory symbols = ["tUSDC", "tWBTC", "tWETH", "tLINK"];
        uint8[4] memory decimals = [6, 8, 18, 18];
        for (uint256 i; i < 4; ++i) {
            assertEq(a[i].symbol, symbols[i]);
            assertEq(a[i].decimals, decimals[i]);
        }
    }

    function test_deploysTokensAdapterInventoryAndFaucet() public {
        TestnetDemoAssets.Asset[] memory a = _assets();
        TestnetDemoAssets.Result memory r = _deploy();

        assertEq(r.adapter.owner(), owner);
        assertEq(r.adapter.spreadBps(), 50);
        assertEq(r.adapter.sequencerUptimeFeed(), address(0));
        for (uint256 i; i < a.length; ++i) {
            DemoToken t = r.tokens[i];
            assertEq(t.symbol(), a[i].symbol);
            assertEq(t.name(), a[i].name);
            assertEq(t.decimals(), a[i].decimals);
            assertEq(t.owner(), owner);
            assertEq(t.balanceOf(address(r.adapter)), a[i].inventory);
            (address feed, uint32 staleness) = r.adapter.feeds(address(t));
            assertEq(feed, a[i].feed);
            assertEq(staleness, 25 hours);
        }
        // One whole token in tUSDC at the feed prices, less the adapter's 50 bps spread.
        assertApproxEqRel(r.quotes[1], _expectedQuote(49_028.40789907e8), 1e12);
        assertApproxEqRel(r.quotes[2], _expectedQuote(1_540.28030878e8), 1e12);
        assertApproxEqRel(r.quotes[3], _expectedQuote(8.19467791e8), 1e12);

        TestnetFaucet f = r.faucet;
        assertEq(f.owner(), owner);
        assertEq(address(f.tokenA()), address(r.tokens[0]));
        assertEq(address(f.tokenB()), address(r.tokens[1]));
        assertEq(f.amountA(), 1_000e6);
        assertEq(f.amountB(), 0.01e8);
        assertEq(r.tokens[0].balanceOf(address(f)), 1_000_000e6);
        assertEq(r.tokens[1].balanceOf(address(f)), 10e8);
    }

    function _expectedQuote(uint256 priceE8) internal pure returns (uint256) {
        return priceE8 * 1e6 / 0.99965747e8 * 9950 / 10_000;
    }

    function test_vaultBuysAndSellsEveryAssetAtOrAboveTheOracleFloor() public {
        TestnetDemoAssets.Result memory r = _deploy();
        (r.simBuyOut, r.simSellOut) = script.simulateVaultTrades(owner, address(0), r);
        for (uint256 i = 1; i < r.tokens.length; ++i) {
            // 50 tUSDC buys about $49.75 of the asset (50 bps spread). Selling it back costs the spread again, and so
            // does the quote, so both come to about 49.50 tUSDC.
            uint256 roundTrip = 50e6 * 9950 / 10_000 * 9950 / 10_000;
            assertApproxEqRel(r.simBuyOut[i] * r.quotes[i] / 10 ** r.tokens[i].decimals(), roundTrip, 0.001e18);
            assertApproxEqRel(r.simSellOut[i], roundTrip, 0.001e18);
        }
    }

    function test_faucetDispensesToAVisitor() public {
        TestnetDemoAssets.Result memory r = _deploy();
        vm.prank(visitor);
        r.faucet.claim();
        assertEq(r.tokens[0].balanceOf(visitor), 1_000e6);
        assertEq(r.tokens[1].balanceOf(visitor), 0.01e8);
        vm.prank(visitor);
        vm.expectRevert(abi.encodeWithSelector(TestnetFaucet.ClaimTooSoon.selector, block.timestamp + 24 hours));
        r.faucet.claim();
    }

    function test_staleFeedFailsTheDeployCheck() public {
        TestnetDemoAssets.Asset[] memory a = _assets();
        linkFeed.set(8.19e8, block.timestamp - 26 hours);
        vm.expectRevert();
        script.deploy(owner, address(0), a);
    }

    function test_refusesAChainOtherThanTheTestnets() public {
        vm.chainId(8453);
        vm.expectRevert(abi.encodeWithSelector(TestnetDemoAssets.UnsupportedChain.selector, 8453));
        script.run();
    }
}
