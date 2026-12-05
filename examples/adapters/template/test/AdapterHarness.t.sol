// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ISwapAdapter} from "../src/ISwapAdapter.sol";
import {TemplateUniswapV3Adapter, ISwapRouter02} from "../src/TemplateUniswapV3Adapter.sol";
import {MockToken, MockFeeToken, MockSwapRouter02} from "./Mocks.sol";

/// @notice Does what FrogVault._swapAndVerify does around every adapter call: approve exactly amountIn, call swap
/// with itself as the recipient, reset the approval to 0, then judge the swap only by its own balances.
/// The two settings below default to the vault's behaviour. Tests change them to see what an adapter does when the
/// recipient argument is someone else, or when the caller approves more than amountIn.
contract VaultHarness {
    using SafeERC20 for IERC20;

    address public recipientOverride;
    uint256 public extraApproval;
    uint256 public lastAllowanceLeft;

    error OverSpent(uint256 spent, uint256 amountIn);
    error InsufficientOutput(uint256 received, uint256 minAmountOut);

    function setRecipientOverride(address recipient) external {
        recipientOverride = recipient;
    }

    function setExtraApproval(uint256 amount) external {
        extraApproval = amount;
    }

    function swapAndVerify(
        address adapter,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        bytes calldata route
    ) external returns (uint256 spent, uint256 amountOut) {
        uint256 inBefore = IERC20(tokenIn).balanceOf(address(this));
        uint256 outBefore = IERC20(tokenOut).balanceOf(address(this));
        address recipient = recipientOverride == address(0) ? address(this) : recipientOverride;

        IERC20(tokenIn).forceApprove(adapter, amountIn + extraApproval);
        ISwapAdapter(adapter).swap(tokenIn, tokenOut, amountIn, minAmountOut, recipient, route);
        lastAllowanceLeft = IERC20(tokenIn).allowance(address(this), adapter);
        IERC20(tokenIn).forceApprove(adapter, 0);

        uint256 inAfter = IERC20(tokenIn).balanceOf(address(this));
        spent = inBefore > inAfter ? inBefore - inAfter : 0;
        if (spent > amountIn) revert OverSpent(spent, amountIn);

        amountOut = IERC20(tokenOut).balanceOf(address(this)) - outBefore;
        if (amountOut < minAmountOut) revert InsufficientOutput(amountOut, minAmountOut);
    }
}

/// @notice Proves the invariants a FrogVault relies on, offline, against a mock SwapRouter02.
/// To test your own adapter, change `_deployAdapter` and `_route`, and the "Template only" tests at the bottom.
contract AdapterHarnessTest is Test {
    VaultHarness internal vault;
    MockSwapRouter02 internal router;
    ISwapAdapter internal adapter;
    MockToken internal usdc;
    MockToken internal wbtc;
    MockToken internal weth;
    address internal stranger = makeAddr("stranger");

    uint256 internal constant AMOUNT = 1_000e6;

    // ---- Change these two for your adapter ----------------------------------------------------------------------

    function _deployAdapter(address router_) internal virtual returns (ISwapAdapter) {
        return new TemplateUniswapV3Adapter(ISwapRouter02(router_));
    }

    /// @dev A valid one-hop route from tokenIn to tokenOut in your adapter's route encoding.
    function _route(address tokenIn, address tokenOut) internal pure virtual returns (bytes memory) {
        return abi.encodePacked(tokenIn, uint24(500), tokenOut);
    }

    // -------------------------------------------------------------------------------------------------------------

    function setUp() public {
        vault = new VaultHarness();
        router = new MockSwapRouter02();
        adapter = _deployAdapter(address(router));
        usdc = new MockToken("USDC", 6);
        wbtc = new MockToken("WBTC", 8);
        weth = new MockToken("WETH", 18);
        usdc.mint(address(vault), 1_000_000e6);
    }

    function _swap(uint256 amountIn, uint256 minOut, bytes memory route)
        internal
        returns (uint256 spent, uint256 amountOut)
    {
        return vault.swapAndVerify(address(adapter), address(usdc), address(wbtc), amountIn, minOut, route);
    }

    /// @dev The adapter keeps no tokens and no allowances once a swap is over.
    function _assertKeepsNothing(uint256 dustIn) internal view {
        assertEq(usdc.balanceOf(address(adapter)), dustIn, "adapter kept tokenIn");
        assertEq(wbtc.balanceOf(address(adapter)), 0, "adapter kept tokenOut");
        assertEq(usdc.allowance(address(adapter), address(router)), 0, "router allowance left");
        assertEq(usdc.allowance(address(vault), address(adapter)), 0, "vault allowance left");
    }

    function test_interfaceSelectorMatchesFrogVault() public pure {
        assertEq(ISwapAdapter.swap.selector, bytes4(keccak256("swap(address,address,uint256,uint256,address,bytes)")));
        assertEq(ISwapAdapter.swap.selector, bytes4(0xb69cbf9f));
    }

    function test_paysTheCallerAndKeepsNothing() public {
        uint256 strangerBefore = wbtc.balanceOf(stranger);
        (uint256 spent, uint256 out) = _swap(AMOUNT, 1, _route(address(usdc), address(wbtc)));
        assertEq(spent, AMOUNT, "spent");
        assertEq(out, AMOUNT * 2, "output reached the vault");
        assertEq(wbtc.balanceOf(stranger), strangerBefore);
        _assertKeepsNothing(0);
    }

    /// @dev Generic: whatever the adapter does with a recipient other than its caller, output must not leave the
    /// caller. Reverting, as the template does, passes. Paying the caller anyway also passes.
    function test_recipientArgumentCannotRedirectOutput() public {
        bytes memory route = _route(address(usdc), address(wbtc));
        vault.setRecipientOverride(stranger);
        try vault.swapAndVerify(address(adapter), address(usdc), address(wbtc), AMOUNT, 1, route) returns (
            uint256, uint256 out
        ) {
            assertGt(out, 0, "output must land in the caller");
        } catch {}
        assertEq(wbtc.balanceOf(stranger), 0, "output went to the recipient argument");
        _assertKeepsNothing(0);
    }

    /// @dev The vault approves exactly amountIn. A looser caller must still lose exactly amountIn and no more.
    function test_pullsExactlyAmountInEvenWithALargerApproval() public {
        vault.setExtraApproval(AMOUNT * 2);
        (uint256 spent,) = _swap(AMOUNT, 1, _route(address(usdc), address(wbtc)));
        assertEq(spent, AMOUNT);
        assertEq(vault.lastAllowanceLeft(), AMOUNT * 2, "adapter pulled more than amountIn");
        _assertKeepsNothing(0);
    }

    function test_refundsInputTheVenueDidNotUse() public {
        router.setConsumeBps(6_000);
        (uint256 spent, uint256 out) = _swap(AMOUNT, 1, _route(address(usdc), address(wbtc)));
        assertEq(spent, AMOUNT * 6 / 10, "vault charged only what the venue used");
        assertEq(out, AMOUNT * 6 / 10 * 2);
        _assertKeepsNothing(0);
    }

    function test_neverPaysOutStrayDust() public {
        usdc.mint(address(adapter), 7);
        router.setConsumeBps(5_000);
        (uint256 spent,) = _swap(AMOUNT, 1, _route(address(usdc), address(wbtc)));
        assertEq(spent, AMOUNT / 2);
        _assertKeepsNothing(7);
    }

    function test_revertsBelowTheMinimum() public {
        bytes memory route = _route(address(usdc), address(wbtc));
        vm.expectRevert();
        _swap(AMOUNT, AMOUNT * 2 + 1, route);
    }

    function test_revertsWhenTheRouteEndsElsewhere() public {
        bytes[3] memory bad = [
            _route(address(weth), address(wbtc)), // starts at the wrong token
            _route(address(usdc), address(weth)), // ends at the wrong token
            _route(address(wbtc), address(usdc)) // reversed
        ];
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert();
            _swap(AMOUNT, 1, bad[i]);
        }
    }

    function test_revertsOnMalformedRoutes() public {
        bytes memory good = _route(address(usdc), address(wbtc));
        bytes[4] memory bad = [
            bytes(""),
            abi.encodePacked(address(usdc)),
            abi.encodePacked(good, uint8(0)),
            _slice(good, good.length - 1)
        ];
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert();
            _swap(AMOUNT, 1, bad[i]);
        }
    }

    function test_refusesFeeOnTransferInput() public {
        MockFeeToken fee = new MockFeeToken();
        fee.mint(address(vault), AMOUNT);
        bytes memory route = _route(address(fee), address(wbtc));
        vm.expectRevert();
        vault.swapAndVerify(address(adapter), address(fee), address(wbtc), AMOUNT, 1, route);
    }

    /// @dev Mirrors the browser checks: no proxy slots, no admin functions, no DELEGATECALL, CALLCODE or SELFDESTRUCT.
    function test_hasNoAdminSurfaceAndNoDangerousOpcodes() public {
        bytes32[3] memory slots = [
            bytes32(uint256(keccak256("eip1967.proxy.implementation")) - 1),
            bytes32(uint256(keccak256("eip1967.proxy.admin")) - 1),
            bytes32(uint256(keccak256("eip1967.proxy.beacon")) - 1)
        ];
        for (uint256 i; i < slots.length; ++i) {
            assertEq(vm.load(address(adapter), slots[i]), bytes32(0), "proxy slot set");
        }

        bytes[8] memory admin = [
            abi.encodeWithSignature("owner()"),
            abi.encodeWithSignature("transferOwnership(address)", stranger),
            abi.encodeWithSignature("pause()"),
            abi.encodeWithSignature("unpause()"),
            abi.encodeWithSignature("upgradeTo(address)", stranger),
            abi.encodeWithSignature("upgradeToAndCall(address,bytes)", stranger, ""),
            abi.encodeWithSignature("setRouter(address)", stranger),
            abi.encodeWithSignature("implementation()")
        ];
        for (uint256 i; i < admin.length; ++i) {
            (bool ok,) = address(adapter).call(admin[i]);
            assertFalse(ok, "admin function answered");
        }

        bytes memory code = address(adapter).code;
        assertGt(code.length, 0);
        // Skip the CBOR metadata solc appends; its last two bytes are its length.
        uint256 end = code.length - 2 - (uint256(uint8(code[code.length - 2])) << 8 | uint8(code[code.length - 1]));
        for (uint256 pc; pc < end; ++pc) {
            uint8 op = uint8(code[pc]);
            assertTrue(op != 0xf4, "DELEGATECALL");
            assertTrue(op != 0xf2, "CALLCODE");
            assertTrue(op != 0xff, "SELFDESTRUCT");
            if (op >= 0x60 && op <= 0x7f) pc += op - 0x5f; // skip PUSH1..PUSH32 data
        }
    }

    function testFuzz_vaultInvariantsHold(uint256 amountIn, uint256 consumeBps, uint256 dust) public {
        amountIn = bound(amountIn, 1, 1_000_000e6);
        consumeBps = bound(consumeBps, 1, 10_000);
        dust = bound(dust, 0, 1e18);
        usdc.mint(address(adapter), dust);
        router.setConsumeBps(consumeBps);
        uint256 used = amountIn * consumeBps / 10_000;
        vm.assume(used > 0);

        (uint256 spent, uint256 out) = _swap(amountIn, 1, _route(address(usdc), address(wbtc)));
        assertLe(spent, amountIn, "OverSpent");
        assertEq(spent, used);
        assertEq(out, used * 2);
        _assertKeepsNothing(dust);
    }

    // ---- Template only: exact errors and routing details of TemplateUniswapV3Adapter ------------------------------

    function test_template_rejectsARecipientOtherThanTheCaller() public {
        bytes memory route = _route(address(usdc), address(wbtc));
        vault.setRecipientOverride(stranger);
        vm.expectRevert(TemplateUniswapV3Adapter.RecipientNotCaller.selector);
        _swap(AMOUNT, 1, route);
    }

    function test_template_namesTheCallerAsTheRouterRecipient() public {
        _swap(AMOUNT, 1, _route(address(usdc), address(wbtc)));
        assertEq(router.lastRecipient(), address(vault));
    }

    function test_template_routeErrors() public {
        bytes memory good = _route(address(usdc), address(wbtc));
        vm.expectRevert(TemplateUniswapV3Adapter.InvalidPath.selector);
        _swap(AMOUNT, 1, abi.encodePacked(good, uint8(0)));
        vm.expectRevert(TemplateUniswapV3Adapter.PathTokenMismatch.selector);
        _swap(AMOUNT, 1, _route(address(usdc), address(weth)));
        // A two-hop path must still end at tokenOut.
        bytes memory twoHop = abi.encodePacked(address(usdc), uint24(500), address(weth), uint24(3000), address(wbtc));
        (uint256 spent,) = _swap(AMOUNT, 1, twoHop);
        assertEq(spent, AMOUNT);
    }

    function test_template_refusesZeroRouter() public {
        vm.expectRevert(TemplateUniswapV3Adapter.ZeroAddress.selector);
        new TemplateUniswapV3Adapter(ISwapRouter02(address(0)));
    }

    function test_template_reportsInputNotReceived() public {
        MockFeeToken fee = new MockFeeToken();
        fee.mint(address(vault), AMOUNT);
        bytes memory route = _route(address(fee), address(wbtc));
        vm.expectRevert(
            abi.encodeWithSelector(TemplateUniswapV3Adapter.InputNotReceived.selector, AMOUNT * 99 / 100, AMOUNT)
        );
        vault.swapAndVerify(address(adapter), address(fee), address(wbtc), AMOUNT, 1, route);
    }

    function _slice(bytes memory b, uint256 len) internal pure returns (bytes memory out) {
        out = new bytes(len);
        for (uint256 i; i < len; ++i) {
            out[i] = b[i];
        }
    }
}
