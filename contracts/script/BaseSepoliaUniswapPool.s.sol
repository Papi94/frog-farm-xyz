// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {console} from "forge-std/console.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {FrogVault} from "../src/FrogVault.sol";
import {FrogVaultFactory} from "../src/FrogVaultFactory.sol";
import {DemoToken} from "../src/demo/DemoToken.sol";
import {IAggregatorV3} from "../src/interfaces/IAggregatorV3.sol";
import {ChainConfig} from "./ChainConfig.sol";

/// @dev The NonfungiblePositionManager calls this script uses (Uniswap v3-periphery).
interface INonfungiblePositionManager {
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

    function factory() external view returns (address);
    function createAndInitializePoolIfNecessary(address token0, address token1, uint24 fee, uint160 sqrtPriceX96)
        external
        payable
        returns (address pool);
    function mint(MintParams calldata params)
        external
        payable
        returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1);
}

interface IUniswapV3PoolState {
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool);
    function liquidity() external view returns (uint128);
    function increaseObservationCardinalityNext(uint16 observationCardinalityNext) external;
}

/// @notice DEMO / TESTNET ONLY. Gives the Base Sepolia demo tokens a real Uniswap v3 market, so vaults trade through
/// the UniswapV3Adapter -> SwapRouter02 -> Uniswap v3 pool path while the vault's Chainlink floor stays exactly as is.
/// The public Base Sepolia pools do not track Chainlink, so the script creates its own tUSDC/tWBTC 0.05% pool with the
/// official NonfungiblePositionManager, initializes it at the live Chainlink BTC / USD over USDC / USD price, and adds
/// full-range liquidity minted by the token owner (it costs only gas).
/// @dev Then, as a verifiable integration proof, the owner creates a demo vault, grants itself (owner as operator) a
/// buy and a sell route through the existing UniswapV3Adapter, and executes a 50 tUSDC buy and the sell back, each with
/// the vault's own oracle floor as the minimum. Every address comes from `deploy/chains.json`. The script refuses a
/// chain whose `.demo.uniswapV3Pool.address` is already set.
///
/// Approvals: the owner approves the NonfungiblePositionManager for exactly the mint amounts, in the same broadcast
/// sequence as the mint, and resets both to zero right after it. The script then reads both allowances back and
/// reverts with `AllowanceLeft` if either is non-zero. Forge sends the transactions one by one, so if one fails
/// on-chain after a successful simulation (for example the mint, because the pool moved), forge stops and the later
/// resets are never sent. Then run the cleanup, which resets any allowance the owner left the manager for the two
/// tokens and checks both are zero (a no-op when none is left):
///
///   forge script script/BaseSepoliaUniswapPool.s.sol --sig "cleanup()" --rpc-url <rpc> --broadcast <signer flags>
contract BaseSepoliaUniswapPool is ChainConfig {
    uint256 internal constant BASE_SEPOLIA_CHAIN_ID = 84_532;
    uint24 public constant FEE = 500;
    /// @dev Full range for tick spacing 10: TickMath.MIN_TICK / MAX_TICK (887272) rounded inward.
    int24 public constant TICK_LOWER = -887_270;
    int24 public constant TICK_UPPER = 887_270;
    uint32 public constant MAX_STALENESS = 25 hours;
    uint16 public constant TOKEN_SPREAD_BPS = 100;
    /// @dev 2,000,000 tUSDC of liquidity and the matching tWBTC (about 41 tWBTC at $49k): a 50 tUSDC trade moves the
    /// price by about 0.005%.
    uint256 public constant LIQUIDITY_TUSDC = 2_000_000e6;
    uint256 public constant VAULT_TUSDC = 1_000e6;
    uint256 public constant TRADE_TUSDC = 50e6;
    /// @dev Oracle observations the pool keeps, so readers can take a TWAP over several minutes.
    uint16 public constant OBSERVATION_CARDINALITY = 100;

    struct Addrs {
        DemoToken tUSDC;
        DemoToken tWBTC;
        address usdcFeed;
        address btcFeed;
        INonfungiblePositionManager npm;
        address v3Factory;
        address adapter;
        FrogVaultFactory vaultFactory;
    }

    struct Result {
        address pool;
        uint160 sqrtPriceX96;
        uint256 tokenId;
        uint128 liquidity;
        uint256 amountTUSDC;
        uint256 amountTWBTC;
        int256 btcUsd;
        int256 usdcUsd;
        FrogVault vault;
        uint256 buyGrant;
        uint256 sellGrant;
        uint256 buyFloor;
        uint256 boughtTWBTC;
        uint256 sellFloor;
        uint256 soldForTUSDC;
        uint16 cardinalityNext;
    }

    error UnsupportedChain(uint256 chainId);
    error AlreadyDeployed(address pool);
    error WrongFactory(address npmFactory, address configured);
    error BadFeed(address feed);
    error BelowFloor(uint256 amountOut, uint256 floor);
    error PoolNotFresh(address pool, uint160 sqrtPriceX96, uint128 liquidity);
    error PoolStateMismatch(address pool, uint160 sqrtPriceX96, uint128 liquidity, uint16 cardinalityNext);
    error AllowanceLeft(address token, uint256 allowance);

    /// @notice Failure-path cleanup: resets to zero every allowance the broadcaster gave the NonfungiblePositionManager
    /// for tUSDC and tWBTC, then checks both are zero. See the contract notes.
    function cleanup() external {
        cleanupFor(msg.sender);
    }

    /// @notice cleanup() for `owner`, broadcasting as `owner`.
    function cleanupFor(address owner) public {
        if (block.chainid != BASE_SEPOLIA_CHAIN_ID) revert UnsupportedChain(block.chainid);
        Addrs memory a = _addrs(false);
        DemoToken[2] memory tokens = [a.tUSDC, a.tWBTC];
        for (uint256 i; i < 2; ++i) {
            uint256 left = tokens[i].allowance(owner, address(a.npm));
            console.log(tokens[i].symbol(), "allowance to the manager", left);
            if (left != 0) {
                vm.broadcast(owner);
                tokens[i].approve(address(a.npm), 0);
            }
            _checkNoAllowance(tokens[i], owner, address(a.npm));
        }
    }

    function run() external returns (Result memory r) {
        if (block.chainid != BASE_SEPOLIA_CHAIN_ID) revert UnsupportedChain(block.chainid);
        Addrs memory a = _addrs(true);
        r = deployPool(msg.sender, a);
        r = runVaultProof(msg.sender, a, r);

        console.log("pool", r.pool);
        console.log("sqrtPriceX96", r.sqrtPriceX96);
        console.log("Chainlink BTC/USD (e8)", uint256(r.btcUsd));
        console.log("Chainlink USDC/USD (e8)", uint256(r.usdcUsd));
        console.log("position", r.tokenId);
        console.log("  liquidity", r.liquidity);
        console.log("  tUSDC", r.amountTUSDC);
        console.log("  tWBTC", r.amountTWBTC);
        console.log("demo vault", address(r.vault));
        console.log("  buy 50 tUSDC -> tWBTC", r.boughtTWBTC);
        console.log("  buy floor", r.buyFloor);
        console.log("  sell back -> tUSDC", r.soldForTUSDC);
        console.log("  sell floor", r.sellFloor);
        if (_isBroadcasting()) console.log("record", _writeRecord(_record(msg.sender, a, r), "uniswap-pool"));
    }

    /// @notice sqrtPriceX96 of the pool at the Chainlink price: token1 per token0 in raw units, as a Q64.96 square root.
    function sqrtPriceAtOracle(Addrs memory a)
        public
        view
        returns (uint160 sqrtPriceX96, int256 btcUsd, int256 usdcUsd)
    {
        uint8 bd;
        uint8 ud;
        (btcUsd, bd) = _answer(a.btcFeed);
        (usdcUsd, ud) = _answer(a.usdcFeed);
        // USD value per raw unit of each token, scaled by a common 1e18 / feed factor.
        uint256 usdPerRawUSDC = uint256(usdcUsd) * 10 ** (18 - ud) / 10 ** a.tUSDC.decimals();
        uint256 usdPerRawWBTC = uint256(btcUsd) * 10 ** (18 - bd) / 10 ** a.tWBTC.decimals();
        (uint256 v0, uint256 v1) =
            address(a.tUSDC) < address(a.tWBTC) ? (usdPerRawUSDC, usdPerRawWBTC) : (usdPerRawWBTC, usdPerRawUSDC);
        // price = token1 raw per token0 raw = v0 / v1. sqrtPriceX96 = sqrt(price * 2^192).
        sqrtPriceX96 = uint160(Math.sqrt(Math.mulDiv(v0, 1 << 192, v1)));
    }

    /// @notice Broadcasts as `owner`: mints the liquidity, creates and initializes the pool, adds full-range liquidity.
    function deployPool(address owner, Addrs memory a) public returns (Result memory r) {
        (r.sqrtPriceX96, r.btcUsd, r.usdcUsd) = sqrtPriceAtOracle(a);
        // tWBTC for LIQUIDITY_TUSDC at the oracle price, plus 1% headroom; the manager takes what the price needs.
        uint256 wbtc = LIQUIDITY_TUSDC * uint256(r.usdcUsd) * 10 ** a.tWBTC.decimals() / uint256(r.btcUsd) / 10
            ** a.tUSDC.decimals() * 101 / 100;
        (address t0, address t1) = _ordered(a);

        vm.startBroadcast(owner);
        a.tUSDC.mint(owner, LIQUIDITY_TUSDC);
        a.tWBTC.mint(owner, wbtc);
        r.pool = a.npm.createAndInitializePoolIfNecessary(t0, t1, FEE, r.sqrtPriceX96);
        vm.stopBroadcast();
        // The pool must be new: initialized here at the oracle price and empty. An existing or pre-initialized pool
        // would make the recorded price false, so stop before adding liquidity.
        _checkPool(r.pool, r.sqrtPriceX96, 0, 0);

        _addLiquidity(owner, a, r, wbtc);

        _checkPool(r.pool, r.sqrtPriceX96, r.liquidity, OBSERVATION_CARDINALITY);
        (,,,, r.cardinalityNext,,) = IUniswapV3PoolState(r.pool).slot0();
        _checkNoAllowance(a.tUSDC, owner, address(a.npm));
        _checkNoAllowance(a.tWBTC, owner, address(a.npm));
    }

    function _ordered(Addrs memory a) internal pure returns (address t0, address t1) {
        (t0, t1) = address(a.tUSDC) < address(a.tWBTC)
            ? (address(a.tUSDC), address(a.tWBTC))
            : (address(a.tWBTC), address(a.tUSDC));
    }

    /// @dev Broadcasts as `owner`: the observation cardinality, exact approvals, the full-range mint, and the approvals
    /// reset to zero, so the manager keeps no allowance.
    function _addLiquidity(address owner, Addrs memory a, Result memory r, uint256 wbtc) internal {
        bool usdcIs0 = address(a.tUSDC) < address(a.tWBTC);
        (address t0, address t1) = _ordered(a);
        (uint256 d0, uint256 d1) = usdcIs0 ? (LIQUIDITY_TUSDC, wbtc) : (wbtc, LIQUIDITY_TUSDC);
        vm.startBroadcast(owner);
        IUniswapV3PoolState(r.pool).increaseObservationCardinalityNext(OBSERVATION_CARDINALITY);
        a.tUSDC.approve(address(a.npm), LIQUIDITY_TUSDC);
        a.tWBTC.approve(address(a.npm), wbtc);
        uint256 a0;
        uint256 a1;
        (r.tokenId, r.liquidity, a0, a1) = a.npm
            .mint(
                INonfungiblePositionManager.MintParams({
                    token0: t0,
                    token1: t1,
                    fee: FEE,
                    tickLower: TICK_LOWER,
                    tickUpper: TICK_UPPER,
                    amount0Desired: d0,
                    amount1Desired: d1,
                    // tUSDC is the binding side and is used in full; tWBTC carries 1% headroom, so about 99% of it
                    // is used. Both floors catch a pool that moved between creation and mint.
                    amount0Min: usdcIs0 ? d0 * 98 / 100 : d0 * 97 / 100,
                    amount1Min: usdcIs0 ? d1 * 97 / 100 : d1 * 98 / 100,
                    recipient: owner,
                    deadline: block.timestamp + 30 minutes
                })
            );
        a.tUSDC.approve(address(a.npm), 0);
        a.tWBTC.approve(address(a.npm), 0);
        vm.stopBroadcast();
        (r.amountTUSDC, r.amountTWBTC) = usdcIs0 ? (a0, a1) : (a1, a0);
    }

    /// @dev Reverts unless the pool is at `sqrtPriceX96` with exactly `liquidity` and at least `minCardinalityNext`.
    function _checkPool(address pool, uint160 sqrtPriceX96, uint128 liquidity, uint16 minCardinalityNext)
        internal
        view
    {
        (uint160 sqrtP,,,, uint16 cardNext,,) = IUniswapV3PoolState(pool).slot0();
        uint128 liq = IUniswapV3PoolState(pool).liquidity();
        if (liquidity == 0 && (sqrtP != sqrtPriceX96 || liq != 0)) revert PoolNotFresh(pool, sqrtP, liq);
        if (sqrtP != sqrtPriceX96 || liq != liquidity || cardNext < minCardinalityNext) {
            revert PoolStateMismatch(pool, sqrtP, liq, cardNext);
        }
    }

    /// @notice Broadcasts as `owner`: a demo vault that buys 50 tUSDC of tWBTC and sells it back through the
    /// UniswapV3Adapter and the new pool, each at or above the vault's Chainlink floor. The owner is its own operator.
    function runVaultProof(address owner, Addrs memory a, Result memory r) public returns (Result memory) {
        bytes memory buyPath = abi.encodePacked(address(a.tUSDC), FEE, address(a.tWBTC));
        bytes memory sellPath = abi.encodePacked(address(a.tWBTC), FEE, address(a.tUSDC));

        vm.startBroadcast(owner);
        r.vault = a.vaultFactory.createVault(owner);
        a.tUSDC.mint(address(r.vault), VAULT_TUSDC);
        bytes[] memory setup = new bytes[](3);
        setup[0] = abi.encodeCall(FrogVault.setAdapter, (a.adapter, true));
        setup[1] = abi.encodeCall(FrogVault.setTokens, (_tokens(a)));
        setup[2] = abi.encodeCall(FrogVault.grant, (_grants(owner, a, buyPath, sellPath)));
        bytes[] memory results = r.vault.multicall(setup);
        uint256[] memory ids = abi.decode(results[2], (uint256[]));
        (r.buyGrant, r.sellGrant) = (ids[0], ids[1]);
        vm.stopBroadcast();

        (, r.buyFloor) = r.vault.priceFloor(r.buyGrant, TRADE_TUSDC);
        vm.startBroadcast(owner);
        r.boughtTWBTC = r.vault.execute(r.buyGrant, TRADE_TUSDC, r.buyFloor, buyPath, block.timestamp + 10 minutes);
        vm.stopBroadcast();
        if (r.boughtTWBTC < r.buyFloor) revert BelowFloor(r.boughtTWBTC, r.buyFloor);

        (, r.sellFloor) = r.vault.priceFloor(r.sellGrant, r.boughtTWBTC);
        vm.startBroadcast(owner);
        r.soldForTUSDC =
            r.vault.execute(r.sellGrant, r.boughtTWBTC, r.sellFloor, sellPath, block.timestamp + 10 minutes);
        vm.stopBroadcast();
        if (r.soldForTUSDC < r.sellFloor) revert BelowFloor(r.soldForTUSDC, r.sellFloor);
        return r;
    }

    function _checkNoAllowance(DemoToken token, address owner, address spender) internal view {
        uint256 left = token.allowance(owner, spender);
        if (left != 0) revert AllowanceLeft(address(token), left);
    }

    /// @notice tUSDC per whole tWBTC, scaled by 1e8, that a pool sqrt price encodes.
    function tusdcPerTwbtcE8(Addrs memory a, uint160 sqrtPriceX96) public view returns (uint256) {
        uint256 priceX192 = uint256(sqrtPriceX96) * sqrtPriceX96; // raw token1 per raw token0, Q192
        uint256 scale = 10 ** (8 + a.tWBTC.decimals() - a.tUSDC.decimals());
        return address(a.tUSDC) < address(a.tWBTC)
            ? Math.mulDiv(scale, 1 << 192, priceX192)
            : Math.mulDiv(priceX192, scale, 1 << 192);
    }

    function _tokens(Addrs memory a) internal pure returns (FrogVault.TokenSetting[] memory t) {
        t = new FrogVault.TokenSetting[](2);
        t[0] = FrogVault.TokenSetting(
            address(a.tUSDC), FrogVault.TokenConfig(true, false, a.usdcFeed, TOKEN_SPREAD_BPS, MAX_STALENESS)
        );
        t[1] = FrogVault.TokenSetting(
            address(a.tWBTC), FrogVault.TokenConfig(true, false, a.btcFeed, TOKEN_SPREAD_BPS, MAX_STALENESS)
        );
    }

    function _grants(address operator, Addrs memory a, bytes memory buyPath, bytes memory sellPath)
        internal
        view
        returns (FrogVault.GrantParams[] memory g)
    {
        g = new FrogVault.GrantParams[](2);
        g[0] = _grant(operator, a.adapter, address(a.tUSDC), address(a.tWBTC), 100e6, 500e6, buyPath);
        g[1] = _grant(operator, a.adapter, address(a.tWBTC), address(a.tUSDC), 0.01e8, 0.05e8, sellPath);
    }

    function _grant(
        address operator,
        address adapter,
        address tokenIn,
        address tokenOut,
        uint256 perTrade,
        uint256 budget,
        bytes memory path
    ) internal view returns (FrogVault.GrantParams memory) {
        bytes32[] memory routeHashes = new bytes32[](1);
        routeHashes[0] = keccak256(path);
        return FrogVault.GrantParams({
            operator: operator,
            adapter: adapter,
            tokenIn: tokenIn,
            tokenOut: tokenOut,
            maxAmountPerTrade: perTrade,
            totalBudget: budget,
            expiry: uint64(block.timestamp + 30 days),
            maxExecutionsPerWindow: 4,
            windowSeconds: 6 hours,
            routeHashes: routeHashes
        });
    }

    function _answer(address feed) internal view returns (int256 answer, uint8 decimals) {
        uint256 updatedAt;
        (, answer,, updatedAt,) = IAggregatorV3(feed).latestRoundData();
        decimals = IAggregatorV3(feed).decimals();
        if (answer <= 0 || updatedAt + MAX_STALENESS < block.timestamp || decimals > 18) revert BadFeed(feed);
    }

    function _addrs(bool requireNoPool) internal view returns (Addrs memory a) {
        string memory json = _chainsJson();
        uint256 id = block.chainid;
        address existing = _configAddress(json, id, ".demo.uniswapV3Pool.address");
        if (requireNoPool && existing != address(0)) revert AlreadyDeployed(existing);
        a.tUSDC = DemoToken(_configAddress(json, id, ".demo.tUSDC.address"));
        a.tWBTC = DemoToken(_configAddress(json, id, ".demo.tWBTC.address"));
        a.usdcFeed = _configAddress(json, id, ".demo.tUSDC.chainlinkUsdFeed");
        a.btcFeed = _configAddress(json, id, ".demo.tWBTC.chainlinkUsdFeed");
        a.npm = INonfungiblePositionManager(_configAddress(json, id, ".uniswap.v3NonfungiblePositionManager"));
        a.v3Factory = _configAddress(json, id, ".uniswap.v3Factory");
        a.adapter = _configAddress(json, id, ".demo.uniswapV3Adapter");
        a.vaultFactory = FrogVaultFactory(_configAddress(json, id, ".demo.frogVaultFactory"));
        if (
            address(a.tUSDC) == address(0) || address(a.tWBTC) == address(0) || a.usdcFeed == address(0)
                || a.btcFeed == address(0) || address(a.npm) == address(0) || a.adapter == address(0)
                || address(a.vaultFactory) == address(0)
        ) revert UnconfiguredChain(id);
        if (a.npm.factory() != a.v3Factory) revert WrongFactory(a.npm.factory(), a.v3Factory);
    }

    function _record(address owner, Addrs memory a, Result memory r) internal returns (string memory) {
        string memory k = "uniswap-pool";
        vm.serializeUint(k, "schemaVersion", 1);
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeUint(k, "blockNumber", block.number);
        vm.serializeUint(k, "timestamp", block.timestamp);
        vm.serializeAddress(k, "owner", owner);
        vm.serializeAddress(k, "pool", r.pool);
        vm.serializeUint(k, "fee", FEE);
        vm.serializeAddress(k, "tUSDC", address(a.tUSDC));
        vm.serializeAddress(k, "tWBTC", address(a.tWBTC));
        vm.serializeAddress(k, "nonfungiblePositionManager", address(a.npm));
        vm.serializeAddress(k, "uniswapV3Factory", a.v3Factory);
        vm.serializeAddress(k, "uniswapV3Adapter", a.adapter);
        vm.serializeString(k, "initSqrtPriceX96", vm.toString(r.sqrtPriceX96));
        vm.serializeInt(k, "chainlinkBtcUsdE8AtInit", r.btcUsd);
        vm.serializeInt(k, "chainlinkUsdcUsdE8AtInit", r.usdcUsd);
        vm.serializeUint(k, "positionTokenId", r.tokenId);
        vm.serializeString(k, "positionLiquidity", vm.toString(r.liquidity));
        vm.serializeInt(k, "tickLower", TICK_LOWER);
        vm.serializeInt(k, "tickUpper", TICK_UPPER);
        vm.serializeUint(k, "liquidityTUSDC", r.amountTUSDC);
        vm.serializeUint(k, "liquidityTWBTC", r.amountTWBTC);
        vm.serializeAddress(k, "demoVault", address(r.vault));
        vm.serializeUint(k, "buyGrant", r.buyGrant);
        vm.serializeUint(k, "sellGrant", r.sellGrant);
        vm.serializeUint(k, "buyAmountInTUSDC", TRADE_TUSDC);
        vm.serializeUint(k, "buyFloorTWBTC", r.buyFloor);
        vm.serializeUint(k, "buyAmountOutTWBTC", r.boughtTWBTC);
        vm.serializeUint(k, "sellFloorTUSDC", r.sellFloor);
        vm.serializeUint(k, "sellAmountOutTUSDC", r.soldForTUSDC);
        vm.serializeUint(k, "observationCardinalityNext", r.cardinalityNext);
        uint256 initE8 = tusdcPerTwbtcE8(a, r.sqrtPriceX96);
        uint256 oracleE8 = uint256(r.btcUsd) * 1e8 / uint256(r.usdcUsd);
        vm.serializeUint(k, "initTUSDCPerTWBTCE8", initE8);
        vm.serializeUint(k, "chainlinkTUSDCPerTWBTCE8AtInit", oracleE8);
        vm.serializeInt(k, "initPriceVsChainlinkBps", (int256(initE8) - int256(oracleE8)) * 10_000 / int256(oracleE8));
        // Filled from the broadcast by deploy/scripts/record-transactions.mjs before the record is committed.
        return vm.serializeString(k, "transactions", new string[](0));
    }
}
