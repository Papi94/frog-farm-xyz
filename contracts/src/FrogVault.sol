// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {Multicall} from "@openzeppelin/contracts/utils/Multicall.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ISwapAdapter} from "./interfaces/ISwapAdapter.sol";
import {PriceFloor} from "./libraries/PriceFloor.sol";

/// @title FrogVault
/// @notice User-owned vault that lets scoped operators (Farmhands) swap through owner-approved adapters.
/// @dev The owner controls withdrawals, adapters, the token whitelist, grants, revocation, and arbitrary owner
/// execution. An operator can only call `execute` for its own active grants. Every execution is checked against the
/// grant, the owner's per-token price settings, and the vault's own balance changes. The owner can batch setup calls
/// with `multicall`.
contract FrogVault is Ownable2Step, ReentrancyGuard, Multicall {
    using SafeERC20 for IERC20;

    uint16 internal constant BPS = 10_000;
    /// @notice Upper bound for one token's spread. A swap's allowed spread is the sum for both tokens.
    uint16 public constant MAX_TOKEN_SPREAD_BPS = 2_500;

    /// @notice Owner settings for one token.
    /// @param allowed Whether grants may use the token.
    /// @param oracleCheckDisabled Explicit owner opt-out: swaps involving this token get no oracle floor and rely only
    /// on the operator's non-zero minimum output. Unsafe for automated strategies; default Farmhands refuse it.
    /// @param feed Chainlink feed quoting the token in USD. Ignored when the oracle check is disabled.
    /// @param maxSpreadBps Maximum shortfall below the oracle value attributed to this token.
    /// @param maxStaleness Maximum feed age in seconds.
    struct TokenConfig {
        bool allowed;
        bool oracleCheckDisabled;
        address feed;
        uint16 maxSpreadBps;
        uint32 maxStaleness;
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

    uint256 public nextGrantId = 1;
    mapping(uint256 grantId => Grant) internal _grants;
    mapping(uint256 grantId => mapping(bytes32 routeHash => bool)) public isRouteAllowed;
    mapping(address adapter => bool) public isAdapterEnabled;
    mapping(address token => TokenConfig) internal _tokens;

    event AdapterSet(address indexed adapter, bool enabled);
    event TokenSet(
        address indexed token,
        bool allowed,
        bool oracleCheckDisabled,
        address feed,
        uint16 maxSpreadBps,
        uint32 maxStaleness
    );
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

    constructor(address owner_, address sequencerUptimeFeed_) Ownable(owner_) {
        sequencerUptimeFeed = sequencerUptimeFeed_;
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

    /// @notice Whitelists, reconfigures, or removes tokens. Changes apply to every later execution.
    function setTokens(TokenSetting[] calldata settings) external onlyOwner {
        for (uint256 i; i < settings.length; ++i) {
            address token = settings[i].token;
            TokenConfig calldata c = settings[i].config;
            if (token == address(0)) revert ZeroAddress();
            if (
                c.allowed && !c.oracleCheckDisabled
                    && (c.feed == address(0) || c.maxStaleness == 0 || c.maxSpreadBps > MAX_TOKEN_SPREAD_BPS)
            ) revert InvalidTokenConfig(token);
            _tokens[token] = c;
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
        if (block.timestamp > g.expiry) revert GrantExpired(grantId);
        if (block.timestamp > deadline) revert DeadlinePassed();
        if (!isAdapterEnabled[g.adapter]) revert AdapterDisabled(g.adapter);
        if (amountIn == 0) revert ZeroAmount();
        if (amountIn > g.maxAmountPerTrade) revert AmountAboveTradeLimit();
        if (g.spent + amountIn > g.totalBudget) revert BudgetExceeded();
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
        return _tokens[token];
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
        if (!_tokens[p.tokenIn].allowed) revert TokenNotAllowed(p.tokenIn);
        if (!_tokens[p.tokenOut].allowed) revert TokenNotAllowed(p.tokenOut);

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
        TokenConfig storage cIn = _tokens[tokenIn];
        TokenConfig storage cOut = _tokens[tokenOut];
        if (!cIn.allowed) revert TokenNotAllowed(tokenIn);
        if (!cOut.allowed) revert TokenNotAllowed(tokenOut);
        if (cIn.oracleCheckDisabled || cOut.oracleCheckDisabled) return (false, 0);

        PriceFloor.checkSequencer(sequencerUptimeFeed);
        floor = PriceFloor.minAmountOut(
            PriceFloor.Side(cIn.feed, cIn.maxStaleness, IERC20Metadata(tokenIn).decimals()),
            PriceFloor.Side(cOut.feed, cOut.maxStaleness, IERC20Metadata(tokenOut).decimals()),
            amountIn,
            cIn.maxSpreadBps + cOut.maxSpreadBps
        );
        return (true, floor);
    }
}
