// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {FrogVault} from "@frogfarm/FrogVault.sol";
import {AaveV3SupplyAdapter, IAaveV3Pool} from "../src/AaveV3SupplyAdapter.sol";
import {AaveBaseSepolia as A, IFrogVaultOwner} from "../script/OwnerCalls.sol";

interface IAaveFaucet {
    function mint(address token, address to, uint256 amount) external returns (uint256);
}

interface IFrogVaultFactory {
    function createVault(address owner) external returns (address vault);
}

interface IVaultViews {
    function priceFloor(uint256 grantId, uint256 amountIn) external view returns (bool oracleChecked, uint256 floor);
}

/// @notice AaveV3SupplyAdapter against the real Aave V3 Pool, aUSDC, faucet and Chainlink USDC / USD feed on Base
/// Sepolia, driven through real FrogVaults: a new vault from the deployed factory (the code the demo vault will run),
/// the existing deployed demo vault 0xdaef…dfac, and FrogVault from contracts/src on main. Owner calls come from
/// script/OwnerCalls.sol; test_fork_ownerCallsFile_exactBytes applies the exact bytes in OWNER-CALLS.md through the
/// deployed adapter. Owner and operator are pranked; nothing is broadcast.
/// @dev Run with:
///   BASE_SEPOLIA_FORK_TESTS=true forge test --match-path test/AaveV3SupplyAdapter.fork.t.sol -vv
/// Set BASE_SEPOLIA_RPC_URL to override the public RPC.
contract AaveV3SupplyAdapterForkTest is Test {
    uint256 internal constant FORK_BLOCK = 67_664_000;
    /// @dev The adapter deployed by tx 0x4efb6caa88043ae4f334551a49f410107b88e280c85e4e6737c29a00a0fdcee1 in block
    /// 67_666_133.
    address internal constant DEPLOYED_ADAPTER = 0x53f83578D4CB189659D8ec6192879Cc6A6f47736;
    uint256 internal constant DEPLOYED_BLOCK = 67_666_200;
    /// @dev The grant expiry in OWNER-CALLS.md, 2026-12-08 00:00 UTC.
    uint64 internal constant OWNER_CALLS_EXPIRY = 1_796_688_000;
    address internal constant DEMO_OWNER = 0xE56F8aa50A51d126c059fD18A1Cb0b80d3BfFceF;
    address internal constant BYO_OPERATOR = 0xd24FdD231236A1DdDF7b8313215Fd611405c92f2;
    address internal constant HOUSE_OPERATOR = 0x8959eCE1CC5B6B330598141D82258E96c45Fd05b;
    address internal constant EXISTING_VAULT = 0xdaEF0Be67d14959824D99ED4Dc8B51fABd58DfaC;
    address internal constant EXISTING_OWNER = 0x53aa6424FBDc2AB89A00A39fbdBeDaCb6dcb92c9;

    AaveV3SupplyAdapter internal adapter;
    IERC20 internal usdc = IERC20(A.USDC);
    IERC20 internal aUsdc = IERC20(A.A_USDC);

    function setUp() public {
        if (!vm.envOr("BASE_SEPOLIA_FORK_TESTS", false)) vm.skip(true);
        vm.createSelectFork(vm.envOr("BASE_SEPOLIA_RPC_URL", string("https://sepolia.base.org")), FORK_BLOCK);
        adapter = new AaveV3SupplyAdapter(IAaveV3Pool(A.POOL), A.USDC, A.A_USDC);
    }

    /// @dev Applies owner calls built by script/OwnerCalls.sol, in the order the owner signs them, for the adapter
    /// under test and an expiry three days after the fork block, then funds the vault from the faucet. These are the
    /// same builder and values as OWNER-CALLS.md but not its exact bytes, which name the deployed adapter and a fixed
    /// expiry; test_fork_ownerCallsFile_exactBytes applies those.
    function _setUpVault(address vault, address owner, address operator) internal returns (uint256 supplyId) {
        bytes[] memory calls = new bytes[](3);
        calls[0] = A.setTokensCall();
        calls[1] = A.setAdapterCall(address(adapter));
        calls[2] = A.grantCall(operator, address(adapter), uint64(block.timestamp + 3 days));
        return _applyOwnerCalls(vault, owner, calls);
    }

    function _applyOwnerCalls(address vault, address owner, bytes[] memory calls) internal returns (uint256 supplyId) {
        supplyId = IFrogVaultOwner(vault).nextGrantId();
        for (uint256 i; i < calls.length; ++i) {
            vm.prank(owner);
            (bool ok,) = vault.call(calls[i]);
            assertTrue(ok, "owner call reverted");
        }
        // The open Aave faucet mints test USDC to anyone; this is the ready-to-run funding step.
        IAaveFaucet(A.FAUCET).mint(A.USDC, vault, A.BUDGET);
    }

    function _assertNothingLeft(address vault) internal view {
        assertEq(usdc.allowance(vault, address(adapter)), 0, "vault USDC allowance left");
        assertEq(aUsdc.allowance(vault, address(adapter)), 0, "vault aUSDC allowance left");
        assertEq(usdc.allowance(address(adapter), A.POOL), 0, "adapter Pool allowance left");
        assertEq(usdc.balanceOf(address(adapter)), 0, "adapter kept USDC");
        assertEq(aUsdc.balanceOf(address(adapter)), 0, "adapter kept aUSDC");
    }

    /// @dev Supply 10 USDC, an hour of interest, then withdraw every aUSDC the vault holds, up to the 10 cap.
    function _roundTrip(address vault, address operator, uint256 supplyId) internal {
        IFrogVaultOwner v = IFrogVaultOwner(vault);
        uint256 usdc0 = usdc.balanceOf(vault);
        uint256 a0 = aUsdc.balanceOf(vault);

        (, uint256 floorIn) = IVaultViews(vault).priceFloor(supplyId, A.PER_TRADE);
        assertGt(floorIn, A.PER_TRADE * 97 / 100, "floor is about 1:1 less the 2% spread");
        vm.prank(operator);
        uint256 out = v.execute(supplyId, A.PER_TRADE, 0, A.route(A.SUPPLY), block.timestamp + 10 minutes);
        assertEq(usdc0 - usdc.balanceOf(vault), A.PER_TRADE, "vault paid exactly 10 USDC");
        assertEq(aUsdc.balanceOf(vault) - a0, out, "aUSDC landed in the vault");
        assertGe(out, floorIn, "floor met");
        assertGe(out + 1, A.PER_TRADE, "supply is 1:1 within a unit");
        _assertNothingLeft(vault);

        vm.warp(block.timestamp + 1 hours);
        vm.roll(block.number + 1800);
        uint256 aIn = aUsdc.balanceOf(vault) - a0;
        if (aIn > A.PER_TRADE) aIn = A.PER_TRADE;
        uint256 usdc1 = usdc.balanceOf(vault);
        uint256 aBefore = aUsdc.balanceOf(vault);
        (, uint256 floorOut) = IVaultViews(vault).priceFloor(supplyId + 1, aIn);
        vm.prank(operator);
        out = v.execute(supplyId + 1, aIn, 0, A.route(A.WITHDRAW), block.timestamp + 10 minutes);
        assertLe(aBefore - aUsdc.balanceOf(vault), aIn, "vault lost no more aUSDC than amountIn");
        assertEq(usdc.balanceOf(vault) - usdc1, out, "USDC landed in the vault");
        assertGe(out, floorOut, "floor met");
        assertGe(out + 2, aIn, "withdraw is 1:1 within rounding");
        _assertNothingLeft(vault);
    }

    /// @notice The demo path: a new vault from the deployed Base Sepolia factory, owned by the demo MetaMask account,
    /// run by the BYO agent's operator.
    function test_fork_freshFactoryVault_byoOperator() public {
        address vault = IFrogVaultFactory(A.VAULT_FACTORY).createVault(DEMO_OWNER);
        assertEq(IFrogVaultOwner(vault).owner(), DEMO_OWNER);
        uint256 id = _setUpVault(vault, DEMO_OWNER, BYO_OPERATOR);
        _roundTrip(vault, BYO_OPERATOR, id);
    }

    /// @notice The adapter deployed on Base Sepolia is this source.
    function test_fork_deployedAdapter_matchesSource() public {
        vm.createSelectFork(vm.envOr("BASE_SEPOLIA_RPC_URL", string("https://sepolia.base.org")), DEPLOYED_BLOCK);
        AaveV3SupplyAdapter local = new AaveV3SupplyAdapter(IAaveV3Pool(A.POOL), A.USDC, A.A_USDC);
        assertEq(DEPLOYED_ADAPTER.code, address(local).code, "deployed runtime code differs from this source");
    }

    /// @notice The exact bytes in OWNER-CALLS.md, for the deployed adapter and expiry 1796688000, checked by hash and
    /// applied to new factory vaults owned by the demo account: the separate calls with the BYO operator (3a), and
    /// setAdapter then the multicall with the house operator (3b). Each vault then round-trips through the deployed
    /// adapter.
    function test_fork_ownerCallsFile_exactBytes() public {
        vm.createSelectFork(vm.envOr("BASE_SEPOLIA_RPC_URL", string("https://sepolia.base.org")), DEPLOYED_BLOCK);
        adapter = AaveV3SupplyAdapter(DEPLOYED_ADAPTER);

        bytes memory setTokens = A.setTokensCall();
        bytes memory setAdapter = A.setAdapterCall(DEPLOYED_ADAPTER);
        bytes memory grantByo = A.grantCall(BYO_OPERATOR, DEPLOYED_ADAPTER, OWNER_CALLS_EXPIRY);
        bytes memory grantHouse = A.grantCall(HOUSE_OPERATOR, DEPLOYED_ADAPTER, OWNER_CALLS_EXPIRY);
        bytes[] memory batch = new bytes[](2);
        batch[0] = setTokens;
        batch[1] = grantHouse;
        bytes memory multicallHouse = abi.encodeCall(IFrogVaultOwner.multicall, (batch));
        batch[1] = grantByo;
        bytes memory multicallByo = abi.encodeCall(IFrogVaultOwner.multicall, (batch));

        // keccak256 of each hex block in OWNER-CALLS.md, in file order.
        assertEq(keccak256(setTokens), 0x93c7ccfffd42432a6928f84d69f6c19b5425004610f55f1a0f6a509580040c54, "1");
        assertEq(keccak256(setAdapter), 0x9caa5aebcb5ebe0a4f5eaacee582ab1b9f88827b149709127f9cebd5067fe1c4, "2");
        assertEq(keccak256(grantByo), 0xb06b8366b61bf1d2b6cec69a6e1efd6f59891f0006325c9770af37ec061c3e6e, "3a");
        assertEq(keccak256(multicallByo), 0xdc176bbdb7cfe65b51dbbb001f505d52e7f6736843a64a437eafb11924d9042f, "1+3a");
        assertEq(keccak256(grantHouse), 0xc4f40eb9687a96828223e126aafb1ea359219bd2c50d58c95390e3f7c417bfdb, "3b");
        assertEq(keccak256(multicallHouse), 0x349b5510df474916e8b8f30c02533e881dd244da9606ea7185412a9d3ddca60a, "1+3b");

        address byoVault = IFrogVaultFactory(A.VAULT_FACTORY).createVault(DEMO_OWNER);
        bytes[] memory calls = new bytes[](3);
        (calls[0], calls[1], calls[2]) = (setTokens, setAdapter, grantByo);
        uint256 id = _applyOwnerCalls(byoVault, DEMO_OWNER, calls);
        _roundTrip(byoVault, BYO_OPERATOR, id);

        address houseVault = IFrogVaultFactory(A.VAULT_FACTORY).createVault(DEMO_OWNER);
        calls = new bytes[](2);
        (calls[0], calls[1]) = (setAdapter, multicallHouse);
        id = _applyOwnerCalls(houseVault, DEMO_OWNER, calls);
        _roundTrip(houseVault, HOUSE_OPERATOR, id);
    }

    /// @notice The same calls on the existing deployed demo vault and the house operator.
    function test_fork_existingDeployedVault_houseOperator() public {
        uint256 id = _setUpVault(EXISTING_VAULT, EXISTING_OWNER, HOUSE_OPERATOR);
        _roundTrip(EXISTING_VAULT, HOUSE_OPERATOR, id);
    }

    /// @notice FrogVault from contracts/src on main, with the mandatory oracle check on.
    function test_fork_mainFrogVault_requireOracle() public {
        address owner = makeAddr("owner");
        FrogVault vault = new FrogVault(owner, address(0), true);
        uint256 id = _setUpVault(address(vault), owner, BYO_OPERATOR);
        _roundTrip(address(vault), BYO_OPERATOR, id);
    }

    /// @notice Many odd withdrawal sizes against the live aUSDC index: none trips the vault's OverSpent check.
    function test_fork_withdrawRoundingNeverOverSpends() public {
        address owner = makeAddr("owner");
        FrogVault vault = new FrogVault(owner, address(0), true);
        uint256 supplyId = _setUpVault(address(vault), owner, BYO_OPERATOR);
        vm.prank(BYO_OPERATOR);
        vault.execute(supplyId, A.PER_TRADE, 0, A.route(A.SUPPLY), block.timestamp + 10 minutes);

        // A dedicated grant with a high rate limit, so many small withdrawals fit in one window.
        IFrogVaultOwner.GrantParams[] memory g =
            A.grants(BYO_OPERATOR, address(adapter), uint64(block.timestamp + 1 days));
        g[1].maxExecutionsPerWindow = 100;
        IFrogVaultOwner.GrantParams[] memory one = new IFrogVaultOwner.GrantParams[](1);
        one[0] = g[1];
        vm.prank(owner);
        uint256 wid = IFrogVaultOwner(address(vault)).grant(one)[0];

        uint256[12] memory sizes =
            [uint256(5), 7, 13, 101, 999, 99_999, 333_333, 1_000_001, 1_234_567, 2_222_221, 777_777, 999_999];
        for (uint256 i; i < sizes.length; ++i) {
            vm.warp(block.timestamp + 97);
            uint256 aBefore = aUsdc.balanceOf(address(vault));
            uint256 uBefore = usdc.balanceOf(address(vault));
            vm.prank(BYO_OPERATOR);
            try vault.execute(wid, sizes[i], 0, A.route(A.WITHDRAW), block.timestamp + 10 minutes) returns (
                uint256 out
            ) {
                assertLe(aBefore - aUsdc.balanceOf(address(vault)), sizes[i], "OverSpent");
                assertEq(usdc.balanceOf(address(vault)) - uBefore, out);
                assertGe(out + 2, sizes[i]);
            } catch {
                // A unit or two of Aave rounding is more than the 2% floor slack only on dust-sized trades (under
                // 100 raw units, 0.0001 USDC). The floor then refuses the trade, which is the vault protecting itself.
                assertLt(sizes[i], 100, "a real-sized withdrawal reverted");
                assertEq(aUsdc.balanceOf(address(vault)), aBefore);
            }
            _assertNothingLeft(address(vault));
        }
    }

    /// @notice Another operator, the other direction's route, or more than the per-trade cap cannot use a grant.
    function test_fork_grantsBindOperatorAndRoute() public {
        address owner = makeAddr("owner");
        FrogVault vault = new FrogVault(owner, address(0), true);
        uint256 id = _setUpVault(address(vault), owner, BYO_OPERATOR);
        vm.prank(HOUSE_OPERATOR);
        vm.expectRevert(FrogVault.NotOperator.selector);
        vault.execute(id, A.PER_TRADE, 0, A.route(A.SUPPLY), block.timestamp + 10 minutes);

        bytes memory withdrawRoute = A.route(A.WITHDRAW);
        vm.prank(BYO_OPERATOR);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.RouteNotAllowed.selector, keccak256(withdrawRoute)));
        vault.execute(id, A.PER_TRADE, 0, withdrawRoute, block.timestamp + 10 minutes);

        vm.prank(BYO_OPERATOR);
        vm.expectRevert(FrogVault.AmountAboveTradeLimit.selector);
        vault.execute(id, A.PER_TRADE + 1, 0, A.route(A.SUPPLY), block.timestamp + 10 minutes);
    }
}
