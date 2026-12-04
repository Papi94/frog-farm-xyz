// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {FrogVault} from "../src/FrogVault.sol";
import {FrogVaultFactory} from "../src/FrogVaultFactory.sol";
import {OracleSwapAdapter} from "../src/demo/OracleSwapAdapter.sol";
import {DemoToken} from "../src/demo/DemoToken.sol";
import {PriceFloor} from "../src/libraries/PriceFloor.sol";
import {MockAggregator} from "./mocks/MockAggregator.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Takes a 1% fee on every transfer, so the receiver gets less than the requested amount.
contract FeeOnTransferToken is ERC20 {
    constructor() ERC20("Fee", "FEE") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = value / 100;
            super._update(from, address(0), fee);
            value -= fee;
        }
        super._update(from, to, value);
    }
}

contract OracleSwapAdapterTest is Test {
    address internal owner = makeAddr("owner");
    address internal trader = makeAddr("trader");
    address internal attacker = makeAddr("attacker");

    OracleSwapAdapter internal adapter;
    DemoToken internal wbtc;
    DemoToken internal usdc;
    MockAggregator internal btcFeed;
    MockAggregator internal usdcFeed;

    uint16 internal constant SPREAD_BPS = 50;
    uint32 internal constant MAX_AGE = 25 hours;
    bytes internal buyRoute;
    bytes internal sellRoute;

    function setUp() public {
        vm.warp(1_800_000_000);
        wbtc = new DemoToken("Demo WBTC", "tWBTC", 8, owner);
        usdc = new DemoToken("Demo USDC", "tUSDC", 6, owner);
        btcFeed = new MockAggregator(8, 100_000e8);
        usdcFeed = new MockAggregator(8, 1e8);

        adapter = new OracleSwapAdapter(owner, address(0), SPREAD_BPS);
        vm.startPrank(owner);
        adapter.setFeed(address(wbtc), address(btcFeed), MAX_AGE);
        adapter.setFeed(address(usdc), address(usdcFeed), MAX_AGE);
        wbtc.mint(address(adapter), 1e8);
        usdc.mint(address(adapter), 100_000e6);
        usdc.mint(trader, 10_000e6);
        wbtc.mint(trader, 1e8);
        vm.stopPrank();

        buyRoute = abi.encodePacked(address(usdc), address(wbtc));
        sellRoute = abi.encodePacked(address(wbtc), address(usdc));
    }

    // ------------------------------------------------------------------
    // Pricing
    // ------------------------------------------------------------------

    function test_quote_appliesOraclePriceLessSpread() public view {
        // 50 USDC at 100,000 USD/BTC = 0.0005 BTC = 50,000 sats, less 50 bps.
        assertEq(adapter.quote(address(usdc), address(wbtc), 50e6), 49_750);
        // 0.0005 BTC = 50 USDC, less 50 bps.
        assertEq(adapter.quote(address(wbtc), address(usdc), 50_000), 49.75e6);
    }

    function test_quote_roundsDown() public {
        btcFeed.set(30_000e8, block.timestamp);
        // 1 USDC = 3,333.33 sats; 99.5% = 3,316.66 sats.
        assertEq(adapter.quote(address(usdc), address(wbtc), 1e6), 3_316);
    }

    function test_quote_rejectsStaleInvalidAndMissingFeeds() public {
        btcFeed.set(100_000e8, block.timestamp - MAX_AGE - 1);
        vm.expectRevert(abi.encodeWithSelector(PriceFloor.StalePrice.selector, address(btcFeed)));
        adapter.quote(address(usdc), address(wbtc), 1e6);

        btcFeed.set(0, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(PriceFloor.InvalidPrice.selector, address(btcFeed)));
        adapter.quote(address(usdc), address(wbtc), 1e6);

        DemoToken other = new DemoToken("Other", "OTH", 18, owner);
        vm.expectRevert(abi.encodeWithSelector(OracleSwapAdapter.FeedNotSet.selector, address(other)));
        adapter.quote(address(usdc), address(other), 1e6);

        vm.expectRevert(OracleSwapAdapter.SameToken.selector);
        adapter.quote(address(usdc), address(usdc), 1e6);
    }

    function test_quote_checksSequencerWhenConfigured() public {
        MockAggregator sequencer = new MockAggregator(0, 1); // answer 1 = down
        OracleSwapAdapter l2Adapter = new OracleSwapAdapter(owner, address(sequencer), SPREAD_BPS);
        vm.startPrank(owner);
        l2Adapter.setFeed(address(wbtc), address(btcFeed), MAX_AGE);
        l2Adapter.setFeed(address(usdc), address(usdcFeed), MAX_AGE);
        vm.stopPrank();

        vm.expectRevert(PriceFloor.SequencerDown.selector);
        l2Adapter.quote(address(usdc), address(wbtc), 1e6);

        sequencer.set(0, block.timestamp - 2 hours);
        assertEq(l2Adapter.quote(address(usdc), address(wbtc), 50e6), 49_750);
    }

    // ------------------------------------------------------------------
    // Swaps
    // ------------------------------------------------------------------

    function test_swap_pullsExactInputAndPaysOnlyCaller() public {
        uint256 adapterUsdcBefore = usdc.balanceOf(address(adapter));
        uint256 adapterWbtcBefore = wbtc.balanceOf(address(adapter));

        vm.startPrank(trader);
        usdc.approve(address(adapter), 50e6);
        vm.expectEmit(address(adapter));
        emit OracleSwapAdapter.Swapped(trader, trader, address(usdc), address(wbtc), 50e6, 49_750);
        uint256 out = adapter.swap(address(usdc), address(wbtc), 50e6, 49_750, trader, buyRoute);
        vm.stopPrank();

        assertEq(out, 49_750);
        assertEq(wbtc.balanceOf(trader), 1e8 + 49_750);
        assertEq(usdc.balanceOf(trader), 10_000e6 - 50e6);
        assertEq(usdc.balanceOf(address(adapter)), adapterUsdcBefore + 50e6);
        assertEq(wbtc.balanceOf(address(adapter)), adapterWbtcBefore - 49_750);
        assertEq(usdc.allowance(trader, address(adapter)), 0);
    }

    function test_swap_sellDirection() public {
        vm.startPrank(trader);
        wbtc.approve(address(adapter), 50_000);
        uint256 out = adapter.swap(address(wbtc), address(usdc), 50_000, 1, trader, sellRoute);
        vm.stopPrank();
        assertEq(out, 49.75e6);
        assertEq(usdc.balanceOf(trader), 10_000e6 + 49.75e6);
    }

    function test_swap_rejectsRouteThatDoesNotMatchPair() public {
        vm.startPrank(trader);
        usdc.approve(address(adapter), 50e6);
        vm.expectRevert(OracleSwapAdapter.InvalidRoute.selector);
        adapter.swap(address(usdc), address(wbtc), 50e6, 0, trader, sellRoute);
        vm.expectRevert(OracleSwapAdapter.InvalidRoute.selector);
        adapter.swap(address(usdc), address(wbtc), 50e6, 0, trader, abi.encodePacked(buyRoute, uint8(0)));
        vm.expectRevert(OracleSwapAdapter.InvalidRoute.selector);
        adapter.swap(address(usdc), address(wbtc), 50e6, 0, trader, "");
        vm.stopPrank();
    }

    function test_swap_rejectsOutputBelowMinimum() public {
        vm.startPrank(trader);
        usdc.approve(address(adapter), 50e6);
        vm.expectRevert(abi.encodeWithSelector(OracleSwapAdapter.InsufficientOutput.selector, 49_750, 49_751));
        adapter.swap(address(usdc), address(wbtc), 50e6, 49_751, trader, buyRoute);
        // Dust that rounds to zero output is rejected even with a zero minimum.
        vm.expectRevert(abi.encodeWithSelector(OracleSwapAdapter.InsufficientOutput.selector, 0, 0));
        adapter.swap(address(usdc), address(wbtc), 1, 0, trader, buyRoute);
        vm.stopPrank();
    }

    function test_swap_rejectsWhenInventoryShort() public {
        vm.prank(owner);
        usdc.mint(trader, 200_000e6);
        vm.startPrank(trader);
        usdc.approve(address(adapter), 200_000e6);
        // 200,000 USDC buys ~1.99 BTC but the adapter holds 1 BTC.
        vm.expectRevert(abi.encodeWithSelector(OracleSwapAdapter.InsufficientInventory.selector, 1e8, 1.99e8));
        adapter.swap(address(usdc), address(wbtc), 200_000e6, 0, trader, buyRoute);
        vm.stopPrank();
    }

    function test_swap_rejectsZeroAmount() public {
        vm.startPrank(trader);
        usdc.approve(address(adapter), 50e6);
        vm.expectRevert(OracleSwapAdapter.ZeroAmount.selector);
        adapter.swap(address(usdc), address(wbtc), 0, 0, trader, buyRoute);
        vm.stopPrank();
    }

    function test_swap_rejectsRecipientOtherThanCaller() public {
        vm.startPrank(trader);
        usdc.approve(address(adapter), 50e6);
        vm.expectRevert(OracleSwapAdapter.RecipientNotCaller.selector);
        adapter.swap(address(usdc), address(wbtc), 50e6, 0, attacker, buyRoute);
        vm.expectRevert(OracleSwapAdapter.RecipientNotCaller.selector);
        adapter.swap(address(usdc), address(wbtc), 50e6, 0, address(0), buyRoute);
        vm.stopPrank();
        assertEq(usdc.balanceOf(trader), 10_000e6);
        assertEq(wbtc.balanceOf(attacker), 0);
    }

    function test_swap_rejectsFeeOnTransferInput() public {
        FeeOnTransferToken fee = new FeeOnTransferToken();
        vm.prank(owner);
        adapter.setFeed(address(fee), address(usdcFeed), MAX_AGE);
        fee.mint(trader, 100e6);
        uint256 inventory = wbtc.balanceOf(address(adapter));

        vm.startPrank(trader);
        fee.approve(address(adapter), 50e6);
        vm.expectRevert(abi.encodeWithSelector(OracleSwapAdapter.InputShortfall.selector, 49.5e6, 50e6));
        adapter.swap(address(fee), address(wbtc), 50e6, 0, trader, abi.encodePacked(address(fee), address(wbtc)));
        vm.stopPrank();
        assertEq(wbtc.balanceOf(address(adapter)), inventory);
    }

    function test_swap_requiresCallerApproval() public {
        vm.prank(attacker);
        vm.expectRevert();
        adapter.swap(address(usdc), address(wbtc), 50e6, 0, attacker, buyRoute);
    }

    // ------------------------------------------------------------------
    // Owner controls
    // ------------------------------------------------------------------

    function test_ownerControls_areOwnerOnly() public {
        vm.startPrank(attacker);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        adapter.setFeed(address(wbtc), address(usdcFeed), MAX_AGE);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        adapter.setSpread(0);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        adapter.withdrawInventory(address(wbtc), attacker, 1);
        vm.stopPrank();
    }

    function test_ownerControls_validateInputs() public {
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(OracleSwapAdapter.SpreadTooHigh.selector, 1_001));
        adapter.setSpread(1_001);
        vm.expectRevert(OracleSwapAdapter.InvalidMaxStaleness.selector);
        adapter.setFeed(address(wbtc), address(btcFeed), 0);
        vm.expectRevert(OracleSwapAdapter.ZeroAddress.selector);
        adapter.setFeed(address(0), address(btcFeed), MAX_AGE);
        vm.expectRevert(OracleSwapAdapter.ZeroAddress.selector);
        adapter.withdrawInventory(address(wbtc), address(0), 1);

        adapter.setFeed(address(wbtc), address(0), 0);
        vm.stopPrank();
        vm.expectRevert(abi.encodeWithSelector(OracleSwapAdapter.FeedNotSet.selector, address(wbtc)));
        adapter.quote(address(usdc), address(wbtc), 1e6);

        vm.expectRevert(abi.encodeWithSelector(OracleSwapAdapter.SpreadTooHigh.selector, 1_001));
        new OracleSwapAdapter(owner, address(0), 1_001);
    }

    function test_refusesMainnets() public {
        uint256[3] memory mainnets = [uint256(8453), 295, 1];
        for (uint256 i; i < mainnets.length; ++i) {
            vm.chainId(mainnets[i]);
            vm.expectRevert(abi.encodeWithSelector(OracleSwapAdapter.UnsupportedChain.selector, mainnets[i]));
            new OracleSwapAdapter(owner, address(0), SPREAD_BPS);
        }
    }

    function test_withdrawInventory() public {
        vm.prank(owner);
        adapter.withdrawInventory(address(wbtc), owner, 0.4e8);
        assertEq(wbtc.balanceOf(owner), 0.4e8);
        assertEq(wbtc.balanceOf(address(adapter)), 0.6e8);
    }

    function test_demoToken_mintIsOwnerOnly() public {
        assertEq(wbtc.decimals(), 8);
        assertEq(usdc.decimals(), 6);
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        wbtc.mint(attacker, 1);
    }

    // ------------------------------------------------------------------
    // With a FrogVault
    // ------------------------------------------------------------------

    function _vaultWithGrant(uint16 tokenSpreadBps) internal returns (FrogVault vault, uint256 grantId) {
        vault = new FrogVaultFactory(address(0)).createVault(owner);
        vm.prank(owner);
        usdc.mint(address(vault), 1_000e6);

        FrogVault.TokenSetting[] memory tokens = new FrogVault.TokenSetting[](2);
        tokens[0] = FrogVault.TokenSetting(
            address(wbtc), FrogVault.TokenConfig(true, false, address(btcFeed), tokenSpreadBps, MAX_AGE)
        );
        tokens[1] = FrogVault.TokenSetting(
            address(usdc), FrogVault.TokenConfig(true, false, address(usdcFeed), tokenSpreadBps, MAX_AGE)
        );
        bytes32[] memory routes = new bytes32[](1);
        routes[0] = keccak256(buyRoute);
        FrogVault.GrantParams[] memory grants = new FrogVault.GrantParams[](1);
        grants[0] = FrogVault.GrantParams(
            trader,
            address(adapter),
            address(usdc),
            address(wbtc),
            100e6,
            300e6,
            uint64(block.timestamp + 1 days),
            4,
            6 hours,
            routes
        );

        vm.startPrank(owner);
        vault.setAdapter(address(adapter), true);
        vault.setTokens(tokens);
        grantId = vault.grant(grants)[0];
        vm.stopPrank();
    }

    function test_vault_executesThroughAdapterAboveOracleFloor() public {
        (FrogVault vault, uint256 grantId) = _vaultWithGrant(100);
        (bool checked, uint256 floor) = vault.priceFloor(grantId, 50e6);
        assertTrue(checked);
        assertEq(floor, 49_000); // 50,000 sats less 2 x 100 bps

        vm.prank(trader);
        uint256 out = vault.execute(grantId, 50e6, 0, buyRoute, block.timestamp);
        assertEq(out, 49_750);
        assertEq(wbtc.balanceOf(address(vault)), 49_750);
        assertEq(usdc.balanceOf(address(vault)), 950e6);
        assertEq(usdc.allowance(address(vault), address(adapter)), 0);
    }

    function test_vault_rejectsFillWhenAdapterSpreadExceedsVaultSpread() public {
        // Vault allows 2 x 10 bps; the adapter fills 50 bps below the oracle.
        (FrogVault vault, uint256 grantId) = _vaultWithGrant(10);
        vm.prank(trader);
        vm.expectRevert(abi.encodeWithSelector(OracleSwapAdapter.InsufficientOutput.selector, 49_750, 49_900));
        vault.execute(grantId, 50e6, 0, buyRoute, block.timestamp);
    }

    function testFuzz_outputBetweenVaultFloorAndFairValue(uint256 amountIn, uint256 btcPrice) public {
        amountIn = bound(amountIn, 1e6, 100e6);
        btcPrice = bound(btcPrice, 1_000e8, 1_000_000e8);
        btcFeed.set(int256(btcPrice), block.timestamp);
        (FrogVault vault, uint256 grantId) = _vaultWithGrant(100);

        uint256 fair = amountIn * 1e8 * 1e8 / (btcPrice * 1e6);
        uint256 quoted = adapter.quote(address(usdc), address(wbtc), amountIn);
        (, uint256 floor) = vault.priceFloor(grantId, amountIn);
        assertLe(quoted, fair);
        assertGe(quoted, floor);
    }
}
