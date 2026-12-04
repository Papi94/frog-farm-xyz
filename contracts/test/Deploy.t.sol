// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Deploy} from "../script/Deploy.s.sol";
import {ChainConfig} from "../script/ChainConfig.sol";
import {MockAggregator} from "./mocks/MockAggregator.sol";

/// @dev Exposes the record writer, which `run` only calls while broadcasting.
contract DeployHarness is Deploy {
    function exposedWriteRecord(Config memory c, Deployment memory d, address deployer)
        external
        returns (string memory)
    {
        return _writeRecord(_record(c, d, deployer), "deploy");
    }
}

/// @notice Checks that the deploy script reads deploy/chains.json and deploys the configured contracts. Runs offline.
contract DeployScriptTest is Test {
    DeployHarness internal script;

    function setUp() public {
        script = new DeployHarness();
    }

    function test_fileConfig_base() public view {
        Deploy.Config memory c = script.fileConfig(8453);
        assertEq(c.chainKey, "base");
        assertEq(c.sequencerUptimeFeed, 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433);
        assertEq(c.uniswapV3Router, 0x2626664c2603336E57B271c5C0b26F421741e481);
    }

    function test_fileConfig_baseSepoliaHasNoSequencerFeed() public view {
        Deploy.Config memory c = script.fileConfig(84532);
        assertEq(c.chainKey, "base-sepolia");
        assertEq(c.sequencerUptimeFeed, address(0));
        assertEq(c.uniswapV3Router, 0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4);
    }

    function test_fileConfig_hederaHasNoSequencerOrUniswapRouter() public view {
        for (uint256 chainId = 295; chainId <= 296; ++chainId) {
            Deploy.Config memory c = script.fileConfig(chainId);
            assertEq(c.sequencerUptimeFeed, address(0));
            assertEq(c.uniswapV3Router, address(0));
        }
        assertEq(script.fileConfig(296).chainKey, "hedera-testnet");
        assertEq(script.fileConfig(295).chainKey, "hedera-mainnet");
    }

    function test_fileConfig_localAndUnknownChains() public {
        Deploy.Config memory c = script.fileConfig(31_337);
        assertEq(c.chainKey, "local");
        assertEq(c.sequencerUptimeFeed, address(0));
        vm.expectRevert(abi.encodeWithSelector(ChainConfig.UnconfiguredChain.selector, 1));
        script.fileConfig(1);
    }

    function test_applyOverrides() public {
        address router = makeAddr("router");
        address feed = makeAddr("feed");
        Deploy.Config memory base = script.fileConfig(8453);

        Deploy.Config memory c = script.applyOverrides(base, Deploy.Overrides(true, feed, true, router));
        assertEq(c.uniswapV3Router, router);
        assertEq(c.sequencerUptimeFeed, feed);

        c = script.applyOverrides(script.fileConfig(8453), Deploy.Overrides(false, address(0), false, address(0)));
        assertEq(c.sequencerUptimeFeed, base.sequencerUptimeFeed);
        assertEq(c.uniswapV3Router, base.uniswapV3Router);

        // The sequencer check cannot be dropped on a chain whose config has a feed.
        Deploy.Config memory fresh = script.fileConfig(8453);
        vm.expectRevert(Deploy.SequencerFeedRequired.selector);
        script.applyOverrides(fresh, Deploy.Overrides(true, address(0), false, address(0)));

        // A zero router override skips the adapter; chains without a feed may add one.
        c = script.applyOverrides(script.fileConfig(84532), Deploy.Overrides(true, feed, true, address(0)));
        assertEq(c.uniswapV3Router, address(0));
        assertEq(c.sequencerUptimeFeed, feed);
    }

    function test_deployContracts() public {
        // The factory checks that the sequencer feed answers like an uptime feed: up, with a past start time.
        vm.warp(1_800_000_000);
        MockAggregator sequencer = new MockAggregator(0, 0);
        Deploy.Config memory c = Deploy.Config({
            chainKey: "local", sequencerUptimeFeed: address(sequencer), uniswapV3Router: makeAddr("router")
        });
        Deploy.Deployment memory d = script.deployContracts(c);
        assertEq(d.factory.sequencerUptimeFeed(), c.sequencerUptimeFeed);
        assertEq(address(d.uniswapV3Adapter.router()), c.uniswapV3Router);

        c.uniswapV3Router = address(0);
        d = script.deployContracts(c);
        assertEq(address(d.uniswapV3Adapter), address(0));
    }

    function test_writeRecord_localChain() public {
        vm.warp(1_800_000_123);
        Deploy.Config memory c = script.fileConfig(31_337);
        Deploy.Deployment memory d = script.deployContracts(c);
        string memory path = script.exposedWriteRecord(c, d, address(this));
        assertEq(path, "../deploy/records/31337/deploy-1800000123.json");

        string memory json = vm.readFile(path);
        vm.removeFile(path);
        // Keep the gitignored 31337/ directory: removing it could race the other suite writing its record.
        assertEq(vm.parseJsonUint(json, ".chainId"), 31_337);
        assertEq(vm.parseJsonString(json, ".chainKey"), "local");
        assertEq(vm.parseJsonAddress(json, ".frogVaultFactory"), address(d.factory));
        assertEq(vm.parseJsonAddress(json, ".deployer"), address(this));
    }
}
