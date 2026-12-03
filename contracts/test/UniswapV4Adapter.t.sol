// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {UniswapV4Adapter} from "../src/adapters/UniswapV4Adapter.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockPoolManager} from "./mocks/MockPoolManager.sol";

/// @notice Unit tests for route validation and PoolManager settlement. Live pools are covered by the Base fork tests.
contract UniswapV4AdapterTest is Test {
    MockPoolManager internal manager;
    UniswapV4Adapter internal adapter;
    MockERC20 internal token0;
    MockERC20 internal token1;
    address internal t0;
    address internal t1;
    // The adapter only pays its caller, which is this test contract.
    address internal recipient = address(this);

    function setUp() public {
        manager = new MockPoolManager();
        adapter = new UniswapV4Adapter(IPoolManager(address(manager)));
        MockERC20 a = new MockERC20("A", "A", 6);
        MockERC20 b = new MockERC20("B", "B", 8);
        (token0, token1) = address(a) < address(b) ? (a, b) : (b, a);
        (t0, t1) = (address(token0), address(token1));

        token0.mint(address(this), 1_000e6);
        token0.approve(address(adapter), type(uint256).max);
        token1.mint(address(this), 1_000e8);
        token1.approve(address(adapter), type(uint256).max);
        token0.mint(address(manager), 1_000e6);
        token1.mint(address(manager), 1_000e8);
    }

    function _key(address c0, address c1, uint24 fee, int24 spacing, address hooks)
        internal
        pure
        returns (PoolKey memory)
    {
        return PoolKey(Currency.wrap(c0), Currency.wrap(c1), fee, spacing, IHooks(hooks));
    }

    function _route() internal view returns (bytes memory) {
        return abi.encode(_key(t0, t1, 3000, 60, address(0)));
    }

    // ---------------------------------------------------------------------
    // Route validation
    // ---------------------------------------------------------------------

    function test_rejectsRecipientOtherThanCaller() public {
        vm.expectRevert(UniswapV4Adapter.RecipientNotCaller.selector);
        adapter.swap(t0, t1, 1, 0, makeAddr("thirdParty"), _route());
        vm.expectRevert(UniswapV4Adapter.RecipientNotCaller.selector);
        adapter.swap(t0, t1, 1, 0, address(0), _route());
    }

    function test_decodeRouteSetsDirection() public view {
        (PoolKey memory key, bool zeroForOne) = adapter.decodeRoute(t0, t1, _route());
        assertTrue(zeroForOne);
        assertEq(Currency.unwrap(key.currency0), t0);
        assertEq(key.fee, 3000);
        (, zeroForOne) = adapter.decodeRoute(t1, t0, _route());
        assertFalse(zeroForOne);
    }

    function test_rejectsMalformedRoute() public {
        bytes memory route = _route();
        vm.expectRevert(UniswapV4Adapter.InvalidRoute.selector);
        adapter.swap(t0, t1, 1, 0, recipient, abi.encodePacked(route, uint8(0)));
        vm.expectRevert(UniswapV4Adapter.InvalidRoute.selector);
        adapter.swap(t0, t1, 1, 0, recipient, abi.encodePacked(t0, uint24(3000), t1));
        vm.expectRevert(UniswapV4Adapter.InvalidRoute.selector);
        adapter.swap(t0, t1, 1, 0, recipient, "");
    }

    function test_rejectsDirtyRouteWords() public {
        // A fee wider than uint24 is not a canonical PoolKey encoding.
        bytes memory route = abi.encode(t0, t1, uint256(1) << 24, int256(60), address(0));
        vm.expectRevert();
        adapter.decodeRoute(t0, t1, route);
    }

    function test_rejectsNativeCurrency() public {
        bytes memory route = abi.encode(_key(address(0), t1, 3000, 60, address(0)));
        vm.expectRevert(UniswapV4Adapter.NativeCurrencyNotSupported.selector);
        adapter.swap(address(0), t1, 1, 0, recipient, route);
    }

    function test_rejectsPoolWithOtherTokens() public {
        address other = address(type(uint160).max);
        vm.expectRevert(UniswapV4Adapter.PoolTokenMismatch.selector);
        adapter.swap(t0, t1, 1, 0, recipient, abi.encode(_key(t0, other, 3000, 60, address(0))));
        vm.expectRevert(UniswapV4Adapter.PoolTokenMismatch.selector);
        adapter.swap(t0, other, 1, 0, recipient, _route());
        vm.expectRevert(UniswapV4Adapter.PoolTokenMismatch.selector);
        adapter.swap(t0, t0, 1, 0, recipient, abi.encode(_key(t0, t0, 3000, 60, address(0))));
    }

    function test_rejectsUnsortedCurrencies() public {
        vm.expectRevert(UniswapV4Adapter.PoolTokenMismatch.selector);
        adapter.swap(t0, t1, 1, 0, recipient, abi.encode(_key(t1, t0, 3000, 60, address(0))));
    }

    function test_rejectsAmountAboveInt128() public {
        vm.expectRevert(UniswapV4Adapter.AmountInTooLarge.selector);
        adapter.swap(t0, t1, uint256(uint128(type(int128).max)) + 1, 0, recipient, _route());
    }

    function test_unlockCallbackOnlyFromPoolManager() public {
        vm.expectRevert(UniswapV4Adapter.NotPoolManager.selector);
        adapter.unlockCallback("");
    }

    // ---------------------------------------------------------------------
    // Settlement
    // ---------------------------------------------------------------------

    function test_fullFillPaysOwedAndDeliversOutput() public {
        manager.setDelta(-100e6, 5e8);
        uint256 t1Before = token1.balanceOf(recipient);
        uint256 out = adapter.swap(t0, t1, 100e6, 5e8, recipient, _route());

        assertEq(out, 5e8);
        assertEq(token1.balanceOf(recipient) - t1Before, 5e8);
        assertEq(token0.balanceOf(address(this)), 900e6);
        assertEq(token0.balanceOf(address(manager)), 1_100e6);
        _assertAdapterEmpty();

        (bool zeroForOne, int256 amountSpecified, uint160 limit) = manager.lastParams();
        assertTrue(zeroForOne);
        assertEq(amountSpecified, -100e6);
        assertEq(limit, TickMath.MIN_SQRT_PRICE + 1);
    }

    function test_oneForZeroUsesUpperPriceLimit() public {
        manager.setDelta(7e6, -2e8);
        uint256 t0Before = token0.balanceOf(recipient);
        uint256 out = adapter.swap(t1, t0, 2e8, 0, recipient, _route());

        assertEq(out, 7e6);
        assertEq(token0.balanceOf(recipient) - t0Before, 7e6);
        (bool zeroForOne, int256 amountSpecified, uint160 limit) = manager.lastParams();
        assertFalse(zeroForOne);
        assertEq(amountSpecified, -2e8);
        assertEq(limit, TickMath.MAX_SQRT_PRICE - 1);
        _assertAdapterEmpty();
    }

    function test_partialFillReturnsUnusedInput() public {
        manager.setDelta(-60e6, 3e8);
        uint256 out = adapter.swap(t0, t1, 100e6, 0, recipient, _route());

        assertEq(out, 3e8);
        assertEq(token0.balanceOf(address(this)), 940e6);
        assertEq(token0.balanceOf(address(manager)), 1_060e6);
        _assertAdapterEmpty();
    }

    function test_rejectsInputAboveAmountIn() public {
        manager.setDelta(-100e6 - 1, 5e8);
        vm.expectRevert(abi.encodeWithSelector(UniswapV4Adapter.InputAboveAmountIn.selector, 100e6 + 1, 100e6));
        adapter.swap(t0, t1, 100e6, 0, recipient, _route());
    }

    function test_rejectsNonPositiveOutput() public {
        manager.setDelta(-100e6, 0);
        vm.expectRevert(UniswapV4Adapter.NoOutput.selector);
        adapter.swap(t0, t1, 100e6, 0, recipient, _route());

        manager.setDelta(-100e6, -1);
        vm.expectRevert(UniswapV4Adapter.NoOutput.selector);
        adapter.swap(t0, t1, 100e6, 0, recipient, _route());
    }

    function test_rejectsPositiveInputDelta() public {
        manager.setDelta(1, 5e8);
        vm.expectRevert(abi.encodeWithSelector(UniswapV4Adapter.UnexpectedInputDelta.selector, int128(1)));
        adapter.swap(t0, t1, 100e6, 0, recipient, _route());
    }

    function test_rejectsOutputBelowMinimum() public {
        manager.setDelta(-100e6, 5e8);
        vm.expectRevert(abi.encodeWithSelector(UniswapV4Adapter.InsufficientOutput.selector, 5e8, 5e8 + 1));
        adapter.swap(t0, t1, 100e6, 5e8 + 1, recipient, _route());
    }

    function _assertAdapterEmpty() internal view {
        assertEq(token0.balanceOf(address(adapter)), 0);
        assertEq(token1.balanceOf(address(adapter)), 0);
        assertEq(token0.allowance(address(adapter), address(manager)), 0);
        assertEq(token1.allowance(address(adapter), address(manager)), 0);
    }
}
