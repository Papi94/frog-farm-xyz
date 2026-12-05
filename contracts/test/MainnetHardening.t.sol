// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {stdError} from "forge-std/StdError.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {FrogVault} from "../src/FrogVault.sol";
import {FrogVaultFactory} from "../src/FrogVaultFactory.sol";
import {PriceFloor} from "../src/libraries/PriceFloor.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockAggregator} from "./mocks/MockAggregator.sol";
import {MockSwapAdapter} from "./mocks/MockSwapAdapter.sol";
import {MockNoReturnERC20} from "./mocks/MockOddTokens.sol";

// =====================================================================================================================
// Factory: isVault, per-chain sequencer feed validation, and the oracle policy (audit W-1, C1, C4)
// =====================================================================================================================

contract FactoryHardeningTest is Test {
    address internal constant BASE_SEQUENCER = 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433;
    address internal owner = makeAddr("owner");

    function setUp() public {
        vm.warp(1_800_000_000);
    }

    /// @dev A healthy uptime feed at `at`: up since two hours ago.
    function _uptimeFeedAt(address at) internal {
        vm.etch(at, address(new MockAggregator(0, 0)).code);
        MockAggregator(at).set(0, block.timestamp - 2 hours);
    }

    function _uptimeFeed() internal returns (MockAggregator feed) {
        feed = new MockAggregator(0, 0);
        feed.set(0, block.timestamp - 2 hours);
    }

    function test_isVault_onlyForVaultsThisFactoryCreated() public {
        FrogVaultFactory factory = new FrogVaultFactory(address(0));
        FrogVaultFactory other = new FrogVaultFactory(address(0));
        FrogVault vault = factory.createVault(owner);
        FrogVault foreign = other.createVault(owner);
        FrogVault direct = new FrogVault(owner, address(0), false);

        assertTrue(factory.isVault(address(vault)));
        assertFalse(factory.isVault(address(foreign)));
        assertFalse(factory.isVault(address(direct)));
        assertFalse(factory.isVault(owner));
        assertFalse(factory.isVault(address(0)));
        assertTrue(other.isVault(address(foreign)));
    }

    function testFuzz_isVault_everyCreatedVault(address[4] calldata owners) public {
        FrogVaultFactory factory = new FrogVaultFactory(address(0));
        for (uint256 i; i < owners.length; ++i) {
            vm.assume(owners[i] != address(0));
            FrogVault vault = factory.createVault(owners[i]);
            assertTrue(factory.isVault(address(vault)));
            assertEq(vault.owner(), owners[i]);
        }
    }

    function test_testnetsMayOptOutOfTheOracle() public {
        uint256[3] memory testnets = [uint256(31_337), 84_532, 296];
        for (uint256 i; i < testnets.length; ++i) {
            vm.chainId(testnets[i]);
            FrogVaultFactory factory = new FrogVaultFactory(address(0));
            assertFalse(factory.requireOracle());
            assertFalse(factory.createVault(owner).requireOracle());
        }
    }

    function test_baseMainnetRequiresOracleAndTheChainlinkSequencerFeed() public {
        vm.chainId(8453);
        _uptimeFeedAt(BASE_SEQUENCER);
        FrogVaultFactory factory = new FrogVaultFactory(BASE_SEQUENCER);
        assertTrue(factory.requireOracle());
        assertEq(factory.sequencerUptimeFeed(), BASE_SEQUENCER);
        FrogVault vault = factory.createVault(owner);
        assertTrue(vault.requireOracle());
        assertEq(vault.sequencerUptimeFeed(), BASE_SEQUENCER);
    }

    function test_mainnetsWithoutSequencerRequireOracle() public {
        uint256[2] memory chains = [uint256(295), 1];
        for (uint256 i; i < chains.length; ++i) {
            vm.chainId(chains[i]);
            FrogVaultFactory factory = new FrogVaultFactory(address(0));
            assertTrue(factory.requireOracle());
            assertTrue(factory.createVault(owner).requireOracle());
        }
    }

    function test_l2MainnetsRefuseAMissingSequencerFeed() public {
        uint256[3] memory chains = [uint256(8453), 10, 42_161];
        for (uint256 i; i < chains.length; ++i) {
            vm.chainId(chains[i]);
            vm.expectRevert(abi.encodeWithSelector(FrogVaultFactory.SequencerFeedRequired.selector, chains[i]));
            new FrogVaultFactory(address(0));
        }
    }

    function test_baseRefusesAnyOtherSequencerFeed() public {
        vm.chainId(8453);
        MockAggregator feed = _uptimeFeed();
        vm.expectRevert(
            abi.encodeWithSelector(FrogVaultFactory.UnexpectedSequencerFeed.selector, BASE_SEQUENCER, address(feed))
        );
        new FrogVaultFactory(address(feed));
    }

    function test_baseRefusesTheRightAddressWithoutAFeed() public {
        vm.chainId(8453);
        vm.expectRevert(abi.encodeWithSelector(FrogVaultFactory.InvalidSequencerFeed.selector, BASE_SEQUENCER));
        new FrogVaultFactory(BASE_SEQUENCER);
    }

    function test_refusesFeedsThatDoNotAnswerLikeAnUptimeFeed() public {
        // No code.
        address eoa = makeAddr("eoa");
        vm.expectRevert(abi.encodeWithSelector(FrogVaultFactory.InvalidSequencerFeed.selector, eoa));
        new FrogVaultFactory(eoa);

        // A price feed answers neither 0 nor 1.
        MockAggregator price = new MockAggregator(8, 3_000e8);
        vm.expectRevert(abi.encodeWithSelector(FrogVaultFactory.InvalidSequencerFeed.selector, address(price)));
        new FrogVaultFactory(address(price));

        // Never started, or starting in the future.
        MockAggregator feed = new MockAggregator(0, 0);
        feed.set(0, 0);
        vm.expectRevert(abi.encodeWithSelector(FrogVaultFactory.InvalidSequencerFeed.selector, address(feed)));
        new FrogVaultFactory(address(feed));
        feed.set(0, block.timestamp + 1);
        vm.expectRevert(abi.encodeWithSelector(FrogVaultFactory.InvalidSequencerFeed.selector, address(feed)));
        new FrogVaultFactory(address(feed));

        // A contract without latestRoundData.
        MockERC20 token = new MockERC20("T", "T", 18);
        vm.expectRevert(abi.encodeWithSelector(FrogVaultFactory.InvalidSequencerFeed.selector, address(token)));
        new FrogVaultFactory(address(token));
    }

    function test_acceptsAFeedReportingTheSequencerDown() public {
        // Down at deploy time is a valid state; vaults refuse to price until it is back up past the grace period.
        MockAggregator feed = new MockAggregator(0, 1);
        feed.set(1, block.timestamp - 10 minutes);
        FrogVaultFactory factory = new FrogVaultFactory(address(feed));
        assertEq(factory.sequencerUptimeFeed(), address(feed));
    }

    function test_chainClassification() public {
        FrogVaultFactory factory = new FrogVaultFactory(address(0));
        assertTrue(factory.hasSequencer(8453));
        assertTrue(factory.hasSequencer(10));
        assertTrue(factory.hasSequencer(42_161));
        assertFalse(factory.hasSequencer(84_532));
        assertFalse(factory.hasSequencer(295));
        assertTrue(factory.isTestnet(31_337));
        assertTrue(factory.isTestnet(84_532));
        assertTrue(factory.isTestnet(296));
        assertFalse(factory.isTestnet(8453));
        assertFalse(factory.isTestnet(295));
        assertFalse(factory.isTestnet(1));
    }
}

// =====================================================================================================================
// Vault: renounce, requireOracle, bounded spreads and feed ages, grant invalidation, budget overflow (C1, C3, C8, C-6)
// =====================================================================================================================

contract VaultHardeningTest is Test {
    /// @dev Storage slot of FrogVault._tokens (forge inspect FrogVault storageLayout). Checked in _forceOracleOff.
    uint256 internal constant TOKENS_SLOT = 7;
    uint256 internal constant FAIR_RATE_WAD = uint256(1e20) / 180;
    bytes internal constant ROUTE = abi.encode(uint24(3000));

    address internal owner = makeAddr("owner");
    address internal operator = makeAddr("operator");

    FrogVault internal vault;
    MockERC20 internal usdc;
    MockERC20 internal stock;
    MockAggregator internal usdcFeed;
    MockAggregator internal stockFeed;
    MockAggregator internal otherFeed;
    MockSwapAdapter internal adapter;
    uint256 internal grantId;

    event TokenProtectionWeakened(address indexed token, uint256 firstValidGrantId);

    function setUp() public {
        vm.warp(1_800_000_000);
        vault = new FrogVault(owner, address(0), true);
        usdc = new MockERC20("USD Coin", "USDC", 6);
        stock = new MockERC20("Stock", "STOCKc", 8);
        usdcFeed = new MockAggregator(8, 1e8);
        stockFeed = new MockAggregator(8, 180e8);
        otherFeed = new MockAggregator(8, 180e8);
        adapter = new MockSwapAdapter();
        adapter.setRate(FAIR_RATE_WAD);
        usdc.mint(address(vault), 10_000e6);

        vm.startPrank(owner);
        vault.setAdapter(address(adapter), true);
        vault.setTokens(_pair(100, 1 hours));
        grantId = vault.grant(_params(100e6, 1_000e6))[0];
        vm.stopPrank();
    }

    function _cfg(address feed, uint16 spreadBps, uint32 maxStaleness)
        internal
        pure
        returns (FrogVault.TokenConfig memory)
    {
        return FrogVault.TokenConfig({
            allowed: true, oracleCheckDisabled: false, feed: feed, maxSpreadBps: spreadBps, maxStaleness: maxStaleness
        });
    }

    function _one(address token, FrogVault.TokenConfig memory c)
        internal
        pure
        returns (FrogVault.TokenSetting[] memory s)
    {
        s = new FrogVault.TokenSetting[](1);
        s[0] = FrogVault.TokenSetting({token: token, config: c});
    }

    /// @dev USDC at 0 bps and STOCK at `stockSpread`, both with `maxStaleness`.
    function _pair(uint16 stockSpread, uint32 maxStaleness) internal view returns (FrogVault.TokenSetting[] memory s) {
        s = new FrogVault.TokenSetting[](2);
        s[0] = FrogVault.TokenSetting({token: address(usdc), config: _cfg(address(usdcFeed), 0, maxStaleness)});
        s[1] = FrogVault.TokenSetting({
            token: address(stock), config: _cfg(address(stockFeed), stockSpread, maxStaleness)
        });
    }

    function _params(uint256 perTrade, uint256 budget) internal view returns (FrogVault.GrantParams[] memory ps) {
        bytes32[] memory routes = new bytes32[](1);
        routes[0] = keccak256(ROUTE);
        ps = new FrogVault.GrantParams[](1);
        ps[0] = FrogVault.GrantParams({
            operator: operator,
            adapter: address(adapter),
            tokenIn: address(usdc),
            tokenOut: address(stock),
            maxAmountPerTrade: perTrade,
            totalBudget: budget,
            expiry: uint64(block.timestamp + 7 days),
            maxExecutionsPerWindow: 100,
            windowSeconds: 1 hours,
            routeHashes: routes
        });
    }

    function _exec(uint256 id, uint256 amountIn) internal returns (uint256) {
        vm.prank(operator);
        return vault.execute(id, amountIn, 0, ROUTE, block.timestamp);
    }

    function _setTokens(FrogVault.TokenSetting[] memory s) internal {
        vm.prank(owner);
        vault.setTokens(s);
    }

    // ------------------------------------------------------------------
    // C8 / C-6: ownership cannot be renounced
    // ------------------------------------------------------------------

    function test_renounceOwnershipReverts() public {
        vm.prank(owner);
        vm.expectRevert(FrogVault.RenounceDisabled.selector);
        vault.renounceOwnership();
        assertEq(vault.owner(), owner);

        vm.prank(operator);
        vm.expectRevert(FrogVault.RenounceDisabled.selector);
        vault.renounceOwnership();
    }

    function test_renounceThroughMulticallReverts() public {
        bytes[] memory calls = new bytes[](1);
        calls[0] = abi.encodeCall(vault.renounceOwnership, ());
        vm.prank(owner);
        vm.expectRevert(FrogVault.RenounceDisabled.selector);
        vault.multicall(calls);
        assertEq(vault.owner(), owner);
    }

    function test_twoStepTransferStillWorks() public {
        address next = makeAddr("next");
        vm.prank(owner);
        vault.transferOwnership(next);
        vm.prank(next);
        vault.acceptOwnership();
        assertEq(vault.owner(), next);
    }

    // ------------------------------------------------------------------
    // C1: requireOracle refuses the oracle opt-out at setTokens, grant creation, and execution
    // ------------------------------------------------------------------

    function test_requireOracle_refusesOptOut() public {
        FrogVault.TokenConfig memory off;
        off.allowed = true;
        off.oracleCheckDisabled = true;
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.OracleCheckRequired.selector, address(stock)));
        vault.setTokens(_one(address(stock), off));
    }

    function test_requireOracle_removingATokenIsStillAllowed() public {
        FrogVault.TokenConfig memory removed;
        removed.oracleCheckDisabled = true; // ignored for a token that is not allowed
        _setTokens(_one(address(stock), removed));
        assertFalse(vault.getToken(address(stock)).allowed);
    }

    function test_withoutRequireOracle_optOutStillWorksOnTestnets() public {
        FrogVault testnet = new FrogVault(owner, address(0), false);
        FrogVault.TokenConfig memory off;
        off.allowed = true;
        off.oracleCheckDisabled = true;
        vm.prank(owner);
        testnet.setTokens(_one(address(stock), off));
        assertTrue(testnet.getToken(address(stock)).oracleCheckDisabled);
    }

    /// @dev Writes an allowed, oracle-off config straight into storage, which setTokens would refuse, to show the
    /// later checks hold on their own.
    function _forceOracleOff(address token) internal {
        bytes32 slot = keccak256(abi.encode(token, TOKENS_SLOT));
        vm.store(address(vault), slot, bytes32(uint256(1) | (uint256(1) << 8)));
        FrogVault.TokenConfig memory c = vault.getToken(token);
        assertTrue(c.allowed && c.oracleCheckDisabled, "slot layout changed");
    }

    function test_requireOracle_grantCreationRefusesOptedOutToken() public {
        _forceOracleOff(address(stock));
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.OracleCheckRequired.selector, address(stock)));
        vault.grant(_params(100e6, 1_000e6));
    }

    function test_requireOracle_executionRefusesOptedOutToken() public {
        _forceOracleOff(address(stock));
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.OracleCheckRequired.selector, address(stock)));
        vault.execute(grantId, 100e6, 1, ROUTE, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.OracleCheckRequired.selector, address(stock)));
        vault.priceFloor(grantId, 100e6);
    }

    // ------------------------------------------------------------------
    // C3: bounded spreads and feed ages
    // ------------------------------------------------------------------

    function test_spreadAndFeedAgeBounds() public {
        uint16 maxSpread = vault.MAX_TOKEN_SPREAD_BPS();
        uint32 maxAge = vault.MAX_STALENESS();
        assertEq(maxSpread, 500);
        assertEq(maxAge, 2 days);

        _setTokens(_one(address(stock), _cfg(address(stockFeed), maxSpread, maxAge)));

        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.InvalidTokenConfig.selector, address(stock)));
        vault.setTokens(_one(address(stock), _cfg(address(stockFeed), maxSpread + 1, 1 hours)));
        vm.expectRevert(abi.encodeWithSelector(FrogVault.InvalidTokenConfig.selector, address(stock)));
        vault.setTokens(_one(address(stock), _cfg(address(stockFeed), 100, maxAge + 1)));
        vm.expectRevert(abi.encodeWithSelector(FrogVault.InvalidTokenConfig.selector, address(stock)));
        vault.setTokens(_one(address(stock), _cfg(address(stockFeed), 100, 0)));
        vm.expectRevert(abi.encodeWithSelector(FrogVault.InvalidTokenConfig.selector, address(stock)));
        vault.setTokens(_one(address(stock), _cfg(address(0), 100, 1 hours)));
        vm.stopPrank();
    }

    function testFuzz_aggregateSpreadAtMostTenPercent(uint16 spreadIn, uint16 spreadOut, uint256 amountIn) public {
        spreadIn = uint16(bound(spreadIn, 0, vault.MAX_TOKEN_SPREAD_BPS()));
        spreadOut = uint16(bound(spreadOut, 0, vault.MAX_TOKEN_SPREAD_BPS()));
        amountIn = bound(amountIn, 1e6, 1e15);
        FrogVault.TokenSetting[] memory s = new FrogVault.TokenSetting[](2);
        s[0] = FrogVault.TokenSetting({token: address(usdc), config: _cfg(address(usdcFeed), spreadIn, 1 hours)});
        s[1] = FrogVault.TokenSetting({token: address(stock), config: _cfg(address(stockFeed), spreadOut, 1 hours)});
        _setTokens(s);
        uint256 id = _regrant();
        (, uint256 floor) = vault.priceFloor(id, amountIn);
        uint256 fair = amountIn * 100 / 180; // 6 -> 8 decimals at 180 USD per STOCK
        assertGe(floor + 1, fair * 9_000 / 10_000);
    }

    function test_unsupportedMetadataRefusedAtAllowlisting() public {
        MockERC20 huge = new MockERC20("Huge", "HUGE", 37);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(PriceFloor.UnsupportedTokenDecimals.selector, address(huge), 37));
        vault.setTokens(_one(address(huge), _cfg(address(usdcFeed), 0, 1 hours)));

        MockAggregator wide = new MockAggregator(19, 1e19);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(PriceFloor.UnsupportedFeedDecimals.selector, address(wide), 19));
        vault.setTokens(_one(address(stock), _cfg(address(wide), 0, 1 hours)));

        // The largest supported metadata is accepted.
        MockERC20 big = new MockERC20("Big", "BIG", 36);
        _setTokens(_one(address(big), _cfg(address(new MockAggregator(18, 1e18)), 0, 1 hours)));
        assertTrue(vault.getToken(address(big)).allowed);
    }

    // ------------------------------------------------------------------
    // C3: a weakening token change invalidates existing grants; tightening does not
    // ------------------------------------------------------------------

    function _regrant() internal returns (uint256 id) {
        vm.prank(owner);
        id = vault.grant(_params(100e6, 1_000e6))[0];
    }

    function _expectInvalidated(uint256 id) internal {
        assertTrue(vault.grantInvalidated(id));
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.GrantInvalidated.selector, id));
        vault.execute(id, 100e6, 0, ROUTE, block.timestamp);
    }

    function test_weakening_raisingSpreadInvalidatesAndEmits() public {
        vm.expectEmit(address(vault));
        emit TokenProtectionWeakened(address(stock), grantId + 1);
        _setTokens(_one(address(stock), _cfg(address(stockFeed), 200, 1 hours)));
        _expectInvalidated(grantId);
        assertEq(vault.tokenFirstValidGrantId(address(stock)), grantId + 1);
        assertEq(vault.tokenFirstValidGrantId(address(usdc)), 0);

        // A grant created under the new settings works.
        _exec(_regrant(), 100e6);
    }

    function test_weakening_raisingFeedAgeInvalidates() public {
        _setTokens(_one(address(stock), _cfg(address(stockFeed), 100, 2 hours)));
        _expectInvalidated(grantId);
    }

    function test_weakening_changingFeedInvalidates() public {
        _setTokens(_one(address(stock), _cfg(address(otherFeed), 100, 1 hours)));
        _expectInvalidated(grantId);
    }

    function test_weakening_inputTokenToo() public {
        _setTokens(_one(address(usdc), _cfg(address(usdcFeed), 1, 1 hours)));
        _expectInvalidated(grantId);
    }

    function test_weakening_oracleOffOnTestnetVaultInvalidates() public {
        FrogVault testnet = new FrogVault(owner, address(0), false);
        vm.startPrank(owner);
        testnet.setAdapter(address(adapter), true);
        testnet.setTokens(_pair(100, 1 hours));
        uint256 id = testnet.grant(_params(100e6, 1_000e6))[0];
        FrogVault.TokenConfig memory off;
        off.allowed = true;
        off.oracleCheckDisabled = true;
        testnet.setTokens(_one(address(stock), off));
        vm.stopPrank();
        assertTrue(testnet.grantInvalidated(id));
    }

    function test_tightening_keepsGrantsAndApplies() public {
        _exec(grantId, 100e6);
        _setTokens(_pair(50, 30 minutes));
        assertFalse(vault.grantInvalidated(grantId));
        (, uint256 floor) = vault.priceFloor(grantId, 100e6);
        // Less 50 bps instead of 100: the tighter setting applies to the existing grant.
        assertEq(floor, Math.mulDiv(uint256(100e6) * 1e8 * 1e8 / (180e8 * 1e6), 9_950, 10_000, Math.Rounding.Ceil));
        _exec(grantId, 100e6);

        // Re-sending the same settings is not a weakening either.
        _setTokens(_pair(50, 30 minutes));
        assertFalse(vault.grantInvalidated(grantId));
    }

    function test_weakening_leavesOtherTokensGrantsAlone() public {
        MockERC20 other = new MockERC20("Other", "OTH", 18);
        _setTokens(_one(address(other), _cfg(address(new MockAggregator(8, 3_000e8)), 100, 1 hours)));
        FrogVault.GrantParams[] memory ps = _params(100e6, 1_000e6);
        ps[0].tokenOut = address(other);
        vm.prank(owner);
        uint256 otherGrant = vault.grant(ps)[0];

        _setTokens(_one(address(stock), _cfg(address(stockFeed), 300, 1 hours)));
        assertTrue(vault.grantInvalidated(grantId));
        assertFalse(vault.grantInvalidated(otherGrant));
    }

    function test_grantInvalidated_unknownGrantReverts() public {
        vm.expectRevert(abi.encodeWithSelector(FrogVault.UnknownGrant.selector, 99));
        vault.grantInvalidated(99);
    }

    /// @dev From STOCK at {allowed, oracle on, stockFeed, 100 bps, 1 hour}, any new config invalidates the grant
    /// exactly when it is weaker in some respect.
    function testFuzz_weakeningInvalidatesExactly(bool allowed, bool changeFeed, uint16 spread, uint32 maxStaleness)
        public
    {
        spread = uint16(bound(spread, 0, vault.MAX_TOKEN_SPREAD_BPS()));
        maxStaleness = uint32(bound(maxStaleness, 1, vault.MAX_STALENESS()));
        FrogVault.TokenConfig memory c =
            _cfg(changeFeed ? address(otherFeed) : address(stockFeed), spread, maxStaleness);
        c.allowed = allowed;
        _setTokens(_one(address(stock), c));

        bool weaker = !allowed || changeFeed || spread > 100 || maxStaleness > 1 hours;
        assertEq(vault.grantInvalidated(grantId), weaker);
        assertEq(vault.tokenFirstValidGrantId(address(stock)), weaker ? grantId + 1 : 0);
    }

    /// @dev On a testnet vault: from oracle-off, every allowed config is the same or tighter; only removal weakens.
    function testFuzz_fromOracleOffOnlyRemovalWeakens(bool allowed, bool off, uint16 spread, uint32 maxStaleness)
        public
    {
        FrogVault testnet = new FrogVault(owner, address(0), false);
        FrogVault.TokenConfig memory offCfg;
        offCfg.allowed = true;
        offCfg.oracleCheckDisabled = true;
        vm.startPrank(owner);
        testnet.setAdapter(address(adapter), true);
        testnet.setTokens(_one(address(usdc), _cfg(address(usdcFeed), 0, 1 hours)));
        testnet.setTokens(_one(address(stock), offCfg));
        uint256 id = testnet.grant(_params(100e6, 1_000e6))[0];

        spread = uint16(bound(spread, 0, testnet.MAX_TOKEN_SPREAD_BPS()));
        maxStaleness = uint32(bound(maxStaleness, 1, testnet.MAX_STALENESS()));
        FrogVault.TokenConfig memory c = _cfg(address(stockFeed), spread, maxStaleness);
        c.allowed = allowed;
        c.oracleCheckDisabled = off;
        testnet.setTokens(_one(address(stock), c));
        vm.stopPrank();
        assertEq(testnet.grantInvalidated(id), !allowed);
    }

    // ------------------------------------------------------------------
    // C-6: the budget check cannot overflow
    // ------------------------------------------------------------------

    function test_budgetCheckRevertsCleanlyAtTheTopOfTheRange() public {
        vm.prank(owner);
        uint256 id = vault.grant(_params(type(uint256).max, type(uint256).max))[0];
        _exec(id, 100e6);
        // spent + amountIn would overflow; the check reverts with BudgetExceeded instead of a panic.
        vm.prank(operator);
        vm.expectRevert(FrogVault.BudgetExceeded.selector);
        vault.execute(id, type(uint256).max - 50e6, 0, ROUTE, block.timestamp);
    }

    function testFuzz_budgetNeverExceeded(uint256 first, uint256 second) public {
        // At least one USDC, so the mock's rounding stays above the oracle floor.
        first = bound(first, 1e6, 100e6);
        second = bound(second, 1, 150e6); // larger amounts stop at the per-trade limit first
        vm.prank(owner);
        uint256 id = vault.grant(_params(150e6, 150e6))[0];
        _exec(id, first);
        vm.prank(operator);
        if (second > 150e6 - first) {
            vm.expectRevert(FrogVault.BudgetExceeded.selector);
            vault.execute(id, second, 0, ROUTE, block.timestamp);
        } else if (second >= 1e6) {
            vault.execute(id, second, 0, ROUTE, block.timestamp);
            assertLe(vault.getGrant(id).spent, 150e6);
        }
    }

    // ------------------------------------------------------------------
    // C5: no-return (USDT-style) tokens through the vault
    // ------------------------------------------------------------------

    function test_noReturnTokenDepositSwapWithdraw() public {
        MockNoReturnERC20 usdt = new MockNoReturnERC20("Tether", "USDT", 6);
        usdt.mint(address(vault), 1_000e6);
        _setTokens(_one(address(usdt), _cfg(address(usdcFeed), 0, 1 hours)));
        FrogVault.GrantParams[] memory ps = _params(100e6, 1_000e6);
        ps[0].tokenIn = address(usdt);
        vm.prank(owner);
        uint256 id = vault.grant(ps)[0];

        // Twice: the vault's approval to the adapter must go back to zero for a token that refuses non-zero changes.
        _exec(id, 100e6);
        _exec(id, 100e6);
        assertEq(usdt.balanceOf(address(vault)), 800e6);
        assertEq(usdt.allowance(address(vault), address(adapter)), 0);

        vm.prank(owner);
        vault.withdraw(address(usdt), owner, 800e6);
        assertEq(usdt.balanceOf(owner), 800e6);
    }
}

// =====================================================================================================================
// PriceFloor: full-precision conversion that never panics, and explicit metadata errors (C4, C-4)
// =====================================================================================================================

contract PriceFloorHarness {
    function convert(uint256 amount, uint256 priceIn, uint256 expIn, uint256 priceOut, uint256 expOut)
        external
        pure
        returns (uint256)
    {
        return PriceFloor.convert(amount, priceIn, expIn, priceOut, expOut);
    }

    /// @dev The formula before the hardening, for comparison.
    function original(uint256 amount, uint256 priceIn, uint256 expIn, uint256 priceOut, uint256 expOut)
        external
        pure
        returns (uint256)
    {
        return Math.mulDiv(amount, priceIn * 10 ** expOut, priceOut * 10 ** expIn);
    }

    function minAmountOut(PriceFloor.Side memory a, PriceFloor.Side memory b, uint256 amountIn, uint256 spreadBps)
        external
        view
        returns (uint256)
    {
        return PriceFloor.minAmountOut(a, b, amountIn, spreadBps);
    }

    function readPrice(address feed, uint32 maxStaleness) external view returns (uint256, uint8) {
        return PriceFloor.readPrice(feed, maxStaleness);
    }
}

contract PriceFloorHardeningTest is Test {
    PriceFloorHarness internal h;

    function setUp() public {
        vm.warp(1_800_000_000);
        h = new PriceFloorHarness();
    }

    function _side(uint8 tokenDecimals, address feed) internal returns (PriceFloor.Side memory) {
        return PriceFloor.Side(makeAddr("token"), tokenDecimals, feed, 1 hours);
    }

    /// @dev Gemini C-4: an 18-decimal BTC-like token on an 18-decimal feed at 200,000 USD, into a 36-decimal token on
    /// an 18-decimal feed. The old intermediate priceIn * 10^54 overflowed; the new math returns the exact value.
    function test_highDecimalsNoLongerPanic() public {
        MockAggregator btcFeed = new MockAggregator(18, 200_000e18);
        MockAggregator dollarFeed = new MockAggregator(18, 1e18);

        vm.expectRevert(stdError.arithmeticError);
        h.original(1e18, 200_000e18, 36, 1e18, 54);

        uint256 floor = h.minAmountOut(_side(18, address(btcFeed)), _side(36, address(dollarFeed)), 1e18, 100);
        assertEq(floor, 200_000e36 * 9_900 / 10_000);

        // And back the other way: 200,000 of the 36-decimal token buys 1 BTC.
        floor = h.minAmountOut(_side(36, address(dollarFeed)), _side(18, address(btcFeed)), 200_000e36, 0);
        assertEq(floor, 1e18);
    }

    function test_unsupportedMetadataIsExplicit() public {
        MockAggregator feed = new MockAggregator(8, 1e8);
        PriceFloor.Side memory bad = _side(37, address(feed));
        vm.expectRevert(abi.encodeWithSelector(PriceFloor.UnsupportedTokenDecimals.selector, bad.token, 37));
        h.minAmountOut(bad, _side(6, address(feed)), 1, 0);
        vm.expectRevert(abi.encodeWithSelector(PriceFloor.UnsupportedTokenDecimals.selector, bad.token, 37));
        h.minAmountOut(_side(6, address(feed)), bad, 1, 0);

        MockAggregator wide = new MockAggregator(19, 1e19);
        vm.expectRevert(abi.encodeWithSelector(PriceFloor.UnsupportedFeedDecimals.selector, address(wide), 19));
        h.readPrice(address(wide), 1 hours);
        vm.expectRevert(abi.encodeWithSelector(PriceFloor.UnsupportedFeedDecimals.selector, address(wide), 19));
        h.minAmountOut(_side(6, address(wide)), _side(6, address(feed)), 1, 0);
    }

    /// @dev Wherever the old formula did not overflow, the new one returns exactly the same value.
    function testFuzz_convertMatchesOriginal(
        uint256 amount,
        uint256 priceIn,
        uint256 priceOut,
        uint8 expIn,
        uint8 expOut
    ) public view {
        expIn = uint8(bound(expIn, 0, 54));
        expOut = uint8(bound(expOut, 0, 54));
        amount = bound(amount, 0, type(uint128).max);
        priceIn = bound(priceIn, 1, type(uint128).max);
        priceOut = bound(priceOut, 1, type(uint128).max);
        try h.original(amount, priceIn, expIn, priceOut, expOut) returns (uint256 expected) {
            assertEq(h.convert(amount, priceIn, expIn, priceOut, expOut), expected);
        } catch {}
    }

    /// @dev With expOut >= expIn, compare against an exact reference that scales the amount first.
    function testFuzz_convertExactWhenScalingUp(uint256 amount, uint256 priceIn, uint256 priceOut, uint8 e)
        public
        view
    {
        e = uint8(bound(e, 0, 54));
        amount = bound(amount, 0, type(uint256).max / 10 ** e);
        priceIn = bound(priceIn, 1, type(uint256).max);
        priceOut = bound(priceOut, 1, type(uint256).max);
        (uint256 high,) = Math.mul512(amount * 10 ** e, priceIn);
        vm.assume(high < priceOut);
        assertEq(h.convert(amount, priceIn, 0, priceOut, e), Math.mulDiv(amount * 10 ** e, priceIn, priceOut));
    }

    /// @dev With expIn > expOut, compare against an exact reference that scales the input price down.
    function testFuzz_convertExactWhenScalingDown(uint256 amount, uint256 priceIn, uint256 priceOut, uint8 e)
        public
        view
    {
        e = uint8(bound(e, 1, 54));
        priceOut = bound(priceOut, 1, type(uint256).max);
        amount = bound(amount, 0, type(uint256).max);
        priceIn = bound(priceIn, 1, type(uint256).max);
        // floor(a * p / (q * 10^e)) = floor(floor(a * p / q) / 10^e).
        (uint256 high,) = Math.mul512(amount, priceIn);
        vm.assume(high < priceOut);
        assertEq(h.convert(amount, priceIn, e, priceOut, 0), Math.mulDiv(amount, priceIn, priceOut) / 10 ** e);
    }

    /// @dev Any inputs within the metadata bounds either return or revert with FloorOverflow, never a panic.
    function testFuzz_convertNeverPanics(uint256 amount, uint256 priceIn, uint256 priceOut, uint8 expIn, uint8 expOut)
        public
        view
    {
        expIn = uint8(bound(expIn, 0, 54));
        expOut = uint8(bound(expOut, 0, 54));
        priceOut = bound(priceOut, 1, type(uint256).max);
        try h.convert(amount, priceIn, expIn, priceOut, expOut) {}
        catch (bytes memory err) {
            assertEq(bytes4(err), PriceFloor.FloorOverflow.selector);
        }
    }

    /// @dev Real-world ranges (amounts and prices below 2^128) never revert at all.
    function testFuzz_convertRealRangesAlwaysReturn(
        uint128 amount,
        uint128 priceIn,
        uint128 priceOut,
        uint8 expIn,
        uint8 expOut
    ) public view {
        vm.assume(priceIn > 0 && priceOut > 0);
        expIn = uint8(bound(expIn, 0, 54));
        expOut = uint8(bound(expOut, 0, 54));
        // amount * priceIn * 10^54 / 1 < 2^256 * 2^... can overflow only when the value itself exceeds 2^256.
        uint256 value = Math.mulDiv(uint256(amount) * priceIn, 1, priceOut);
        vm.assume(expOut <= expIn || value < type(uint256).max / 10 ** (expOut - expIn));
        h.convert(amount, priceIn, expIn, priceOut, expOut);
    }

    function test_genuineOverflowIsExplicit() public {
        vm.expectRevert(PriceFloor.FloorOverflow.selector);
        h.convert(type(uint256).max, type(uint256).max, 0, 1, 54);
    }
}
