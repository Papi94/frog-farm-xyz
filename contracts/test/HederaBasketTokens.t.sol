// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {DemoToken} from "../src/demo/DemoToken.sol";
import {OracleSwapAdapter} from "../src/demo/OracleSwapAdapter.sol";
import {HederaBasketTokens} from "../script/HederaBasketTokens.s.sol";
import {MockAggregator} from "./mocks/MockAggregator.sol";

/// @notice Runs the basket token deployment against mock feeds with the prices of the Hedera testnet feeds on
/// 2026-12-04. Nothing is broadcast.
contract HederaBasketTokensTest is Test {
    address internal owner = makeAddr("owner");
    address internal vault = makeAddr("vault");

    HederaBasketTokens internal script;
    OracleSwapAdapter internal adapter;
    DemoToken internal tUSDC;
    MockAggregator internal ethFeed;
    MockAggregator internal hbarFeed;
    MockAggregator internal linkFeed;

    function setUp() public {
        vm.warp(1_800_000_000);
        script = new HederaBasketTokens();
        adapter = new OracleSwapAdapter(owner, address(0), 50);
        tUSDC = new DemoToken("Frog Farm Demo USDC", "tUSDC", 6, owner);
        MockAggregator usdcFeed = new MockAggregator(8, 0.9998e8);
        ethFeed = new MockAggregator(8, 1_544.21e8);
        hbarFeed = new MockAggregator(8, 0.0488568e8);
        linkFeed = new MockAggregator(8, 8.4406e8);
        vm.prank(owner);
        adapter.setFeed(address(tUSDC), address(usdcFeed), 25 hours);
    }

    function _assets() internal view returns (HederaBasketTokens.Asset[] memory) {
        return script.basket(address(ethFeed), address(hbarFeed), address(linkFeed));
    }

    function test_deploysFundsAndPricesEachToken() public {
        HederaBasketTokens.Asset[] memory assets = _assets();
        HederaBasketTokens.Result memory r = script.deployBasket(owner, adapter, address(tUSDC), assets);

        assertEq(r.tokens.length, 3);
        string[3] memory symbols = ["tWETH", "tHBAR", "tLINK"];
        uint8[3] memory decimals = [18, 8, 18];
        for (uint256 i; i < 3; ++i) {
            DemoToken t = r.tokens[i];
            assertEq(t.symbol(), symbols[i]);
            assertEq(t.decimals(), decimals[i]);
            assertEq(t.owner(), owner);
            assertEq(t.balanceOf(address(adapter)), assets[i].inventory);
            (address feed, uint32 staleness) = adapter.feeds(address(t));
            assertEq(feed, assets[i].feed);
            assertEq(staleness, 25 hours);
        }
        // One whole token in tUSDC at the feed prices, less the adapter's 50 bps spread.
        assertApproxEqRel(r.quotes[0], _expectedQuote(1_544.21e8), 1e12);
        assertApproxEqRel(r.quotes[1], _expectedQuote(0.0488568e8), 1e12);
        assertApproxEqRel(r.quotes[2], _expectedQuote(8.4406e8), 1e12);
        // Inventory is worth roughly $1,000 per asset.
        for (uint256 i; i < 3; ++i) {
            uint256 usd = adapter.quote(address(r.tokens[i]), address(tUSDC), assets[i].inventory) / 1e6;
            assertGt(usd, 900);
            assertLt(usd, 1_100);
        }
    }

    /// @dev tUSDC (6 decimals) for one whole token at an 8-decimal USD price, with tUSDC at $0.9998 and the 50 bps
    /// spread.
    function _expectedQuote(uint256 priceE8) internal pure returns (uint256) {
        return priceE8 * 1e6 / 0.9998e8 * 9950 / 10_000;
    }

    function test_vaultCanBuyFromTheNewInventory() public {
        HederaBasketTokens.Result memory r = script.deployBasket(owner, adapter, address(tUSDC), _assets());
        DemoToken tWETH = r.tokens[0];
        vm.prank(owner);
        tUSDC.mint(vault, 100e6);
        vm.startPrank(vault);
        tUSDC.approve(address(adapter), 100e6);
        uint256 out = adapter.swap(
            address(tUSDC), address(tWETH), 100e6, 1, vault, abi.encodePacked(address(tUSDC), address(tWETH))
        );
        vm.stopPrank();
        assertEq(tWETH.balanceOf(vault), out);
        uint256 expected = uint256(100e18) * 0.9998e8 / 1_544.21e8 * 9950 / 10_000;
        assertApproxEqRel(out, expected, 1e12);
    }

    function test_revertsUnlessOwnerOwnsAdapter() public {
        HederaBasketTokens.Asset[] memory assets = _assets();
        vm.expectRevert(abi.encodeWithSelector(HederaBasketTokens.NotAdapterOwner.selector, owner, address(this)));
        script.deployBasket(address(this), adapter, address(tUSDC), assets);
    }

    function test_revertsOnAStaleFeed() public {
        HederaBasketTokens.Asset[] memory assets = _assets();
        hbarFeed.set(0.0488568e8, block.timestamp - 26 hours);
        vm.expectRevert();
        script.deployBasket(owner, adapter, address(tUSDC), assets);
    }
}
