// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Vendored from contracts/src/interfaces/ISwapAdapter.sol in Frog Farm, unchanged below this note. FrogVault calls
// exactly this function. Its selector, 0xb69cbf9f, is checked in test/AdapterHarness.t.sol. Do not edit it.

/// @notice Typed swap adapter called by a FrogVault.
/// @dev The vault approves exactly `amountIn` before the call and resets the approval afterwards. It verifies the
/// outcome from its own balances, so an adapter cannot widen a grant even if it misbehaves.
interface ISwapAdapter {
    /// @notice Pulls up to `amountIn` of `tokenIn` from the caller and delivers at least `minAmountOut` of `tokenOut`
    /// to `recipient`.
    /// @param route Adapter-specific route encoding. The vault only forwards routes whose hash the owner granted.
    function swap(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        address recipient,
        bytes calldata route
    ) external returns (uint256 amountOut);
}
