// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

/// @title TestnetFaucet
/// @notice DEMO / TESTNET ONLY. NEVER DEPLOY ON A MAINNET. Hands out fixed amounts of two pre-minted, valueless demo
/// tokens (tUSDC and tWBTC on Hedera testnet) so a visitor can try Frog Farm without asking anyone for test funds.
/// Each address may claim once per `COOLDOWN`. The caller pays its own gas.
/// @dev The constructor reverts on any chain other than Hedera testnet (296) and Base Sepolia (84532). The faucet
/// holds tokens minted to it by their owner; it cannot mint. `claim` follows checks-effects-interactions: it records
/// the claim and emits before the two token transfers, which are its only state-changing external calls. Both tokens
/// are fixed at deployment and are expected to be plain ERC20s such as `DemoToken`. The owner can change the claim
/// amounts, pause claims, and sweep any token balance. Anyone can claim from many addresses; that is accepted for
/// valueless test tokens, and the owner can pause or sweep if the faucet is drained.
contract TestnetFaucet is Ownable, Pausable {
    using SafeERC20 for IERC20;

    uint256 public constant HEDERA_TESTNET_CHAIN_ID = 296;
    uint256 public constant BASE_SEPOLIA_CHAIN_ID = 84_532;
    /// @notice Minimum time between two claims by the same address.
    uint256 public constant COOLDOWN = 24 hours;

    /// @notice First faucet token (tUSDC on Hedera testnet).
    IERC20 public immutable tokenA;
    /// @notice Second faucet token (tWBTC on Hedera testnet).
    IERC20 public immutable tokenB;
    /// @notice Raw `tokenA` units sent per claim.
    uint256 public amountA;
    /// @notice Raw `tokenB` units sent per claim.
    uint256 public amountB;
    /// @notice Block timestamp of each address's last claim, or 0 if it never claimed.
    mapping(address account => uint256 timestamp) public lastClaim;

    event Claimed(address indexed account, uint256 amountA, uint256 amountB);
    event AmountsSet(uint256 amountA, uint256 amountB);
    event Swept(address indexed token, address indexed to, uint256 amount);

    error UnsupportedChain(uint256 chainId);
    error ZeroAddress();
    error SameToken();
    error ZeroAmounts();
    error ClaimTooSoon(uint256 nextClaimAt);
    error FaucetEmpty(address token, uint256 balance, uint256 amount);

    constructor(address owner_, IERC20 tokenA_, IERC20 tokenB_, uint256 amountA_, uint256 amountB_) Ownable(owner_) {
        if (block.chainid != HEDERA_TESTNET_CHAIN_ID && block.chainid != BASE_SEPOLIA_CHAIN_ID) {
            revert UnsupportedChain(block.chainid);
        }
        if (address(tokenA_) == address(0) || address(tokenB_) == address(0)) revert ZeroAddress();
        if (tokenA_ == tokenB_) revert SameToken();
        tokenA = tokenA_;
        tokenB = tokenB_;
        _setAmounts(amountA_, amountB_);
    }

    // ---------------------------------------------------------------------
    // Claims
    // ---------------------------------------------------------------------

    /// @notice Sends the caller `amountA` of `tokenA` and `amountB` of `tokenB`, at most once per `COOLDOWN`.
    /// @dev Reverts with `ClaimTooSoon` during the cooldown, `EnforcedPause` while paused, and `FaucetEmpty` when the
    /// faucet cannot pay a full claim of either token.
    function claim() external whenNotPaused {
        uint256 next = nextClaimAt(msg.sender);
        if (block.timestamp < next) revert ClaimTooSoon(next);
        uint256 a = amountA;
        uint256 b = amountB;
        _requireBalance(tokenA, a);
        _requireBalance(tokenB, b);

        lastClaim[msg.sender] = block.timestamp;
        emit Claimed(msg.sender, a, b);

        if (a != 0) tokenA.safeTransfer(msg.sender, a);
        if (b != 0) tokenB.safeTransfer(msg.sender, b);
    }

    /// @notice Earliest timestamp at which `account` may claim; 0 if it never claimed.
    function nextClaimAt(address account) public view returns (uint256) {
        uint256 last = lastClaim[account];
        return last == 0 ? 0 : last + COOLDOWN;
    }

    // ---------------------------------------------------------------------
    // Owner controls
    // ---------------------------------------------------------------------

    /// @notice Sets the per-claim amounts in raw token units. One may be zero; not both.
    function setAmounts(uint256 amountA_, uint256 amountB_) external onlyOwner {
        _setAmounts(amountA_, amountB_);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    /// @notice Sends `amount` of any token held by the faucet to `to`, for example the leftovers after the demo.
    function sweep(IERC20 token, address to, uint256 amount) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        emit Swept(address(token), to, amount);
        token.safeTransfer(to, amount);
    }

    // ---------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------

    function _setAmounts(uint256 amountA_, uint256 amountB_) internal {
        if (amountA_ == 0 && amountB_ == 0) revert ZeroAmounts();
        amountA = amountA_;
        amountB = amountB_;
        emit AmountsSet(amountA_, amountB_);
    }

    function _requireBalance(IERC20 token, uint256 amount) internal view {
        uint256 balance = token.balanceOf(address(this));
        if (balance < amount) revert FaucetEmpty(address(token), balance, amount);
    }
}
