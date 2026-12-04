// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {FrogVault} from "../src/FrogVault.sol";
import {FrogVaultFactory} from "../src/FrogVaultFactory.sol";
import {PriceFloor} from "../src/libraries/PriceFloor.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockLooseERC20} from "./mocks/MockLooseERC20.sol";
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
    // Allowed spread: 0 bps for USDC plus 100 bps for STOCK.
    uint16 internal constant STOCK_SPREAD_BPS = 100;
    // Recommended default rate-limit window.
    uint32 internal constant WINDOW = 6 hours;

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
        vault.setTokens(_tokenSettings());
        grantId = vault.grant(_params())[0];
        vm.stopPrank();
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------

    function _cfg(address feed, uint16 spreadBps) internal pure returns (FrogVault.TokenConfig memory) {
        return FrogVault.TokenConfig({
            allowed: true, oracleCheckDisabled: false, feed: feed, maxSpreadBps: spreadBps, maxStaleness: 1 hours
        });
    }

    function _setting(address token, FrogVault.TokenConfig memory c)
        internal
        pure
        returns (FrogVault.TokenSetting[] memory s)
    {
        s = new FrogVault.TokenSetting[](1);
        s[0] = FrogVault.TokenSetting({token: token, config: c});
    }

    function _tokenSettings() internal view returns (FrogVault.TokenSetting[] memory s) {
        s = new FrogVault.TokenSetting[](2);
        s[0] = FrogVault.TokenSetting({token: address(usdc), config: _cfg(address(usdcFeed), 0)});
        s[1] = FrogVault.TokenSetting({token: address(stock), config: _cfg(address(stockFeed), STOCK_SPREAD_BPS)});
    }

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
            maxExecutionsPerWindow: 10,
            windowSeconds: WINDOW,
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

    function _floor(uint256 amountIn) internal view returns (uint256 floor) {
        (, floor) = vault.priceFloor(grantId, amountIn);
    }

    function _revokeGrant() internal {
        uint256[] memory ids = new uint256[](1);
        ids[0] = grantId;
        vm.prank(owner);
        vault.revoke(ids);
    }

    /// @dev Turns STOCK's oracle check off. That weakens STOCK, which invalidates the existing grant, so the grant is
    /// recreated under the new settings, as an owner would.
    function _disableStockOracle() internal {
        FrogVault.TokenConfig memory c;
        c.allowed = true;
        c.oracleCheckDisabled = true;
        vm.startPrank(owner);
        vault.setTokens(_setting(address(stock), c));
        assertTrue(vault.grantInvalidated(grantId));
        grantId = vault.grant(_params())[0];
        vm.stopPrank();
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
        FrogVault.TokenSetting[] memory ts = _tokenSettings();
        FrogVault.Call[] memory calls = new FrogVault.Call[](0);

        vm.startPrank(operator);
        vm.expectRevert(err);
        vault.setAdapter(address(adapter), true);
        vm.expectRevert(err);
        vault.setTokens(ts);
        vm.expectRevert(err);
        vault.grant(ps);
        vm.expectRevert(err);
        vault.revoke(ids);
        vm.expectRevert(err);
        vault.withdraw(address(usdc), operator, 1);
        vm.expectRevert(err);
        vault.ownerExecute(calls);
        vm.stopPrank();
    }

    function test_withdraw_ownerOnly() public {
        vm.prank(owner);
        vault.withdraw(address(usdc), owner, 1_000e6);
        assertEq(usdc.balanceOf(owner), 1_000e6);
    }

    // ------------------------------------------------------------------
    // Owner arbitrary execution
    // ------------------------------------------------------------------

    function test_ownerExecute_runsArbitraryCalls() public {
        vm.deal(address(this), 1 ether);
        (bool sent,) = address(vault).call{value: 1 ether}("");
        assertTrue(sent);

        FrogVault.Call[] memory calls = new FrogVault.Call[](2);
        calls[0] =
            FrogVault.Call({target: address(usdc), value: 0, data: abi.encodeCall(IERC20.transfer, (owner, 2_000e6))});
        calls[1] = FrogVault.Call({target: owner, value: 1 ether, data: ""});

        vm.expectEmit(true, false, false, true, address(vault));
        emit FrogVault.OwnerCallExecuted(address(usdc), 0, IERC20.transfer.selector);
        vm.prank(owner);
        bytes[] memory results = vault.ownerExecute(calls);

        assertTrue(abi.decode(results[0], (bool)));
        assertEq(usdc.balanceOf(owner), 2_000e6);
        assertEq(owner.balance, 1 ether);
        assertEq(address(vault).balance, 0);
    }

    function test_ownerExecute_bubblesRevertsAtomically() public {
        FrogVault.Call[] memory calls = new FrogVault.Call[](2);
        calls[0] =
            FrogVault.Call({target: address(usdc), value: 0, data: abi.encodeCall(IERC20.transfer, (owner, 1_000e6))});
        calls[1] = FrogVault.Call({
            target: address(usdc), value: 0, data: abi.encodeCall(IERC20.transfer, (owner, 1_000_000e6))
        });
        vm.prank(owner);
        vm.expectRevert();
        vault.ownerExecute(calls);
        assertEq(usdc.balanceOf(address(vault)), 10_000e6);
    }

    function test_ownerExecute_rejectsCallDataToAccountWithoutCode() public {
        address noCode = makeAddr("noCode");
        FrogVault.Call[] memory calls = new FrogVault.Call[](1);
        calls[0] = FrogVault.Call({target: noCode, value: 0, data: abi.encodeCall(IERC20.transfer, (owner, 1))});
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSignature("AddressEmptyCode(address)", noCode));
        vault.ownerExecute(calls);
    }

    function test_ownerExecute_cannotBeReachedByOperatorThroughAdapter() public {
        // An adapter reentering ownerExecute during a swap is not the owner, so it is rejected.
        FrogVault.Call[] memory calls = new FrogVault.Call[](1);
        calls[0] = FrogVault.Call({
            target: address(usdc), value: 0, data: abi.encodeCall(IERC20.transfer, (attacker, 1_000e6))
        });
        adapter.setMode(MockSwapAdapter.Mode.Reenter);
        adapter.setReenterCall(abi.encodeCall(FrogVault.ownerExecute, (calls)));

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(adapter)));
        vault.execute(grantId, 100e6, 0, ROUTE, block.timestamp);
        assertEq(usdc.balanceOf(attacker), 0);
    }

    // ------------------------------------------------------------------
    // Batched setup
    // ------------------------------------------------------------------

    function test_multicall_setsUpVaultInOneTransaction() public {
        FrogVault fresh = factory.createVault(owner);
        bytes[] memory data = new bytes[](3);
        data[0] = abi.encodeCall(FrogVault.setAdapter, (address(adapter), true));
        data[1] = abi.encodeCall(FrogVault.setTokens, (_tokenSettings()));
        data[2] = abi.encodeCall(FrogVault.grant, (_params()));

        vm.prank(owner);
        fresh.multicall(data);

        assertTrue(fresh.isAdapterEnabled(address(adapter)));
        assertEq(fresh.getGrant(1).operator, operator);

        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        fresh.multicall(data);
    }

    // ------------------------------------------------------------------
    // Token whitelist
    // ------------------------------------------------------------------

    function test_setTokens_rejectsUnsafeConfigWithoutExplicitOptOut() public {
        vm.startPrank(owner);

        vm.expectRevert(abi.encodeWithSelector(FrogVault.InvalidTokenConfig.selector, address(stock)));
        vault.setTokens(_setting(address(stock), _cfg(address(0), 100)));

        FrogVault.TokenConfig memory c = _cfg(address(stockFeed), 100);
        c.maxStaleness = 0;
        vm.expectRevert(abi.encodeWithSelector(FrogVault.InvalidTokenConfig.selector, address(stock)));
        vault.setTokens(_setting(address(stock), c));

        uint16 maxSpread = vault.MAX_TOKEN_SPREAD_BPS();
        vm.expectRevert(abi.encodeWithSelector(FrogVault.InvalidTokenConfig.selector, address(stock)));
        vault.setTokens(_setting(address(stock), _cfg(address(stockFeed), maxSpread + 1)));

        vm.expectRevert(FrogVault.ZeroAddress.selector);
        vault.setTokens(_setting(address(0), _cfg(address(stockFeed), 100)));

        vm.stopPrank();
    }

    function test_grant_rejectsTokenNotWhitelisted() public {
        MockERC20 other = new MockERC20("Other", "OTH", 18);
        FrogVault.GrantParams[] memory ps = _params();
        ps[0].tokenOut = address(other);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.TokenNotAllowed.selector, address(other)));
        vault.grant(ps);
    }

    function test_removingToken_blocksExecution() public {
        FrogVault.TokenConfig memory c;
        vm.prank(owner);
        vault.setTokens(_setting(address(stock), c));

        // Removing a token invalidates its grants, and re-allowing it does not bring them back.
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.GrantInvalidated.selector, grantId));
        vault.execute(grantId, 100e6, 0, ROUTE, block.timestamp);

        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.TokenNotAllowed.selector, address(stock)));
        vault.grant(_params());

        vm.prank(owner);
        vault.setTokens(_tokenSettings());
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.GrantInvalidated.selector, grantId));
        vault.execute(grantId, 100e6, 0, ROUTE, block.timestamp);
    }

    function test_priceFloor_sumsBothTokenSpreads() public {
        // 100 USDC at 180 USD per share less 100 bps: 0.5555... * 0.99 shares = 54_999_999.45 raw units, rounded up.
        assertEq(_floor(100e6), 55_000_000);

        vm.prank(owner);
        vault.setTokens(_setting(address(usdc), _cfg(address(usdcFeed), 50)));
        // Less 150 bps: 55_555_555 raw units (rounded down) * 0.985 = 54_722_221.7, rounded up.
        assertEq(_floor(100e6), 54_722_222);
    }

    function test_oracleOptOut_requiresOperatorMinimumAndSkipsFloor() public {
        _disableStockOracle();
        (bool checked, uint256 floor) = vault.priceFloor(grantId, 100e6);
        assertFalse(checked);
        assertEq(floor, 0);

        vm.prank(operator);
        vm.expectRevert(FrogVault.MinOutputRequired.selector);
        vault.execute(grantId, 100e6, 0, ROUTE, block.timestamp);

        // Without an oracle, a fill far below fair value passes if it meets the operator's minimum.
        adapter.setRate(FAIR_RATE_WAD / 2);
        uint256 expected = 100e6 * (FAIR_RATE_WAD / 2) / 1e18;
        vm.prank(operator);
        uint256 out = vault.execute(grantId, 100e6, expected, ROUTE, block.timestamp);
        assertEq(out, expected);

        // The opt-out does not survive turning the oracle back on.
        vm.prank(owner);
        vault.setTokens(_tokenSettings());
        vm.prank(operator);
        vm.expectRevert("slippage");
        vault.execute(grantId, 100e6, 1, ROUTE, block.timestamp);
    }

    // ------------------------------------------------------------------
    // Grants
    // ------------------------------------------------------------------

    function test_grant_batchCreatesSeveralGrants() public {
        FrogVault.GrantParams[] memory ps = new FrogVault.GrantParams[](2);
        ps[0] = _param();
        ps[1] = _param();
        (ps[1].tokenIn, ps[1].tokenOut) = (address(stock), address(usdc));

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
        ps[0].routeHashes = new bytes32[](0);
        vm.expectRevert(FrogVault.InvalidGrant.selector);
        vault.grant(ps);

        ps = _params();
        ps[0].maxExecutionsPerWindow = 0;
        vm.expectRevert(FrogVault.InvalidGrant.selector);
        vault.grant(ps);

        ps = _params();
        ps[0].windowSeconds = 0;
        vm.expectRevert(FrogVault.InvalidGrant.selector);
        vault.grant(ps);

        ps = _params();
        ps[0].operator = address(0);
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
        uint256 floor = _floor(100e6);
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

    function test_execute_rejectsZeroOutputWhenFloorRoundsToZero() public {
        // One raw USDC unit is worth far less than one raw STOCK unit, so the oracle floor rounds down to zero.
        assertEq(_floor(1), 0);
        adapter.setRate(0);
        adapter.setMode(MockSwapAdapter.Mode.IgnoreMinOut);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.InsufficientOutput.selector, 0, 1));
        vault.execute(grantId, 1, 0, ROUTE, block.timestamp);
        assertEq(vault.getGrant(grantId).spent, 0);
    }

    function test_execute_rejectsVaultBalanceDropAboveAmount() public {
        // A token that ignores allowances lets the adapter pull more than approved; the vault's own check catches it.
        MockLooseERC20 loose = new MockLooseERC20("Loose", "LOOSE", 6);
        loose.mint(address(vault), 1_000e6);
        FrogVault.TokenSetting[] memory ts = _setting(address(loose), _cfg(address(usdcFeed), 0));
        FrogVault.GrantParams[] memory ps = _params();
        ps[0].tokenIn = address(loose);
        vm.startPrank(owner);
        vault.setTokens(ts);
        uint256 looseGrant = vault.grant(ps)[0];
        vm.stopPrank();

        adapter.setMode(MockSwapAdapter.Mode.PullExtra);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.OverSpent.selector, 100e6 + 1, 100e6));
        vault.execute(looseGrant, 100e6, 0, ROUTE, block.timestamp);
        assertEq(loose.balanceOf(address(vault)), 1_000e6);
    }

    function test_execute_rejectsAdapterPullingMoreThanAmount() public {
        adapter.setMode(MockSwapAdapter.Mode.PullExtra);
        vm.prank(operator);
        vm.expectRevert();
        vault.execute(grantId, 100e6, 0, ROUTE, block.timestamp);
        assertEq(usdc.balanceOf(address(vault)), 10_000e6);
    }

    function test_execute_rejectsReentryByAnotherPermittedOperator() public {
        // The adapter is itself the operator of a second valid grant, so only the reentrancy guard stops the inner
        // call.
        vm.prank(owner);
        uint256 adapterGrant = vault.grant(_operatorGrant(address(adapter)))[0];
        adapter.setMode(MockSwapAdapter.Mode.Reenter);
        adapter.setReenterCall(abi.encodeCall(FrogVault.execute, (adapterGrant, 1e6, 0, ROUTE, block.timestamp)));

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSignature("ReentrancyGuardReentrantCall()"));
        vault.execute(grantId, 100e6, 0, ROUTE, block.timestamp);
        assertEq(vault.getGrant(adapterGrant).spent, 0);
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

    function test_execute_rejectsIncompleteOracleRound() public {
        stockFeed.setRounds(0, 0);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(PriceFloor.InvalidPrice.selector, address(stockFeed)));
        vault.execute(grantId, 100e6, 0, ROUTE, block.timestamp);

        stockFeed.setRounds(5, 4);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(PriceFloor.InvalidPrice.selector, address(stockFeed)));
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

        sequencerFeed.set(0, block.timestamp + 1);
        vm.prank(operator);
        vm.expectRevert(PriceFloor.SequencerGracePeriod.selector);
        vault.execute(grantId, 100e6, 0, ROUTE, block.timestamp);
    }

    // ------------------------------------------------------------------
    // Rate limit
    // ------------------------------------------------------------------

    function _grantWithLimit(uint32 maxExecutions) internal returns (uint256 id) {
        FrogVault.GrantParams[] memory ps = _params();
        ps[0].maxExecutionsPerWindow = maxExecutions;
        ps[0].totalBudget = 10_000e6;
        vm.prank(owner);
        id = vault.grant(ps)[0];
    }

    function _warpWithFreshPrices(uint256 timestamp) internal {
        vm.warp(timestamp);
        usdcFeed.set(1e8, timestamp);
        stockFeed.set(180e8, timestamp);
    }

    function test_rateLimit_blocksExecutionsAboveLimitUntilWindowEnds() public {
        uint256 id = _grantWithLimit(2);
        (uint256 remaining, uint256 resetsAt) = vault.executionsRemaining(id);
        assertEq(remaining, 2);
        assertEq(resetsAt, 0);

        uint256 start = block.timestamp;
        vm.startPrank(operator);
        vault.execute(id, 10e6, 0, ROUTE, block.timestamp);
        _warpWithFreshPrices(start + 1 hours);
        vault.execute(id, 10e6, 0, ROUTE, block.timestamp);
        (remaining, resetsAt) = vault.executionsRemaining(id);
        assertEq(remaining, 0);
        assertEq(resetsAt, start + WINDOW);

        vm.expectRevert(abi.encodeWithSelector(FrogVault.RateLimited.selector, start + WINDOW));
        vault.execute(id, 10e6, 0, ROUTE, block.timestamp);

        _warpWithFreshPrices(start + WINDOW - 1);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.RateLimited.selector, start + WINDOW));
        vault.execute(id, 10e6, 0, ROUTE, block.timestamp);

        // The window resets once it ends, and a new window starts at the next execution.
        _warpWithFreshPrices(start + WINDOW);
        vault.execute(id, 10e6, 0, ROUTE, block.timestamp);
        vm.stopPrank();
        (remaining, resetsAt) = vault.executionsRemaining(id);
        assertEq(remaining, 1);
        assertEq(resetsAt, start + 2 * WINDOW);
    }

    function test_rateLimit_failedExecutionsDoNotCount() public {
        uint256 id = _grantWithLimit(1);
        adapter.setRate(0);
        vm.prank(operator);
        vm.expectRevert("slippage");
        vault.execute(id, 10e6, 0, ROUTE, block.timestamp);
        (uint256 remaining,) = vault.executionsRemaining(id);
        assertEq(remaining, 1);

        adapter.setRate(FAIR_RATE_WAD);
        vm.prank(operator);
        vault.execute(id, 10e6, 0, ROUTE, block.timestamp);
        vm.prank(operator);
        vm.expectPartialRevert(FrogVault.RateLimited.selector);
        vault.execute(id, 10e6, 0, ROUTE, block.timestamp);
    }

    function test_rateLimit_isPerGrant() public {
        uint256 a = _grantWithLimit(1);
        uint256 b = _grantWithLimit(1);
        vm.startPrank(operator);
        vault.execute(a, 10e6, 0, ROUTE, block.timestamp);
        vault.execute(b, 10e6, 0, ROUTE, block.timestamp);
        vm.expectPartialRevert(FrogVault.RateLimited.selector);
        vault.execute(a, 10e6, 0, ROUTE, block.timestamp);
        vm.stopPrank();
    }

    function test_grant_emitsRateLimit() public {
        FrogVault.GrantParams[] memory ps = _params();
        vm.expectEmit(true, false, false, true, address(vault));
        emit FrogVault.GrantRateLimitSet(grantId + 1, 10, WINDOW);
        vm.prank(owner);
        vault.grant(ps);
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
        uint256 floor = _floor(amountIn);

        vm.prank(operator);
        try vault.execute(grantId, amountIn, 0, ROUTE, block.timestamp) returns (uint256 out) {
            assertGe(out, floor);
            assertGt(out, 0);
            assertEq(stock.balanceOf(address(vault)), out);
        } catch {
            assertEq(stock.balanceOf(address(vault)), 0);
            assertEq(vault.getGrant(grantId).spent, 0);
        }
    }
}
