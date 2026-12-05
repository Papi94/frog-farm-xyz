// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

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
    constructor() MockToken("FEE", 6) {}

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = value / 100;
            super._update(from, address(0), fee);
            value -= fee;
        }
        super._update(from, to, value);
    }
}

/// @notice An aToken with Aave V3.5 rounding, so the tests see what Base Sepolia does: balances are scaled by a
/// liquidity index (ray); balanceOf rounds down; mints round the scaled amount down; transfers and burns round it up.
/// So a transfer of X can debit the sender X + 1 or more and credit the recipient X or more, and a supply of X can
/// credit X - 1. Set `index` to model accrued interest.
contract MockAToken {
    using SafeERC20 for IERC20;

    uint256 internal constant RAY = 1e27;

    address public immutable POOL;
    address public immutable UNDERLYING_ASSET_ADDRESS;
    uint256 public index = RAY;
    mapping(address => uint256) public scaledBalanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(address pool_, address underlying_) {
        POOL = pool_;
        UNDERLYING_ASSET_ADDRESS = underlying_;
    }

    function setIndex(uint256 index_) external {
        index = index_;
    }

    function decimals() external pure returns (uint8) {
        return 6;
    }

    function balanceOf(address account) public view returns (uint256) {
        return Math.mulDiv(scaledBalanceOf[account], index, RAY);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _transfer(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "allowance");
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - amount;
        _transfer(from, to, amount);
        return true;
    }

    function _transfer(address from, address to, uint256 amount) internal {
        require(balanceOf(from) >= amount, "balance");
        uint256 scaled = Math.mulDiv(amount, RAY, index, Math.Rounding.Ceil);
        scaledBalanceOf[from] -= scaled;
        scaledBalanceOf[to] += scaled;
    }

    function mint(address to, uint256 amount) external {
        require(msg.sender == POOL, "pool");
        scaledBalanceOf[to] += Math.mulDiv(amount, RAY, index);
    }

    /// @dev Burns `amount` from `from`, or its whole scaled balance when `all`.
    function burn(address from, uint256 amount, bool all) external {
        require(msg.sender == POOL, "pool");
        uint256 scaled = all ? scaledBalanceOf[from] : Math.mulDiv(amount, RAY, index, Math.Rounding.Ceil);
        scaledBalanceOf[from] -= scaled;
    }
}

/// @notice An Aave V3 Pool stand-in for one reserve. It holds the underlying and mints and burns the aToken.
/// `supplyConsumeBps` lets a test make it take less than asked, to exercise the adapter's refund path.
contract MockAavePool {
    using SafeERC20 for IERC20;

    MockAToken public aToken;
    IERC20 public underlying;
    uint256 public supplyConsumeBps = 10_000;
    address public lastOnBehalfOf;
    address public lastTo;

    function init(IERC20 underlying_) external returns (MockAToken) {
        underlying = underlying_;
        aToken = new MockAToken(address(this), address(underlying_));
        return aToken;
    }

    function setSupplyConsumeBps(uint256 bps) external {
        supplyConsumeBps = bps;
    }

    function supply(address asset, uint256 amount, address onBehalfOf, uint16) external {
        require(asset == address(underlying), "asset");
        amount = amount * supplyConsumeBps / 10_000;
        underlying.safeTransferFrom(msg.sender, address(this), amount);
        aToken.mint(onBehalfOf, amount);
        lastOnBehalfOf = onBehalfOf;
    }

    function withdraw(address asset, uint256 amount, address to) external returns (uint256) {
        require(asset == address(underlying), "asset");
        uint256 balance = aToken.balanceOf(msg.sender);
        bool all = amount == type(uint256).max;
        if (all) amount = balance;
        require(amount <= balance, "NotEnoughAvailableUserBalance");
        aToken.burn(msg.sender, amount, all);
        underlying.safeTransfer(to, amount);
        lastTo = to;
        return amount;
    }
}
