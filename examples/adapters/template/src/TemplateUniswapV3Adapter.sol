// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ISwapAdapter} from "./ISwapAdapter.sol";

/// @notice Uniswap SwapRouter02 exact-input interface. It has no deadline field; the vault enforces deadlines.
interface ISwapRouter02 {
    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    function exactInput(ExactInputParams calldata params) external payable returns (uint256 amountOut);
}

/// @title TemplateUniswapV3Adapter
/// @notice A minimal Frog Farm swap adapter to copy. Exact-input swaps through one Uniswap v3 SwapRouter02.
/// @dev Route encoding "uniswap-v3-path": a packed v3 path, tokenIn | fee (uint24) | token | ... | tokenOut.
///
/// The rules every Frog Farm adapter follows, and where this one follows them:
///   1. Pay msg.sender only. The vault passes itself as `recipient`; anything else reverts.
///   2. Pull exactly `amountIn` and check that exactly `amountIn` arrived, so fee-on-transfer input is refused.
///   3. Refund input the venue did not use, measured from this contract's own balance.
///   4. Validate the route: well formed, starting at `tokenIn` and ending at `tokenOut`.
///   5. Reset the router approval to 0 after the swap. Keep no approvals and no balances.
///   6. No owner, no set* functions, no pause, no upgrade, no proxy, no DELEGATECALL, no SELFDESTRUCT. The only
///      state is an immutable router, so anyone calling it can only spend and receive their own tokens.
contract TemplateUniswapV3Adapter is ISwapAdapter {
    using SafeERC20 for IERC20;

    uint256 private constant ADDR_SIZE = 20;
    uint256 private constant HOP_SIZE = 23; // fee, 3 bytes, then the next token, 20 bytes

    ISwapRouter02 public immutable router;

    error ZeroAddress();
    error RecipientNotCaller();
    error InvalidPath();
    error PathTokenMismatch();
    error InputNotReceived(uint256 received, uint256 amountIn);

    constructor(ISwapRouter02 router_) {
        if (address(router_) == address(0)) revert ZeroAddress();
        router = router_;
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

        // Rule 4: the route must be a whole number of hops and its ends must be the vault's tokens.
        if (route.length < ADDR_SIZE + HOP_SIZE || (route.length - ADDR_SIZE) % HOP_SIZE != 0) revert InvalidPath();
        if (address(bytes20(route[:ADDR_SIZE])) != tokenIn) revert PathTokenMismatch();
        if (address(bytes20(route[route.length - ADDR_SIZE:])) != tokenOut) revert PathTokenMismatch();

        // Rule 2: pull exactly amountIn. Only the balance above what this contract already held belongs to this
        // swap, so stray dust someone sent here is never spent or paid out.
        uint256 balanceBefore = IERC20(tokenIn).balanceOf(address(this));
        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        uint256 received = IERC20(tokenIn).balanceOf(address(this)) - balanceBefore;
        if (received != amountIn) revert InputNotReceived(received, amountIn);

        // Rule 5: approve the router for this swap only, then reset to 0.
        IERC20(tokenIn).forceApprove(address(router), amountIn);
        amountOut = router.exactInput(
            ISwapRouter02.ExactInputParams({
                path: route,
                recipient: msg.sender,
                amountIn: amountIn,
                amountOutMinimum: minAmountOut
            })
        );
        IERC20(tokenIn).forceApprove(address(router), 0);

        // Rule 3: a v3 swap that reaches a price limit uses less than amountIn. Return the rest to the caller,
        // which charges only what it actually spent.
        uint256 balanceAfter = IERC20(tokenIn).balanceOf(address(this));
        if (balanceAfter > balanceBefore) IERC20(tokenIn).safeTransfer(msg.sender, balanceAfter - balanceBefore);
    }
}
