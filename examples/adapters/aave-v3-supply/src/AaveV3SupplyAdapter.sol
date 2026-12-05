// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ISwapAdapter} from "./ISwapAdapter.sol";

/// @notice The two Aave V3 Pool functions this adapter calls.
interface IAaveV3Pool {
    function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode) external;
    function withdraw(address asset, uint256 amount, address to) external returns (uint256);
}

/// @notice The Aave V3 aToken getters the constructor checks.
interface IAaveV3AToken {
    function UNDERLYING_ASSET_ADDRESS() external view returns (address);
    function POOL() external view returns (address);
}

/// @title AaveV3SupplyAdapter
/// @notice Lends a Frog Farm vault's cash on Aave V3, and takes it back, through the vault's ordinary swap path.
/// Supplying is modelled as a "swap" of the underlying (e.g. USDC) into its aToken, which the Pool mints straight to
/// the vault. Withdrawing is the reverse: aToken in, underlying paid straight to the vault. With both tokens priced by
/// the same Chainlink USD feed in the vault, the vault's oracle floor holds at 1:1 minus the owner's spread.
/// @dev One adapter serves one reserve of one Pool, fixed at deployment. Route encoding "aave-v3-supply":
/// `abi.encode(uint8 direction, address pool)`, exactly 64 bytes, where direction 1 is SUPPLY (underlying -> aToken)
/// and 2 is WITHDRAW (aToken -> underlying), and `pool` must be this adapter's Pool. The direction must match the
/// tokens the vault passes. So a grant's route hash pins both the action and the Pool.
///
/// The rules every Frog Farm adapter follows, and where this one follows them:
///   1. Pay msg.sender only. The vault passes itself as `recipient`; anything else reverts. Supplied aTokens are minted
///      `onBehalfOf` the caller and withdrawn underlying is sent `to` the caller.
///   2. Pull exactly `amountIn`. For the underlying, exactly `amountIn` must arrive. aTokens are rebasing and Aave rounds
///      transfers against the sender, so pulling `amountIn` aTokens can debit the caller `amountIn` + 1 or + 2 raw
///      units. The adapter measures the caller's debit and sends any excess straight back, so the caller never loses
///      more than `amountIn` and the vault's OverSpent check holds.
///   3. Refund input the venue did not use, measured from this contract's own balance.
///   4. Validate the route: exact length, a known direction that matches the tokens, and this adapter's Pool.
///   5. Reset the Pool approval to 0 after supplying. Keep no approvals and no balances (see the note on aToken dust).
///   6. No owner, no set* functions, no pause, no upgrade, no proxy, no DELEGATECALL, no SELFDESTRUCT. Pool, underlying
///      and aToken are immutable, so anyone calling it can only move their own tokens in and out of this one reserve.
///
/// aToken dust: a withdrawal redeems the adapter's whole aToken balance when it started the call empty, which is the
/// normal case, so nothing is left behind. If someone sends aTokens to the adapter, it redeems only what this call
/// pulled; a unit of rounding may then stay with the dust, which this adapter never pays out.
contract AaveV3SupplyAdapter is ISwapAdapter {
    using SafeERC20 for IERC20;

    uint8 public constant SUPPLY = 1;
    uint8 public constant WITHDRAW = 2;
    uint256 private constant ROUTE_LENGTH = 64;

    IAaveV3Pool public immutable pool;
    address public immutable underlying;
    address public immutable aToken;

    error ZeroAddress();
    error ATokenMismatch();
    error RecipientNotCaller();
    error InvalidRoute();
    error WrongPool(address pool);
    error TokenMismatch();
    error InputNotReceived(uint256 received, uint256 amountIn);
    error InsufficientOutput(uint256 amountOut, uint256 minAmountOut);

    constructor(IAaveV3Pool pool_, address underlying_, address aToken_) {
        if (address(pool_) == address(0) || underlying_ == address(0) || aToken_ == address(0)) revert ZeroAddress();
        // The aToken must belong to this Pool and this underlying, so a wrong constructor argument cannot pair the
        // vault's cash with some other token.
        if (
            IAaveV3AToken(aToken_).UNDERLYING_ASSET_ADDRESS() != underlying_
                || IAaveV3AToken(aToken_).POOL() != address(pool_)
        ) revert ATokenMismatch();
        pool = pool_;
        underlying = underlying_;
        aToken = aToken_;
    }

    /// @notice The route for `direction` in this adapter's encoding. The owner grants its keccak256 hash.
    function routeFor(uint8 direction) external view returns (bytes memory) {
        return abi.encode(direction, address(pool));
    }

    /// @inheritdoc ISwapAdapter
    function swap(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        address recipient,
        bytes calldata route
    ) external returns (uint256 amountOut) {
        // Rule 1: output goes back to the caller, the vault, and nowhere else.
        if (recipient != msg.sender) revert RecipientNotCaller();

        // Rule 4: exactly one ABI word each for the direction and the Pool, both checked.
        if (route.length != ROUTE_LENGTH) revert InvalidRoute();
        (uint256 direction, address routePool) = abi.decode(route, (uint256, address));
        if (routePool != address(pool)) revert WrongPool(routePool);

        if (direction == SUPPLY) {
            if (tokenIn != underlying || tokenOut != aToken) revert TokenMismatch();
            amountOut = _supply(amountIn);
        } else if (direction == WITHDRAW) {
            if (tokenIn != aToken || tokenOut != underlying) revert TokenMismatch();
            amountOut = _withdraw(amountIn);
        } else {
            revert InvalidRoute();
        }
        // The vault enforces its own floor from its balances; this gives a clear error first.
        if (amountOut < minAmountOut) revert InsufficientOutput(amountOut, minAmountOut);
    }

    /// @dev Underlying in, aTokens minted by the Pool directly to the caller. Returns the caller's aToken gain, which
    /// Aave may round one unit below `amountIn`.
    function _supply(uint256 amountIn) internal returns (uint256 amountOut) {
        // Rule 2: pull exactly amountIn; only the balance above what this contract already held is this call's.
        uint256 balanceBefore = IERC20(underlying).balanceOf(address(this));
        IERC20(underlying).safeTransferFrom(msg.sender, address(this), amountIn);
        uint256 received = IERC20(underlying).balanceOf(address(this)) - balanceBefore;
        if (received != amountIn) revert InputNotReceived(received, amountIn);

        uint256 aBefore = IERC20(aToken).balanceOf(msg.sender);
        // Rule 5: approve the Pool for this supply only, then reset to 0.
        IERC20(underlying).forceApprove(address(pool), amountIn);
        pool.supply(underlying, amountIn, msg.sender, 0);
        IERC20(underlying).forceApprove(address(pool), 0);
        amountOut = IERC20(aToken).balanceOf(msg.sender) - aBefore;

        // Rule 3: Aave takes the whole amount, but never strand anything the Pool left behind.
        uint256 balanceAfter = IERC20(underlying).balanceOf(address(this));
        if (balanceAfter > balanceBefore) IERC20(underlying).safeTransfer(msg.sender, balanceAfter - balanceBefore);
    }

    /// @dev aTokens in, underlying paid by the Pool directly to the caller.
    function _withdraw(uint256 amountIn) internal returns (uint256 amountOut) {
        uint256 callerBefore = IERC20(aToken).balanceOf(msg.sender);
        uint256 heldBefore = IERC20(aToken).balanceOf(address(this));

        // Rule 2: request exactly amountIn, which uses exactly the vault's approval. Aave rounds the scaled transfer
        // up, so the caller can lose a unit or two more; send that excess straight back.
        IERC20(aToken).safeTransferFrom(msg.sender, address(this), amountIn);
        uint256 callerAfter = IERC20(aToken).balanceOf(msg.sender);
        uint256 debited = callerBefore - callerAfter;
        if (debited > amountIn) IERC20(aToken).safeTransfer(msg.sender, debited - amountIn);

        uint256 held = IERC20(aToken).balanceOf(address(this));
        uint256 received = held > heldBefore ? held - heldBefore : 0;
        if (received == 0) revert InputNotReceived(0, amountIn);

        // Redeem the whole balance when the adapter started empty, so no rounding dust stays here. Otherwise redeem
        // only this call's aTokens, so stray dust is never paid out.
        amountOut = pool.withdraw(underlying, heldBefore == 0 ? type(uint256).max : received, msg.sender);
    }
}
