// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {FrogVault} from "../../src/FrogVault.sol";
import {FrogVaultV2} from "../../src/FrogVaultV2.sol";
import {FrogVaultV2Factory} from "../../src/FrogVaultV2Factory.sol";
import {IFrogPositions} from "../../src/interfaces/IFrogPositions.sol";
import {UniswapV3PositionDriver, INonfungiblePositionManagerV3} from "../../src/drivers/UniswapV3PositionDriver.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockAggregator} from "../mocks/MockAggregator.sol";
import {MockNPM} from "../mocks/v3/MockNPM.sol";
import {MockV3Factory, MockV3Pool} from "../mocks/v3/MockV3Pool.sol";

/// @notice Shared setup for FrogVaultV2 range-order unit tests: the real vault, PositionLogic and v3 driver against a
/// mock v3 position manager whose pool price tests set directly.
/// Two pools cover both token orders: WETH/USDC (the asset is token0) and USDC/BTC (the asset is token1).
abstract contract PositionsBase is Test {
    address internal owner = makeAddr("owner");
    address internal operator = makeAddr("operator");
    address internal keeper = makeAddr("keeper");
    address internal attacker = makeAddr("attacker");

    // Fixed addresses so WETH < USDC < BTC, which fixes each pool's token order.
    address internal constant WETH_ADDR = address(0x1000000000000000000000000000000000000001);
    address internal constant USDC_ADDR = address(0x2000000000000000000000000000000000000002);
    address internal constant BTC_ADDR = address(0x3000000000000000000000000000000000000003);

    MockERC20 internal weth;
    MockERC20 internal usdc;
    MockERC20 internal btc;
    MockAggregator internal ethFeed;
    MockAggregator internal usdcFeed;
    MockAggregator internal btcFeed;
    MockAggregator internal sequencerFeed;

    MockV3Factory internal v3Factory;
    MockNPM internal npm;
    MockV3Pool internal wethPool;
    MockV3Pool internal btcPool;
    UniswapV3PositionDriver internal driver;
    FrogVaultV2Factory internal factory;
    FrogVaultV2 internal vault;

    uint24 internal constant FEE = 500;
    int24 internal constant SPACING = 10;
    uint32 internal constant FEED_AGE = 1 hours;

    // Default grant terms (illustrative; real values come from the quant study).
    uint16 internal constant MIN_OFF = 30;
    uint16 internal constant MAX_OFF = 500;
    uint16 internal constant MAX_WIDTH = 200;
    uint16 internal constant MAX_DEV = 30;
    uint32 internal constant MAX_AGE = 1 days;

    uint256 internal ethBuy; // buy WETH with USDC, WETH is token0
    uint256 internal ethSell; // sell WETH for USDC
    uint256 internal btcBuy; // buy BTC with USDC, BTC is token1
    uint256 internal btcSell;

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        sequencerFeed = new MockAggregator(0, 0);
        sequencerFeed.set(0, block.timestamp - 2 hours);

        deployCodeTo("MockERC20.sol:MockERC20", abi.encode("Wrapped Ether", "WETH", uint8(18)), WETH_ADDR);
        deployCodeTo("MockERC20.sol:MockERC20", abi.encode("USD Coin", "USDC", uint8(6)), USDC_ADDR);
        deployCodeTo("MockERC20.sol:MockERC20", abi.encode("Bitcoin", "BTC", uint8(8)), BTC_ADDR);
        (weth, usdc, btc) = (MockERC20(WETH_ADDR), MockERC20(USDC_ADDR), MockERC20(BTC_ADDR));
        ethFeed = new MockAggregator(8, 3_000e8);
        usdcFeed = new MockAggregator(8, 1e8);
        btcFeed = new MockAggregator(8, 60_000e8);

        v3Factory = new MockV3Factory();
        wethPool = v3Factory.createPool(WETH_ADDR, USDC_ADDR, FEE);
        btcPool = v3Factory.createPool(USDC_ADDR, BTC_ADDR, FEE);
        // Initialised at an arbitrary price; moved to the oracle price once grants exist.
        wethPool.setTick(0);
        btcPool.setTick(0);
        npm = new MockNPM(v3Factory);
        driver = new UniswapV3PositionDriver(INonfungiblePositionManagerV3(address(npm)));
        factory = new FrogVaultV2Factory(address(sequencerFeed), address(driver), address(0));
        vault = factory.createVault(owner);

        vm.startPrank(owner);
        vault.setVenue(IFrogPositions.Venue.UniswapV3, true);
        vault.setTokens(_tokenSettings());
        uint256[] memory ids = vault.grantPositions(_defaultGrants());
        vm.stopPrank();
        (ethBuy, ethSell, btcBuy, btcSell) = (ids[0], ids[1], ids[2], ids[3]);

        // Pools trade at the oracle price.
        wethPool.setTick(vault.oracleTick(ethBuy));
        btcPool.setTick(vault.oracleTick(btcBuy));

        usdc.mint(address(vault), 100_000e6);
        weth.mint(address(vault), 50e18);
        btc.mint(address(vault), 2e8);
        // Other liquidity providers' reserves, so the mock can pay principal after a simulated cross.
        usdc.mint(address(npm), 10_000_000e6);
        weth.mint(address(npm), 10_000e18);
        btc.mint(address(npm), 1_000e8);
    }

    // ------------------------------------------------------------------
    // Configuration helpers
    // ------------------------------------------------------------------

    function _cfg(address feed) internal pure returns (FrogVault.TokenConfig memory) {
        return FrogVault.TokenConfig({
            allowed: true, oracleCheckDisabled: false, feed: feed, maxSpreadBps: 100, maxStaleness: FEED_AGE
        });
    }

    function _tokenSettings() internal view returns (FrogVault.TokenSetting[] memory s) {
        s = new FrogVault.TokenSetting[](3);
        s[0] = FrogVault.TokenSetting({token: WETH_ADDR, config: _cfg(address(ethFeed))});
        s[1] = FrogVault.TokenSetting({token: USDC_ADDR, config: _cfg(address(usdcFeed))});
        s[2] = FrogVault.TokenSetting({token: BTC_ADDR, config: _cfg(address(btcFeed))});
    }

    function _setToken(address token, FrogVault.TokenConfig memory c) internal {
        FrogVault.TokenSetting[] memory s = new FrogVault.TokenSetting[](1);
        s[0] = FrogVault.TokenSetting({token: token, config: c});
        vm.prank(owner);
        vault.setTokens(s);
    }

    function _pool(address a, address b) internal pure returns (IFrogPositions.PoolRef memory) {
        (address t0, address t1) = a < b ? (a, b) : (b, a);
        return IFrogPositions.PoolRef({
            venue: IFrogPositions.Venue.UniswapV3,
            token0: t0,
            token1: t1,
            fee: FEE,
            tickSpacing: SPACING,
            hooks: address(0)
        });
    }

    function _params(address asset, IFrogPositions.Side side)
        internal
        view
        returns (IFrogPositions.PositionGrantParams memory p)
    {
        p = IFrogPositions.PositionGrantParams({
            operator: operator,
            pool: _pool(asset, USDC_ADDR),
            asset: asset,
            side: side,
            maxOpenUsdE6: 10_000e6,
            totalBudgetUsdE6: 30_000e6,
            expiry: uint64(block.timestamp + 30 days),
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

    function _defaultGrants() internal view returns (IFrogPositions.PositionGrantParams[] memory ps) {
        ps = new IFrogPositions.PositionGrantParams[](4);
        ps[0] = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        ps[1] = _params(WETH_ADDR, IFrogPositions.Side.Sell);
        ps[2] = _params(BTC_ADDR, IFrogPositions.Side.Buy);
        ps[3] = _params(BTC_ADDR, IFrogPositions.Side.Sell);
    }

    function _grantOne(IFrogPositions.PositionGrantParams memory p) internal returns (uint256) {
        IFrogPositions.PositionGrantParams[] memory ps = new IFrogPositions.PositionGrantParams[](1);
        ps[0] = p;
        vm.prank(owner);
        return vault.grantPositions(ps)[0];
    }

    // ------------------------------------------------------------------
    // Band and price helpers
    // ------------------------------------------------------------------

    function _floorTo(int256 x, int256 s) internal pure returns (int24) {
        int256 q = x / s;
        if (x % s != 0 && x < 0) q -= 1;
        return int24(q * s);
    }

    function _ceilTo(int256 x, int256 s) internal pure returns (int24) {
        return -_floorTo(-x, s);
    }

    function _assetIsToken0(uint256 grantId) internal view returns (bool) {
        IFrogPositions.PositionGrantView memory g = vault.getPositionGrant(grantId);
        return g.asset == g.pool.token0;
    }

    /// @notice A valid band for the grant: its near edge `off` ticks beyond the oracle price on the grant's side.
    function _band(uint256 grantId, int24 off, int24 width) internal view returns (int24 lower, int24 upper) {
        int256 t = vault.oracleTick(grantId);
        IFrogPositions.PositionGrantView memory g = vault.getPositionGrant(grantId);
        bool buy = g.side == IFrogPositions.Side.Buy;
        // A band below the asset price is below the pool tick when the asset is token0, and above it otherwise.
        bool belowPoolTick = buy == (g.asset == g.pool.token0);
        if (belowPoolTick) {
            upper = _floorTo(t - off, SPACING);
            lower = upper - width;
        } else {
            lower = _ceilTo(t + 1 + off, SPACING);
            upper = lower + width;
        }
    }

    function _poolOf(uint256 grantId) internal view returns (MockV3Pool) {
        IFrogPositions.PositionGrantView memory g = vault.getPositionGrant(grantId);
        return MockV3Pool(v3Factory.getPool(g.pool.token0, g.pool.token1, FEE));
    }

    function _depositIsToken0(uint256 grantId) internal view returns (bool) {
        IFrogPositions.PositionGrantView memory g = vault.getPositionGrant(grantId);
        return (g.side == IFrogPositions.Side.Sell) == (g.asset == g.pool.token0);
    }

    function _depositToken(uint256 grantId) internal view returns (IERC20) {
        IFrogPositions.PositionGrantView memory g = vault.getPositionGrant(grantId);
        return IERC20(_depositIsToken0(grantId) ? g.pool.token0 : g.pool.token1);
    }

    function _otherToken(uint256 grantId) internal view returns (IERC20) {
        IFrogPositions.PositionGrantView memory g = vault.getPositionGrant(grantId);
        return IERC20(_depositIsToken0(grantId) ? g.pool.token1 : g.pool.token0);
    }

    /// @notice Moves the pool fully through the position's band, past the far edge.
    function _cross(uint256 positionId) internal {
        IFrogPositions.Position memory p = vault.getPosition(positionId);
        MockV3Pool pool = _poolOf(p.grantId);
        if (_depositIsToken0(p.grantId)) pool.setTick(p.tickUpper + 1);
        else pool.setTick(p.tickLower - 1);
    }

    /// @notice Moves the pool to the middle of the position's band.
    function _intoBand(uint256 positionId) internal {
        IFrogPositions.Position memory p = vault.getPosition(positionId);
        _poolOf(p.grantId).setTick(p.tickLower + (p.tickUpper - p.tickLower) / 2);
    }

    function _resetPrice(uint256 grantId) internal {
        _poolOf(grantId).setTick(vault.oracleTick(grantId));
    }

    function _open(uint256 grantId, uint256 amountIn) internal returns (uint256) {
        (int24 lo, int24 hi) = _band(grantId, int24(uint24(MIN_OFF)), 100);
        vm.prank(operator);
        return vault.openPosition(grantId, lo, hi, amountIn, block.timestamp);
    }

    function _defaultAmount(uint256 grantId) internal view returns (uint256) {
        address t = address(_depositToken(grantId));
        if (t == USDC_ADDR) return 1_000e6;
        if (t == WETH_ADDR) return 0.5e18;
        return 0.02e8;
    }
}
