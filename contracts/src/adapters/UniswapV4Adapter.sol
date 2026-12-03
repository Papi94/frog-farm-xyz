// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {ISwapAdapter} from "../interfaces/ISwapAdapter.sol";

/// @title UniswapV4Adapter
/// @notice Single-hop exact-input swaps directly through a configured Uniswap v4 PoolManager (unlock and
/// unlockCallback). It uses neither the Universal Router nor Permit2.
/// @dev `route` is `abi.encode(PoolKey)`: exactly 160 bytes holding currency0, currency1, fee, tickSpacing, and hooks.
/// The currencies must be exactly {tokenIn, tokenOut}; native currency is rejected. Because the vault allows a route
/// only by its hash, a grant pins the exact pool, including its fee and hooks contract.
///
/// Hooks can change what a swap costs and returns. For example, the dynamic-fee hook used by most Coinbase stock pools
/// on Base lets its owner set the LP fee and a hook fee close to 100%. The adapter does not inspect hooks. Output from
/// a hooked pool is protected only by the minimum output the vault passes in, which is the vault's oracle floor for
/// oracle-checked tokens. Owners should grant hooked pools only for tokens with the oracle check enabled.
///
/// The adapter pulls `amountIn` from the caller, pays the PoolManager only what the swap actually owes (at most
/// `amountIn`), sends the output to `recipient`, which must be the caller, and returns any unused input to the caller. It keeps no balances or
/// approvals and holds no state besides the PoolManager, so any caller can only spend its own tokens.
contract UniswapV4Adapter is ISwapAdapter, IUnlockCallback {
    using SafeERC20 for IERC20;

    /// @dev Length of `abi.encode(PoolKey)`: five static 32-byte words.
    uint256 private constant ROUTE_LENGTH = 5 * 32;

    IPoolManager public immutable poolManager;

    struct CallbackData {
        PoolKey key;
        bool zeroForOne;
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        address recipient;
    }

    error InvalidRoute();
    error RecipientNotCaller();
    error NativeCurrencyNotSupported();
    error PoolTokenMismatch();
    error AmountInTooLarge();
    error NotPoolManager();
    error UnexpectedInputDelta(int128 delta);
    error NoOutput();
    error InputAboveAmountIn(uint256 owed, uint256 amountIn);
    error InsufficientOutput(uint256 amountOut, uint256 minAmountOut);

    constructor(IPoolManager poolManager_) {
        poolManager = poolManager_;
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
        (PoolKey memory key, bool zeroForOne) = decodeRoute(tokenIn, tokenOut, route);
        // amountSpecified is -int256(amountIn) and the PoolManager accounts in int128.
        if (amountIn > uint256(uint128(type(int128).max))) revert AmountInTooLarge();

        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        uint256 paid;
        (paid, amountOut) = abi.decode(
            poolManager.unlock(abi.encode(CallbackData(key, zeroForOne, tokenIn, tokenOut, amountIn, recipient))),
            (uint256, uint256)
        );
        if (amountOut < minAmountOut) revert InsufficientOutput(amountOut, minAmountOut);

        // Hooks or the price limit can fill less than amountIn. Return the rest so the adapter holds nothing.
        uint256 unused = amountIn - paid;
        if (unused != 0) IERC20(tokenIn).safeTransfer(msg.sender, unused);
    }

    /// @inheritdoc IUnlockCallback
    /// @dev Only reachable through `swap`: the PoolManager calls back the contract that called `unlock`, and this
    /// function rejects any other caller.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        CallbackData memory d = abi.decode(data, (CallbackData));

        BalanceDelta delta = poolManager.swap(
            d.key,
            IPoolManager.SwapParams({
                zeroForOne: d.zeroForOne,
                amountSpecified: -int256(d.amountIn),
                sqrtPriceLimitX96: d.zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            ""
        );

        // Negative deltas are owed by the adapter; positive deltas are owed to it.
        (int128 inDelta, int128 outDelta) =
            d.zeroForOne ? (delta.amount0(), delta.amount1()) : (delta.amount1(), delta.amount0());
        if (inDelta > 0) revert UnexpectedInputDelta(inDelta);
        if (outDelta <= 0) revert NoOutput();

        uint256 owed = uint256(-int256(inDelta));
        if (owed > d.amountIn) revert InputAboveAmountIn(owed, d.amountIn);
        if (owed != 0) {
            poolManager.sync(Currency.wrap(d.tokenIn));
            IERC20(d.tokenIn).safeTransfer(address(poolManager), owed);
            poolManager.settle();
        }

        uint256 amountOut = uint256(int256(outDelta));
        poolManager.take(Currency.wrap(d.tokenOut), d.recipient, amountOut);
        return abi.encode(owed, amountOut);
    }

    /// @notice Decodes and validates a route for a swap from `tokenIn` to `tokenOut`.
    /// @return key The pool to swap through.
    /// @return zeroForOne True when `tokenIn` is the pool's currency0.
    function decodeRoute(address tokenIn, address tokenOut, bytes calldata route)
        public
        pure
        returns (PoolKey memory key, bool zeroForOne)
    {
        // A fixed length keeps one canonical encoding per pool, so a route hash identifies exactly one pool.
        if (route.length != ROUTE_LENGTH) revert InvalidRoute();
        key = abi.decode(route, (PoolKey));

        address c0 = Currency.unwrap(key.currency0);
        address c1 = Currency.unwrap(key.currency1);
        if (c0 == address(0) || c1 == address(0)) revert NativeCurrencyNotSupported();
        if (c0 == tokenIn && c1 == tokenOut) {
            zeroForOne = true;
        } else if (c0 != tokenOut || c1 != tokenIn) {
            revert PoolTokenMismatch();
        }
        // The PoolManager requires sorted currencies, so an unsorted key could never name a real pool.
        if (c0 >= c1) revert PoolTokenMismatch();
    }
}
