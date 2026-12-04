// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {console} from "forge-std/console.sol";
import {GuardedUniswapV3Adapter} from "../src/adapters/GuardedUniswapV3Adapter.sol";
import {ISwapRouter02} from "../src/adapters/UniswapV3Adapter.sol";
import {ChainConfig} from "./ChainConfig.sol";

interface IUniswapV3FactoryView {
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address);
}

interface IRouterFactory {
    function factory() external view returns (address);
}

/// @notice Deploys GuardedUniswapV3Adapter for the connected chain's Uniswap v3 SwapRouter02 and factory.
/// @dev Router and factory come from `deploy/chains.json` (`uniswap.v3SwapRouter02`, `uniswap.v3Factory`). The pool
/// init code hash is the canonical Uniswap v3 one, overridable with UNISWAP_V3_POOL_INIT_CODE_HASH. Before deploying,
/// the script checks that the router's factory is the configured factory and that the hash reproduces every existing
/// USDC/WETH pool the factory reports, so a wrong hash cannot be deployed (the adapter would otherwise fail closed
/// with PoolNotFound on every swap). The adapter has no owner and no admin; each vault owner sets its own guard
/// settings after enabling it.
///
/// Dry run (no transactions, no record):
///   forge script script/DeployGuardedAdapter.s.sol:DeployGuardedAdapter --rpc-url https://sepolia.base.org
/// Broadcast (only after review):
///   forge script script/DeployGuardedAdapter.s.sol:DeployGuardedAdapter --rpc-url <rpc> --account <name> --broadcast
/// Broadcast runs write `deploy/records/<chainId>/guarded-uniswap-v3-adapter-<timestamp>.json`.
contract DeployGuardedAdapter is ChainConfig {
    /// @notice Canonical Uniswap v3 pool init code hash, used by the Base and Base Sepolia factories.
    bytes32 public constant CANONICAL_POOL_INIT_CODE_HASH =
        0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54;

    address internal constant OP_STACK_WETH = 0x4200000000000000000000000000000000000006;

    struct Config {
        string chainKey;
        address router;
        address factory;
        bytes32 poolInitCodeHash;
        address usdc;
        address weth;
    }

    error MissingUniswapConfig(uint256 chainId);
    error NoCode(address target);
    error RouterFactoryMismatch(address routerFactory, address factory);
    error InitCodeHashMismatch(address factoryPool, address computedPool);
    error NoPoolToVerifyHash();

    function run() external returns (GuardedUniswapV3Adapter adapter) {
        Config memory c = loadConfig(block.chainid);
        uint256 verifiedPools = checkConfig(c);

        vm.startBroadcast();
        adapter = new GuardedUniswapV3Adapter(ISwapRouter02(c.router), c.factory, c.poolInitCodeHash);
        vm.stopBroadcast();

        console.log("chain", block.chainid, c.chainKey);
        console.log("GuardedUniswapV3Adapter", address(adapter));
        console.log("router", c.router);
        console.log("factory", c.factory);
        console.log("poolInitCodeHash");
        console.logBytes32(c.poolInitCodeHash);
        console.log("init code hash verified against factory pools:", verifiedPools);
        (GuardedUniswapV3Adapter.GuardConfig memory d,) = adapter.guardSettings(address(0));
        console.log("default maxSpotTwapDeviationBps", d.maxSpotTwapDeviationBps);
        console.log("default maxSpotOracleDeviationBps", d.maxSpotOracleDeviationBps);
        console.log("default maxSlippageBps", d.maxSlippageBps);
        console.log("default twapWindow (s)", d.twapWindow);

        if (_isBroadcasting()) {
            string memory path = _writeRecord(_record(c, adapter, msg.sender), "guarded-uniswap-v3-adapter");
            console.log("record", path);
        } else {
            console.log("dry run: nothing broadcast, no record written");
        }
    }

    function loadConfig(uint256 chainId) public view returns (Config memory c) {
        string memory json = _chainsJson();
        if (!_isConfigured(json, chainId)) revert UnconfiguredChain(chainId);
        c.chainKey = _configString(json, chainId, ".key");
        c.router = _configAddress(json, chainId, ".uniswap.v3SwapRouter02");
        c.factory = _configAddress(json, chainId, ".uniswap.v3Factory");
        c.usdc = _configAddress(json, chainId, ".tokens.USDC.address");
        c.weth = _configAddress(json, chainId, ".tokens.WETH.address");
        // WETH is the same OP Stack predeploy on Base and Base Sepolia, even where the config lists no WETH token.
        if (c.weth == address(0) && (chainId == 8453 || chainId == 84_532)) c.weth = OP_STACK_WETH;
        if (c.router == address(0) || c.factory == address(0)) revert MissingUniswapConfig(chainId);
        c.poolInitCodeHash = vm.envOr("UNISWAP_V3_POOL_INIT_CODE_HASH", CANONICAL_POOL_INIT_CODE_HASH);
    }

    /// @notice Checks code, the router's factory, and the init code hash against the factory's existing USDC/WETH pools.
    /// Returns how many pools confirmed the hash; reverts if none exists to check against.
    function checkConfig(Config memory c) public view returns (uint256 verified) {
        if (c.router.code.length == 0) revert NoCode(c.router);
        if (c.factory.code.length == 0) revert NoCode(c.factory);
        address routerFactory = IRouterFactory(c.router).factory();
        if (routerFactory != c.factory) revert RouterFactoryMismatch(routerFactory, c.factory);
        if (c.usdc == address(0) || c.weth == address(0)) revert NoPoolToVerifyHash();
        uint24[4] memory fees = [uint24(100), 500, 3000, 10_000];
        for (uint256 i; i < fees.length; ++i) {
            address pool = IUniswapV3FactoryView(c.factory).getPool(c.usdc, c.weth, fees[i]);
            if (pool == address(0)) continue;
            address computed = computePool(c.factory, c.poolInitCodeHash, c.usdc, c.weth, fees[i]);
            if (computed != pool) revert InitCodeHashMismatch(pool, computed);
            ++verified;
        }
        if (verified == 0) revert NoPoolToVerifyHash();
    }

    function computePool(address factory, bytes32 initCodeHash, address a, address b, uint24 fee)
        public
        pure
        returns (address)
    {
        (address t0, address t1) = a < b ? (a, b) : (b, a);
        return address(
            uint160(
                uint256(keccak256(abi.encodePacked(hex"ff", factory, keccak256(abi.encode(t0, t1, fee)), initCodeHash)))
            )
        );
    }

    function _record(Config memory c, GuardedUniswapV3Adapter adapter, address deployer)
        internal
        returns (string memory)
    {
        string memory k = "guarded";
        vm.serializeUint(k, "schemaVersion", 1);
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeString(k, "chainKey", c.chainKey);
        vm.serializeAddress(k, "deployer", deployer);
        vm.serializeUint(k, "blockNumber", block.number);
        vm.serializeUint(k, "timestamp", block.timestamp);
        vm.serializeAddress(k, "guardedUniswapV3Adapter", address(adapter));
        vm.serializeAddress(k, "uniswapV3Router", c.router);
        vm.serializeAddress(k, "uniswapV3Factory", c.factory);
        vm.serializeBytes32(k, "poolInitCodeHash", c.poolInitCodeHash);
        return vm.serializeString(
            k,
            "transactions",
            string.concat(
                "See contracts/broadcast/DeployGuardedAdapter.s.sol/",
                vm.toString(block.chainid),
                "/run-latest.json for hashes"
            )
        );
    }
}
