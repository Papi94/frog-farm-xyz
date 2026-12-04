// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console} from "forge-std/Test.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FrogVault} from "../src/FrogVault.sol";
import {FrogVaultFactory} from "../src/FrogVaultFactory.sol";
import {GuardedUniswapV3Adapter} from "../src/adapters/GuardedUniswapV3Adapter.sol";
import {UniswapV3Adapter, ISwapRouter02} from "../src/adapters/UniswapV3Adapter.sol";
import {PriceFloor} from "../src/libraries/PriceFloor.sol";
import {PoolGuardMath} from "../src/libraries/PoolGuardMath.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockAggregator} from "./mocks/MockAggregator.sol";
import {MockV3Factory, MockV3Pool, MockSwapRouter02, MockFeeERC20} from "./mocks/MockUniswapV3.sol";
import {MockTaxOnReceiveERC20} from "./mocks/MockOddTokens.sol";

/// @notice Offline tests of GuardedUniswapV3Adapter through FrogVault.execute, with mock pools whose spot price and
/// TWAP are scripted and Chainlink mock feeds. A "manipulated spot" is a pool whose spot moved while its TWAP did not,
/// which is what a large swap earlier in the same block leaves behind (the Base Sepolia fork test does it with a real
/// swap). The vault's own Chainlink floor and balance checks run as usual after the adapter.
contract GuardedUniswapV3AdapterTest is Test {
    address internal owner = makeAddr("owner");
    address internal operator = makeAddr("operator");
    address internal stranger = makeAddr("stranger");

    FrogVault internal vault;
    GuardedUniswapV3Adapter internal adapter;
    MockV3Factory internal factory;
    MockSwapRouter02 internal router;
    MockERC20 internal usdc;
    MockERC20 internal wbtc;
    MockERC20 internal weth;
    MockAggregator internal usdcFeed;
    MockAggregator internal wbtcFeed;
    MockAggregator internal wethFeed;
    MockV3Pool internal usdcWbtc;
    MockV3Pool internal usdcWeth;
    MockV3Pool internal wethWbtc;

    bytes internal oneHop;
    bytes internal twoHop;
    bytes internal noPool;
    uint256 internal grantId;
    uint256 internal twoHopGrant;

    uint256 internal constant AMOUNT = 1_000e6; // 1,000 USDC
    // 1 WBTC = 100,000 USD, so 1,000 USDC is 0.01 WBTC = 1,000,000 sats at the oracle price.
    uint256 internal constant FAIR_SATS = 1_000_000;

    function setUp() public {
        vm.warp(1_800_000_000);
        MockAggregator sequencerFeed = new MockAggregator(0, 0);
        sequencerFeed.set(0, block.timestamp - 2 hours);
        vault = new FrogVaultFactory(address(sequencerFeed)).createVault(owner);

        usdc = new MockERC20("USD Coin", "USDC", 6);
        wbtc = new MockERC20("Wrapped BTC", "WBTC", 8);
        weth = new MockERC20("Wrapped Ether", "WETH", 18);
        usdcFeed = new MockAggregator(8, 1e8);
        wbtcFeed = new MockAggregator(8, 100_000e8);
        wethFeed = new MockAggregator(8, 3_000e8);

        factory = new MockV3Factory();
        router = new MockSwapRouter02(address(factory));
        adapter = new GuardedUniswapV3Adapter(
            ISwapRouter02(address(router)), address(factory), factory.initCodeHash(), false
        );

        usdcWbtc = factory.createPool(address(usdc), address(wbtc), 500);
        usdcWeth = factory.createPool(address(usdc), address(weth), 500);
        wethWbtc = factory.createPool(address(weth), address(wbtc), 3000);
        // Fair prices: 100,000 USDC per WBTC, 3,000 USDC per WETH, and 33.33 WETH per WBTC.
        usdcWbtc.setPrice(_fairTick(usdcWbtc, address(usdc), 100_000e6, address(wbtc), 1e8));
        usdcWeth.setPrice(_fairTick(usdcWeth, address(usdc), 3_000e6, address(weth), 1e18));
        wethWbtc.setPrice(_fairTick(wethWbtc, address(weth), uint256(100_000e18) / 3_000, address(wbtc), 1e8));

        oneHop = abi.encodePacked(address(usdc), uint24(500), address(wbtc));
        twoHop = abi.encodePacked(address(usdc), uint24(500), address(weth), uint24(3000), address(wbtc));
        noPool = abi.encodePacked(address(usdc), uint24(10_000), address(wbtc));

        usdc.mint(address(vault), 100_000e6);

        FrogVault.TokenSetting[] memory tokens = new FrogVault.TokenSetting[](2);
        tokens[0] = _setting(address(usdc), address(usdcFeed), false);
        tokens[1] = _setting(address(wbtc), address(wbtcFeed), false);

        bytes32[] memory routes = new bytes32[](2);
        routes[0] = keccak256(oneHop);
        routes[1] = keccak256(noPool);
        bytes32[] memory routes2 = new bytes32[](1);
        routes2[0] = keccak256(twoHop);
        FrogVault.GrantParams[] memory ps = new FrogVault.GrantParams[](2);
        ps[0] = _grantParams(routes);
        ps[1] = _grantParams(routes2);

        bytes[] memory setup = new bytes[](3);
        setup[0] = abi.encodeCall(FrogVault.setAdapter, (address(adapter), true));
        setup[1] = abi.encodeCall(FrogVault.setTokens, (tokens));
        setup[2] = abi.encodeCall(FrogVault.grant, (ps));
        vm.prank(owner);
        uint256[] memory ids = abi.decode(vault.multicall(setup)[2], (uint256[]));
        (grantId, twoHopGrant) = (ids[0], ids[1]);
    }

    // ---------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------

    /// @dev The pool tick at which `rawA` of tokenA is worth `rawB` of tokenB (the pool's other token).
    function _fairTick(MockV3Pool pool, address tokenA, uint256 rawA, address, uint256 rawB)
        internal
        view
        returns (int24)
    {
        (uint256 raw0, uint256 raw1) = pool.token0() == tokenA ? (rawA, rawB) : (rawB, rawA);
        uint160 sqrtPriceX96 = uint160(Math.sqrt(Math.mulDiv(raw1, 1 << 192, raw0)));
        return TickMath.getTickAtSqrtPrice(sqrtPriceX96);
    }

    /// @dev Moves `pool`'s spot by `ticks` against a trader selling `tokenIn` (less output), leaving the TWAP.
    function _spotAgainst(MockV3Pool pool, address tokenIn, int24 ticks) internal {
        // Selling token0 receives token1 at price token1/token0, which falls as the tick falls.
        int24 signed = pool.token0() == tokenIn ? -ticks : ticks;
        pool.setSpot(pool.spotTick() + signed);
    }

    function _setting(address token, address feed, bool oracleOff)
        internal
        pure
        returns (FrogVault.TokenSetting memory)
    {
        return FrogVault.TokenSetting({
            token: token,
            config: FrogVault.TokenConfig({
                allowed: true,
                oracleCheckDisabled: oracleOff,
                feed: oracleOff ? address(0) : feed,
                maxSpreadBps: 100,
                maxStaleness: 1 hours
            })
        });
    }

    function _grantParams(bytes32[] memory routes) internal view returns (FrogVault.GrantParams memory) {
        return FrogVault.GrantParams({
            operator: operator,
            adapter: address(adapter),
            tokenIn: address(usdc),
            tokenOut: address(wbtc),
            maxAmountPerTrade: 10_000e6,
            totalBudget: 100_000e6,
            expiry: uint64(block.timestamp + 30 days),
            maxExecutionsPerWindow: 100,
            windowSeconds: 1 hours,
            routeHashes: routes
        });
    }

    function _exec(uint256 id, bytes memory route, uint256 minOut) internal returns (uint256) {
        vm.prank(operator);
        return vault.execute(id, AMOUNT, minOut, route, block.timestamp);
    }

    function _expectExecRevert(uint256 id, bytes memory route, uint256 minOut, bytes memory err) internal {
        vm.prank(operator);
        vm.expectRevert(err);
        vault.execute(id, AMOUNT, minOut, route, block.timestamp);
    }

    function _config(bool twapOff, bool oracleOff, uint16 twapBps, uint16 oracleBps, uint16 slipBps, uint32 window)
        internal
        pure
        returns (GuardedUniswapV3Adapter.GuardConfig memory)
    {
        return GuardedUniswapV3Adapter.GuardConfig({
            twapCheckDisabled: twapOff,
            oracleCheckDisabled: oracleOff,
            maxSpotTwapDeviationBps: twapBps,
            maxSpotOracleDeviationBps: oracleBps,
            maxSlippageBps: slipBps,
            twapWindow: window
        });
    }

    function _setConfig(GuardedUniswapV3Adapter.GuardConfig memory c) internal {
        vm.prank(owner);
        adapter.setGuardConfig(address(vault), c);
    }

    /// @dev Turns the vault's oracle check off for `token`. That weakens the token, which invalidates existing grants
    /// (FrogVault.setTokens), so the one-hop grant is recreated under the new settings, as an owner would.
    function _vaultOracleOff(address token) internal {
        FrogVault.TokenSetting[] memory s = new FrogVault.TokenSetting[](1);
        s[0] = _setting(token, address(0), true);
        vm.prank(owner);
        vault.setTokens(s);
        assertTrue(vault.grantInvalidated(grantId));
        grantId = _regrant(address(adapter));
    }

    function _regrant(address adapter_) internal returns (uint256 id) {
        bytes32[] memory routes = new bytes32[](2);
        routes[0] = keccak256(oneHop);
        routes[1] = keccak256(noPool);
        FrogVault.GrantParams[] memory ps = new FrogVault.GrantParams[](1);
        ps[0] = _grantParams(routes);
        ps[0].adapter = adapter_;
        vm.prank(owner);
        id = vault.grant(ps)[0];
    }

    // ---------------------------------------------------------------------
    // Normal trades
    // ---------------------------------------------------------------------

    function test_defaultsApplyToNewVault() public view {
        (GuardedUniswapV3Adapter.GuardConfig memory c, bool isDefault) = adapter.guardSettings(address(vault));
        assertTrue(isDefault);
        assertFalse(c.twapCheckDisabled);
        assertFalse(c.oracleCheckDisabled);
        assertEq(c.maxSpotTwapDeviationBps, 200);
        assertEq(c.maxSpotOracleDeviationBps, 300);
        assertEq(c.maxSlippageBps, 50);
        assertEq(c.twapWindow, 300);
        assertEq(adapter.maxSlippageBps(address(vault)), 50);
    }

    function test_normalSwapPassesAndDeliversToVault() public {
        uint256 out = _exec(grantId, oneHop, 0);
        // Spot = TWAP = fair price (within one tick), 5 bps pool fee, no impact.
        assertApproxEqRel(out, FAIR_SATS * 9995 / 10_000, 2e14);
        assertEq(wbtc.balanceOf(address(vault)), out);
        assertEq(usdc.allowance(address(adapter), address(router)), 0);
        assertEq(usdc.balanceOf(address(adapter)), 0);
    }

    function test_multiHopPasses() public {
        (uint256 twapOut, uint256 minOut) = adapter.twapQuote(address(vault), twoHop, AMOUNT);
        // Two fees: 5 bps and 30 bps.
        assertApproxEqRel(twapOut, FAIR_SATS * 9995 / 10_000 * 9970 / 10_000, 3e14);
        assertEq(minOut, Math.mulDiv(twapOut, 9950, 10_000, Math.Rounding.Ceil));
        uint256 out = _exec(twoHopGrant, twoHop, 0);
        assertEq(router.lastAmountOutMinimum(), minOut);
        assertGe(out, minOut);
    }

    function test_operatorMinBelowTwapFloorIsRaised() public {
        uint256 floor = adapter.twapMinOut(address(vault), oneHop, AMOUNT);
        (, uint256 vaultFloor) = vault.priceFloor(grantId, AMOUNT);
        assertGt(floor, vaultFloor); // 50 bps + fee is tighter than the vault's 200 bps oracle spread
        _exec(grantId, oneHop, 1);
        assertEq(router.lastAmountOutMinimum(), floor);
    }

    function test_operatorMinAboveTwapFloorIsKept() public {
        uint256 floor = adapter.twapMinOut(address(vault), oneHop, AMOUNT);
        _exec(grantId, oneHop, floor + 7);
        assertEq(router.lastAmountOutMinimum(), floor + 7);
    }

    function test_previewMatchesSwapFloor() public view {
        (uint256 twapOut, uint256 minOut) =
            adapter.previewSwap(address(vault), address(usdc), address(wbtc), AMOUNT, oneHop);
        (uint256 qOut, uint256 qMin) = adapter.twapQuote(address(vault), oneHop, AMOUNT);
        assertEq(twapOut, qOut);
        assertEq(minOut, qMin);
    }

    // ---------------------------------------------------------------------
    // Manipulation
    // ---------------------------------------------------------------------

    function test_manipulatedSpotReverts() public {
        // A large swap earlier in the block moved the spot ~5% (500 ticks); the TWAP has not moved.
        int24 twapTick = usdcWbtc.twapTick();
        _spotAgainst(usdcWbtc, address(usdc), 500);
        uint256 dev = PoolGuardMath.tickDeviationBps(usdcWbtc.spotTick(), twapTick);
        _expectExecRevert(
            grantId,
            oneHop,
            0,
            abi.encodeWithSelector(
                GuardedUniswapV3Adapter.PoolSpotTwapDeviation.selector,
                address(usdcWbtc),
                usdcWbtc.spotTick(),
                twapTick,
                dev,
                uint256(200)
            )
        );
    }

    function test_manipulatedSecondHopReverts() public {
        _spotAgainst(wethWbtc, address(weth), 300);
        vm.prank(operator);
        vm.expectPartialRevert(GuardedUniswapV3Adapter.PoolSpotTwapDeviation.selector);
        vault.execute(twoHopGrant, AMOUNT, 0, twoHop, block.timestamp);
    }

    function test_manipulationInTradersFavourAlsoReverts() public {
        _spotAgainst(usdcWbtc, address(usdc), -500);
        vm.prank(operator);
        vm.expectPartialRevert(GuardedUniswapV3Adapter.PoolSpotTwapDeviation.selector);
        vault.execute(grantId, AMOUNT, 0, oneHop, block.timestamp);
    }

    function test_spotWithinTwapBoundButAgainstTradeStoppedBySlippageFloor() public {
        // 1.5% against the trade passes the 2% spot/TWAP check and the 3% Chainlink check, but the router must still
        // deliver the TWAP price less 50 bps.
        _spotAgainst(usdcWbtc, address(usdc), 150);
        _expectExecRevert(grantId, oneHop, 0, bytes("Too little received"));
    }

    function test_priceImpactAboveSlippageReverts() public {
        router.setImpactBps(60);
        _expectExecRevert(grantId, oneHop, 0, bytes("Too little received"));
        router.setImpactBps(40);
        _exec(grantId, oneHop, 0);
    }

    function test_multiBlockManipulationCaughtByOracle() public {
        // Spot and TWAP both moved 5% (a manipulation held for the whole window): the TWAP check passes, Chainlink
        // does not.
        int24 moved = usdcWbtc.spotTick() + (usdcWbtc.token0() == address(usdc) ? int24(-500) : int24(500));
        usdcWbtc.setPrice(moved);
        vm.prank(operator);
        vm.expectPartialRevert(GuardedUniswapV3Adapter.PoolOracleDeviation.selector);
        vault.execute(grantId, AMOUNT, 0, oneHop, block.timestamp);
    }

    function test_oracleDeviationWithinBoundPasses() public {
        // 1% in the trader's favour on spot and TWAP: within 300 bps of Chainlink.
        int24 moved = usdcWbtc.spotTick() + (usdcWbtc.token0() == address(usdc) ? int24(100) : int24(-100));
        usdcWbtc.setPrice(moved);
        _exec(grantId, oneHop, 0);
    }

    function test_staleFeedReverts() public {
        wbtcFeed.set(100_000e8, block.timestamp - 2 hours);
        // The vault reads the feed first...
        _expectExecRevert(grantId, oneHop, 0, abi.encodeWithSelector(PriceFloor.StalePrice.selector, address(wbtcFeed)));
        // ...and the adapter reads it the same way on its own.
        vm.expectRevert(abi.encodeWithSelector(PriceFloor.StalePrice.selector, address(wbtcFeed)));
        adapter.previewSwap(address(vault), address(usdc), address(wbtc), AMOUNT, oneHop);
    }

    function test_invalidFeedAnswerReverts() public {
        wbtcFeed.set(0, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(PriceFloor.InvalidPrice.selector, address(wbtcFeed)));
        adapter.previewSwap(address(vault), address(usdc), address(wbtc), AMOUNT, oneHop);
    }

    // ---------------------------------------------------------------------
    // Oracle opt-out
    // ---------------------------------------------------------------------

    function test_vaultOracleOff_manipulatedSpotStillReverts() public {
        _vaultOracleOff(address(wbtc));
        _spotAgainst(usdcWbtc, address(usdc), 500);
        vm.prank(operator);
        vm.expectPartialRevert(GuardedUniswapV3Adapter.PoolSpotTwapDeviation.selector);
        vault.execute(grantId, AMOUNT, 1, oneHop, block.timestamp);
    }

    function test_vaultOracleOff_normalTradeUsesTwapFloor() public {
        _vaultOracleOff(address(wbtc));
        // A stale or broken feed no longer matters: the adapter skips Chainlink like PriceFloor does.
        wbtcFeed.set(0, 1);
        uint256 floor = adapter.twapMinOut(address(vault), oneHop, AMOUNT);
        uint256 out = _exec(grantId, oneHop, 1);
        assertEq(router.lastAmountOutMinimum(), floor);
        assertGe(out, floor);
    }

    function test_vaultOracleOff_multiBlockManipulationPassesOracleSkip() public {
        // Without Chainlink, a price moved for the whole window is not detectable on-chain: the residual risk the
        // owner accepts with the opt-out. Spot/TWAP and the slippage floor still hold.
        _vaultOracleOff(address(wbtc));
        int24 moved = usdcWbtc.spotTick() + (usdcWbtc.token0() == address(usdc) ? int24(-500) : int24(500));
        usdcWbtc.setPrice(moved);
        _exec(grantId, oneHop, 1);
    }

    function test_vaultOracleOff_slippageFloorStillHolds() public {
        _vaultOracleOff(address(usdc));
        router.setImpactBps(80);
        _expectExecRevert(grantId, oneHop, 1, bytes("Too little received"));
    }

    function test_guardOracleOptOutSkipsChainlinkCheckOnly() public {
        _setConfig(_config(false, true, 200, 300, 50, 300));
        int24 moved = usdcWbtc.spotTick() + (usdcWbtc.token0() == address(usdc) ? int24(100) : int24(-100));
        usdcWbtc.setPrice(moved + (usdcWbtc.token0() == address(usdc) ? int24(400) : int24(-400)));
        // 5% in the trader's favour vs Chainlink: allowed with the guard's oracle check off.
        _exec(grantId, oneHop, 0);
    }

    function test_twapOptOutSkipsDeviationButKeepsSlippageFloor() public {
        _setConfig(_config(true, false, 200, 300, 50, 300));
        _spotAgainst(usdcWbtc, address(usdc), 250); // 2.5% against: no spot/TWAP check, but the floor catches it
        _expectExecRevert(grantId, oneHop, 0, bytes("Too little received"));
    }

    // ---------------------------------------------------------------------
    // Pools and history
    // ---------------------------------------------------------------------

    function test_lowCardinalityReverts() public {
        usdcWbtc.setHistory(1, 40);
        _expectExecRevert(
            grantId,
            oneHop,
            0,
            abi.encodeWithSelector(
                GuardedUniswapV3Adapter.ObservationTooShort.selector, address(usdcWbtc), uint16(1), uint32(300)
            )
        );
        // The same revert in the quote views; never a silent skip.
        vm.expectPartialRevert(GuardedUniswapV3Adapter.ObservationTooShort.selector);
        adapter.twapQuote(address(vault), oneHop, AMOUNT);
    }

    function test_longerWindowNeedsLongerHistory() public {
        usdcWbtc.setHistory(50, 600);
        _setConfig(_config(false, false, 200, 300, 50, 900));
        vm.prank(operator);
        vm.expectPartialRevert(GuardedUniswapV3Adapter.ObservationTooShort.selector);
        vault.execute(grantId, AMOUNT, 0, oneHop, block.timestamp);
        _setConfig(_config(false, false, 200, 300, 50, 600));
        _exec(grantId, oneHop, 0);
    }

    function test_missingPoolReverts() public {
        _expectExecRevert(
            grantId,
            noPool,
            0,
            abi.encodeWithSelector(
                GuardedUniswapV3Adapter.PoolNotFound.selector, address(usdc), address(wbtc), uint24(10_000)
            )
        );
    }

    function test_poolAddressMatchesFactory() public view {
        assertEq(adapter.poolAddress(address(usdc), address(wbtc), 500), address(usdcWbtc));
        assertEq(adapter.poolAddress(address(wbtc), address(usdc), 500), address(usdcWbtc));
        assertEq(adapter.poolAddress(address(weth), address(wbtc), 3000), address(wethWbtc));
    }

    function test_constructorRejectsRouterOfAnotherFactory() public {
        MockSwapRouter02 other = new MockSwapRouter02(makeAddr("otherFactory"));
        bytes32 initCodeHash = factory.initCodeHash();
        vm.expectRevert(
            abi.encodeWithSelector(
                GuardedUniswapV3Adapter.RouterFactoryMismatch.selector, makeAddr("otherFactory"), address(factory)
            )
        );
        new GuardedUniswapV3Adapter(ISwapRouter02(address(other)), address(factory), initCodeHash, false);
        vm.expectRevert(GuardedUniswapV3Adapter.ZeroAddress.selector);
        new GuardedUniswapV3Adapter(ISwapRouter02(address(router)), address(factory), bytes32(0), false);
    }

    // ---------------------------------------------------------------------
    // Existing adapter checks
    // ---------------------------------------------------------------------

    function test_keepsPathAndRecipientChecks() public {
        address a = address(usdc);
        address b = address(wbtc);
        vm.expectRevert(GuardedUniswapV3Adapter.RecipientNotCaller.selector);
        adapter.swap(a, b, 1, 0, stranger, oneHop);
        vm.expectRevert(GuardedUniswapV3Adapter.InvalidPath.selector);
        adapter.swap(a, b, 1, 0, address(this), abi.encodePacked(a));
        vm.expectRevert(GuardedUniswapV3Adapter.InvalidPath.selector);
        adapter.swap(a, b, 1, 0, address(this), abi.encodePacked(oneHop, uint8(0)));
        vm.expectRevert(GuardedUniswapV3Adapter.PathTokenMismatch.selector);
        adapter.swap(b, a, 1, 0, address(this), oneHop);
        vm.expectRevert(GuardedUniswapV3Adapter.PathTokenMismatch.selector);
        adapter.swap(a, address(weth), 1, 0, address(this), oneHop);
    }

    // ---------------------------------------------------------------------
    // Owner settings
    // ---------------------------------------------------------------------

    function test_ownerSetsConfigWithEvent() public {
        GuardedUniswapV3Adapter.GuardConfig memory c = _config(false, false, 150, 250, 30, 600);
        vm.expectEmit(true, true, false, true, address(adapter));
        emit GuardedUniswapV3Adapter.GuardConfigSet(address(vault), owner, c);
        _setConfig(c);
        (GuardedUniswapV3Adapter.GuardConfig memory got, bool isDefault) = adapter.guardSettings(address(vault));
        assertFalse(isDefault);
        assertEq(abi.encode(got), abi.encode(c));
        assertEq(adapter.maxSlippageBps(address(vault)), 30);

        vm.expectEmit(true, true, false, false, address(adapter));
        emit GuardedUniswapV3Adapter.GuardConfigReset(address(vault), owner);
        vm.prank(owner);
        adapter.resetGuardConfig(address(vault));
        (, isDefault) = adapter.guardSettings(address(vault));
        assertTrue(isDefault);
    }

    function test_vaultCanSetConfigThroughOwnerExecute() public {
        GuardedUniswapV3Adapter.GuardConfig memory c = _config(false, false, 100, 200, 25, 300);
        FrogVault.Call[] memory calls = new FrogVault.Call[](1);
        calls[0] = FrogVault.Call({
            target: address(adapter),
            value: 0,
            data: abi.encodeCall(GuardedUniswapV3Adapter.setGuardConfig, (address(vault), c))
        });
        vm.prank(owner);
        vault.ownerExecute(calls);
        assertEq(adapter.maxSlippageBps(address(vault)), 25);
    }

    function test_onlyOwnerCanSetConfig() public {
        GuardedUniswapV3Adapter.GuardConfig memory loose = _config(true, true, 1000, 2000, 500, 3600);
        for (uint256 i; i < 2; ++i) {
            address who = i == 0 ? stranger : operator;
            vm.prank(who);
            vm.expectRevert(abi.encodeWithSelector(GuardedUniswapV3Adapter.NotVaultOwner.selector, address(vault), who));
            adapter.setGuardConfig(address(vault), loose);
            vm.prank(who);
            vm.expectRevert(abi.encodeWithSelector(GuardedUniswapV3Adapter.NotVaultOwner.selector, address(vault), who));
            adapter.resetGuardConfig(address(vault));
        }
        vm.expectRevert(GuardedUniswapV3Adapter.ZeroAddress.selector);
        adapter.setGuardConfig(address(0), loose);
    }

    function test_ownershipTransferMovesControl() public {
        address newOwner = makeAddr("newOwner");
        vm.prank(owner);
        vault.transferOwnership(newOwner);
        vm.prank(newOwner);
        vault.acceptOwnership();
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(GuardedUniswapV3Adapter.NotVaultOwner.selector, address(vault), owner));
        adapter.resetGuardConfig(address(vault));
        vm.prank(newOwner);
        adapter.resetGuardConfig(address(vault));
    }

    function test_settingsArePerVault() public {
        FrogVault other = new FrogVaultFactory(address(0)).createVault(stranger);
        _setConfig(_config(false, false, 100, 200, 10, 300));
        assertEq(adapter.maxSlippageBps(address(vault)), 10);
        assertEq(adapter.maxSlippageBps(address(other)), 50);
        // The vault's owner cannot touch another vault's settings.
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(GuardedUniswapV3Adapter.NotVaultOwner.selector, address(other), owner));
        adapter.resetGuardConfig(address(other));
        assertEq(Ownable(address(other)).owner(), stranger);
    }

    function test_boundsAccepted() public {
        _setConfig(_config(false, false, 10, 10, 1, 120));
        _setConfig(_config(false, false, 1000, 2000, 500, 3600));
    }

    function test_boundsRejected() public {
        GuardedUniswapV3Adapter.GuardConfig[8] memory bad = [
            _config(false, false, 9, 300, 50, 300),
            _config(false, false, 1001, 300, 50, 300),
            _config(false, false, 200, 9, 50, 300),
            _config(false, false, 200, 2001, 50, 300),
            _config(false, false, 200, 300, 0, 300),
            _config(false, false, 200, 300, 501, 300),
            _config(false, false, 200, 300, 50, 119),
            _config(true, true, 200, 300, 50, 3601)
        ];
        for (uint256 i; i < bad.length; ++i) {
            vm.prank(owner);
            vm.expectRevert(GuardedUniswapV3Adapter.InvalidGuardConfig.selector);
            adapter.setGuardConfig(address(vault), bad[i]);
        }
    }

    function testFuzz_validateConfigMatchesBounds(uint16 twapBps, uint16 oracleBps, uint16 slipBps, uint32 window)
        public
        view
    {
        bool ok = twapBps >= 10 && twapBps <= 1000 && oracleBps >= 10 && oracleBps <= 2000 && slipBps >= 1
            && slipBps <= 500 && window >= 120 && window <= 3600;
        GuardedUniswapV3Adapter.GuardConfig memory c = _config(false, false, twapBps, oracleBps, slipBps, window);
        try adapter.validateConfig(c) {
            assertTrue(ok);
        } catch {
            assertFalse(ok);
        }
    }

    function testFuzz_slippageFloorTracksSetting(uint16 slipBps) public {
        slipBps = uint16(bound(slipBps, 1, 500));
        _setConfig(_config(false, false, 200, 300, slipBps, 300));
        (uint256 twapOut, uint256 minOut) = adapter.twapQuote(address(vault), oneHop, AMOUNT);
        assertEq(minOut, Math.mulDiv(twapOut, 10_000 - slipBps, 10_000, Math.Rounding.Ceil));
    }

    // ---------------------------------------------------------------------
    // Production profile (oracle required)
    // ---------------------------------------------------------------------

    function _productionAdapter() internal returns (GuardedUniswapV3Adapter prod, uint256 prodGrant) {
        prod =
            new GuardedUniswapV3Adapter(ISwapRouter02(address(router)), address(factory), factory.initCodeHash(), true);
        bytes32[] memory routes = new bytes32[](1);
        routes[0] = keccak256(oneHop);
        FrogVault.GrantParams[] memory ps = new FrogVault.GrantParams[](1);
        ps[0] = _grantParams(routes);
        ps[0].adapter = address(prod);
        vm.startPrank(owner);
        vault.setAdapter(address(prod), true);
        prodGrant = vault.grant(ps)[0];
        vm.stopPrank();
    }

    function test_production_ownerCannotOptOutOfOracle() public {
        (GuardedUniswapV3Adapter prod,) = _productionAdapter();
        assertTrue(prod.oracleRequired());
        vm.prank(owner);
        vm.expectRevert(GuardedUniswapV3Adapter.OracleOptOutNotAllowed.selector);
        prod.setGuardConfig(address(vault), _config(false, true, 200, 300, 50, 300));
        // Every other setting stays the owner's.
        vm.prank(owner);
        prod.setGuardConfig(address(vault), _config(true, false, 1000, 2000, 500, 3600));
    }

    function test_production_vaultOracleOptOutBlocksSwap() public {
        (GuardedUniswapV3Adapter prod, uint256 prodGrant) = _productionAdapter();
        _exec(prodGrant, oneHop, 0);
        _vaultOracleOff(address(wbtc));
        assertTrue(vault.grantInvalidated(prodGrant));
        prodGrant = _regrant(address(prod));
        _expectExecRevert(
            prodGrant,
            oneHop,
            1,
            abi.encodeWithSelector(GuardedUniswapV3Adapter.OracleCheckRequired.selector, address(wbtc))
        );
        vm.expectRevert(abi.encodeWithSelector(GuardedUniswapV3Adapter.OracleCheckRequired.selector, address(wbtc)));
        prod.previewSwap(address(vault), address(usdc), address(wbtc), AMOUNT, oneHop);
    }

    function test_production_persistentDislocationCaught() public {
        // The C2 scenario: spot and TWAP both moved 5% for the whole window. The optional profile without Chainlink
        // agrees with the distorted price (test_vaultOracleOff_multiBlockManipulationPassesOracleSkip); the production
        // profile always compares with Chainlink.
        (, uint256 prodGrant) = _productionAdapter();
        int24 moved = usdcWbtc.spotTick() + (usdcWbtc.token0() == address(usdc) ? int24(-500) : int24(500));
        usdcWbtc.setPrice(moved);
        vm.prank(operator);
        vm.expectPartialRevert(GuardedUniswapV3Adapter.PoolOracleDeviation.selector);
        vault.execute(prodGrant, AMOUNT, 0, oneHop, block.timestamp);
    }

    // ---------------------------------------------------------------------
    // Decimals and overflow
    // ---------------------------------------------------------------------

    function _pairWith(MockERC20 out, address feed) internal returns (bytes memory route, MockV3Pool pool) {
        pool = factory.createPool(address(usdc), address(out), 500);
        route = abi.encodePacked(address(usdc), uint24(500), address(out));
        FrogVault.TokenSetting[] memory s = new FrogVault.TokenSetting[](1);
        s[0] = _setting(address(out), feed, false);
        vm.prank(owner);
        vault.setTokens(s);
    }

    function test_highDecimalTokenWithinBoundsQuotes() public {
        // A 36-decimal token at 1 USD: the reference amount and the Chainlink conversion use exponents up to 72.
        MockERC20 big = new MockERC20("Big", "BIG", 36);
        (bytes memory route, MockV3Pool pool) = _pairWith(big, address(new MockAggregator(18, 1e18)));
        pool.setPrice(_fairTick(pool, address(usdc), 1e6, address(big), 1e36));
        (uint256 twapOut,) = adapter.previewSwap(address(vault), address(usdc), address(big), AMOUNT, route);
        assertApproxEqRel(twapOut, 1_000e36 * 9995 / 10_000, 2e14);
    }

    function test_unsupportedTokenDecimalsReverts() public {
        // The vault refuses a 37-decimal token at allowlisting, so this models an upgradeable token whose decimals
        // change after it was allowed.
        MockERC20 huge = new MockERC20("Huge", "HUGE", 36);
        (bytes memory route, MockV3Pool pool) = _pairWith(huge, address(new MockAggregator(8, 1e8)));
        pool.setPrice(0);
        vm.mockCall(address(huge), abi.encodeWithSignature("decimals()"), abi.encode(uint8(37)));
        vm.expectRevert(abi.encodeWithSelector(PriceFloor.UnsupportedTokenDecimals.selector, address(huge), uint8(37)));
        adapter.previewSwap(address(vault), address(usdc), address(huge), AMOUNT, route);
    }

    function test_unsupportedFeedDecimalsReverts() public {
        // As above, for a feed whose decimals change after the token was allowed.
        MockERC20 tok = new MockERC20("Tok", "TOK", 18);
        MockAggregator feed = new MockAggregator(18, 1e18);
        (bytes memory route, MockV3Pool pool) = _pairWith(tok, address(feed));
        pool.setPrice(_fairTick(pool, address(usdc), 1e6, address(tok), 1e18));
        vm.mockCall(address(feed), abi.encodeWithSignature("decimals()"), abi.encode(uint8(19)));
        vm.expectRevert(abi.encodeWithSelector(PriceFloor.UnsupportedFeedDecimals.selector, address(feed), uint8(19)));
        adapter.previewSwap(address(vault), address(usdc), address(tok), AMOUNT, route);
    }

    function test_quoteOverflowIsExplicit() public {
        // A pool at the top of the price range: the TWAP quote of a huge input cannot fit in 256 bits.
        usdcWbtc.setPrice(usdcWbtc.token0() == address(usdc) ? TickMath.MAX_TICK - 1 : TickMath.MIN_TICK + 1);
        vm.expectRevert(PoolGuardMath.QuoteOverflow.selector);
        adapter.twapQuote(address(vault), oneHop, type(uint256).max / 2);
    }

    // ---------------------------------------------------------------------
    // Input accounting
    // ---------------------------------------------------------------------

    function test_unconsumedInputIsRefundedToVault() public {
        // A v3 swap that hits its price limit consumes only part of the input. The TWAP floor is for the whole
        // input, so a fill short by more than the slippage setting reverts; a nearly complete one passes, and the
        // unconsumed input goes back to the vault, which charges only what was spent.
        router.setConsumeBps(6_000);
        _expectExecRevert(grantId, oneHop, 1, bytes("Too little received"));
        router.setConsumeBps(9_990);
        usdc.mint(address(adapter), 123); // stray dust stays where it is
        uint256 before = usdc.balanceOf(address(vault));
        _exec(grantId, oneHop, 1);
        assertEq(usdc.balanceOf(address(vault)), before - AMOUNT * 9_990 / 10_000);
        assertEq(usdc.balanceOf(address(adapter)), 123);
        assertEq(vault.getGrant(grantId).spent, AMOUNT * 9_990 / 10_000);
        assertEq(usdc.allowance(address(adapter), address(router)), 0);
    }

    function test_feeOnTransferOutputCheckedAgainstTwapFloor() public {
        // Gemini C-1: the router checks its gross output against the raised TWAP floor, but a token taxed on delivery
        // reaches the vault 1% short. With the vault's oracle off, the vault only checks the operator's minimum of 1,
        // so the adapter must check what actually arrived.
        MockTaxOnReceiveERC20 taxed = new MockTaxOnReceiveERC20("Taxed", "TAX", 8);
        MockV3Pool pool = factory.createPool(address(usdc), address(taxed), 500);
        pool.setPrice(_fairTick(pool, address(usdc), 100_000e6, address(taxed), 1e8));
        bytes memory route = abi.encodePacked(address(usdc), uint24(500), address(taxed));
        FrogVault.TokenSetting[] memory s = new FrogVault.TokenSetting[](1);
        s[0] = _setting(address(taxed), address(0), true);
        bytes32[] memory routes = new bytes32[](1);
        routes[0] = keccak256(route);
        FrogVault.GrantParams[] memory ps = new FrogVault.GrantParams[](1);
        ps[0] = _grantParams(routes);
        ps[0].tokenOut = address(taxed);
        vm.startPrank(owner);
        vault.setTokens(s);
        uint256 id = vault.grant(ps)[0];
        vm.stopPrank();

        // The router's own check passes (otherwise it would revert "Too little received"); the adapter's does not.
        vm.prank(operator);
        vm.expectPartialRevert(GuardedUniswapV3Adapter.InsufficientOutput.selector);
        vault.execute(id, AMOUNT, 1, route, block.timestamp);
    }

    function test_swapReturnsMeasuredOutput() public {
        uint256 before = wbtc.balanceOf(address(vault));
        uint256 out = _exec(grantId, oneHop, 0);
        assertEq(out, wbtc.balanceOf(address(vault)) - before);
    }

    function test_feeOnTransferInputReverts() public {
        MockFeeERC20 taxed = new MockFeeERC20("Taxed", "TAX", 6);
        MockV3Pool pool = factory.createPool(address(taxed), address(wbtc), 500);
        pool.setPrice(_fairTick(pool, address(taxed), 100_000e6, address(wbtc), 1e8));
        bytes memory route = abi.encodePacked(address(taxed), uint24(500), address(wbtc));
        FrogVault.TokenSetting[] memory s = new FrogVault.TokenSetting[](1);
        s[0] = _setting(address(taxed), address(usdcFeed), false);
        bytes32[] memory routes = new bytes32[](1);
        routes[0] = keccak256(route);
        FrogVault.GrantParams[] memory ps = new FrogVault.GrantParams[](1);
        ps[0] = _grantParams(routes);
        ps[0].tokenIn = address(taxed);
        vm.startPrank(owner);
        vault.setTokens(s);
        uint256 id = vault.grant(ps)[0];
        vm.stopPrank();
        taxed.mint(address(vault), 10_000e6);
        _expectExecRevert(
            id,
            route,
            0,
            abi.encodeWithSelector(GuardedUniswapV3Adapter.InputNotReceived.selector, AMOUNT * 99 / 100, AMOUNT)
        );
    }

    // ---------------------------------------------------------------------
    // The operator cannot reach the settings
    // ---------------------------------------------------------------------

    function test_operatorCannotReachSetGuardConfig() public {
        // FrogVault.execute only ever calls ISwapAdapter.swap(tokenIn, tokenOut, amountIn, minOut, vault, route) on
        // the grant's adapter; the operator controls only the amounts and the route bytes, which must be a granted
        // hash. Calldata for setGuardConfig as a route is not granted...
        bytes memory loosen = abi.encodeCall(
            GuardedUniswapV3Adapter.setGuardConfig, (address(vault), _config(true, true, 1000, 2000, 500, 3600))
        );
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.RouteNotAllowed.selector, keccak256(loosen)));
        vault.execute(grantId, AMOUNT, 1, loosen, block.timestamp);

        // ...and even if an owner granted those bytes, the adapter receives them as a swap path, never as a call.
        bytes32[] memory routes = new bytes32[](1);
        routes[0] = keccak256(loosen);
        FrogVault.GrantParams[] memory ps = new FrogVault.GrantParams[](1);
        ps[0] = _grantParams(routes);
        vm.prank(owner);
        uint256 id = vault.grant(ps)[0];
        vm.prank(operator);
        vm.expectRevert();
        vault.execute(id, AMOUNT, 1, loosen, block.timestamp);
        (, bool isDefault) = adapter.guardSettings(address(vault));
        assertTrue(isDefault);
    }

    // ---------------------------------------------------------------------
    // Gas
    // ---------------------------------------------------------------------

    function _gasOf(uint256 id, bytes memory route) internal returns (uint256 used) {
        vm.prank(operator);
        uint256 g = gasleft();
        vault.execute(id, AMOUNT, 0, route, block.timestamp);
        used = g - gasleft();
    }

    /// @notice Logs vault.execute gas with the plain and the guarded adapter over the same mock pools. Mock pools are
    /// cheaper than real ones; the Base Sepolia fork test reports real numbers.
    function test_gas_guardOverhead() public {
        UniswapV3Adapter plain = new UniswapV3Adapter(ISwapRouter02(address(router)));
        bytes32[] memory routes = new bytes32[](1);
        routes[0] = keccak256(oneHop);
        FrogVault.GrantParams[] memory ps = new FrogVault.GrantParams[](1);
        ps[0] = _grantParams(routes);
        ps[0].adapter = address(plain);
        vm.startPrank(owner);
        vault.setAdapter(address(plain), true);
        uint256 plainGrant = vault.grant(ps)[0];
        vm.stopPrank();

        uint256 snap = vm.snapshotState();
        uint256 plainGas = _gasOf(plainGrant, oneHop);
        vm.revertToState(snap);
        uint256 guardedGas = _gasOf(grantId, oneHop);
        vm.revertToState(snap);
        uint256 guardedTwoHopGas = _gasOf(twoHopGrant, twoHop);
        console.log("execute, plain adapter, 1 hop (mock)", plainGas);
        console.log("execute, guarded adapter, 1 hop (mock)", guardedGas);
        console.log("execute, guarded adapter, 2 hops (mock)", guardedTwoHopGas);
    }
}

/// @notice Fuzz tests of the guard's price math.
contract PoolGuardMathTest is Test {
    function testFuzz_tickDeviationSymmetricAndMonotone(int24 a, int24 b, uint16 step) public pure {
        a = int24(bound(a, TickMath.MIN_TICK, TickMath.MAX_TICK));
        b = int24(bound(b, TickMath.MIN_TICK, TickMath.MAX_TICK));
        uint256 dev = PoolGuardMath.tickDeviationBps(a, b);
        assertEq(dev, PoolGuardMath.tickDeviationBps(b, a));
        if (a == b) assertEq(dev, 0);
        // Moving b further from a never lowers the deviation.
        int256 further = a >= b ? int256(b) - int256(uint256(step)) : int256(b) + int256(uint256(step));
        if (further >= TickMath.MIN_TICK && further <= TickMath.MAX_TICK) {
            assertGe(PoolGuardMath.tickDeviationBps(a, int24(further)), dev);
        }
    }

    function testFuzz_tickDeviationMatchesPowerOf1_0001(uint16 d) public pure {
        uint256 delta = bound(d, 0, 10_000);
        uint256 dev = PoolGuardMath.tickDeviationBps(int24(int256(delta)), 0);
        // 1.0001^d - 1 >= d / 10^4 (Bernoulli) and <= d / 10^4 * 1.0001^d <= d / 10^4 * e^(d / 10^4).
        assertGe(dev + 1, delta);
        assertLe(dev, delta + (delta * delta * 6) / 10_000 + 1);
    }

    function test_tickDeviationKnownValues() public pure {
        assertEq(PoolGuardMath.tickDeviationBps(0, 0), 0);
        assertEq(PoolGuardMath.tickDeviationBps(100, 0), 100); // 1.0001^100 - 1 = 1.00496%
        assertEq(PoolGuardMath.tickDeviationBps(-198, 0), 199); // 2.0% bound sits at 198 ticks
        assertEq(PoolGuardMath.tickDeviationBps(1000, 0), 1051); // 1.0001^1000 - 1 = 10.517%
        assertEq(PoolGuardMath.tickDeviationBps(TickMath.MAX_TICK, TickMath.MIN_TICK), 17_181);
    }

    function testFuzz_meanTickRoundsDown(int56 start, int24 tick, uint32 window, uint8 extra) public pure {
        window = uint32(bound(window, 1, 1 days));
        tick = int24(bound(tick, TickMath.MIN_TICK, TickMath.MAX_TICK));
        start = int56(bound(start, -1e15, 1e15));
        // Cumulative at `tick` for the window plus a remainder below one window.
        int56 rem = int56(uint56(bound(extra, 0, window - 1)));
        int56 end = start + int56(tick) * int56(uint56(window)) + rem;
        int24 mean = PoolGuardMath.meanTick(start, end, window);
        assertEq(mean, tick);
        // Negative remainders round toward negative infinity.
        if (rem > 0 && tick > TickMath.MIN_TICK) {
            assertEq(PoolGuardMath.meanTick(start, end - 2 * rem, window), tick - 1);
        }
    }

    function testFuzz_quoteRoundTrip(int24 tick, uint128 amount) public pure {
        tick = int24(bound(tick, -400_000, 400_000));
        uint256 amountIn = bound(amount, 1e12, 1e30);
        uint256 out = PoolGuardMath.quoteAtTick(tick, amountIn, true);
        vm.assume(out >= 1e12);
        uint256 back = PoolGuardMath.quoteAtTick(tick, out, false);
        // Two rounded-down quotes lose at most a few parts per 10^12.
        assertLe(back, amountIn);
        assertApproxEqRel(back, amountIn, 1e7);
    }

    function testFuzz_amountDeviation(uint128 a, uint128 b) public pure {
        uint256 dev = PoolGuardMath.amountDeviationBps(a, b);
        assertEq(dev, PoolGuardMath.amountDeviationBps(b, a));
        if (a == b) {
            assertEq(dev, 0);
        } else if (a == 0 || b == 0) {
            assertEq(dev, type(uint256).max);
        } else {
            (uint256 hi, uint256 lo) = a > b ? (uint256(a), uint256(b)) : (uint256(b), uint256(a));
            // dev <= (hi - lo) / lo * 10^4 < dev + 1
            assertLe(dev * lo, (hi - lo) * 10_000);
            assertGt((dev + 1) * lo, (hi - lo) * 10_000);
        }
    }

    function testFuzz_mulDivCheckedMatchesMulDivOrRevertsExplicitly(uint256 x, uint256 y, uint256 d) public {
        d = bound(d, 1, type(uint256).max);
        (uint256 high,) = Math.mul512(x, y);
        if (high >= d) {
            vm.expectRevert(PoolGuardMath.QuoteOverflow.selector);
            this.mulDivChecked(x, y, d);
        } else {
            assertEq(this.mulDivChecked(x, y, d), Math.mulDiv(x, y, d));
        }
    }

    function mulDivChecked(uint256 x, uint256 y, uint256 d) external pure returns (uint256) {
        return PoolGuardMath.mulDivChecked(x, y, d);
    }

    function testFuzz_lessFee(uint128 amount, uint24 fee) public pure {
        fee = uint24(bound(fee, 0, 1_000_000));
        uint256 net = PoolGuardMath.lessFee(amount, fee);
        assertLe(net, amount);
        assertEq(net, uint256(amount) * (1_000_000 - fee) / 1_000_000);
    }
}
