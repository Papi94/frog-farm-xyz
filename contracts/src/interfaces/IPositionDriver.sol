// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice A concentrated-liquidity pool as a driver sees it. The layout follows the Uniswap v4 `PoolKey`.
/// @dev Currencies are sorted (`token0 < token1`). `address(0)` stands for native ETH and is valid only where the venue
/// supports it (Uniswap v4). Uniswap v3 pools use `token0`, `token1`, `fee` and the pool's real `tickSpacing`; their
/// `hooks` must be `address(0)`.
struct PoolKey {
    address token0;
    address token1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

/// @title IPositionDriver
/// @notice Venue-specific code that FrogVaultV2 uses to mint, collect and burn concentrated-liquidity positions.
/// @dev Execution model, which every implementation must follow:
/// - `mint`, `collectFees` and `burn` run only through DELEGATECALL from the vault. The vault is therefore the caller
///   of the position manager, the owner of every position NFT and the recipient of every token. Implementations
///   revert when called directly (`address(this)` equals the driver's own address).
/// - Implementations hold no storage. They may use immutables and constants, which live in their code.
/// - They never approve, transfer or permit the position NFT, never call `setApprovalForAll`, and never subscribe a
///   notifier. Every ERC20 and Permit2 allowance they set is back to zero when the call returns. Native ETH sent with a
///   call comes from the vault's balance, and any unused native ETH is swept back to the vault in the same call.
/// - All tokens leave the position manager to `address(this)`, which is the vault.
/// - The vault never trusts returned amounts for accounting. It measures its own balance changes and checks
///   `positionInfo`, `custody` and `allowancesClear` after each call. Returned values are informational.
/// - Views are called directly (STATICCALL) and must not depend on the caller.
interface IPositionDriver {
    struct MintParams {
        PoolKey pool;
        int24 tickLower;
        int24 tickUpper;
        /// @dev Exactly one of the two amounts is non-zero: the vault only places one-sided positions. The other
        /// token's maximum is zero, so a pool price inside or beyond the range makes the mint revert.
        uint256 amount0Desired;
        uint256 amount1Desired;
        uint256 deadline;
    }

    // ---------------------------------------------------------------------
    // Views (direct calls)
    // ---------------------------------------------------------------------

    /// @notice Checks that the venue supports the pool and returns its id. Reverts if the pool does not exist, is not
    /// initialised, or fails the venue's policy (for v4: any hooks address or a dynamic fee).
    /// @return poolId v3: `bytes32(uint256(uint160(poolAddress)))`. v4: the `PoolId`, `keccak256(abi.encode(key))`.
    function validatePool(PoolKey calldata pool) external view returns (bytes32 poolId);

    /// @notice The pool's current square-root price and tick.
    function poolPrice(PoolKey calldata pool) external view returns (uint160 sqrtPriceX96, int24 tick);

    /// @notice The pool id, range and current liquidity of a position. Reverts for an unknown position.
    function positionInfo(uint256 tokenId)
        external
        view
        returns (bytes32 poolId, int24 tickLower, int24 tickUpper, uint128 liquidity);

    /// @notice The position NFT's current owner, or `address(0)` if it no longer exists, and whether anything else has
    /// power over it: a token approval, or for v4 a subscribed notifier.
    function custody(uint256 tokenId) external view returns (address owner, bool encumbered);

    /// @notice True when `account` has no allowance of `currency` outstanding to the venue's position manager or to
    /// Permit2, and no Permit2 allowance to the position manager. Native ETH (`address(0)`) is always clear.
    function allowancesClear(address account, address currency) external view returns (bool);

    /// @notice Fees the position has earned and not yet collected, in raw token0 and token1 units.
    function owedFees(uint256 tokenId) external view returns (uint256 fees0, uint256 fees1);

    // ---------------------------------------------------------------------
    // Mutating calls (DELEGATECALL from the vault only)
    // ---------------------------------------------------------------------

    /// @notice Mints a new position owned by the vault from a one-sided deposit.
    function mint(MintParams calldata params) external returns (uint256 tokenId, uint128 liquidity);

    /// @notice Collects the position's earned fees into the vault without changing its liquidity.
    function collectFees(PoolKey calldata pool, uint256 tokenId, uint256 deadline)
        external
        returns (uint256 amount0, uint256 amount1);

    /// @notice Removes all of the position's `liquidity`, sends everything it owes to the vault and burns the NFT.
    /// The vault calls `collectFees` first in the same transaction, so the amounts are normally the principal only.
    /// Reverts if either amount is below its minimum. `liquidity` may be zero.
    function burn(
        PoolKey calldata pool,
        uint256 tokenId,
        uint128 liquidity,
        uint256 amount0Min,
        uint256 amount1Min,
        uint256 deadline
    ) external returns (uint256 amount0, uint256 amount1);
}
