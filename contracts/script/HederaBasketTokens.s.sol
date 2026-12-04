// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {console} from "forge-std/console.sol";
import {DemoToken} from "../src/demo/DemoToken.sol";
import {OracleSwapAdapter} from "../src/demo/OracleSwapAdapter.sol";
import {ChainConfig} from "./ChainConfig.sol";

/// @notice DEMO / TESTNET ONLY. Adds basket test tokens to the Hedera testnet demo: one owner-mintable DemoToken per
/// asset that has a live Chainlink USD feed on Hedera testnet (ETH, HBAR, LINK), each registered with the existing
/// OracleSwapAdapter at its real feed and funded with adapter inventory. The adapter needs no contract change: it
/// prices any token from the feed set with `setFeed`.
/// @dev Reads the adapter, the quote token, and the feeds from `deploy/chains.json`. The broadcaster must own the
/// adapter. After the transactions it quotes one whole token of each asset into tUSDC through the live feeds and
/// reverts if any quote is zero, so a wrong feed or decimals fails the run.
contract HederaBasketTokens is ChainConfig {
    uint256 internal constant HEDERA_TESTNET_CHAIN_ID = 296;
    /// @dev The feeds' 24 h heartbeat plus one hour, as for tWBTC and tUSDC.
    uint32 internal constant MAX_STALENESS = 25 hours;

    struct Asset {
        string name;
        string symbol;
        uint8 decimals;
        address feed;
        uint256 inventory;
    }

    struct Result {
        DemoToken[] tokens;
        uint256[] quotes;
    }

    error UnsupportedChain(uint256 chainId);
    error NotAdapterOwner(address adapterOwner, address sender);
    error ZeroQuote(string symbol);

    /// @notice The basket assets. Decimals follow the real assets (ETH and LINK 18, HBAR 8). Inventory is roughly
    /// $1,000 of each at 2026-12-04 testnet prices.
    function basket(address ethUsd, address hbarUsd, address linkUsd) public pure returns (Asset[] memory a) {
        a = new Asset[](3);
        a[0] = Asset("Frog Farm Demo Wrapped ETH", "tWETH", 18, ethUsd, 0.65e18);
        a[1] = Asset("Frog Farm Demo HBAR", "tHBAR", 8, hbarUsd, 20_000e8);
        a[2] = Asset("Frog Farm Demo Chainlink", "tLINK", 18, linkUsd, 120e18);
    }

    function run() external returns (Result memory r) {
        if (block.chainid != HEDERA_TESTNET_CHAIN_ID) revert UnsupportedChain(block.chainid);
        string memory json = _chainsJson();
        uint256 id = block.chainid;
        OracleSwapAdapter adapter = OracleSwapAdapter(_configAddress(json, id, ".demo.oracleSwapAdapter"));
        address tUSDC = _configAddress(json, id, ".demo.tUSDC.address");
        Asset[] memory assets = basket(
            _configAddress(json, id, ".chainlink.ETH_USD"),
            _configAddress(json, id, ".chainlink.HBAR_USD"),
            _configAddress(json, id, ".chainlink.LINK_USD")
        );
        for (uint256 i; i < assets.length; ++i) {
            if (assets[i].feed == address(0)) revert UnconfiguredChain(id);
        }
        if (address(adapter) == address(0) || tUSDC == address(0)) revert UnconfiguredChain(id);

        r = deployBasket(msg.sender, adapter, tUSDC, assets);

        console.log("OracleSwapAdapter", address(adapter));
        for (uint256 i; i < assets.length; ++i) {
            console.log(assets[i].symbol, address(r.tokens[i]));
            console.log("  tUSDC per whole token (raw, 6 decimals)", r.quotes[i]);
        }
        if (_isBroadcasting()) {
            string memory path = _writeRecord(_record(msg.sender, adapter, tUSDC, assets, r), "hedera-basket-tokens");
            console.log("record", path);
        }
    }

    /// @notice Deploys each asset's DemoToken owned by `owner`, sets its feed on the adapter, and mints its inventory
    /// to the adapter, then checks each live quote into `quoteToken`.
    function deployBasket(address owner, OracleSwapAdapter adapter, address quoteToken, Asset[] memory assets)
        public
        returns (Result memory r)
    {
        if (adapter.owner() != owner) revert NotAdapterOwner(adapter.owner(), owner);
        r.tokens = new DemoToken[](assets.length);
        r.quotes = new uint256[](assets.length);
        vm.startBroadcast(owner);
        for (uint256 i; i < assets.length; ++i) {
            Asset memory a = assets[i];
            DemoToken t = new DemoToken(a.name, a.symbol, a.decimals, owner);
            adapter.setFeed(address(t), a.feed, MAX_STALENESS);
            t.mint(address(adapter), a.inventory);
            r.tokens[i] = t;
        }
        vm.stopBroadcast();
        for (uint256 i; i < assets.length; ++i) {
            r.quotes[i] = adapter.quote(address(r.tokens[i]), quoteToken, 10 ** assets[i].decimals);
            if (r.quotes[i] == 0) revert ZeroQuote(assets[i].symbol);
        }
    }

    function _record(address owner, OracleSwapAdapter adapter, address tUSDC, Asset[] memory assets, Result memory r)
        internal
        returns (string memory)
    {
        string memory k = "hedera-basket-tokens";
        vm.serializeUint(k, "schemaVersion", 1);
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeUint(k, "blockNumber", block.number);
        vm.serializeUint(k, "timestamp", block.timestamp);
        vm.serializeAddress(k, "owner", owner);
        vm.serializeAddress(k, "oracleSwapAdapter", address(adapter));
        vm.serializeAddress(k, "tUSDC", tUSDC);
        vm.serializeUint(k, "maxStalenessSeconds", MAX_STALENESS);
        for (uint256 i; i < assets.length; ++i) {
            string memory t = assets[i].symbol;
            vm.serializeAddress(t, "address", address(r.tokens[i]));
            vm.serializeString(t, "name", assets[i].name);
            vm.serializeUint(t, "decimals", assets[i].decimals);
            vm.serializeAddress(t, "chainlinkUsdFeed", assets[i].feed);
            vm.serializeUint(t, "adapterInventory", assets[i].inventory);
            string memory obj = vm.serializeUint(t, "quoteTUSDCPerToken", r.quotes[i]);
            vm.serializeString(k, t, obj);
        }
        return vm.serializeString(
            k,
            "transactions",
            string.concat(
                "See contracts/broadcast/HederaBasketTokens.s.sol/", vm.toString(block.chainid), "/run-latest.json"
            )
        );
    }
}
