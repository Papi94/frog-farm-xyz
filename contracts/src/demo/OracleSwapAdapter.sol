// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ISwapAdapter} from "../interfaces/ISwapAdapter.sol";
import {PriceFloor} from "../libraries/PriceFloor.sol";

/// @title OracleSwapAdapter
/// @notice DEMO / TESTNET ONLY. Fills swaps from its own token inventory at the Chainlink USD price less a configurable
/// spread. It exists because Hedera testnet has no BTC/ETH liquidity we control, so the vault's permission and
/// revocation flow can still execute real swaps there. It is not a market and must not be enabled in a production
/// vault.
/// @dev `route` must be exactly `abi.encodePacked(tokenIn, tokenOut)`, so a vault grant pins the pair through its route
/// hash. The adapter pulls exactly `amountIn` from the caller, sends output only back to the caller (`recipient` must
/// equal `msg.sender`, as for UniswapV3Adapter), and keeps no approvals. Anyone may trade against the inventory at oracle price less the spread; the owner funds the inventory and
/// can withdraw it. The spread must stay below the vault's oracle spread (sum of both tokens' settings) or the vault
/// will reject fills.
contract OracleSwapAdapter is ISwapAdapter, Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 internal constant BPS = 10_000;
    /// @notice Upper bound for the fill spread.
    uint16 public constant MAX_SPREAD_BPS = 1_000;

    struct FeedConfig {
        address feed;
        uint32 maxStaleness;
    }

    /// @notice L2 sequencer uptime feed checked before reading prices, or address(0) (Hedera, local chains).
    address public immutable sequencerUptimeFeed;
    /// @notice Discount applied to the oracle value of the input, in basis points.
    uint16 public spreadBps;
    mapping(address token => FeedConfig) public feeds;

    event FeedSet(address indexed token, address feed, uint32 maxStaleness);
    event SpreadSet(uint16 spreadBps);
    event Swapped(
        address indexed caller,
        address indexed recipient,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 amountOut
    );
    event InventoryWithdrawn(address indexed token, address indexed to, uint256 amount);

    error ZeroAddress();
    error ZeroAmount();
    error SameToken();
    error SpreadTooHigh(uint16 spreadBps);
    error InvalidMaxStaleness();
    error FeedNotSet(address token);
    error InvalidRoute();
    error RecipientNotCaller();
    error InsufficientOutput(uint256 amountOut, uint256 minAmountOut);
    error InsufficientInventory(uint256 available, uint256 amountOut);
    error InputShortfall(uint256 received, uint256 amountIn);
    error UnsupportedChain(uint256 chainId);

    /// @dev Demo only: deploys on Hedera testnet (296), Base Sepolia (84532), and a local chain (31337), never on a
    /// mainnet, since its owner controls the feeds, the spread, and the inventory.
    constructor(address owner_, address sequencerUptimeFeed_, uint16 spreadBps_) Ownable(owner_) {
        if (block.chainid != 296 && block.chainid != 84_532 && block.chainid != 31_337) {
            revert UnsupportedChain(block.chainid);
        }
        sequencerUptimeFeed = sequencerUptimeFeed_;
        _setSpread(spreadBps_);
    }

    // ---------------------------------------------------------------------
    // Owner controls
    // ---------------------------------------------------------------------

    /// @notice Sets the Chainlink USD feed for `token`. A zero feed removes the token.
    function setFeed(address token, address feed, uint32 maxStaleness) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        if (feed != address(0) && maxStaleness == 0) revert InvalidMaxStaleness();
        feeds[token] = FeedConfig(feed, maxStaleness);
        emit FeedSet(token, feed, maxStaleness);
    }

    function setSpread(uint16 spreadBps_) external onlyOwner {
        _setSpread(spreadBps_);
    }

    function withdrawInventory(address token, address to, uint256 amount) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        IERC20(token).safeTransfer(to, amount);
        emit InventoryWithdrawn(token, to, amount);
    }

    // ---------------------------------------------------------------------
    // Swaps
    // ---------------------------------------------------------------------

    /// @notice Output for `amountIn` at the current oracle prices less the spread, rounded down.
    function quote(address tokenIn, address tokenOut, uint256 amountIn) public view returns (uint256 amountOut) {
        if (tokenIn == tokenOut) revert SameToken();
        FeedConfig memory fIn = feeds[tokenIn];
        FeedConfig memory fOut = feeds[tokenOut];
        if (fIn.feed == address(0)) revert FeedNotSet(tokenIn);
        if (fOut.feed == address(0)) revert FeedNotSet(tokenOut);

        PriceFloor.checkSequencer(sequencerUptimeFeed);
        (uint256 priceIn, uint8 feedDecimalsIn) = PriceFloor.readPrice(fIn.feed, fIn.maxStaleness);
        (uint256 priceOut, uint8 feedDecimalsOut) = PriceFloor.readPrice(fOut.feed, fOut.maxStaleness);
        uint8 decimalsIn = IERC20Metadata(tokenIn).decimals();
        uint8 decimalsOut = IERC20Metadata(tokenOut).decimals();
        PriceFloor.checkTokenDecimals(tokenIn, decimalsIn);
        PriceFloor.checkTokenDecimals(tokenOut, decimalsOut);

        // value = amountIn * priceIn / 10^(decimalsIn + feedDecimalsIn), paid out in tokenOut at priceOut. Full
        // precision, without overflowing intermediate products.
        uint256 fairOut = PriceFloor.convert(
            amountIn, priceIn, uint256(decimalsIn) + feedDecimalsIn, priceOut, uint256(decimalsOut) + feedDecimalsOut
        );
        amountOut = Math.mulDiv(fairOut, BPS - spreadBps, BPS);
    }

    /// @inheritdoc ISwapAdapter
    function swap(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        address recipient,
        bytes calldata route
    ) external nonReentrant returns (uint256 amountOut) {
        if (recipient != msg.sender) revert RecipientNotCaller();
        if (amountIn == 0) revert ZeroAmount();
        if (keccak256(route) != keccak256(abi.encodePacked(tokenIn, tokenOut))) revert InvalidRoute();

        amountOut = quote(tokenIn, tokenOut, amountIn);
        if (amountOut == 0 || amountOut < minAmountOut) revert InsufficientOutput(amountOut, minAmountOut);
        uint256 available = IERC20(tokenOut).balanceOf(address(this));
        if (available < amountOut) revert InsufficientInventory(available, amountOut);

        // Pay out only for input actually received, so fee-on-transfer or rebasing tokens cannot drain inventory.
        uint256 inBefore = IERC20(tokenIn).balanceOf(address(this));
        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        uint256 received = IERC20(tokenIn).balanceOf(address(this)) - inBefore;
        if (received != amountIn) revert InputShortfall(received, amountIn);
        IERC20(tokenOut).safeTransfer(recipient, amountOut);
        emit Swapped(msg.sender, recipient, tokenIn, tokenOut, amountIn, amountOut);
    }

    function _setSpread(uint16 spreadBps_) internal {
        if (spreadBps_ > MAX_SPREAD_BPS) revert SpreadTooHigh(spreadBps_);
        spreadBps = spreadBps_;
        emit SpreadSet(spreadBps_);
    }
}
