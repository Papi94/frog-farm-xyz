// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FrogVault} from "../FrogVault.sol";
import {IFrogPositions} from "../interfaces/IFrogPositions.sol";
import {IPositionDriver} from "../interfaces/IPositionDriver.sol";
import {PositionLogic} from "./PositionLogic.sol";

/// @title FrogPositions
/// @notice Range-order module for FrogVault v2. A position grant lets an operator post one-sided concentrated
/// liquidity in an owner-pinned pool, inside bands anchored to the Chainlink price.
/// @dev Custody: the vault owns every position NFT and is the only caller of the position managers. Venue code runs by
/// DELEGATECALL into driver contracts fixed at deployment. Nothing here approves, transfers or permits an NFT, and
/// the vault implements no EIP-1271 `isValidSignature`, so only `ownerExecute` can move a position out.
///
/// A position grant is recorded twice. A swap-grant record in `_grants` holds the operator, expiry, revocation flag
/// and opens-per-window limit, so `revoke`, `getGrant(id).operator` and `executionsRemaining` work unchanged. That
/// record has no adapter, so `execute` always reverts for it. The position terms and counters live in this module.
///
/// Exits never read the oracle. The operator and the owner can close at any time, anyone can close a fully crossed
/// order or unwind an eligible one, and every token goes back to the vault. The logic lives in the linked
/// `PositionLogic` library; this contract holds the storage, the entry points and access control.
abstract contract FrogPositions is FrogVault, IFrogPositions {
    /// @notice Token-config key for native ETH, which pools denote by `address(0)`. Whitelist native ETH under this
    /// address with an ETH/USD feed.
    address public constant NATIVE_CURRENCY = PositionLogic.NATIVE_CURRENCY;
    uint16 public constant MAX_OFFSET_BPS = PositionLogic.MAX_OFFSET_BPS;
    uint16 public constant MAX_WIDTH_BPS = PositionLogic.MAX_WIDTH_BPS;
    uint16 public constant MAX_POOL_DEVIATION_BPS = PositionLogic.MAX_POOL_DEVIATION_BPS;
    uint8 public constant MAX_OPEN_POSITIONS = PositionLogic.MAX_OPEN_POSITIONS;

    IPositionDriver public immutable v3Driver;
    IPositionDriver public immutable v4Driver;

    PositionLogic.Store internal _ps;

    constructor(address v3Driver_, address v4Driver_) {
        v3Driver = IPositionDriver(v3Driver_);
        v4Driver = IPositionDriver(v4Driver_);
    }

    // ---------------------------------------------------------------------
    // Owner controls
    // ---------------------------------------------------------------------

    /// @notice Enables or disables new orders on a venue. Disabling never blocks exits; it makes the venue's open
    /// orders unwindable by anyone.
    function setVenue(Venue venue, bool enabled) external onlyOwner {
        PositionLogic.driver(_env(), venue);
        _ps.venueEnabled[venue] = enabled;
        emit VenueSet(uint8(venue), enabled);
    }

    /// @notice Creates position grants. Ids come from the same counter as swap grants, and `revoke` covers both.
    function grantPositions(PositionGrantParams[] calldata params) external onlyOwner returns (uint256[] memory ids) {
        ids = new uint256[](params.length);
        PositionLogic.Env memory env = _env();
        for (uint256 i; i < params.length; ++i) {
            ids[i] = nextGrantId++;
            PositionLogic.createGrant(_ps, _grants, _tokens, env, ids[i], params[i]);
        }
    }

    /// @notice Closes every open position into the vault, reconciling any whose NFT the owner already moved out.
    function closeAllPositions(uint256 deadline) external onlyOwner nonReentrant {
        if (block.timestamp > deadline) revert DeadlinePassed();
        PositionLogic.closeAll(_ps, _env(), deadline);
    }

    // ---------------------------------------------------------------------
    // Operator: open
    // ---------------------------------------------------------------------

    /// @notice Posts `amountIn` of the grant's deposit token as one-sided liquidity in `[tickLower, tickUpper)`.
    /// @dev Buy grants deposit the quote token in a band below the oracle price; sell grants deposit the asset in a
    /// band above it. The band, the pool-to-oracle gap, the deposit, the caps and the rate window are all checked.
    function openPosition(uint256 grantId, int24 tickLower, int24 tickUpper, uint256 amountIn, uint256 deadline)
        external
        nonReentrant
        returns (uint256 positionId)
    {
        return PositionLogic.open(_ps, _grants, _tokens, _env(), grantId, tickLower, tickUpper, amountIn, deadline);
    }

    // ---------------------------------------------------------------------
    // Exits
    // ---------------------------------------------------------------------

    /// @notice Closes a position into the vault. The grant's operator or the owner, at any time and in any grant,
    /// venue, token or oracle state.
    function closePosition(uint256 positionId, uint256 deadline) external nonReentrant {
        if (block.timestamp > deadline) revert DeadlinePassed();
        CloseReason reason = _authorizeManager(positionId);
        PositionLogic.close(_ps, _env(), positionId, uint8(reason), deadline, false);
    }

    /// @notice Collects a position's fees into the vault. The grant's operator or the owner.
    function collectFees(uint256 positionId) external nonReentrant {
        _authorizeManager(positionId);
        PositionLogic.collect(_ps, _env(), positionId);
    }

    /// @notice Anyone: closes a fully crossed order, one that holds none of its deposit token, into the vault.
    function closeCrossed(uint256 positionId) external nonReentrant {
        PositionLogic.close(_ps, _env(), positionId, uint8(CloseReason.Crossed), block.timestamp, true);
    }

    /// @notice Anyone: unwinds an order into the vault once its grant is revoked or expired, it is older than the
    /// grant's maximum age, its venue is disabled, or one of its tokens is no longer whitelisted.
    function unwind(uint256 positionId) external nonReentrant {
        (bool eligible, CloseReason reason) = unwindable(positionId);
        if (!eligible) revert NotUnwindable(positionId);
        PositionLogic.close(_ps, _env(), positionId, uint8(reason), block.timestamp, false);
    }

    /// @notice Anyone: records a position whose NFT the owner moved out of the vault through `ownerExecute`.
    function reconcile(uint256 positionId) external nonReentrant {
        PositionLogic.reconcile(_ps, _env(), positionId);
    }

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

    function isVenueEnabled(Venue venue) external view returns (bool) {
        return _ps.venueEnabled[venue];
    }

    function nextPositionId() external view returns (uint256) {
        return _ps.positionCount + 1;
    }

    function grantKind(uint256 grantId) external view returns (GrantKind) {
        if (_ps.grants[grantId].terms.operator != address(0)) return GrantKind.Position;
        if (_grants[grantId].operator != address(0)) return GrantKind.Swap;
        return GrantKind.None;
    }

    /// @notice The operator of a swap or position grant, or `address(0)` for an unknown id.
    function grantOperator(uint256 grantId) external view returns (address) {
        return _grants[grantId].operator;
    }

    function getPositionGrant(uint256 grantId) external view returns (PositionGrantView memory v) {
        PositionLogic.PositionGrant storage pg = _ps.grants[grantId];
        PositionGrantParams storage t = pg.terms;
        if (t.operator == address(0)) revert UnknownPositionGrant(grantId);
        Grant storage g = _grants[grantId];
        v.operator = t.operator;
        v.pool = t.pool;
        v.asset = t.asset;
        v.side = t.side;
        v.maxOpenUsdE6 = t.maxOpenUsdE6;
        v.totalBudgetUsdE6 = t.totalBudgetUsdE6;
        v.expiry = t.expiry;
        v.maxOpensPerWindow = t.maxOpensPerWindow;
        v.windowSeconds = t.windowSeconds;
        v.maxOpenPositions = t.maxOpenPositions;
        v.minOffsetBps = t.minOffsetBps;
        v.maxOffsetBps = t.maxOffsetBps;
        v.maxWidthBps = t.maxWidthBps;
        v.maxPoolDeviationBps = t.maxPoolDeviationBps;
        v.maxPositionAge = t.maxPositionAge;
        v.spentUsdE6 = pg.spentUsdE6;
        v.openUsdE6 = pg.openUsdE6;
        v.openCount = pg.openCount;
        v.revoked = g.revoked;
        v.windowStart = g.windowStart;
        v.opensInWindow = g.executionsInWindow;
    }

    /// @notice The pinned pool's id: the pool address for v3, the `PoolId` for v4.
    function positionGrantPoolId(uint256 grantId) external view returns (bytes32) {
        return _ps.grants[grantId].poolId;
    }

    function getPosition(uint256 positionId) external view returns (Position memory) {
        return _ps.positions[positionId];
    }

    /// @notice Ids of all open positions, for keepers and the owner.
    function openPositionIds() external view returns (uint256[] memory) {
        return _ps.openIds;
    }

    /// @notice Live state of a position with its principal and uncollected fees at the current pool price, in raw
    /// token0 and token1 units. Reads no oracle.
    function positionStatus(uint256 positionId)
        external
        view
        returns (PositionStatus status, uint256 principal0, uint256 principal1, uint256 fees0, uint256 fees1)
    {
        return PositionLogic.status(_ps, _env(), positionId);
    }

    /// @notice Whether anyone may unwind a position now, and the reason that would be recorded.
    function unwindable(uint256 positionId) public view returns (bool eligible, CloseReason reason) {
        Position storage p = _ps.positions[positionId];
        if (p.state != PositionState.Open) return (false, CloseReason.Operator);
        Grant storage g = _grants[p.grantId];
        PositionGrantParams storage t = _ps.grants[p.grantId].terms;
        if (g.revoked) return (true, CloseReason.Revoked);
        if (block.timestamp > g.expiry) return (true, CloseReason.Expired);
        if (block.timestamp > uint256(p.openedAt) + t.maxPositionAge) return (true, CloseReason.Aged);
        if (!_ps.venueEnabled[p.venue]) return (true, CloseReason.VenueDisabled);
        if (
            !_tokens[PositionLogic.configKey(t.pool.token0)].allowed
                || !_tokens[PositionLogic.configKey(t.pool.token1)].allowed
        ) return (true, CloseReason.TokenDisallowed);
        return (false, CloseReason.Operator);
    }

    /// @notice The Chainlink-implied pool tick for a position grant's pool, rounded down. Reverts on a stale feed or a
    /// down sequencer, exactly as an open would.
    function oracleTick(uint256 grantId) external view returns (int24) {
        return PositionLogic.oracleTick(_ps, _tokens, _env(), grantId);
    }

    // ---------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------

    /// @dev The owner, or the grant's operator even after revocation or expiry, so a revoke never strands an order.
    function _authorizeManager(uint256 positionId) private view returns (CloseReason) {
        Position storage p = _ps.positions[positionId];
        if (p.state == PositionState.None) revert UnknownPosition(positionId);
        if (msg.sender == owner()) return CloseReason.Owner;
        if (msg.sender == _grants[p.grantId].operator) return CloseReason.Operator;
        revert NotAuthorized();
    }

    function _env() private view returns (PositionLogic.Env memory) {
        return PositionLogic.Env(sequencerUptimeFeed, address(v3Driver), address(v4Driver));
    }
}
