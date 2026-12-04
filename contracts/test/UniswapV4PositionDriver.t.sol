// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey as V4PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {SqrtPriceMath} from "@uniswap/v4-core/src/libraries/SqrtPriceMath.sol";
import {IPositionDriver, PoolKey} from "../src/interfaces/IPositionDriver.sol";
import {IV4PositionManager, IPermit2Allowance} from "../src/interfaces/IV4PositionManager.sol";
import {UniswapV4PositionDriver} from "../src/drivers/UniswapV4PositionDriver.sol";
import {V4LiquidityMath} from "../src/libraries/V4LiquidityMath.sol";
import {V4VaultHarness} from "./harness/V4VaultHarness.sol";
import {BandRulesStandIn} from "./harness/BandRulesStandIn.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockV4PoolManager, MockPermit2, MockV4PositionManager} from "./mocks/MockV4PositionManager.sol";

/// @notice Offline unit tests for the v4 position driver: pool policy, input validation before any PosM call,
/// position and custody views, and allowance checks. Live PosM flows run in the Base fork tests.
contract UniswapV4PositionDriverTest is Test {
    MockV4PoolManager internal manager;
    MockPermit2 internal permit2;
    MockV4PositionManager internal posm;
    UniswapV4PositionDriver internal driver;
    V4VaultHarness internal vault;
    MockERC20 internal usdc;
    V4LiquidityMathWrapper internal math;

    int24 internal constant PRICE_TICK = -200_000;

    function setUp() public {
        manager = new MockV4PoolManager();
        permit2 = new MockPermit2();
        posm = new MockV4PositionManager(address(manager), address(permit2));
        driver = new UniswapV4PositionDriver(
            IV4PositionManager(address(posm)), IPoolManager(address(manager)), IPermit2Allowance(address(permit2))
        );
        vault = new V4VaultHarness(driver, IV4PositionManager(address(posm)));
        usdc = new MockERC20("USD Coin", "USDC", 6);
        math = new V4LiquidityMathWrapper();
        _init(_ethUsdc(), PRICE_TICK);
    }

    function _key(address t0, address t1, uint24 fee, int24 spacing, address hooks)
        internal
        pure
        returns (PoolKey memory)
    {
        return PoolKey(t0, t1, fee, spacing, hooks);
    }

    function _ethUsdc() internal view returns (PoolKey memory) {
        return _key(address(0), address(usdc), 500, 10, address(0));
    }

    function _v4(PoolKey memory k) internal pure returns (V4PoolKey memory) {
        return V4PoolKey(Currency.wrap(k.token0), Currency.wrap(k.token1), k.fee, k.tickSpacing, IHooks(k.hooks));
    }

    function _init(PoolKey memory k, int24 tick) internal {
        manager.setSlot0(_v4(k).toId(), TickMath.getSqrtPriceAtTick(tick), tick);
    }

    // ---------------------------------------------------------------------
    // Construction and direct calls
    // ---------------------------------------------------------------------

    function test_constructorRejectsMismatchedVenue() public {
        vm.expectRevert(UniswapV4PositionDriver.VenueMismatch.selector);
        new UniswapV4PositionDriver(
            IV4PositionManager(address(posm)), IPoolManager(address(0xBEEF)), IPermit2Allowance(address(permit2))
        );
        vm.expectRevert(UniswapV4PositionDriver.VenueMismatch.selector);
        new UniswapV4PositionDriver(
            IV4PositionManager(address(posm)), IPoolManager(address(manager)), IPermit2Allowance(address(0xBEEF))
        );
    }

    function test_mutatingCallsRevertWhenCalledDirectly() public {
        PoolKey memory k = _ethUsdc();
        vm.expectRevert(UniswapV4PositionDriver.DirectCall.selector);
        driver.mint(IPositionDriver.MintParams(k, -200_100, -200_050, 0, 1e6, block.timestamp));
        vm.expectRevert(UniswapV4PositionDriver.DirectCall.selector);
        driver.collectFees(k, 1, block.timestamp);
        vm.expectRevert(UniswapV4PositionDriver.DirectCall.selector);
        driver.burn(k, 1, 0, 0, 0, block.timestamp);
    }

    function test_driverHoldsNoStorage() public view {
        // Every slot the driver could have used is empty; its configuration lives in immutables.
        for (uint256 i; i < 8; ++i) {
            assertEq(vm.load(address(driver), bytes32(i)), bytes32(0));
        }
    }

    // ---------------------------------------------------------------------
    // Pool policy
    // ---------------------------------------------------------------------

    function test_validatePoolReturnsV4PoolId() public {
        PoolKey memory k = _ethUsdc();
        bytes32 id = driver.validatePool(k);
        assertEq(id, PoolId.unwrap(_v4(k).toId()));
        assertEq(id, keccak256(abi.encode(k)), "same encoding as the v4 PoolKey");

        PoolKey memory erc20s = _key(address(usdc), address(type(uint160).max), 3000, 60, address(0));
        _init(erc20s, 5);
        assertEq(driver.validatePool(erc20s), keccak256(abi.encode(erc20s)));
        (uint160 sqrtPrice, int24 tick) = driver.poolPrice(erc20s);
        assertEq(sqrtPrice, TickMath.getSqrtPriceAtTick(5));
        assertEq(tick, 5);
    }

    function testFuzz_validatePoolRejectsAnyHooks(address hooks) public {
        vm.assume(hooks != address(0));
        PoolKey memory k = _ethUsdc();
        k.hooks = hooks;
        _init(k, PRICE_TICK);
        vm.expectRevert(abi.encodeWithSelector(UniswapV4PositionDriver.HooksNotAllowed.selector, hooks));
        driver.validatePool(k);
    }

    function test_validatePoolRejectsDynamicAndInvalidFees() public {
        PoolKey memory k = _ethUsdc();
        k.fee = 0x800000;
        _init(k, PRICE_TICK);
        vm.expectRevert(UniswapV4PositionDriver.DynamicFeeNotAllowed.selector);
        driver.validatePool(k);

        k.fee = 1_000_001;
        _init(k, PRICE_TICK);
        vm.expectRevert(abi.encodeWithSelector(UniswapV4PositionDriver.InvalidFee.selector, uint24(1_000_001)));
        driver.validatePool(k);

        k.fee = 1_000_000;
        _init(k, PRICE_TICK);
        driver.validatePool(k);
    }

    function test_validatePoolRejectsUnsortedOrEqualCurrencies() public {
        PoolKey memory k = _key(address(usdc), address(0), 500, 10, address(0));
        vm.expectRevert(UniswapV4PositionDriver.UnsortedCurrencies.selector);
        driver.validatePool(k);
        k = _key(address(usdc), address(usdc), 500, 10, address(0));
        vm.expectRevert(UniswapV4PositionDriver.UnsortedCurrencies.selector);
        driver.validatePool(k);
    }

    function test_validatePoolRejectsInvalidTickSpacing() public {
        int24[3] memory bad = [int24(0), int24(-1), int24(32_768)];
        for (uint256 i; i < bad.length; ++i) {
            PoolKey memory k = _ethUsdc();
            k.tickSpacing = bad[i];
            vm.expectRevert(abi.encodeWithSelector(UniswapV4PositionDriver.InvalidTickSpacing.selector, bad[i]));
            driver.validatePool(k);
        }
    }

    function test_validatePoolRejectsUninitialisedPool() public {
        PoolKey memory k = _ethUsdc();
        k.fee = 3000;
        bytes32 id = keccak256(abi.encode(k));
        vm.expectRevert(abi.encodeWithSelector(UniswapV4PositionDriver.PoolNotInitialized.selector, id));
        driver.validatePool(k);
        vm.expectRevert(abi.encodeWithSelector(UniswapV4PositionDriver.PoolNotInitialized.selector, id));
        driver.poolPrice(k);
    }

    // ---------------------------------------------------------------------
    // Mint validation (all refusals happen before PosM is called)
    // ---------------------------------------------------------------------

    function _open(int24 lo, int24 hi, uint256 a0, uint256 a1) internal {
        vault.open(_ethUsdc(), lo, hi, a0, a1, block.timestamp);
    }

    function test_mintRequiresExactlyOneAmount() public {
        vm.expectRevert(UniswapV4PositionDriver.OneSidedAmountRequired.selector);
        _open(-200_100, -200_050, 1, 1);
        vm.expectRevert(UniswapV4PositionDriver.OneSidedAmountRequired.selector);
        _open(-200_100, -200_050, 0, 0);
    }

    function test_mintRejectsInvalidRanges() public {
        int24 minTick = TickMath.minUsableTick(10);
        int24[2][4] memory bad = [
            [int24(-200_050), int24(-200_100)], // misordered
            [int24(-200_100), int24(-200_100)], // empty
            [int24(-200_105), int24(-200_050)], // misaligned
            [minTick - 10, int24(-200_050)] // below the usable range
        ];
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(UniswapV4PositionDriver.InvalidRange.selector, bad[i][0], bad[i][1]));
            _open(bad[i][0], bad[i][1], 0, 1e6);
        }
    }

    function test_mintRefusesWhenPriceIsNotOnTheDepositSide() public {
        // token1 (USDC) needs the price at or above the range; token0 (ETH) needs it below.
        bytes memory err = abi.encodeWithSelector(
            UniswapV4PositionDriver.PriceNotOutsideRange.selector, PRICE_TICK, int24(-200_050), int24(-199_950)
        );
        vm.expectRevert(err);
        _open(-200_050, -199_950, 0, 1e6); // price inside
        vm.deal(address(vault), 1 ether);
        vm.expectRevert(err);
        _open(-200_050, -199_950, 1e15, 0); // price inside
        vm.expectRevert(
            abi.encodeWithSelector(
                UniswapV4PositionDriver.PriceNotOutsideRange.selector, PRICE_TICK, int24(-199_900), int24(-199_800)
            )
        );
        _open(-199_900, -199_800, 0, 1e6); // USDC band above the price
        vm.expectRevert(
            abi.encodeWithSelector(
                UniswapV4PositionDriver.PriceNotOutsideRange.selector, PRICE_TICK, int24(-200_200), int24(-200_000)
            )
        );
        _open(-200_200, -200_000, 1e15, 0); // ETH band whose upper edge is the price tick
    }

    function test_mintRefusesNativeDepositAboveVaultBalance() public {
        (, uint256 needed) = V4LiquidityMath.oneSidedLiquidity(-199_900, -199_800, 2 ether, true);
        vm.deal(address(vault), 1 ether);
        vm.expectRevert(abi.encodeWithSelector(UniswapV4PositionDriver.InsufficientNative.selector, 1 ether, needed));
        _open(-199_900, -199_800, 2 ether, 0);
    }

    function test_validMintReachesPositionManager() public {
        // The mock PosM reverts on any call, so reaching it proves the driver accepted the inputs.
        usdc.mint(address(vault), 1e6);
        vm.expectRevert(MockV4PositionManager.Unexpected.selector);
        _open(-200_100, -200_050, 0, 1e6);
        vm.deal(address(vault), 1 ether);
        vm.expectRevert(MockV4PositionManager.Unexpected.selector);
        _open(-199_900, -199_800, 1e15, 0);
    }

    // ---------------------------------------------------------------------
    // Position views, custody and allowances
    // ---------------------------------------------------------------------

    function test_positionInfoDecodesPackedTicks() public {
        PoolKey memory k = _ethUsdc();
        posm.setPosition(7, _v4(k), -887_270, 120, 1234, address(vault));
        (bytes32 id, int24 lo, int24 hi, uint128 liquidity) = driver.positionInfo(7);
        assertEq(id, keccak256(abi.encode(k)));
        assertEq(lo, -887_270);
        assertEq(hi, 120);
        assertEq(liquidity, 1234);

        vm.expectRevert(abi.encodeWithSelector(UniswapV4PositionDriver.UnknownPosition.selector, 8));
        driver.positionInfo(8);
    }

    function test_custodyReportsOwnerApprovalAndSubscriber() public {
        (address owner, bool encumbered) = driver.custody(9);
        assertEq(owner, address(0), "burned or unknown");
        assertFalse(encumbered);

        posm.setPosition(9, _v4(_ethUsdc()), -200_100, -200_050, 1, address(vault));
        (owner, encumbered) = driver.custody(9);
        assertEq(owner, address(vault));
        assertFalse(encumbered);

        posm.setApproved(9, address(0xBAD));
        (, encumbered) = driver.custody(9);
        assertTrue(encumbered, "token approval");
        posm.setApproved(9, address(0));
        posm.setSubscriber(9, address(0xBAD));
        (, encumbered) = driver.custody(9);
        assertTrue(encumbered, "subscribed notifier");
    }

    function test_allowancesClear() public {
        assertTrue(driver.allowancesClear(address(vault), address(0)), "native is always clear");
        assertTrue(driver.allowancesClear(address(vault), address(usdc)));

        vm.startPrank(address(vault));
        usdc.approve(address(posm), 1);
        assertFalse(driver.allowancesClear(address(vault), address(usdc)), "erc20 -> posm");
        usdc.approve(address(posm), 0);
        usdc.approve(address(permit2), 1);
        assertFalse(driver.allowancesClear(address(vault), address(usdc)), "erc20 -> permit2");
        usdc.approve(address(permit2), 0);
        permit2.approve(address(usdc), address(posm), 1, uint48(block.timestamp + 1));
        assertFalse(driver.allowancesClear(address(vault), address(usdc)), "permit2 -> posm");
        permit2.approve(address(usdc), address(posm), 0, 0);
        vm.stopPrank();
        assertTrue(driver.allowancesClear(address(vault), address(usdc)));
    }

    // ---------------------------------------------------------------------
    // Collect and burn guards
    // ---------------------------------------------------------------------

    function test_collectAndBurnRefuseWrongPoolForeignOrUnknownPositions() public {
        PoolKey memory k = _ethUsdc();
        posm.setPosition(3, _v4(k), -200_100, -200_050, 100, address(vault));
        posm.setPosition(4, _v4(k), -200_100, -200_050, 100, address(0xA11CE));

        PoolKey memory other = _ethUsdc();
        other.fee = 3000;
        vm.expectRevert(abi.encodeWithSelector(UniswapV4PositionDriver.PoolMismatch.selector, 3));
        vault.delegateRaw(abi.encodeCall(IPositionDriver.collectFees, (other, 3, block.timestamp)));
        vm.expectRevert(abi.encodeWithSelector(UniswapV4PositionDriver.NotPositionOwner.selector, 4));
        vault.delegateRaw(abi.encodeCall(IPositionDriver.collectFees, (k, 4, block.timestamp)));
        vm.expectRevert(abi.encodeWithSelector(UniswapV4PositionDriver.NotPositionOwner.selector, 4));
        vault.delegateRaw(abi.encodeCall(IPositionDriver.burn, (k, 4, 100, 0, 0, block.timestamp)));
        vm.expectRevert(abi.encodeWithSelector(UniswapV4PositionDriver.UnknownPosition.selector, 5));
        vault.delegateRaw(abi.encodeCall(IPositionDriver.burn, (k, 5, 0, 0, 0, block.timestamp)));
    }

    function test_burnRequiresLiveLiquidityAndBoundedMinimums() public {
        PoolKey memory k = _ethUsdc();
        posm.setPosition(3, _v4(k), -200_100, -200_050, 100, address(vault));
        vm.expectRevert(abi.encodeWithSelector(UniswapV4PositionDriver.LiquidityMismatch.selector, 100, 99));
        vault.delegateRaw(abi.encodeCall(IPositionDriver.burn, (k, 3, 99, 0, 0, block.timestamp)));
        uint256 tooBig = uint256(type(uint128).max) + 1;
        vm.expectRevert(UniswapV4PositionDriver.AmountTooLarge.selector);
        vault.delegateRaw(abi.encodeCall(IPositionDriver.burn, (k, 3, 100, tooBig, 0, block.timestamp)));
        vm.expectRevert(MockV4PositionManager.Unexpected.selector);
        vault.delegateRaw(abi.encodeCall(IPositionDriver.burn, (k, 3, 100, 0, 0, block.timestamp)));
    }

    function test_collectOnEmptyPositionReturnsZeroWithoutCallingPosm() public {
        PoolKey memory k = _ethUsdc();
        posm.setPosition(3, _v4(k), -200_100, -200_050, 0, address(vault));
        bytes memory ret = vault.delegateRaw(abi.encodeCall(IPositionDriver.collectFees, (k, 3, block.timestamp)));
        (uint256 a0, uint256 a1) = abi.decode(ret, (uint256, uint256));
        assertEq(a0 + a1, 0);

        posm.setPosition(3, _v4(k), -200_100, -200_050, 1, address(vault));
        vm.expectRevert(MockV4PositionManager.Unexpected.selector);
        vault.delegateRaw(abi.encodeCall(IPositionDriver.collectFees, (k, 3, block.timestamp)));
    }

    // ---------------------------------------------------------------------
    // Liquidity math
    // ---------------------------------------------------------------------

    function _range(int24 lo, uint24 width, int24 spacing) internal pure returns (int24, int24) {
        // Raw prices from about 1e-17 to 1e17 cover every real token pair, whatever the decimals.
        int24 minT = -400_000;
        int24 maxT = 400_000;
        lo = int24(bound(lo, minT, maxT - spacing));
        lo = (lo / spacing) * spacing;
        int24 hi = lo + int24(int256(bound(width, 1, 200))) * spacing;
        if (hi > maxT) hi = maxT;
        return (lo, hi);
    }

    function testFuzz_oneSidedLiquidityUsesTheDepositWithoutExceedingIt(
        int24 lo,
        uint24 width,
        uint256 amount,
        bool isToken0
    ) public view {
        int24 hi;
        (lo, hi) = _range(lo, width, 10);
        amount = bound(amount, 1, 1e30);
        try math.oneSided(lo, hi, amount, isToken0) returns (uint128 liquidity, uint256 used) {
            assertGt(used, 0);
            assertLe(used, amount, "never charges more than desired");
            // Nearly all of the deposit is used. The shortfall is within two units of liquidity's charge plus the
            // round-ups, plus the standard estimate's relative error (the floor of sqrtA * sqrtB / Q96), which is
            // below 1e-11 over this tick range.
            uint160 sa = TickMath.getSqrtPriceAtTick(lo);
            uint160 sb = TickMath.getSqrtPriceAtTick(hi);
            uint256 unit = isToken0
                ? SqrtPriceMath.getAmount0Delta(sa, sb, 1, true)
                : SqrtPriceMath.getAmount1Delta(sa, sb, 1, true);
            assertLe(amount - used, 2 * unit + 2 + amount / 1e11, "deposit used up to rounding");
            // Removing the same liquidity on the deposit side returns the deposit, less at most one unit of rounding.
            (uint256 p0, uint256 p1) = isToken0
                ? V4LiquidityMath.principal(TickMath.getSqrtPriceAtTick(lo - 1), lo - 1, lo, hi, liquidity)
                : V4LiquidityMath.principal(TickMath.getSqrtPriceAtTick(hi), hi, lo, hi, liquidity);
            assertEq(isToken0 ? p1 : p0, 0, "one-sided principal");
            uint256 back = isToken0 ? p0 : p1;
            assertLe(back, used);
            assertGe(back + 1, used);
        } catch (bytes memory err) {
            // Only too-small deposits (or liquidity beyond uint128) are refused.
            bytes4 sel = bytes4(err);
            assertTrue(
                sel == V4LiquidityMath.ZeroLiquidity.selector || sel == V4LiquidityMath.LiquidityOverflow.selector
            );
        }
    }

    function test_oneSidedLiquidityRefusesDust() public {
        vm.expectRevert(V4LiquidityMath.ZeroLiquidity.selector);
        math.oneSided(-200_100, -200_050, 1, true);
    }

    function test_principalInsideRangeHasBothTokens() public pure {
        (uint256 a0, uint256 a1) =
            V4LiquidityMath.principal(TickMath.getSqrtPriceAtTick(-200_075), -200_075, -200_100, -200_050, 1e18);
        assertGt(a0, 0);
        assertGt(a1, 0);
        (a0, a1) = V4LiquidityMath.principal(TickMath.getSqrtPriceAtTick(-200_075), -200_075, -200_100, -200_050, 0);
        assertEq(a0 + a1, 0);
    }

    // ---------------------------------------------------------------------
    // Band-rule stand-in (the vault's policy is authoritative)
    // ---------------------------------------------------------------------

    function test_oracleTickMatchesReferenceVectors() public pure {
        // Reference ticks computed independently with 80-digit decimal logarithms.
        assertEq(TickMath.getTickAtSqrtPrice(BandRulesStandIn.oracleSqrtPriceX96(3000e8, 8, 18, 1e8, 8, 6)), -196_257);
        assertEq(TickMath.getTickAtSqrtPrice(BandRulesStandIn.oracleSqrtPriceX96(1e8, 8, 6, 90_000e8, 8, 8)), -68_028);
        assertEq(TickMath.getTickAtSqrtPrice(BandRulesStandIn.oracleSqrtPriceX96(100_000e8, 8, 6, 1e4, 8, 18)), 483_567);
        assertEq(
            TickMath.getTickAtSqrtPrice(BandRulesStandIn.oracleSqrtPriceX96(154_200_523_267, 8, 18, 99_954_738, 8, 6)),
            -202_908
        );
    }

    function test_bandRulesBothSides() public pure {
        BandRulesStandIn.Limits memory l = BandRulesStandIn.Limits(50, 400, 200, 40);
        uint160 oracle = TickMath.getSqrtPriceAtTick(0);
        // token1 deposit below the oracle, token0 deposit above it.
        BandRulesStandIn.check(false, oracle, 0, -150, -50, l);
        BandRulesStandIn.check(true, oracle, 0, 50, 150, l);
        BandRulesStandIn.check(false, oracle, 40, -400, -200, l);
    }

    function test_bandRulesRefusals() public {
        BandRulesStandIn.Limits memory l = BandRulesStandIn.Limits(50, 400, 200, 40);
        uint160 oracle = TickMath.getSqrtPriceAtTick(0);
        // An oracle a hair above tick 0 rounds up for bounds above it: [50, 150] is then one tick too close.
        vm.expectRevert(BandRulesStandIn.BandTooClose.selector);
        this.checkBand(true, oracle + 1, 0, 50, 150, l);
        vm.expectRevert(BandRulesStandIn.BandTooClose.selector);
        this.checkBand(false, oracle, 0, -100, -49, l);
        vm.expectRevert(BandRulesStandIn.BandTooFar.selector);
        this.checkBand(false, oracle, 0, -401, -250, l);
        vm.expectRevert(BandRulesStandIn.BandTooFar.selector);
        this.checkBand(true, oracle, 0, 250, 401, l);
        vm.expectRevert(BandRulesStandIn.BandTooWide.selector);
        this.checkBand(false, oracle, 0, -300, -99, l);
        vm.expectRevert(abi.encodeWithSelector(BandRulesStandIn.PoolOracleDeviation.selector, int24(-41), int24(0)));
        this.checkBand(false, oracle, -41, -150, -50, l);
    }

    function checkBand(
        bool depositToken0,
        uint160 oracle,
        int24 poolTick,
        int24 lo,
        int24 hi,
        BandRulesStandIn.Limits memory l
    ) external pure {
        BandRulesStandIn.check(depositToken0, oracle, poolTick, lo, hi, l);
    }
}

/// @dev External wrapper so reverts from the internal library can be caught.
contract V4LiquidityMathWrapper {
    function oneSided(int24 lo, int24 hi, uint256 amount, bool isToken0) external pure returns (uint128, uint256) {
        return V4LiquidityMath.oneSidedLiquidity(lo, hi, amount, isToken0);
    }
}
