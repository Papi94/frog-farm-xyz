// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta, toBalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";

/// @notice Minimal PoolManager stand-in for adapter unit tests. `swap` returns a scripted delta; `unlock` reverts
/// unless the caller's net deltas are zero afterwards, like the real PoolManager.
contract MockPoolManager {
    int128 public delta0;
    int128 public delta1;

    bool internal unlocked;
    address internal synced;
    uint256 internal syncedBalance;
    mapping(address currency => int256) public owedByCaller;

    PoolKey public lastKey;
    IPoolManager.SwapParams public lastParams;

    error AlreadyUnlocked();
    error ManagerLocked();
    error CurrencyNotSettled();

    function setDelta(int128 amount0, int128 amount1) external {
        (delta0, delta1) = (amount0, amount1);
    }

    function unlock(bytes calldata data) external returns (bytes memory result) {
        if (unlocked) revert AlreadyUnlocked();
        unlocked = true;
        result = IUnlockCallback(msg.sender).unlockCallback(data);
        unlocked = false;
        if (owedByCaller[Currency.unwrap(lastKey.currency0)] != 0) revert CurrencyNotSettled();
        if (owedByCaller[Currency.unwrap(lastKey.currency1)] != 0) revert CurrencyNotSettled();
    }

    function swap(PoolKey memory key, IPoolManager.SwapParams memory params, bytes calldata)
        external
        returns (BalanceDelta)
    {
        if (!unlocked) revert ManagerLocked();
        lastKey = key;
        lastParams = params;
        owedByCaller[Currency.unwrap(key.currency0)] -= delta0;
        owedByCaller[Currency.unwrap(key.currency1)] -= delta1;
        return toBalanceDelta(delta0, delta1);
    }

    function sync(Currency currency) external {
        synced = Currency.unwrap(currency);
        syncedBalance = IERC20(synced).balanceOf(address(this));
    }

    function settle() external payable returns (uint256 paid) {
        paid = IERC20(synced).balanceOf(address(this)) - syncedBalance;
        owedByCaller[synced] -= int256(paid);
        synced = address(0);
    }

    function take(Currency currency, address to, uint256 amount) external {
        owedByCaller[Currency.unwrap(currency)] += int256(amount);
        require(IERC20(Currency.unwrap(currency)).transfer(to, amount), "transfer failed");
    }
}
