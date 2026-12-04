// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {Multicall} from "@openzeppelin/contracts/utils/Multicall.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IAggregatorV3} from "./interfaces/IAggregatorV3.sol";
import {ISwapAdapter} from "./interfaces/ISwapAdapter.sol";
import {PriceFloor} from "./libraries/PriceFloor.sol";

/// @title FrogVault
/// @notice User-owned vault that lets scoped operators (Farmhands) swap through owner-approved adapters.
/// @dev The owner controls withdrawals, adapters, the token whitelist, grants, revocation, and arbitrary owner
/// execution. An operator can only call `execute` for its own active grants. Every execution is checked against the
/// grant, the owner's per-token price settings, and the vault's own balance changes. The owner can batch setup calls
/// with `multicall`.
///
/// Mainnet hardening (audit response): ownership cannot be renounced; a vault deployed with `requireOracle` (every
/// factory outside testnets) refuses the per-token oracle opt-out, so every swap has an on-chain price floor; spreads
/// and feed ages are capped; and a token settings change that weakens protection invalidates every existing grant that
/// uses the token, so it never silently loosens a grant the owner already approved.
contract FrogVault is Ownable2Step, ReentrancyGuard, Multicall {
    using SafeERC20 for IERC20;

    uint16 internal constant BPS = 10_000;
    /// @notice Upper bound for one token's spread. A swap's allowed spread is the sum for both tokens, so it is at
    /// most twice this: 10%.
    uint16 public constant MAX_TOKEN_SPREAD_BPS = 500;
    /// @notice Upper bound for a token's maximum feed age. Chainlink USD feeds have heartbeats of at most 24 hours.
    uint32 public constant MAX_STALENESS = 2 days;

    /// @notice Owner settings for one token.
    /// @param allowed Whether grants may use the token.
    /// @param oracleCheckDisabled Explicit owner opt-out: swaps involving this token get no oracle floor and rely only
    /// on the operator's non-zero minimum output. Unsafe for automated strategies; default Farmhands refuse it. Refused
    /// when the vault has `requireOracle`.
    /// @param feed Chainlink feed quoting the token in USD. Ignored when the oracle check is disabled.
    /// @param maxSpreadBps Maximum shortfall below the oracle value attributed to this token.
    /// @param maxStaleness Maximum feed age in seconds, at most MAX_STALENESS.
    struct TokenConfig {
        bool allowed;
        bool oracleCheckDisabled;
        address feed;
        uint16 maxSpreadBps;
        uint32 maxStaleness;
    }

    /// @dev Stored form of TokenConfig, in one slot. `firstValidGrantId` is the lowest grant id that may still use the
    /// token: raising it invalidates every older grant involving the token (see `setTokens`).
    struct TokenState {
        bool allowed;
        bool oracleCheckDisabled;
        address feed;
        uint16 maxSpreadBps;
        uint32 maxStaleness;
        uint32 firstValidGrantId;
    }

    struct TokenSetting {
        address token;
        TokenConfig config;
    }

    struct GrantParams {
        address operator;
        address adapter;
        address tokenIn;
        address tokenOut;
        uint256 maxAmountPerTrade;
        uint256 totalBudget;
        uint64 expiry;
        uint32 maxExecutionsPerWindow;
        uint32 windowSeconds;
        bytes32[] routeHashes;
    }

    struct Grant {
        address operator;
        address adapter;
        address tokenIn;
        address tokenOut;
        uint256 maxAmountPerTrade;
        uint256 totalBudget;
        uint256 spent;
        uint64 expiry;
        bool revoked;
        uint32 maxExecutionsPerWindow;
        uint32 windowSeconds;
        uint64 windowStart;
        uint32 executionsInWindow;
    }

    struct Call {
        address target;
        uint256 value;
        bytes data;
    }

    /// @notice L2 sequencer uptime feed checked before reading prices, or address(0) where none applies.
    address public immutable sequencerUptimeFeed;
    /// @notice True when the oracle check is mandatory: no token can be allowed with the oracle check disabled, so
    /// every grant and execution has the oracle price floor. Set by the factory for every chain except testnets.
    bool public immutable requireOracle;

    uint256 public nextGrantId = 1;
    mapping(uint256 grantId => Grant) internal _grants;
    mapping(uint256 grantId => mapping(bytes32 routeHash => bool)) public isRouteAllowed;
    mapping(address adapter => bool) public isAdapterEnabled;
    mapping(address token => TokenState) internal _tokens;

    event AdapterSet(address indexed adapter, bool enabled);
    event TokenSet(
        address indexed token,
        bool allowed,
        bool oracleCheckDisabled,
        address feed,
        uint16 maxSpreadBps,
        uint32 maxStaleness
    );
    /// @notice A `setTokens` change weakened `token`'s protection (disallowed it, turned its oracle check off, changed
    /// its feed, or raised its spread or feed age). Every grant using `token` with an id below `firstValidGrantId` is
    /// permanently invalidated and must be recreated under the new settings.
    event TokenProtectionWeakened(address indexed token, uint256 firstValidGrantId);
    event GrantCreated(
        uint256 indexed grantId,
        address indexed operator,
        address indexed adapter,
        address tokenIn,
        address tokenOut,
        uint256 maxAmountPerTrade,
        uint256 totalBudget,
        uint64 expiry,
        bytes32[] routeHashes
    );
    event GrantRateLimitSet(uint256 indexed grantId, uint32 maxExecutionsPerWindow, uint32 windowSeconds);
    event GrantRevoked(uint256 indexed grantId);
    event Executed(
        uint256 indexed grantId,
        address indexed operator,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 amountOut,
        uint256 minAmountOut,
        bytes32 routeHash
    );
    event Withdrawn(address indexed token, address indexed to, uint256 amount);
    event OwnerCallExecuted(address indexed target, uint256 value, bytes4 selector);

    error ZeroAddress();
    error InvalidGrant();
    error InvalidTokenConfig(address token);
    error TokenNotAllowed(address token);
    error UnknownGrant(uint256 grantId);
    error NotOperator();
    error GrantRevokedError(uint256 grantId);
    error GrantExpired(uint256 grantId);
    error DeadlinePassed();
    error AdapterDisabled(address adapter);
    error RouteNotAllowed(bytes32 routeHash);
    error ZeroAmount();
    error AmountAboveTradeLimit();
    error BudgetExceeded();
    error RateLimited(uint256 windowResetsAt);
    error MinOutputRequired();
    error OverSpent(uint256 spent, uint256 amountIn);
    error InsufficientOutput(uint256 received, uint256 minAmountOut);
    error RenounceDisabled();
    error OracleCheckRequired(address token);
    error GrantInvalidated(uint256 grantId);

    constructor(address owner_, address sequencerUptimeFeed_, bool requireOracle_) Ownable(owner_) {
        sequencerUptimeFeed = sequencerUptimeFeed_;
        requireOracle = requireOracle_;
    }

    /// @notice Accepts native currency so owner calls can receive it. Only `ownerExecute` can move it out.
    receive() external payable {}

    // ---------------------------------------------------------------------
    // Owner controls
    // ---------------------------------------------------------------------

    function setAdapter(address adapter, bool enabled) external onlyOwner {
        if (adapter == address(0)) revert ZeroAddress();
        isAdapterEnabled[adapter] = enabled;
        emit AdapterSet(adapter, enabled);
    }

    /// @notice Ownership cannot be renounced: an ownerless vault could never withdraw or revoke its grants.
    function renounceOwnership() public pure override {
        revert RenounceDisabled();
    }

    /// @notice Whitelists, reconfigures, or removes tokens. Changes apply to every later execution.
    /// @dev Tightening a token (lower spread or feed age, turning its oracle check on) applies to existing grants. A
    /// change that weakens it (disallowing it, turning its oracle check off, changing its feed, raising its spread or
    /// feed age) instead invalidates every existing grant that uses the token, and emits TokenProtectionWeakened. The
    /// owner recreates any grant still wanted, reviewing it under the new settings.
    function setTokens(TokenSetting[] calldata settings) external onlyOwner {
        for (uint256 i; i < settings.length; ++i) {
            address token = settings[i].token;
            TokenConfig calldata c = settings[i].config;
            if (token == address(0)) revert ZeroAddress();
            if (c.allowed) _validateTokenConfig(token, c);

            TokenState storage prev = _tokens[token];
            uint32 firstValid = prev.firstValidGrantId;
            if (_weakens(prev, c)) {
                uint256 next = nextGrantId;
                // Unreachable in practice: it would take 2^32 grants.
                if (next > type(uint32).max) revert InvalidTokenConfig(token);
                firstValid = uint32(next);
                emit TokenProtectionWeakened(token, next);
            }
            _tokens[token] = TokenState({
                allowed: c.allowed,
                oracleCheckDisabled: c.oracleCheckDisabled,
                feed: c.feed,
                maxSpreadBps: c.maxSpreadBps,
                maxStaleness: c.maxStaleness,
                firstValidGrantId: firstValid
            });
            emit TokenSet(token, c.allowed, c.oracleCheckDisabled, c.feed, c.maxSpreadBps, c.maxStaleness);
        }
    }

    /// @notice Creates several grants in one transaction.
    function grant(GrantParams[] calldata params) external onlyOwner returns (uint256[] memory grantIds) {
        grantIds = new uint256[](params.length);
        for (uint256 i; i < params.length; ++i) {
            grantIds[i] = _createGrant(params[i]);
        }
    }

    /// @notice Revokes grants. Takes effect for every later execution, including previously proposed actions.
    function revoke(uint256[] calldata grantIds) external onlyOwner {
        for (uint256 i; i < grantIds.length; ++i) {
            uint256 grantId = grantIds[i];
            Grant storage g = _grants[grantId];
            if (g.operator == address(0)) revert UnknownGrant(grantId);
            if (!g.revoked) {
                g.revoked = true;
                emit GrantRevoked(grantId);
            }
        }
    }

    function withdraw(address token, address to, uint256 amount) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        IERC20(token).safeTransfer(to, amount);
        emit Withdrawn(token, to, amount);
    }

    /// @notice Executes arbitrary calls from the vault. Owner only, so funds can never get stuck behind adapters or
    /// grants. Operators and agents cannot reach this function.
    function ownerExecute(Call[] calldata calls)
        external
        payable
        onlyOwner
        nonReentrant
        returns (bytes[] memory results)
    {
        results = new bytes[](calls.length);
        for (uint256 i; i < calls.length; ++i) {
            Call calldata c = calls[i];
            if (c.target == address(0)) revert ZeroAddress();
            if (c.data.length == 0) {
                // Plain native transfer, which may go to an account without code.
                Address.sendValue(payable(c.target), c.value);
            } else {
                // Calls with data require contract code at the target and bubble its revert reason.
                results[i] = Address.functionCallWithValue(c.target, c.data, c.value);
            }
            emit OwnerCallExecuted(c.target, c.value, c.data.length >= 4 ? bytes4(c.data[:4]) : bytes4(0));
        }
    }

    // ---------------------------------------------------------------------
    // Operator execution
    // ---------------------------------------------------------------------

    /// @notice Swaps `amountIn` of the grant's input token through its adapter. The effective minimum output is the
    /// larger of the operator's `minAmountOut` and the oracle floor from the owner's token settings.
    function execute(uint256 grantId, uint256 amountIn, uint256 minAmountOut, bytes calldata route, uint256 deadline)
        external
        nonReentrant
        returns (uint256 amountOut)
    {
        Grant storage g = _grants[grantId];
        if (g.operator == address(0)) revert UnknownGrant(grantId);
        if (msg.sender != g.operator) revert NotOperator();
        if (g.revoked) revert GrantRevokedError(grantId);
        if (_invalidated(grantId, g)) revert GrantInvalidated(grantId);
        if (block.timestamp > g.expiry) revert GrantExpired(grantId);
        if (block.timestamp > deadline) revert DeadlinePassed();
        if (!isAdapterEnabled[g.adapter]) revert AdapterDisabled(g.adapter);
        if (amountIn == 0) revert ZeroAmount();
        if (amountIn > g.maxAmountPerTrade) revert AmountAboveTradeLimit();
        // spent never exceeds totalBudget, so this cannot underflow, and unlike spent + amountIn it cannot overflow.
        if (amountIn > g.totalBudget - g.spent) revert BudgetExceeded();
        _consumeExecution(g);

        bytes32 routeHash = keccak256(route);
        if (!isRouteAllowed[grantId][routeHash]) revert RouteNotAllowed(routeHash);

        minAmountOut = _effectiveMinOut(g.tokenIn, g.tokenOut, amountIn, minAmountOut);

        g.spent += amountIn;
        uint256 spent;
        (spent, amountOut) = _swapAndVerify(g.adapter, g.tokenIn, g.tokenOut, amountIn, minAmountOut, route);
        // Count only what the swap actually consumed against the budget.
        g.spent -= amountIn - spent;

        emit Executed(grantId, msg.sender, g.tokenIn, g.tokenOut, spent, amountOut, minAmountOut, routeHash);
    }

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

    function getGrant(uint256 grantId) external view returns (Grant memory) {
        return _grants[grantId];
    }

    /// @notice Executions the operator can still make now, and when the current window ends (zero if none is open).
    function executionsRemaining(uint256 grantId) external view returns (uint256 remaining, uint256 windowResetsAt) {
        Grant storage g = _grants[grantId];
        if (g.operator == address(0)) revert UnknownGrant(grantId);
        uint256 windowEnd = uint256(g.windowStart) + g.windowSeconds;
        if (block.timestamp >= windowEnd) return (g.maxExecutionsPerWindow, 0);
        return (g.maxExecutionsPerWindow - g.executionsInWindow, windowEnd);
    }

    function getToken(address token) external view returns (TokenConfig memory) {
        TokenState storage s = _tokens[token];
        return TokenConfig({
            allowed: s.allowed,
            oracleCheckDisabled: s.oracleCheckDisabled,
            feed: s.feed,
            maxSpreadBps: s.maxSpreadBps,
            maxStaleness: s.maxStaleness
        });
    }

    /// @notice The lowest grant id that may still use `token`. Grants below it were invalidated by a settings change
    /// that weakened the token's protection.
    function tokenFirstValidGrantId(address token) external view returns (uint256) {
        return _tokens[token].firstValidGrantId;
    }

    /// @notice True when a later token settings change weakened the protection of either of the grant's tokens. An
    /// invalidated grant can never execute again, like a revoked one.
    function grantInvalidated(uint256 grantId) external view returns (bool) {
        Grant storage g = _grants[grantId];
        if (g.operator == address(0)) revert UnknownGrant(grantId);
        return _invalidated(grantId, g);
    }

    /// @notice The oracle component of the minimum output for `amountIn` under a grant, read at current prices.
    /// @dev `execute` enforces the larger of this floor, the operator's minimum, and one raw unit, so a floor that
    /// rounds to zero on a tiny trade still cannot accept an empty fill.
    /// @return oracleChecked False when either token has the oracle check disabled; `floor` is then zero.
    function priceFloor(uint256 grantId, uint256 amountIn) external view returns (bool oracleChecked, uint256 floor) {
        Grant storage g = _grants[grantId];
        if (g.operator == address(0)) revert UnknownGrant(grantId);
        return _priceFloor(g.tokenIn, g.tokenOut, amountIn);
    }

    // ---------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------

    function _createGrant(GrantParams calldata p) internal returns (uint256 grantId) {
        if (p.operator == address(0) || p.adapter == address(0) || p.tokenIn == address(0) || p.tokenOut == address(0))
        {
            revert ZeroAddress();
        }
        if (
            p.tokenIn == p.tokenOut || p.maxAmountPerTrade == 0 || p.maxAmountPerTrade > p.totalBudget
                || p.expiry <= block.timestamp || p.routeHashes.length == 0 || p.maxExecutionsPerWindow == 0
                || p.windowSeconds == 0
        ) revert InvalidGrant();
        if (!isAdapterEnabled[p.adapter]) revert AdapterDisabled(p.adapter);
        _checkGrantToken(p.tokenIn);
        _checkGrantToken(p.tokenOut);

        grantId = nextGrantId++;
        _grants[grantId] = Grant({
            operator: p.operator,
            adapter: p.adapter,
            tokenIn: p.tokenIn,
            tokenOut: p.tokenOut,
            maxAmountPerTrade: p.maxAmountPerTrade,
            totalBudget: p.totalBudget,
            spent: 0,
            expiry: p.expiry,
            revoked: false,
            maxExecutionsPerWindow: p.maxExecutionsPerWindow,
            windowSeconds: p.windowSeconds,
            windowStart: 0,
            executionsInWindow: 0
        });
        for (uint256 i; i < p.routeHashes.length; ++i) {
            isRouteAllowed[grantId][p.routeHashes[i]] = true;
        }

        emit GrantCreated(
            grantId,
            p.operator,
            p.adapter,
            p.tokenIn,
            p.tokenOut,
            p.maxAmountPerTrade,
            p.totalBudget,
            p.expiry,
            p.routeHashes
        );
        emit GrantRateLimitSet(grantId, p.maxExecutionsPerWindow, p.windowSeconds);
    }

    function _checkGrantToken(address token) internal view {
        TokenState storage s = _tokens[token];
        if (!s.allowed) revert TokenNotAllowed(token);
        // setTokens already refuses the opt-out under requireOracle; this keeps grant creation independent of that.
        if (requireOracle && s.oracleCheckDisabled) revert OracleCheckRequired(token);
    }

    /// @dev Bounds for an allowed token. An oracle-checked token needs a feed, a feed age in (0, MAX_STALENESS], a
    /// spread of at most MAX_TOKEN_SPREAD_BPS, and token and feed decimals the price math supports.
    function _validateTokenConfig(address token, TokenConfig calldata c) internal view {
        if (c.oracleCheckDisabled) {
            if (requireOracle) revert OracleCheckRequired(token);
            return;
        }
        if (
            c.feed == address(0) || c.maxStaleness == 0 || c.maxStaleness > MAX_STALENESS
                || c.maxSpreadBps > MAX_TOKEN_SPREAD_BPS
        ) revert InvalidTokenConfig(token);
        PriceFloor.checkTokenDecimals(token, IERC20Metadata(token).decimals());
        PriceFloor.checkFeedDecimals(c.feed, IAggregatorV3(c.feed).decimals());
    }

    /// @dev Whether replacing `prev` with `next` weakens the token's protection for grants created under `prev`.
    /// A token that was not allowed has no live grants: disallowing it already invalidated them.
    function _weakens(TokenState storage prev, TokenConfig calldata next) internal view returns (bool) {
        if (!prev.allowed) return false;
        if (!next.allowed) return true;
        if (prev.oracleCheckDisabled) return false;
        if (next.oracleCheckDisabled) return true;
        return next.feed != prev.feed || next.maxSpreadBps > prev.maxSpreadBps || next.maxStaleness > prev.maxStaleness;
    }

    function _invalidated(uint256 grantId, Grant storage g) internal view returns (bool) {
        return grantId < _tokens[g.tokenIn].firstValidGrantId || grantId < _tokens[g.tokenOut].firstValidGrantId;
    }

    /// @dev Counts one execution against the grant's fixed window. A window starts at the first execution after the
    /// previous one ends, so up to twice the limit can land around a window boundary. Reverted executions roll back
    /// and do not count.
    function _consumeExecution(Grant storage g) internal {
        if (block.timestamp >= uint256(g.windowStart) + g.windowSeconds) {
            g.windowStart = uint64(block.timestamp);
            g.executionsInWindow = 0;
        }
        if (g.executionsInWindow >= g.maxExecutionsPerWindow) {
            revert RateLimited(uint256(g.windowStart) + g.windowSeconds);
        }
        ++g.executionsInWindow;
    }

    function _swapAndVerify(
        address adapter,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        bytes calldata route
    ) internal returns (uint256 spent, uint256 amountOut) {
        uint256 inBefore = IERC20(tokenIn).balanceOf(address(this));
        uint256 outBefore = IERC20(tokenOut).balanceOf(address(this));

        IERC20(tokenIn).forceApprove(adapter, amountIn);
        ISwapAdapter(adapter).swap(tokenIn, tokenOut, amountIn, minAmountOut, address(this), route);
        IERC20(tokenIn).forceApprove(adapter, 0);

        uint256 inAfter = IERC20(tokenIn).balanceOf(address(this));
        spent = inBefore > inAfter ? inBefore - inAfter : 0;
        if (spent > amountIn) revert OverSpent(spent, amountIn);

        amountOut = IERC20(tokenOut).balanceOf(address(this)) - outBefore;
        if (amountOut < minAmountOut) revert InsufficientOutput(amountOut, minAmountOut);
    }

    /// @dev The larger of the operator's minimum and the oracle floor, and never less than one raw unit, so a floor
    /// that rounds down to zero on a tiny trade cannot accept an empty fill. Without an oracle check, the operator
    /// must still name a non-zero minimum.
    function _effectiveMinOut(address tokenIn, address tokenOut, uint256 amountIn, uint256 operatorMin)
        internal
        view
        returns (uint256)
    {
        (bool oracleChecked, uint256 floor) = _priceFloor(tokenIn, tokenOut, amountIn);
        if (!oracleChecked && operatorMin == 0) revert MinOutputRequired();
        uint256 minOut = operatorMin > floor ? operatorMin : floor;
        return minOut == 0 ? 1 : minOut;
    }

    function _priceFloor(address tokenIn, address tokenOut, uint256 amountIn)
        internal
        view
        returns (bool oracleChecked, uint256 floor)
    {
        TokenState storage cIn = _tokens[tokenIn];
        TokenState storage cOut = _tokens[tokenOut];
        if (!cIn.allowed) revert TokenNotAllowed(tokenIn);
        if (!cOut.allowed) revert TokenNotAllowed(tokenOut);
        if (cIn.oracleCheckDisabled || cOut.oracleCheckDisabled) {
            // Unreachable through setTokens under requireOracle; enforced here too so execution never runs unbounded.
            if (requireOracle) revert OracleCheckRequired(cIn.oracleCheckDisabled ? tokenIn : tokenOut);
            return (false, 0);
        }

        PriceFloor.checkSequencer(sequencerUptimeFeed);
        floor = PriceFloor.minAmountOut(
            PriceFloor.Side(tokenIn, IERC20Metadata(tokenIn).decimals(), cIn.feed, cIn.maxStaleness),
            PriceFloor.Side(tokenOut, IERC20Metadata(tokenOut).decimals(), cOut.feed, cOut.maxStaleness),
            amountIn,
            uint256(cIn.maxSpreadBps) + cOut.maxSpreadBps
        );
        return (true, floor);
    }
}
