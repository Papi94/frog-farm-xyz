// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {FrogVault} from "../../src/FrogVault.sol";
import {FrogVaultFactory} from "../../src/FrogVaultFactory.sol";
import {UniswapV3Adapter, ISwapRouter02} from "../../src/adapters/UniswapV3Adapter.sol";

/// @notice Swaps through the live Base NVDAc/USDC Uniswap v3 pool with Chainlink price floors.
/// @dev Run with Foundry >= 1.9 and `--network base` so Coinbase B20 stock tokens execute on the fork:
///   BASE_FORK_TESTS=true forge test --match-path 'test/fork/*' --network base --hardfork base:Denim
/// The tests skip unless BASE_FORK_TESTS is true. Set BASE_RPC_URL to override the public archive RPC.
contract BaseUniswapV3ForkTest is Test {
    uint256 internal constant FORK_BLOCK = 65_658_800;

    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant NVDAC = 0xb20000000000000000000078ee7ce2fE4908108C;
    address internal constant SWAP_ROUTER_02 = 0x2626664c2603336E57B271c5C0b26F421741e481;
    address internal constant USDC_USD_FEED = 0x7e860098F58bBFC8648a4311b374B1D669a2bc6B;
    address internal constant NVDA_FEED = 0x04689a41629776563E6822F76f2e57D148d28513;
    address internal constant SEQUENCER_FEED = 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433;
    uint24 internal constant POOL_FEE = 3000;
    address internal constant WETH = 0x4200000000000000000000000000000000000006;
    // Recommended defaults: 100 bps per token, and the feeds' 24h heartbeat plus one hour.
    uint16 internal constant DEFAULT_SPREAD_BPS = 100;
    uint32 internal constant FEED_MAX_AGE = 25 hours;

    address internal owner = makeAddr("owner");
    address internal operator = makeAddr("operator");
    address internal attacker = makeAddr("attacker");

    FrogVault internal vault;
    UniswapV3Adapter internal adapter;
    bytes internal buyPath = abi.encodePacked(USDC, POOL_FEE, NVDAC);
    bytes internal sellPath = abi.encodePacked(NVDAC, POOL_FEE, USDC);
    uint256 internal buyGrant;
    uint256 internal sellGrant;

    function setUp() public {
        if (!vm.envOr("BASE_FORK_TESTS", false)) vm.skip(true);
        vm.createSelectFork(vm.envOr("BASE_RPC_URL", string("https://base.drpc.org")), FORK_BLOCK);

        vault = new FrogVaultFactory(SEQUENCER_FEED).createVault(owner);
        adapter = new UniswapV3Adapter(ISwapRouter02(SWAP_ROUTER_02));
        deal(USDC, address(vault), 1_000e6);

        FrogVault.GrantParams[] memory ps = new FrogVault.GrantParams[](2);
        ps[0] = _grant(USDC, NVDAC, buyPath, 100e6, 300e6);
        ps[1] = _grant(NVDAC, USDC, sellPath, 1e8, 1e8);

        // One owner transaction: enable the adapter, whitelist both tokens at the default spread, create both grants.
        bytes[] memory setup = new bytes[](3);
        setup[0] = abi.encodeCall(FrogVault.setAdapter, (address(adapter), true));
        setup[1] = abi.encodeCall(FrogVault.setTokens, (_tokens(DEFAULT_SPREAD_BPS)));
        setup[2] = abi.encodeCall(FrogVault.grant, (ps));
        vm.prank(owner);
        bytes[] memory results = vault.multicall(setup);
        uint256[] memory ids = abi.decode(results[2], (uint256[]));
        (buyGrant, sellGrant) = (ids[0], ids[1]);
    }

    function _tokens(uint16 spreadBps) internal pure returns (FrogVault.TokenSetting[] memory s) {
        s = new FrogVault.TokenSetting[](2);
        s[0] = FrogVault.TokenSetting({
            token: USDC,
            config: FrogVault.TokenConfig({
                allowed: true,
                oracleCheckDisabled: false,
                feed: USDC_USD_FEED,
                maxSpreadBps: spreadBps,
                maxStaleness: FEED_MAX_AGE
            })
        });
        s[1] = FrogVault.TokenSetting({
            token: NVDAC,
            config: FrogVault.TokenConfig({
                allowed: true,
                oracleCheckDisabled: false,
                feed: NVDA_FEED,
                maxSpreadBps: spreadBps,
                maxStaleness: FEED_MAX_AGE
            })
        });
    }

    function _grant(address tokenIn, address tokenOut, bytes memory path, uint256 perTrade, uint256 budget)
        internal
        view
        returns (FrogVault.GrantParams memory p)
    {
        bytes32[] memory routes = new bytes32[](1);
        routes[0] = keccak256(path);
        p = FrogVault.GrantParams({
            operator: operator,
            adapter: address(adapter),
            tokenIn: tokenIn,
            tokenOut: tokenOut,
            maxAmountPerTrade: perTrade,
            totalBudget: budget,
            expiry: uint64(block.timestamp + 1 days),
            maxExecutionsPerWindow: 4,
            windowSeconds: 6 hours,
            routeHashes: routes
        });
    }

    function _buy(uint256 amountIn) internal returns (uint256) {
        vm.prank(operator);
        return vault.execute(buyGrant, amountIn, 0, buyPath, block.timestamp);
    }

    function test_fork_buyStockDeliversToVault() public {
        (bool checked, uint256 floor) = vault.priceFloor(buyGrant, 50e6);
        assertTrue(checked);
        uint256 out = _buy(50e6);

        assertGe(out, floor);
        assertEq(IERC20(NVDAC).balanceOf(address(vault)), out);
        assertEq(IERC20(USDC).balanceOf(address(vault)), 950e6);
        assertEq(IERC20(USDC).allowance(address(vault), address(adapter)), 0);
        assertEq(IERC20(USDC).allowance(address(adapter), SWAP_ROUTER_02), 0);
        assertEq(IERC20(USDC).balanceOf(address(adapter)), 0);
        assertEq(IERC20(NVDAC).balanceOf(address(adapter)), 0);
        assertEq(vault.getGrant(buyGrant).spent, 50e6);
    }

    function test_fork_twoHopBuyThroughWethDeliversToVault() public {
        // USDC -> WETH (0.05%) -> NVDAc (0.3%). Only the endpoints need whitelisting; the vault floor still prices
        // USDC against NVDAc directly.
        bytes memory twoHop = abi.encodePacked(USDC, uint24(500), WETH, uint24(3000), NVDAC);
        FrogVault.GrantParams[] memory ps = new FrogVault.GrantParams[](1);
        ps[0] = _grant(USDC, NVDAC, twoHop, 100e6, 300e6);
        vm.prank(owner);
        uint256 twoHopGrant = vault.grant(ps)[0];

        (bool checked, uint256 floor) = vault.priceFloor(twoHopGrant, 50e6);
        assertTrue(checked);
        assertGt(floor, 0);
        vm.prank(operator);
        uint256 out = vault.execute(twoHopGrant, 50e6, 0, twoHop, block.timestamp);

        assertGe(out, floor);
        assertEq(IERC20(NVDAC).balanceOf(address(vault)), out);
        assertEq(IERC20(USDC).balanceOf(address(vault)), 950e6);
        assertEq(IERC20(WETH).balanceOf(address(vault)), 0);
        assertEq(IERC20(WETH).balanceOf(address(adapter)), 0);
        assertEq(IERC20(USDC).allowance(address(adapter), SWAP_ROUTER_02), 0);
    }

    function test_fork_sellStockBackToUsdc() public {
        uint256 shares = _buy(100e6);
        uint256 usdcBefore = IERC20(USDC).balanceOf(address(vault));

        vm.prank(operator);
        uint256 usdcOut = vault.execute(sellGrant, shares, 0, sellPath, block.timestamp);

        assertGt(usdcOut, 0);
        assertEq(IERC20(NVDAC).balanceOf(address(vault)), 0);
        assertEq(IERC20(USDC).balanceOf(address(vault)), usdcBefore + usdcOut);
    }

    function test_fork_rejectsAmountAboveGrant() public {
        vm.prank(operator);
        vm.expectRevert(FrogVault.AmountAboveTradeLimit.selector);
        vault.execute(buyGrant, 100e6 + 1, 0, buyPath, block.timestamp);
    }

    function test_fork_rejectsUngrantedRoute() public {
        bytes memory otherFee = abi.encodePacked(USDC, uint24(10_000), NVDAC);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.RouteNotAllowed.selector, keccak256(otherFee)));
        vault.execute(buyGrant, 50e6, 0, otherFee, block.timestamp);
    }

    function test_fork_directAdapterCallCannotTouchVaultOrRedirectOutput() public {
        // A direct caller can only spend its own tokens and receive the output itself. Redirecting the output of the
        // vault's swaps is rejected in the vault unit tests (test_execute_rejectsChangedRecipient).
        deal(USDC, attacker, 50e6);
        vm.startPrank(attacker);
        IERC20(USDC).approve(address(adapter), 50e6);
        vm.expectRevert(UniswapV3Adapter.RecipientNotCaller.selector);
        adapter.swap(USDC, NVDAC, 50e6, 0, address(vault), buyPath);
        uint256 out = adapter.swap(USDC, NVDAC, 50e6, 0, attacker, buyPath);
        vm.stopPrank();
        assertEq(IERC20(NVDAC).balanceOf(attacker), out);
        assertEq(IERC20(USDC).balanceOf(address(vault)), 1_000e6);
        assertEq(IERC20(NVDAC).balanceOf(address(vault)), 0);
    }

    function test_fork_rejectsSwapBelowOracleFloor() public {
        // With zero spread allowed on both tokens, the 0.3% pool fee alone pushes the fill below the Chainlink floor,
        // so the router rejects the swap even though the operator asked for no minimum.
        vm.prank(owner);
        vault.setTokens(_tokens(0));

        vm.prank(operator);
        vm.expectRevert(bytes("Too little received"));
        vault.execute(buyGrant, 50e6, 0, buyPath, block.timestamp);
    }

    function test_fork_revocationBlocksLaterSwap() public {
        _buy(50e6);
        uint256[] memory ids = new uint256[](1);
        ids[0] = buyGrant;
        vm.prank(owner);
        vault.revoke(ids);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.GrantRevokedError.selector, buyGrant));
        vault.execute(buyGrant, 50e6, 0, buyPath, block.timestamp);
    }
}
