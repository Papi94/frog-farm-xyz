// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {FrogVault} from "../src/FrogVault.sol";
import {FrogVaultFactory} from "../src/FrogVaultFactory.sol";
import {UniswapV4Adapter} from "../src/adapters/UniswapV4Adapter.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockAggregator} from "./mocks/MockAggregator.sol";
import {MockPoolManager} from "./mocks/MockPoolManager.sol";

/// @notice Offline tests of FrogVault.execute through the v4 adapter: permitted, rejected, partial and revoked swaps.
/// The mock PoolManager returns scripted deltas, standing in for a hooked pool that can fill partially or skim output.
contract UniswapV4AdapterVaultTest is Test {
    address internal owner = makeAddr("owner");
    address internal operator = makeAddr("operator");
    address internal hook = makeAddr("hook");

    FrogVault internal vault;
    UniswapV4Adapter internal adapter;
    MockPoolManager internal manager;
    MockERC20 internal usdc;
    MockERC20 internal stock;
    bytes internal route;
    uint256 internal grantId;

    // 1 STOCK = 180 USD. 100 USDC buys 0.5555 STOCK at the oracle price; the floor allows 100 + 100 bps below that.
    uint256 internal constant FAIR_OUT = 55_555_555;
    uint256 internal constant FLOOR = 54_444_444;

    function setUp() public {
        vm.warp(1_800_000_000);
        MockAggregator sequencerFeed = new MockAggregator(0, 0);
        sequencerFeed.set(0, block.timestamp - 2 hours);
        vault = new FrogVaultFactory(address(sequencerFeed)).createVault(owner);

        manager = new MockPoolManager();
        adapter = new UniswapV4Adapter(IPoolManager(address(manager)));
        usdc = new MockERC20("USD Coin", "USDC", 6);
        stock = new MockERC20("Stock", "STOCKc", 8);
        usdc.mint(address(vault), 1_000e6);
        stock.mint(address(manager), 1_000e8);

        route = abi.encode(_key(3000, hook));

        FrogVault.TokenSetting[] memory tokens = new FrogVault.TokenSetting[](2);
        tokens[0] = _setting(address(usdc), address(new MockAggregator(8, 1e8)));
        tokens[1] = _setting(address(stock), address(new MockAggregator(8, 180e8)));

        FrogVault.GrantParams[] memory ps = _grantParams();

        bytes[] memory setup = new bytes[](3);
        setup[0] = abi.encodeCall(FrogVault.setAdapter, (address(adapter), true));
        setup[1] = abi.encodeCall(FrogVault.setTokens, (tokens));
        setup[2] = abi.encodeCall(FrogVault.grant, (ps));
        vm.prank(owner);
        grantId = abi.decode(vault.multicall(setup)[2], (uint256[]))[0];
    }

    function _grantParams() internal view returns (FrogVault.GrantParams[] memory ps) {
        bytes32[] memory routes = new bytes32[](1);
        routes[0] = keccak256(route);
        ps = new FrogVault.GrantParams[](1);
        ps[0] = FrogVault.GrantParams({
            operator: operator,
            adapter: address(adapter),
            tokenIn: address(usdc),
            tokenOut: address(stock),
            maxAmountPerTrade: 100e6,
            totalBudget: 300e6,
            expiry: uint64(block.timestamp + 1 days),
            maxExecutionsPerWindow: 4,
            windowSeconds: 6 hours,
            routeHashes: routes
        });
    }

    function _regrant() internal returns (uint256) {
        vm.prank(owner);
        return vault.grant(_grantParams())[0];
    }

    function _setting(address token, address feed) internal pure returns (FrogVault.TokenSetting memory) {
        return FrogVault.TokenSetting({
            token: token,
            config: FrogVault.TokenConfig({
                allowed: true, oracleCheckDisabled: false, feed: feed, maxSpreadBps: 100, maxStaleness: 25 hours
            })
        });
    }

    function _key(uint24 fee, address hooks) internal view returns (PoolKey memory) {
        (address c0, address c1) =
            address(usdc) < address(stock) ? (address(usdc), address(stock)) : (address(stock), address(usdc));
        return PoolKey(Currency.wrap(c0), Currency.wrap(c1), fee, 60, IHooks(hooks));
    }

    /// @dev Scripts the next swap: the vault pays `usdcIn` and receives `stockOut`.
    function _fill(uint256 usdcIn, uint256 stockOut) internal {
        int128 usdcDelta = -int128(int256(usdcIn));
        int128 stockDelta = int128(int256(stockOut));
        if (address(usdc) < address(stock)) manager.setDelta(usdcDelta, stockDelta);
        else manager.setDelta(stockDelta, usdcDelta);
    }

    function _execute(uint256 amountIn, uint256 minOut, bytes memory r) internal returns (uint256) {
        vm.prank(operator);
        return vault.execute(grantId, amountIn, minOut, r, block.timestamp);
    }

    function _assertAdapterEmpty() internal view {
        assertEq(usdc.balanceOf(address(adapter)), 0);
        assertEq(stock.balanceOf(address(adapter)), 0);
        assertEq(usdc.allowance(address(vault), address(adapter)), 0);
        assertEq(usdc.allowance(address(adapter), address(manager)), 0);
    }

    function test_floorMatchesExpectedValue() public view {
        (bool checked, uint256 floor) = vault.priceFloor(grantId, 100e6);
        assertTrue(checked);
        assertEq(floor, FLOOR);
    }

    function test_executeDeliversProceedsToVault() public {
        _fill(100e6, FAIR_OUT);
        uint256 out = _execute(100e6, 0, route);

        assertEq(out, FAIR_OUT);
        assertEq(stock.balanceOf(address(vault)), FAIR_OUT);
        assertEq(usdc.balanceOf(address(vault)), 900e6);
        assertEq(vault.getGrant(grantId).spent, 100e6);
        _assertAdapterEmpty();

        (,,,, IHooks hooks) = manager.lastKey();
        assertEq(address(hooks), hook);
    }

    function test_executeAcceptsOutputAtFloor() public {
        _fill(100e6, FLOOR);
        assertEq(_execute(100e6, 0, route), FLOOR);
    }

    function test_oracleFloorRejectsSkimmedOutput() public {
        // A hook that skims output below the oracle floor is rejected even though the operator asked for no minimum.
        _fill(100e6, FLOOR - 1);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(UniswapV4Adapter.InsufficientOutput.selector, FLOOR - 1, FLOOR));
        vault.execute(grantId, 100e6, 0, route, block.timestamp);
    }

    function test_rejectsUngrantedPool() public {
        bytes[2] memory others = [abi.encode(_key(3000, address(0))), abi.encode(_key(500, hook))];
        for (uint256 i; i < others.length; ++i) {
            vm.prank(operator);
            vm.expectRevert(abi.encodeWithSelector(FrogVault.RouteNotAllowed.selector, keccak256(others[i])));
            vault.execute(grantId, 100e6, 0, others[i], block.timestamp);
        }
    }

    function test_partialFillBelowFloorReverts() public {
        // The floor is computed from the full amountIn, so a fair partial fill still falls short and reverts.
        _fill(60e6, FAIR_OUT * 60 / 100);
        vm.prank(operator);
        vm.expectPartialRevert(UniswapV4Adapter.InsufficientOutput.selector);
        vault.execute(grantId, 100e6, 0, route, block.timestamp);
    }

    function test_partialFillRefundsUnusedInputAndChargesOnlySpend() public {
        // Partial fills can only succeed without an oracle floor, and then only above the operator's minimum.
        FrogVault.TokenSetting[] memory s = new FrogVault.TokenSetting[](1);
        s[0].token = address(stock);
        s[0].config.allowed = true;
        s[0].config.oracleCheckDisabled = true;
        vm.prank(owner);
        vault.setTokens(s);
        // Turning the oracle off invalidated the grant; recreate it under the new settings.
        grantId = _regrant();

        _fill(60e6, 30e6);
        uint256 out = _execute(100e6, 30e6, route);

        assertEq(out, 30e6);
        assertEq(usdc.balanceOf(address(vault)), 940e6);
        assertEq(stock.balanceOf(address(vault)), 30e6);
        assertEq(vault.getGrant(grantId).spent, 60e6);
        _assertAdapterEmpty();
    }

    function test_revocationBlocksLaterSwap() public {
        _fill(100e6, FAIR_OUT);
        _execute(100e6, 0, route);

        uint256[] memory ids = new uint256[](1);
        ids[0] = grantId;
        vm.prank(owner);
        vault.revoke(ids);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.GrantRevokedError.selector, grantId));
        vault.execute(grantId, 100e6, 0, route, block.timestamp);
    }
}
