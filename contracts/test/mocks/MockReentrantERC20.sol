// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {MockERC20} from "./MockERC20.sol";

/// @notice ERC20 with an ERC777-style transfer hook: on each armed transfer it calls `target` with `data` and records
/// whether the call succeeded and its revert data. It never reverts the transfer itself, so tests can inspect what
/// the reentrant call hit.
contract MockReentrantERC20 is MockERC20 {
    address public target;
    bytes public data;
    bool public armed;
    bool public attempted;
    bool public succeeded;
    bytes public revertData;

    constructor(string memory name_, string memory symbol_, uint8 decimals_) MockERC20(name_, symbol_, decimals_) {}

    function arm(address target_, bytes calldata data_) external {
        target = target_;
        data = data_;
        armed = true;
        attempted = false;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (armed && from != address(0) && to != address(0)) {
            armed = false;
            attempted = true;
            (succeeded, revertData) = target.call(data);
        }
    }
}
