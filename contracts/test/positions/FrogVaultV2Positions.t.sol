// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {FrogVault} from "../../src/FrogVault.sol";
import {FrogVaultV2} from "../../src/FrogVaultV2.sol";
import {IFrogPositions} from "../../src/interfaces/IFrogPositions.sol";
import {PositionMath} from "../../src/libraries/PositionMath.sol";
import {PriceFloor} from "../../src/libraries/PriceFloor.sol";
import {UniswapV3PositionDriver} from "../../src/drivers/UniswapV3PositionDriver.sol";
import {MockV3Pool} from "../mocks/v3/MockV3Pool.sol";
import {PositionsBase} from "./PositionsBase.sol";

/// @notice Unit tests for FrogVaultV2 position grants, opens, exits and accounting against a mock v3 NPM.
contract FrogVaultV2PositionsTest is PositionsBase {
    // ------------------------------------------------------------------
    // Grant creation
    // ------------------------------------------------------------------

    function test_grant_recordsTermsAndSharedGrantRecord() public view {
        IFrogPositions.PositionGrantView memory g = vault.getPositionGrant(ethBuy);
        assertEq(g.operator, operator);
        assertEq(g.asset, WETH_ADDR);
        assertEq(uint8(g.side), uint8(IFrogPositions.Side.Buy));
        assertEq(g.pool.token0, WETH_ADDR);
        assertEq(g.pool.token1, USDC_ADDR);
        assertEq(g.maxOpenUsdE6, 10_000e6);
        assertEq(g.spentUsdE6, 0);
        assertFalse(g.revoked);

        assertEq(uint8(vault.grantKind(ethBuy)), uint8(IFrogPositions.GrantKind.Position));
        assertEq(uint8(vault.grantKind(999)), uint8(IFrogPositions.GrantKind.None));
        assertEq(vault.grantOperator(ethBuy), operator);
        // The shared swap-grant record makes the existing indexer and reporter check work unchanged.
        assertEq(vault.getGrant(ethBuy).operator, operator);
        assertEq(vault.getGrant(ethBuy).adapter, address(0));
        (uint256 remaining,) = vault.executionsRemaining(ethBuy);
        assertEq(remaining, 4);
        assertEq(vault.positionGrantPoolId(ethBuy), bytes32(uint256(uint160(address(wethPool)))));
        assertEq(vault.nextGrantId(), 5);
    }

    function test_grant_emitsPositionGrantCreatedWithStandardEncoding() public {
        IFrogPositions.PositionGrantParams memory p = _params(BTC_ADDR, IFrogPositions.Side.Sell);
        uint256 id = vault.nextGrantId();
        vm.expectEmit(address(vault));
        emit FrogVault.GrantRateLimitSet(id, p.maxOpensPerWindow, p.windowSeconds);
        vm.recordLogs();
        _grantOne(p);

        Vm.Log[] memory logs = vm.getRecordedLogs();
        Vm.Log memory log = logs[0];
        // The declared signature and indexed topics.
        assertEq(
            log.topics[0],
            keccak256(
                "PositionGrantCreated(uint256,address,uint8,bytes32,address,address,uint8,uint128,uint128,uint64,uint16,uint16,uint16,uint16,uint32,uint8)"
            )
        );
        assertEq(log.topics[0], IFrogPositions.PositionGrantCreated.selector);
        assertEq(uint256(log.topics[1]), id);
        assertEq(address(uint160(uint256(log.topics[2]))), operator);
        assertEq(log.topics[3], bytes32(uint256(uint160(address(btcPool)))));
        // Thirteen static fields, one 32-byte word each, in declaration order.
        assertEq(log.data.length, 13 * 32);
        _checkGrantWords(log.data, p);
    }

    function _word(bytes memory data, uint256 i) internal pure returns (uint256 w) {
        assembly {
            w := mload(add(add(data, 0x20), mul(i, 0x20)))
        }
    }

    function _checkGrantWords(bytes memory d, IFrogPositions.PositionGrantParams memory p) internal pure {
        assertEq(_word(d, 0), uint8(IFrogPositions.Venue.UniswapV3));
        assertEq(_word(d, 1), uint160(BTC_ADDR));
        assertEq(_word(d, 2), uint160(USDC_ADDR));
        assertEq(_word(d, 3), uint8(IFrogPositions.Side.Sell));
        assertEq(_word(d, 4), p.maxOpenUsdE6);
        assertEq(_word(d, 5), p.totalBudgetUsdE6);
        assertEq(_word(d, 6), p.expiry);
        assertEq(_word(d, 7), p.minOffsetBps);
        assertEq(_word(d, 8), p.maxOffsetBps);
        assertEq(_word(d, 9), p.maxWidthBps);
        assertEq(_word(d, 10), p.maxPoolDeviationBps);
        assertEq(_word(d, 11), p.maxPositionAge);
        assertEq(_word(d, 12), p.maxOpenPositions);
    }

    function test_grant_sharesIdCounterWithSwapGrants() public {
        assertEq(uint8(vault.grantKind(1)), uint8(IFrogPositions.GrantKind.Position));
        uint256 next = _grantOne(_params(WETH_ADDR, IFrogPositions.Side.Buy));
        assertEq(next, 5);
    }

    function test_grant_onlyOwner() public {
        IFrogPositions.PositionGrantParams[] memory ps = new IFrogPositions.PositionGrantParams[](1);
        ps[0] = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, operator));
        vault.grantPositions(ps);
    }

    function _expectGrantRevert(IFrogPositions.PositionGrantParams memory p, bytes memory err) internal {
        IFrogPositions.PositionGrantParams[] memory ps = new IFrogPositions.PositionGrantParams[](1);
        ps[0] = p;
        vm.prank(owner);
        vm.expectRevert(err);
        vault.grantPositions(ps);
    }

    function test_grant_rejectsInvalidTerms() public {
        bytes memory bad = abi.encodeWithSelector(IFrogPositions.InvalidPositionGrant.selector);
        IFrogPositions.PositionGrantParams memory p;

        p = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        p.expiry = uint64(block.timestamp);
        _expectGrantRevert(p, bad);
        p = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        p.maxOpensPerWindow = 0;
        _expectGrantRevert(p, bad);
        p = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        p.windowSeconds = 0;
        _expectGrantRevert(p, bad);
        p = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        p.maxOpenPositions = 0;
        _expectGrantRevert(p, bad);
        p = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        p.maxOpenPositions = 9;
        _expectGrantRevert(p, bad);
        p = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        p.maxPositionAge = 0;
        _expectGrantRevert(p, bad);
        p = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        p.maxOpenUsdE6 = 0;
        _expectGrantRevert(p, bad);
        p = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        p.maxOpenUsdE6 = p.totalBudgetUsdE6 + 1;
        _expectGrantRevert(p, bad);
        p = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        p.minOffsetBps = p.maxPoolDeviationBps - 1; // a band could be in range while the pool passes the gate
        _expectGrantRevert(p, bad);
        p = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        p.maxOffsetBps = p.minOffsetBps;
        _expectGrantRevert(p, bad);
        p = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        p.maxOffsetBps = 2_501;
        _expectGrantRevert(p, bad);
        p = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        p.maxWidthBps = 2_001;
        _expectGrantRevert(p, bad);
        p = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        p.maxPoolDeviationBps = 501;
        p.minOffsetBps = 501;
        p.maxOffsetBps = 1_000;
        _expectGrantRevert(p, bad);
        p = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        p.maxWidthBps = 5; // narrower than one tick spacing: no band could ever be valid
        _expectGrantRevert(p, bad);
        p = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        p.operator = address(0);
        _expectGrantRevert(p, abi.encodeWithSelector(FrogVault.ZeroAddress.selector));
    }

    function test_grant_rejectsBadPools() public {
        IFrogPositions.PositionGrantParams memory p;

        p = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        p.pool.hooks = address(0x1234);
        _expectGrantRevert(p, abi.encodeWithSelector(IFrogPositions.HooksNotAllowed.selector));

        p = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        p.pool.fee = 0x800000; // v4 dynamic-fee flag
        _expectGrantRevert(p, abi.encodeWithSelector(IFrogPositions.InvalidPool.selector));

        p = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        (p.pool.token0, p.pool.token1) = (p.pool.token1, p.pool.token0);
        _expectGrantRevert(p, abi.encodeWithSelector(IFrogPositions.InvalidPool.selector));

        p = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        p.asset = BTC_ADDR;
        _expectGrantRevert(p, abi.encodeWithSelector(IFrogPositions.InvalidPool.selector));

        p = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        p.pool.tickSpacing = 60; // not the 0.05% pool's spacing
        _expectGrantRevert(p, abi.encodeWithSelector(UniswapV3PositionDriver.UnsupportedPool.selector));

        p = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        p.pool.fee = 3000;
        p.pool.tickSpacing = 60; // no such pool
        _expectGrantRevert(p, abi.encodeWithSelector(UniswapV3PositionDriver.UnsupportedPool.selector));

        p = _params(WETH_ADDR, IFrogPositions.Side.Buy);
        p.pool.venue = IFrogPositions.Venue.UniswapV4; // this vault has no v4 driver
        _expectGrantRevert(p, abi.encodeWithSelector(IFrogPositions.VenueUnsupported.selector, uint8(1)));
    }

    function test_grant_requiresOracleCheckOnBothTokens() public {
        FrogVault.TokenConfig memory c = _cfg(address(ethFeed));
        c.oracleCheckDisabled = true;
        _setToken(WETH_ADDR, c);
        _expectGrantRevert(
            _params(WETH_ADDR, IFrogPositions.Side.Buy),
            abi.encodeWithSelector(IFrogPositions.OracleCheckRequired.selector, WETH_ADDR)
        );

        c.allowed = false;
        _setToken(WETH_ADDR, c);
        _expectGrantRevert(
            _params(WETH_ADDR, IFrogPositions.Side.Buy),
            abi.encodeWithSelector(FrogVault.TokenNotAllowed.selector, WETH_ADDR)
        );
    }

    function test_grant_requiresEnabledVenue() public {
        vm.prank(owner);
        vault.setVenue(IFrogPositions.Venue.UniswapV3, false);
        _expectGrantRevert(
            _params(WETH_ADDR, IFrogPositions.Side.Buy),
            abi.encodeWithSelector(IFrogPositions.VenueNotEnabled.selector, uint8(0))
        );
    }

    function test_setVenue_rejectsMissingDriverAndNonOwner() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(IFrogPositions.VenueUnsupported.selector, uint8(1)));
        vault.setVenue(IFrogPositions.Venue.UniswapV4, true);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, operator));
        vault.setVenue(IFrogPositions.Venue.UniswapV3, false);
    }

    function test_execute_alwaysRevertsForPositionGrant() public {
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.AdapterDisabled.selector, address(0)));
        vault.execute(ethBuy, 1e6, 1, "", block.timestamp);
    }

    // ------------------------------------------------------------------
    // Open
    // ------------------------------------------------------------------

    function _assertOpen(uint256 grantId) internal {
        uint256 amount = _defaultAmount(grantId);
        IERC20 dep = _depositToken(grantId);
        IERC20 other = _otherToken(grantId);
        uint256 depBefore = dep.balanceOf(address(vault));
        uint256 otherBefore = other.balanceOf(address(vault));
        (int24 lo, int24 hi) = _band(grantId, int24(uint24(MIN_OFF)), 100);
        int24 oTick = vault.oracleTick(grantId);

        vm.prank(operator);
        uint256 id = vault.openPosition(grantId, lo, hi, amount, block.timestamp);

        IFrogPositions.Position memory p = vault.getPosition(id);
        assertEq(uint8(p.state), uint8(IFrogPositions.PositionState.Open));
        assertEq(p.grantId, grantId);
        assertEq(p.tickLower, lo);
        assertEq(p.tickUpper, hi);
        assertGt(p.liquidity, 0);
        // One-sided placement (P3): the other token is untouched and the deposit is at most what was asked.
        assertEq(other.balanceOf(address(vault)), otherBefore);
        uint256 spent = depBefore - dep.balanceOf(address(vault));
        assertEq(p.amountIn, spent);
        assertLe(spent, amount);
        assertApproxEqAbs(spent, amount, amount / 1e6 + 2);
        // Custody (P1) and no allowance residue (P2).
        assertEq(npm.ownerOf(p.tokenId), address(vault));
        assertEq(npm.getApproved(p.tokenId), address(0));
        assertEq(dep.allowance(address(vault), address(npm)), 0);
        // Accounting.
        IFrogPositions.PositionGrantView memory g = vault.getPositionGrant(grantId);
        assertEq(g.spentUsdE6, p.valueUsdE6);
        assertEq(g.openUsdE6, p.valueUsdE6);
        assertEq(g.openCount, 1);
        assertGt(p.valueUsdE6, 0);
        (IFrogPositions.PositionStatus st,,,,) = vault.positionStatus(id);
        assertEq(uint8(st), uint8(IFrogPositions.PositionStatus.Resting));
        assertEq(vault.openPositionIds().length, 1);
        oTick; // read before the open for the event check in test_open_emitsEvent
    }

    function test_open_buyAssetToken0() public {
        _assertOpen(ethBuy);
    }

    function test_open_sellAssetToken0() public {
        _assertOpen(ethSell);
    }

    function test_open_buyAssetToken1() public {
        _assertOpen(btcBuy);
    }

    function test_open_sellAssetToken1() public {
        _assertOpen(btcSell);
    }

    function test_open_valuesDepositAtOracle() public {
        uint256 id = _open(ethBuy, 1_000e6);
        // USDC at $1: the value is the deposit itself, rounded up.
        IFrogPositions.Position memory p = vault.getPosition(id);
        assertEq(p.valueUsdE6, p.amountIn);
        uint256 id2 = _open(ethSell, 0.5e18);
        assertApproxEqAbs(vault.getPosition(id2).valueUsdE6, 1_500e6, 1);
    }

    function test_open_emitsEvent() public {
        (int24 lo, int24 hi) = _band(ethBuy, int24(uint24(MIN_OFF)), 100);
        int24 oTick = vault.oracleTick(ethBuy);
        vm.recordLogs();
        vm.prank(operator);
        uint256 id = vault.openPosition(ethBuy, lo, hi, 1_000e6, block.timestamp);
        IFrogPositions.Position memory p = vault.getPosition(id);
        bytes memory want = bytes.concat(
            abi.encode(p.tokenId, uint8(0), lo, hi, p.liquidity),
            abi.encode(USDC_ADDR, p.amountIn, p.valueUsdE6, oTick, oTick)
        );
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 sig = IFrogPositions.PositionOpened.selector;
        bool found;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] != sig) continue;
            found = true;
            assertEq(logs[i].emitter, address(vault));
            assertEq(uint256(logs[i].topics[1]), ethBuy);
            assertEq(uint256(logs[i].topics[2]), id);
            assertEq(address(uint160(uint256(logs[i].topics[3]))), operator);
            assertEq(logs[i].data, want);
        }
        assertTrue(found);
    }

    function test_open_bandRules_buyAssetToken0() public {
        _bandRules(ethBuy);
    }

    function test_open_bandRules_buyAssetToken1() public {
        _bandRules(btcBuy);
    }

    function test_open_bandRules_sellAssetToken0() public {
        _bandRules(ethSell);
    }

    function test_open_bandRules_sellAssetToken1() public {
        _bandRules(btcSell);
    }

    function _openExpect(uint256 grantId, int24 lo, int24 hi, bytes memory err) internal {
        uint256 amount = _defaultAmount(grantId);
        vm.prank(operator);
        vm.expectRevert(err);
        vault.openPosition(grantId, lo, hi, amount, block.timestamp);
    }

    /// @dev Each band violation reverts with its own error, for every side and orientation.
    function _bandRules(uint256 grantId) internal {
        int24 t = vault.oracleTick(grantId);
        bool below = (vault.getPositionGrant(grantId).side == IFrogPositions.Side.Buy) == _assetIsToken0(grantId);
        int24 lo;
        int24 hi;

        // Wrong side of the oracle: the mirror of a valid band.
        (lo, hi) = _band(grantId, int24(uint24(MIN_OFF)), 100);
        if (below) (lo, hi) = (_ceilTo(int256(t) + 100, SPACING), _ceilTo(int256(t) + 100, SPACING) + 100);
        else (lo, hi) = (_floorTo(int256(t) - 100, SPACING) - 100, _floorTo(int256(t) - 100, SPACING));
        _openExpect(grantId, lo, hi, abi.encodeWithSelector(PositionMath.BandWrongSide.selector));

        // Touching the oracle: the near edge sits on the oracle tick.
        if (below) (lo, hi) = (_ceilTo(int256(t) + 1, SPACING) - 60, _ceilTo(int256(t) + 1, SPACING));
        else (lo, hi) = (_floorTo(int256(t), SPACING), _floorTo(int256(t), SPACING) + 60);
        _openExpect(grantId, lo, hi, abi.encodeWithSelector(PositionMath.BandWrongSide.selector));

        // Inside the minimum offset.
        (lo, hi) = _band(grantId, int24(uint24(MIN_OFF)) - 20, 100);
        _openExpect(grantId, lo, hi, abi.encodeWithSelector(PositionMath.BandInsideMinOffset.selector));

        // Far edge beyond the maximum offset.
        (lo, hi) = _band(grantId, int24(uint24(MAX_OFF)) - 50, 100);
        _openExpect(grantId, lo, hi, abi.encodeWithSelector(PositionMath.BandBeyondMaxOffset.selector));

        // Too wide.
        (lo, hi) = _band(grantId, int24(uint24(MIN_OFF)), int24(uint24(MAX_WIDTH)) + 10);
        _openExpect(grantId, lo, hi, abi.encodeWithSelector(PositionMath.BandTooWide.selector));

        // Misaligned to tick spacing.
        (lo, hi) = _band(grantId, int24(uint24(MIN_OFF)), 100);
        if (below) lo += 5;
        else hi -= 5;
        _openExpect(grantId, lo, hi, abi.encodeWithSelector(PositionMath.TickNotAligned.selector));

        // Empty or inverted range.
        (lo, hi) = _band(grantId, int24(uint24(MIN_OFF)), 100);
        _openExpect(grantId, hi, lo, abi.encodeWithSelector(PositionMath.InvalidTickRange.selector));
        _openExpect(grantId, lo, lo, abi.encodeWithSelector(PositionMath.InvalidTickRange.selector));

        // The boundary itself is accepted: near edge exactly minOffset from the oracle when aligned.
        (lo, hi) = _band(grantId, int24(uint24(MIN_OFF)), int24(uint24(MAX_WIDTH)));
        uint256 amount = _defaultAmount(grantId);
        vm.prank(operator);
        vault.openPosition(grantId, lo, hi, amount, block.timestamp);
    }

    function test_open_rejectsPoolOffOracle() public {
        int24 t = vault.oracleTick(ethBuy);
        (int24 lo, int24 hi) = _band(ethBuy, int24(uint24(MIN_OFF)), 100);
        wethPool.setTick(t + int24(uint24(MAX_DEV)) + 1);
        _openExpect(ethBuy, lo, hi, abi.encodeWithSelector(IFrogPositions.PoolOracleDeviation.selector, t + 31, t));
        wethPool.setTick(t - int24(uint24(MAX_DEV)) - 1);
        _openExpect(ethBuy, lo, hi, abi.encodeWithSelector(IFrogPositions.PoolOracleDeviation.selector, t - 31, t));
        // At the limit the open goes through.
        wethPool.setTick(t - int24(uint24(MAX_DEV)));
        vm.prank(operator);
        vault.openPosition(ethBuy, lo, hi, 1_000e6, block.timestamp);
    }

    function test_open_manipulatedIntoBandReverts() public {
        (int24 lo, int24 hi) = _band(ethBuy, int24(uint24(MIN_OFF)), 100);
        // An attacker pushes the pool into (and through) the band right before the open.
        wethPool.setTick(lo + 50);
        int24 t = vault.oracleTick(ethBuy);
        _openExpect(ethBuy, lo, hi, abi.encodeWithSelector(IFrogPositions.PoolOracleDeviation.selector, lo + 50, t));
        wethPool.setTick(lo - 100);
        _openExpect(ethBuy, lo, hi, abi.encodeWithSelector(IFrogPositions.PoolOracleDeviation.selector, lo - 100, t));
    }

    function test_open_rejectsUnauthorizedAndInactive() public {
        (int24 lo, int24 hi) = _band(ethBuy, int24(uint24(MIN_OFF)), 100);

        vm.prank(attacker);
        vm.expectRevert(FrogVault.NotOperator.selector);
        vault.openPosition(ethBuy, lo, hi, 1_000e6, block.timestamp);

        vm.prank(owner);
        vm.expectRevert(FrogVault.NotOperator.selector);
        vault.openPosition(ethBuy, lo, hi, 1_000e6, block.timestamp);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(IFrogPositions.UnknownPositionGrant.selector, 99));
        vault.openPosition(99, lo, hi, 1_000e6, block.timestamp);

        vm.prank(operator);
        vm.expectRevert(FrogVault.ZeroAmount.selector);
        vault.openPosition(ethBuy, lo, hi, 0, block.timestamp);

        vm.prank(operator);
        vm.expectRevert(FrogVault.DeadlinePassed.selector);
        vault.openPosition(ethBuy, lo, hi, 1_000e6, block.timestamp - 1);

        vm.prank(owner);
        vault.setVenue(IFrogPositions.Venue.UniswapV3, false);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(IFrogPositions.VenueNotEnabled.selector, uint8(0)));
        vault.openPosition(ethBuy, lo, hi, 1_000e6, block.timestamp);
    }

    function test_open_rejectsExpiredGrant() public {
        vm.warp(block.timestamp + 30 days + 1);
        ethFeed.set(3_000e8, block.timestamp);
        usdcFeed.set(1e8, block.timestamp);
        (int24 lo, int24 hi) = _band(ethBuy, int24(uint24(MIN_OFF)), 100);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.GrantExpired.selector, ethBuy));
        vault.openPosition(ethBuy, lo, hi, 1_000e6, block.timestamp);
    }

    function test_open_rejectsAfterRevoke() public {
        uint256[] memory ids = new uint256[](1);
        ids[0] = ethBuy;
        vm.prank(owner);
        vault.revoke(ids);
        (int24 lo, int24 hi) = _band(ethBuy, int24(uint24(MIN_OFF)), 100);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.GrantRevokedError.selector, ethBuy));
        vault.openPosition(ethBuy, lo, hi, 1_000e6, block.timestamp);
    }

    function test_open_staleFeedOrSequencerDownReverts() public {
        (int24 lo, int24 hi) = _band(ethBuy, int24(uint24(MIN_OFF)), 100);
        vm.warp(block.timestamp + FEED_AGE + 1);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(PriceFloor.StalePrice.selector, address(ethFeed)));
        vault.openPosition(ethBuy, lo, hi, 1_000e6, block.timestamp);

        ethFeed.set(3_000e8, block.timestamp);
        usdcFeed.set(1e8, block.timestamp);
        sequencerFeed.set(1, block.timestamp - 2 hours);
        vm.prank(operator);
        vm.expectRevert(PriceFloor.SequencerDown.selector);
        vault.openPosition(ethBuy, lo, hi, 1_000e6, block.timestamp);
    }

    function test_open_oracleDisabledAfterGrantReverts() public {
        FrogVault.TokenConfig memory c = _cfg(address(usdcFeed));
        c.oracleCheckDisabled = true;
        _setToken(USDC_ADDR, c);
        (int24 lo, int24 hi) = (int24(-200_000), int24(-199_900));
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(IFrogPositions.OracleCheckRequired.selector, USDC_ADDR));
        vault.openPosition(ethBuy, lo, hi, 1_000e6, block.timestamp);
    }

    // ------------------------------------------------------------------
    // Limits
    // ------------------------------------------------------------------

    function test_limits_openCap() public {
        _open(ethBuy, 6_000e6);
        (int24 lo, int24 hi) = _band(ethBuy, int24(uint24(MIN_OFF)), 100);
        vm.prank(operator);
        vm.expectRevert(IFrogPositions.OpenCapExceeded.selector);
        vault.openPosition(ethBuy, lo, hi, 4_100e6, block.timestamp);
        _open(ethBuy, 3_900e6);
    }

    function test_limits_maxOpenPositions() public {
        _open(ethBuy, 1_000e6);
        _open(ethBuy, 1_000e6);
        (int24 lo, int24 hi) = _band(ethBuy, int24(uint24(MIN_OFF)), 100);
        vm.prank(operator);
        vm.expectRevert(IFrogPositions.TooManyOpenPositions.selector);
        vault.openPosition(ethBuy, lo, hi, 1_000e6, block.timestamp);
    }

    function test_limits_budgetNotRefundedOnClose() public {
        // Three opens of 9,900 and closes use 29,700 of the 30,000 budget; the fourth open fails even with nothing open.
        for (uint256 i; i < 3; ++i) {
            uint256 id = _open(ethBuy, 9_900e6);
            vm.prank(operator);
            vault.closePosition(id, block.timestamp);
        }
        IFrogPositions.PositionGrantView memory g = vault.getPositionGrant(ethBuy);
        assertEq(g.openUsdE6, 0);
        assertEq(g.openCount, 0);
        assertApproxEqAbs(g.spentUsdE6, 29_700e6, 3);
        (int24 lo, int24 hi) = _band(ethBuy, int24(uint24(MIN_OFF)), 100);
        vm.prank(operator);
        vm.expectRevert(IFrogPositions.PositionBudgetExceeded.selector);
        vault.openPosition(ethBuy, lo, hi, 400e6, block.timestamp);
    }

    function test_limits_rateWindowAndBoundaryBurst() public {
        for (uint256 i; i < 4; ++i) {
            uint256 id = _open(ethBuy, 100e6);
            vm.prank(operator);
            vault.closePosition(id, block.timestamp);
        }
        (int24 lo, int24 hi) = _band(ethBuy, int24(uint24(MIN_OFF)), 100);
        uint256 resetAt = block.timestamp + 6 hours;
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.RateLimited.selector, resetAt));
        vault.openPosition(ethBuy, lo, hi, 100e6, block.timestamp);
        (uint256 remaining, uint256 windowResetsAt) = vault.executionsRemaining(ethBuy);
        assertEq(remaining, 0);
        assertEq(windowResetsAt, resetAt);

        // Closes and collects are never rate-limited: open positions can still be closed (none here), and after the
        // window a new burst of four is allowed (the documented 2x burst around a window edge).
        vm.warp(resetAt);
        ethFeed.set(3_000e8, block.timestamp);
        usdcFeed.set(1e8, block.timestamp);
        _open(ethBuy, 100e6);
    }

    function test_limits_positionCallsDoNotTouchSwapGrants() public {
        FrogVault.Grant memory before = vault.getGrant(ethSell);
        uint256 id = _open(ethBuy, 1_000e6);
        vm.prank(operator);
        vault.closePosition(id, block.timestamp);
        FrogVault.Grant memory afterwards = vault.getGrant(ethSell);
        assertEq(afterwards.executionsInWindow, before.executionsInWindow);
        assertEq(vault.getPositionGrant(ethSell).spentUsdE6, 0);
    }

    // ------------------------------------------------------------------
    // Lifecycle and exits
    // ------------------------------------------------------------------

    function test_close_partialFillSeparatesFees() public {
        uint256 id = _open(ethBuy, 1_000e6);
        IFrogPositions.Position memory p = vault.getPosition(id);
        _intoBand(id);
        npm.accrueFees(p.tokenId, 0.001e18, 0.5e6);
        (IFrogPositions.PositionStatus st, uint256 a0, uint256 a1, uint256 f0, uint256 f1) = vault.positionStatus(id);
        assertEq(uint8(st), uint8(IFrogPositions.PositionStatus.InBand));
        assertGt(a0, 0);
        assertGt(a1, 0);
        assertEq(f0, 0.001e18);
        assertEq(f1, 0.5e6);

        uint256 wethBefore = weth.balanceOf(address(vault));
        uint256 usdcBefore = usdc.balanceOf(address(vault));
        vm.expectEmit(address(vault));
        emit IFrogPositions.FeesCollected(ethBuy, id, operator, 0.001e18, 0.5e6);
        vm.recordLogs();
        vm.prank(operator);
        vault.closePosition(id, block.timestamp);

        assertEq(weth.balanceOf(address(vault)) - wethBefore, a0 + 0.001e18);
        assertEq(usdc.balanceOf(address(vault)) - usdcBefore, a1 + 0.5e6);
        (uint16 fillBps, uint8 reason, uint256 assetOut, uint256 quoteOut) = _closedLog();
        assertEq(reason, uint8(IFrogPositions.CloseReason.Operator));
        assertEq(assetOut, a0);
        assertEq(quoteOut, a1);
        assertGt(fillBps, 0);
        assertLt(fillBps, 10_000);
        assertEq(fillBps, uint16((p.amountIn - a1) * 10_000 / p.amountIn));
        _assertReleased(id, ethBuy);
    }

    function _closedLog() internal returns (uint16 fillBps, uint8 reason, uint256 assetOut, uint256 quoteOut) {
        bytes32 sig = IFrogPositions.PositionClosed.selector;
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == sig) {
                int24 tick;
                (reason, assetOut, quoteOut, fillBps, tick) =
                    abi.decode(logs[i].data, (uint8, uint256, uint256, uint16, int24));
                return (fillBps, reason, assetOut, quoteOut);
            }
        }
        revert("no PositionClosed");
    }

    function _assertReleased(uint256 id, uint256 grantId) internal {
        IFrogPositions.Position memory p = vault.getPosition(id);
        assertEq(uint8(p.state), uint8(IFrogPositions.PositionState.Closed));
        assertEq(p.liquidity, 0);
        assertEq(vault.getPositionGrant(grantId).openUsdE6, 0);
        assertEq(vault.getPositionGrant(grantId).openCount, 0);
        assertEq(vault.openPositionIds().length, 0);
        vm.expectRevert();
        npm.ownerOf(p.tokenId);
    }

    function test_closeCrossed_byAnyoneBothOrientations() public {
        uint256[4] memory grants = [ethBuy, ethSell, btcBuy, btcSell];
        for (uint256 i; i < 4; ++i) {
            uint256 g = grants[i];
            uint256 id = _open(g, _defaultAmount(g));
            vm.prank(keeper);
            vm.expectRevert(abi.encodeWithSelector(IFrogPositions.NotCrossed.selector, id));
            vault.closeCrossed(id);

            _cross(id);
            (IFrogPositions.PositionStatus st,,,,) = vault.positionStatus(id);
            assertEq(uint8(st), uint8(IFrogPositions.PositionStatus.Crossed));
            IERC20 other = _otherToken(g);
            uint256 before = other.balanceOf(address(vault));
            vm.recordLogs();
            vm.prank(keeper);
            vault.closeCrossed(id);
            (uint16 fillBps, uint8 reason,,) = _closedLog();
            assertEq(fillBps, 10_000);
            assertEq(reason, uint8(IFrogPositions.CloseReason.Crossed));
            assertGt(other.balanceOf(address(vault)), before);
            assertEq(other.balanceOf(keeper), 0);
            _resetPrice(g);
        }
    }

    function test_unfill_returnsDepositPlusFees() public {
        uint256 id = _open(ethBuy, 1_000e6);
        IFrogPositions.Position memory p = vault.getPosition(id);
        _cross(id);
        _resetPrice(ethBuy); // re-crossed before anyone collected
        npm.accrueFees(p.tokenId, 0.0002e18, 0.3e6);
        uint256 usdcBefore = usdc.balanceOf(address(vault));
        vm.recordLogs();
        vm.prank(operator);
        vault.closePosition(id, block.timestamp);
        (uint16 fillBps,,, uint256 quoteOut) = _closedLog();
        assertEq(fillBps, 0);
        assertApproxEqAbs(quoteOut, p.amountIn, 1);
        assertApproxEqAbs(usdc.balanceOf(address(vault)) - usdcBefore, p.amountIn + 0.3e6, 1);
    }

    function test_collectFees_operatorAndOwnerOnly() public {
        uint256 id = _open(ethBuy, 1_000e6);
        IFrogPositions.Position memory p = vault.getPosition(id);
        npm.accrueFees(p.tokenId, 0, 1e6);

        vm.prank(attacker);
        vm.expectRevert(IFrogPositions.NotAuthorized.selector);
        vault.collectFees(id);

        uint256 before = usdc.balanceOf(address(vault));
        vm.prank(operator);
        vault.collectFees(id);
        assertEq(usdc.balanceOf(address(vault)) - before, 1e6);
        assertEq(vault.getPosition(id).liquidity, p.liquidity);

        npm.accrueFees(p.tokenId, 0, 2e6);
        vm.prank(owner);
        vault.collectFees(id);
        assertEq(usdc.balanceOf(address(vault)) - before, 3e6);
    }

    function test_close_rejectsStrangers() public {
        uint256 id = _open(ethBuy, 1_000e6);
        vm.prank(attacker);
        vm.expectRevert(IFrogPositions.NotAuthorized.selector);
        vault.closePosition(id, block.timestamp);
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(IFrogPositions.NotUnwindable.selector, id));
        vault.unwind(id);
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(IFrogPositions.UnknownPosition.selector, 77));
        vault.closePosition(77, block.timestamp);
    }

    function test_close_ownerRecordsOwnerReason() public {
        uint256 id = _open(btcBuy, 1_000e6);
        vm.recordLogs();
        vm.prank(owner);
        vault.closePosition(id, block.timestamp);
        (, uint8 reason,,) = _closedLog();
        assertEq(reason, uint8(IFrogPositions.CloseReason.Owner));
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(IFrogPositions.PositionNotOpen.selector, id));
        vault.closePosition(id, block.timestamp);
    }

    function test_unwind_afterAge() public {
        uint256 id = _open(ethBuy, 1_000e6);
        vm.warp(block.timestamp + MAX_AGE);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(IFrogPositions.NotUnwindable.selector, id));
        vault.unwind(id);
        vm.warp(block.timestamp + 1);
        (bool ok, IFrogPositions.CloseReason r) = vault.unwindable(id);
        assertTrue(ok);
        assertEq(uint8(r), uint8(IFrogPositions.CloseReason.Aged));
        vm.recordLogs();
        vm.prank(keeper);
        vault.unwind(id);
        (, uint8 reason,,) = _closedLog();
        assertEq(reason, uint8(IFrogPositions.CloseReason.Aged));
    }

    function test_unwind_afterExpiryRevokeVenueAndToken() public {
        uint256 a = _open(ethBuy, 1_000e6);
        uint256 b = _open(btcBuy, 1_000e6);
        uint256 c = _open(btcSell, 0.01e8);
        uint256 d = _open(ethSell, 0.1e18);

        uint256[] memory ids = new uint256[](1);
        ids[0] = ethBuy;
        vm.prank(owner);
        vault.revoke(ids);
        _unwindWith(a, IFrogPositions.CloseReason.Revoked);

        FrogVault.TokenConfig memory cfg = _cfg(address(btcFeed));
        cfg.allowed = false;
        _setToken(BTC_ADDR, cfg);
        _unwindWith(b, IFrogPositions.CloseReason.TokenDisallowed);

        vm.prank(owner);
        vault.setVenue(IFrogPositions.Venue.UniswapV3, false);
        _unwindWith(c, IFrogPositions.CloseReason.VenueDisabled);

        vm.warp(block.timestamp + 30 days + 1);
        _unwindWith(d, IFrogPositions.CloseReason.Expired);
    }

    function _unwindWith(uint256 id, IFrogPositions.CloseReason want) internal {
        vm.recordLogs();
        vm.prank(keeper);
        vault.unwind(id);
        (, uint8 reason,,) = _closedLog();
        assertEq(reason, uint8(want));
    }

    function test_revokeMidOrder_operatorAndAnyoneCanStillExit() public {
        uint256 a = _open(ethBuy, 1_000e6);
        uint256 b = _open(ethBuy, 1_000e6);
        uint256[] memory ids = new uint256[](1);
        ids[0] = ethBuy;
        vm.prank(owner);
        vault.revoke(ids);
        vm.prank(operator);
        vault.closePosition(a, block.timestamp);
        vm.prank(keeper);
        vault.unwind(b);
        assertEq(vault.getPositionGrant(ethBuy).openCount, 0);
    }

    function test_reconcile_afterOwnerTransfersNft() public {
        uint256 id = _open(ethBuy, 1_000e6);
        IFrogPositions.Position memory p = vault.getPosition(id);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(IFrogPositions.StillHeld.selector, id));
        vault.reconcile(id);

        FrogVault.Call[] memory calls = new FrogVault.Call[](1);
        calls[0] = FrogVault.Call(
            address(npm),
            0,
            abi.encodeWithSignature("transferFrom(address,address,uint256)", address(vault), owner, p.tokenId)
        );
        vm.prank(owner);
        vault.ownerExecute(calls);
        assertEq(npm.ownerOf(p.tokenId), owner);

        vm.recordLogs();
        vm.prank(keeper);
        vault.reconcile(id);
        (, uint8 reason, uint256 a, uint256 q) = _closedLog();
        assertEq(reason, uint8(IFrogPositions.CloseReason.RemovedByOwner));
        assertEq(a + q, 0);
        assertEq(uint8(vault.getPosition(id).state), uint8(IFrogPositions.PositionState.RemovedByOwner));
        assertEq(vault.getPositionGrant(ethBuy).openUsdE6, 0);
        (IFrogPositions.PositionStatus st,,,,) = vault.positionStatus(id);
        assertEq(uint8(st), uint8(IFrogPositions.PositionStatus.RemovedByOwner));
    }

    function test_closeAll_ownerClosesEverythingIncludingMovedNft() public {
        _open(ethBuy, 1_000e6);
        uint256 b = _open(ethSell, 0.2e18);
        _open(btcBuy, 500e6);
        uint256 d = _open(btcSell, 0.01e8);
        _cross(b);
        FrogVault.Call[] memory calls = new FrogVault.Call[](1);
        calls[0] = FrogVault.Call(
            address(npm),
            0,
            abi.encodeWithSignature(
                "transferFrom(address,address,uint256)", address(vault), owner, vault.getPosition(d).tokenId
            )
        );
        vm.prank(owner);
        vault.ownerExecute(calls);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, operator));
        vault.closeAllPositions(block.timestamp);

        vm.prank(owner);
        vault.closeAllPositions(block.timestamp);
        assertEq(vault.openPositionIds().length, 0);
        assertEq(uint8(vault.getPosition(d).state), uint8(IFrogPositions.PositionState.RemovedByOwner));
        assertEq(uint8(vault.getPosition(b).state), uint8(IFrogPositions.PositionState.Closed));
    }

    // ------------------------------------------------------------------
    // Exit liveness (P7): exits never read the oracle
    // ------------------------------------------------------------------

    function test_exitLiveness_staleFeedSequencerDownVenueOffTokenOff() public {
        uint256 a = _open(ethBuy, 1_000e6);
        uint256 b = _open(ethBuy, 1_000e6);
        uint256 c = _open(btcBuy, 1_000e6);
        _cross(c);

        // Every way the price inputs can fail at once.
        vm.warp(block.timestamp + 10 days);
        ethFeed.set(-1, 0);
        btcFeed.setRounds(5, 1);
        sequencerFeed.set(1, block.timestamp);
        vm.prank(owner);
        vault.setVenue(IFrogPositions.Venue.UniswapV3, false);
        FrogVault.TokenConfig memory cfg = _cfg(address(usdcFeed));
        cfg.allowed = false;
        _setToken(USDC_ADDR, cfg);

        vm.expectRevert();
        vault.oracleTick(ethBuy);

        vm.prank(operator);
        vault.closePosition(a, block.timestamp);
        vm.prank(owner);
        vault.closePosition(b, block.timestamp);
        vm.prank(keeper);
        vault.closeCrossed(c);
        assertEq(vault.openPositionIds().length, 0);
    }

    // ------------------------------------------------------------------
    // Factory
    // ------------------------------------------------------------------

    function test_factory_wiresDriversAndOwner() public view {
        assertEq(vault.owner(), owner);
        assertEq(address(vault.v3Driver()), address(driver));
        assertEq(address(vault.v4Driver()), address(0));
        assertEq(vault.sequencerUptimeFeed(), address(sequencerFeed));
        assertTrue(vault.isVenueEnabled(IFrogPositions.Venue.UniswapV3));
        assertFalse(vault.isVenueEnabled(IFrogPositions.Venue.UniswapV4));
    }
}

