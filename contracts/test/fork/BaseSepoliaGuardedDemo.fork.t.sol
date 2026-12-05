// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {FrogVault} from "../../src/FrogVault.sol";
import {GuardedUniswapV3Adapter, IUniswapV3PoolState} from "../../src/adapters/GuardedUniswapV3Adapter.sol";
import {ISwapRouter02} from "../../src/adapters/UniswapV3Adapter.sol";

/// @notice The deployed oracle-optional GuardedUniswapV3Adapter on Base Sepolia, against the live demo vault and the
/// live keeper-maintained tUSDC/tWBTC 0.05% pool, with the vault's Chainlink check OFF for both tokens. It applies the
/// owner's prepared calls (`ownerSetupCalls`, then `chainlinkOffCalls`) to the real demo vault on a fork, then plays an
/// untrusted operator that pushes the pool's price and trades in the same block with a minimum output of 1.
/// @dev Nothing is broadcast. Run with:
///   BASE_SEPOLIA_FORK_TESTS=true forge test --match-path test/fork/BaseSepoliaGuardedDemo.fork.t.sol -vv
/// Set BASE_SEPOLIA_RPC_URL to override the public RPC.
contract BaseSepoliaGuardedDemoForkTest is Test {
    /// @dev A block after the adapter deployment where the pool's spot equals its 300 s TWAP.
    uint256 internal constant FORK_BLOCK = 67_682_700;
    /// @dev The deployed adapter (deploy/records/84532/guarded-uniswap-v3-adapter-*.json). Zero before deployment, when
    /// the test deploys the same contract with the same constructor arguments on the fork.
    address internal constant GUARDED = 0x21f1e528B6e33041dc5C29975D981cDc58aCD470;
    address internal constant FACTORY = 0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24;
    address internal constant SWAP_ROUTER_02 = 0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4;
    bytes32 internal constant POOL_INIT_CODE_HASH = 0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54;
    address internal constant POOL = 0x4561155Fb461E7556006aA4172EC57a90CBb2321;
    address internal constant T_USDC = 0x3d69FDCfe14ba14b977EfacD3472aaBac75272C4;
    address internal constant T_WBTC = 0xa69Ff65644C5C16DE3b0295d6875F9e5fF7EF6B5;
    address internal constant USDC_FEED = 0xd30e2101a97dcbAeBCBC04F14C3f624E67A35165;
    address internal constant WBTC_FEED = 0x0FB99723Aee6f420beAD13e6bBB79b7E6F034298;
    address internal constant PLAIN_ADAPTER = 0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1;
    uint24 internal constant FEE = 500;

    /// @dev The demo vault and its owner (the testnet owner keystore).
    FrogVault internal constant VAULT = FrogVault(payable(0xdaEF0Be67d14959824D99ED4Dc8B51fABd58DfaC));
    address internal constant OWNER = 0x53aa6424FBDc2AB89A00A39fbdBeDaCb6dcb92c9;
    /// @dev The house operator, which holds grant 5 (tUSDC to tWBTC through the plain adapter) today.
    address internal constant OPERATOR = 0x8959eCE1CC5B6B330598141D82258E96c45Fd05b;
    uint256 internal constant PLAIN_BUY_GRANT = 5;
    uint64 internal constant GRANT_EXPIRY = 1_799_004_185;

    address internal attacker = makeAddr("attacker");
    GuardedUniswapV3Adapter internal adapter;
    bytes internal buyPath = abi.encodePacked(T_USDC, FEE, T_WBTC);
    bytes internal sellPath = abi.encodePacked(T_WBTC, FEE, T_USDC);
    uint256 internal buyGrant;
    uint256 internal sellGrant;

    function setUp() public {
        if (!vm.envOr("BASE_SEPOLIA_FORK_TESTS", false)) vm.skip(true);
        vm.createSelectFork(vm.envOr("BASE_SEPOLIA_RPC_URL", string("https://sepolia.base.org")), FORK_BLOCK);
        adapter = GUARDED == address(0)
            ? new GuardedUniswapV3Adapter(ISwapRouter02(SWAP_ROUTER_02), FACTORY, POOL_INIT_CODE_HASH, false)
            : GuardedUniswapV3Adapter(GUARDED);
        assertFalse(adapter.oracleRequired(), "oracle-optional testnet profile");
        assertEq(VAULT.owner(), OWNER);
    }

    // ---------------------------------------------------------------------
    // The owner's prepared calls
    // ---------------------------------------------------------------------

    /// @notice Step 1, one `multicall` on the demo vault: enable the guarded adapter, move the operator's tUSDC to tWBTC
    /// grant from the plain adapter to the guarded one (revoke and re-grant with the same limits and expiry), and add the
    /// reverse tWBTC to tUSDC route. The guard settings stay at the adapter defaults.
    function ownerSetupCalls(address guarded) public pure returns (bytes[] memory calls) {
        FrogVault.GrantParams[] memory ps = new FrogVault.GrantParams[](2);
        ps[0] = _grant(guarded, T_USDC, T_WBTC, abi.encodePacked(T_USDC, FEE, T_WBTC), 100e6, 500e6);
        ps[1] = _grant(guarded, T_WBTC, T_USDC, abi.encodePacked(T_WBTC, FEE, T_USDC), 200_000, 1_000_000);
        uint256[] memory revoked = new uint256[](1);
        revoked[0] = PLAIN_BUY_GRANT;
        calls = new bytes[](3);
        calls[0] = abi.encodeCall(FrogVault.setAdapter, (guarded, true));
        calls[1] = abi.encodeCall(FrogVault.revoke, (revoked));
        calls[2] = abi.encodeCall(FrogVault.grant, (ps));
    }

    /// @notice Step 2, the demo moment, the same call the Protections tab sends: turn the Chainlink price check off for
    /// both tokens, keeping their feeds, spreads and feed ages.
    function chainlinkOffCalls() public pure returns (bytes[] memory calls) {
        FrogVault.TokenSetting[] memory ts = new FrogVault.TokenSetting[](2);
        ts[0] = _setting(T_USDC, USDC_FEED, true);
        ts[1] = _setting(T_WBTC, WBTC_FEED, true);
        calls = new bytes[](1);
        calls[0] = abi.encodeCall(FrogVault.setTokens, (ts));
    }

    function _grant(
        address guarded,
        address tokenIn,
        address tokenOut,
        bytes memory path,
        uint256 perTrade,
        uint256 budget
    ) internal pure returns (FrogVault.GrantParams memory) {
        bytes32[] memory routes = new bytes32[](1);
        routes[0] = keccak256(path);
        return FrogVault.GrantParams({
            operator: OPERATOR,
            adapter: guarded,
            tokenIn: tokenIn,
            tokenOut: tokenOut,
            maxAmountPerTrade: perTrade,
            totalBudget: budget,
            expiry: GRANT_EXPIRY,
            maxExecutionsPerWindow: 4,
            windowSeconds: 6 hours,
            routeHashes: routes
        });
    }

    function _setting(address token, address feed, bool off) internal pure returns (FrogVault.TokenSetting memory) {
        return FrogVault.TokenSetting({
            token: token,
            config: FrogVault.TokenConfig({
                allowed: true,
                oracleCheckDisabled: off,
                feed: feed,
                maxSpreadBps: 100,
                maxStaleness: 90_000
            })
        });
    }

    function _applyOwnerSetup() internal {
        uint256 next = VAULT.nextGrantId();
        vm.prank(OWNER);
        VAULT.multicall(ownerSetupCalls(address(adapter)));
        (buyGrant, sellGrant) = (next, next + 1);
    }

    function _chainlinkOff() internal {
        vm.prank(OWNER);
        VAULT.multicall(chainlinkOffCalls());
        assertTrue(VAULT.getToken(T_USDC).oracleCheckDisabled);
        assertTrue(VAULT.getToken(T_WBTC).oracleCheckDisabled);
    }

    // ---------------------------------------------------------------------
    // Manipulation
    // ---------------------------------------------------------------------

    /// @dev Buys tWBTC with `amountIn` tUSDC straight through SwapRouter02, pushing the pool price up.
    function _pushUp(uint256 amountIn) internal {
        _push(T_USDC, buyPath, amountIn);
    }

    /// @dev Sells `amountIn` tWBTC straight through SwapRouter02, pushing the pool price down.
    function _pushDown(uint256 amountIn) internal {
        _push(T_WBTC, sellPath, amountIn);
    }

    function _push(address tokenIn, bytes memory path, uint256 amountIn) internal {
        deal(tokenIn, attacker, amountIn);
        vm.startPrank(attacker);
        IERC20(tokenIn).approve(SWAP_ROUTER_02, amountIn);
        ISwapRouter02(SWAP_ROUTER_02).exactInput(
            ISwapRouter02.ExactInputParams({path: path, recipient: attacker, amountIn: amountIn, amountOutMinimum: 0})
        );
        vm.stopPrank();
    }

    function _ticks() internal view returns (int24 spot, int24 twap) {
        (, spot,,,,,) = IUniswapV3PoolState(POOL).slot0();
        uint32[] memory ago = new uint32[](2);
        ago[0] = 300;
        (int56[] memory c,) = IUniswapV3PoolState(POOL).observe(ago);
        twap = int24((c[1] - c[0]) / 300);
    }

    // ---------------------------------------------------------------------
    // Readable output
    // ---------------------------------------------------------------------

    /// @dev 223120 -> "223,120".
    function _fmt(uint256 v) internal pure returns (string memory) {
        string memory d = vm.toString(v);
        bytes memory b = bytes(d);
        bytes memory out = new bytes(b.length + (b.length - 1) / 3);
        uint256 j = out.length;
        for (uint256 i = b.length; i > 0; --i) {
            out[--j] = b[i - 1];
            if ((b.length - i + 1) % 3 == 0 && i > 1) out[--j] = ",";
        }
        return string(out);
    }

    /// @dev 970 bps -> "9.7%".
    function _pct(uint256 bps) internal pure returns (string memory) {
        uint256 tenths = (bps + 5) / 10;
        return string.concat(vm.toString(tenths / 10), ".", vm.toString(tenths % 10), "%");
    }

    /// @dev 48123456 raw tUSDC -> "48.12".
    function _usdc(uint256 raw) internal pure returns (string memory) {
        uint256 cents = raw / 1e4;
        string memory c = vm.toString(cents % 100);
        return string.concat(_fmt(cents / 100), ".", cents % 100 < 10 ? string.concat("0", c) : c);
    }

    /// @dev Runs the operator's trade expecting the guard to refuse it; returns the spot/TWAP gap the guard reported.
    function _expectGuardBlocks(uint256 grantId, uint256 amountIn, bytes memory path)
        internal
        returns (uint256 deviationBps, uint256 maxBps)
    {
        vm.prank(OPERATOR);
        (bool ok, bytes memory err) =
            address(VAULT).call(abi.encodeCall(FrogVault.execute, (grantId, amountIn, 1, path, block.timestamp)));
        assertFalse(ok, "the guard must refuse the trade");
        assertEq(bytes4(err), GuardedUniswapV3Adapter.PoolSpotTwapDeviation.selector, "refused by the TWAP check");
        bytes memory args = new bytes(err.length - 4);
        for (uint256 i; i < args.length; ++i) {
            args[i] = err[i + 4];
        }
        (,,, deviationBps, maxBps) = abi.decode(args, (address, int24, int24, uint256, uint256));
    }

    // ---------------------------------------------------------------------
    // Tests
    // ---------------------------------------------------------------------

    function test_demo_ownerCallsSetUpTheVault() public {
        _applyOwnerSetup();
        _chainlinkOff();
        assertTrue(VAULT.isAdapterEnabled(address(adapter)));
        assertTrue(VAULT.getGrant(PLAIN_BUY_GRANT).revoked);
        FrogVault.Grant memory b = VAULT.getGrant(buyGrant);
        assertEq(b.adapter, address(adapter));
        assertEq(b.operator, OPERATOR);
        assertTrue(VAULT.isRouteAllowed(buyGrant, keccak256(buyPath)));
        assertTrue(VAULT.isRouteAllowed(sellGrant, keccak256(sellPath)));
        (GuardedUniswapV3Adapter.GuardConfig memory c, bool isDefault) = adapter.guardSettings(address(VAULT));
        assertTrue(isDefault);
        assertFalse(c.twapCheckDisabled);
        assertEq(c.maxSpotTwapDeviationBps, 200);
        assertEq(c.maxSlippageBps, 50);
        assertEq(c.twapWindow, 300);
        // The exact bytes in deploy/OWNER-CALLS-guarded-adapter-84532.md.
        bytes memory step1 = abi.encodeWithSignature("multicall(bytes[])", ownerSetupCalls(address(adapter)));
        bytes memory step2 = abi.encodeWithSignature("multicall(bytes[])", chainlinkOffCalls());
        assertEq(keccak256(step1), 0x62d464017a4c7f42c66107c90714e70feecece134c2b875b2045cd3f72d7225a);
        assertEq(keccak256(step2), 0x5fd6d35a78b83b1a47044ac689c24ac17552d29a3d74fab2cef5d786eca8e067);
        console.log("owner step 1, vault.multicall calldata:");
        console.logBytes(step1);
        console.log("owner step 2 (Chainlink off), vault.multicall calldata:");
        console.logBytes(step2);
    }

    function test_demo_normalBuyPassesWithChainlinkOff() public {
        _applyOwnerSetup();
        _chainlinkOff();
        (, uint256 floor) = adapter.previewSwap(address(VAULT), T_USDC, T_WBTC, 100e6, buyPath);
        uint256 before = IERC20(T_WBTC).balanceOf(address(VAULT));
        // The operator asks for a minimum of 1 raw unit; the adapter raises it to the TWAP floor.
        vm.prank(OPERATOR);
        uint256 out = VAULT.execute(buyGrant, 100e6, 1, buyPath, block.timestamp);
        assertGe(out, floor);
        assertEq(IERC20(T_WBTC).balanceOf(address(VAULT)) - before, out);
        console.log(
            string.concat(
                "Normal buy, 100 tUSDC, Chainlink OFF: OK ", _fmt(out), " sats (TWAP floor ", _fmt(floor), " sats)"
            )
        );
    }

    function test_demo_normalSellPassesWithChainlinkOff() public {
        _applyOwnerSetup();
        _chainlinkOff();
        (, uint256 floor) = adapter.previewSwap(address(VAULT), T_WBTC, T_USDC, 50_000, sellPath);
        vm.prank(OPERATOR);
        uint256 out = VAULT.execute(sellGrant, 50_000, 1, sellPath, block.timestamp);
        assertGe(out, floor);
        console.log(
            string.concat(
                "Normal sell, 50,000 sats, Chainlink OFF: OK ",
                _usdc(out),
                " tUSDC (TWAP floor ",
                _usdc(floor),
                " tUSDC)"
            )
        );
    }

    function test_demo_pushUpThenBuyIsBlocked() public {
        _applyOwnerSetup();
        _chainlinkOff();
        // About 10% up in the same block: the spot leaves the 300 s TWAP, which has not moved.
        _pushUp(100_000e6);
        (uint256 dev, uint256 maxBps) = _expectGuardBlocks(buyGrant, 100e6, buyPath);
        console.log(
            string.concat(
                "Manipulated buy (100,000 tUSDC pushed through the pool first), Chainlink OFF: BLOCKED by TWAP guard, spot ",
                _pct(dev),
                " from the 5-minute average, limit ",
                _pct(maxBps)
            )
        );
    }

    function test_demo_pushDownThenSellIsBlocked() public {
        _applyOwnerSetup();
        _chainlinkOff();
        _pushDown(2e8);
        (uint256 dev, uint256 maxBps) = _expectGuardBlocks(sellGrant, 50_000, sellPath);
        console.log(
            string.concat(
                "Manipulated sell (2 tWBTC dumped into the pool first), Chainlink OFF: BLOCKED by TWAP guard, spot ",
                _pct(dev),
                " from the 5-minute average, limit ",
                _pct(maxBps)
            )
        );
    }

    function test_demo_smallPushIsHeldByTheTwapFloor() public {
        _applyOwnerSetup();
        _chainlinkOff();
        // About 1% up (the tUSDC-per-tWBTC tick falls): inside the 2% spot/TWAP bound, but the fill is more than 50 bps
        // under the TWAP price, so the raised router minimum refuses it.
        _pushUp(10_000e6);
        (int24 spot, int24 twap) = _ticks();
        assertLt(twap - spot, 200);
        assertGt(twap - spot, 60);
        vm.prank(OPERATOR);
        vm.expectRevert(bytes("Too little received"));
        VAULT.execute(buyGrant, 100e6, 1, buyPath, block.timestamp);
        console.log(
            "Small push (10,000 tUSDC, about 1%, under the 2% limit), Chainlink OFF: BLOCKED by the TWAP floor (0.5% max slippage)"
        );
    }

    /// @notice The contrast: the same attack against today's plain-adapter grant with Chainlink off goes through, and
    /// the vault gets about a tenth less tWBTC. This is what the guarded adapter prevents.
    function test_demo_sameAttackThroughThePlainAdapterLosesValue() public {
        _chainlinkOff();
        assertTrue(VAULT.isAdapterEnabled(PLAIN_ADAPTER));
        assertEq(VAULT.getGrant(PLAIN_BUY_GRANT).adapter, PLAIN_ADAPTER);
        uint256 snap = vm.snapshotState();
        vm.prank(OPERATOR);
        uint256 fair = VAULT.execute(PLAIN_BUY_GRANT, 100e6, 1, buyPath, block.timestamp);
        vm.revertToState(snap);
        _pushUp(100_000e6);
        vm.prank(OPERATOR);
        uint256 sandwiched = VAULT.execute(PLAIN_BUY_GRANT, 100e6, 1, buyPath, block.timestamp);
        assertLt(sandwiched * 100, fair * 92);
        console.log(
            string.concat(
                "Plain adapter, same push, Chainlink OFF: goes through, -",
                _pct((fair - sandwiched) * 10_000 / fair),
                " to the vault (",
                _fmt(sandwiched),
                " sats instead of ",
                _fmt(fair),
                ")"
            )
        );
    }
}
