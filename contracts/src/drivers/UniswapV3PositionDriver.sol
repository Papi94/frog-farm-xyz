// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {IPositionDriver, PoolKey} from "../interfaces/IPositionDriver.sol";

/// @notice The parts of the Uniswap v3 NonfungiblePositionManager the driver uses.
interface INonfungiblePositionManagerV3 {
    struct MintParams {
        address token0;
        address token1;
        uint24 fee;
        int24 tickLower;
        int24 tickUpper;
        uint256 amount0Desired;
        uint256 amount1Desired;
        uint256 amount0Min;
        uint256 amount1Min;
        address recipient;
        uint256 deadline;
    }

    struct DecreaseLiquidityParams {
        uint256 tokenId;
        uint128 liquidity;
        uint256 amount0Min;
        uint256 amount1Min;
        uint256 deadline;
    }

    struct CollectParams {
        uint256 tokenId;
        address recipient;
        uint128 amount0Max;
        uint128 amount1Max;
    }

    function factory() external view returns (address);

    function mint(MintParams calldata params)
        external
        payable
        returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1);

    function decreaseLiquidity(DecreaseLiquidityParams calldata params)
        external
        payable
        returns (uint256 amount0, uint256 amount1);

    function collect(CollectParams calldata params) external payable returns (uint256 amount0, uint256 amount1);

    function burn(uint256 tokenId) external payable;

    function positions(uint256 tokenId)
        external
        view
        returns (
            uint96 nonce,
            address operator,
            address token0,
            address token1,
            uint24 fee,
            int24 tickLower,
            int24 tickUpper,
            uint128 liquidity,
            uint256 feeGrowthInside0LastX128,
            uint256 feeGrowthInside1LastX128,
            uint128 tokensOwed0,
            uint128 tokensOwed1
        );

    function ownerOf(uint256 tokenId) external view returns (address);

    function getApproved(uint256 tokenId) external view returns (address);
}

/// @notice The parts of the Uniswap v3 factory the driver uses.
interface IUniswapV3FactoryMin {
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address);

    function feeAmountTickSpacing(uint24 fee) external view returns (int24);
}

/// @notice The parts of a Uniswap v3 pool the driver uses.
interface IUniswapV3PoolMin {
    function slot0()
        external
        view
        returns (
            uint160 sqrtPriceX96,
            int24 tick,
            uint16 observationIndex,
            uint16 observationCardinality,
            uint16 observationCardinalityNext,
            uint8 feeProtocol,
            bool unlocked
        );

    function feeGrowthGlobal0X128() external view returns (uint256);

    function feeGrowthGlobal1X128() external view returns (uint256);

    function ticks(int24 tick)
        external
        view
        returns (
            uint128 liquidityGross,
            int128 liquidityNet,
            uint256 feeGrowthOutside0X128,
            uint256 feeGrowthOutside1X128,
            int56 tickCumulativeOutside,
            uint160 secondsPerLiquidityOutsideX128,
            uint32 secondsOutside,
            bool initialized
        );
}

/// @title UniswapV3PositionDriver
/// @notice FrogVaultV2 driver for the Uniswap v3 NonfungiblePositionManager (NPM).
/// @dev Runs by DELEGATECALL from the vault (see `IPositionDriver`), so `address(this)` below is the vault: it calls
/// the NPM, owns the NFT and receives every token. The NPM mints with `_mint`, not `_safeMint`, so the vault needs no
/// ERC721 receiver. Each mint approves the deposit token for exactly the deposit and resets the approval to zero.
/// Native ETH is not supported; v3 pools use WETH.
contract UniswapV3PositionDriver is IPositionDriver {
    using SafeERC20 for IERC20;

    uint256 private constant Q128 = 1 << 128;

    /// @dev The NPM's `positions` return values, decoded as one struct to keep the stack small.
    struct NpmPosition {
        uint96 nonce;
        address operator;
        address token0;
        address token1;
        uint24 fee;
        int24 tickLower;
        int24 tickUpper;
        uint128 liquidity;
        uint256 feeGrowthInside0LastX128;
        uint256 feeGrowthInside1LastX128;
        uint128 tokensOwed0;
        uint128 tokensOwed1;
    }

    INonfungiblePositionManagerV3 public immutable positionManager;
    IUniswapV3FactoryMin public immutable factory;
    address private immutable self;

    error NotDelegateCall();
    error UnsupportedPool();
    error NotOneSided();

    constructor(INonfungiblePositionManagerV3 positionManager_) {
        positionManager = positionManager_;
        factory = IUniswapV3FactoryMin(positionManager_.factory());
        self = address(this);
    }

    modifier onlyDelegateCall() {
        if (address(this) == self) revert NotDelegateCall();
        _;
    }

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

    /// @inheritdoc IPositionDriver
    function validatePool(PoolKey calldata pool) external view returns (bytes32 poolId) {
        address p = _pool(pool);
        if (factory.feeAmountTickSpacing(pool.fee) != pool.tickSpacing) revert UnsupportedPool();
        (uint160 sqrtPriceX96,,,,,,) = IUniswapV3PoolMin(p).slot0();
        if (sqrtPriceX96 == 0) revert UnsupportedPool();
        return _poolId(p);
    }

    /// @inheritdoc IPositionDriver
    function poolPrice(PoolKey calldata pool) external view returns (uint160 sqrtPriceX96, int24 tick) {
        (sqrtPriceX96, tick,,,,,) = IUniswapV3PoolMin(_pool(pool)).slot0();
    }

    /// @inheritdoc IPositionDriver
    function positionInfo(uint256 tokenId)
        external
        view
        returns (bytes32 poolId, int24 tickLower, int24 tickUpper, uint128 liquidity)
    {
        NpmPosition memory p = _position(tokenId);
        return (_poolId(factory.getPool(p.token0, p.token1, p.fee)), p.tickLower, p.tickUpper, p.liquidity);
    }

    /// @inheritdoc IPositionDriver
    function custody(uint256 tokenId) external view returns (address owner, bool encumbered) {
        try positionManager.ownerOf(tokenId) returns (address o) {
            owner = o;
        } catch {
            return (address(0), false);
        }
        encumbered = positionManager.getApproved(tokenId) != address(0);
    }

    /// @inheritdoc IPositionDriver
    function allowancesClear(address account, address currency) external view returns (bool) {
        if (currency == address(0)) return true;
        return IERC20(currency).allowance(account, address(positionManager)) == 0;
    }

    /// @inheritdoc IPositionDriver
    /// @dev Tokens owed plus fees accrued since the position was last touched, from the pool's fee growth inside the
    /// range. Matches what `collect` would pay as fees.
    function owedFees(uint256 tokenId) external view returns (uint256 fees0, uint256 fees1) {
        NpmPosition memory p = _position(tokenId);
        IUniswapV3PoolMin pool = IUniswapV3PoolMin(factory.getPool(p.token0, p.token1, p.fee));
        (uint256 inside0, uint256 inside1) = _feeGrowthInside(pool, p.tickLower, p.tickUpper);
        unchecked {
            fees0 = p.tokensOwed0 + FullMath.mulDiv(inside0 - p.feeGrowthInside0LastX128, p.liquidity, Q128);
            fees1 = p.tokensOwed1 + FullMath.mulDiv(inside1 - p.feeGrowthInside1LastX128, p.liquidity, Q128);
        }
    }

    // ---------------------------------------------------------------------
    // Mutating (DELEGATECALL only)
    // ---------------------------------------------------------------------

    /// @inheritdoc IPositionDriver
    function mint(MintParams calldata params) external onlyDelegateCall returns (uint256 tokenId, uint128 liquidity) {
        PoolKey calldata pool = params.pool;
        if (pool.hooks != address(0) || pool.token0 == address(0)) revert UnsupportedPool();
        if ((params.amount0Desired == 0) == (params.amount1Desired == 0)) revert NotOneSided();
        (IERC20 token, uint256 amount) = params.amount0Desired != 0
            ? (IERC20(pool.token0), params.amount0Desired)
            : (IERC20(pool.token1), params.amount1Desired);

        token.forceApprove(address(positionManager), amount);
        (tokenId, liquidity,,) = positionManager.mint(
            INonfungiblePositionManagerV3.MintParams({
                token0: pool.token0,
                token1: pool.token1,
                fee: pool.fee,
                tickLower: params.tickLower,
                tickUpper: params.tickUpper,
                amount0Desired: params.amount0Desired,
                amount1Desired: params.amount1Desired,
                amount0Min: 0,
                amount1Min: 0,
                recipient: address(this),
                deadline: params.deadline
            })
        );
        token.forceApprove(address(positionManager), 0);
    }

    /// @inheritdoc IPositionDriver
    /// @dev The NPM's `collect` first updates the position's fees from the pool, then pays everything owed. Before
    /// any liquidity is removed, everything owed is fees.
    function collectFees(PoolKey calldata, uint256 tokenId, uint256)
        external
        onlyDelegateCall
        returns (uint256 amount0, uint256 amount1)
    {
        return _collectAll(tokenId);
    }

    /// @inheritdoc IPositionDriver
    function burn(
        PoolKey calldata,
        uint256 tokenId,
        uint128 liquidity,
        uint256 amount0Min,
        uint256 amount1Min,
        uint256 deadline
    ) external onlyDelegateCall returns (uint256 amount0, uint256 amount1) {
        if (liquidity > 0) {
            positionManager.decreaseLiquidity(
                INonfungiblePositionManagerV3.DecreaseLiquidityParams({
                    tokenId: tokenId,
                    liquidity: liquidity,
                    amount0Min: amount0Min,
                    amount1Min: amount1Min,
                    deadline: deadline
                })
            );
        }
        (amount0, amount1) = _collectAll(tokenId);
        positionManager.burn(tokenId);
    }

    // ---------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------

    function _collectAll(uint256 tokenId) private returns (uint256 amount0, uint256 amount1) {
        return positionManager.collect(
            INonfungiblePositionManagerV3.CollectParams({
                tokenId: tokenId, recipient: address(this), amount0Max: type(uint128).max, amount1Max: type(uint128).max
            })
        );
    }

    function _pool(PoolKey calldata pool) private view returns (address p) {
        if (pool.hooks != address(0) || pool.token0 == address(0) || pool.token0 >= pool.token1) {
            revert UnsupportedPool();
        }
        p = factory.getPool(pool.token0, pool.token1, pool.fee);
        if (p == address(0)) revert UnsupportedPool();
    }

    function _position(uint256 tokenId) private view returns (NpmPosition memory) {
        bytes memory ret = Address.functionStaticCall(
            address(positionManager), abi.encodeCall(INonfungiblePositionManagerV3.positions, (tokenId))
        );
        return abi.decode(ret, (NpmPosition));
    }

    function _poolId(address pool) private pure returns (bytes32) {
        return bytes32(uint256(uint160(pool)));
    }

    function _feeGrowthInside(IUniswapV3PoolMin pool, int24 lower, int24 upper)
        private
        view
        returns (uint256 inside0, uint256 inside1)
    {
        (, int24 tick,,,,,) = pool.slot0();
        (,, uint256 lo0, uint256 lo1,,,,) = pool.ticks(lower);
        (,, uint256 hi0, uint256 hi1,,,,) = pool.ticks(upper);
        uint256 global0 = pool.feeGrowthGlobal0X128();
        uint256 global1 = pool.feeGrowthGlobal1X128();
        // Fee growth arithmetic wraps by design, as in the v3 pool.
        unchecked {
            if (tick < lower) {
                inside0 = lo0 - hi0;
                inside1 = lo1 - hi1;
            } else if (tick < upper) {
                inside0 = global0 - lo0 - hi0;
                inside1 = global1 - lo1 - hi1;
            } else {
                inside0 = hi0 - lo0;
                inside1 = hi1 - lo1;
            }
        }
    }
}
