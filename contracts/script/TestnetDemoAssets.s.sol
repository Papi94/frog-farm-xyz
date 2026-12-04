// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {console} from "forge-std/console.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {FrogVault} from "../src/FrogVault.sol";
import {FrogVaultFactory} from "../src/FrogVaultFactory.sol";
import {TestnetFaucet} from "../src/TestnetFaucet.sol";
import {DemoToken} from "../src/demo/DemoToken.sol";
import {OracleSwapAdapter} from "../src/demo/OracleSwapAdapter.sol";
import {ChainConfig} from "./ChainConfig.sol";

/// @notice DEMO / TESTNET ONLY. The Hedera testnet demo asset set on any supported testnet, in one owner broadcast:
/// owner-mintable DemoTokens priced by the chain's real Chainlink USD feeds, an OracleSwapAdapter that fills from its
/// own inventory at the feed price less a spread, and a funded TestnetFaucet for tUSDC and tWBTC. It exists because a
/// testnet Uniswap pool's price does not track Chainlink, so a vault's oracle floor rejects its buys.
/// @dev The token set matches the Hedera testnet demo (HederaDemo + HederaBasketTokens) for every asset that has a
/// live Chainlink USD feed on the chain: tUSDC, tWBTC, tWETH and tLINK. Hedera's tHBAR is left out where there is no
/// HBAR / USD feed. Feeds and the sequencer uptime feed come from `deploy/chains.json` (`.chainlink`). It runs only on
/// the chains TestnetFaucet accepts (Hedera testnet and Base Sepolia), and refuses a chain whose `.demo.tUSDC.address`
/// is already set, so it cannot deploy a second set by accident.
///
/// Base Sepolia (deploy/records/84532/testnet-demo-1796410972.json): the owner later required every Base trade to go
/// through Uniswap, so only tUSDC, tWBTC and the faucet are in use there. They trade through the UniswapV3Adapter and
/// the pool from BaseSepoliaUniswapPool.s.sol; the OracleSwapAdapter, tWETH and tLINK this run deployed are retired
/// (deploy/chains.json `.demo.retired`).
///
/// After the broadcast it checks, against the live feeds, that every token quotes into tUSDC, that the faucet holds
/// its funding, and, in a local simulation that is never broadcast, that a FrogVault granted the demo routes can buy
/// and sell each asset through the adapter at or above the vault's oracle floor. Any failure reverts the run.
contract TestnetDemoAssets is ChainConfig {
    uint256 internal constant HEDERA_TESTNET_CHAIN_ID = 296;
    uint256 internal constant BASE_SEPOLIA_CHAIN_ID = 84_532;

    /// @dev The feeds' 24 h heartbeat plus one hour, as for the Hedera demo.
    uint32 public constant MAX_STALENESS = 25 hours;
    /// @dev Below the vault's 200 bps combined oracle spread (100 bps per token), as on Hedera.
    uint16 public constant ADAPTER_SPREAD_BPS = 50;
    /// @dev The recommended default vault token spread.
    uint16 public constant TOKEN_SPREAD_BPS = 100;

    uint256 public constant CLAIM_TUSDC = 1_000e6;
    uint256 public constant CLAIM_TWBTC = 0.01e8;
    uint256 public constant FAUCET_TUSDC = 1_000_000e6;
    uint256 public constant FAUCET_TWBTC = 10e8;

    /// @dev Simulated vault trade size in tUSDC.
    uint256 internal constant SIM_TRADE_TUSDC = 50e6;

    struct Asset {
        string name;
        string symbol;
        uint8 decimals;
        address feed;
        uint256 inventory;
    }

    struct Result {
        OracleSwapAdapter adapter;
        TestnetFaucet faucet;
        DemoToken[] tokens;
        /// @dev tUSDC (raw) for one whole token of each asset; tokens[0] is tUSDC itself.
        uint256[] quotes;
        /// @dev Simulated vault buy (tUSDC in -> asset out) and sell (asset out -> tUSDC) per asset; index 0 unused.
        uint256[] simBuyOut;
        uint256[] simSellOut;
    }

    error UnsupportedChain(uint256 chainId);
    error AlreadyDeployed(address tUSDC);
    error ZeroQuote(string symbol);
    error FundingMismatch(address token, uint256 balance, uint256 expected);
    error FaucetMisconfigured(address faucet);
    error BelowFloor(string symbol, uint256 amountOut, uint256 floor);

    /// @notice The asset set. tokens[0] must be the stable (tUSDC) and tokens[1] tWBTC: the faucet pays those two.
    /// Names, symbols and decimals equal the Hedera testnet demo. Inventory is a few tens of thousands of dollars per
    /// asset at December 2026 testnet prices, so the hosted fleet can trade for a long time before a top-up.
    function assets(address usdcUsd, address btcUsd, address ethUsd, address linkUsd)
        public
        pure
        returns (Asset[] memory a)
    {
        a = new Asset[](4);
        a[0] = Asset("Frog Farm Demo USDC", "tUSDC", 6, usdcUsd, 100_000e6);
        a[1] = Asset("Frog Farm Demo Wrapped BTC", "tWBTC", 8, btcUsd, 1e8);
        a[2] = Asset("Frog Farm Demo Wrapped ETH", "tWETH", 18, ethUsd, 20e18);
        a[3] = Asset("Frog Farm Demo Chainlink", "tLINK", 18, linkUsd, 5_000e18);
    }

    function run() external returns (Result memory r) {
        uint256 id = block.chainid;
        (address sequencer, Asset[] memory a) = _config(id);
        r = deploy(msg.sender, sequencer, a);
        (r.simBuyOut, r.simSellOut) = simulateVaultTrades(msg.sender, sequencer, r);

        console.log("chain", id);
        console.log("owner", msg.sender);
        console.log("OracleSwapAdapter", address(r.adapter));
        console.log("TestnetFaucet", address(r.faucet));
        for (uint256 i; i < a.length; ++i) {
            console.log(a[i].symbol, address(r.tokens[i]));
            console.log("  tUSDC per whole token (raw, 6 decimals)", r.quotes[i]);
            if (i > 0) {
                console.log("  simulated vault buy: 50 tUSDC ->", r.simBuyOut[i]);
                console.log("  simulated vault sell of that amount -> tUSDC", r.simSellOut[i]);
            }
        }
        if (_isBroadcasting()) {
            console.log("record", _writeRecord(_record(msg.sender, sequencer, a, r), "testnet-demo"));
            console.log("record", _writeRecord(_faucetRecord(msg.sender, r), "testnet-faucet"));
        }
    }

    /// @notice Broadcasts as `owner`: the tokens, the adapter with every feed, the adapter inventory, and the funded
    /// faucet. Then checks the quotes and the faucet against the live chain.
    function deploy(address owner, address sequencer, Asset[] memory a) public returns (Result memory r) {
        r.tokens = new DemoToken[](a.length);
        r.quotes = new uint256[](a.length);
        vm.startBroadcast(owner);
        for (uint256 i; i < a.length; ++i) {
            r.tokens[i] = new DemoToken(a[i].name, a[i].symbol, a[i].decimals, owner);
        }
        r.adapter = new OracleSwapAdapter(owner, sequencer, ADAPTER_SPREAD_BPS);
        for (uint256 i; i < a.length; ++i) {
            r.adapter.setFeed(address(r.tokens[i]), a[i].feed, MAX_STALENESS);
            r.tokens[i].mint(address(r.adapter), a[i].inventory);
        }
        DemoToken tUSDC = r.tokens[0];
        DemoToken tWBTC = r.tokens[1];
        r.faucet = new TestnetFaucet(owner, IERC20(address(tUSDC)), IERC20(address(tWBTC)), CLAIM_TUSDC, CLAIM_TWBTC);
        tUSDC.mint(address(r.faucet), FAUCET_TUSDC);
        tWBTC.mint(address(r.faucet), FAUCET_TWBTC);
        vm.stopBroadcast();

        r.quotes[0] = 10 ** a[0].decimals;
        for (uint256 i = 1; i < a.length; ++i) {
            r.quotes[i] = r.adapter.quote(address(r.tokens[i]), address(tUSDC), 10 ** a[i].decimals);
            if (r.quotes[i] == 0) revert ZeroQuote(a[i].symbol);
        }
        for (uint256 i; i < a.length; ++i) {
            _checkBalance(r.tokens[i], address(r.adapter), a[i].inventory);
        }
        _checkBalance(tUSDC, address(r.faucet), FAUCET_TUSDC);
        _checkBalance(tWBTC, address(r.faucet), FAUCET_TWBTC);
        if (r.faucet.amountA() != CLAIM_TUSDC || r.faucet.amountB() != CLAIM_TWBTC || r.faucet.owner() != owner) {
            revert FaucetMisconfigured(address(r.faucet));
        }
    }

    /// @notice LOCAL SIMULATION ONLY, never broadcast. A fresh vault owned by `owner`, funded with tUSDC, grants itself
    /// a buy and a sell route per asset through the adapter, then buys 50 tUSDC of each asset and sells the proceeds
    /// back, each at the vault's own oracle floor. Reverts if any fill is below the floor.
    function simulateVaultTrades(address owner, address sequencer, Result memory r)
        public
        returns (uint256[] memory buyOut, uint256[] memory sellOut)
    {
        uint256 n = r.tokens.length;
        buyOut = new uint256[](n);
        sellOut = new uint256[](n);
        DemoToken tUSDC = r.tokens[0];
        FrogVault vault = new FrogVaultFactory(sequencer).createVault(owner);
        address[] memory feeds = new address[](n);
        for (uint256 i; i < n; ++i) {
            (feeds[i],) = r.adapter.feeds(address(r.tokens[i]));
        }

        vm.startPrank(owner);
        tUSDC.mint(address(vault), SIM_TRADE_TUSDC * n);
        FrogVault.TokenSetting[] memory settings = new FrogVault.TokenSetting[](n);
        for (uint256 i; i < n; ++i) {
            settings[i] = FrogVault.TokenSetting({
                token: address(r.tokens[i]),
                config: FrogVault.TokenConfig({
                    allowed: true,
                    oracleCheckDisabled: false,
                    feed: feeds[i],
                    maxSpreadBps: TOKEN_SPREAD_BPS,
                    maxStaleness: MAX_STALENESS
                })
            });
        }
        vault.setAdapter(address(r.adapter), true);
        vault.setTokens(settings);
        FrogVault.GrantParams[] memory grants = new FrogVault.GrantParams[](2 * (n - 1));
        for (uint256 i = 1; i < n; ++i) {
            grants[2 * (i - 1)] = _grant(owner, address(r.adapter), address(tUSDC), address(r.tokens[i]));
            grants[2 * (i - 1) + 1] = _grant(owner, address(r.adapter), address(r.tokens[i]), address(tUSDC));
        }
        uint256[] memory ids = vault.grant(grants);
        for (uint256 i = 1; i < n; ++i) {
            (buyOut[i], sellOut[i]) = _roundTrip(vault, ids[2 * (i - 1)], tUSDC, r.tokens[i]);
        }
        vm.stopPrank();
    }

    function _grant(address operator, address adapter, address tokenIn, address tokenOut)
        internal
        view
        returns (FrogVault.GrantParams memory)
    {
        bytes32[] memory routeHashes = new bytes32[](1);
        routeHashes[0] = keccak256(abi.encodePacked(tokenIn, tokenOut));
        return FrogVault.GrantParams({
            operator: operator,
            adapter: adapter,
            tokenIn: tokenIn,
            tokenOut: tokenOut,
            maxAmountPerTrade: type(uint128).max,
            totalBudget: type(uint128).max,
            expiry: uint64(block.timestamp + 1 days),
            maxExecutionsPerWindow: 10,
            windowSeconds: 1 hours,
            routeHashes: routeHashes
        });
    }

    /// @dev Buys `asset` for SIM_TRADE_TUSDC on grant `buyId`, then sells all of it back on grant `buyId + 1`.
    function _roundTrip(FrogVault vault, uint256 buyId, DemoToken tUSDC, DemoToken asset)
        internal
        returns (uint256 bought, uint256 soldFor)
    {
        bought = _execute(vault, buyId, SIM_TRADE_TUSDC, abi.encodePacked(address(tUSDC), address(asset)));
        if (bought == 0) revert BelowFloor(asset.symbol(), 0, 0);
        soldFor = _execute(vault, buyId + 1, bought, abi.encodePacked(address(asset), address(tUSDC)));
    }

    function _execute(FrogVault vault, uint256 grantId, uint256 amountIn, bytes memory route)
        internal
        returns (uint256 amountOut)
    {
        (, uint256 floor) = vault.priceFloor(grantId, amountIn);
        amountOut = vault.execute(grantId, amountIn, floor, route, block.timestamp + 10 minutes);
        if (amountOut < floor || amountOut == 0) revert BelowFloor("", amountOut, floor);
    }

    function _checkBalance(DemoToken token, address holder, uint256 expected) internal view {
        uint256 balance = token.balanceOf(holder);
        if (balance != expected) revert FundingMismatch(address(token), balance, expected);
    }

    /// @dev The sequencer feed and the asset list with the chain's feeds from deploy/chains.json.
    function _config(uint256 id) internal view returns (address sequencer, Asset[] memory a) {
        if (id != BASE_SEPOLIA_CHAIN_ID && id != HEDERA_TESTNET_CHAIN_ID) revert UnsupportedChain(id);
        string memory json = _chainsJson();
        if (!_isConfigured(json, id)) revert UnconfiguredChain(id);
        address existing = _configAddress(json, id, ".demo.tUSDC.address");
        if (existing != address(0)) revert AlreadyDeployed(existing);
        sequencer = _configAddress(json, id, ".sequencerUptimeFeed");
        a = assets(
            _configAddress(json, id, ".chainlink.USDC_USD"),
            _configAddress(json, id, ".chainlink.BTC_USD"),
            _configAddress(json, id, ".chainlink.ETH_USD"),
            _configAddress(json, id, ".chainlink.LINK_USD")
        );
        for (uint256 i; i < a.length; ++i) {
            if (a[i].feed == address(0)) revert UnconfiguredChain(id);
        }
    }

    function _record(address owner, address sequencer, Asset[] memory a, Result memory r)
        internal
        returns (string memory)
    {
        string memory k = "testnet-demo";
        vm.serializeUint(k, "schemaVersion", 1);
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeUint(k, "blockNumber", block.number);
        vm.serializeUint(k, "timestamp", block.timestamp);
        vm.serializeAddress(k, "owner", owner);
        vm.serializeAddress(k, "sequencerUptimeFeed", sequencer);
        vm.serializeAddress(k, "oracleSwapAdapter", address(r.adapter));
        vm.serializeUint(k, "adapterSpreadBps", ADAPTER_SPREAD_BPS);
        vm.serializeUint(k, "maxStalenessSeconds", MAX_STALENESS);
        vm.serializeAddress(k, "testnetFaucet", address(r.faucet));
        for (uint256 i; i < a.length; ++i) {
            string memory t = a[i].symbol;
            vm.serializeAddress(t, "address", address(r.tokens[i]));
            vm.serializeString(t, "name", a[i].name);
            vm.serializeUint(t, "decimals", a[i].decimals);
            vm.serializeAddress(t, "chainlinkUsdFeed", a[i].feed);
            vm.serializeUint(t, "adapterInventory", a[i].inventory);
            if (i > 0) {
                vm.serializeUint(t, "simulatedVaultBuyOutFor50TUSDC", r.simBuyOut[i]);
                vm.serializeUint(t, "simulatedVaultSellBackTUSDC", r.simSellOut[i]);
            }
            string memory obj = vm.serializeUint(t, "quoteTUSDCPerToken", r.quotes[i]);
            vm.serializeString(k, t, obj);
        }
        return vm.serializeString(
            k,
            "transactions",
            string.concat(
                "See contracts/broadcast/TestnetDemoAssets.s.sol/", vm.toString(block.chainid), "/run-latest.json"
            )
        );
    }

    /// @dev The same shape as deploy/records/296/testnet-faucet-*.json.
    function _faucetRecord(address owner, Result memory r) internal returns (string memory) {
        string memory k = "testnet-faucet";
        vm.serializeUint(k, "schemaVersion", 1);
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeUint(k, "blockNumber", block.number);
        vm.serializeUint(k, "timestamp", block.timestamp);
        vm.serializeAddress(k, "owner", owner);
        vm.serializeAddress(k, "faucet", address(r.faucet));
        vm.serializeUint(k, "cooldownSeconds", r.faucet.COOLDOWN());
        vm.serializeString(k, "tUSDC", _faucetToken("faucet-tUSDC", r.tokens[0], CLAIM_TUSDC, FAUCET_TUSDC));
        vm.serializeString(k, "tWBTC", _faucetToken("faucet-tWBTC", r.tokens[1], CLAIM_TWBTC, FAUCET_TWBTC));
        return vm.serializeString(
            k,
            "transactions",
            string.concat(
                "See contracts/broadcast/TestnetDemoAssets.s.sol/", vm.toString(block.chainid), "/run-latest.json"
            )
        );
    }

    function _faucetToken(string memory key, DemoToken token, uint256 claimAmount, uint256 funded)
        internal
        returns (string memory)
    {
        vm.serializeAddress(key, "address", address(token));
        vm.serializeUint(key, "decimals", token.decimals());
        vm.serializeUint(key, "claimAmount", claimAmount);
        return vm.serializeUint(key, "funded", funded);
    }
}
