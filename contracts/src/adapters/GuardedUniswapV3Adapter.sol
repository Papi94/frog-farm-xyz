// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ISwapAdapter} from "../interfaces/ISwapAdapter.sol";
import {FrogVault} from "../FrogVault.sol";
import {PriceFloor} from "../libraries/PriceFloor.sol";
import {PoolGuardMath} from "../libraries/PoolGuardMath.sol";
import {ISwapRouter02} from "./UniswapV3Adapter.sol";

/// @notice The Uniswap v3 pool reads the guard needs.
interface IUniswapV3PoolState {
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

    function observe(uint32[] calldata secondsAgos)
        external
        view
        returns (int56[] memory tickCumulatives, uint160[] memory secondsPerLiquidityCumulativeX128s);
}

/// @notice SwapRouter02's Uniswap v3 factory.
interface IPeripheryFactory {
    function factory() external view returns (address);
}

/// @title GuardedUniswapV3Adapter
/// @notice UniswapV3Adapter with owner-set pool manipulation checks. Before every swap it checks each hop's pool:
/// the pool is the factory's (CREATE2 address with code), its spot tick is within the owner's bound of its TWAP, and
/// the route's spot price is within the owner's bound of the vault's own Chainlink prices. It then raises the
/// router's minimum output to the TWAP price less the owner's maximum slippage, so an operator's minimum can never be
/// looser than the owner's setting, whether or not the vault's Chainlink check is on.
/// @dev Settings are per vault (the swap's caller) and only the vault's owner can change them, either directly or
/// through the vault's `ownerExecute`. A vault that never set anything gets the defaults below; no check defaults to
/// off. The owner can explicitly opt out of the spot/TWAP and spot/Chainlink checks, like the vault's oracle opt-out;
/// the TWAP slippage floor always applies. The vault's own Chainlink floor and its balance check (`_swapAndVerify`)
/// still run after this adapter as the last line of defence.
///
/// `route` is a packed v3 path: tokenIn | fee (uint24) | token | ... | tokenOut, the same encoding as
/// UniswapV3Adapter. Output goes only to the caller, and the adapter keeps no approvals or balances.
contract GuardedUniswapV3Adapter is ISwapAdapter {
    using SafeERC20 for IERC20;

    uint256 private constant ADDR_SIZE = 20;
    uint256 private constant HOP_SIZE = 23; // fee (3 bytes) + next token (20 bytes)
    uint256 private constant BPS = 10_000;

    /// @notice Defaults for a vault that has not set its own guard settings.
    uint16 public constant DEFAULT_MAX_SPOT_TWAP_DEVIATION_BPS = 200;
    uint16 public constant DEFAULT_MAX_SPOT_ORACLE_DEVIATION_BPS = 300;
    uint16 public constant DEFAULT_MAX_SLIPPAGE_BPS = 50;
    uint32 public constant DEFAULT_TWAP_WINDOW = 300;

    /// @notice Hard bounds on owner settings. Each check can be opted out of explicitly, but not set to an absurd value.
    uint16 public constant MIN_DEVIATION_BPS = 10;
    uint16 public constant MAX_SPOT_TWAP_DEVIATION_BPS = 1_000;
    uint16 public constant MAX_SPOT_ORACLE_DEVIATION_BPS = 2_000;
    uint16 public constant MIN_SLIPPAGE_BPS = 1;
    uint16 public constant MAX_SLIPPAGE_BPS = 500;
    uint32 public constant MIN_TWAP_WINDOW = 120;
    uint32 public constant MAX_TWAP_WINDOW = 3_600;

    /// @notice One vault's guard settings.
    /// @param twapCheckDisabled Explicit owner opt-out of the per-pool spot/TWAP check. The TWAP slippage floor still
    /// applies.
    /// @param oracleCheckDisabled Explicit owner opt-out of the spot/Chainlink check. The check is also skipped when the
    /// vault has the oracle check disabled for either swap token.
    /// @param maxSpotTwapDeviationBps Largest allowed gap between a pool's spot price and its TWAP.
    /// @param maxSpotOracleDeviationBps Largest allowed gap between the route's spot price and the Chainlink price.
    /// @param maxSlippageBps Largest allowed shortfall below the route's TWAP output after pool fees.
    /// @param twapWindow TWAP length in seconds, for both the spot/TWAP check and the slippage floor.
    struct GuardConfig {
        bool twapCheckDisabled;
        bool oracleCheckDisabled;
        uint16 maxSpotTwapDeviationBps;
        uint16 maxSpotOracleDeviationBps;
        uint16 maxSlippageBps;
        uint32 twapWindow;
    }

    struct StoredConfig {
        bool set;
        GuardConfig config;
    }

    ISwapRouter02 public immutable router;
    /// @notice The Uniswap v3 factory that deploys the router's pools.
    address public immutable factory;
    /// @notice The factory's pool init code hash, for CREATE2 pool addresses.
    bytes32 public immutable poolInitCodeHash;

    mapping(address vault => StoredConfig) internal _configs;

    event GuardConfigSet(address indexed vault, address indexed sender, GuardConfig config);
    event GuardConfigReset(address indexed vault, address indexed sender);

    error ZeroAddress();
    error RouterFactoryMismatch(address routerFactory, address factory);
    error InvalidPath();
    error RecipientNotCaller();
    error PathTokenMismatch();
    error NotVaultOwner(address vault, address sender);
    error InvalidGuardConfig();
    error PoolNotFound(address tokenA, address tokenB, uint24 fee);
    error ObservationTooShort(address pool, uint16 cardinality, uint32 window);
    error PoolSpotTwapDeviation(address pool, int24 spotTick, int24 twapTick, uint256 deviationBps, uint256 maxBps);
    error PoolOracleDeviation(uint256 spotAmountOut, uint256 oracleAmountOut, uint256 deviationBps, uint256 maxBps);

    constructor(ISwapRouter02 router_, address factory_, bytes32 poolInitCodeHash_) {
        if (address(router_) == address(0) || factory_ == address(0) || poolInitCodeHash_ == bytes32(0)) {
            revert ZeroAddress();
        }
        address routerFactory = IPeripheryFactory(address(router_)).factory();
        if (routerFactory != factory_) revert RouterFactoryMismatch(routerFactory, factory_);
        router = router_;
        factory = factory_;
        poolInitCodeHash = poolInitCodeHash_;
    }

    // ---------------------------------------------------------------------
    // Owner settings
    // ---------------------------------------------------------------------

    /// @notice Sets `vault`'s guard settings. Only the vault's owner, or the vault itself through `ownerExecute`.
    function setGuardConfig(address vault, GuardConfig calldata config) external {
        _checkOwner(vault);
        validateConfig(config);
        _configs[vault] = StoredConfig({set: true, config: config});
        emit GuardConfigSet(vault, msg.sender, config);
    }

    /// @notice Returns `vault` to the defaults. Only the vault's owner, or the vault itself through `ownerExecute`.
    function resetGuardConfig(address vault) external {
        _checkOwner(vault);
        delete _configs[vault];
        emit GuardConfigReset(vault, msg.sender);
    }

    /// @notice Reverts with InvalidGuardConfig unless every value is within its hard bounds. Values are checked even
    /// for a check that is opted out of, so stored settings are always in range.
    function validateConfig(GuardConfig calldata c) public pure {
        if (
            c.maxSpotTwapDeviationBps < MIN_DEVIATION_BPS || c.maxSpotTwapDeviationBps > MAX_SPOT_TWAP_DEVIATION_BPS
                || c.maxSpotOracleDeviationBps < MIN_DEVIATION_BPS
                || c.maxSpotOracleDeviationBps > MAX_SPOT_ORACLE_DEVIATION_BPS || c.maxSlippageBps < MIN_SLIPPAGE_BPS
                || c.maxSlippageBps > MAX_SLIPPAGE_BPS || c.twapWindow < MIN_TWAP_WINDOW
                || c.twapWindow > MAX_TWAP_WINDOW
        ) revert InvalidGuardConfig();
    }

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

    /// @notice The settings that apply to `vault`'s swaps, and whether they are the defaults.
    function guardSettings(address vault) public view returns (GuardConfig memory config, bool isDefault) {
        StoredConfig storage s = _configs[vault];
        if (!s.set) return (defaultConfig(), true);
        return (s.config, false);
    }

    function defaultConfig() public pure returns (GuardConfig memory) {
        return GuardConfig({
            twapCheckDisabled: false,
            oracleCheckDisabled: false,
            maxSpotTwapDeviationBps: DEFAULT_MAX_SPOT_TWAP_DEVIATION_BPS,
            maxSpotOracleDeviationBps: DEFAULT_MAX_SPOT_ORACLE_DEVIATION_BPS,
            maxSlippageBps: DEFAULT_MAX_SLIPPAGE_BPS,
            twapWindow: DEFAULT_TWAP_WINDOW
        });
    }

    /// @notice The effective maximum slippage below the TWAP output for `vault`.
    function maxSlippageBps(address vault) external view returns (uint16) {
        (GuardConfig memory c,) = guardSettings(vault);
        return c.maxSlippageBps;
    }

    /// @notice The route's output at each pool's TWAP after pool fees, and the minimum output the adapter enforces
    /// for `vault`: that amount less the vault's maximum slippage, rounded up. Runs no deviation checks, but reverts
    /// like `swap` for a malformed path, a missing pool, or too little pool history.
    function twapQuote(address vault, bytes calldata route, uint256 amountIn)
        public
        view
        returns (uint256 twapAmountOut, uint256 minAmountOut)
    {
        (GuardConfig memory c,) = guardSettings(vault);
        _checkPathShape(route);
        twapAmountOut = amountIn;
        uint256 hops = (route.length - ADDR_SIZE) / HOP_SIZE;
        c.twapCheckDisabled = true; // a quote only; swap and previewSwap run the checks
        for (uint256 i; i < hops; ++i) {
            (twapAmountOut,) = _guardHop(c, route, i, twapAmountOut, 0);
        }
        minAmountOut = _slippageFloor(twapAmountOut, c.maxSlippageBps);
    }

    /// @notice The TWAP-derived minimum output the adapter enforces for `vault` (see `twapQuote`).
    function twapMinOut(address vault, bytes calldata route, uint256 amountIn) external view returns (uint256 minOut) {
        (, minOut) = twapQuote(vault, route, amountIn);
    }

    /// @notice Runs every pre-swap check `swap` would run for `vault`, reverting with the same errors, and returns the
    /// TWAP output and the enforced TWAP floor. The router minimum is the larger of that floor and the vault's minimum.
    function previewSwap(address vault, address tokenIn, address tokenOut, uint256 amountIn, bytes calldata route)
        external
        view
        returns (uint256 twapAmountOut, uint256 minAmountOut)
    {
        _checkPath(tokenIn, tokenOut, route);
        return _guard(vault, tokenIn, tokenOut, amountIn, route);
    }

    /// @notice The CREATE2 address of the factory's pool for a token pair and fee. It may have no code yet.
    function poolAddress(address tokenA, address tokenB, uint24 fee) public view returns (address) {
        (address token0, address token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        return address(
            uint160(
                uint256(
                    keccak256(
                        abi.encodePacked(hex"ff", factory, keccak256(abi.encode(token0, token1, fee)), poolInitCodeHash)
                    )
                )
            )
        );
    }

    // ---------------------------------------------------------------------
    // Swap
    // ---------------------------------------------------------------------

    function swap(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        address recipient,
        bytes calldata route
    ) external returns (uint256 amountOut) {
        if (recipient != msg.sender) revert RecipientNotCaller();
        _checkPath(tokenIn, tokenOut, route);
        (, uint256 twapFloor) = _guard(msg.sender, tokenIn, tokenOut, amountIn, route);
        if (twapFloor > minAmountOut) minAmountOut = twapFloor;

        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        IERC20(tokenIn).forceApprove(address(router), amountIn);
        amountOut = router.exactInput(
            ISwapRouter02.ExactInputParams({
                path: route, recipient: recipient, amountIn: amountIn, amountOutMinimum: minAmountOut
            })
        );
        IERC20(tokenIn).forceApprove(address(router), 0);
    }

    // ---------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------

    function _checkOwner(address vault) internal view {
        if (vault == address(0)) revert ZeroAddress();
        // The vault itself can only call here through ownerExecute, which only its owner can reach.
        if (msg.sender != vault && msg.sender != FrogVault(payable(vault)).owner()) {
            revert NotVaultOwner(vault, msg.sender);
        }
    }

    function _checkPathShape(bytes calldata route) internal pure {
        if (route.length < ADDR_SIZE + HOP_SIZE || (route.length - ADDR_SIZE) % HOP_SIZE != 0) revert InvalidPath();
    }

    function _checkPath(address tokenIn, address tokenOut, bytes calldata route) internal pure {
        _checkPathShape(route);
        if (address(bytes20(route[:ADDR_SIZE])) != tokenIn) revert PathTokenMismatch();
        if (address(bytes20(route[route.length - ADDR_SIZE:])) != tokenOut) revert PathTokenMismatch();
    }

    function _hop(bytes calldata route, uint256 i) internal pure returns (address a, uint24 fee, address b) {
        uint256 o = i * HOP_SIZE;
        a = address(bytes20(route[o:o + ADDR_SIZE]));
        fee = uint24(bytes3(route[o + ADDR_SIZE:o + ADDR_SIZE + 3]));
        b = address(bytes20(route[o + HOP_SIZE:o + HOP_SIZE + ADDR_SIZE]));
    }

    /// @dev The factory's pool for the hop. A CREATE2 address with code can only have been deployed by the factory,
    /// with exactly these tokens and fee, and it is the pool the router will swap through.
    function _pool(address a, address b, uint24 fee) internal view returns (address pool) {
        pool = poolAddress(a, b, fee);
        if (pool.code.length == 0) revert PoolNotFound(a, b, fee);
    }

    /// @dev The pool's arithmetic mean tick over `window` seconds. Reverts with ObservationTooShort when the pool's
    /// observations do not reach back that far (its cardinality is too low for its swap frequency); never skips.
    function _twapTick(address pool, uint16 cardinality, uint32 window) internal view returns (int24) {
        uint32[] memory secondsAgos = new uint32[](2);
        secondsAgos[0] = window;
        try IUniswapV3PoolState(pool).observe(secondsAgos) returns (int56[] memory cumulatives, uint160[] memory) {
            return PoolGuardMath.meanTick(cumulatives[0], cumulatives[1], window);
        } catch {
            revert ObservationTooShort(pool, cardinality, window);
        }
    }

    function _slippageFloor(uint256 twapAmountOut, uint16 slippageBps) internal pure returns (uint256) {
        return Math.mulDiv(twapAmountOut, BPS - slippageBps, BPS, Math.Rounding.Ceil);
    }

    /// @dev Every pre-swap check for `vault`'s settings. Returns the route's TWAP output after fees and the TWAP floor.
    function _guard(address vault, address tokenIn, address tokenOut, uint256 amountIn, bytes calldata route)
        internal
        view
        returns (uint256 twapAmountOut, uint256 floor)
    {
        (GuardConfig memory c,) = guardSettings(vault);
        bool oracleCheck = !c.oracleCheckDisabled && _vaultOracleChecked(vault, tokenIn, tokenOut);

        // The spot comparison uses a large reference input so rounding stays far below one basis point.
        uint256 refIn;
        uint256 spotRefOut;
        if (oracleCheck) {
            refIn = 10 ** (uint256(IERC20Metadata(tokenIn).decimals()) + 18);
            spotRefOut = refIn;
        }

        twapAmountOut = amountIn;
        uint256 hops = (route.length - ADDR_SIZE) / HOP_SIZE;
        for (uint256 i; i < hops; ++i) {
            (twapAmountOut, spotRefOut) = _guardHop(c, route, i, twapAmountOut, spotRefOut);
        }
        if (oracleCheck) _checkOracle(vault, tokenIn, tokenOut, refIn, spotRefOut, c.maxSpotOracleDeviationBps);
        floor = _slippageFloor(twapAmountOut, c.maxSlippageBps);
    }

    /// @dev Checks one hop's pool and carries the TWAP output and the spot reference output through it. A zero
    /// `spotRefOut` skips the spot quote (no oracle check).
    function _guardHop(GuardConfig memory c, bytes calldata route, uint256 i, uint256 twapAmountOut, uint256 spotRefOut)
        internal
        view
        returns (uint256, uint256)
    {
        (address a, uint24 fee, address b) = _hop(route, i);
        (uint160 sqrtPriceX96, int24 twapTick) = _checkPool(c, a, b, fee);
        twapAmountOut = PoolGuardMath.quoteAtTick(twapTick, PoolGuardMath.lessFee(twapAmountOut, fee), a < b);
        if (spotRefOut != 0) spotRefOut = PoolGuardMath.quoteAtSqrtPrice(sqrtPriceX96, spotRefOut, a < b);
        return (twapAmountOut, spotRefOut);
    }

    /// @dev Finds the hop's pool, reads its spot price and TWAP, and runs the spot/TWAP check unless opted out.
    function _checkPool(GuardConfig memory c, address a, address b, uint24 fee)
        internal
        view
        returns (uint160 sqrtPriceX96, int24 twapTick)
    {
        address pool = _pool(a, b, fee);
        int24 spotTick;
        uint16 cardinality;
        (sqrtPriceX96, spotTick,, cardinality,,,) = IUniswapV3PoolState(pool).slot0();
        twapTick = _twapTick(pool, cardinality, c.twapWindow);
        if (!c.twapCheckDisabled) {
            uint256 dev = PoolGuardMath.tickDeviationBps(spotTick, twapTick);
            if (dev > c.maxSpotTwapDeviationBps) {
                revert PoolSpotTwapDeviation(pool, spotTick, twapTick, dev, c.maxSpotTwapDeviationBps);
            }
        }
    }

    /// @dev True unless the vault has the oracle check disabled for either token, the same opt-out PriceFloor honours.
    function _vaultOracleChecked(address vault, address tokenIn, address tokenOut) internal view returns (bool) {
        return !FrogVault(payable(vault)).getToken(tokenIn).oracleCheckDisabled
            && !FrogVault(payable(vault)).getToken(tokenOut).oracleCheckDisabled;
    }

    /// @dev Compares the route's spot output for `refIn` with the output at the vault's Chainlink prices.
    function _checkOracle(
        address vault,
        address tokenIn,
        address tokenOut,
        uint256 refIn,
        uint256 spotRefOut,
        uint16 maxBps
    ) internal view {
        uint256 oracleRefOut = _oracleAmountOut(FrogVault(payable(vault)), tokenIn, tokenOut, refIn);
        uint256 dev = PoolGuardMath.amountDeviationBps(spotRefOut, oracleRefOut);
        if (dev > maxBps) revert PoolOracleDeviation(spotRefOut, oracleRefOut, dev, maxBps);
    }

    /// @dev Output for `amountIn` at the vault's Chainlink prices, read with the vault's feeds and maximum feed ages
    /// after the vault's sequencer check, exactly as PriceFloor reads them, without any spread.
    function _oracleAmountOut(FrogVault v, address tokenIn, address tokenOut, uint256 amountIn)
        internal
        view
        returns (uint256)
    {
        PriceFloor.checkSequencer(v.sequencerUptimeFeed());
        FrogVault.TokenConfig memory cIn = v.getToken(tokenIn);
        FrogVault.TokenConfig memory cOut = v.getToken(tokenOut);
        (uint256 priceIn, uint8 feedDecimalsIn) = PriceFloor.readPrice(cIn.feed, cIn.maxStaleness);
        (uint256 priceOut, uint8 feedDecimalsOut) = PriceFloor.readPrice(cOut.feed, cOut.maxStaleness);
        uint256 scaleOut = 10 ** (uint256(IERC20Metadata(tokenOut).decimals()) + feedDecimalsOut);
        uint256 scaleIn = 10 ** (uint256(IERC20Metadata(tokenIn).decimals()) + feedDecimalsIn);
        return Math.mulDiv(amountIn, priceIn * scaleOut, priceOut * scaleIn);
    }
}
