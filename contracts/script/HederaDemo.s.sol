// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {console} from "forge-std/console.sol";
import {FrogVault} from "../src/FrogVault.sol";
import {FrogVaultFactory} from "../src/FrogVaultFactory.sol";
import {DemoToken} from "../src/demo/DemoToken.sol";
import {DemoPriceFeed} from "../src/demo/DemoPriceFeed.sol";
import {OracleSwapAdapter} from "../src/demo/OracleSwapAdapter.sol";
import {ChainConfig} from "./ChainConfig.sol";

/// @notice Hedera testnet permission and revocation demo with test assets.
/// @dev Steps:
///   1. Owner deploys demo tWBTC (8 dec) and tUSDC (6 dec), the demo OracleSwapAdapter with tWBTC inventory, a
///      factory without a sequencer feed, and a vault funded with tUSDC.
///   2. Owner sends ONE multicall: setAdapter + setTokens (both tokens oracle-checked at the default 100 bps spread
///      and 25h max age) + grant (operator may buy tWBTC with tUSDC within per-trade and total limits).
///   3. Operator executes a permitted swap; proceeds land in the vault.
///   4. An over-limit swap by the operator is simulated and must revert with AmountAboveTradeLimit.
///   5. Owner revokes the grant.
///   6. The same permitted swap is simulated again and must revert with GrantRevokedError.
/// Steps 4 and 6 run as local simulations against the post-transaction state (forge cannot broadcast a reverting
/// transaction); the README shows how to reproduce them against the live chain with `cast`.
///
/// Feeds: chain 296 uses the Chainlink testnet BTC/USD and USDC/USD feeds from deploy/chains.json. A local anvil
/// chain (31337) deploys DemoPriceFeed mocks. Other chains revert.
/// Signers come only from forge flags. The owner is the script sender. Set DEMO_OPERATOR to a second loaded signer
/// to separate the operator; without it the owner also acts as operator.
contract HederaDemo is ChainConfig {
    uint256 internal constant HEDERA_TESTNET_CHAIN_ID = 296;
    /// @dev Recommended default rate limit: 4 executions per 6-hour window.
    uint32 internal constant DEMO_MAX_EXECUTIONS = 4;
    uint32 internal constant DEMO_WINDOW = 6 hours;

    struct DemoConfig {
        address owner;
        address operator;
        /// @dev address(0) deploys a DemoPriceFeed (local chains only).
        address btcUsdFeed;
        address usdcUsdFeed;
        uint16 tokenSpreadBps;
        uint32 maxStaleness;
        uint16 adapterSpreadBps;
        uint256 vaultDeposit;
        uint256 adapterInventory;
        uint256 maxAmountPerTrade;
        uint256 totalBudget;
        uint256 tradeAmount;
        uint256 overLimitAmount;
        uint64 grantDuration;
    }

    struct DemoResult {
        DemoToken tWBTC;
        DemoToken tUSDC;
        address btcUsdFeed;
        address usdcUsdFeed;
        OracleSwapAdapter adapter;
        FrogVaultFactory factory;
        FrogVault vault;
        uint256 grantId;
        bytes route;
        uint256 oracleFloor;
        uint256 amountOut;
        bytes4 overLimitError;
        bytes4 revokedError;
    }

    error UnsupportedChain(uint256 chainId);
    error ExpectedRevert(string step);
    error UnexpectedError(string step, bytes err);

    function run() external returns (DemoResult memory r) {
        DemoConfig memory c = defaultConfig(msg.sender, vm.envOr("DEMO_OPERATOR", msg.sender));
        (c.btcUsdFeed, c.usdcUsdFeed) = _feeds(block.chainid);
        if (c.operator == c.owner) console.log("WARNING: owner also acts as operator; set DEMO_OPERATOR to separate");

        r = runDemo(c);

        console.log("chain", block.chainid);
        console.log("owner", c.owner);
        console.log("operator", c.operator);
        console.log("tWBTC", address(r.tWBTC));
        console.log("tUSDC", address(r.tUSDC));
        console.log("OracleSwapAdapter", address(r.adapter));
        console.log("FrogVaultFactory", address(r.factory));
        console.log("FrogVault", address(r.vault));
        console.log("grantId", r.grantId);
        console.log("permitted swap: tUSDC in", c.tradeAmount);
        console.log("permitted swap: tWBTC out", r.amountOut);
        console.log("permitted swap: oracle floor", r.oracleFloor);
        console.log("over-limit swap rejected with AmountAboveTradeLimit");
        console.log("swap after revoke rejected with GrantRevokedError");

        if (_isBroadcasting()) {
            string memory path = _writeRecord(_record(c, r), "hedera-demo");
            console.log("record", path);
        }
    }

    /// @notice Demo sizes: a 1,000 tUSDC vault, 100 tUSDC per trade, 300 tUSDC total, 1 tWBTC adapter inventory.
    function defaultConfig(address owner, address operator) public pure returns (DemoConfig memory c) {
        c.owner = owner;
        c.operator = operator;
        c.tokenSpreadBps = 100; // recommended default per token
        c.maxStaleness = 25 hours; // 24h heartbeat + 1h
        c.adapterSpreadBps = 50; // below the vault's 200 bps combined oracle spread
        c.vaultDeposit = 1_000e6;
        c.adapterInventory = 1e8;
        c.maxAmountPerTrade = 100e6;
        c.totalBudget = 300e6;
        c.tradeAmount = 50e6;
        c.overLimitAmount = 150e6;
        c.grantDuration = 1 days;
    }

    /// @notice Runs every demo step. Transactions are broadcast from `c.owner` and `c.operator`.
    function runDemo(DemoConfig memory c) public returns (DemoResult memory r) {
        // 1-2. Owner: deploy demo assets, adapter, factory, vault; then one setup multicall.
        vm.startBroadcast(c.owner);
        _deploy(c, r);
        r.route = abi.encodePacked(address(r.tUSDC), address(r.tWBTC));
        r.grantId = _setUpVault(c, r);
        vm.stopBroadcast();

        // 3. Operator: permitted swap with the oracle floor as its minimum.
        (, r.oracleFloor) = r.vault.priceFloor(r.grantId, c.tradeAmount);
        vm.startBroadcast(c.operator);
        r.amountOut = r.vault.execute(r.grantId, c.tradeAmount, r.oracleFloor, r.route, block.timestamp + 10 minutes);
        vm.stopBroadcast();

        // 4. Operator: amount above the per-trade cap must revert.
        r.overLimitError = _expectExecuteReverts(c.operator, r, c.overLimitAmount, "over-limit swap");
        if (r.overLimitError != FrogVault.AmountAboveTradeLimit.selector) {
            revert UnexpectedError("over-limit swap", abi.encodePacked(r.overLimitError));
        }

        // 5. Owner: revoke.
        uint256[] memory ids = new uint256[](1);
        ids[0] = r.grantId;
        vm.startBroadcast(c.owner);
        r.vault.revoke(ids);
        vm.stopBroadcast();

        // 6. Operator: the previously permitted swap must now revert.
        r.revokedError = _expectExecuteReverts(c.operator, r, c.tradeAmount, "swap after revoke");
        if (r.revokedError != FrogVault.GrantRevokedError.selector) {
            revert UnexpectedError("swap after revoke", abi.encodePacked(r.revokedError));
        }
    }

    function _deploy(DemoConfig memory c, DemoResult memory r) internal {
        r.tWBTC = new DemoToken("Frog Farm Demo Wrapped BTC", "tWBTC", 8, c.owner);
        r.tUSDC = new DemoToken("Frog Farm Demo USDC", "tUSDC", 6, c.owner);
        r.btcUsdFeed = c.btcUsdFeed != address(0) ? c.btcUsdFeed : address(new DemoPriceFeed(8, 100_000e8, c.owner));
        r.usdcUsdFeed = c.usdcUsdFeed != address(0) ? c.usdcUsdFeed : address(new DemoPriceFeed(8, 1e8, c.owner));

        r.adapter = new OracleSwapAdapter(c.owner, address(0), c.adapterSpreadBps);
        r.adapter.setFeed(address(r.tWBTC), r.btcUsdFeed, c.maxStaleness);
        r.adapter.setFeed(address(r.tUSDC), r.usdcUsdFeed, c.maxStaleness);
        r.tWBTC.mint(address(r.adapter), c.adapterInventory);

        // Hedera has no sequencer, so the factory gets no uptime feed.
        r.factory = new FrogVaultFactory(address(0));
        r.vault = r.factory.createVault(c.owner);
        r.tUSDC.mint(address(r.vault), c.vaultDeposit);
    }

    function _setUpVault(DemoConfig memory c, DemoResult memory r) internal returns (uint256 grantId) {
        FrogVault.TokenSetting[] memory tokens = new FrogVault.TokenSetting[](2);
        tokens[0] = _tokenSetting(address(r.tWBTC), r.btcUsdFeed, c);
        tokens[1] = _tokenSetting(address(r.tUSDC), r.usdcUsdFeed, c);

        bytes32[] memory routeHashes = new bytes32[](1);
        routeHashes[0] = keccak256(r.route);
        FrogVault.GrantParams[] memory grants = new FrogVault.GrantParams[](1);
        grants[0] = FrogVault.GrantParams({
            operator: c.operator,
            adapter: address(r.adapter),
            tokenIn: address(r.tUSDC),
            tokenOut: address(r.tWBTC),
            maxAmountPerTrade: c.maxAmountPerTrade,
            totalBudget: c.totalBudget,
            expiry: uint64(block.timestamp) + c.grantDuration,
            maxExecutionsPerWindow: DEMO_MAX_EXECUTIONS,
            windowSeconds: DEMO_WINDOW,
            routeHashes: routeHashes
        });

        bytes[] memory setup = new bytes[](3);
        setup[0] = abi.encodeCall(FrogVault.setAdapter, (address(r.adapter), true));
        setup[1] = abi.encodeCall(FrogVault.setTokens, (tokens));
        setup[2] = abi.encodeCall(FrogVault.grant, (grants));
        bytes[] memory results = r.vault.multicall(setup);
        grantId = abi.decode(results[2], (uint256[]))[0];
    }

    function _tokenSetting(address token, address feed, DemoConfig memory c)
        internal
        pure
        returns (FrogVault.TokenSetting memory)
    {
        return FrogVault.TokenSetting({
            token: token,
            config: FrogVault.TokenConfig({
                allowed: true,
                oracleCheckDisabled: false,
                feed: feed,
                maxSpreadBps: c.tokenSpreadBps,
                maxStaleness: c.maxStaleness
            })
        });
    }

    /// @dev Simulates `execute` from the operator without broadcasting and returns the revert selector.
    function _expectExecuteReverts(address operator, DemoResult memory r, uint256 amountIn, string memory step)
        internal
        returns (bytes4 selector)
    {
        (, uint256 floor) = r.vault.priceFloor(r.grantId, amountIn);
        vm.prank(operator);
        try r.vault.execute(r.grantId, amountIn, floor, r.route, block.timestamp + 10 minutes) returns (uint256) {
            revert ExpectedRevert(step);
        } catch (bytes memory err) {
            if (err.length < 4) revert UnexpectedError(step, err);
            selector = bytes4(err);
        }
    }

    function _feeds(uint256 chainId) internal view returns (address btcUsd, address usdcUsd) {
        if (chainId == LOCAL_CHAIN_ID) return (address(0), address(0));
        if (chainId != HEDERA_TESTNET_CHAIN_ID) revert UnsupportedChain(chainId);
        string memory json = _chainsJson();
        btcUsd = _configAddress(json, chainId, ".chainlink.BTC_USD");
        usdcUsd = _configAddress(json, chainId, ".chainlink.USDC_USD");
        if (btcUsd == address(0) || usdcUsd == address(0)) revert UnconfiguredChain(chainId);
    }

    function _record(DemoConfig memory c, DemoResult memory r) internal returns (string memory) {
        string memory k = "hedera-demo";
        vm.serializeUint(k, "schemaVersion", 1);
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeUint(k, "blockNumber", block.number);
        vm.serializeUint(k, "timestamp", block.timestamp);
        vm.serializeAddress(k, "owner", c.owner);
        vm.serializeAddress(k, "operator", c.operator);
        vm.serializeAddress(k, "tWBTC", address(r.tWBTC));
        vm.serializeAddress(k, "tUSDC", address(r.tUSDC));
        vm.serializeAddress(k, "btcUsdFeed", r.btcUsdFeed);
        vm.serializeAddress(k, "usdcUsdFeed", r.usdcUsdFeed);
        vm.serializeAddress(k, "oracleSwapAdapter", address(r.adapter));
        vm.serializeAddress(k, "frogVaultFactory", address(r.factory));
        vm.serializeAddress(k, "frogVault", address(r.vault));
        vm.serializeUint(k, "grantId", r.grantId);
        vm.serializeBytes(k, "route", r.route);
        vm.serializeUint(k, "tradeAmountIn", c.tradeAmount);
        vm.serializeUint(k, "tradeAmountOut", r.amountOut);
        vm.serializeUint(k, "overLimitAmountIn", c.overLimitAmount);
        vm.serializeBytes32(k, "overLimitError", bytes32(r.overLimitError));
        vm.serializeBytes32(k, "revokedError", bytes32(r.revokedError));
        return vm.serializeString(
            k,
            "transactions",
            string.concat(
                "See contracts/broadcast/HederaDemo.s.sol/", vm.toString(block.chainid), "/run-latest.json for hashes"
            )
        );
    }
}
