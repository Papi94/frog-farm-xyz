// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey as V4PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {FrogVault} from "../../src/FrogVault.sol";
import {FrogVaultV2} from "../../src/FrogVaultV2.sol";
import {FrogVaultV2Factory} from "../../src/FrogVaultV2Factory.sol";
import {IFrogPositions} from "../../src/interfaces/IFrogPositions.sol";
import {PoolKey} from "../../src/interfaces/IPositionDriver.sol";
import {IV4PositionManager, IPermit2Allowance} from "../../src/interfaces/IV4PositionManager.sol";
import {UniswapV3PositionDriver, INonfungiblePositionManagerV3} from "../../src/drivers/UniswapV3PositionDriver.sol";
import {UniswapV4PositionDriver} from "../../src/drivers/UniswapV4PositionDriver.sol";

interface IERC721Owner {
    function ownerOf(uint256) external view returns (address);
    function getApproved(uint256) external view returns (address);
}

/// @notice FrogVaultV2 with both production drivers on Base: Uniswap v4 range orders in the live hookless
/// native-ETH/USDC 0.05% pool through the real FrogVaultV2 (not a harness), and v3 and v4 orders side by side in
/// one vault.
/// @dev Skipped unless BASE_FORK_TESTS is true. Uses a keyless public archive RPC (override with BASE_RPC_URL):
///   BASE_FORK_TESTS=true forge test --match-path 'test/fork/*' --network base --hardfork base:Denim
contract BaseFrogVaultV2VenuesForkTest is Test {
    uint256 internal constant FORK_BLOCK = 65_904_000;

    address internal constant NPM = 0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1;
    address internal constant POSITION_MANAGER = 0x7C5f5A4bBd8fD63184577525326123B519429bDc;
    address internal constant POOL_MANAGER = 0x498581fF718922c3f8e6A244956aF099B2652b2b;
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant WETH = 0x4200000000000000000000000000000000000006;
    address internal constant NVDAC = 0xb20000000000000000000078ee7ce2fE4908108C;
    address internal constant DYNAMIC_FEE_HOOK = 0x81f989dcB1677ccEa3A4f822aa871c08bD2400C4;
    address internal constant ETH_USD_FEED = 0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70;
    address internal constant USDC_USD_FEED = 0x7e860098F58bBFC8648a4311b374B1D669a2bc6B;
    address internal constant NVDA_FEED = 0x04689a41629776563E6822F76f2e57D148d28513;
    address internal constant SEQUENCER_FEED = 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433;

    // Illustrative grant terms; real ones come from the quant study.
    uint16 internal constant MIN_OFF = 50;
    uint16 internal constant MAX_DEV = 40;

    address internal owner = makeAddr("owner");
    address internal operator = makeAddr("operator");
    address internal keeper = makeAddr("keeper");

    FrogVaultV2 internal vault;
    UniswapV4PositionDriver internal v4Driver;
    PoolSwapTest internal swapper;
    uint256 internal ethBuy; // deposit USDC (currency1) below the price
    uint256 internal ethSell; // deposit native ETH (currency0) above the price
    uint256 internal wethBuyV3;

    receive() external payable {}

    function setUp() public {
        if (!vm.envOr("BASE_FORK_TESTS", false)) vm.skip(true);
        vm.createSelectFork(vm.envOr("BASE_RPC_URL", string("https://base-rpc.publicnode.com")), FORK_BLOCK);

        UniswapV3PositionDriver v3Driver = new UniswapV3PositionDriver(INonfungiblePositionManagerV3(NPM));
        v4Driver = new UniswapV4PositionDriver(
            IV4PositionManager(POSITION_MANAGER), IPoolManager(POOL_MANAGER), IPermit2Allowance(PERMIT2)
        );
        vault = new FrogVaultV2Factory(SEQUENCER_FEED, address(v3Driver), address(v4Driver)).createVault(owner);
        swapper = new PoolSwapTest(IPoolManager(POOL_MANAGER));
        IERC20(USDC).approve(address(swapper), type(uint256).max);

        FrogVault.TokenSetting[] memory s = new FrogVault.TokenSetting[](3);
        s[0] = FrogVault.TokenSetting({token: vault.NATIVE_CURRENCY(), config: _cfg(ETH_USD_FEED)});
        s[1] = FrogVault.TokenSetting({token: USDC, config: _cfg(USDC_USD_FEED)});
        s[2] = FrogVault.TokenSetting({token: WETH, config: _cfg(ETH_USD_FEED)});
        IFrogPositions.PositionGrantParams[] memory ps = new IFrogPositions.PositionGrantParams[](3);
        ps[0] = _params(_ethUsdcRef(), address(0), IFrogPositions.Side.Buy);
        ps[1] = _params(_ethUsdcRef(), address(0), IFrogPositions.Side.Sell);
        ps[2] = _params(
            IFrogPositions.PoolRef(IFrogPositions.Venue.UniswapV3, WETH, USDC, 500, 10, address(0)),
            WETH,
            IFrogPositions.Side.Buy
        );
        vm.startPrank(owner);
        vault.setVenue(IFrogPositions.Venue.UniswapV3, true);
        vault.setVenue(IFrogPositions.Venue.UniswapV4, true);
        vault.setTokens(s);
        uint256[] memory ids = vault.grantPositions(ps);
        vm.stopPrank();
        (ethBuy, ethSell, wethBuyV3) = (ids[0], ids[1], ids[2]);

        deal(USDC, address(vault), 20_000e6);
        deal(WETH, address(vault), 2e18);
        vm.deal(address(vault), 5 ether);
    }

    function _cfg(address feed) internal pure returns (FrogVault.TokenConfig memory) {
        return FrogVault.TokenConfig({
            allowed: true, oracleCheckDisabled: false, feed: feed, maxSpreadBps: 100, maxStaleness: 25 hours
        });
    }

    function _ethUsdcRef() internal pure returns (IFrogPositions.PoolRef memory) {
        return IFrogPositions.PoolRef(IFrogPositions.Venue.UniswapV4, address(0), USDC, 500, 10, address(0));
    }

    function _params(IFrogPositions.PoolRef memory pool, address asset, IFrogPositions.Side side)
        internal
        view
        returns (IFrogPositions.PositionGrantParams memory)
    {
        return IFrogPositions.PositionGrantParams({
            operator: operator,
            pool: pool,
            asset: asset,
            side: side,
            maxOpenUsdE6: 10_000e6,
            totalBudgetUsdE6: 30_000e6,
            expiry: uint64(block.timestamp + 7 days),
            maxOpensPerWindow: 4,
            windowSeconds: 6 hours,
            maxOpenPositions: 2,
            minOffsetBps: MIN_OFF,
            maxOffsetBps: 500,
            maxWidthBps: 200,
            maxPoolDeviationBps: MAX_DEV,
            maxPositionAge: 1 days
        });
    }

    function _floorTo(int256 x, int256 s) internal pure returns (int24) {
        int256 q = x / s;
        if (x % s != 0 && x < 0) q -= 1;
        return int24(q * s);
    }

    /// @dev ETH is currency0 in both pools, so buy bands sit below the pool tick and sell bands above it.
    function _band(uint256 grantId, int24 width) internal view returns (int24 lo, int24 hi) {
        int256 t = vault.oracleTick(grantId);
        if (vault.getPositionGrant(grantId).side == IFrogPositions.Side.Buy) {
            hi = _floorTo(t - int256(uint256(MIN_OFF)), 10);
            lo = hi - width;
        } else {
            lo = -_floorTo(-(t + 1 + int256(uint256(MIN_OFF))), 10);
            hi = lo + width;
        }
    }

    function _v4Key() internal pure returns (V4PoolKey memory) {
        return V4PoolKey(Currency.wrap(address(0)), Currency.wrap(USDC), 500, 10, IHooks(address(0)));
    }

    function _swapTo(int24 targetTick) internal {
        (, int24 tick) = v4Driver.poolPrice(PoolKey(address(0), USDC, 500, 10, address(0)));
        bool zeroForOne = targetTick < tick;
        uint256 value;
        int256 amountIn;
        if (zeroForOne) {
            amountIn = 2_000 ether;
            vm.deal(address(this), address(this).balance + 2_000 ether);
            value = 2_000 ether;
        } else {
            amountIn = 5_000_000e6;
            deal(USDC, address(this), 5_000_000e6);
        }
        swapper.swap{value: value}(
            _v4Key(),
            IPoolManager.SwapParams(zeroForOne, -amountIn, TickMath.getSqrtPriceAtTick(targetTick)),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
    }

    function _assertNoResidue(uint256 positionId) internal view {
        uint256 tokenId = vault.getPosition(positionId).tokenId;
        assertEq(IERC721Owner(POSITION_MANAGER).ownerOf(tokenId), address(vault));
        assertEq(IERC721Owner(POSITION_MANAGER).getApproved(tokenId), address(0));
        assertTrue(v4Driver.allowancesClear(address(vault), USDC));
        assertEq(IERC20(USDC).allowance(address(vault), PERMIT2), 0);
        assertEq(POSITION_MANAGER.balance, 0);
    }

    function _closedReason(Vm.Log[] memory logs) internal pure returns (uint8 reason, uint16 fillBps) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == IFrogPositions.PositionClosed.selector) {
                (reason,,, fillBps,) = abi.decode(logs[i].data, (uint8, uint256, uint256, uint16, int24));
                return (reason, fillBps);
            }
        }
        revert("no PositionClosed");
    }

    // ------------------------------------------------------------------
    // Tests
    // ------------------------------------------------------------------

    function test_fork_v4NativeBuyCrossedIntoVaultEth() public {
        (int24 lo, int24 hi) = _band(ethBuy, 100);
        uint256 ethBefore = address(vault).balance;
        uint256 usdcBefore = IERC20(USDC).balanceOf(address(vault));
        vm.prank(operator);
        vm.startSnapshotGas("FrogVaultV2-UniswapV4", "open-native-pool-usdc-buy");
        uint256 id = vault.openPosition(ethBuy, lo, hi, 1_000e6, block.timestamp);
        vm.stopSnapshotGas();
        assertEq(address(vault).balance, ethBefore); // one-sided: no ETH moved
        assertApproxEqAbs(usdcBefore - IERC20(USDC).balanceOf(address(vault)), 1_000e6, 1);
        _assertNoResidue(id);

        _swapTo(lo - 20);
        (IFrogPositions.PositionStatus st, uint256 a0,, uint256 f0,) = vault.positionStatus(id);
        assertEq(uint8(st), uint8(IFrogPositions.PositionStatus.Crossed));
        assertGt(f0, 0);

        vm.recordLogs();
        vm.prank(keeper);
        vm.startSnapshotGas("FrogVaultV2-UniswapV4", "closeCrossed-native-pool-usdc-buy");
        vault.closeCrossed(id);
        vm.stopSnapshotGas();
        (uint8 reason, uint16 fillBps) = _closedReason(vm.getRecordedLogs());
        assertEq(reason, uint8(IFrogPositions.CloseReason.Crossed));
        assertEq(fillBps, 10_000);
        assertEq(address(vault).balance - ethBefore, a0 + f0);
        assertEq(keeper.balance, 0);
        assertEq(POSITION_MANAGER.balance, 0);
    }

    function test_fork_v4NativeSellCollectAndOwnerClose() public {
        (int24 lo, int24 hi) = _band(ethSell, 100);
        uint256 ethBefore = address(vault).balance;
        uint256 usdcBefore = IERC20(USDC).balanceOf(address(vault));
        vm.prank(operator);
        vm.startSnapshotGas("FrogVaultV2-UniswapV4", "open-native-eth-sell");
        uint256 id = vault.openPosition(ethSell, lo, hi, 0.5 ether, block.timestamp);
        vm.stopSnapshotGas();
        IFrogPositions.Position memory p = vault.getPosition(id);
        assertEq(ethBefore - address(vault).balance, p.amountIn);
        assertApproxEqAbs(p.amountIn, 0.5 ether, 1e9);
        assertEq(IERC20(USDC).balanceOf(address(vault)), usdcBefore);
        _assertNoResidue(id);

        // Partly fill, then come back: fees accrue in both currencies.
        (, int24 tick0) = v4Driver.poolPrice(PoolKey(address(0), USDC, 500, 10, address(0)));
        _swapTo(lo + 50);
        _swapTo(tick0);
        (,,, uint256 f0, uint256 f1) = vault.positionStatus(id);
        assertGt(f0 + f1, 0);
        uint256 ethMid = address(vault).balance;
        uint256 usdcMid = IERC20(USDC).balanceOf(address(vault));
        vm.prank(operator);
        vm.startSnapshotGas("FrogVaultV2-UniswapV4", "collect-native");
        vault.collectFees(id);
        vm.stopSnapshotGas();
        assertEq(address(vault).balance - ethMid, f0);
        assertEq(IERC20(USDC).balanceOf(address(vault)) - usdcMid, f1);

        vm.recordLogs();
        vm.prank(owner);
        vm.startSnapshotGas("FrogVaultV2-UniswapV4", "closeAll-one-native");
        vault.closeAllPositions(block.timestamp);
        vm.stopSnapshotGas();
        (uint8 reason, uint16 fillBps) = _closedReason(vm.getRecordedLogs());
        assertEq(reason, uint8(IFrogPositions.CloseReason.Owner));
        assertEq(fillBps, 0);
        assertApproxEqAbs(address(vault).balance, ethBefore + f0, 2);
        assertEq(POSITION_MANAGER.balance, 0);
        assertEq(vault.getPositionGrant(ethSell).spentUsdE6, p.valueUsdE6);
    }

    function test_fork_v3AndV4OrdersInOneVaultUnwindAndCloseAll() public {
        (int24 lo4, int24 hi4) = _band(ethBuy, 100);
        int24 t3 = vault.oracleTick(wethBuyV3);
        int24 hi3 = _floorTo(int256(t3) - int256(uint256(MIN_OFF)), 10);
        (int24 loS, int24 hiS) = _band(ethSell, 100);
        vm.startPrank(operator);
        uint256 a = vault.openPosition(ethBuy, lo4, hi4, 1_000e6, block.timestamp);
        uint256 b = vault.openPosition(wethBuyV3, hi3 - 100, hi3, 1_000e6, block.timestamp);
        uint256 c = vault.openPosition(ethSell, loS, hiS, 0.2 ether, block.timestamp);
        vm.stopPrank();
        assertEq(vault.openPositionIds().length, 3);
        assertEq(uint8(vault.getPosition(a).venue), uint8(IFrogPositions.Venue.UniswapV4));
        assertEq(uint8(vault.getPosition(b).venue), uint8(IFrogPositions.Venue.UniswapV3));

        // Disabling v4 makes its orders unwindable by anyone; the v3 order is unaffected.
        vm.prank(owner);
        vault.setVenue(IFrogPositions.Venue.UniswapV4, false);
        (bool okA, IFrogPositions.CloseReason rA) = vault.unwindable(a);
        (bool okB,) = vault.unwindable(b);
        assertTrue(okA);
        assertEq(uint8(rA), uint8(IFrogPositions.CloseReason.VenueDisabled));
        assertFalse(okB);
        vm.prank(keeper);
        vault.unwind(a);

        vm.prank(owner);
        vault.closeAllPositions(block.timestamp);
        assertEq(vault.openPositionIds().length, 0);
        assertEq(uint8(vault.getPosition(c).state), uint8(IFrogPositions.PositionState.Closed));
        assertEq(POSITION_MANAGER.balance, 0);
        assertEq(IERC20(USDC).allowance(address(vault), NPM), 0);
        assertEq(IERC20(USDC).allowance(address(vault), PERMIT2), 0);
    }

    function test_fork_hookedStockPoolGrantRejected() public {
        IFrogPositions.PositionGrantParams[] memory ps = new IFrogPositions.PositionGrantParams[](1);
        ps[0] = _params(
            IFrogPositions.PoolRef(IFrogPositions.Venue.UniswapV4, USDC, NVDAC, 0x800000, 10, DYNAMIC_FEE_HOOK),
            NVDAC,
            IFrogPositions.Side.Buy
        );
        FrogVault.TokenSetting[] memory s = new FrogVault.TokenSetting[](1);
        s[0] = FrogVault.TokenSetting({token: NVDAC, config: _cfg(NVDA_FEED)});
        vm.startPrank(owner);
        vault.setTokens(s);
        vm.expectRevert(IFrogPositions.HooksNotAllowed.selector);
        vault.grantPositions(ps);
        // Even with the hook removed, the dynamic-fee flag is refused.
        ps[0].pool.hooks = address(0);
        vm.expectRevert(IFrogPositions.InvalidPool.selector);
        vault.grantPositions(ps);
        vm.stopPrank();
    }

    function test_fork_v4ManipulatedPoolAtOpenReverts() public {
        (int24 lo, int24 hi) = _band(ethBuy, 100);
        int24 t = vault.oracleTick(ethBuy);
        _swapTo(lo + 30);
        (, int24 pTick) = v4Driver.poolPrice(PoolKey(address(0), USDC, 500, 10, address(0)));
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(IFrogPositions.PoolOracleDeviation.selector, pTick, t));
        vault.openPosition(ethBuy, lo, hi, 1_000e6, block.timestamp);
    }
}
