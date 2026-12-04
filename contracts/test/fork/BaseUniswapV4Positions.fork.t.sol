// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey as V4PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {IPositionDriver, PoolKey} from "../../src/interfaces/IPositionDriver.sol";
import {IV4PositionManager, IPermit2Allowance} from "../../src/interfaces/IV4PositionManager.sol";
import {IAggregatorV3} from "../../src/interfaces/IAggregatorV3.sol";
import {UniswapV4PositionDriver} from "../../src/drivers/UniswapV4PositionDriver.sol";
import {V4LiquidityMath} from "../../src/libraries/V4LiquidityMath.sol";
import {V4VaultHarness} from "../harness/V4VaultHarness.sol";
import {BandRulesStandIn} from "../harness/BandRulesStandIn.sol";

interface IStateView {
    function getSlot0(PoolId poolId)
        external
        view
        returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee);
}

/// @notice The v4 position driver against the live Base PositionManager, PoolManager and Permit2: one-sided range
/// orders in hookless pools, including native-ETH pools, opened, crossed by swaps, collected and closed into a vault
/// stand-in that delegatecalls the driver as FrogVault v2 does.
/// @dev Skipped unless BASE_FORK_TESTS is true. Uses a public archive RPC (override with BASE_RPC_URL):
///   BASE_FORK_TESTS=true forge test --match-path 'test/fork/*' --network base --hardfork base:Denim
contract BaseUniswapV4PositionsForkTest is Test {
    uint256 internal constant FORK_BLOCK = 65_904_000;

    address internal constant POSITION_MANAGER = 0x7C5f5A4bBd8fD63184577525326123B519429bDc;
    address internal constant POOL_MANAGER = 0x498581fF718922c3f8e6A244956aF099B2652b2b;
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address internal constant STATE_VIEW = 0xA3c0c9b65baD0b08107Aa264b0f3dB444b867A71;
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant WETH = 0x4200000000000000000000000000000000000006;
    address internal constant NVDAC = 0xb20000000000000000000078ee7ce2fE4908108C;
    address internal constant DYNAMIC_FEE_HOOK = 0x81f989dcB1677ccEa3A4f822aa871c08bD2400C4;
    address internal constant ETH_USD_FEED = 0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70;
    address internal constant USDC_USD_FEED = 0x7e860098F58bBFC8648a4311b374B1D669a2bc6B;

    // Live hookless pools (checked with StateView at FORK_BLOCK).
    bytes32 internal constant ETH_USDC_500_ID = 0x96d4b53a38337a5733179751781178a2613306063c511b78cd02684739288c0a;
    bytes32 internal constant WETH_USDC_3000_ID = 0x1d8c55f347727c0fb4f5e1b65cdb93639e0c7102580a7d345e1144cd5a718f54;
    // A static fee no live pool uses, so the pools we initialise are our own.
    uint24 internal constant OWN_FEE = 2345;

    bytes4 internal constant CONTRACT_LOCKED = bytes4(keccak256("ContractLocked()"));

    UniswapV4PositionDriver internal driver;
    V4VaultHarness internal vault;
    PoolSwapTest internal swapper;
    BandRulesStandIn.Limits internal limits;

    function setUp() public {
        if (!vm.envOr("BASE_FORK_TESTS", false)) vm.skip(true);
        vm.createSelectFork(vm.envOr("BASE_RPC_URL", string("https://base.drpc.org")), FORK_BLOCK);

        driver = new UniswapV4PositionDriver(
            IV4PositionManager(POSITION_MANAGER), IPoolManager(POOL_MANAGER), IPermit2Allowance(PERMIT2)
        );
        vault = new V4VaultHarness(driver, IV4PositionManager(POSITION_MANAGER));
        swapper = new PoolSwapTest(IPoolManager(POOL_MANAGER));
        IERC20(USDC).approve(address(swapper), type(uint256).max);
        IERC20(WETH).approve(address(swapper), type(uint256).max);
        // Placeholders for the quant study's numbers: Y = 40 bps, minOffset 50 >= Y, maxOffset 400, width 200.
        limits =
            BandRulesStandIn.Limits({minOffsetBps: 50, maxOffsetBps: 400, maxWidthBps: 200, maxPoolDeviationBps: 40});

        deal(USDC, address(vault), 10_000e6);
        deal(WETH, address(vault), 5 ether);
        vm.deal(address(vault), 5 ether);
    }

    /// @dev Refunds of unused native input from PoolSwapTest.
    receive() external payable {}

    // ---------------------------------------------------------------------
    // Keys and helpers
    // ---------------------------------------------------------------------

    function _key(address t0, address t1, uint24 fee, int24 spacing, address hooks)
        internal
        pure
        returns (PoolKey memory)
    {
        return PoolKey(t0, t1, fee, spacing, hooks);
    }

    function _ethUsdc() internal pure returns (PoolKey memory) {
        return _key(address(0), USDC, 500, 10, address(0));
    }

    function _wethUsdc() internal pure returns (PoolKey memory) {
        return _key(WETH, USDC, 3000, 60, address(0));
    }

    function _v4(PoolKey memory k) internal pure returns (V4PoolKey memory) {
        return V4PoolKey(Currency.wrap(k.token0), Currency.wrap(k.token1), k.fee, k.tickSpacing, IHooks(k.hooks));
    }

    function _oracleSqrtPrice() internal view returns (uint160) {
        (, int256 eth,,,) = IAggregatorV3(ETH_USD_FEED).latestRoundData();
        (, int256 usdc,,,) = IAggregatorV3(USDC_USD_FEED).latestRoundData();
        return BandRulesStandIn.oracleSqrtPriceX96(uint256(eth), 8, 18, uint256(usdc), 8, 6);
    }

    function _oracleTick() internal view returns (int24) {
        return TickMath.getTickAtSqrtPrice(_oracleSqrtPrice());
    }

    function _floor(int24 t, int24 s) internal pure returns (int24) {
        int24 q = t / s;
        if (t < 0 && t % s != 0) --q;
        return q * s;
    }

    function _ceil(int24 t, int24 s) internal pure returns (int24) {
        return -_floor(-t, s);
    }

    /// @dev A buy band for ETH (deposit USDC, currency1) just below the oracle: near edge at least minOffset away.
    function _buyBand(int24 spacing, int24 width) internal view returns (int24 lo, int24 hi) {
        hi = _floor(_oracleTick() - int24(uint24(limits.minOffsetBps)), spacing);
        lo = hi - width;
    }

    /// @dev A sell band for ETH (deposit ETH or WETH, currency0) just above the oracle.
    function _sellBand(int24 spacing, int24 width) internal view returns (int24 lo, int24 hi) {
        lo = _ceil(_oracleTick() + 1 + int24(uint24(limits.minOffsetBps)), spacing);
        hi = lo + width;
    }

    function _initOwnPool(address token0) internal returns (PoolKey memory k) {
        k = _key(token0, USDC, OWN_FEE, 10, address(0));
        (uint160 before,,,) = IStateView(STATE_VIEW).getSlot0(_v4(k).toId());
        assertEq(before, 0, "own pool already exists");
        IPoolManager(POOL_MANAGER).initialize(_v4(k), _oracleSqrtPrice());
    }

    /// @dev Swaps the pool's price to `targetTick` with this contract as the taker.
    function _swapTo(PoolKey memory k, int24 targetTick) internal {
        (, int24 tick) = driver.poolPrice(k);
        bool zeroForOne = targetTick < tick;
        uint256 value;
        int256 amountIn;
        if (zeroForOne) {
            amountIn = 2_000 ether;
            if (k.token0 == address(0)) {
                vm.deal(address(this), address(this).balance + 2_000 ether);
                value = 2_000 ether;
            } else {
                deal(k.token0, address(this), 2_000 ether);
            }
        } else {
            amountIn = 5_000_000e6;
            deal(k.token1, address(this), 5_000_000e6);
        }
        swapper.swap{value: value}(
            _v4(k),
            IPoolManager.SwapParams(zeroForOne, -amountIn, TickMath.getSqrtPriceAtTick(targetTick)),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
    }

    function _bal(address currency, address who) internal view returns (uint256) {
        return currency == address(0) ? who.balance : IERC20(currency).balanceOf(who);
    }

    struct Snapshot {
        uint256 posmEth;
        uint256 posmUsdc;
        uint256 posmWeth;
    }

    function _snap() internal view returns (Snapshot memory) {
        return Snapshot(POSITION_MANAGER.balance, _bal(USDC, POSITION_MANAGER), _bal(WETH, POSITION_MANAGER));
    }

    /// @dev Nothing is left behind: no ETH or tokens in the driver, none added to PosM, PosM unlocked, and no ERC20 or
    /// Permit2 allowance from the vault.
    function _assertNoResidue(Snapshot memory s) internal view {
        assertEq(address(driver).balance, 0, "driver eth");
        assertEq(_bal(USDC, address(driver)), 0, "driver usdc");
        assertEq(_bal(WETH, address(driver)), 0, "driver weth");
        assertEq(POSITION_MANAGER.balance, s.posmEth, "posm eth");
        assertEq(_bal(USDC, POSITION_MANAGER), s.posmUsdc, "posm usdc");
        assertEq(_bal(WETH, POSITION_MANAGER), s.posmWeth, "posm weth");
        assertEq(IV4PositionManager(POSITION_MANAGER).msgSender(), address(0), "posm locker");
        address[2] memory tokens = [USDC, WETH];
        for (uint256 i; i < 2; ++i) {
            assertEq(IERC20(tokens[i]).allowance(address(vault), PERMIT2), 0, "erc20 -> permit2");
            assertEq(IERC20(tokens[i]).allowance(address(vault), POSITION_MANAGER), 0, "erc20 -> posm");
            (uint160 amount,,) = IPermit2Allowance(PERMIT2).allowance(address(vault), tokens[i], POSITION_MANAGER);
            assertEq(amount, 0, "permit2 -> posm");
            assertTrue(driver.allowancesClear(address(vault), tokens[i]));
        }
    }

    // ---------------------------------------------------------------------
    // Wiring and refusals
    // ---------------------------------------------------------------------

    function test_fork_venueWiringAndPoolIds() public view {
        assertEq(address(driver.positionManager()), POSITION_MANAGER);
        assertEq(address(driver.poolManager()), POOL_MANAGER);
        assertEq(address(driver.permit2()), PERMIT2);
        assertEq(driver.validatePool(_ethUsdc()), ETH_USDC_500_ID);
        assertEq(driver.validatePool(_wethUsdc()), WETH_USDC_3000_ID);
        assertEq(driver.validatePool(_ethUsdc()), keccak256(abi.encode(_ethUsdc())));

        // slot0 through StateLibrary equals the StateView lens.
        PoolKey[2] memory keys = [_ethUsdc(), _wethUsdc()];
        for (uint256 i; i < 2; ++i) {
            (uint160 sqrtPrice, int24 tick) = driver.poolPrice(keys[i]);
            (uint160 svPrice, int24 svTick,,) = IStateView(STATE_VIEW).getSlot0(_v4(keys[i]).toId());
            assertEq(sqrtPrice, svPrice);
            assertEq(tick, svTick);
            // Both live pools sit within the test's Y of Chainlink at this block.
            int256 gap = int256(tick) - _oracleTick();
            assertLe(gap < 0 ? -gap : gap, int256(uint256(limits.maxPoolDeviationBps)));
        }
    }

    function test_fork_constructorRejectsWrongVenue() public {
        vm.expectRevert(UniswapV4PositionDriver.VenueMismatch.selector);
        new UniswapV4PositionDriver(
            IV4PositionManager(POSITION_MANAGER), IPoolManager(POOL_MANAGER), IPermit2Allowance(address(0xBEEF))
        );
    }

    function test_fork_refusesHookedDynamicUnsortedAndUninitialisedPools() public {
        // The live NVDAc/USDC pool behind the DynamicFee hook exists but is refused.
        PoolKey memory hooked = _key(USDC, NVDAC, 0x800000, 10, DYNAMIC_FEE_HOOK);
        (uint160 livePrice,,,) = IStateView(STATE_VIEW).getSlot0(_v4(hooked).toId());
        assertGt(livePrice, 0);
        vm.expectRevert(abi.encodeWithSelector(UniswapV4PositionDriver.HooksNotAllowed.selector, DYNAMIC_FEE_HOOK));
        driver.validatePool(hooked);

        PoolKey memory dynamicFee = _key(address(0), USDC, 0x800000, 10, address(0));
        vm.expectRevert(UniswapV4PositionDriver.DynamicFeeNotAllowed.selector);
        driver.validatePool(dynamicFee);

        PoolKey memory unsorted = _key(USDC, address(0), 500, 10, address(0));
        vm.expectRevert(UniswapV4PositionDriver.UnsortedCurrencies.selector);
        driver.validatePool(unsorted);

        PoolKey memory fresh = _key(address(0), USDC, OWN_FEE, 10, address(0));
        bytes32 freshId = keccak256(abi.encode(fresh));
        vm.expectRevert(abi.encodeWithSelector(UniswapV4PositionDriver.PoolNotInitialized.selector, freshId));
        driver.validatePool(fresh);

        // The open path refuses them too, before any token moves.
        Snapshot memory s = _snap();
        vm.expectRevert(abi.encodeWithSelector(UniswapV4PositionDriver.HooksNotAllowed.selector, DYNAMIC_FEE_HOOK));
        vault.open(hooked, -100, 100, 100e6, 0, block.timestamp);
        vm.expectRevert(UniswapV4PositionDriver.DynamicFeeNotAllowed.selector);
        vault.open(dynamicFee, -100, 100, 0, 100e6, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(UniswapV4PositionDriver.PoolNotInitialized.selector, freshId));
        vault.open(fresh, -100, 100, 0, 100e6, block.timestamp);
        _assertNoResidue(s);
    }

    function test_fork_driverRefusesDirectCalls() public {
        PoolKey memory k = _ethUsdc();
        vm.expectRevert(UniswapV4PositionDriver.DirectCall.selector);
        driver.mint(IPositionDriver.MintParams(k, -202_000, -201_000, 0, 1e6, block.timestamp));
        vm.expectRevert(UniswapV4PositionDriver.DirectCall.selector);
        driver.collectFees(k, 1, block.timestamp);
        vm.expectRevert(UniswapV4PositionDriver.DirectCall.selector);
        driver.burn(k, 1, 0, 0, 0, block.timestamp);
    }

    // ---------------------------------------------------------------------
    // Lifecycle: our own hookless WETH/USDC pool
    // ---------------------------------------------------------------------

    // State shared by the phases of the WETH lifecycle test.
    PoolKey internal own;
    int24 internal ownLo;
    int24 internal ownHi;
    uint256 internal ownTokenId;
    uint128 internal ownLiquidity;

    function test_fork_ownWethPool_buyBandFillsCollectsAndCloses() public {
        Snapshot memory s = _snap();
        _openOwnWethBuy();
        _assertNoResidue(s);
        _partialFillAndCollect();
        _assertNoResidue(s);
        _fullFillAndClose();
        _assertNoResidue(s);
    }

    function _openOwnWethBuy() internal {
        own = _initOwnPool(WETH);
        (ownLo, ownHi) = _buyBand(10, 100);
        uint256 usdcBefore = _bal(USDC, address(vault));
        uint256 wethBefore = _bal(WETH, address(vault));

        (ownTokenId, ownLiquidity) = vault.openAnchored(own, ownLo, ownHi, 0, 1_000e6, _oracleSqrtPrice(), limits);
        (, uint256 expected) = V4LiquidityMath.oneSidedLiquidity(ownLo, ownHi, 1_000e6, false);
        assertEq(usdcBefore - _bal(USDC, address(vault)), expected, "one-sided deposit");
        assertLe(expected, 1_000e6);
        assertGe(expected, 1_000e6 - 1);
        assertEq(_bal(WETH, address(vault)), wethBefore, "other token untouched");
        assertEq(IV4PositionManager(POSITION_MANAGER).ownerOf(ownTokenId), address(vault));
        assertEq(IV4PositionManager(POSITION_MANAGER).getApproved(ownTokenId), address(0));
        assertEq(IV4PositionManager(POSITION_MANAGER).subscriber(ownTokenId), address(0));
        assertGt(ownLiquidity, 0);
    }

    /// @dev A taker sells WETH into the middle of the band: a partial fill that earns WETH fees.
    function _partialFillAndCollect() internal {
        _swapTo(own, (ownLo + ownHi) / 2);
        (uint256 owed0, uint256 owed1) = driver.owedFees(ownTokenId);
        assertGt(owed0, 0);
        assertEq(owed1, 0);
        uint256 wethMid = _bal(WETH, address(vault));
        (uint256 fees0, uint256 fees1) = vault.collect(own, ownTokenId);
        assertEq(fees0, owed0, "collected = owed");
        assertEq(fees1, 0);
        assertEq(_bal(WETH, address(vault)) - wethMid, fees0);
        (,,, uint128 live) = driver.positionInfo(ownTokenId);
        assertEq(live, ownLiquidity, "collect keeps liquidity");
    }

    /// @dev Then through the whole band: the order is fully filled and holds only WETH.
    function _fullFillAndClose() internal {
        _swapTo(own, ownLo - 50);
        uint256 usdcPre = _bal(USDC, address(vault));
        uint256 wethPre = _bal(WETH, address(vault));
        (uint256 p0, uint256 p1, uint256 f0, uint256 f1) = vault.close(own, ownTokenId);
        assertGt(p0, 0);
        assertEq(p1, 0, "fully crossed: no USDC principal");
        assertGt(f0, 0);
        assertEq(f1, 0);
        assertEq(_bal(WETH, address(vault)) - wethPre, p0 + f0, "proceeds into the vault");
        assertEq(_bal(USDC, address(vault)), usdcPre);
        (address owner, bool encumbered) = driver.custody(ownTokenId);
        assertEq(owner, address(0), "burned");
        assertFalse(encumbered);
        vm.expectRevert(abi.encodeWithSelector(UniswapV4PositionDriver.UnknownPosition.selector, ownTokenId));
        driver.positionInfo(ownTokenId);
    }

    // ---------------------------------------------------------------------
    // Native ETH
    // ---------------------------------------------------------------------

    function test_fork_nativePool_buyBandCrossedClosesIntoVaultEth() public {
        PoolKey memory k = _ethUsdc();
        (int24 lo, int24 hi) = _buyBand(10, 100);
        Snapshot memory s = _snap();
        uint256 ethBefore = address(vault).balance;

        (uint256 tokenId,) = vault.openAnchored(k, lo, hi, 0, 2_000e6, _oracleSqrtPrice(), limits);
        assertEq(address(vault).balance, ethBefore, "no ETH moved on a USDC deposit");
        _assertNoResidue(s);

        _swapTo(k, lo - 20);
        uint256 receivesBefore = vault.receiveCount();
        (uint256 p0, uint256 p1, uint256 f0, uint256 f1) = vault.close(k, tokenId);
        assertGt(p0, 0);
        assertEq(p1, 0);
        assertGt(f0, 0);
        assertEq(f1, 0);
        assertEq(address(vault).balance - ethBefore, p0 + f0, "native proceeds into the vault");
        assertGt(vault.receiveCount(), receivesBefore);
        _assertNoResidue(s);
    }

    function test_fork_nativePool_sellBandSettlesExactValueAndCloses() public {
        PoolKey memory k = _ethUsdc();
        (int24 lo, int24 hi) = _sellBand(10, 100);
        Snapshot memory s = _snap();
        uint256 ethBefore = address(vault).balance;
        uint256 usdcBefore = _bal(USDC, address(vault));

        (uint256 tokenId,) = vault.openAnchored(k, lo, hi, 0.5 ether, 0, _oracleSqrtPrice(), limits);
        (, uint256 expected) = V4LiquidityMath.oneSidedLiquidity(lo, hi, 0.5 ether, true);
        assertEq(ethBefore - address(vault).balance, expected, "exact native value settled");
        assertEq(_bal(USDC, address(vault)), usdcBefore);
        assertEq(POSITION_MANAGER.balance, 0, "no ETH left in PosM");
        _assertNoResidue(s);

        // A taker buys ETH through the band; the order ends up all USDC.
        _swapTo(k, hi + 20);
        (uint256 p0, uint256 p1, uint256 f0, uint256 f1) = vault.close(k, tokenId);
        assertEq(p0, 0);
        assertGt(p1, 0);
        assertEq(f0, 0);
        assertGt(f1, 0);
        assertEq(_bal(USDC, address(vault)) - usdcBefore, p1 + f1);
        _assertNoResidue(s);
    }

    function test_fork_ownNativePool_sellBandLifecycle() public {
        PoolKey memory k = _initOwnPool(address(0));
        (int24 lo, int24 hi) = _sellBand(10, 150);
        Snapshot memory s = _snap();
        uint256 usdcBefore = _bal(USDC, address(vault));

        (uint256 tokenId,) = vault.openAnchored(k, lo, hi, 1 ether, 0, _oracleSqrtPrice(), limits);
        _assertNoResidue(s);
        (uint256 owed0, uint256 owed1) = driver.owedFees(tokenId);
        assertEq(owed0 + owed1, 0, "untouched order owes nothing");

        // The only liquidity in our pool is the order, so a taker buying ETH fills all of it.
        _swapTo(k, hi + 10);
        (uint256 p0, uint256 p1, uint256 f0, uint256 f1) = vault.close(k, tokenId);
        assertEq(p0, 0);
        assertGt(p1, 0);
        assertEq(f0, 0);
        assertGt(f1, 0);
        assertEq(_bal(USDC, address(vault)) - usdcBefore, p1 + f1);
        _assertNoResidue(s);
    }

    function test_fork_strayEthInPosmIsSweptToVaultOnNativeDeposit() public {
        PoolKey memory k = _ethUsdc();
        (int24 lo, int24 hi) = _sellBand(10, 100);
        // Someone left ETH in PosM (a payable modifyLiquidities without a sweep).
        vm.deal(POSITION_MANAGER, 0.3 ether);
        uint256 ethBefore = address(vault).balance;

        vault.openAnchored(k, lo, hi, 0.5 ether, 0, _oracleSqrtPrice(), limits);
        (, uint256 expected) = V4LiquidityMath.oneSidedLiquidity(lo, hi, 0.5 ether, true);
        assertEq(POSITION_MANAGER.balance, 0, "PosM swept clean");
        assertEq(ethBefore - address(vault).balance, expected - 0.3 ether, "the vault paid less, never more");
    }

    function test_fork_strayEthLargerThanTheDepositStillOpens() public {
        // More stray ETH than the deposit: the vault ends with a net gain instead of a revert.
        PoolKey memory k = _ethUsdc();
        (int24 lo, int24 hi) = _sellBand(10, 100);
        vm.deal(POSITION_MANAGER, 2 ether);
        uint256 ethBefore = address(vault).balance;
        vault.openAnchored(k, lo, hi, 0.5 ether, 0, _oracleSqrtPrice(), limits);
        (, uint256 expected) = V4LiquidityMath.oneSidedLiquidity(lo, hi, 0.5 ether, true);
        assertEq(POSITION_MANAGER.balance, 0);
        assertEq(address(vault).balance - ethBefore, 2 ether - expected);
    }

    function test_fork_buyDepositOnNativePoolDoesNotSweepStrayEth() public {
        // With USDC as the deposit, the vault's native balance must not change, so no sweep is sent.
        PoolKey memory k = _ethUsdc();
        (int24 lo, int24 hi) = _buyBand(10, 100);
        vm.deal(POSITION_MANAGER, 0.3 ether);
        uint256 ethBefore = address(vault).balance;
        vault.openAnchored(k, lo, hi, 0, 500e6, _oracleSqrtPrice(), limits);
        assertEq(address(vault).balance, ethBefore);
        assertEq(POSITION_MANAGER.balance, 0.3 ether);
    }

    function test_fork_nativeDepositNeedsVaultBalance() public {
        PoolKey memory k = _ethUsdc();
        (int24 lo, int24 hi) = _sellBand(10, 100);
        (, uint256 expected) = V4LiquidityMath.oneSidedLiquidity(lo, hi, 6 ether, true);
        vm.expectRevert(abi.encodeWithSelector(UniswapV4PositionDriver.InsufficientNative.selector, 5 ether, expected));
        vault.open(k, lo, hi, 6 ether, 0, block.timestamp);
    }

    // ---------------------------------------------------------------------
    // Permit2 and allowances
    // ---------------------------------------------------------------------

    function test_fork_permit2AllowanceBackToZeroAfterEveryCall() public {
        PoolKey memory k = _wethUsdc();
        (int24 lo, int24 hi) = _sellBand(60, 120);
        Snapshot memory s = _snap();
        // A WETH (ERC20) deposit goes through Permit2.
        (uint256 tokenId,) = vault.openAnchored(k, lo, hi, 1 ether, 0, _oracleSqrtPrice(), limits);
        (uint160 amount, uint48 expiration,) =
            IPermit2Allowance(PERMIT2).allowance(address(vault), WETH, POSITION_MANAGER);
        assertEq(amount, 0);
        assertLe(expiration, block.timestamp, "nothing outlives the call");
        _assertNoResidue(s);

        _swapTo(k, (lo + hi) / 2);
        vault.collect(k, tokenId);
        _assertNoResidue(s);
        vault.close(k, tokenId);
        _assertNoResidue(s);
    }

    // ---------------------------------------------------------------------
    // Manipulated price at open
    // ---------------------------------------------------------------------

    function test_fork_manipulatedPoolPriceAtOpenReverts() public {
        PoolKey memory k = _ethUsdc();
        (int24 lo, int24 hi) = _buyBand(10, 100);
        uint160 oracle = _oracleSqrtPrice();
        int24 oracleTick = _oracleTick();

        // 1. Pushed more than Y from Chainlink, but still above the band: the deviation gate refuses.
        _swapTo(k, oracleTick - 45);
        (, int24 moved) = driver.poolPrice(k);
        assertGe(moved, hi);
        vm.expectRevert(abi.encodeWithSelector(BandRulesStandIn.PoolOracleDeviation.selector, moved, oracleTick));
        vault.openAnchored(k, lo, hi, 0, 1_000e6, oracle, limits);

        // 2. Pushed into the band: a USDC-only mint is impossible, the driver refuses before paying anything.
        _swapTo(k, (lo + hi) / 2);
        (, int24 inside) = driver.poolPrice(k);
        vm.expectRevert(abi.encodeWithSelector(UniswapV4PositionDriver.PriceNotOutsideRange.selector, inside, lo, hi));
        vault.open(k, lo, hi, 0, 1_000e6, block.timestamp);

        // 3. Pushed through the band: still refused.
        _swapTo(k, lo - 30);
        (, int24 below) = driver.poolPrice(k);
        vm.expectRevert(abi.encodeWithSelector(UniswapV4PositionDriver.PriceNotOutsideRange.selector, below, lo, hi));
        vault.open(k, lo, hi, 0, 1_000e6, block.timestamp);
    }

    function test_fork_bandRulesRefuseBadBands() public {
        PoolKey memory k = _ethUsdc();
        uint160 oracle = _oracleSqrtPrice();
        int24 t = _oracleTick();
        // A buy band above the oracle, one too close, one too far and one too wide.
        (int24 slo, int24 shi) = _sellBand(10, 100);
        vm.expectRevert(BandRulesStandIn.BandTooClose.selector);
        vault.openAnchored(k, slo, shi, 0, 100e6, oracle, limits);
        int24 near = _floor(t - 20, 10);
        vm.expectRevert(BandRulesStandIn.BandTooClose.selector);
        vault.openAnchored(k, near - 100, near, 0, 100e6, oracle, limits);
        int24 far = _floor(t - 300, 10);
        vm.expectRevert(BandRulesStandIn.BandTooFar.selector);
        vault.openAnchored(k, far - 200, far, 0, 100e6, oracle, limits);
        (int24 lo, int24 hi) = _buyBand(10, 210);
        vm.expectRevert(BandRulesStandIn.BandTooWide.selector);
        vault.openAnchored(k, lo, hi, 0, 100e6, oracle, limits);
    }

    // ---------------------------------------------------------------------
    // Re-entry through the native-ETH receive
    // ---------------------------------------------------------------------

    function test_fork_reentryThroughNativeReceiveIsRefused() public {
        PoolKey memory k = _ethUsdc();
        (int24 lo, int24 hi) = _buyBand(10, 100);
        (uint256 first,) = vault.open(k, lo, hi, 0, 1_000e6, block.timestamp);
        (uint256 second, uint128 secondLiquidity) = vault.open(k, lo - 100, hi - 100, 0, 1_000e6, block.timestamp);
        _swapTo(k, lo - 150);

        // Closing `first` pays native ETH into the vault mid-call. Its receive tries to re-enter on `second`.
        vault.armProbe(k, second);
        Snapshot memory s = _snap();
        vault.close(k, first);
        bytes[] memory errors = vault.probeResults();
        assertEq(errors.length, 4);
        bytes memory guarded = abi.encodeWithSelector(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        assertEq(errors[0], guarded, "collect re-entry");
        assertEq(errors[1], guarded, "close re-entry");
        assertEq(errors[2], guarded, "open re-entry");
        // Without the vault's guard, PosM itself refuses a nested call while unlocked.
        assertEq(errors[3], abi.encodeWithSelector(CONTRACT_LOCKED), "PosM lock");
        _assertNoResidue(s);

        // `second` is untouched and still closes normally.
        (,,, uint128 live) = driver.positionInfo(second);
        assertEq(live, secondLiquidity);
        vault.close(k, second);
        _assertNoResidue(s);
    }

    function test_fork_reentryDuringNativeSweepIsRefused() public {
        PoolKey memory k = _ethUsdc();
        (int24 blo, int24 bhi) = _buyBand(10, 100);
        (uint256 resting,) = vault.open(k, blo, bhi, 0, 500e6, block.timestamp);
        (int24 lo, int24 hi) = _sellBand(10, 100);
        // Stray ETH in PosM makes the sweep pay the vault, which runs its receive while PosM is unlocked.
        vm.deal(POSITION_MANAGER, 0.1 ether);
        vault.armProbe(k, resting);
        uint256 receives = vault.receiveCount();
        vault.open(k, lo, hi, 0.5 ether, 0, block.timestamp);
        assertEq(vault.receiveCount(), receives + 1);
        bytes[] memory errors = vault.probeResults();
        bytes memory guarded = abi.encodeWithSelector(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        assertEq(errors[0], guarded);
        assertEq(errors[1], guarded);
        assertEq(errors[2], guarded);
        assertEq(errors[3], abi.encodeWithSelector(CONTRACT_LOCKED));
        assertEq(POSITION_MANAGER.balance, 0);
    }

    // ---------------------------------------------------------------------
    // Custody
    // ---------------------------------------------------------------------

    function test_fork_custodyReportsApprovalAndVaultPostCheckRefuses() public {
        PoolKey memory k = _ethUsdc();
        (int24 lo, int24 hi) = _buyBand(10, 100);
        (uint256 tokenId,) = vault.open(k, lo, hi, 0, 500e6, block.timestamp);
        (address owner, bool encumbered) = driver.custody(tokenId);
        assertEq(owner, address(vault));
        assertFalse(encumbered);

        // Only the NFT owner (the vault, through owner execution) could grant this. The driver never does.
        vm.prank(address(vault));
        (bool ok,) = POSITION_MANAGER.call(abi.encodeWithSignature("approve(address,uint256)", address(0xBAD), tokenId));
        assertTrue(ok);
        (, encumbered) = driver.custody(tokenId);
        assertTrue(encumbered);
        vm.expectRevert(abi.encodeWithSelector(V4VaultHarness.PostCheckFailed.selector, "custody"));
        vault.collect(k, tokenId);
    }

    function test_fork_closeRefusesWrongPoolAndForeignPositions() public {
        PoolKey memory k = _ethUsdc();
        (int24 lo, int24 hi) = _buyBand(10, 100);
        (uint256 tokenId,) = vault.open(k, lo, hi, 0, 500e6, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(UniswapV4PositionDriver.PoolMismatch.selector, tokenId));
        vault.close(_wethUsdc(), tokenId);

        // A live position owned by someone else.
        uint256 foreign = tokenId - 1;
        (PoolKey memory fk) = _foreignKey(foreign);
        if (fk.tickSpacing != 0) {
            vm.expectRevert(abi.encodeWithSelector(UniswapV4PositionDriver.NotPositionOwner.selector, foreign));
            vault.collect(fk, foreign);
        }
    }

    function _foreignKey(uint256 tokenId) internal view returns (PoolKey memory k) {
        (V4PoolKey memory v,) = IV4PositionManager(POSITION_MANAGER).getPoolAndPositionInfo(tokenId);
        k = PoolKey(Currency.unwrap(v.currency0), Currency.unwrap(v.currency1), v.fee, v.tickSpacing, address(v.hooks));
    }
}
