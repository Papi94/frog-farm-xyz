// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC721Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FrogVault} from "../../src/FrogVault.sol";
import {FrogVaultV2} from "../../src/FrogVaultV2.sol";
import {FrogVaultV2Factory} from "../../src/FrogVaultV2Factory.sol";
import {IFrogPositions} from "../../src/interfaces/IFrogPositions.sol";
import {PoolKey} from "../../src/interfaces/IPositionDriver.sol";
import {PositionMath} from "../../src/libraries/PositionMath.sol";
import {PriceFloor} from "../../src/libraries/PriceFloor.sol";
import {UniswapV3PositionDriver, INonfungiblePositionManagerV3} from "../../src/drivers/UniswapV3PositionDriver.sol";
import {MockAggregator} from "../mocks/MockAggregator.sol";
import {MockFeeOnTransferERC20} from "../mocks/MockFeeOnTransferERC20.sol";
import {MockReentrantERC20} from "../mocks/MockReentrantERC20.sol";

interface IV3PoolSwap {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool);
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata)
        external
        returns (int256, int256);
}

interface IV3FactoryCreate {
    function createPool(address tokenA, address tokenB, uint24 fee) external returns (address);
}

interface IV3PoolInit {
    function initialize(uint160 sqrtPriceX96) external;
}

/// @notice Moves a v3 pool's price to a target by swapping against it, paying from its own balance.
contract V3Taker {
    function moveTo(address pool, uint160 sqrtPriceLimitX96) external {
        (uint160 current,,,,,,) = IV3PoolSwap(pool).slot0();
        bool zeroForOne = sqrtPriceLimitX96 < current;
        IV3PoolSwap(pool).swap(address(this), zeroForOne, type(int128).max, sqrtPriceLimitX96, abi.encode(pool));
    }

    function uniswapV3SwapCallback(int256 amount0, int256 amount1, bytes calldata data) external {
        require(msg.sender == abi.decode(data, (address)), "pool");
        if (amount0 > 0) IERC20(IV3PoolSwap(msg.sender).token0()).transfer(msg.sender, uint256(amount0));
        if (amount1 > 0) IERC20(IV3PoolSwap(msg.sender).token1()).transfer(msg.sender, uint256(amount1));
    }
}

/// @notice FrogVaultV2 range orders against the live Base Uniswap v3 NonfungiblePositionManager, in the WETH/USDC
/// 0.05% pool (WETH is token0) and the cbBTC/USDC 0.05% pool (USDC is token0), with Chainlink feeds.
/// @dev Skipped unless BASE_FORK_TESTS is true. Uses a keyless public archive RPC (override with BASE_RPC_URL):
///   BASE_FORK_TESTS=true forge test --match-path 'test/fork/*' --network base --hardfork base:Denim
contract BaseUniswapV3PositionsForkTest is Test {
    uint256 internal constant FORK_BLOCK = 65_904_000;

    address internal constant NPM = 0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1;
    address internal constant V3_FACTORY = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD;
    address internal constant WETH_USDC_500 = 0xd0b53D9277642d899DF5C87A3966A349A798F224;
    address internal constant CBBTC_USDC_500 = 0xfBB6Eed8e7aa03B138556eeDaF5D271A5E1e43ef;
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant WETH = 0x4200000000000000000000000000000000000006;
    address internal constant CBBTC = 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;
    address internal constant ETH_USD_FEED = 0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70;
    address internal constant CBBTC_USD_FEED = 0x07DA0E54543a844a80ABE69c8A12F22B3aA59f9D;
    address internal constant USDC_USD_FEED = 0x7e860098F58bBFC8648a4311b374B1D669a2bc6B;
    address internal constant SEQUENCER_FEED = 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433;
    uint24 internal constant FEE = 500;
    int24 internal constant SPACING = 10;
    uint32 internal constant FEED_MAX_AGE = 25 hours;

    // Illustrative grant terms. The real values are grant parameters chosen from the quant study (Q1-Q11).
    uint16 internal constant MIN_OFF = 30;
    uint16 internal constant MAX_OFF = 500;
    uint16 internal constant MAX_WIDTH = 200;
    uint16 internal constant MAX_DEV = 30;
    uint32 internal constant MAX_AGE = 1 days;

    address internal owner = makeAddr("owner");
    address internal operator = makeAddr("operator");
    address internal keeper = makeAddr("keeper");
    address internal attacker = makeAddr("attacker");

    FrogVaultV2 internal vault;
    UniswapV3PositionDriver internal driver;
    V3Taker internal taker;
    uint256 internal wethBuy;
    uint256 internal wethSell;
    uint256 internal btcBuy;
    uint256 internal btcSell;

    function setUp() public {
        if (!vm.envOr("BASE_FORK_TESTS", false)) vm.skip(true);
        vm.createSelectFork(vm.envOr("BASE_RPC_URL", string("https://base-rpc.publicnode.com")), FORK_BLOCK);

        driver = new UniswapV3PositionDriver(INonfungiblePositionManagerV3(NPM));
        vault = new FrogVaultV2Factory(SEQUENCER_FEED, address(driver), address(0)).createVault(owner);
        taker = new V3Taker();

        IFrogPositions.PositionGrantParams[] memory ps = new IFrogPositions.PositionGrantParams[](4);
        ps[0] = _params(WETH, IFrogPositions.Side.Buy);
        ps[1] = _params(WETH, IFrogPositions.Side.Sell);
        ps[2] = _params(CBBTC, IFrogPositions.Side.Buy);
        ps[3] = _params(CBBTC, IFrogPositions.Side.Sell);

        // One owner transaction: enable the venue, whitelist the tokens with their feeds, create four grants.
        bytes[] memory setup = new bytes[](3);
        setup[0] = abi.encodeCall(vault.setVenue, (IFrogPositions.Venue.UniswapV3, true));
        setup[1] = abi.encodeCall(FrogVault.setTokens, (_tokens()));
        setup[2] = abi.encodeCall(vault.grantPositions, (ps));
        vm.prank(owner);
        bytes[] memory results = vault.multicall(setup);
        uint256[] memory ids = abi.decode(results[2], (uint256[]));
        (wethBuy, wethSell, btcBuy, btcSell) = (ids[0], ids[1], ids[2], ids[3]);

        deal(USDC, address(vault), 20_000e6);
        deal(WETH, address(vault), 5e18);
        deal(CBBTC, address(vault), 0.2e8);
        deal(USDC, address(taker), 100_000_000e6);
        deal(WETH, address(taker), 100_000e18);
        deal(CBBTC, address(taker), 2_000e8);
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------

    function _cfg(address feed) internal pure returns (FrogVault.TokenConfig memory) {
        return FrogVault.TokenConfig({
            allowed: true, oracleCheckDisabled: false, feed: feed, maxSpreadBps: 100, maxStaleness: FEED_MAX_AGE
        });
    }

    function _tokens() internal pure returns (FrogVault.TokenSetting[] memory s) {
        s = new FrogVault.TokenSetting[](3);
        s[0] = FrogVault.TokenSetting({token: USDC, config: _cfg(USDC_USD_FEED)});
        s[1] = FrogVault.TokenSetting({token: WETH, config: _cfg(ETH_USD_FEED)});
        s[2] = FrogVault.TokenSetting({token: CBBTC, config: _cfg(CBBTC_USD_FEED)});
    }

    function _params(address asset, IFrogPositions.Side side)
        internal
        view
        returns (IFrogPositions.PositionGrantParams memory)
    {
        return _paramsFor(asset, USDC, side);
    }

    function _paramsFor(address asset, address quote, IFrogPositions.Side side)
        internal
        view
        returns (IFrogPositions.PositionGrantParams memory)
    {
        (address t0, address t1) = asset < quote ? (asset, quote) : (quote, asset);
        return IFrogPositions.PositionGrantParams({
            operator: operator,
            pool: IFrogPositions.PoolRef(IFrogPositions.Venue.UniswapV3, t0, t1, FEE, SPACING, address(0)),
            asset: asset,
            side: side,
            maxOpenUsdE6: 10_000e6,
            totalBudgetUsdE6: 30_000e6,
            expiry: uint64(block.timestamp + 7 days),
            maxOpensPerWindow: 4,
            windowSeconds: 6 hours,
            maxOpenPositions: 2,
            minOffsetBps: MIN_OFF,
            maxOffsetBps: MAX_OFF,
            maxWidthBps: MAX_WIDTH,
            maxPoolDeviationBps: MAX_DEV,
            maxPositionAge: MAX_AGE
        });
    }

    function _floorTo(int256 x, int256 s) internal pure returns (int24) {
        int256 q = x / s;
        if (x % s != 0 && x < 0) q -= 1;
        return int24(q * s);
    }

    function _band(uint256 grantId, int24 off, int24 width) internal view returns (int24 lo, int24 hi) {
        int256 t = vault.oracleTick(grantId);
        IFrogPositions.PositionGrantView memory g = vault.getPositionGrant(grantId);
        if ((g.side == IFrogPositions.Side.Buy) == (g.asset == g.pool.token0)) {
            hi = _floorTo(t - off, SPACING);
            lo = hi - width;
        } else {
            lo = -_floorTo(-(t + 1 + off), SPACING);
            hi = lo + width;
        }
    }

    function _poolOf(uint256 grantId) internal view returns (address) {
        IFrogPositions.PositionGrantView memory g = vault.getPositionGrant(grantId);
        return g.pool.token1 == USDC ? WETH_USDC_500 : CBBTC_USDC_500;
    }

    function _open(uint256 grantId, uint256 amount) internal returns (uint256 id) {
        (int24 lo, int24 hi) = _band(grantId, int24(uint24(MIN_OFF)), 100);
        vm.prank(operator);
        id = vault.openPosition(grantId, lo, hi, amount, block.timestamp);
    }

    /// @notice Swaps the pool fully through the position's band.
    function _cross(uint256 positionId) internal {
        IFrogPositions.Position memory p = vault.getPosition(positionId);
        address pool = _poolOf(p.grantId);
        (, int24 tick,,,,,) = IV3PoolSwap(pool).slot0();
        int24 target = tick >= p.tickUpper ? p.tickLower - SPACING : p.tickUpper + SPACING;
        taker.moveTo(pool, TickMath.getSqrtPriceAtTick(target));
    }

    function _moveTo(address pool, int24 tick) internal {
        taker.moveTo(pool, TickMath.getSqrtPriceAtTick(tick));
    }

    function _closed(Vm.Log[] memory logs)
        internal
        pure
        returns (uint8 reason, uint256 assetOut, uint256 quoteOut, uint16 fillBps)
    {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == IFrogPositions.PositionClosed.selector) {
                (reason, assetOut, quoteOut, fillBps,) =
                    abi.decode(logs[i].data, (uint8, uint256, uint256, uint16, int24));
                return (reason, assetOut, quoteOut, fillBps);
            }
        }
        revert("no PositionClosed");
    }

    function _fees(Vm.Log[] memory logs) internal pure returns (uint256 assetFees, uint256 quoteFees) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == IFrogPositions.FeesCollected.selector) {
                return abi.decode(logs[i].data, (uint256, uint256));
            }
        }
        revert("no FeesCollected");
    }

    function _assertCustody(uint256 positionId) internal view {
        uint256 tokenId = vault.getPosition(positionId).tokenId;
        assertEq(IERC721Like(NPM).ownerOf(tokenId), address(vault));
        assertEq(IERC721Like(NPM).getApproved(tokenId), address(0));
        assertEq(IERC20(USDC).allowance(address(vault), NPM), 0);
        assertEq(IERC20(WETH).allowance(address(vault), NPM), 0);
        assertEq(IERC20(CBBTC).allowance(address(vault), NPM), 0);
    }

    // ------------------------------------------------------------------
    // Pools and orientation
    // ------------------------------------------------------------------

    function test_fork_poolsAndOrientation() public view {
        assertEq(IV3PoolSwap(WETH_USDC_500).token0(), WETH);
        assertEq(IV3PoolSwap(CBBTC_USDC_500).token0(), USDC);
        assertEq(vault.positionGrantPoolId(wethBuy), bytes32(uint256(uint160(WETH_USDC_500))));
        assertEq(vault.positionGrantPoolId(btcBuy), bytes32(uint256(uint160(CBBTC_USDC_500))));
        // The live pools trade within the deviation limit of Chainlink at the pinned block.
        (, int24 wTick,,,,,) = IV3PoolSwap(WETH_USDC_500).slot0();
        (, int24 bTick,,,,,) = IV3PoolSwap(CBBTC_USDC_500).slot0();
        assertApproxEqAbs(int256(wTick), int256(vault.oracleTick(wethBuy)), MAX_DEV);
        assertApproxEqAbs(int256(bTick), int256(vault.oracleTick(btcBuy)), MAX_DEV);
    }

    // ------------------------------------------------------------------
    // Buy below the oracle, cross, collect into the vault (both orientations)
    // ------------------------------------------------------------------

    function test_fork_wethBuyBandCrossedAndCollectedIntoVault() public {
        _buyCrossCollect(wethBuy, WETH);
    }

    function test_fork_cbBtcBuyBandCrossedAndCollectedIntoVault() public {
        _buyCrossCollect(btcBuy, CBBTC);
    }

    function _buyCrossCollect(uint256 grantId, address asset) internal {
        uint256 assetBefore = IERC20(asset).balanceOf(address(vault));
        uint256 id = _openBuyChecked(grantId, asset);
        uint256 spent = vault.getPosition(id).amountIn;

        _cross(id);
        (uint256 assetPrincipal, uint256 assetFeesOwed) = _crossedAsset(id, asset == WETH);
        assertGt(assetPrincipal, 0);
        assertGt(assetFeesOwed, 0); // the taker paid the pool fee in the asset as it crossed the band

        vm.recordLogs();
        vm.prank(keeper);
        vm.startSnapshotGas(
            "FrogVaultV2-UniswapV3", grantId == wethBuy ? "closeCrossed-weth-buy" : "closeCrossed-cbbtc-buy"
        );
        vault.closeCrossed(id);
        vm.stopSnapshotGas();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 assetOut = _checkCrossedClose(logs, assetPrincipal, assetFeesOwed);
        assertEq(IERC20(asset).balanceOf(address(vault)) - assetBefore, assetOut + assetFeesOwed);
        assertEq(IERC20(asset).balanceOf(keeper), 0);
        // Bought below the Chainlink price at open: the asset is worth more than the USDC spent at that price.
        _assertBoughtBelowOracle(asset, spent, assetOut);
        assertEq(vault.getPositionGrant(grantId).openUsdE6, 0);
    }

    function _crossedAsset(uint256 id, bool assetIsToken0) internal view returns (uint256 principal, uint256 fees) {
        (IFrogPositions.PositionStatus st, uint256 a0, uint256 a1, uint256 f0, uint256 f1) = vault.positionStatus(id);
        assertEq(uint8(st), uint8(IFrogPositions.PositionStatus.Crossed));
        (principal, fees) = assetIsToken0 ? (a0, f0) : (a1, f1);
    }

    function _checkCrossedClose(Vm.Log[] memory logs, uint256 principal, uint256 feesOwed)
        internal
        pure
        returns (uint256 assetOut)
    {
        uint8 reason;
        uint256 quoteOut;
        uint16 fillBps;
        (reason, assetOut, quoteOut, fillBps) = _closed(logs);
        assertEq(reason, uint8(IFrogPositions.CloseReason.Crossed));
        assertEq(fillBps, 10_000);
        assertEq(quoteOut, 0);
        assertEq(assetOut, principal);
        (uint256 assetFees, uint256 quoteFees) = _fees(logs);
        assertEq(assetFees, feesOwed);
        assertEq(quoteFees, 0);
    }

    function _openBuyChecked(uint256 grantId, address asset) internal returns (uint256 id) {
        uint256 usdcBefore = IERC20(USDC).balanceOf(address(vault));
        uint256 assetBefore = IERC20(asset).balanceOf(address(vault));
        (int24 lo, int24 hi) = _band(grantId, int24(uint24(MIN_OFF)), 100);
        vm.prank(operator);
        vm.startSnapshotGas("FrogVaultV2-UniswapV3", grantId == wethBuy ? "open-weth-buy" : "open-cbbtc-buy");
        id = vault.openPosition(grantId, lo, hi, 1_000e6, block.timestamp);
        vm.stopSnapshotGas();
        IFrogPositions.Position memory p = vault.getPosition(id);
        // One-sided placement: only USDC left the vault; the asset balance is untouched.
        assertEq(IERC20(asset).balanceOf(address(vault)), assetBefore);
        assertEq(usdcBefore - IERC20(USDC).balanceOf(address(vault)), p.amountIn);
        assertApproxEqAbs(p.amountIn, 1_000e6, 1);
        assertApproxEqAbs(p.valueUsdE6, 1_000e6, 1e6); // USDC near $1 at the Chainlink price
        _assertCustody(id);
        (IFrogPositions.PositionStatus st,,,,) = vault.positionStatus(id);
        assertEq(uint8(st), uint8(IFrogPositions.PositionStatus.Resting));
    }

    function _assertBoughtBelowOracle(address asset, uint256 usdcSpent, uint256 assetOut) internal view {
        (, int256 assetUsd,,,) = IAggregatorLike(asset == WETH ? ETH_USD_FEED : CBBTC_USD_FEED).latestRoundData();
        (, int256 usdcUsd,,,) = IAggregatorLike(USDC_USD_FEED).latestRoundData();
        uint256 assetDecimals = asset == WETH ? 18 : 8;
        // USD values with 8 decimals.
        uint256 assetValue = assetOut * uint256(assetUsd) / 10 ** assetDecimals;
        uint256 usdcValue = usdcSpent * uint256(usdcUsd) / 1e6;
        // At least the minimum offset (30 ticks, about 0.3%) better, less nothing: the band sits wholly below.
        assertGt(assetValue * 10_000, usdcValue * (10_000 + MIN_OFF - 1));
    }

    function test_fork_sellBandsCrossedBothOrientations() public {
        uint256 a = _open(wethSell, 0.5e18);
        uint256 b = _open(btcSell, 0.01e8);
        _cross(a);
        _cross(b);
        uint256 usdcBefore = IERC20(USDC).balanceOf(address(vault));
        vm.prank(keeper);
        vault.closeCrossed(a);
        vm.prank(keeper);
        vault.closeCrossed(b);
        assertGt(IERC20(USDC).balanceOf(address(vault)) - usdcBefore, 0.5 * 1_500e6);
        assertEq(vault.openPositionIds().length, 0);
    }

    // ------------------------------------------------------------------
    // Fees accounting through an un-fill
    // ------------------------------------------------------------------

    function test_fork_feesAccountingThroughUnfill() public {
        uint256 id = _open(wethBuy, 2_000e6);
        IFrogPositions.Position memory p = vault.getPosition(id);
        (, int24 tick0,,,,,) = IV3PoolSwap(WETH_USDC_500).slot0();
        // Cross down through the band and back up, twice: the order fills and un-fills, earning fees both ways.
        for (uint256 i; i < 2; ++i) {
            _moveTo(WETH_USDC_500, p.tickLower - SPACING);
            _moveTo(WETH_USDC_500, tick0);
        }
        (IFrogPositions.PositionStatus st,,, uint256 f0, uint256 f1) = vault.positionStatus(id);
        assertEq(uint8(st), uint8(IFrogPositions.PositionStatus.Resting));
        assertGt(f0, 0);
        assertGt(f1, 0);

        uint256 wethBefore = IERC20(WETH).balanceOf(address(vault));
        uint256 usdcBefore = IERC20(USDC).balanceOf(address(vault));
        vm.recordLogs();
        vm.prank(operator);
        vm.startSnapshotGas("FrogVaultV2-UniswapV3", "collect");
        vault.collectFees(id);
        vm.stopSnapshotGas();
        (uint256 assetFees, uint256 quoteFees) = _fees(vm.getRecordedLogs());
        // The driver's fee view matches what the position manager paid.
        assertEq(assetFees, f0);
        assertEq(quoteFees, f1);
        assertEq(IERC20(WETH).balanceOf(address(vault)) - wethBefore, f0);
        assertEq(IERC20(USDC).balanceOf(address(vault)) - usdcBefore, f1);
        _assertCustody(id);

        vm.recordLogs();
        vm.prank(operator);
        vm.startSnapshotGas("FrogVaultV2-UniswapV3", "close");
        vault.closePosition(id, block.timestamp);
        vm.stopSnapshotGas();
        (uint8 reason, uint256 assetOut, uint256 quoteOut, uint16 fillBps) = _closed(vm.getRecordedLogs());
        // Un-filled: the whole deposit comes back (less rounding), nothing was bought.
        assertEq(reason, uint8(IFrogPositions.CloseReason.Operator));
        assertEq(fillBps, 0);
        assertEq(assetOut, 0);
        assertApproxEqAbs(quoteOut, p.amountIn, 1);
        // The budget stays spent.
        assertEq(vault.getPositionGrant(wethBuy).spentUsdE6, p.valueUsdE6);
    }

    // ------------------------------------------------------------------
    // Unwind after age, owner close-all, revoke mid-order
    // ------------------------------------------------------------------

    function test_fork_unwindAfterAgeWithStaleFeeds() public {
        uint256 id = _open(btcBuy, 1_000e6);
        vm.warp(block.timestamp + MAX_AGE + 1);
        (bool ok, IFrogPositions.CloseReason r) = vault.unwindable(id);
        assertTrue(ok);
        assertEq(uint8(r), uint8(IFrogPositions.CloseReason.Aged));
        // Feeds are well past their heartbeat by now; exits do not read them.
        vm.warp(block.timestamp + 2 days);
        uint256 usdcBefore = IERC20(USDC).balanceOf(address(vault));
        vm.prank(keeper);
        vault.unwind(id);
        assertApproxEqAbs(IERC20(USDC).balanceOf(address(vault)) - usdcBefore, 1_000e6, 1);

        // While a new open fails on the stale feed.
        (int24 lo, int24 hi) = (int24(-62_000), int24(-61_900));
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(PriceFloor.StalePrice.selector, USDC_USD_FEED));
        vault.openPosition(btcBuy, lo, hi, 1_000e6, block.timestamp);
    }

    function test_fork_ownerClosesAll() public {
        _open(wethBuy, 1_000e6);
        uint256 b = _open(wethSell, 0.3e18);
        _open(btcBuy, 1_000e6);
        _open(btcSell, 0.01e8);
        _cross(b);
        assertEq(vault.openPositionIds().length, 4);
        vm.prank(owner);
        vault.closeAllPositions(block.timestamp);
        assertEq(vault.openPositionIds().length, 0);
        assertEq(IERC20(USDC).allowance(address(vault), NPM), 0);
        assertEq(IERC20(WETH).balanceOf(address(driver)), 0);
        assertEq(IERC20(USDC).balanceOf(address(driver)), 0);
    }

    function test_fork_revokeMidOrder() public {
        uint256 a = _open(wethBuy, 1_000e6);
        uint256 b = _open(wethBuy, 1_000e6);
        IFrogPositions.Position memory p = vault.getPosition(a);
        // Partly filled: the pool sits inside the band.
        _moveTo(WETH_USDC_500, p.tickLower + 50);
        (IFrogPositions.PositionStatus st,,,,) = vault.positionStatus(a);
        assertEq(uint8(st), uint8(IFrogPositions.PositionStatus.InBand));

        uint256[] memory ids = new uint256[](1);
        ids[0] = wethBuy;
        vm.prank(owner);
        vault.revoke(ids);

        (int24 lo, int24 hi) = (p.tickLower, p.tickUpper);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.GrantRevokedError.selector, wethBuy));
        vault.openPosition(wethBuy, lo, hi, 1_000e6, block.timestamp);

        vm.recordLogs();
        vm.prank(operator);
        vault.closePosition(a, block.timestamp);
        (,,, uint16 fillBps) = _closed(vm.getRecordedLogs());
        assertGt(fillBps, 0);
        assertLt(fillBps, 10_000);

        vm.recordLogs();
        vm.prank(keeper);
        vault.unwind(b);
        (uint8 reason,,,) = _closed(vm.getRecordedLogs());
        assertEq(reason, uint8(IFrogPositions.CloseReason.Revoked));
    }

    // ------------------------------------------------------------------
    // Adversarial
    // ------------------------------------------------------------------

    function test_fork_manipulatedPoolAtOpenReverts() public {
        (int24 lo, int24 hi) = _band(wethBuy, int24(uint24(MIN_OFF)), 100);
        int24 t = vault.oracleTick(wethBuy);
        // A sandwich pushes the pool into the band just before the open.
        _moveTo(WETH_USDC_500, lo + 40);
        (, int24 pTick,,,,,) = IV3PoolSwap(WETH_USDC_500).slot0();
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(IFrogPositions.PoolOracleDeviation.selector, pTick, t));
        vault.openPosition(wethBuy, lo, hi, 1_000e6, block.timestamp);
        // And above the oracle by more than the deviation.
        _moveTo(WETH_USDC_500, t + int24(uint24(MAX_DEV)) + 20);
        vm.prank(operator);
        vm.expectRevert();
        vault.openPosition(wethBuy, lo, hi, 1_000e6, block.timestamp);
    }

    function test_fork_bandViolationsRevert() public {
        int24 t = vault.oracleTick(wethBuy);
        int24 lo;
        int24 hi;
        // Wrong side: a "buy" band above the oracle price.
        lo = -_floorTo(-(int256(t) + 100), SPACING);
        vm.prank(operator);
        vm.expectRevert(PositionMath.BandWrongSide.selector);
        vault.openPosition(wethBuy, lo, lo + 100, 1_000e6, block.timestamp);
        // Too wide.
        (lo, hi) = _band(wethBuy, int24(uint24(MIN_OFF)), 300);
        vm.prank(operator);
        vm.expectRevert(PositionMath.BandTooWide.selector);
        vault.openPosition(wethBuy, lo, hi, 1_000e6, block.timestamp);
        // Out of band: far edge beyond the maximum offset.
        (lo, hi) = _band(wethBuy, 450, 100);
        vm.prank(operator);
        vm.expectRevert(PositionMath.BandBeyondMaxOffset.selector);
        vault.openPosition(wethBuy, lo, hi, 1_000e6, block.timestamp);
        // Inside the minimum offset (cbBTC orientation).
        (lo, hi) = _band(btcBuy, 5, 100);
        vm.prank(operator);
        vm.expectRevert(PositionMath.BandInsideMinOffset.selector);
        vault.openPosition(btcBuy, lo, hi, 1_000e6, block.timestamp);
    }

    function test_fork_operatorCannotMoveNftOrCloseElsewhere() public {
        uint256 id = _open(wethBuy, 1_000e6);
        uint256 tokenId = vault.getPosition(id).tokenId;
        vm.startPrank(operator);
        vm.expectRevert(bytes("ERC721: transfer caller is not owner nor approved"));
        IERC721Like(NPM).transferFrom(address(vault), operator, tokenId);
        vm.expectRevert(bytes("ERC721: approve caller is not owner nor approved for all"));
        IERC721Like(NPM).approve(operator, tokenId);
        vm.expectRevert(bytes("Not approved"));
        INonfungiblePositionManagerV3(NPM)
            .collect(
                INonfungiblePositionManagerV3.CollectParams(tokenId, operator, type(uint128).max, type(uint128).max)
            );
        // The NPM's permit asks the vault's EIP-1271, which does not exist.
        vm.expectRevert();
        IERC721Like(NPM).permit(operator, tokenId, block.timestamp, 27, bytes32(uint256(1)), bytes32(uint256(2)));
        vm.stopPrank();

        vm.prank(attacker);
        vm.expectRevert(IFrogPositions.NotAuthorized.selector);
        vault.closePosition(id, block.timestamp);
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(IFrogPositions.NotCrossed.selector, id));
        vault.closeCrossed(id);
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(UniswapV3PositionDriver.NotDelegateCall.selector));
        driver.burn(PoolKey(WETH, USDC, FEE, SPACING, address(0)), tokenId, 1, 0, 0, block.timestamp);
        assertEq(IERC721Like(NPM).ownerOf(tokenId), address(vault));
    }

    function test_fork_expiredGrantAndWindowLimits() public {
        for (uint256 i; i < 4; ++i) {
            uint256 id = _open(wethBuy, 100e6);
            vm.prank(operator);
            vault.closePosition(id, block.timestamp);
        }
        (int24 lo, int24 hi) = _band(wethBuy, int24(uint24(MIN_OFF)), 100);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.RateLimited.selector, block.timestamp + 6 hours));
        vault.openPosition(wethBuy, lo, hi, 100e6, block.timestamp);

        vm.warp(block.timestamp + 7 days + 1);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.GrantExpired.selector, wethBuy));
        vault.openPosition(wethBuy, lo, hi, 100e6, block.timestamp);
    }

    function test_fork_feeOnTransferTokenRefused() public {
        MockFeeOnTransferERC20 fot = new MockFeeOnTransferERC20("Taxed", "FOT", 18);
        (uint256 grantId, address pool) = _newPoolGrant(address(fot));
        fot.mint(address(vault), 100e18);
        (int24 lo, int24 hi) = _band(grantId, int24(uint24(MIN_OFF)), 100);
        // The real pool checks its own balance after the NPM pays it and rejects the short payment.
        bool fotIs0 = address(fot) < USDC;
        vm.prank(operator);
        vm.expectRevert(bytes(fotIs0 ? "M0" : "M1"));
        vault.openPosition(grantId, lo, hi, 10e18, block.timestamp);
        pool;
    }

    function test_fork_reentrancyThroughTokenCallbackBlocked() public {
        MockReentrantERC20 hooked = new MockReentrantERC20("Hooked", "HOOK", 18);
        (uint256 grantId,) = _newPoolGrant(address(hooked));
        hooked.mint(address(vault), 100e18);
        (int24 lo, int24 hi) = _band(grantId, int24(uint24(MIN_OFF)), 100);
        hooked.arm(address(vault), abi.encodeCall(vault.openPosition, (grantId, lo, hi, 1e18, block.timestamp)));
        vm.prank(operator);
        vault.openPosition(grantId, lo, hi, 10e18, block.timestamp);
        assertTrue(hooked.attempted());
        assertFalse(hooked.succeeded());
        assertEq(hooked.revertData(), abi.encodeWithSelector(ReentrancyGuard.ReentrancyGuardReentrantCall.selector));
    }

    /// @dev Creates a real v3 0.05% pool for `token`/USDC at the token's oracle price ($10, from a mock feed) and a sell
    /// grant that deposits `token`.
    function _newPoolGrant(address token) internal returns (uint256 grantId, address pool) {
        MockAggregator feed = new MockAggregator(8, 10e8);
        pool = IV3FactoryCreate(V3_FACTORY).createPool(token, USDC, FEE);
        bool tokenIs0 = token < USDC;
        // Raw price of token0 in token1 units: $10 per 1e18 token vs $1 per 1e6 USDC.
        uint160 sqrtP = tokenIs0
            ? PositionMath.oracleSqrtPrice(10e8, 8, 18, 1e8, 8, 6)
            : PositionMath.oracleSqrtPrice(1e8, 8, 6, 10e8, 8, 18);
        IV3PoolInit(pool).initialize(sqrtP);
        FrogVault.TokenSetting[] memory s = new FrogVault.TokenSetting[](1);
        s[0] = FrogVault.TokenSetting({token: token, config: _cfg(address(feed))});
        IFrogPositions.PositionGrantParams[] memory ps = new IFrogPositions.PositionGrantParams[](1);
        ps[0] = _paramsFor(token, USDC, IFrogPositions.Side.Sell);
        vm.startPrank(owner);
        vault.setTokens(s);
        grantId = vault.grantPositions(ps)[0];
        vm.stopPrank();
    }
}

interface IERC721Like {
    function ownerOf(uint256) external view returns (address);
    function getApproved(uint256) external view returns (address);
    function transferFrom(address, address, uint256) external;
    function approve(address, uint256) external;
    function permit(address spender, uint256 tokenId, uint256 deadline, uint8 v, bytes32 r, bytes32 s) external payable;
}

interface IAggregatorLike {
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
}
