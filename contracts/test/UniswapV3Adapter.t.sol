// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {UniswapV3Adapter, ISwapRouter02} from "../src/adapters/UniswapV3Adapter.sol";
import {FrogVault} from "../src/FrogVault.sol";
import {FrogVaultFactory} from "../src/FrogVaultFactory.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockNoReturnERC20} from "./mocks/MockOddTokens.sol";
import {MockV3Factory, MockV3Pool, MockSwapRouter02, MockFeeERC20} from "./mocks/MockUniswapV3.sol";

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

/// @notice Swap accounting with a SwapRouter02 stand-in (audit C5, Gemini C-2): exact input received, unused input
/// refunded from the balance delta, dust untouched, and no-return tokens.
contract UniswapV3AdapterSwapTest is Test {
    MockV3Factory internal factory;
    MockSwapRouter02 internal router;
    UniswapV3Adapter internal adapter;
    MockERC20 internal usdc;
    MockERC20 internal wbtc;
    bytes internal path;

    function setUp() public {
        factory = new MockV3Factory();
        router = new MockSwapRouter02(address(factory));
        adapter = new UniswapV3Adapter(ISwapRouter02(address(router)));
        usdc = new MockERC20("USD Coin", "USDC", 6);
        wbtc = new MockERC20("Wrapped BTC", "WBTC", 8);
        _pool(address(usdc));
        path = abi.encodePacked(address(usdc), uint24(500), address(wbtc));
        usdc.mint(address(this), 1_000_000e6);
        usdc.approve(address(adapter), type(uint256).max);
    }

    function _pool(address tokenIn) internal {
        MockV3Pool pool = factory.createPool(tokenIn, address(wbtc), 500);
        pool.setPrice(0);
    }

    function test_zeroRouterReverts() public {
        vm.expectRevert(UniswapV3Adapter.ZeroAddress.selector);
        new UniswapV3Adapter(ISwapRouter02(address(0)));
    }

    function test_fullFillLeavesNothingBehind() public {
        uint256 out = adapter.swap(address(usdc), address(wbtc), 100e6, 0, address(this), path);
        assertGt(out, 0);
        assertEq(wbtc.balanceOf(address(this)), out);
        assertEq(usdc.balanceOf(address(this)), 1_000_000e6 - 100e6);
        assertEq(usdc.balanceOf(address(adapter)), 0);
        assertEq(usdc.allowance(address(adapter), address(router)), 0);
    }

    function testFuzz_partialFillRefundsUnusedInputButNotDust(uint256 consumeBps, uint256 amountIn, uint256 dust)
        public
    {
        consumeBps = bound(consumeBps, 0, 10_000);
        amountIn = bound(amountIn, 1, 100_000e6);
        dust = bound(dust, 0, 1e12);
        usdc.mint(address(adapter), dust);
        router.setConsumeBps(consumeBps);

        uint256 before = usdc.balanceOf(address(this));
        adapter.swap(address(usdc), address(wbtc), amountIn, 0, address(this), path);

        uint256 consumed = amountIn * consumeBps / 10_000;
        assertEq(before - usdc.balanceOf(address(this)), consumed);
        assertEq(usdc.balanceOf(address(adapter)), dust);
        assertEq(usdc.allowance(address(adapter), address(router)), 0);
    }

    function test_feeOnTransferInputReverts() public {
        MockFeeERC20 taxed = new MockFeeERC20("Taxed", "TAX", 6);
        _pool(address(taxed));
        taxed.mint(address(this), 1_000e6);
        taxed.approve(address(adapter), type(uint256).max);
        // Dust in the adapter must not cover the shortfall.
        taxed.mint(address(adapter), 10e6);
        vm.expectRevert(abi.encodeWithSelector(UniswapV3Adapter.InputNotReceived.selector, 99e6, 100e6));
        adapter.swap(
            address(taxed),
            address(wbtc),
            100e6,
            0,
            address(this),
            abi.encodePacked(address(taxed), uint24(500), address(wbtc))
        );
    }

    function test_noReturnTokenInputSwapsRepeatedly() public {
        MockNoReturnERC20 usdt = new MockNoReturnERC20("Tether", "USDT", 6);
        _pool(address(usdt));
        usdt.mint(address(this), 1_000e6);
        usdt.approve(address(adapter), type(uint256).max);
        bytes memory usdtPath = abi.encodePacked(address(usdt), uint24(500), address(wbtc));
        router.setConsumeBps(7_000);
        for (uint256 i; i < 3; ++i) {
            adapter.swap(address(usdt), address(wbtc), 100e6, 0, address(this), usdtPath);
        }
        assertEq(usdt.balanceOf(address(this)), 1_000e6 - 3 * 70e6);
        assertEq(usdt.balanceOf(address(adapter)), 0);
        assertEq(usdt.allowance(address(adapter), address(router)), 0);
    }
}

/// @notice A vault with the plain V3 adapter charges only what a partial fill consumed and gets the rest back.
contract UniswapV3AdapterVaultTest is Test {
    function test_partialFillThroughVaultChargesOnlySpend() public {
        vm.warp(1_800_000_000);
        address owner = makeAddr("owner");
        address operator = makeAddr("operator");
        MockV3Factory factory = new MockV3Factory();
        MockSwapRouter02 router = new MockSwapRouter02(address(factory));
        UniswapV3Adapter adapter = new UniswapV3Adapter(ISwapRouter02(address(router)));
        MockERC20 usdc = new MockERC20("USD Coin", "USDC", 6);
        MockERC20 wbtc = new MockERC20("Wrapped BTC", "WBTC", 8);
        factory.createPool(address(usdc), address(wbtc), 500).setPrice(0);
        bytes memory path = abi.encodePacked(address(usdc), uint24(500), address(wbtc));

        // A testnet vault: partial fills can only pass without an oracle floor, above the operator's minimum.
        FrogVault vault = new FrogVaultFactory(address(0)).createVault(owner);
        usdc.mint(address(vault), 1_000e6);
        FrogVault.TokenSetting[] memory s = new FrogVault.TokenSetting[](2);
        s[0].token = address(usdc);
        s[0].config.allowed = true;
        s[0].config.oracleCheckDisabled = true;
        s[1].token = address(wbtc);
        s[1].config.allowed = true;
        s[1].config.oracleCheckDisabled = true;
        bytes32[] memory routes = new bytes32[](1);
        routes[0] = keccak256(path);
        FrogVault.GrantParams[] memory ps = new FrogVault.GrantParams[](1);
        ps[0] = FrogVault.GrantParams({
            operator: operator,
            adapter: address(adapter),
            tokenIn: address(usdc),
            tokenOut: address(wbtc),
            maxAmountPerTrade: 100e6,
            totalBudget: 1_000e6,
            expiry: uint64(block.timestamp + 1 days),
            maxExecutionsPerWindow: 10,
            windowSeconds: 1 hours,
            routeHashes: routes
        });
        vm.startPrank(owner);
        vault.setAdapter(address(adapter), true);
        vault.setTokens(s);
        uint256 id = vault.grant(ps)[0];
        vm.stopPrank();

        router.setConsumeBps(6_000);
        vm.prank(operator);
        vault.execute(id, 100e6, 1, path, block.timestamp);

        assertEq(usdc.balanceOf(address(vault)), 940e6);
        assertEq(vault.getGrant(id).spent, 60e6);
        assertEq(usdc.balanceOf(address(adapter)), 0);
    }
}
