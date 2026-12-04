// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC721Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {FrogVault} from "../../src/FrogVault.sol";
import {IFrogPositions} from "../../src/interfaces/IFrogPositions.sol";
import {IPositionDriver, PoolKey} from "../../src/interfaces/IPositionDriver.sol";
import {UniswapV3PositionDriver, INonfungiblePositionManagerV3} from "../../src/drivers/UniswapV3PositionDriver.sol";
import {MockAggregator} from "../mocks/MockAggregator.sol";
import {MockReentrantERC20} from "../mocks/MockReentrantERC20.sol";
import {MockFeeOnTransferERC20} from "../mocks/MockFeeOnTransferERC20.sol";
import {MockV3Pool} from "../mocks/v3/MockV3Pool.sol";
import {PositionsBase} from "./PositionsBase.sol";

/// @notice Attacks on custody, authorization, reentrancy and token handling of FrogVaultV2 range orders.
contract FrogVaultV2AdversarialTest is PositionsBase {
    address internal constant RENT_ADDR = address(0x4000000000000000000000000000000000000004);
    address internal constant FOT_ADDR = address(0x5000000000000000000000000000000000000005);
    MockReentrantERC20 internal rent;
    MockAggregator internal rentFeed;
    uint256 internal rentSell; // deposits RENT (token1 of USDC/RENT)
    uint256 internal fotSell; // deposits FOT (token1 of USDC/FOT)

    function setUp() public override {
        super.setUp();
        deployCodeTo("MockReentrantERC20.sol:MockReentrantERC20", abi.encode("Hooked", "RENT", uint8(18)), RENT_ADDR);
        deployCodeTo(
            "MockFeeOnTransferERC20.sol:MockFeeOnTransferERC20", abi.encode("Taxed", "FOT", uint8(18)), FOT_ADDR
        );
        rent = MockReentrantERC20(RENT_ADDR);
        rentFeed = new MockAggregator(8, 10e8);
        MockV3Pool rentPool = v3Factory.createPool(USDC_ADDR, RENT_ADDR, FEE);
        MockV3Pool fotPool = v3Factory.createPool(USDC_ADDR, FOT_ADDR, FEE);
        rentPool.setTick(0);
        fotPool.setTick(0);
        _setToken(RENT_ADDR, _cfg(address(rentFeed)));
        _setToken(FOT_ADDR, _cfg(address(rentFeed)));
        rentSell = _grantOne(_params(RENT_ADDR, IFrogPositions.Side.Sell));
        fotSell = _grantOne(_params(FOT_ADDR, IFrogPositions.Side.Sell));
        rentPool.setTick(vault.oracleTick(rentSell));
        fotPool.setTick(vault.oracleTick(fotSell));
        rent.mint(address(vault), 1_000e18);
        rent.mint(address(npm), 1_000_000e18);
        MockFeeOnTransferERC20(FOT_ADDR).mint(address(vault), 1_000e18);
    }

    // ------------------------------------------------------------------
    // NFT custody
    // ------------------------------------------------------------------

    function test_operatorCannotTransferApproveOrPermitTheNft() public {
        uint256 id = _open(ethBuy, 1_000e6);
        uint256 tokenId = vault.getPosition(id).tokenId;

        vm.startPrank(operator);
        vm.expectRevert(abi.encodeWithSelector(IERC721Errors.ERC721InsufficientApproval.selector, operator, tokenId));
        npm.transferFrom(address(vault), operator, tokenId);
        vm.expectRevert(abi.encodeWithSelector(IERC721Errors.ERC721InsufficientApproval.selector, operator, tokenId));
        npm.safeTransferFrom(address(vault), operator, tokenId);
        vm.expectRevert(abi.encodeWithSelector(IERC721Errors.ERC721InvalidApprover.selector, operator));
        npm.approve(operator, tokenId);
        // NPM permit checks a contract owner through EIP-1271, which the vault does not implement.
        vm.expectRevert();
        npm.permit(operator, tokenId, block.timestamp, 27, bytes32(uint256(1)), bytes32(uint256(2)));
        // Direct position-manager calls are not authorized either.
        vm.expectRevert(bytes("Not approved"));
        npm.collect(
            INonfungiblePositionManagerV3.CollectParams(tokenId, operator, type(uint128).max, type(uint128).max)
        );
        vm.stopPrank();

        assertEq(npm.ownerOf(tokenId), address(vault));
        assertEq(npm.getApproved(tokenId), address(0));
        assertFalse(npm.isApprovedForAll(address(vault), operator));
    }

    function test_vaultHasNoEip1271OrNftReceiver() public {
        (bool ok,) = address(vault).call(abi.encodeWithSelector(IERC1271.isValidSignature.selector, bytes32(0), ""));
        assertFalse(ok);
        (ok,) = address(vault)
            .call(
                abi.encodeWithSelector(
                    bytes4(keccak256("onERC721Received(address,address,uint256,bytes)")), address(0), address(0), 0, ""
                )
            );
        assertFalse(ok);
    }

    function test_operatorMulticallReachesOnlyPublicFunctions() public {
        uint256 id = _open(ethBuy, 1_000e6);
        uint256 tokenId = vault.getPosition(id).tokenId;
        FrogVault.Call[] memory calls = new FrogVault.Call[](1);
        calls[0] = FrogVault.Call(
            address(npm),
            0,
            abi.encodeWithSignature("transferFrom(address,address,uint256)", address(vault), operator, tokenId)
        );
        bytes[] memory batch = new bytes[](1);
        batch[0] = abi.encodeCall(FrogVault.ownerExecute, (calls));
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, operator));
        vault.multicall(batch);

        batch[0] = abi.encodeCall(FrogVault.withdraw, (USDC_ADDR, operator, 1));
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, operator));
        vault.multicall(batch);

        // A batch of the operator's own powers works and keeps everything in the vault.
        batch = new bytes[](2);
        batch[0] = abi.encodeCall(IFrogPositionsCalls.collectFees, (id));
        batch[1] = abi.encodeCall(IFrogPositionsCalls.closePosition, (id, block.timestamp));
        vm.prank(operator);
        vault.multicall(batch);
        assertEq(usdc.balanceOf(operator), 0);
    }

    function test_driverRefusesDirectCalls() public {
        PoolKey memory key = PoolKey(WETH_ADDR, USDC_ADDR, FEE, SPACING, address(0));
        vm.startPrank(attacker);
        vm.expectRevert(UniswapV3PositionDriver.NotDelegateCall.selector);
        driver.mint(IPositionDriver.MintParams(key, -10, 0, 0, 1, block.timestamp));
        vm.expectRevert(UniswapV3PositionDriver.NotDelegateCall.selector);
        driver.collectFees(key, 1, block.timestamp);
        vm.expectRevert(UniswapV3PositionDriver.NotDelegateCall.selector);
        driver.burn(key, 1, 0, 0, 0, block.timestamp);
        vm.stopPrank();
    }

    function test_strangerExitsAlwaysPayTheVault() public {
        uint256 id = _open(ethBuy, 1_000e6);
        npm.accrueFees(vault.getPosition(id).tokenId, 0.001e18, 1e6);
        _cross(id);
        vm.prank(attacker);
        vm.expectRevert(IFrogPositions.NotAuthorized.selector);
        vault.collectFees(id);
        uint256 wethBefore = weth.balanceOf(address(vault));
        vm.prank(attacker);
        vault.closeCrossed(id);
        assertGt(weth.balanceOf(address(vault)), wethBefore);
        assertEq(weth.balanceOf(attacker), 0);
        assertEq(usdc.balanceOf(attacker), 0);
    }

    // ------------------------------------------------------------------
    // Reentrancy through token callbacks (P12)
    // ------------------------------------------------------------------

    function _rentBand() internal view returns (int24 lo, int24 hi) {
        return _band(rentSell, int24(uint24(MIN_OFF)), 100);
    }

    function _assertBlocked(bytes memory expected) internal view {
        assertTrue(rent.attempted());
        assertFalse(rent.succeeded());
        assertEq(rent.revertData(), expected);
    }

    function test_reentrancy_duringOpenIsBlockedEverywhere() public {
        (int24 lo, int24 hi) = _rentBand();
        bytes memory guarded = abi.encodeWithSelector(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        bytes memory notOwner = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, RENT_ADDR);
        FrogVault.Call[] memory none = new FrogVault.Call[](0);

        bytes[5] memory guardedCalls = [
            abi.encodeCall(IFrogPositionsCalls.openPosition, (rentSell, lo, hi, 1e18, block.timestamp)),
            abi.encodeCall(IFrogPositionsCalls.closePosition, (1, block.timestamp)),
            abi.encodeCall(IFrogPositionsCalls.closeCrossed, (1)),
            abi.encodeCall(IFrogPositionsCalls.unwind, (1)),
            abi.encodeCall(FrogVault.execute, (1, 1, 1, "", block.timestamp))
        ];
        for (uint256 i; i < guardedCalls.length; ++i) {
            rent.arm(address(vault), guardedCalls[i]);
            vm.prank(operator);
            vault.openPosition(rentSell, lo, hi, 1e18, block.timestamp);
            _assertBlocked(guarded);
            vm.prank(owner);
            vault.closeAllPositions(block.timestamp);
            vm.warp(block.timestamp + 6 hours);
            rentFeed.set(10e8, block.timestamp);
            usdcFeed.set(1e8, block.timestamp);
            ethFeed.set(3_000e8, block.timestamp);
            btcFeed.set(60_000e8, block.timestamp);
        }

        // Owner-only functions see the token, not the owner, as the caller.
        rent.arm(address(vault), abi.encodeCall(FrogVault.ownerExecute, (none)));
        vm.prank(operator);
        vault.openPosition(rentSell, lo, hi, 1e18, block.timestamp);
        _assertBlocked(notOwner);

        rent.arm(address(vault), abi.encodeCall(FrogVault.withdraw, (USDC_ADDR, RENT_ADDR, 1)));
        vm.prank(operator);
        vault.openPosition(rentSell, lo, hi, 1e18, block.timestamp);
        _assertBlocked(notOwner);
    }

    function test_reentrancy_duringCloseIsBlocked() public {
        (int24 lo, int24 hi) = _rentBand();
        vm.prank(operator);
        uint256 a = vault.openPosition(rentSell, lo, hi, 1e18, block.timestamp);
        vm.prank(operator);
        uint256 b = vault.openPosition(rentSell, lo, hi, 1e18, block.timestamp);
        // The close pays RENT back to the vault; the hook tries to close the other order mid-call.
        rent.arm(address(vault), abi.encodeCall(IFrogPositionsCalls.closePosition, (b, block.timestamp)));
        vm.prank(operator);
        vault.closePosition(a, block.timestamp);
        _assertBlocked(abi.encodeWithSelector(ReentrancyGuard.ReentrancyGuardReentrantCall.selector));
        assertEq(uint8(vault.getPosition(b).state), uint8(IFrogPositions.PositionState.Open));
    }

    function test_donationOfOtherTokenDuringOpenReverts() public {
        (int24 lo, int24 hi) = _rentBand();
        // Mid-mint, the hooked token pushes USDC (the other token) into the vault. The one-sided check refuses it.
        usdc.mint(RENT_ADDR, 1);
        rent.arm(address(usdc), abi.encodeCall(IERC20.transfer, (address(vault), 1)));
        vm.prank(operator);
        vm.expectRevert(IFrogPositions.OneSidedViolation.selector);
        vault.openPosition(rentSell, lo, hi, 1e18, block.timestamp);
    }

    // ------------------------------------------------------------------
    // Odd tokens and budget
    // ------------------------------------------------------------------

    function test_feeOnTransferDepositIsRefused() public {
        (int24 lo, int24 hi) = _band(fotSell, int24(uint24(MIN_OFF)), 100);
        vm.prank(operator);
        vm.expectRevert(bytes("M1"));
        vault.openPosition(fotSell, lo, hi, 1e18, block.timestamp);
    }

    function test_cancelDoesNotRefundBudget() public {
        uint256 id = _open(ethBuy, 5_000e6);
        uint256 spent = vault.getPositionGrant(ethBuy).spentUsdE6;
        vm.prank(operator);
        vault.closePosition(id, block.timestamp);
        IFrogPositions.PositionGrantView memory g = vault.getPositionGrant(ethBuy);
        assertEq(g.spentUsdE6, spent);
        assertEq(g.openUsdE6, 0);
    }
}

/// @dev Selectors for multicall batches.
interface IFrogPositionsCalls {
    function openPosition(uint256 grantId, int24 tickLower, int24 tickUpper, uint256 amountIn, uint256 deadline)
        external
        returns (uint256);
    function closePosition(uint256 positionId, uint256 deadline) external;
    function collectFees(uint256 positionId) external;
    function closeCrossed(uint256 positionId) external;
    function unwind(uint256 positionId) external;
}
