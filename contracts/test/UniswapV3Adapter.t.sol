// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {UniswapV3Adapter, ISwapRouter02} from "../src/adapters/UniswapV3Adapter.sol";

/// @notice Unit tests for path validation; swap behavior is covered by the Base fork tests.
contract UniswapV3AdapterTest is Test {
    UniswapV3Adapter internal adapter;
    address internal a = makeAddr("a");
    address internal b = makeAddr("b");
    address internal c = makeAddr("c");

    function setUp() public {
        adapter = new UniswapV3Adapter(ISwapRouter02(makeAddr("router")));
    }

    function test_rejectsRecipientOtherThanCaller() public {
        vm.expectRevert(UniswapV3Adapter.RecipientNotCaller.selector);
        adapter.swap(a, b, 1, 0, c, abi.encodePacked(a, uint24(3000), b));
    }

    function test_rejectsMalformedPath() public {
        vm.expectRevert(UniswapV3Adapter.InvalidPath.selector);
        adapter.swap(a, b, 1, 0, address(this), abi.encodePacked(a));
        vm.expectRevert(UniswapV3Adapter.InvalidPath.selector);
        adapter.swap(a, b, 1, 0, address(this), abi.encodePacked(a, uint24(3000), b, uint8(0)));
    }

    function test_rejectsPathWithOtherEndpoints() public {
        vm.expectRevert(UniswapV3Adapter.PathTokenMismatch.selector);
        adapter.swap(a, b, 1, 0, address(this), abi.encodePacked(c, uint24(3000), b));
        vm.expectRevert(UniswapV3Adapter.PathTokenMismatch.selector);
        adapter.swap(a, b, 1, 0, address(this), abi.encodePacked(a, uint24(3000), c));
        vm.expectRevert(UniswapV3Adapter.PathTokenMismatch.selector);
        adapter.swap(a, b, 1, 0, address(this), abi.encodePacked(a, uint24(3000), b, uint24(500), c));
    }
}
