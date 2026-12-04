// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {FrogVaultFactory} from "../../src/FrogVaultFactory.sol";
import {DemoToken} from "../../src/demo/DemoToken.sol";
import {
    BaseSepoliaUniswapPool,
    INonfungiblePositionManager,
    IUniswapV3PoolState
} from "../../script/BaseSepoliaUniswapPool.s.sol";

/// @notice Runs the pool script against Base Sepolia before Frog Farm's tUSDC/tWBTC pool was created
/// (deploy/records/84532/uniswap-pool-1796412046.json, block 67450888): it creates the pool at the Chainlink price,
/// checks it is fresh, adds full-range liquidity with exact approvals that end at zero, and proves a vault buy and
/// sell through UniswapV3Adapter at the oracle floor.
/// The tests skip unless BASE_SEPOLIA_FORK_TESTS is true. Set BASE_SEPOLIA_RPC_URL to override the public RPC.
contract BaseSepoliaUniswapPoolForkTest is Test {
    uint256 internal constant FORK_BLOCK = 67_450_880;
    address internal constant OWNER = 0x53aa6424FBDc2AB89A00A39fbdBeDaCb6dcb92c9; // owns the DemoTokens
    BaseSepoliaUniswapPool internal script;
    BaseSepoliaUniswapPool.Addrs internal a;

    function setUp() public {
        if (!vm.envOr("BASE_SEPOLIA_FORK_TESTS", false)) vm.skip(true);
        vm.createSelectFork(vm.envOr("BASE_SEPOLIA_RPC_URL", string("https://sepolia.base.org")), FORK_BLOCK);
        script = new BaseSepoliaUniswapPool();
        a.tUSDC = DemoToken(0x3d69FDCfe14ba14b977EfacD3472aaBac75272C4);
        a.tWBTC = DemoToken(0xa69Ff65644C5C16DE3b0295d6875F9e5fF7EF6B5);
        a.usdcFeed = 0xd30e2101a97dcbAeBCBC04F14C3f624E67A35165;
        a.btcFeed = 0x0FB99723Aee6f420beAD13e6bBB79b7E6F034298;
        a.npm = INonfungiblePositionManager(0x27F971cb582BF9E50F397e4d29a5C7A34f11faA2);
        a.v3Factory = 0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24;
        a.adapter = 0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1;
        a.vaultFactory = FrogVaultFactory(0x725Ac6355fA3D7D0A722f2b32021916a16837B16);
    }

    function test_createsFreshPoolAtOracleAndTradesAboveTheFloor() public {
        BaseSepoliaUniswapPool.Result memory r = script.deployPool(OWNER, a);
        (uint160 sqrtP,,,, uint16 cardNext,,) = IUniswapV3PoolState(r.pool).slot0();
        assertEq(sqrtP, r.sqrtPriceX96);
        assertEq(IUniswapV3PoolState(r.pool).liquidity(), r.liquidity);
        assertEq(cardNext, 100);
        assertEq(a.tUSDC.allowance(OWNER, address(a.npm)), 0);
        assertEq(a.tWBTC.allowance(OWNER, address(a.npm)), 0);
        assertApproxEqRel(script.tusdcPerTwbtcE8(a, r.sqrtPriceX96), uint256(r.btcUsd) * 1e8 / uint256(r.usdcUsd), 1e10);

        r = script.runVaultProof(OWNER, a, r);
        assertGe(r.boughtTWBTC, r.buyFloor);
        assertGe(r.soldForTUSDC, r.sellFloor);
    }

    /// After the real pool exists (and holds liquidity), the script stops before adding liquidity.
    function test_refusesAPoolThatAlreadyExists() public {
        vm.createSelectFork(vm.envOr("BASE_SEPOLIA_RPC_URL", string("https://sepolia.base.org")), 67_451_100);
        script = new BaseSepoliaUniswapPool();
        vm.expectPartialRevert(BaseSepoliaUniswapPool.PoolNotFresh.selector);
        script.deployPool(OWNER, a);
    }

    /// The first run left allowances to the manager (1 raw tUSDC and 40403326 raw tWBTC) until block 67472718, when they
    /// were reset by hand. cleanup() resets them, and its own check passes.
    function test_cleanupResetsLeftoverAllowances() public {
        vm.createSelectFork(vm.envOr("BASE_SEPOLIA_RPC_URL", string("https://sepolia.base.org")), 67_460_000);
        script = new BaseSepoliaUniswapPool();
        assertEq(a.tUSDC.allowance(OWNER, address(a.npm)), 1);
        assertEq(a.tWBTC.allowance(OWNER, address(a.npm)), 40_403_326);
        script.cleanupFor(OWNER);
        assertEq(a.tUSDC.allowance(OWNER, address(a.npm)), 0);
        assertEq(a.tWBTC.allowance(OWNER, address(a.npm)), 0);
    }
}
