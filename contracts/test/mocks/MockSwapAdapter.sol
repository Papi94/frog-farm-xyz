// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ISwapAdapter} from "../../src/interfaces/ISwapAdapter.sol";
import {FrogVault} from "../../src/FrogVault.sol";
import {MockERC20} from "./MockERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @notice Fills swaps at a fixed rate by minting the output token. Modes simulate misbehaving adapters.
contract MockSwapAdapter is ISwapAdapter {
    enum Mode {
        Honest,
        IgnoreMinOut,
        Redirect,
        PullExtra,
        PartialFill,
        Reenter
    }

    Mode public mode;
    /// @dev Output per input unit, scaled by 1e18, in raw token units.
    uint256 public rateWad;
    address public redirectTo;
    bytes public reenterCall;

    function setRate(uint256 rateWad_) external {
        rateWad = rateWad_;
    }

    function setMode(Mode mode_) external {
        mode = mode_;
    }

    function setRedirect(address to) external {
        redirectTo = to;
    }

    function setReenterCall(bytes calldata data) external {
        reenterCall = data;
    }

    function swap(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        address recipient,
        bytes calldata
    ) external returns (uint256 amountOut) {
        uint256 pull = amountIn;
        if (mode == Mode.PullExtra) pull = amountIn + 1;
        if (mode == Mode.PartialFill) pull = amountIn / 2;
        // Also accepts tokens whose transferFrom returns nothing.
        SafeERC20.safeTransferFrom(IERC20(tokenIn), msg.sender, address(this), pull);

        if (mode == Mode.Reenter) {
            (bool ok, bytes memory err) = msg.sender.call(reenterCall);
            if (!ok) {
                assembly {
                    revert(add(err, 32), mload(err))
                }
            }
        }

        amountOut = pull * rateWad / 1e18;
        if (mode != Mode.IgnoreMinOut && amountOut < minAmountOut) revert("slippage");
        address to = mode == Mode.Redirect ? redirectTo : recipient;
        MockERC20(tokenOut).mint(to, amountOut);
    }
}
