// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {FrogVault} from "../../src/FrogVault.sol";
import {FrogVaultFactory} from "../../src/FrogVaultFactory.sol";
import {UniswapV4Adapter} from "../../src/adapters/UniswapV4Adapter.sol";

interface IStateView {
    function getSlot0(PoolId poolId)
        external
        view
        returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee);
}

interface IPositionManagerPoolKeys {
    function poolKeys(bytes25 poolId) external view returns (PoolKey memory);
}

/// @notice Swaps through live Base Uniswap v4 pools with Chainlink price floors: the NVDAc/USDC pool behind the
/// DynamicFee hook and the hookless GOOGLc/USDC pool.
/// @dev Run with Foundry >= 1.9 and `--network base` so Coinbase B20 stock tokens execute on the fork:
///   BASE_FORK_TESTS=true forge test --match-path 'test/fork/*' --network base --hardfork base:Denim
/// The tests skip unless BASE_FORK_TESTS is true. Set BASE_RPC_URL to override the public archive RPC.
contract BaseUniswapV4ForkTest is Test {
    uint256 internal constant FORK_BLOCK = 65_658_800;

    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant NVDAC = 0xb20000000000000000000078ee7ce2fE4908108C;
    address internal constant GOOGLC = 0xb2000000000000000000002D0BA3164cc74f58B7;
    address internal constant POOL_MANAGER = 0x498581fF718922c3f8e6A244956aF099B2652b2b;
    address internal constant STATE_VIEW = 0xA3c0c9b65baD0b08107Aa264b0f3dB444b867A71;
    address internal constant POSITION_MANAGER = 0x7C5f5A4bBd8fD63184577525326123B519429bDc;
    address internal constant DYNAMIC_FEE_HOOK = 0x81f989dcB1677ccEa3A4f822aa871c08bD2400C4;
    address internal constant USDC_USD_FEED = 0x7e860098F58bBFC8648a4311b374B1D669a2bc6B;
    address internal constant NVDA_FEED = 0x04689a41629776563E6822F76f2e57D148d28513; // "Coinbase NVDA"
    address internal constant GOOGL_FEED = 0x5bF49E0ffA937CE2FfF033c739aD7C634c4D34F2; // "Coinbase GOOGL"
    address internal constant SEQUENCER_FEED = 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433;

    bytes32 internal constant NVDA_POOL_ID = 0xc8c52ec416fe9d3b6e70a2e4ccde7cece3b8318d109a1aa1bbc7e0980c4fe985;
    bytes32 internal constant GOOGL_POOL_ID = 0x754ba50414cea4f6fd3124c909cd15dfb6ae0ea6f392167ef3ccca0b7dc43ebf;
    uint24 internal constant DYNAMIC_FEE_FLAG = 0x800000;

    // Recommended defaults: 100 bps per token, and the feeds' 24h heartbeat plus one hour.
    uint16 internal constant DEFAULT_SPREAD_BPS = 100;
    uint32 internal constant FEED_MAX_AGE = 25 hours;

    address internal owner = makeAddr("owner");
    address internal operator = makeAddr("operator");
    address internal attacker = makeAddr("attacker");

    FrogVault internal vault;
    UniswapV4Adapter internal adapter;
    bytes internal nvdaRoute;
    bytes internal googlRoute;
    uint256 internal buyNvdaGrant;
    uint256 internal sellNvdaGrant;
    uint256 internal buyGooglGrant;

    function setUp() public {
        if (!vm.envOr("BASE_FORK_TESTS", false)) vm.skip(true);
        vm.createSelectFork(vm.envOr("BASE_RPC_URL", string("https://base.drpc.org")), FORK_BLOCK);

        nvdaRoute = abi.encode(_nvdaKey());
        googlRoute = abi.encode(_googlKey());

        vault = new FrogVaultFactory(SEQUENCER_FEED).createVault(owner);
        adapter = new UniswapV4Adapter(IPoolManager(POOL_MANAGER));
        deal(USDC, address(vault), 1_000e6);

        FrogVault.GrantParams[] memory ps = new FrogVault.GrantParams[](3);
        ps[0] = _grant(USDC, NVDAC, nvdaRoute, 100e6, 300e6);
        ps[1] = _grant(NVDAC, USDC, nvdaRoute, 1e8, 1e8);
        ps[2] = _grant(USDC, GOOGLC, googlRoute, 100e6, 300e6);

        // One owner transaction: enable the adapter, whitelist the tokens at the default spread, create the grants.
        bytes[] memory setup = new bytes[](3);
        setup[0] = abi.encodeCall(FrogVault.setAdapter, (address(adapter), true));
        setup[1] = abi.encodeCall(FrogVault.setTokens, (_tokens(DEFAULT_SPREAD_BPS)));
        setup[2] = abi.encodeCall(FrogVault.grant, (ps));
        vm.prank(owner);
        bytes[] memory results = vault.multicall(setup);
        uint256[] memory ids = abi.decode(results[2], (uint256[]));
        (buyNvdaGrant, sellNvdaGrant, buyGooglGrant) = (ids[0], ids[1], ids[2]);
    }

    function _nvdaKey() internal pure returns (PoolKey memory) {
        return PoolKey(Currency.wrap(USDC), Currency.wrap(NVDAC), DYNAMIC_FEE_FLAG, 10, IHooks(DYNAMIC_FEE_HOOK));
    }

    function _googlKey() internal pure returns (PoolKey memory) {
        return PoolKey(Currency.wrap(USDC), Currency.wrap(GOOGLC), 2500, 25, IHooks(address(0)));
    }

    function _token(address token, address feed, uint16 spreadBps)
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
                maxSpreadBps: spreadBps,
                maxStaleness: FEED_MAX_AGE
            })
        });
    }

    function _tokens(uint16 spreadBps) internal pure returns (FrogVault.TokenSetting[] memory s) {
        s = new FrogVault.TokenSetting[](3);
        s[0] = _token(USDC, USDC_USD_FEED, spreadBps);
        s[1] = _token(NVDAC, NVDA_FEED, spreadBps);
        s[2] = _token(GOOGLC, GOOGL_FEED, spreadBps);
    }

    function _grant(address tokenIn, address tokenOut, bytes memory route, uint256 perTrade, uint256 budget)
        internal
        view
        returns (FrogVault.GrantParams memory p)
    {
        bytes32[] memory routes = new bytes32[](1);
        routes[0] = keccak256(route);
        p = FrogVault.GrantParams({
            operator: operator,
            adapter: address(adapter),
            tokenIn: tokenIn,
            tokenOut: tokenOut,
            maxAmountPerTrade: perTrade,
            totalBudget: budget,
            expiry: uint64(block.timestamp + 1 days),
            maxExecutionsPerWindow: 4,
            windowSeconds: 6 hours,
            routeHashes: routes
        });
    }

    function _execute(uint256 grantId, uint256 amountIn, bytes memory route) internal returns (uint256) {
        vm.prank(operator);
        return vault.execute(grantId, amountIn, 0, route, block.timestamp);
    }

    function _assertAdapterEmpty() internal view {
        address[3] memory tokens = [USDC, NVDAC, GOOGLC];
        for (uint256 i; i < tokens.length; ++i) {
            assertEq(IERC20(tokens[i]).balanceOf(address(adapter)), 0);
            assertEq(IERC20(tokens[i]).allowance(address(vault), address(adapter)), 0);
            assertEq(IERC20(tokens[i]).allowance(address(adapter), POOL_MANAGER), 0);
        }
    }

    function test_fork_poolKeysMatchLivePools() public view {
        assertEq(PoolId.unwrap(_nvdaKey().toId()), NVDA_POOL_ID);
        assertEq(PoolId.unwrap(_googlKey().toId()), GOOGL_POOL_ID);
        assertEq(keccak256(abi.encode(_positionManagerKey(NVDA_POOL_ID))), keccak256(nvdaRoute));
        assertEq(keccak256(abi.encode(_positionManagerKey(GOOGL_POOL_ID))), keccak256(googlRoute));

        (uint160 nvdaPrice,,,) = IStateView(STATE_VIEW).getSlot0(PoolId.wrap(NVDA_POOL_ID));
        (uint160 googlPrice,,,) = IStateView(STATE_VIEW).getSlot0(PoolId.wrap(GOOGL_POOL_ID));
        assertGt(nvdaPrice, 0);
        assertGt(googlPrice, 0);
    }

    function _positionManagerKey(bytes32 poolId) internal view returns (PoolKey memory) {
        return IPositionManagerPoolKeys(POSITION_MANAGER).poolKeys(bytes25(poolId));
    }

    function test_fork_buyStockThroughDynamicFeePool() public {
        (bool checked, uint256 floor) = vault.priceFloor(buyNvdaGrant, 50e6);
        assertTrue(checked);
        uint256 out = _execute(buyNvdaGrant, 50e6, nvdaRoute);

        assertGe(out, floor);
        assertEq(IERC20(NVDAC).balanceOf(address(vault)), out);
        assertEq(IERC20(USDC).balanceOf(address(vault)), 950e6);
        assertEq(vault.getGrant(buyNvdaGrant).spent, 50e6);
        _assertAdapterEmpty();
    }

    function test_fork_sellStockBackThroughDynamicFeePool() public {
        uint256 shares = _execute(buyNvdaGrant, 100e6, nvdaRoute);
        uint256 usdcBefore = IERC20(USDC).balanceOf(address(vault));

        (, uint256 floor) = vault.priceFloor(sellNvdaGrant, shares);
        uint256 usdcOut = _execute(sellNvdaGrant, shares, nvdaRoute);

        assertGe(usdcOut, floor);
        assertGt(usdcOut, 0);
        assertEq(IERC20(NVDAC).balanceOf(address(vault)), 0);
        assertEq(IERC20(USDC).balanceOf(address(vault)), usdcBefore + usdcOut);
        _assertAdapterEmpty();
    }

    function test_fork_buyStockThroughHooklessPool() public {
        (bool checked, uint256 floor) = vault.priceFloor(buyGooglGrant, 50e6);
        assertTrue(checked);
        uint256 out = _execute(buyGooglGrant, 50e6, googlRoute);

        assertGe(out, floor);
        assertEq(IERC20(GOOGLC).balanceOf(address(vault)), out);
        assertEq(IERC20(USDC).balanceOf(address(vault)), 950e6);
        assertEq(vault.getGrant(buyGooglGrant).spent, 50e6);
        _assertAdapterEmpty();
    }

    function test_fork_rejectsUngrantedPool() public {
        // Same currencies and fee settings, but a different hooks contract.
        PoolKey memory otherHooks = _nvdaKey();
        otherHooks.hooks = IHooks(address(0));
        // Same hooks, but a static fee instead of the dynamic-fee flag.
        PoolKey memory otherFee = _nvdaKey();
        otherFee.fee = 3000;

        bytes[3] memory routes = [abi.encode(otherHooks), abi.encode(otherFee), googlRoute];
        for (uint256 i; i < routes.length; ++i) {
            vm.prank(operator);
            vm.expectRevert(abi.encodeWithSelector(FrogVault.RouteNotAllowed.selector, keccak256(routes[i])));
            vault.execute(buyNvdaGrant, 50e6, 0, routes[i], block.timestamp);
        }
    }

    function test_fork_rejectsSwapBelowOracleFloorThroughDynamicFeePool() public {
        // With zero spread allowed on both tokens, the pool's LP fee alone pushes the fill below the Chainlink floor.
        // The operator asks for no minimum; the vault's floor is what rejects the swap.
        vm.prank(owner);
        vault.setTokens(_tokens(0));

        vm.prank(operator);
        vm.expectPartialRevert(UniswapV4Adapter.InsufficientOutput.selector);
        vault.execute(buyNvdaGrant, 50e6, 0, nvdaRoute, block.timestamp);
    }

    function test_fork_rejectsSwapBelowOracleFloorThroughHooklessPool() public {
        vm.prank(owner);
        vault.setTokens(_tokens(0));

        vm.prank(operator);
        vm.expectPartialRevert(UniswapV4Adapter.InsufficientOutput.selector);
        vault.execute(buyGooglGrant, 50e6, 0, googlRoute, block.timestamp);
    }

    function test_fork_directAdapterCallCannotTouchVaultOrRedirectOutput() public {
        // A direct caller can only spend its own tokens and receive the output itself. Redirecting the output of the
        // vault's swaps is rejected in the vault unit tests (test_execute_rejectsChangedRecipient).
        deal(USDC, attacker, 50e6);
        vm.startPrank(attacker);
        IERC20(USDC).approve(address(adapter), 50e6);
        vm.expectRevert(UniswapV4Adapter.RecipientNotCaller.selector);
        adapter.swap(USDC, NVDAC, 50e6, 0, address(vault), nvdaRoute);
        uint256 out = adapter.swap(USDC, NVDAC, 50e6, 0, attacker, nvdaRoute);
        vm.stopPrank();

        assertEq(IERC20(NVDAC).balanceOf(attacker), out);
        assertEq(IERC20(USDC).balanceOf(address(vault)), 1_000e6);
        assertEq(IERC20(NVDAC).balanceOf(address(vault)), 0);
        _assertAdapterEmpty();
    }

    function test_fork_revocationBlocksLaterSwap() public {
        _execute(buyNvdaGrant, 50e6, nvdaRoute);
        uint256[] memory ids = new uint256[](1);
        ids[0] = buyNvdaGrant;
        vm.prank(owner);
        vault.revoke(ids);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.GrantRevokedError.selector, buyNvdaGrant));
        vault.execute(buyNvdaGrant, 50e6, 0, nvdaRoute, block.timestamp);
    }
}
