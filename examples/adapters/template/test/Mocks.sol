// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ISwapRouter02} from "../src/TemplateUniswapV3Adapter.sol";

contract MockToken is ERC20 {
    uint8 private immutable _decimals;

    constructor(string memory symbol_, uint8 decimals_) ERC20(symbol_, symbol_) {
        _decimals = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _decimals;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @notice Burns 1% of every transfer, so an adapter receives less than it pulled.
contract MockFeeToken is MockToken {
    constructor() MockToken("FEE", 18) {}

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = value / 100;
            super._update(from, address(0), fee);
            value -= fee;
        }
        super._update(from, to, value);
    }
}

/// @notice SwapRouter02 stand-in that runs offline. It reads the first and last token of the path, takes
/// `consumeBps` of amountIn from the caller, as a v3 swap that hits its price limit takes less, and mints
/// `rateNum / rateDen` tokenOut per unit taken to the recipient. Like the real router, it reverts below the minimum.
contract MockSwapRouter02 {
    using SafeERC20 for IERC20;

    uint256 public consumeBps = 10_000;
    uint256 public rateNum = 2;
    uint256 public rateDen = 1;
    address public lastRecipient;

    function setConsumeBps(uint256 bps) external {
        consumeBps = bps;
    }

    function setRate(uint256 num, uint256 den) external {
        (rateNum, rateDen) = (num, den);
    }

    function exactInput(ISwapRouter02.ExactInputParams calldata p) external payable returns (uint256 amountOut) {
        address tokenIn = address(bytes20(p.path[:20]));
        address tokenOut = address(bytes20(p.path[p.path.length - 20:]));
        uint256 used = p.amountIn * consumeBps / 10_000;
        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), used);
        amountOut = used * rateNum / rateDen;
        require(amountOut >= p.amountOutMinimum, "Too little received");
        lastRecipient = p.recipient;
        MockToken(tokenOut).mint(p.recipient, amountOut);
    }
}
