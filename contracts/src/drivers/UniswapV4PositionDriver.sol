// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey as V4PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {FixedPoint128} from "@uniswap/v4-core/src/libraries/FixedPoint128.sol";
import {IPositionDriver, PoolKey} from "../interfaces/IPositionDriver.sol";
import {IV4PositionManager, IPermit2Allowance} from "../interfaces/IV4PositionManager.sol";
import {V4LiquidityMath} from "../libraries/V4LiquidityMath.sol";

/// @title UniswapV4PositionDriver
/// @notice FrogVault v2 driver for one-sided range positions in hookless, static-fee Uniswap v4 pools through the
/// v4 PositionManager (PosM), including pools whose currency0 is native ETH.
/// @dev Follows the `IPositionDriver` execution model. The vault DELEGATECALLs `mint`, `collectFees` and `burn`, so
/// `address(this)` is the vault: it calls PosM, owns the NFT, pays through Permit2 or with native value, and receives
/// every token. The driver keeps no storage; its immutables live in its code. Calling a mutating function directly
/// reverts.
///
/// Per call:
/// - mint: `MINT_POSITION(owner = vault)` + `SETTLE_PAIR`, plus `SWEEP(native, vault)` when native ETH is sent. The
///   other token's maximum is 0, so the mint reverts unless the pool price is outside the range on the deposit side.
///   For an ERC20 deposit the vault approves Permit2 and Permit2 approves PosM for exactly the amount, expiring this
///   block, and both are reset to 0 before returning. For a native deposit the vault sends exactly the amount as value
///   and sweeps whatever PosM holds afterwards back to itself.
/// - collectFees: `DECREASE_LIQUIDITY(0)` + `TAKE_PAIR(vault)`.
/// - burn: `BURN_POSITION(exact principal minimums)` + `TAKE_PAIR(vault)`. Native ETH goes straight from the
///   PoolManager to the vault, so PosM never holds it.
/// The driver never calls `approve`, `setApprovalForAll`, `transferFrom`, `permit` or `subscribe` on PosM.
contract UniswapV4PositionDriver is IPositionDriver {
    using SafeERC20 for IERC20;
    using StateLibrary for IPoolManager;

    // v4-periphery `Actions` ids.
    uint8 internal constant DECREASE_LIQUIDITY = 0x01;
    uint8 internal constant MINT_POSITION = 0x02;
    uint8 internal constant BURN_POSITION = 0x03;
    uint8 internal constant SETTLE_PAIR = 0x0d;
    uint8 internal constant TAKE_PAIR = 0x11;
    uint8 internal constant SWEEP = 0x14;

    IV4PositionManager public immutable positionManager;
    IPoolManager public immutable poolManager;
    IPermit2Allowance public immutable permit2;
    address private immutable self = address(this);

    error DirectCall();
    error VenueMismatch();
    error UnsortedCurrencies();
    error HooksNotAllowed(address hooks);
    error DynamicFeeNotAllowed();
    error InvalidFee(uint24 fee);
    error InvalidTickSpacing(int24 tickSpacing);
    error PoolNotInitialized(bytes32 poolId);
    error OneSidedAmountRequired();
    error InvalidRange(int24 tickLower, int24 tickUpper);
    error PriceNotOutsideRange(int24 tick, int24 tickLower, int24 tickUpper);
    error InsufficientNative(uint256 balance, uint256 needed);
    error UnknownPosition(uint256 tokenId);
    error PoolMismatch(uint256 tokenId);
    error NotPositionOwner(uint256 tokenId);
    error LiquidityMismatch(uint128 live, uint128 given);
    error AmountTooLarge();
    error OtherTokenChanged(address currency);
    error DepositMismatch(uint256 spent, uint256 expected);
    error BelowMinimum(uint256 amount0, uint256 amount1);
    error MintFailed(uint256 tokenId);

    /// @dev PosM must point at `poolManager_` and `permit2_`, so a wrong venue address fails at deployment.
    constructor(IV4PositionManager positionManager_, IPoolManager poolManager_, IPermit2Allowance permit2_) {
        if (positionManager_.poolManager() != address(poolManager_) || positionManager_.permit2() != address(permit2_)) revert VenueMismatch();
        positionManager = positionManager_;
        poolManager = poolManager_;
        permit2 = permit2_;
    }

    modifier onlyDelegateCall() {
        if (address(this) == self) revert DirectCall();
        _;
    }

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

    /// @inheritdoc IPositionDriver
    /// @dev Rejects unsorted currencies, any hooks address, the dynamic-fee flag, an out-of-range static fee, an
    /// out-of-range tick spacing and an uninitialised pool.
    function validatePool(PoolKey calldata pool) external view returns (bytes32 poolId) {
        V4PoolKey memory key = _checkKey(pool);
        poolId = PoolId.unwrap(key.toId());
        _slot0(poolId);
    }

    /// @inheritdoc IPositionDriver
    /// @dev Reads slot0 from the PoolManager through `StateLibrary`, the same storage read the StateView lens does.
    function poolPrice(PoolKey calldata pool) external view returns (uint160 sqrtPriceX96, int24 tick) {
        return _slot0(PoolId.unwrap(_toV4(pool).toId()));
    }

    /// @inheritdoc IPositionDriver
    function positionInfo(uint256 tokenId)
        public
        view
        returns (bytes32 poolId, int24 tickLower, int24 tickUpper, uint128 liquidity)
    {
        V4PoolKey memory key;
        (key, tickLower, tickUpper) = _position(tokenId);
        poolId = PoolId.unwrap(key.toId());
        liquidity = positionManager.getPositionLiquidity(tokenId);
    }

    /// @inheritdoc IPositionDriver
    function custody(uint256 tokenId) public view returns (address owner, bool encumbered) {
        try positionManager.ownerOf(tokenId) returns (address o) {
            owner = o;
        } catch {
            return (address(0), false);
        }
        encumbered =
            positionManager.getApproved(tokenId) != address(0) || positionManager.subscriber(tokenId) != address(0);
    }

    /// @inheritdoc IPositionDriver
    function allowancesClear(address account, address currency) external view returns (bool) {
        if (currency == address(0)) return true;
        if (IERC20(currency).allowance(account, address(positionManager)) != 0) return false;
        if (IERC20(currency).allowance(account, address(permit2)) != 0) return false;
        (uint160 amount,,) = permit2.allowance(account, currency, address(positionManager));
        return amount == 0;
    }

    /// @inheritdoc IPositionDriver
    function owedFees(uint256 tokenId) external view returns (uint256 fees0, uint256 fees1) {
        (V4PoolKey memory key, int24 tickLower, int24 tickUpper) = _position(tokenId);
        PoolId id = key.toId();
        (uint128 liquidity, uint256 last0, uint256 last1) =
            poolManager.getPositionInfo(id, address(positionManager), tickLower, tickUpper, bytes32(tokenId));
        (uint256 inside0, uint256 inside1) = poolManager.getFeeGrowthInside(id, tickLower, tickUpper);
        // Fee growth wraps by design, as in Pool.modifyLiquidity.
        unchecked {
            fees0 = FullMath.mulDiv(inside0 - last0, liquidity, FixedPoint128.Q128);
            fees1 = FullMath.mulDiv(inside1 - last1, liquidity, FixedPoint128.Q128);
        }
    }

    // ---------------------------------------------------------------------
    // Mutating calls (DELEGATECALL from the vault)
    // ---------------------------------------------------------------------

    /// @inheritdoc IPositionDriver
    function mint(MintParams calldata p) external onlyDelegateCall returns (uint256 tokenId, uint128 liquidity) {
        V4PoolKey memory key = _checkKey(p.pool);
        (, int24 tick) = _slot0(PoolId.unwrap(key.toId()));

        bool isToken0;
        uint256 desired;
        if (p.amount0Desired != 0 && p.amount1Desired == 0) {
            (isToken0, desired) = (true, p.amount0Desired);
        } else if (p.amount1Desired != 0 && p.amount0Desired == 0) {
            desired = p.amount1Desired;
        } else {
            revert OneSidedAmountRequired();
        }
        _checkRange(p.tickLower, p.tickUpper, key.tickSpacing);
        // Same branches as Pool.modifyLiquidity: token0 only below the range, token1 only at or above it.
        if (isToken0 ? tick >= p.tickLower : tick < p.tickUpper) {
            revert PriceNotOutsideRange(tick, p.tickLower, p.tickUpper);
        }

        uint256 amount;
        (liquidity, amount) = V4LiquidityMath.oneSidedLiquidity(p.tickLower, p.tickUpper, desired, isToken0);
        if (amount > type(uint128).max) revert AmountTooLarge();

        tokenId = positionManager.nextTokenId();
        _mintMeasured(p, _mintData(key, p, liquidity, isToken0, uint128(amount)), isToken0, amount);

        (address owner, bool encumbered) = custody(tokenId);
        if (owner != address(this) || encumbered || positionManager.getPositionLiquidity(tokenId) != liquidity) {
            revert MintFailed(tokenId);
        }
    }

    /// @inheritdoc IPositionDriver
    /// @dev Returns zero without calling PosM when the position has no liquidity: every liquidity change in v4 pays
    /// out the fees owed, so an empty position owes none.
    function collectFees(PoolKey calldata pool, uint256 tokenId, uint256 deadline)
        external
        onlyDelegateCall
        returns (uint256 amount0, uint256 amount1)
    {
        V4PoolKey memory key = _ownedPosition(pool, tokenId);
        if (positionManager.getPositionLiquidity(tokenId) == 0) return (0, 0);

        bytes[] memory params = new bytes[](2);
        params[0] = abi.encode(tokenId, uint256(0), uint128(0), uint128(0), bytes(""));
        params[1] = abi.encode(key.currency0, key.currency1, address(this));
        (amount0, amount1) = _modifyAndMeasure(pool, abi.encodePacked(DECREASE_LIQUIDITY, TAKE_PAIR), params, deadline);
    }

    /// @inheritdoc IPositionDriver
    function burn(
        PoolKey calldata pool,
        uint256 tokenId,
        uint128 liquidity,
        uint256 amount0Min,
        uint256 amount1Min,
        uint256 deadline
    ) external onlyDelegateCall returns (uint256 amount0, uint256 amount1) {
        V4PoolKey memory key = _ownedPosition(pool, tokenId);
        uint128 live = positionManager.getPositionLiquidity(tokenId);
        if (live != liquidity) revert LiquidityMismatch(live, liquidity);
        if (amount0Min > type(uint128).max || amount1Min > type(uint128).max) revert AmountTooLarge();

        bytes[] memory params = new bytes[](2);
        params[0] = abi.encode(tokenId, uint128(amount0Min), uint128(amount1Min), bytes(""));
        params[1] = abi.encode(key.currency0, key.currency1, address(this));
        (amount0, amount1) = _modifyAndMeasure(pool, abi.encodePacked(BURN_POSITION, TAKE_PAIR), params, deadline);
        if (amount0 < amount0Min || amount1 < amount1Min) revert BelowMinimum(amount0, amount1);
        (address owner,) = custody(tokenId);
        if (owner != address(0)) revert NotPositionOwner(tokenId);
    }

    // ---------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------

    /// @dev `MINT_POSITION(owner = vault)` + `SETTLE_PAIR`, plus `SWEEP(native, vault)` for a native deposit.
    function _mintData(V4PoolKey memory key, MintParams calldata p, uint128 liquidity, bool isToken0, uint128 amount)
        internal
        view
        returns (bytes memory)
    {
        bool native = isToken0 && p.pool.token0 == address(0);
        bytes[] memory params = new bytes[](native ? 3 : 2);
        params[0] = abi.encode(
            key,
            p.tickLower,
            p.tickUpper,
            uint256(liquidity),
            isToken0 ? amount : 0,
            isToken0 ? 0 : amount,
            address(this),
            bytes("")
        );
        params[1] = abi.encode(key.currency0, key.currency1);
        if (!native) return abi.encode(abi.encodePacked(MINT_POSITION, SETTLE_PAIR), params);
        params[2] = abi.encode(Currency.wrap(address(0)), address(this));
        return abi.encode(abi.encodePacked(MINT_POSITION, SETTLE_PAIR, SWEEP), params);
    }

    /// @dev Pays for the mint with exact, single-call allowances (ERC20) or exact value (native), resets every
    /// allowance it set, and checks the vault's balance changes: the other token is untouched and the deposit costs
    /// exactly `amount` (ERC20) or at most `amount` (native, since a sweep can also return ETH someone else left in
    /// PosM).
    function _mintMeasured(MintParams calldata p, bytes memory unlockData, bool isToken0, uint256 amount) internal {
        address deposit = isToken0 ? p.pool.token0 : p.pool.token1;
        address other = isToken0 ? p.pool.token1 : p.pool.token0;
        bool native = deposit == address(0);
        uint256 otherBefore = _balance(other);
        uint256 depositBefore = _balance(deposit);

        if (native) {
            if (depositBefore < amount) revert InsufficientNative(depositBefore, amount);
            positionManager.modifyLiquidities{value: amount}(unlockData, p.deadline);
        } else {
            IERC20(deposit).forceApprove(address(permit2), amount);
            permit2.approve(deposit, address(positionManager), uint160(amount), uint48(block.timestamp));
            positionManager.modifyLiquidities(unlockData, p.deadline);
            permit2.approve(deposit, address(positionManager), 0, 0);
            IERC20(deposit).forceApprove(address(permit2), 0);
        }

        if (_balance(other) != otherBefore) revert OtherTokenChanged(other);
        // A native sweep can return more stray ETH than the deposit cost, leaving the vault with a net gain.
        uint256 depositAfter = _balance(deposit);
        uint256 spent = depositBefore > depositAfter ? depositBefore - depositAfter : 0;
        if (spent > amount || (!native && spent != amount)) revert DepositMismatch(spent, amount);
    }

    function _modifyAndMeasure(PoolKey calldata pool, bytes memory actions, bytes[] memory params, uint256 deadline)
        internal
        returns (uint256 amount0, uint256 amount1)
    {
        uint256 before0 = _balance(pool.token0);
        uint256 before1 = _balance(pool.token1);
        positionManager.modifyLiquidities(abi.encode(actions, params), deadline);
        amount0 = _balance(pool.token0) - before0;
        amount1 = _balance(pool.token1) - before1;
    }

    /// @dev Checks that the vault owns `tokenId` and that `pool` is its pool, and returns the v4 key.
    function _ownedPosition(PoolKey calldata pool, uint256 tokenId) internal view returns (V4PoolKey memory key) {
        (key,,) = _position(tokenId);
        if (PoolId.unwrap(key.toId()) != PoolId.unwrap(_toV4(pool).toId())) revert PoolMismatch(tokenId);
        if (positionManager.ownerOf(tokenId) != address(this)) revert NotPositionOwner(tokenId);
    }

    function _position(uint256 tokenId) internal view returns (V4PoolKey memory key, int24 tickLower, int24 tickUpper) {
        uint256 info;
        (key, info) = positionManager.getPoolAndPositionInfo(tokenId);
        // PosM clears a burned position's info, and the pool key of an empty poolId has a zero tick spacing.
        if (key.tickSpacing == 0) revert UnknownPosition(tokenId);
        tickLower = int24(uint24(info >> 8));
        tickUpper = int24(uint24(info >> 32));
    }

    function _checkKey(PoolKey calldata pool) internal pure returns (V4PoolKey memory) {
        if (pool.token0 >= pool.token1) revert UnsortedCurrencies();
        if (pool.hooks != address(0)) revert HooksNotAllowed(pool.hooks);
        if (pool.fee == LPFeeLibrary.DYNAMIC_FEE_FLAG) revert DynamicFeeNotAllowed();
        if (pool.fee > LPFeeLibrary.MAX_LP_FEE) revert InvalidFee(pool.fee);
        if (pool.tickSpacing < TickMath.MIN_TICK_SPACING || pool.tickSpacing > TickMath.MAX_TICK_SPACING) {
            revert InvalidTickSpacing(pool.tickSpacing);
        }
        return _toV4(pool);
    }

    function _checkRange(int24 tickLower, int24 tickUpper, int24 tickSpacing) internal pure {
        if (
            tickLower >= tickUpper || tickLower % tickSpacing != 0 || tickUpper % tickSpacing != 0
                || tickLower < TickMath.minUsableTick(tickSpacing) || tickUpper > TickMath.maxUsableTick(tickSpacing)
        ) revert InvalidRange(tickLower, tickUpper);
    }

    function _slot0(bytes32 poolId) internal view returns (uint160 sqrtPriceX96, int24 tick) {
        (sqrtPriceX96, tick,,) = poolManager.getSlot0(PoolId.wrap(poolId));
        if (sqrtPriceX96 == 0) revert PoolNotInitialized(poolId);
    }

    function _toV4(PoolKey calldata pool) internal pure returns (V4PoolKey memory) {
        return V4PoolKey({
            currency0: Currency.wrap(pool.token0),
            currency1: Currency.wrap(pool.token1),
            fee: pool.fee,
            tickSpacing: pool.tickSpacing,
            hooks: IHooks(pool.hooks)
        });
    }

    function _balance(address currency) internal view returns (uint256) {
        return currency == address(0) ? address(this).balance : IERC20(currency).balanceOf(address(this));
    }
}
