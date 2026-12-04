// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console} from "forge-std/Test.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FrogVault} from "../../src/FrogVault.sol";
import {FrogVaultFactory} from "../../src/FrogVaultFactory.sol";
import {GuardedUniswapV3Adapter, IUniswapV3PoolState} from "../../src/adapters/GuardedUniswapV3Adapter.sol";
import {UniswapV3Adapter, ISwapRouter02} from "../../src/adapters/UniswapV3Adapter.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockAggregator} from "../mocks/MockAggregator.sol";

interface IUniswapV3FactoryFork {
    function createPool(address tokenA, address tokenB, uint24 fee) external returns (address pool);
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address pool);
}

interface IUniswapV3PoolFork {
    function token0() external view returns (address);
    function initialize(uint160 sqrtPriceX96) external;
    function increaseObservationCardinalityNext(uint16 observationCardinalityNext) external;
    function mint(address recipient, int24 tickLower, int24 tickUpper, uint128 amount, bytes calldata data)
        external
        returns (uint256 amount0, uint256 amount1);
}

/// @notice GuardedUniswapV3Adapter against the real Uniswap v3 factory and SwapRouter02 on Base Sepolia. The test
/// creates its own token pair and fee-500 pool on the fork, adds full-range liquidity, lets the price stand for ten
/// minutes, then pushes the spot with a large swap in the same block as the vault's trade.
/// @dev Nothing is broadcast. Run with:
///   BASE_SEPOLIA_FORK_TESTS=true forge test --match-path test/fork/BaseSepoliaGuardedV3.fork.t.sol -vv
/// Set BASE_SEPOLIA_RPC_URL to override the public RPC.
contract BaseSepoliaGuardedV3ForkTest is Test {
    uint256 internal constant FORK_BLOCK = 67_450_000;
    address internal constant FACTORY = 0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24;
    address internal constant SWAP_ROUTER_02 = 0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4;
    bytes32 internal constant POOL_INIT_CODE_HASH = 0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54;
    address internal constant USDC = 0x036CbD53842c5426634e7929541eC2318f3dCF7e;
    address internal constant WETH = 0x4200000000000000000000000000000000000006;
    uint24 internal constant FEE = 500;

    address internal owner = makeAddr("owner");
    address internal operator = makeAddr("operator");
    address internal attacker = makeAddr("attacker");

    FrogVault internal vault;
    GuardedUniswapV3Adapter internal adapter;
    MockERC20 internal tUSDC;
    MockERC20 internal tWBTC;
    address internal pool;
    bytes internal buyPath;
    uint256 internal grantId;

    function setUp() public {
        if (!vm.envOr("BASE_SEPOLIA_FORK_TESTS", false)) vm.skip(true);
        vm.createSelectFork(vm.envOr("BASE_SEPOLIA_RPC_URL", string("https://sepolia.base.org")), FORK_BLOCK);

        adapter = new GuardedUniswapV3Adapter(ISwapRouter02(SWAP_ROUTER_02), FACTORY, POOL_INIT_CODE_HASH, false);
        tUSDC = new MockERC20("Test USDC", "tUSDC", 6);
        tWBTC = new MockERC20("Test WBTC", "tWBTC", 8);
        pool = _createPool(100);
        buyPath = abi.encodePacked(address(tUSDC), FEE, address(tWBTC));

        vault = new FrogVaultFactory(address(0)).createVault(owner);
        tUSDC.mint(address(vault), 100_000e6);
        bytes32[] memory routes = new bytes32[](1);
        routes[0] = keccak256(buyPath);
        FrogVault.TokenSetting[] memory tokens = new FrogVault.TokenSetting[](2);
        tokens[0] = _setting(address(tUSDC), address(new MockAggregator(8, 1e8)));
        tokens[1] = _setting(address(tWBTC), address(new MockAggregator(8, 100_000e8)));
        FrogVault.GrantParams[] memory ps = new FrogVault.GrantParams[](1);
        ps[0] = _grant(address(adapter), routes);

        bytes[] memory setup = new bytes[](3);
        setup[0] = abi.encodeCall(FrogVault.setAdapter, (address(adapter), true));
        setup[1] = abi.encodeCall(FrogVault.setTokens, (tokens));
        setup[2] = abi.encodeCall(FrogVault.grant, (ps));
        vm.prank(owner);
        grantId = abi.decode(vault.multicall(setup)[2], (uint256[]))[0];

        // Let the initial price stand for ten minutes, longer than the 300 s default window.
        vm.warp(block.timestamp + 600);
        vm.roll(block.number + 300);
    }

    /// @dev Creates and initializes a fee-500 pool at 100,000 tUSDC per tWBTC, raises its observation cardinality,
    /// and adds full-range liquidity worth about 63M tUSDC.
    function _createPool(uint16 cardinalityNext) internal returns (address p) {
        p = IUniswapV3FactoryFork(FACTORY).createPool(address(tUSDC), address(tWBTC), FEE);
        bool usdcIs0 = IUniswapV3PoolFork(p).token0() == address(tUSDC);
        (uint256 raw0, uint256 raw1) = usdcIs0 ? (uint256(100_000e6), uint256(1e8)) : (uint256(1e8), uint256(100_000e6));
        IUniswapV3PoolFork(p).initialize(uint160(Math.sqrt(Math.mulDiv(raw1, 1 << 192, raw0))));
        if (cardinalityNext > 1) IUniswapV3PoolFork(p).increaseObservationCardinalityNext(cardinalityNext);
        tUSDC.mint(address(this), 1e30);
        tWBTC.mint(address(this), 1e30);
        IUniswapV3PoolFork(p).mint(address(this), -887_270, 887_270, 1e12, "");
    }

    function uniswapV3MintCallback(uint256 amount0Owed, uint256 amount1Owed, bytes calldata) external {
        (address t0, address t1) =
            address(tUSDC) < address(tWBTC) ? (address(tUSDC), address(tWBTC)) : (address(tWBTC), address(tUSDC));
        if (amount0Owed > 0) IERC20(t0).transfer(msg.sender, amount0Owed);
        if (amount1Owed > 0) IERC20(t1).transfer(msg.sender, amount1Owed);
    }

    function _setting(address token, address feed) internal pure returns (FrogVault.TokenSetting memory) {
        return FrogVault.TokenSetting({
            token: token,
            config: FrogVault.TokenConfig({
                allowed: true, oracleCheckDisabled: false, feed: feed, maxSpreadBps: 100, maxStaleness: 1 days
            })
        });
    }

    function _grant(address adapter_, bytes32[] memory routes) internal view returns (FrogVault.GrantParams memory) {
        return FrogVault.GrantParams({
            operator: operator,
            adapter: adapter_,
            tokenIn: address(tUSDC),
            tokenOut: address(tWBTC),
            maxAmountPerTrade: 10_000e6,
            totalBudget: 100_000e6,
            expiry: uint64(block.timestamp + 1 days),
            maxExecutionsPerWindow: 10,
            windowSeconds: 1 hours,
            routeHashes: routes
        });
    }

    function _attack(uint256 amountIn) internal {
        tUSDC.mint(attacker, amountIn);
        vm.startPrank(attacker);
        tUSDC.approve(SWAP_ROUTER_02, amountIn);
        ISwapRouter02(SWAP_ROUTER_02)
            .exactInput(
                ISwapRouter02.ExactInputParams({
                    path: buyPath, recipient: attacker, amountIn: amountIn, amountOutMinimum: 0
                })
            );
        vm.stopPrank();
    }

    function test_fork_poolAddressMatchesRealFactory() public view {
        assertEq(adapter.poolAddress(address(tUSDC), address(tWBTC), FEE), pool);
        assertEq(adapter.poolAddress(USDC, WETH, 500), IUniswapV3FactoryFork(FACTORY).getPool(USDC, WETH, 500));
        assertEq(adapter.poolAddress(USDC, WETH, 3000), IUniswapV3FactoryFork(FACTORY).getPool(USDC, WETH, 3000));
    }

    function test_fork_normalTradePasses() public {
        (uint256 twapOut, uint256 floor) = adapter.twapQuote(address(vault), buyPath, 1_000e6);
        vm.prank(operator);
        uint256 out = vault.execute(grantId, 1_000e6, 0, buyPath, block.timestamp);
        assertGe(out, floor);
        // 0.01 tWBTC less the 5 bps fee and a little impact on 63M of liquidity.
        assertApproxEqRel(out, 999_500, 1e15);
        assertApproxEqRel(twapOut, 999_500, 2e14);
        assertEq(tWBTC.balanceOf(address(vault)), out);
    }

    function test_fork_sameBlockSpotPushReverts() public {
        // A 5M tUSDC buy pushes the price about 34% in the attacker's direction; the TWAP has not moved yet.
        _attack(5_000_000e6);
        (, int24 spotTick,,,,,) = IUniswapV3PoolState(pool).slot0();
        console.log("spot tick after push");
        console.logInt(spotTick);
        vm.prank(operator);
        vm.expectPartialRevert(GuardedUniswapV3Adapter.PoolSpotTwapDeviation.selector);
        vault.execute(grantId, 1_000e6, 0, buyPath, block.timestamp);
    }

    function test_fork_pushInTradersDirectionAlsoReverts() public {
        // Sell tWBTC into the pool so the vault would buy cheaper: still a manipulated price, still refused.
        uint256 amountIn = 50e8;
        bytes memory sellPath = abi.encodePacked(address(tWBTC), FEE, address(tUSDC));
        tWBTC.mint(attacker, amountIn);
        vm.startPrank(attacker);
        tWBTC.approve(SWAP_ROUTER_02, amountIn);
        ISwapRouter02(SWAP_ROUTER_02)
            .exactInput(
                ISwapRouter02.ExactInputParams({
                    path: sellPath, recipient: attacker, amountIn: amountIn, amountOutMinimum: 0
                })
            );
        vm.stopPrank();
        vm.prank(operator);
        vm.expectPartialRevert(GuardedUniswapV3Adapter.PoolSpotTwapDeviation.selector);
        vault.execute(grantId, 1_000e6, 0, buyPath, block.timestamp);
    }

    function test_fork_smallPushStoppedBySlippageFloor() public {
        // About 0.9% against the vault: inside the 2% spot/TWAP and 3% Chainlink bounds, beyond 50 bps of slippage.
        _attack(140_000e6);
        vm.prank(operator);
        vm.expectRevert(bytes("Too little received"));
        vault.execute(grantId, 1_000e6, 0, buyPath, block.timestamp);
    }

    function test_fork_freshPoolHasTooLittleHistory() public {
        MockERC20 other = new MockERC20("Other", "OTH", 18);
        address p = IUniswapV3FactoryFork(FACTORY).createPool(address(tUSDC), address(other), FEE);
        IUniswapV3PoolFork(p).initialize(uint160(1 << 96));
        bytes memory path = abi.encodePacked(address(tUSDC), FEE, address(other));
        vm.expectRevert(
            abi.encodeWithSelector(GuardedUniswapV3Adapter.ObservationTooShort.selector, p, uint16(1), uint32(300))
        );
        adapter.twapQuote(address(vault), path, 1e6);
    }

    function test_fork_gas() public {
        UniswapV3Adapter plain = new UniswapV3Adapter(ISwapRouter02(SWAP_ROUTER_02));
        bytes32[] memory routes = new bytes32[](1);
        routes[0] = keccak256(buyPath);
        FrogVault.GrantParams[] memory ps = new FrogVault.GrantParams[](1);
        ps[0] = _grant(address(plain), routes);
        vm.startPrank(owner);
        vault.setAdapter(address(plain), true);
        uint256 plainGrant = vault.grant(ps)[0];
        vm.stopPrank();

        uint256 snap = vm.snapshotState();
        uint256 plainGas = _gasOf(plainGrant);
        vm.revertToState(snap);
        uint256 guardedGas = _gasOf(grantId);
        console.log("execute gas, UniswapV3Adapter, real pool", plainGas);
        console.log("execute gas, GuardedUniswapV3Adapter, real pool", guardedGas);
        console.log("guard overhead", guardedGas - plainGas);
    }

    function _gasOf(uint256 id) internal returns (uint256 used) {
        vm.prank(operator);
        uint256 g = gasleft();
        vault.execute(id, 1_000e6, 0, buyPath, block.timestamp);
        used = g - gasleft();
    }
}

/// @notice The guarded adapter, production profile, against the live Frog Farm tUSDC/tWBTC 0.05% pool on Base Sepolia,
/// whose keeper re-centres it to Chainlink every 5 minutes and whose observation cardinality is 100, with the real
/// Chainlink feeds the vault uses. Pinned to a block just after a keeper move: the spot sits about 1.2% below its
/// 300 s TWAP, inside the 2% spot/TWAP bound.
/// @dev BASE_SEPOLIA_FORK_TESTS=true forge test --match-contract BaseSepoliaLivePoolForkTest -vv
contract BaseSepoliaLivePoolForkTest is Test {
    uint256 internal constant FORK_BLOCK = 67_473_539;
    address internal constant FACTORY = 0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24;
    address internal constant SWAP_ROUTER_02 = 0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4;
    bytes32 internal constant POOL_INIT_CODE_HASH = 0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54;
    address internal constant POOL = 0x4561155Fb461E7556006aA4172EC57a90CBb2321;
    address internal constant T_USDC = 0x3d69FDCfe14ba14b977EfacD3472aaBac75272C4;
    address internal constant T_WBTC = 0xa69Ff65644C5C16DE3b0295d6875F9e5fF7EF6B5;
    address internal constant USDC_FEED = 0xd30e2101a97dcbAeBCBC04F14C3f624E67A35165;
    address internal constant WBTC_FEED = 0x0FB99723Aee6f420beAD13e6bBB79b7E6F034298;
    uint24 internal constant FEE = 500;

    address internal owner = makeAddr("owner");
    address internal operator = makeAddr("operator");
    address internal attacker = makeAddr("attacker");

    FrogVault internal vault;
    GuardedUniswapV3Adapter internal adapter;
    bytes internal buyPath = abi.encodePacked(T_USDC, FEE, T_WBTC);
    bytes internal sellPath = abi.encodePacked(T_WBTC, FEE, T_USDC);
    uint256 internal buyGrant;
    uint256 internal sellGrant;

    function setUp() public {
        if (!vm.envOr("BASE_SEPOLIA_FORK_TESTS", false)) vm.skip(true);
        vm.createSelectFork(vm.envOr("BASE_SEPOLIA_RPC_URL", string("https://sepolia.base.org")), FORK_BLOCK);
        adapter = new GuardedUniswapV3Adapter(ISwapRouter02(SWAP_ROUTER_02), FACTORY, POOL_INIT_CODE_HASH, true);
        vault = new FrogVaultFactory(address(0)).createVault(owner);
        deal(T_USDC, address(vault), 10_000e6);
        deal(T_WBTC, address(vault), 1e8);

        FrogVault.TokenSetting[] memory tokens = new FrogVault.TokenSetting[](2);
        tokens[0] = _setting(T_USDC, USDC_FEED);
        tokens[1] = _setting(T_WBTC, WBTC_FEED);
        FrogVault.GrantParams[] memory ps = new FrogVault.GrantParams[](2);
        ps[0] = _grant(T_USDC, T_WBTC, buyPath, 1_000e6);
        ps[1] = _grant(T_WBTC, T_USDC, sellPath, 0.01e8);
        bytes[] memory setup = new bytes[](3);
        setup[0] = abi.encodeCall(FrogVault.setAdapter, (address(adapter), true));
        setup[1] = abi.encodeCall(FrogVault.setTokens, (tokens));
        setup[2] = abi.encodeCall(FrogVault.grant, (ps));
        vm.prank(owner);
        uint256[] memory ids = abi.decode(vault.multicall(setup)[2], (uint256[]));
        (buyGrant, sellGrant) = (ids[0], ids[1]);
    }

    function _setting(address token, address feed) internal pure returns (FrogVault.TokenSetting memory) {
        return FrogVault.TokenSetting({
            token: token,
            config: FrogVault.TokenConfig({
                allowed: true, oracleCheckDisabled: false, feed: feed, maxSpreadBps: 100, maxStaleness: 90_000
            })
        });
    }

    function _grant(address tokenIn, address tokenOut, bytes memory path, uint256 perTrade)
        internal
        view
        returns (FrogVault.GrantParams memory)
    {
        bytes32[] memory routes = new bytes32[](1);
        routes[0] = keccak256(path);
        return FrogVault.GrantParams({
            operator: operator,
            adapter: address(adapter),
            tokenIn: tokenIn,
            tokenOut: tokenOut,
            maxAmountPerTrade: perTrade,
            totalBudget: perTrade * 10,
            expiry: uint64(block.timestamp + 1 days),
            maxExecutionsPerWindow: 10,
            windowSeconds: 1 hours,
            routeHashes: routes
        });
    }

    function _ticks() internal view returns (int24 spot, int24 twap, uint16 cardinality) {
        (, spot,, cardinality,,,) = IUniswapV3PoolState(POOL).slot0();
        uint32[] memory ago = new uint32[](2);
        ago[0] = 300;
        (int56[] memory c,) = IUniswapV3PoolState(POOL).observe(ago);
        twap = int24((c[1] - c[0]) / 300);
    }

    function test_live_poolHistoryCoversTheWindows() public {
        (int24 spot, int24 twap, uint16 cardinality) = _ticks();
        console.log("cardinality", cardinality);
        console.log("spot tick / 300 s TWAP tick");
        console.logInt(spot);
        console.logInt(twap);
        assertGe(cardinality, 100);
        assertEq(adapter.poolAddress(T_USDC, T_WBTC, FEE), POOL);
        (uint256 twapOut, uint256 minOut) = adapter.twapQuote(address(vault), buyPath, 1_000e6);
        assertGt(minOut, 0);
        assertLt(minOut, twapOut);
        // An hour of history is also there for owners who choose the longest window.
        GuardedUniswapV3Adapter.GuardConfig memory c = adapter.defaultConfig();
        c.twapWindow = 3_600;
        vm.prank(owner);
        adapter.setGuardConfig(address(vault), c);
        adapter.twapQuote(address(vault), buyPath, 1_000e6);
    }

    function test_live_sellAboveTwapPasses() public {
        // The spot is below the TWAP, so selling tWBTC now pays more tUSDC than the TWAP price: above the floor.
        (uint256 twapOut, uint256 floor) = adapter.previewSwap(address(vault), T_WBTC, T_USDC, 0.01e8, sellPath);
        vm.prank(operator);
        uint256 out = vault.execute(sellGrant, 0.01e8, 0, sellPath, block.timestamp);
        assertGe(out, floor);
        assertGt(out, twapOut);
        console.log("sell 0.01 tWBTC: out / TWAP out / floor", out, twapOut, floor);
    }

    function test_live_buyBelowTwapIsHeldByTheFloor() public {
        // Buying tWBTC right after the keeper moved the spot ~1.2% against buyers: every deviation check passes, but
        // the fill is more than 50 bps under the TWAP price, so the router minimum refuses it until the TWAP catches up.
        adapter.previewSwap(address(vault), T_USDC, T_WBTC, 100e6, buyPath);
        vm.prank(operator);
        vm.expectRevert(bytes("Too little received"));
        vault.execute(buyGrant, 100e6, 0, buyPath, block.timestamp);
    }

    function test_live_sameBlockPushReverts() public {
        deal(T_USDC, attacker, 2_000_000e6);
        vm.startPrank(attacker);
        IERC20(T_USDC).approve(SWAP_ROUTER_02, 2_000_000e6);
        ISwapRouter02(SWAP_ROUTER_02)
            .exactInput(
                ISwapRouter02.ExactInputParams({
                    path: buyPath, recipient: attacker, amountIn: 2_000_000e6, amountOutMinimum: 0
                })
            );
        vm.stopPrank();
        (int24 spot, int24 twap,) = _ticks();
        console.log("after a 2M tUSDC push: spot tick / TWAP tick");
        console.logInt(spot);
        console.logInt(twap);
        vm.prank(operator);
        vm.expectPartialRevert(GuardedUniswapV3Adapter.PoolSpotTwapDeviation.selector);
        vault.execute(sellGrant, 0.01e8, 0, sellPath, block.timestamp);
    }

    function test_live_gas() public {
        UniswapV3Adapter plain = new UniswapV3Adapter(ISwapRouter02(SWAP_ROUTER_02));
        FrogVault.GrantParams[] memory ps = new FrogVault.GrantParams[](1);
        ps[0] = _grant(T_WBTC, T_USDC, sellPath, 0.01e8);
        ps[0].adapter = address(plain);
        vm.startPrank(owner);
        vault.setAdapter(address(plain), true);
        uint256 plainGrant = vault.grant(ps)[0];
        vm.stopPrank();
        uint256 snap = vm.snapshotState();
        uint256 plainGas = _gasOf(plainGrant);
        vm.revertToState(snap);
        uint256 guardedGas = _gasOf(sellGrant);
        console.log("live pool execute gas, UniswapV3Adapter", plainGas);
        console.log("live pool execute gas, GuardedUniswapV3Adapter (production profile)", guardedGas);
        console.log("guard overhead", guardedGas - plainGas);
    }

    function _gasOf(uint256 id) internal returns (uint256 used) {
        vm.prank(operator);
        uint256 g = gasleft();
        vault.execute(id, 0.01e8, 0, sellPath, block.timestamp);
        used = g - gasleft();
    }
}
