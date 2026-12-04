// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {DemoToken} from "../src/demo/DemoToken.sol";
import {TestnetFaucet} from "../src/TestnetFaucet.sol";
import {DeployFaucet} from "../script/DeployFaucet.s.sol";

contract TestnetFaucetTest is Test {
    uint256 internal constant CLAIM_USDC = 1_000e6;
    uint256 internal constant CLAIM_WBTC = 0.01e8;

    address internal owner = makeAddr("owner");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    DemoToken internal tUSDC;
    DemoToken internal tWBTC;
    TestnetFaucet internal faucet;

    event Claimed(address indexed account, uint256 amountA, uint256 amountB);
    event AmountsSet(uint256 amountA, uint256 amountB);
    event Swept(address indexed token, address indexed to, uint256 amount);

    function setUp() public {
        vm.chainId(296);
        vm.warp(1_800_000_000);
        tUSDC = new DemoToken("Frog Farm Demo USDC", "tUSDC", 6, owner);
        tWBTC = new DemoToken("Frog Farm Demo Wrapped BTC", "tWBTC", 8, owner);
        faucet = _deploy();
        vm.startPrank(owner);
        tUSDC.mint(address(faucet), 1_000_000e6);
        tWBTC.mint(address(faucet), 10e8);
        vm.stopPrank();
    }

    function _deploy() internal returns (TestnetFaucet) {
        return new TestnetFaucet(owner, IERC20(address(tUSDC)), IERC20(address(tWBTC)), CLAIM_USDC, CLAIM_WBTC);
    }

    // ---------------------------------------------------------------------
    // Claims
    // ---------------------------------------------------------------------

    function test_claimSendsExactAmountsAndRecordsTime() public {
        vm.expectEmit(address(faucet));
        emit Claimed(alice, CLAIM_USDC, CLAIM_WBTC);
        vm.prank(alice);
        faucet.claim();

        // DemoToken moves exactly the requested amount: no fee, no rebase, no hook.
        assertEq(tUSDC.balanceOf(alice), CLAIM_USDC);
        assertEq(tWBTC.balanceOf(alice), CLAIM_WBTC);
        assertEq(tUSDC.balanceOf(address(faucet)), 1_000_000e6 - CLAIM_USDC);
        assertEq(tWBTC.balanceOf(address(faucet)), 10e8 - CLAIM_WBTC);
        assertEq(faucet.lastClaim(alice), block.timestamp);
        assertEq(faucet.nextClaimAt(alice), block.timestamp + 24 hours);
        assertEq(faucet.nextClaimAt(bob), 0);
    }

    function test_cooldownBlocksSecondClaimUntil24Hours() public {
        vm.prank(alice);
        faucet.claim();
        uint256 next = vm.getBlockTimestamp() + 24 hours;

        vm.warp(next - 1);
        vm.expectRevert(abi.encodeWithSelector(TestnetFaucet.ClaimTooSoon.selector, next));
        vm.prank(alice);
        faucet.claim();

        // Another address is unaffected.
        vm.prank(bob);
        faucet.claim();

        vm.warp(next);
        vm.prank(alice);
        faucet.claim();
        assertEq(tUSDC.balanceOf(alice), 2 * CLAIM_USDC);
        assertEq(faucet.lastClaim(alice), next);
    }

    function testFuzz_cooldown(uint256 firstAt, uint256 delay) public {
        firstAt = bound(firstAt, 1, type(uint64).max);
        delay = bound(delay, 0, 3 * 24 hours);
        vm.warp(firstAt);
        vm.prank(alice);
        faucet.claim();

        vm.warp(firstAt + delay);
        if (delay < 24 hours) {
            vm.expectRevert(abi.encodeWithSelector(TestnetFaucet.ClaimTooSoon.selector, firstAt + 24 hours));
            vm.prank(alice);
            faucet.claim();
            assertEq(tUSDC.balanceOf(alice), CLAIM_USDC);
        } else {
            vm.prank(alice);
            faucet.claim();
            assertEq(tUSDC.balanceOf(alice), 2 * CLAIM_USDC);
            assertEq(tWBTC.balanceOf(alice), 2 * CLAIM_WBTC);
        }
    }

    function test_pauseBlocksClaimsAndUnpauseRestores() public {
        vm.prank(owner);
        faucet.pause();
        vm.expectRevert(Pausable.EnforcedPause.selector);
        vm.prank(alice);
        faucet.claim();

        vm.prank(owner);
        faucet.unpause();
        vm.prank(alice);
        faucet.claim();
        assertEq(tUSDC.balanceOf(alice), CLAIM_USDC);
    }

    function test_emptyFaucetRevertsClearlyAndRecordsNothing() public {
        TestnetFaucet empty = _deploy();
        vm.expectRevert(
            abi.encodeWithSelector(TestnetFaucet.FaucetEmpty.selector, address(tUSDC), uint256(0), CLAIM_USDC)
        );
        vm.prank(alice);
        empty.claim();

        // Enough tUSDC but too little tWBTC also reverts, naming the short token, and moves nothing.
        vm.startPrank(owner);
        tUSDC.mint(address(empty), CLAIM_USDC);
        tWBTC.mint(address(empty), CLAIM_WBTC - 1);
        vm.stopPrank();
        vm.expectRevert(
            abi.encodeWithSelector(TestnetFaucet.FaucetEmpty.selector, address(tWBTC), CLAIM_WBTC - 1, CLAIM_WBTC)
        );
        vm.prank(alice);
        empty.claim();
        assertEq(tUSDC.balanceOf(alice), 0);
        assertEq(empty.lastClaim(alice), 0);
    }

    function test_zeroAmountSkipsThatToken() public {
        vm.prank(owner);
        faucet.setAmounts(CLAIM_USDC, 0);
        vm.startPrank(owner);
        faucet.sweep(IERC20(address(tWBTC)), owner, 10e8);
        vm.stopPrank();
        vm.prank(alice);
        faucet.claim();
        assertEq(tUSDC.balanceOf(alice), CLAIM_USDC);
        assertEq(tWBTC.balanceOf(alice), 0);
    }

    // ---------------------------------------------------------------------
    // Owner controls
    // ---------------------------------------------------------------------

    function test_ownerSetsAmounts() public {
        vm.expectEmit(address(faucet));
        emit AmountsSet(5e6, 1);
        vm.prank(owner);
        faucet.setAmounts(5e6, 1);
        assertEq(faucet.amountA(), 5e6);
        assertEq(faucet.amountB(), 1);

        vm.prank(alice);
        faucet.claim();
        assertEq(tUSDC.balanceOf(alice), 5e6);
        assertEq(tWBTC.balanceOf(alice), 1);
    }

    function test_setAmountsRejectsBothZero() public {
        vm.expectRevert(TestnetFaucet.ZeroAmounts.selector);
        vm.prank(owner);
        faucet.setAmounts(0, 0);
    }

    function test_ownerSweepsLeftovers() public {
        vm.prank(owner);
        faucet.pause();
        vm.expectEmit(address(faucet));
        emit Swept(address(tUSDC), bob, 1_000_000e6);
        vm.prank(owner);
        faucet.sweep(IERC20(address(tUSDC)), bob, 1_000_000e6);
        assertEq(tUSDC.balanceOf(bob), 1_000_000e6);
        assertEq(tUSDC.balanceOf(address(faucet)), 0);

        vm.expectRevert(TestnetFaucet.ZeroAddress.selector);
        vm.prank(owner);
        faucet.sweep(IERC20(address(tWBTC)), address(0), 1);
    }

    function test_onlyOwnerControls() public {
        bytes memory unauthorized = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice);
        vm.startPrank(alice);
        vm.expectRevert(unauthorized);
        faucet.setAmounts(1, 1);
        vm.expectRevert(unauthorized);
        faucet.sweep(IERC20(address(tUSDC)), alice, 1);
        vm.expectRevert(unauthorized);
        faucet.pause();
        vm.expectRevert(unauthorized);
        faucet.unpause();
        vm.stopPrank();
        assertEq(faucet.amountA(), CLAIM_USDC);
        assertEq(tUSDC.balanceOf(alice), 0);
    }

    function test_ownershipTransferRevokesFormerOwner() public {
        vm.prank(owner);
        faucet.transferOwnership(bob);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, owner));
        vm.prank(owner);
        faucet.sweep(IERC20(address(tUSDC)), owner, 1);
        vm.prank(bob);
        faucet.sweep(IERC20(address(tUSDC)), bob, 1);
        assertEq(tUSDC.balanceOf(bob), 1);
    }

    // ---------------------------------------------------------------------
    // Deployment guards
    // ---------------------------------------------------------------------

    function test_chainGuardAllowsOnlyTestnets() public {
        vm.chainId(84_532);
        _deploy();

        uint256[4] memory rejected = [uint256(295), 8453, 1, 31_337];
        for (uint256 i; i < rejected.length; ++i) {
            vm.chainId(rejected[i]);
            vm.expectRevert(abi.encodeWithSelector(TestnetFaucet.UnsupportedChain.selector, rejected[i]));
            _deploy();
        }
    }

    function testFuzz_chainGuard(uint64 chainId) public {
        vm.chainId(chainId);
        if (chainId == 296 || chainId == 84_532) {
            _deploy();
        } else {
            vm.expectRevert(abi.encodeWithSelector(TestnetFaucet.UnsupportedChain.selector, chainId));
            _deploy();
        }
    }

    function test_constructorRejectsBadTokensAndAmounts() public {
        vm.expectRevert(TestnetFaucet.ZeroAddress.selector);
        new TestnetFaucet(owner, IERC20(address(0)), IERC20(address(tWBTC)), 1, 1);
        vm.expectRevert(TestnetFaucet.SameToken.selector);
        new TestnetFaucet(owner, IERC20(address(tUSDC)), IERC20(address(tUSDC)), 1, 1);
        vm.expectRevert(TestnetFaucet.ZeroAmounts.selector);
        new TestnetFaucet(owner, IERC20(address(tUSDC)), IERC20(address(tWBTC)), 0, 0);
    }
}

/// @notice Runs the deploy script's deployment step in memory. Nothing is broadcast.
contract DeployFaucetTest is Test {
    address internal owner = makeAddr("owner");
    DeployFaucet internal script;
    DemoToken internal tUSDC;
    DemoToken internal tWBTC;

    function setUp() public {
        vm.chainId(296);
        script = new DeployFaucet();
        tUSDC = new DemoToken("Frog Farm Demo USDC", "tUSDC", 6, owner);
        tWBTC = new DemoToken("Frog Farm Demo Wrapped BTC", "tWBTC", 8, owner);
    }

    function test_deploysAndFundsFaucet() public {
        TestnetFaucet faucet = script.deployFaucet(owner, tUSDC, tWBTC);
        assertEq(faucet.owner(), owner);
        assertEq(address(faucet.tokenA()), address(tUSDC));
        assertEq(address(faucet.tokenB()), address(tWBTC));
        assertEq(faucet.amountA(), 1_000e6);
        assertEq(faucet.amountB(), 0.01e8);
        assertEq(tUSDC.balanceOf(address(faucet)), 1_000_000e6);
        assertEq(tWBTC.balanceOf(address(faucet)), 10e8);

        address visitor = makeAddr("visitor");
        vm.prank(visitor);
        faucet.claim();
        assertEq(tUSDC.balanceOf(visitor), 1_000e6);
        assertEq(tWBTC.balanceOf(visitor), 1e6);
    }

    function test_rejectsBroadcasterThatDoesNotOwnTokens() public {
        address stranger = makeAddr("stranger");
        vm.expectRevert(abi.encodeWithSelector(DeployFaucet.NotTokenOwner.selector, address(tUSDC), owner, stranger));
        script.deployFaucet(stranger, tUSDC, tWBTC);
    }

    function test_rejectsSwappedTokens() public {
        vm.expectRevert(abi.encodeWithSelector(DeployFaucet.UnexpectedDecimals.selector, address(tWBTC), uint8(8)));
        script.deployFaucet(owner, tWBTC, tUSDC);
    }

    function test_runRejectsOtherChains() public {
        vm.chainId(84_532);
        vm.expectRevert(abi.encodeWithSelector(DeployFaucet.UnsupportedChain.selector, uint256(84_532)));
        script.run();
    }
}
