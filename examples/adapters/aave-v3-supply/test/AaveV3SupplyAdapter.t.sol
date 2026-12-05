// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ISwapAdapter} from "../src/ISwapAdapter.sol";
import {AaveV3SupplyAdapter, IAaveV3Pool} from "../src/AaveV3SupplyAdapter.sol";
import {MockToken, MockFeeToken, MockAToken, MockAavePool} from "./Mocks.sol";

/// @notice Does what FrogVault._swapAndVerify does around every adapter call: approve exactly amountIn, call swap
/// with itself as the recipient, reset the approval to 0, then judge the swap only by its own balances. Copied from
/// the adapter template (examples/adapters/template/test/AdapterHarness.t.sol).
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

/// @notice Offline unit tests against an Aave V3 Pool stand-in with Aave V3.5 rounding.
contract AaveV3SupplyAdapterTest is Test {
    uint256 internal constant RAY = 1e27;
    uint256 internal constant AMOUNT = 10e6;

    VaultHarness internal vault;
    MockAavePool internal pool;
    MockToken internal usdc;
    MockAToken internal aUsdc;
    AaveV3SupplyAdapter internal adapter;
    address internal stranger = makeAddr("stranger");

    function setUp() public {
        vault = new VaultHarness();
        usdc = new MockToken("USDC", 6);
        pool = new MockAavePool();
        aUsdc = pool.init(IERC20(address(usdc)));
        adapter = new AaveV3SupplyAdapter(IAaveV3Pool(address(pool)), address(usdc), address(aUsdc));
        usdc.mint(address(vault), 1_000_000e6);
        // Extra pool cash so interest (a higher index) can be withdrawn.
        usdc.mint(address(pool), 1_000_000e6);
    }

    function _supplyRoute() internal view returns (bytes memory) {
        return abi.encode(uint8(1), address(pool));
    }

    function _withdrawRoute() internal view returns (bytes memory) {
        return abi.encode(uint8(2), address(pool));
    }

    function _supply(uint256 amountIn, uint256 minOut) internal returns (uint256 spent, uint256 out) {
        return vault.swapAndVerify(address(adapter), address(usdc), address(aUsdc), amountIn, minOut, _supplyRoute());
    }

    function _withdraw(uint256 amountIn, uint256 minOut) internal returns (uint256 spent, uint256 out) {
        return vault.swapAndVerify(address(adapter), address(aUsdc), address(usdc), amountIn, minOut, _withdrawRoute());
    }

    function _assertKeepsNothing() internal view {
        assertEq(usdc.balanceOf(address(adapter)), 0, "adapter kept underlying");
        assertEq(aUsdc.balanceOf(address(adapter)), 0, "adapter kept aTokens");
        assertEq(aUsdc.scaledBalanceOf(address(adapter)), 0, "adapter kept scaled aTokens");
        assertEq(usdc.allowance(address(adapter), address(pool)), 0, "pool allowance left");
        assertEq(usdc.allowance(address(vault), address(adapter)), 0, "vault underlying allowance left");
        assertEq(aUsdc.allowance(address(vault), address(adapter)), 0, "vault aToken allowance left");
    }

    // ---- Generic rules (from the template) ----------------------------------------------------------------------

    function test_interfaceSelectorMatchesFrogVault() public pure {
        assertEq(ISwapAdapter.swap.selector, bytes4(0xb69cbf9f));
    }

    function test_supplyMintsATokensToTheCaller() public {
        (uint256 spent, uint256 out) = _supply(AMOUNT, AMOUNT);
        assertEq(spent, AMOUNT);
        assertEq(out, AMOUNT);
        assertEq(aUsdc.balanceOf(address(vault)), AMOUNT);
        assertEq(pool.lastOnBehalfOf(), address(vault), "onBehalfOf must be the vault");
        _assertKeepsNothing();
    }

    function test_withdrawPaysUnderlyingToTheCaller() public {
        _supply(AMOUNT, 1);
        (uint256 spent, uint256 out) = _withdraw(AMOUNT, AMOUNT);
        assertEq(spent, AMOUNT);
        assertEq(out, AMOUNT);
        assertEq(aUsdc.balanceOf(address(vault)), 0);
        assertEq(pool.lastTo(), address(vault), "withdraw `to` must be the vault");
        _assertKeepsNothing();
    }

    function test_recipientArgumentCannotRedirectOutput() public {
        vault.setRecipientOverride(stranger);
        vm.expectRevert(AaveV3SupplyAdapter.RecipientNotCaller.selector);
        _supply(AMOUNT, 1);
        assertEq(aUsdc.balanceOf(stranger), 0);
    }

    function test_pullsExactlyAmountInEvenWithALargerApproval() public {
        vault.setExtraApproval(AMOUNT * 2);
        (uint256 spent,) = _supply(AMOUNT, 1);
        assertEq(spent, AMOUNT);
        assertEq(vault.lastAllowanceLeft(), AMOUNT * 2, "adapter pulled more than amountIn");

        (spent,) = _withdraw(AMOUNT / 2, 1);
        assertEq(spent, AMOUNT / 2);
        assertEq(vault.lastAllowanceLeft(), AMOUNT * 2, "adapter pulled more aTokens than amountIn");
    }

    function test_refundsUnderlyingThePoolDidNotTake() public {
        pool.setSupplyConsumeBps(6_000);
        (uint256 spent, uint256 out) = _supply(AMOUNT, 1);
        assertEq(spent, AMOUNT * 6 / 10, "vault charged only what the pool took");
        assertEq(out, AMOUNT * 6 / 10);
        _assertKeepsNothing();
    }

    function test_neverPaysOutStrayUnderlyingDust() public {
        usdc.mint(address(adapter), 7);
        (uint256 spent, uint256 out) = _supply(AMOUNT, 1);
        assertEq(spent, AMOUNT);
        assertEq(out, AMOUNT);
        assertEq(usdc.balanceOf(address(adapter)), 7);
    }

    function test_neverPaysOutStrayATokenDust() public {
        _supply(AMOUNT * 2, 1);
        // Someone sends the adapter 5 aTokens; a later withdrawal must not redeem them for the vault.
        vm.prank(address(vault));
        aUsdc.transfer(address(adapter), 5);
        uint256 dust = aUsdc.balanceOf(address(adapter));
        (, uint256 out) = _withdraw(AMOUNT, 1);
        assertEq(out, AMOUNT);
        assertGe(aUsdc.balanceOf(address(adapter)), dust - 1, "dust was paid out");
    }

    function test_revertsBelowTheMinimum() public {
        vm.expectRevert(abi.encodeWithSelector(AaveV3SupplyAdapter.InsufficientOutput.selector, AMOUNT, AMOUNT + 1));
        _supply(AMOUNT, AMOUNT + 1);
    }

    function test_refusesFeeOnTransferInput() public {
        MockFeeToken fee = new MockFeeToken();
        MockAavePool feePool = new MockAavePool();
        MockAToken aFee = feePool.init(IERC20(address(fee)));
        AaveV3SupplyAdapter feeAdapter =
            new AaveV3SupplyAdapter(IAaveV3Pool(address(feePool)), address(fee), address(aFee));
        fee.mint(address(vault), AMOUNT);
        bytes memory route = abi.encode(uint8(1), address(feePool));
        vm.expectRevert(
            abi.encodeWithSelector(AaveV3SupplyAdapter.InputNotReceived.selector, AMOUNT * 99 / 100, AMOUNT)
        );
        vault.swapAndVerify(address(feeAdapter), address(fee), address(aFee), AMOUNT, 1, route);
    }

    function test_hasNoAdminSurfaceAndNoDangerousOpcodes() public {
        bytes32[3] memory slots = [
            bytes32(uint256(keccak256("eip1967.proxy.implementation")) - 1),
            bytes32(uint256(keccak256("eip1967.proxy.admin")) - 1),
            bytes32(uint256(keccak256("eip1967.proxy.beacon")) - 1)
        ];
        for (uint256 i; i < slots.length; ++i) {
            assertEq(vm.load(address(adapter), slots[i]), bytes32(0), "proxy slot set");
        }
        bytes[9] memory admin = [
            abi.encodeWithSignature("owner()"),
            abi.encodeWithSignature("transferOwnership(address)", stranger),
            abi.encodeWithSignature("pause()"),
            abi.encodeWithSignature("unpause()"),
            abi.encodeWithSignature("upgradeTo(address)", stranger),
            abi.encodeWithSignature("upgradeToAndCall(address,bytes)", stranger, ""),
            abi.encodeWithSignature("setPool(address)", stranger),
            abi.encodeWithSignature("implementation()"),
            abi.encodeWithSignature("sweep(address)", stranger)
        ];
        for (uint256 i; i < admin.length; ++i) {
            (bool ok,) = address(adapter).call(admin[i]);
            assertFalse(ok, "admin function answered");
        }
        bytes memory code = address(adapter).code;
        uint256 end = code.length - 2 - (uint256(uint8(code[code.length - 2])) << 8 | uint8(code[code.length - 1]));
        for (uint256 pc; pc < end; ++pc) {
            uint8 op = uint8(code[pc]);
            assertTrue(op != 0xf4, "DELEGATECALL");
            assertTrue(op != 0xf2, "CALLCODE");
            assertTrue(op != 0xff, "SELFDESTRUCT");
            if (op >= 0x60 && op <= 0x7f) pc += op - 0x5f;
        }
    }

    // ---- Route validation ---------------------------------------------------------------------------------------

    function test_routeForMatchesTheEncoding() public view {
        assertEq(adapter.routeFor(1), _supplyRoute());
        assertEq(adapter.routeFor(2), _withdrawRoute());
        assertEq(_supplyRoute().length, 64);
    }

    function test_revertsOnMalformedRoutes() public {
        bytes memory good = _supplyRoute();
        bytes[4] memory bad = [
            bytes(""),
            abi.encodePacked(uint8(1), address(pool)), // packed, 21 bytes
            abi.encodePacked(good, uint8(0)), // trailing byte
            abi.encode(uint8(1), address(pool), address(usdc)) // extra word
        ];
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert(AaveV3SupplyAdapter.InvalidRoute.selector);
            vault.swapAndVerify(address(adapter), address(usdc), address(aUsdc), AMOUNT, 1, bad[i]);
        }
    }

    function test_revertsOnUnknownDirection() public {
        uint8[3] memory dirs = [0, 3, 255];
        for (uint256 i; i < dirs.length; ++i) {
            bytes memory route = abi.encode(dirs[i], address(pool));
            vm.expectRevert(AaveV3SupplyAdapter.InvalidRoute.selector);
            vault.swapAndVerify(address(adapter), address(usdc), address(aUsdc), AMOUNT, 1, route);
        }
    }

    function test_revertsOnAnotherPool() public {
        bytes memory route = abi.encode(uint8(1), stranger);
        vm.expectRevert(abi.encodeWithSelector(AaveV3SupplyAdapter.WrongPool.selector, stranger));
        vault.swapAndVerify(address(adapter), address(usdc), address(aUsdc), AMOUNT, 1, route);
    }

    function test_revertsWhenDirectionDoesNotMatchTokens() public {
        _supply(AMOUNT, 1);
        // A supply route with withdraw tokens, and the reverse.
        vm.expectRevert(AaveV3SupplyAdapter.TokenMismatch.selector);
        vault.swapAndVerify(address(adapter), address(aUsdc), address(usdc), AMOUNT, 1, _supplyRoute());
        vm.expectRevert(AaveV3SupplyAdapter.TokenMismatch.selector);
        vault.swapAndVerify(address(adapter), address(usdc), address(aUsdc), AMOUNT, 1, _withdrawRoute());
        // Some other token pair.
        MockToken other = new MockToken("OTHER", 6);
        other.mint(address(vault), AMOUNT);
        vm.expectRevert(AaveV3SupplyAdapter.TokenMismatch.selector);
        vault.swapAndVerify(address(adapter), address(other), address(aUsdc), AMOUNT, 1, _supplyRoute());
    }

    function test_constructorChecks() public {
        vm.expectRevert(AaveV3SupplyAdapter.ZeroAddress.selector);
        new AaveV3SupplyAdapter(IAaveV3Pool(address(0)), address(usdc), address(aUsdc));
        vm.expectRevert(AaveV3SupplyAdapter.ZeroAddress.selector);
        new AaveV3SupplyAdapter(IAaveV3Pool(address(pool)), address(0), address(aUsdc));
        vm.expectRevert(AaveV3SupplyAdapter.ZeroAddress.selector);
        new AaveV3SupplyAdapter(IAaveV3Pool(address(pool)), address(usdc), address(0));
        // The aToken must belong to the given underlying and Pool.
        MockToken other = new MockToken("OTHER", 6);
        vm.expectRevert(AaveV3SupplyAdapter.ATokenMismatch.selector);
        new AaveV3SupplyAdapter(IAaveV3Pool(address(pool)), address(other), address(aUsdc));
        vm.expectRevert(AaveV3SupplyAdapter.ATokenMismatch.selector);
        new AaveV3SupplyAdapter(IAaveV3Pool(stranger), address(usdc), address(aUsdc));
    }

    // ---- Aave rounding -------------------------------------------------------------------------------------------

    /// @dev With an index above 1, pulling X aTokens debits the vault X + 1 for these amounts (as seen on Base Sepolia
    /// for 10_000_000 and 5). The adapter must send the excess back, or the vault would revert with OverSpent.
    function test_withdrawNeverDebitsTheVaultMoreThanAmountIn() public {
        aUsdc.setIndex(1_298_280_777_916_125_335_155_888_691); // Base Sepolia USDC index on 2026-12-05
        _supply(100e6, 1);
        uint256[4] memory amounts = [uint256(10_000_000), 5, 999_999, 1_234_567];
        for (uint256 i; i < amounts.length; ++i) {
            (uint256 spent, uint256 out) = _withdraw(amounts[i], 1);
            assertLe(spent, amounts[i], "OverSpent");
            assertGe(out + 2, amounts[i], "withdrew far less than requested");
            _assertKeepsNothing();
        }
    }

    function testFuzz_roundTripHoldsTheVaultInvariants(uint256 amountIn, uint256 index, uint256 withdrawShare) public {
        amountIn = bound(amountIn, 3, 100_000e6);
        // Aave's reserve indexes start at 1 ray and grow slowly; Base Sepolia USDC is at 1.30. Rounding loses less
        // than one index's worth of raw units, so up to 2 below 2 ray.
        index = bound(index, RAY, 2 * RAY);
        withdrawShare = bound(withdrawShare, 1, 10_000);
        aUsdc.setIndex(index);

        (uint256 spent, uint256 out) = _supply(amountIn, 1);
        assertEq(spent, amountIn, "supply spent");
        // Aave rounds a supply's scaled amount down, so the vault may see a unit less, never more.
        assertLe(out, amountIn);
        assertGe(out + 2, amountIn);
        _assertKeepsNothing();

        uint256 aIn = aUsdc.balanceOf(address(vault)) * withdrawShare / 10_000;
        vm.assume(aIn > 2);
        uint256 usdcBefore = usdc.balanceOf(address(vault));
        (spent, out) = _withdraw(aIn, 1);
        assertLe(spent, aIn, "OverSpent");
        assertEq(usdc.balanceOf(address(vault)) - usdcBefore, out);
        assertGe(out + 2, spent, "withdraw paid less than it took");
        _assertKeepsNothing();
    }
}
