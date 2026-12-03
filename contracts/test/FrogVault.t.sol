// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {FrogVault} from "../src/FrogVault.sol";
import {FrogVaultFactory} from "../src/FrogVaultFactory.sol";
import {PriceFloor} from "../src/libraries/PriceFloor.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockAggregator} from "./mocks/MockAggregator.sol";
import {MockSwapAdapter} from "./mocks/MockSwapAdapter.sol";

contract FrogVaultTest is Test {
    address internal owner = makeAddr("owner");
    address internal operator = makeAddr("operator");
    address internal attacker = makeAddr("attacker");

    FrogVaultFactory internal factory;
    FrogVault internal vault;
    MockERC20 internal usdc;
    MockERC20 internal stock;
    MockAggregator internal usdcFeed;
    MockAggregator internal stockFeed;
    MockAggregator internal sequencerFeed;
    MockSwapAdapter internal adapter;

    bytes internal constant ROUTE = abi.encode(uint24(3000));
    uint256 internal grantId;

    // 1 STOCK = 180 USD, 1 USDC = 1 USD. USDC has 6 decimals and STOCK has 8, like Coinbase stock tokens.
    uint256 internal constant FAIR_RATE_WAD = uint256(1e20) / 180;

    function setUp() public {
        vm.warp(1_800_000_000);
        sequencerFeed = new MockAggregator(0, 0);
        sequencerFeed.set(0, block.timestamp - 2 hours);
        factory = new FrogVaultFactory(address(sequencerFeed));
        vault = factory.createVault(owner);

        usdc = new MockERC20("USD Coin", "USDC", 6);
        stock = new MockERC20("Stock", "STOCKc", 8);
        usdcFeed = new MockAggregator(8, 1e8);
        stockFeed = new MockAggregator(8, 180e8);
        adapter = new MockSwapAdapter();
        adapter.setRate(FAIR_RATE_WAD);

        usdc.mint(address(vault), 10_000e6);

        vm.startPrank(owner);
        vault.setAdapter(address(adapter), true);
        grantId = vault.grant(_params())[0];
        vm.stopPrank();
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------

    function _param() internal view returns (FrogVault.GrantParams memory p) {
        bytes32[] memory routes = new bytes32[](1);
        routes[0] = keccak256(ROUTE);
        p = FrogVault.GrantParams({
            operator: operator,
            adapter: address(adapter),
            tokenIn: address(usdc),
            tokenOut: address(stock),
            maxAmountPerTrade: 100e6,
            totalBudget: 250e6,
            expiry: uint64(block.timestamp + 7 days),
            price: FrogVault.PriceBound({
                feedIn: address(usdcFeed),
                feedOut: address(stockFeed),
                maxSlippageBps: 100,
                maxStaleness: 1 hours
            }),
            routeHashes: routes
        });
    }

    function _params() internal view returns (FrogVault.GrantParams[] memory ps) {
        ps = new FrogVault.GrantParams[](1);
        ps[0] = _param();
    }

    function _execute(uint256 amountIn) internal returns (uint256) {
        vm.prank(operator);
        return vault.execute(grantId, amountIn, 0, ROUTE, block.timestamp);
    }

    function _revokeGrant() internal {
        uint256[] memory ids = new uint256[](1);
        ids[0] = grantId;
        vm.prank(owner);
        vault.revoke(ids);
    }

    // ------------------------------------------------------------------
    // Factory and ownership
    // ------------------------------------------------------------------

    function test_factory_createsOwnedVault() public view {
        assertEq(vault.owner(), owner);
        assertEq(vault.sequencerUptimeFeed(), address(sequencerFeed));
    }

    function test_ownerControls_rejectOthers() public {
        bytes memory err = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, operator);
        uint256[] memory ids = new uint256[](1);
        ids[0] = grantId;
        FrogVault.GrantParams[] memory ps = _params();

        vm.startPrank(operator);
        vm.expectRevert(err);
        vault.setAdapter(address(adapter), true);
        vm.expectRevert(err);
        vault.grant(ps);
        vm.expectRevert(err);
        vault.revoke(ids);
        vm.expectRevert(err);
        vault.withdraw(address(usdc), operator, 1);
        vm.stopPrank();
    }

    function test_withdraw_ownerOnly() public {
        vm.prank(owner);
        vault.withdraw(address(usdc), owner, 1_000e6);
        assertEq(usdc.balanceOf(owner), 1_000e6);
    }

    // ------------------------------------------------------------------
    // Grants
    // ------------------------------------------------------------------

    function test_grant_batchCreatesSeveralGrants() public {
        FrogVault.GrantParams[] memory ps = new FrogVault.GrantParams[](2);
        ps[0] = _param();
        ps[1] = _param();
        (ps[1].tokenIn, ps[1].tokenOut) = (address(stock), address(usdc));
        (ps[1].price.feedIn, ps[1].price.feedOut) = (address(stockFeed), address(usdcFeed));

        vm.prank(owner);
        uint256[] memory ids = vault.grant(ps);

        assertEq(ids.length, 2);
        assertEq(ids[0], grantId + 1);
        assertEq(ids[1], grantId + 2);
        assertEq(vault.getGrant(ids[1]).tokenIn, address(stock));
        assertTrue(vault.isRouteAllowed(ids[1], keccak256(ROUTE)));
    }

    function test_grant_rejectsInvalidParams() public {
        FrogVault.GrantParams[] memory ps = _params();
        vm.startPrank(owner);

        ps[0].tokenOut = address(usdc);
        vm.expectRevert(FrogVault.InvalidGrant.selector);
        vault.grant(ps);

        ps = _params();
        ps[0].maxAmountPerTrade = ps[0].totalBudget + 1;
        vm.expectRevert(FrogVault.InvalidGrant.selector);
        vault.grant(ps);

        ps = _params();
        ps[0].expiry = uint64(block.timestamp);
        vm.expectRevert(FrogVault.InvalidGrant.selector);
        vault.grant(ps);

        ps = _params();
        ps[0].price.maxSlippageBps = 5_001;
        vm.expectRevert(FrogVault.InvalidGrant.selector);
        vault.grant(ps);

        ps = _params();
        ps[0].routeHashes = new bytes32[](0);
        vm.expectRevert(FrogVault.InvalidGrant.selector);
        vault.grant(ps);

        ps = _params();
        ps[0].price.feedOut = address(0);
        vm.expectRevert(FrogVault.ZeroAddress.selector);
        vault.grant(ps);

        ps = _params();
        ps[0].adapter = makeAddr("unapproved");
        vm.expectRevert(abi.encodeWithSelector(FrogVault.AdapterDisabled.selector, ps[0].adapter));
        vault.grant(ps);

        vm.stopPrank();
    }

    // ------------------------------------------------------------------
    // Permitted execution
    // ------------------------------------------------------------------

    function test_execute_swapDeliversProceedsToVault() public {
        uint256 floor = vault.priceFloor(grantId, 100e6);
        uint256 expectedOut = 100e6 * FAIR_RATE_WAD / 1e18;

        vm.expectEmit(true, true, false, true, address(vault));
        emit FrogVault.Executed(
            grantId, operator, address(usdc), address(stock), 100e6, expectedOut, floor, keccak256(ROUTE)
        );
        uint256 out = _execute(100e6);

        assertEq(out, expectedOut);
        assertEq(stock.balanceOf(address(vault)), expectedOut);
        assertEq(usdc.balanceOf(address(vault)), 9_900e6);
        assertEq(vault.getGrant(grantId).spent, 100e6);
        assertEq(usdc.allowance(address(vault), address(adapter)), 0);
    }

    function test_priceFloor_matchesOracleLessSlippage() public view {
        // 100 USDC at 180 USD per share, 1% slippage: 0.5555... * 0.99 shares = 54_999_999.45 raw units, rounded up.
        assertEq(vault.priceFloor(grantId, 100e6), 55_000_000);
    }

    function test_execute_operatorMinAboveFloorIsKept() public {
        uint256 high = 100e6 * FAIR_RATE_WAD / 1e18;
        vm.prank(operator);
        vault.execute(grantId, 100e6, high, ROUTE, block.timestamp);

        adapter.setRate(FAIR_RATE_WAD * 999 / 1000);
        vm.prank(operator);
        vm.expectRevert("slippage");
        vault.execute(grantId, 100e6, high, ROUTE, block.timestamp);
    }

    function test_execute_partialFillCountsOnlySpentAgainstBudget() public {
        adapter.setMode(MockSwapAdapter.Mode.PartialFill);
        vm.prank(operator);
        // The oracle floor is for the full amount, so a half fill at a fair price must fail.
        vm.expectRevert("slippage");
        vault.execute(grantId, 100e6, 0, ROUTE, block.timestamp);

        // At twice the fair rate, half the input still clears the floor; only the consumed half is charged.
        adapter.setRate(FAIR_RATE_WAD * 2);
        _execute(100e6);
        assertEq(vault.getGrant(grantId).spent, 50e6);
        assertEq(usdc.balanceOf(address(vault)), 9_950e6);
        assertEq(usdc.allowance(address(vault), address(adapter)), 0);
    }

    // ------------------------------------------------------------------
    // Rejected execution
    // ------------------------------------------------------------------

    function test_execute_rejectsNonOperator() public {
        vm.prank(attacker);
        vm.expectRevert(FrogVault.NotOperator.selector);
        vault.execute(grantId, 100e6, 0, ROUTE, block.timestamp);
    }

    function test_execute_rejectsUnknownGrant() public {
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.UnknownGrant.selector, 99));
        vault.execute(99, 100e6, 0, ROUTE, block.timestamp);
    }

    function test_execute_rejectsChangedRecipient() public {
        adapter.setMode(MockSwapAdapter.Mode.Redirect);
        adapter.setRedirect(attacker);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.InsufficientOutput.selector, 0, 55_000_000));
        vault.execute(grantId, 100e6, 0, ROUTE, block.timestamp);
        assertEq(stock.balanceOf(attacker), 0);
    }

    function test_execute_rejectsAmountAboveTradeLimit() public {
        vm.prank(operator);
        vm.expectRevert(FrogVault.AmountAboveTradeLimit.selector);
        vault.execute(grantId, 100e6 + 1, 0, ROUTE, block.timestamp);
    }

    function test_execute_rejectsSpendAboveTotalBudget() public {
        _execute(100e6);
        _execute(100e6);
        vm.prank(operator);
        vm.expectRevert(FrogVault.BudgetExceeded.selector);
        vault.execute(grantId, 50e6 + 1, 0, ROUTE, block.timestamp);
        _execute(50e6);
        assertEq(vault.getGrant(grantId).spent, 250e6);
    }

    function test_execute_rejectsZeroAmount() public {
        vm.prank(operator);
        vm.expectRevert(FrogVault.ZeroAmount.selector);
        vault.execute(grantId, 0, 0, ROUTE, block.timestamp);
    }

    function test_execute_rejectsUngrantedRoute() public {
        bytes memory route = abi.encode(uint24(10_000));
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.RouteNotAllowed.selector, keccak256(route)));
        vault.execute(grantId, 100e6, 0, route, block.timestamp);
    }

    function test_execute_rejectsOutputBelowOracleFloor() public {
        // The adapter honours whatever minimum it is given, so the vault must pass the oracle floor, not the
        // operator's zero minimum.
        adapter.setRate(FAIR_RATE_WAD * 98 / 100);
        vm.prank(operator);
        vm.expectRevert("slippage");
        vault.execute(grantId, 100e6, 0, ROUTE, block.timestamp);

        // An adapter that ignores the minimum is caught by the vault's balance check.
        adapter.setMode(MockSwapAdapter.Mode.IgnoreMinOut);
        vm.prank(operator);
        vm.expectPartialRevert(FrogVault.InsufficientOutput.selector);
        vault.execute(grantId, 100e6, 0, ROUTE, block.timestamp);
    }

    function test_execute_rejectsAdapterPullingMoreThanAmount() public {
        adapter.setMode(MockSwapAdapter.Mode.PullExtra);
        vm.prank(operator);
        vm.expectRevert();
        vault.execute(grantId, 100e6, 0, ROUTE, block.timestamp);
        assertEq(usdc.balanceOf(address(vault)), 10_000e6);
    }

    function test_execute_rejectsReentry() public {
        adapter.setMode(MockSwapAdapter.Mode.Reenter);
        adapter.setReenterCall(abi.encodeCall(FrogVault.execute, (grantId, 1e6, 0, ROUTE, block.timestamp)));
        vm.prank(owner);
        uint256 newGrant = vault.grant(_operatorGrant(address(adapter)))[0];

        vm.prank(operator);
        vm.expectRevert();
        vault.execute(grantId, 100e6, 0, ROUTE, block.timestamp);
        assertEq(vault.getGrant(newGrant).spent, 0);
        assertEq(vault.getGrant(grantId).spent, 0);
    }

    function _operatorGrant(address op) internal view returns (FrogVault.GrantParams[] memory ps) {
        ps = _params();
        ps[0].operator = op;
    }

    function test_execute_rejectsExpiredGrantAndDeadline() public {
        vm.prank(operator);
        vm.expectRevert(FrogVault.DeadlinePassed.selector);
        vault.execute(grantId, 100e6, 0, ROUTE, block.timestamp - 1);

        vm.warp(block.timestamp + 7 days + 1);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.GrantExpired.selector, grantId));
        vault.execute(grantId, 100e6, 0, ROUTE, block.timestamp);
    }

    function test_execute_rejectsStaleOrInvalidPrice() public {
        stockFeed.set(180e8, block.timestamp - 1 hours - 1);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(PriceFloor.StalePrice.selector, address(stockFeed)));
        vault.execute(grantId, 100e6, 0, ROUTE, block.timestamp);

        stockFeed.set(0, block.timestamp);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(PriceFloor.InvalidPrice.selector, address(stockFeed)));
        vault.execute(grantId, 100e6, 0, ROUTE, block.timestamp);

        stockFeed.set(180e8, block.timestamp + 1);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(PriceFloor.StalePrice.selector, address(stockFeed)));
        vault.execute(grantId, 100e6, 0, ROUTE, block.timestamp);
    }

    function test_execute_rejectsWhileSequencerDownOrRecovering() public {
        sequencerFeed.set(1, block.timestamp - 2 hours);
        vm.prank(operator);
        vm.expectRevert(PriceFloor.SequencerDown.selector);
        vault.execute(grantId, 100e6, 0, ROUTE, block.timestamp);

        sequencerFeed.set(0, block.timestamp - 30 minutes);
        vm.prank(operator);
        vm.expectRevert(PriceFloor.SequencerGracePeriod.selector);
        vault.execute(grantId, 100e6, 0, ROUTE, block.timestamp);
    }

    // ------------------------------------------------------------------
    // Revocation
    // ------------------------------------------------------------------

    function test_revoke_blocksPreviouslyProposedSwap() public {
        // The operator prepares a valid swap, then the owner revokes before it lands.
        bytes memory proposed = abi.encodeCall(FrogVault.execute, (grantId, 100e6, 0, ROUTE, block.timestamp));
        vm.expectEmit(true, false, false, false, address(vault));
        emit FrogVault.GrantRevoked(grantId);
        _revokeGrant();

        vm.prank(operator);
        (bool ok, bytes memory err) = address(vault).call(proposed);
        assertFalse(ok);
        assertEq(err, abi.encodeWithSelector(FrogVault.GrantRevokedError.selector, grantId));
        assertEq(usdc.balanceOf(address(vault)), 10_000e6);
    }

    function test_revoke_rejectsUnknownGrant() public {
        uint256[] memory ids = new uint256[](1);
        ids[0] = 42;
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.UnknownGrant.selector, 42));
        vault.revoke(ids);
    }

    function test_disablingAdapter_blocksExecution() public {
        vm.prank(owner);
        vault.setAdapter(address(adapter), false);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.AdapterDisabled.selector, address(adapter)));
        vault.execute(grantId, 100e6, 0, ROUTE, block.timestamp);
    }

    // ------------------------------------------------------------------
    // Fuzz
    // ------------------------------------------------------------------

    /// @notice Whatever rate the adapter fills at, a successful execution never returns less than the oracle floor.
    function testFuzz_execute_neverBelowOracleFloor(uint256 amountIn, uint256 rateWad, bool ignoreMin) public {
        amountIn = bound(amountIn, 1, 100e6);
        rateWad = bound(rateWad, 0, FAIR_RATE_WAD * 2);
        adapter.setRate(rateWad);
        if (ignoreMin) adapter.setMode(MockSwapAdapter.Mode.IgnoreMinOut);
        uint256 floor = vault.priceFloor(grantId, amountIn);

        vm.prank(operator);
        try vault.execute(grantId, amountIn, 0, ROUTE, block.timestamp) returns (uint256 out) {
            assertGe(out, floor);
            assertEq(stock.balanceOf(address(vault)), out);
        } catch {
            assertEq(stock.balanceOf(address(vault)), 0);
            assertEq(vault.getGrant(grantId).spent, 0);
        }
    }
}
