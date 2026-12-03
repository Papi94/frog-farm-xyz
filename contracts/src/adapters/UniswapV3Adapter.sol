// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ISwapAdapter} from "../interfaces/ISwapAdapter.sol";

/// @notice Uniswap SwapRouter02 exact-input interface (no deadline field; the vault enforces deadlines).
interface ISwapRouter02 {
    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    function exactInput(ExactInputParams calldata params) external payable returns (uint256 amountOut);
}

/// @title UniswapV3Adapter
/// @notice Exact-input swaps through a configured Uniswap v3 SwapRouter02.
/// @dev `route` is a packed v3 path: tokenIn | fee (uint24) | token | ... | tokenOut. The adapter checks that the path
/// starts at `tokenIn` and ends at `tokenOut`, sends output only back to the caller, and keeps no approvals or
/// balances. It holds no state besides the router, so any caller can only spend and receive its own tokens.
contract UniswapV3Adapter is ISwapAdapter {
    using SafeERC20 for IERC20;

    uint256 private constant ADDR_SIZE = 20;
    uint256 private constant HOP_SIZE = 23; // fee (3 bytes) + next token (20 bytes)

    ISwapRouter02 public immutable router;

    error InvalidPath();
    error RecipientNotCaller();
    error PathTokenMismatch();

    constructor(ISwapRouter02 router_) {
        router = router_;
    }

    function swap(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        address recipient,
        bytes calldata route
    ) external returns (uint256 amountOut) {
        if (recipient != msg.sender) revert RecipientNotCaller();
        if (route.length < ADDR_SIZE + HOP_SIZE || (route.length - ADDR_SIZE) % HOP_SIZE != 0) revert InvalidPath();
        if (address(bytes20(route[:ADDR_SIZE])) != tokenIn) revert PathTokenMismatch();
        if (address(bytes20(route[route.length - ADDR_SIZE:])) != tokenOut) revert PathTokenMismatch();

        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        IERC20(tokenIn).forceApprove(address(router), amountIn);
        amountOut = router.exactInput(
            ISwapRouter02.ExactInputParams({
                path: route,
                recipient: recipient,
                amountIn: amountIn,
                amountOutMinimum: minAmountOut
            })
        );
        IERC20(tokenIn).forceApprove(address(router), 0);
    }
}
