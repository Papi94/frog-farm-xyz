// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {FrogVault} from "../src/FrogVault.sol";
import {PriceFloor} from "../src/libraries/PriceFloor.sol";
import {HederaDemo} from "../script/HederaDemo.s.sol";
import {MockAggregator} from "./mocks/MockAggregator.sol";

/// @dev Exposes the record writer, which `run` only calls while broadcasting.
contract HederaDemoHarness is HederaDemo {
    function exposedWriteRecord(DemoConfig memory c, DemoResult memory r) external returns (string memory) {
        return _writeRecord(_record(c, r), "hedera-demo");
    }
}

/// @notice Runs the Hedera demo flow end to end against mock feeds. Nothing is broadcast: forge tests only record
/// broadcast calls and use them to set the sender.
contract HederaDemoTest is Test {
    address internal owner = makeAddr("owner");
    address internal operator = makeAddr("operator");

    HederaDemoHarness internal demo;
    MockAggregator internal btcFeed;
    MockAggregator internal usdcFeed;

    function setUp() public {
        vm.warp(1_800_000_000);
        demo = new HederaDemoHarness();
        // Prices like the Hedera testnet feeds on 2026-12-04.
        btcFeed = new MockAggregator(8, 52_146e8);
        usdcFeed = new MockAggregator(8, 0.9998e8);
    }

    function _config() internal view returns (HederaDemo.DemoConfig memory c) {
        c = demo.defaultConfig(owner, operator);
        c.btcUsdFeed = address(btcFeed);
        c.usdcUsdFeed = address(usdcFeed);
    }

    function test_demoFlow_permitsSwapThenRejectsOverLimitAndRevoked() public {
        HederaDemo.DemoConfig memory c = _config();
        HederaDemo.DemoResult memory r = demo.runDemo(c);
        FrogVault vault = r.vault;

        // The owner's single multicall set up the adapter, both tokens and the grant.
        assertEq(vault.owner(), owner);
        assertEq(vault.sequencerUptimeFeed(), address(0));
        assertTrue(vault.isAdapterEnabled(address(r.adapter)));
        FrogVault.TokenConfig memory t = vault.getToken(address(r.tWBTC));
        assertTrue(t.allowed);
        assertFalse(t.oracleCheckDisabled);
        assertEq(t.feed, address(btcFeed));
        assertEq(t.maxSpreadBps, 100);
        assertEq(t.maxStaleness, 25 hours);
        assertEq(vault.getToken(address(r.tUSDC)).feed, address(usdcFeed));
        assertTrue(vault.isRouteAllowed(r.grantId, keccak256(abi.encodePacked(address(r.tUSDC), address(r.tWBTC)))));

        // The permitted swap delivered tWBTC to the vault above the oracle floor and counted against the budget.
        assertEq(r.tWBTC.decimals(), 8);
        assertEq(r.tUSDC.decimals(), 6);
        assertGt(r.amountOut, 0);
        assertGe(r.amountOut, r.oracleFloor);
        assertEq(r.tWBTC.balanceOf(address(vault)), r.amountOut);
        assertEq(r.tUSDC.balanceOf(address(vault)), c.vaultDeposit - c.tradeAmount);
        assertEq(r.tWBTC.balanceOf(address(r.adapter)), c.adapterInventory - r.amountOut);
        assertEq(r.tUSDC.balanceOf(operator), 0);
        assertEq(r.tWBTC.balanceOf(operator), 0);

        FrogVault.Grant memory g = vault.getGrant(r.grantId);
        assertEq(g.operator, operator);
        assertEq(g.spent, c.tradeAmount);
        assertTrue(g.revoked);

        assertEq(r.overLimitError, FrogVault.AmountAboveTradeLimit.selector);
        assertEq(r.revokedError, FrogVault.GrantRevokedError.selector);
    }

    function test_demoFlow_rejectionsAlsoHoldWhenReplayed() public {
        HederaDemo.DemoResult memory r = demo.runDemo(_config());
        uint256 deadline = block.timestamp + 10 minutes;

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.GrantRevokedError.selector, r.grantId));
        r.vault.execute(r.grantId, 50e6, 0, r.route, deadline);

        // The owner cannot be impersonated by the operator to undo the revocation or move funds.
        uint256[] memory ids = new uint256[](1);
        ids[0] = r.grantId;
        vm.startPrank(operator);
        vm.expectRevert();
        r.vault.withdraw(address(r.tUSDC), operator, 1);
        vm.expectRevert();
        r.vault.ownerExecute(new FrogVault.Call[](0));
        vm.stopPrank();
    }

    function test_demoFlow_deploysMockFeedsWhenNoneConfigured() public {
        HederaDemo.DemoConfig memory c = demo.defaultConfig(owner, operator);
        HederaDemo.DemoResult memory r = demo.runDemo(c);
        assertTrue(r.btcUsdFeed != address(0) && r.btcUsdFeed.code.length > 0);
        assertTrue(r.usdcUsdFeed != address(0) && r.usdcUsdFeed.code.length > 0);
        // 50 tUSDC at 100,000 USD/BTC less the adapter's 50 bps.
        assertEq(r.amountOut, 49_750);
    }

    function test_demoFlow_ownerCanAlsoBeOperator() public {
        HederaDemo.DemoConfig memory c = _config();
        c.operator = owner;
        HederaDemo.DemoResult memory r = demo.runDemo(c);
        assertEq(r.vault.getGrant(r.grantId).operator, owner);
        assertEq(r.revokedError, FrogVault.GrantRevokedError.selector);
    }

    function test_demoFlow_failsLoudlyOnStaleFeed() public {
        btcFeed.set(52_146e8, block.timestamp - 25 hours - 1);
        HederaDemo.DemoConfig memory c = _config();
        vm.expectRevert(abi.encodeWithSelector(PriceFloor.StalePrice.selector, address(btcFeed)));
        demo.runDemo(c);
    }

    function test_writeRecord_localChain() public {
        HederaDemo.DemoConfig memory c = _config();
        HederaDemo.DemoResult memory r = demo.runDemo(c);
        string memory path = demo.exposedWriteRecord(c, r);

        string memory json = vm.readFile(path);
        vm.removeFile(path);
        // Keep the gitignored 31337/ directory: removing it could race the other suite writing its record.
        assertEq(vm.parseJsonAddress(json, ".frogVault"), address(r.vault));
        assertEq(vm.parseJsonAddress(json, ".operator"), operator);
        assertEq(vm.parseJsonUint(json, ".grantId"), r.grantId);
        assertEq(vm.parseJsonUint(json, ".tradeAmountOut"), r.amountOut);
        assertEq(bytes4(vm.parseJsonBytes32(json, ".revokedError")), FrogVault.GrantRevokedError.selector);
    }
}
