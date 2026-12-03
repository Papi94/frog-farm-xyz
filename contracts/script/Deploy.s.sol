// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {console} from "forge-std/console.sol";
import {FrogVaultFactory} from "../src/FrogVaultFactory.sol";
import {UniswapV3Adapter, ISwapRouter02} from "../src/adapters/UniswapV3Adapter.sol";
import {ChainConfig} from "./ChainConfig.sol";

/// @notice Deploys FrogVaultFactory and, where a Uniswap v3 SwapRouter02 is configured, UniswapV3Adapter.
/// @dev Settings come from `deploy/chains.json` for the connected chain ID. Environment variables override them:
///   SEQUENCER_UPTIME_FEED  L2 sequencer uptime feed (address(0) only where the config has none)
///   UNISWAP_V3_ROUTER      SwapRouter02 for UniswapV3Adapter (address(0) skips the adapter)
/// The broadcaster key comes only from forge flags (`--account <keystore>` or `--private-key`), never from config:
///   forge script script/Deploy.s.sol:Deploy --rpc-url <rpc> --account <name> --broadcast
/// Broadcast runs write `deploy/records/<chainId>/deploy-<timestamp>.json`. Dry runs write nothing.
contract Deploy is ChainConfig {
    struct Config {
        string chainKey;
        address sequencerUptimeFeed;
        address uniswapV3Router;
    }

    struct Overrides {
        bool setSequencerUptimeFeed;
        address sequencerUptimeFeed;
        bool setUniswapV3Router;
        address uniswapV3Router;
    }

    struct Deployment {
        FrogVaultFactory factory;
        UniswapV3Adapter uniswapV3Adapter;
    }

    error SequencerFeedRequired();
    error NoCode(address target);

    function run() external returns (Deployment memory d) {
        Config memory c = loadConfig(block.chainid);
        _checkCode(c.sequencerUptimeFeed);
        _checkCode(c.uniswapV3Router);

        vm.startBroadcast();
        d = deployContracts(c);
        vm.stopBroadcast();

        console.log("chain", block.chainid, c.chainKey);
        console.log("FrogVaultFactory", address(d.factory));
        console.log("sequencerUptimeFeed", c.sequencerUptimeFeed);
        if (address(d.uniswapV3Adapter) != address(0)) {
            console.log("UniswapV3Adapter", address(d.uniswapV3Adapter));
            console.log("uniswapV3Router", c.uniswapV3Router);
        } else {
            console.log("UniswapV3Adapter skipped: no SwapRouter02 configured");
        }

        if (_isBroadcasting()) {
            string memory path = _writeRecord(_record(c, d, msg.sender), "deploy");
            console.log("record", path);
        }
    }

    /// @notice Chain settings from `deploy/chains.json` with environment overrides.
    function loadConfig(uint256 chainId) public view returns (Config memory) {
        return applyOverrides(fileConfig(chainId), envOverrides());
    }

    /// @notice Chain settings from `deploy/chains.json`. Unconfigured chains other than a local anvil chain revert, so
    /// every public deployment uses explicit configuration.
    function fileConfig(uint256 chainId) public view returns (Config memory c) {
        string memory json = _chainsJson();
        if (_isConfigured(json, chainId)) {
            c.chainKey = _configString(json, chainId, ".key");
            c.sequencerUptimeFeed = _configAddress(json, chainId, ".sequencerUptimeFeed");
            c.uniswapV3Router = _configAddress(json, chainId, ".uniswap.v3SwapRouter02");
        } else if (chainId == LOCAL_CHAIN_ID) {
            c.chainKey = "local";
        } else {
            revert UnconfiguredChain(chainId);
        }
    }

    function envOverrides() public view returns (Overrides memory o) {
        o.setSequencerUptimeFeed = vm.envExists("SEQUENCER_UPTIME_FEED");
        if (o.setSequencerUptimeFeed) o.sequencerUptimeFeed = vm.envAddress("SEQUENCER_UPTIME_FEED");
        o.setUniswapV3Router = vm.envExists("UNISWAP_V3_ROUTER");
        if (o.setUniswapV3Router) o.uniswapV3Router = vm.envAddress("UNISWAP_V3_ROUTER");
    }

    /// @notice Applies overrides. An override may replace a configured sequencer feed but not drop the check on a chain
    /// whose config has one. A zero router skips the adapter.
    function applyOverrides(Config memory c, Overrides memory o) public pure returns (Config memory) {
        if (o.setSequencerUptimeFeed) {
            if (c.sequencerUptimeFeed != address(0) && o.sequencerUptimeFeed == address(0)) {
                revert SequencerFeedRequired();
            }
            c.sequencerUptimeFeed = o.sequencerUptimeFeed;
        }
        if (o.setUniswapV3Router) c.uniswapV3Router = o.uniswapV3Router;
        return c;
    }

    /// @notice Deploys the contracts for `c`. `run` wraps this in a broadcast.
    function deployContracts(Config memory c) public returns (Deployment memory d) {
        d.factory = new FrogVaultFactory(c.sequencerUptimeFeed);
        if (c.uniswapV3Router != address(0)) {
            d.uniswapV3Adapter = new UniswapV3Adapter(ISwapRouter02(c.uniswapV3Router));
        }
    }

    function _checkCode(address target) internal view {
        if (target != address(0) && target.code.length == 0) revert NoCode(target);
    }

    function _record(Config memory c, Deployment memory d, address deployer) internal returns (string memory) {
        string memory k = "deploy";
        vm.serializeUint(k, "schemaVersion", 1);
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeString(k, "chainKey", c.chainKey);
        vm.serializeAddress(k, "deployer", deployer);
        vm.serializeUint(k, "blockNumber", block.number);
        vm.serializeUint(k, "timestamp", block.timestamp);
        vm.serializeAddress(k, "frogVaultFactory", address(d.factory));
        vm.serializeAddress(k, "sequencerUptimeFeed", c.sequencerUptimeFeed);
        vm.serializeAddress(k, "uniswapV3Adapter", address(d.uniswapV3Adapter));
        vm.serializeAddress(k, "uniswapV3Router", c.uniswapV3Router);
        return vm.serializeString(
            k,
            "transactions",
            string.concat(
                "See contracts/broadcast/Deploy.s.sol/", vm.toString(block.chainid), "/run-latest.json for hashes"
            )
        );
    }
}
