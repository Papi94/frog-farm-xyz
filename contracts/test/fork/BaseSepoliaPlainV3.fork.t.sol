// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FrogVault} from "../../src/FrogVault.sol";
import {FrogVaultFactory} from "../../src/FrogVaultFactory.sol";
import {UniswapV3Adapter, ISwapRouter02} from "../../src/adapters/UniswapV3Adapter.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockAggregator} from "../mocks/MockAggregator.sol";

interface IV3FactoryFork {
    function createPool(address tokenA, address tokenB, uint24 fee) external returns (address pool);
}

interface IV3PoolFork {
    function token0() external view returns (address);
    function initialize(uint160 sqrtPriceX96) external;
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool);
    function mint(address recipient, int24 tickLower, int24 tickUpper, uint128 amount, bytes calldata data)
        external
        returns (uint256 amount0, uint256 amount1);
}

/// @notice The hardened FrogVaultFactory and plain UniswapV3Adapter against the real Uniswap v3 factory and
/// SwapRouter02 on Base Sepolia (audit W-1, C5, Gemini C-2). The test creates its own token pair and a fee-500 pool
/// whose only liquidity sits within about 2% of the price, so a large buy runs out of liquidity, reaches the router's
/// price limit, and consumes only part of its input: a real partial fill.
/// @dev Nothing is broadcast. Run with:
///   BASE_SEPOLIA_FORK_TESTS=true forge test --match-path test/fork/BaseSepoliaPlainV3.fork.t.sol -vv
/// Set BASE_SEPOLIA_RPC_URL to override the public RPC.
contract BaseSepoliaPlainV3ForkTest is Test {
    uint256 internal constant FORK_BLOCK = 67_450_000;
    address internal constant FACTORY = 0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24;
    address internal constant SWAP_ROUTER_02 = 0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4;
    uint24 internal constant FEE = 500;
    int24 internal constant RANGE = 200;

    address internal owner = makeAddr("owner");
    address internal operator = makeAddr("operator");

    FrogVaultFactory internal vaultFactory;
    FrogVault internal vault;
    UniswapV3Adapter internal adapter;
    MockERC20 internal tUSDC;
    MockERC20 internal tWBTC;
    address internal pool;
    bytes internal buyPath;

    function setUp() public {
        if (!vm.envOr("BASE_SEPOLIA_FORK_TESTS", false)) vm.skip(true);
        vm.createSelectFork(vm.envOr("BASE_SEPOLIA_RPC_URL", string("https://sepolia.base.org")), FORK_BLOCK);

        adapter = new UniswapV3Adapter(ISwapRouter02(SWAP_ROUTER_02));
        tUSDC = new MockERC20("Test USDC", "tUSDC", 6);
        tWBTC = new MockERC20("Test WBTC", "tWBTC", 8);
        pool = _createNarrowPool();
        buyPath = abi.encodePacked(address(tUSDC), FEE, address(tWBTC));

        vaultFactory = new FrogVaultFactory(address(0));
        vault = vaultFactory.createVault(owner);
        tUSDC.mint(address(vault), 1_000_000e6);
        vm.prank(owner);
        vault.setAdapter(address(adapter), true);
    }

    /// @dev A pool at 100,000 tUSDC per tWBTC with liquidity only within RANGE ticks of the price.
    function _createNarrowPool() internal returns (address p) {
        p = IV3FactoryFork(FACTORY).createPool(address(tUSDC), address(tWBTC), FEE);
        bool usdcIs0 = IV3PoolFork(p).token0() == address(tUSDC);
        (uint256 raw0, uint256 raw1) = usdcIs0 ? (uint256(100_000e6), uint256(1e8)) : (uint256(1e8), uint256(100_000e6));
        IV3PoolFork(p).initialize(uint160(Math.sqrt(Math.mulDiv(raw1, 1 << 192, raw0))));
        (, int24 tick,,,,,) = IV3PoolFork(p).slot0();
        int24 lower = (tick - RANGE) / 10 * 10;
        int24 upper = (tick + RANGE) / 10 * 10;
        tUSDC.mint(address(this), 1e30);
        tWBTC.mint(address(this), 1e30);
        IV3PoolFork(p).mint(address(this), lower, upper, 1e9, "");
    }

    function uniswapV3MintCallback(uint256 amount0Owed, uint256 amount1Owed, bytes calldata) external {
        (address t0, address t1) =
            address(tUSDC) < address(tWBTC) ? (address(tUSDC), address(tWBTC)) : (address(tWBTC), address(tUSDC));
        if (amount0Owed > 0) IERC20(t0).transfer(msg.sender, amount0Owed);
        if (amount1Owed > 0) IERC20(t1).transfer(msg.sender, amount1Owed);
    }

    function _setup(bool oracleOff) internal returns (uint256 id) {
        FrogVault.TokenSetting[] memory tokens = new FrogVault.TokenSetting[](2);
        tokens[0] = _setting(address(tUSDC), address(new MockAggregator(8, 1e8)), oracleOff);
        tokens[1] = _setting(address(tWBTC), address(new MockAggregator(8, 100_000e8)), oracleOff);
        bytes32[] memory routes = new bytes32[](1);
        routes[0] = keccak256(buyPath);
        FrogVault.GrantParams[] memory ps = new FrogVault.GrantParams[](1);
        ps[0] = FrogVault.GrantParams({
            operator: operator,
            adapter: address(adapter),
            tokenIn: address(tUSDC),
            tokenOut: address(tWBTC),
            maxAmountPerTrade: 1_000_000e6,
            totalBudget: 1_000_000e6,
            expiry: uint64(block.timestamp + 1 days),
            maxExecutionsPerWindow: 10,
            windowSeconds: 1 hours,
            routeHashes: routes
        });
        vm.startPrank(owner);
        vault.setTokens(tokens);
        id = vault.grant(ps)[0];
        vm.stopPrank();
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
                maxStaleness: 1 days
            })
        });
    }

    function test_fork_factoryRecordsVaultsAndAllowsTheTestnetOptOut() public view {
        assertTrue(vaultFactory.isVault(address(vault)));
        assertFalse(vaultFactory.isVault(address(adapter)));
        assertFalse(vaultFactory.requireOracle());
        assertFalse(vault.requireOracle());
    }

    function test_fork_fullFillLeavesAdapterEmpty() public {
        uint256 id = _setup(false);
        tUSDC.mint(address(adapter), 123); // stray dust stays where it is
        vm.prank(operator);
        uint256 out = vault.execute(id, 100e6, 0, buyPath, block.timestamp);
        assertGt(out, 0);
        assertEq(vault.getGrant(id).spent, 100e6);
        assertEq(tUSDC.balanceOf(address(adapter)), 123);
        assertEq(tUSDC.allowance(address(adapter), SWAP_ROUTER_02), 0);
        assertEq(tWBTC.balanceOf(address(adapter)), 0);
    }

    function test_fork_realPartialFillRefundsUnusedInput() public {
        // Without an oracle floor (testnet only), a buy far larger than the range's liquidity crosses it, reaches the
        // router's price limit, and consumes only part of its input. Previously the rest stayed in the adapter.
        uint256 id = _setup(true);
        tUSDC.mint(address(adapter), 123);
        uint256 amountIn = 1_000_000e6;
        uint256 before = tUSDC.balanceOf(address(vault));
        vm.prank(operator);
        vault.execute(id, amountIn, 1, buyPath, block.timestamp);

        uint256 spent = before - tUSDC.balanceOf(address(vault));
        assertGt(spent, 0);
        assertLt(spent, amountIn, "not a partial fill: widen amountIn or narrow the range");
        assertEq(vault.getGrant(id).spent, spent);
        assertEq(tUSDC.balanceOf(address(adapter)), 123);
        assertEq(tUSDC.allowance(address(adapter), SWAP_ROUTER_02), 0);
        // The pool now sits at the router's price limit.
        (uint160 sqrtPrice,,,,,,) = IV3PoolFork(pool).slot0();
        bool usdcIs0 = IV3PoolFork(pool).token0() == address(tUSDC);
        assertEq(sqrtPrice, usdcIs0 ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1);
    }
}
