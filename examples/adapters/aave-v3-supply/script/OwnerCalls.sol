// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice The FrogVault owner functions used here. The ABI is the same in the deployed Base Sepolia vaults
/// (factory 0x725Ac6355fA3D7D0A722f2b32021916a16837B16) and in contracts/src/FrogVault.sol on main.
interface IFrogVaultOwner {
    struct TokenConfig {
        bool allowed;
        bool oracleCheckDisabled;
        address feed;
        uint16 maxSpreadBps;
        uint32 maxStaleness;
    }

    struct TokenSetting {
        address token;
        TokenConfig config;
    }

    struct GrantParams {
        address operator;
        address adapter;
        address tokenIn;
        address tokenOut;
        uint256 maxAmountPerTrade;
        uint256 totalBudget;
        uint64 expiry;
        uint32 maxExecutionsPerWindow;
        uint32 windowSeconds;
        bytes32[] routeHashes;
    }

    function setTokens(TokenSetting[] calldata settings) external;
    function setAdapter(address adapter, bool enabled) external;
    function grant(GrantParams[] calldata params) external returns (uint256[] memory grantIds);
    function execute(uint256 grantId, uint256 amountIn, uint256 minAmountOut, bytes calldata route, uint256 deadline)
        external
        returns (uint256 amountOut);
    function multicall(bytes[] calldata data) external returns (bytes[] memory results);
    function owner() external view returns (address);
    function nextGrantId() external view returns (uint256);
}

/// @notice The owner calls that let a vault lend USDC on Aave V3 Base Sepolia through AaveV3SupplyAdapter. Shared by
/// the fork tests and script/PrepareOwnerCalls.s.sol, so the calldata handed to the owner is the calldata tested.
library AaveBaseSepolia {
    address internal constant POOL = 0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27;
    address internal constant USDC = 0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f; // Aave test USDC, 6 decimals
    address internal constant A_USDC = 0x10F1A9D11CDf50041f3f8cB7191CBE2f31750ACC; // aBasSepUSDC, 6 decimals
    address internal constant FAUCET = 0xD9145b5F45Ad4519c7ACcD6E0A4A82e83bB8A6Dc; // Aave testnet faucet, open
    address internal constant USDC_USD_FEED = 0xd30e2101a97dcbAeBCBC04F14C3f624E67A35165; // Chainlink, 8 decimals
    address internal constant VAULT_FACTORY = 0x725Ac6355fA3D7D0A722f2b32021916a16837B16;

    uint32 internal constant MAX_STALENESS = 90_000; // 24 h heartbeat + 1 h, as in deploy/chains.json
    uint16 internal constant SPREAD_BPS = 100; // per token, so a 2% floor slack on each leg
    uint256 internal constant PER_TRADE = 10e6; // 10 USDC
    uint256 internal constant BUDGET = 30e6; // 30 USDC
    uint32 internal constant MAX_PER_WINDOW = 4;
    uint32 internal constant WINDOW = 6 hours;

    uint8 internal constant SUPPLY = 1;
    uint8 internal constant WITHDRAW = 2;

    function route(uint8 direction) internal pure returns (bytes memory) {
        return abi.encode(direction, POOL);
    }

    function tokenSettings() internal pure returns (IFrogVaultOwner.TokenSetting[] memory s) {
        s = new IFrogVaultOwner.TokenSetting[](2);
        // aUSDC is redeemable 1:1 for USDC, so it reuses the USDC / USD feed.
        s[0] = IFrogVaultOwner.TokenSetting(
            USDC, IFrogVaultOwner.TokenConfig(true, false, USDC_USD_FEED, SPREAD_BPS, MAX_STALENESS)
        );
        s[1] = IFrogVaultOwner.TokenSetting(
            A_USDC, IFrogVaultOwner.TokenConfig(true, false, USDC_USD_FEED, SPREAD_BPS, MAX_STALENESS)
        );
    }

    /// @dev Two grants: [0] supply USDC -> aUSDC, [1] withdraw aUSDC -> USDC. Each 10 per trade, 30 budget.
    function grants(address operator, address adapter, uint64 expiry)
        internal
        pure
        returns (IFrogVaultOwner.GrantParams[] memory g)
    {
        g = new IFrogVaultOwner.GrantParams[](2);
        bytes32[] memory supplyRoute = new bytes32[](1);
        supplyRoute[0] = keccak256(route(SUPPLY));
        bytes32[] memory withdrawRoute = new bytes32[](1);
        withdrawRoute[0] = keccak256(route(WITHDRAW));
        g[0] = IFrogVaultOwner.GrantParams(
            operator, adapter, USDC, A_USDC, PER_TRADE, BUDGET, expiry, MAX_PER_WINDOW, WINDOW, supplyRoute
        );
        g[1] = IFrogVaultOwner.GrantParams(
            operator, adapter, A_USDC, USDC, PER_TRADE, BUDGET, expiry, MAX_PER_WINDOW, WINDOW, withdrawRoute
        );
    }

    function setTokensCall() internal pure returns (bytes memory) {
        return abi.encodeCall(IFrogVaultOwner.setTokens, (tokenSettings()));
    }

    function setAdapterCall(address adapter) internal pure returns (bytes memory) {
        return abi.encodeCall(IFrogVaultOwner.setAdapter, (adapter, true));
    }

    function grantCall(address operator, address adapter, uint64 expiry) internal pure returns (bytes memory) {
        return abi.encodeCall(IFrogVaultOwner.grant, (grants(operator, adapter, expiry)));
    }
}
