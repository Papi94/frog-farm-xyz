// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {FrogVaultV2} from "../../src/FrogVaultV2.sol";
import {IFrogPositions} from "../../src/interfaces/IFrogPositions.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockAggregator} from "../mocks/MockAggregator.sol";
import {MockNPM} from "../mocks/v3/MockNPM.sol";
import {MockV3Pool} from "../mocks/v3/MockV3Pool.sol";
import {PositionsBase} from "./PositionsBase.sol";

/// @notice Drives random operator, owner, keeper, swapper and attacker actions against a FrogVaultV2.
contract PositionsHandler is Test {
    FrogVaultV2 internal vault;
    MockNPM internal npm;
    MockV3Pool[2] internal pools;
    MockAggregator[3] internal feeds;
    int256[3] internal feedPrices;
    MockAggregator internal sequencerFeed;
    address internal owner;
    address internal operator;
    address internal keeper;
    address internal attacker;
    uint256[4] internal grants;
    IERC20[3] internal tokens;

    // Ghost state
    mapping(uint256 grantId => uint256) public ghostSpent;
    mapping(uint256 grantId => uint256) public ghostOpen;
    mapping(uint256 grantId => bool) public ghostRevoked;
    bool public ghostOpenAfterRevoke;
    bool public ghostProceedsShort;
    bool public ghostAttackerWon;
    uint256 public opens;
    uint256 public closes;

    struct Setup {
        FrogVaultV2 vault;
        MockNPM npm;
        MockV3Pool wethPool;
        MockV3Pool btcPool;
        MockAggregator ethFeed;
        MockAggregator usdcFeed;
        MockAggregator btcFeed;
        MockAggregator sequencerFeed;
        address owner;
        address operator;
        address keeper;
        address attacker;
        uint256[4] grants;
        IERC20[3] tokens;
    }

    constructor(Setup memory s) {
        vault = s.vault;
        npm = s.npm;
        pools = [s.wethPool, s.btcPool];
        feeds = [s.ethFeed, s.usdcFeed, s.btcFeed];
        feedPrices = [int256(3_000e8), int256(1e8), int256(60_000e8)];
        sequencerFeed = s.sequencerFeed;
        owner = s.owner;
        operator = s.operator;
        keeper = s.keeper;
        attacker = s.attacker;
        grants = s.grants;
        tokens = s.tokens;
    }

    function _grant(uint256 seed) internal view returns (uint256) {
        return grants[seed % 4];
    }

    function _pool(uint256 grantId) internal view returns (MockV3Pool) {
        return grantId == grants[0] || grantId == grants[1] ? pools[0] : pools[1];
    }

    function _openId(uint256 seed) internal view returns (uint256 id, bool ok) {
        uint256[] memory ids = vault.openPositionIds();
        if (ids.length == 0) return (0, false);
        return (ids[seed % ids.length], true);
    }

    function _floorTo(int256 x, int256 s) internal pure returns (int24) {
        int256 q = x / s;
        if (x % s != 0 && x < 0) q -= 1;
        return int24(q * s);
    }

    // ------------------------------------------------------------------
    // Actions
    // ------------------------------------------------------------------

    function open(uint256 grantSeed, uint256 offSeed, uint256 widthSeed, uint256 amountSeed) external {
        uint256 g = _grant(grantSeed);
        (int24 lo, int24 hi, bool ok) = _bandFor(g, offSeed, widthSeed);
        if (!ok) return;
        uint256 bal = _depositToken(g).balanceOf(address(vault));
        if (bal < 2) return;
        uint256 amount = bound(amountSeed, 1, bal / 4 + 1);

        vm.prank(operator);
        try vault.openPosition(g, lo, hi, amount, block.timestamp) returns (uint256 id) {
            ++opens;
            if (ghostRevoked[g]) ghostOpenAfterRevoke = true;
            uint256 value = vault.getPosition(id).valueUsdE6;
            ghostSpent[g] += value;
            ghostOpen[g] += value;
        } catch {}
    }

    /// @dev A band on the grant's side, with a near edge 0-300 ticks from the oracle and a width of 10-200 ticks.
    /// Some of these break the grant's rules on purpose.
    function _bandFor(uint256 g, uint256 offSeed, uint256 widthSeed)
        internal
        view
        returns (int24 lo, int24 hi, bool ok)
    {
        IFrogPositions.PositionGrantView memory v = vault.getPositionGrant(g);
        int24 t;
        try vault.oracleTick(g) returns (int24 tick) {
            t = tick;
        } catch {
            return (0, 0, false);
        }
        int24 width = int24(int256(bound(widthSeed, 1, 20))) * 10;
        int24 off = int24(int256(bound(offSeed, 0, 300)));
        if ((v.side == IFrogPositions.Side.Buy) == (v.asset == v.pool.token0)) {
            hi = _floorTo(int256(t) - off, 10);
            lo = hi - width;
        } else {
            lo = -_floorTo(-(int256(t) + 1 + off), 10);
            hi = lo + width;
        }
        ok = true;
    }

    function _depositToken(uint256 g) internal view returns (IERC20) {
        IFrogPositions.PositionGrantView memory v = vault.getPositionGrant(g);
        bool depositIs0 = (v.side == IFrogPositions.Side.Sell) == (v.asset == v.pool.token0);
        return IERC20(depositIs0 ? v.pool.token0 : v.pool.token1);
    }

    function swap(uint256 poolSeed, int256 deltaSeed) external {
        MockV3Pool pool = pools[poolSeed % 2];
        int256 delta = bound(deltaSeed, -800, 800);
        pool.setTick(int24(int256(pool.tick()) + delta));
    }

    function fees(uint256 idSeed, uint64 f0, uint64 f1) external {
        (uint256 id, bool ok) = _openId(idSeed);
        if (!ok) return;
        npm.accrueFees(vault.getPosition(id).tokenId, uint128(f0 % 1e15), uint128(f1 % 1e6));
    }

    function close(uint256 idSeed, uint256 who) external {
        (uint256 id, bool ok) = _openId(idSeed);
        if (!ok) return;
        address caller = who % 2 == 0 ? operator : owner;
        _measuredExit(id, caller, abi.encodeCall(vault.closePosition, (id, block.timestamp)));
    }

    function closeCrossed(uint256 idSeed) external {
        (uint256 id, bool ok) = _openId(idSeed);
        if (!ok) return;
        _measuredExit(id, keeper, abi.encodeCall(vault.closeCrossed, (id)));
    }

    function unwind(uint256 idSeed) external {
        (uint256 id, bool ok) = _openId(idSeed);
        if (!ok) return;
        _measuredExit(id, keeper, abi.encodeCall(vault.unwind, (id)));
    }

    function collect(uint256 idSeed) external {
        (uint256 id, bool ok) = _openId(idSeed);
        if (!ok) return;
        vm.prank(operator);
        vault.collectFees(id);
    }

    function revoke(uint256 grantSeed) external {
        uint256 g = _grant(grantSeed);
        uint256[] memory ids = new uint256[](1);
        ids[0] = g;
        vm.prank(owner);
        vault.revoke(ids);
        ghostRevoked[g] = true;
    }

    function warp(uint256 secondsSeed, bool refresh) external {
        vm.warp(block.timestamp + bound(secondsSeed, 1, 2 days));
        if (refresh) {
            for (uint256 i; i < 3; ++i) {
                feeds[i].set(feedPrices[i], block.timestamp);
            }
        }
    }

    function attack(uint256 idSeed, uint256 kind) external {
        (uint256 id, bool ok) = _openId(idSeed);
        if (!ok) return;
        uint256 tokenId = vault.getPosition(id).tokenId;
        vm.startPrank(attacker);
        bool success;
        uint256 k = kind % 4;
        if (k == 0) {
            (success,) = address(vault).call(abi.encodeCall(vault.closePosition, (id, block.timestamp)));
        } else if (k == 1) {
            (success,) = address(vault).call(abi.encodeCall(vault.collectFees, (id)));
        } else if (k == 2) {
            (success,) = address(npm)
                .call(
                    abi.encodeWithSignature("transferFrom(address,address,uint256)", address(vault), attacker, tokenId)
                );
        } else {
            (success,) = address(npm).call(abi.encodeWithSignature("approve(address,uint256)", attacker, tokenId));
        }
        vm.stopPrank();
        if (success) ghostAttackerWon = true;
    }

    /// @dev Runs an exit and checks P9: the vault receives at least the principal shown before the call.
    function _measuredExit(uint256 id, address caller, bytes memory data) internal {
        (, uint256 p0, uint256 p1, uint256 f0, uint256 f1) = vault.positionStatus(id);
        IFrogPositions.Position memory p = vault.getPosition(id);
        IFrogPositions.PositionGrantView memory v = vault.getPositionGrant(p.grantId);
        uint256 b0 = IERC20(v.pool.token0).balanceOf(address(vault));
        uint256 b1 = IERC20(v.pool.token1).balanceOf(address(vault));
        vm.prank(caller);
        (bool success,) = address(vault).call(data);
        if (!success) return;
        ++closes;
        ghostOpen[p.grantId] -= p.valueUsdE6;
        if (
            IERC20(v.pool.token0).balanceOf(address(vault)) - b0 < p0 + f0
                || IERC20(v.pool.token1).balanceOf(address(vault)) - b1 < p1 + f1
        ) ghostProceedsShort = true;
    }

    function grantIds() external view returns (uint256[4] memory) {
        return grants;
    }

    function tokenList() external view returns (IERC20[3] memory) {
        return tokens;
    }
}

/// @notice Invariants P1, P2, P6, P8, P9 and the attacker part of P14 over random action sequences.
contract FrogVaultV2InvariantTest is PositionsBase {
    PositionsHandler internal handler;

    function setUp() public override {
        super.setUp();
        handler = new PositionsHandler(
            PositionsHandler.Setup({
                vault: vault,
                npm: npm,
                wethPool: wethPool,
                btcPool: btcPool,
                ethFeed: ethFeed,
                usdcFeed: usdcFeed,
                btcFeed: btcFeed,
                sequencerFeed: sequencerFeed,
                owner: owner,
                operator: operator,
                keeper: keeper,
                attacker: attacker,
                grants: [ethBuy, ethSell, btcBuy, btcSell],
                tokens: [IERC20(WETH_ADDR), IERC20(USDC_ADDR), IERC20(BTC_ADDR)]
            })
        );
        targetContract(address(handler));
    }

    /// P6: budget, open notional and count match the opens and closes the handler saw, and stay within the grant.
    function invariant_limitsAndAccounting() public view {
        uint256[4] memory gs = handler.grantIds();
        for (uint256 i; i < 4; ++i) {
            IFrogPositions.PositionGrantView memory g = vault.getPositionGrant(gs[i]);
            assertEq(g.spentUsdE6, handler.ghostSpent(gs[i]));
            assertEq(g.openUsdE6, handler.ghostOpen(gs[i]));
            assertLe(g.openUsdE6, g.maxOpenUsdE6);
            assertLe(g.spentUsdE6, g.totalBudgetUsdE6);
            assertLe(g.openCount, g.maxOpenPositions);
            assertLe(g.opensInWindow, g.maxOpensPerWindow);
        }
    }

    /// P1: every open position's NFT is held by the vault with no approval.
    function invariant_custody() public view {
        uint256[] memory ids = vault.openPositionIds();
        for (uint256 i; i < ids.length; ++i) {
            uint256 tokenId = vault.getPosition(ids[i]).tokenId;
            assertEq(npm.ownerOf(tokenId), address(vault));
            assertEq(npm.getApproved(tokenId), address(0));
        }
    }

    /// P2: no allowance from the vault to the position manager outlives a call.
    function invariant_noAllowanceResidue() public view {
        IERC20[3] memory ts = handler.tokenList();
        for (uint256 i; i < 3; ++i) {
            assertEq(ts[i].allowance(address(vault), address(npm)), 0);
        }
    }

    /// P8, P9 and the attacker part of P14.
    function invariant_revocationProceedsAndAttacker() public view {
        assertFalse(handler.ghostOpenAfterRevoke());
        assertFalse(handler.ghostProceedsShort());
        assertFalse(handler.ghostAttackerWon());
        assertEq(weth.balanceOf(attacker) + usdc.balanceOf(attacker) + btc.balanceOf(attacker), 0);
    }
}
