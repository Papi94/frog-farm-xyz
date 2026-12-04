// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FrogVault} from "../../src/FrogVault.sol";
import {FrogVaultV2} from "../../src/FrogVaultV2.sol";
import {FrogVaultV2Factory} from "../../src/FrogVaultV2Factory.sol";
import {IFrogPositions} from "../../src/interfaces/IFrogPositions.sol";
import {PoolKey} from "../../src/interfaces/IPositionDriver.sol";
import {PositionMath} from "../../src/libraries/PositionMath.sol";
import {MockNativeDriver, MockNativePositionManager} from "../mocks/native/MockNativeDriver.sol";
import {PositionsBase} from "./PositionsBase.sol";

/// @notice Native-ETH deposit accounting. A v4 native mint sweeps stray ETH held by the position manager back to the
/// vault, so the measured deposit can be below the liquidity-implied amount or even negative. The vault must charge
/// the liquidity-implied amount in every case and never underflow.
contract FrogVaultV2NativeTest is PositionsBase {
    MockNativePositionManager internal pm;
    MockNativeDriver internal nativeDriver;
    FrogVaultV2 internal nvault;
    uint256 internal ethSellNative;
    int24 internal lo;
    int24 internal hi;

    function setUp() public override {
        super.setUp();
        pm = new MockNativePositionManager();
        nativeDriver = new MockNativeDriver(pm);
        nvault =
            new FrogVaultV2Factory(address(sequencerFeed), address(driver), address(nativeDriver)).createVault(owner);
        PoolKey memory key = PoolKey(address(0), USDC_ADDR, FEE, SPACING, address(0));
        nativeDriver.setPoolId(keccak256(abi.encode(key)));

        FrogVault.TokenSetting[] memory s = new FrogVault.TokenSetting[](2);
        s[0] = FrogVault.TokenSetting({token: nvault.NATIVE_CURRENCY(), config: _cfg(address(ethFeed))});
        s[1] = FrogVault.TokenSetting({token: USDC_ADDR, config: _cfg(address(usdcFeed))});
        IFrogPositions.PositionGrantParams memory p = _params(WETH_ADDR, IFrogPositions.Side.Sell);
        p.pool = IFrogPositions.PoolRef(IFrogPositions.Venue.UniswapV4, address(0), USDC_ADDR, FEE, SPACING, address(0));
        p.asset = address(0);
        IFrogPositions.PositionGrantParams[] memory ps = new IFrogPositions.PositionGrantParams[](1);
        ps[0] = p;
        vm.startPrank(owner);
        nvault.setVenue(IFrogPositions.Venue.UniswapV4, true);
        nvault.setTokens(s);
        ethSellNative = nvault.grantPositions(ps)[0];
        vm.stopPrank();

        int24 t = nvault.oracleTick(ethSellNative);
        pm.setTick(t);
        lo = -_floorTo(-(int256(t) + 1 + int256(uint256(MIN_OFF))), SPACING);
        hi = lo + 100;
        vm.deal(address(nvault), 10 ether);
    }

    function _openNative(uint256 amount) internal returns (uint256 id, uint256 expected) {
        vm.prank(operator);
        id = nvault.openPosition(ethSellNative, lo, hi, amount, block.timestamp);
        IFrogPositions.Position memory p = nvault.getPosition(id);
        expected = PositionMath.oneSidedDeposit(lo, hi, p.liquidity, true);
    }

    function test_native_depositWithoutStrayEthIsExact() public {
        uint256 before = address(nvault).balance;
        (uint256 id, uint256 expected) = _openNative(1 ether);
        assertEq(before - address(nvault).balance, expected);
        assertEq(nvault.getPosition(id).amountIn, expected);
        assertApproxEqAbs(nvault.getPosition(id).valueUsdE6, 3_000e6, 1);
    }

    function test_native_strayEthLowersMeasuredSpendButChargesComputed() public {
        vm.deal(address(pm), 0.3 ether);
        uint256 before = address(nvault).balance;
        (uint256 id, uint256 expected) = _openNative(1 ether);
        assertEq(before - address(nvault).balance, expected - 0.3 ether);
        assertEq(nvault.getPosition(id).amountIn, expected);
        assertEq(nvault.getPositionGrant(ethSellNative).spentUsdE6, nvault.getPosition(id).valueUsdE6);
        assertApproxEqAbs(nvault.getPosition(id).valueUsdE6, 3_000e6, 1);
    }

    function test_native_depositThatNetsAGainCountsAsZeroSpentAndChargesComputed() public {
        vm.deal(address(pm), 2 ether);
        uint256 before = address(nvault).balance;
        (uint256 id, uint256 expected) = _openNative(1 ether);
        // The vault ends with more ETH than it started with; no underflow, and the budget still pays for the order.
        assertEq(address(nvault).balance, before + 2 ether - expected);
        IFrogPositions.Position memory p = nvault.getPosition(id);
        assertEq(p.amountIn, expected);
        assertApproxEqAbs(p.valueUsdE6, 3_000e6, 1);
        assertEq(nvault.getPositionGrant(ethSellNative).spentUsdE6, p.valueUsdE6);
    }

    function test_native_closeReturnsEthToVault() public {
        (uint256 id, uint256 expected) = _openNative(1 ether);
        uint256 before = address(nvault).balance;
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(IFrogPositions.NotUnwindable.selector, id));
        nvault.unwind(id);
        vm.prank(operator);
        nvault.closePosition(id, block.timestamp);
        assertApproxEqAbs(address(nvault).balance - before, expected, 1);
        assertEq(address(keeper).balance, 0);
    }
}
