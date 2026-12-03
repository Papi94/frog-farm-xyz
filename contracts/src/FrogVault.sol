// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ISwapAdapter} from "./interfaces/ISwapAdapter.sol";
import {PriceFloor} from "./libraries/PriceFloor.sol";

/// @title FrogVault
/// @notice User-owned vault that lets scoped operators (Farmhands) swap through owner-approved adapters.
/// @dev The owner controls withdrawals, adapters, grants and revocation. An operator can only call `execute` for its
/// own active grants. Every execution is checked here against the grant, an oracle price floor that the operator
/// cannot influence, and the vault's own balance changes.
contract FrogVault is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint16 public constant MAX_SLIPPAGE_BPS = 5_000;

    /// @notice Independent price bound for a grant. Both feeds quote their token in the same unit (USD).
    struct PriceBound {
        address feedIn;
        address feedOut;
        uint16 maxSlippageBps;
        uint32 maxStaleness;
    }

    struct GrantParams {
        address operator;
        address adapter;
        address tokenIn;
        address tokenOut;
        uint256 maxAmountPerTrade;
        uint256 totalBudget;
        uint64 expiry;
        PriceBound price;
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
        PriceBound price;
    }

    /// @notice L2 sequencer uptime feed checked before reading prices, or address(0) where none applies.
    address public immutable sequencerUptimeFeed;

    uint256 public nextGrantId = 1;
    mapping(uint256 grantId => Grant) internal _grants;
    mapping(uint256 grantId => mapping(bytes32 routeHash => bool)) public isRouteAllowed;
    mapping(address adapter => bool) public isAdapterEnabled;

    event AdapterSet(address indexed adapter, bool enabled);
    event GrantCreated(
        uint256 indexed grantId,
        address indexed operator,
        address indexed adapter,
        address tokenIn,
        address tokenOut,
        uint256 maxAmountPerTrade,
        uint256 totalBudget,
        uint64 expiry,
        PriceBound price,
        bytes32[] routeHashes
    );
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

    error ZeroAddress();
    error InvalidGrant();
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
    error OverSpent(uint256 spent, uint256 amountIn);
    error InsufficientOutput(uint256 received, uint256 minAmountOut);

    constructor(address owner_, address sequencerUptimeFeed_) Ownable(owner_) {
        sequencerUptimeFeed = sequencerUptimeFeed_;
    }

    // ---------------------------------------------------------------------
    // Owner controls
    // ---------------------------------------------------------------------

    function setAdapter(address adapter, bool enabled) external onlyOwner {
        if (adapter == address(0)) revert ZeroAddress();
        isAdapterEnabled[adapter] = enabled;
        emit AdapterSet(adapter, enabled);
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

    // ---------------------------------------------------------------------
    // Operator execution
    // ---------------------------------------------------------------------

    /// @notice Swaps `amountIn` of the grant's input token through its adapter. The effective minimum output is the
    /// larger of the operator's `minAmountOut` and the grant's oracle floor.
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

        bytes32 routeHash = keccak256(route);
        if (!isRouteAllowed[grantId][routeHash]) revert RouteNotAllowed(routeHash);

        uint256 floor = _priceFloor(g, amountIn);
        if (minAmountOut < floor) minAmountOut = floor;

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

    /// @notice The oracle minimum output for `amountIn` under a grant, as `execute` would enforce it now.
    function priceFloor(uint256 grantId, uint256 amountIn) external view returns (uint256) {
        Grant storage g = _grants[grantId];
        if (g.operator == address(0)) revert UnknownGrant(grantId);
        return _priceFloor(g, amountIn);
    }

    // ---------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------

    function _createGrant(GrantParams calldata p) internal returns (uint256 grantId) {
        if (
            p.operator == address(0) || p.adapter == address(0) || p.tokenIn == address(0) || p.tokenOut == address(0)
                || p.price.feedIn == address(0) || p.price.feedOut == address(0)
        ) revert ZeroAddress();
        if (
            p.tokenIn == p.tokenOut || p.maxAmountPerTrade == 0 || p.maxAmountPerTrade > p.totalBudget
                || p.expiry <= block.timestamp || p.price.maxSlippageBps > MAX_SLIPPAGE_BPS || p.price.maxStaleness == 0
                || p.routeHashes.length == 0
        ) revert InvalidGrant();
        if (!isAdapterEnabled[p.adapter]) revert AdapterDisabled(p.adapter);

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
            price: p.price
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
            p.price,
            p.routeHashes
        );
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

    function _priceFloor(Grant storage g, uint256 amountIn) internal view returns (uint256) {
        PriceFloor.checkSequencer(sequencerUptimeFeed);
        return PriceFloor.minAmountOut(
            g.price.feedIn,
            g.price.feedOut,
            amountIn,
            IERC20Metadata(g.tokenIn).decimals(),
            IERC20Metadata(g.tokenOut).decimals(),
            g.price.maxSlippageBps,
            g.price.maxStaleness
        );
    }
}
