// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IPositionDriver, PoolKey} from "../../src/interfaces/IPositionDriver.sol";
import {IV4PositionManager} from "../../src/interfaces/IV4PositionManager.sol";
import {V4LiquidityMath} from "../../src/libraries/V4LiquidityMath.sol";
import {BandRulesStandIn} from "./BandRulesStandIn.sol";

/// @notice Test stand-in for how FrogVault v2 uses a position driver: one reentrancy guard across every entry point,
/// DELEGATECALL for mutating calls, direct calls for views, and the vault-side post-checks after each call.
/// @dev Access control, grants, budgets and events are the vault's and are left out. The receive hook can be armed to
/// probe re-entry while native ETH arrives from the PoolManager or from a PosM sweep.
contract V4VaultHarness is ReentrancyGuard {
    IPositionDriver public immutable driver;
    IV4PositionManager public immutable positionManager;

    error PostCheckFailed(string what);

    // Re-entry probe, armed for one native receipt.
    bool public probeArmed;
    PoolKey internal probePool;
    uint256 internal probeTokenId;
    uint256 public receiveCount;
    bytes[] internal probeErrors;

    constructor(IPositionDriver driver_, IV4PositionManager positionManager_) {
        driver = driver_;
        positionManager = positionManager_;
    }

    receive() external payable {
        ++receiveCount;
        if (!probeArmed) return;
        probeArmed = false;
        // 1. Every guarded entry point refuses re-entry.
        try this.collect(probePool, probeTokenId) {
            probeErrors.push("");
        } catch (bytes memory e) {
            probeErrors.push(e);
        }
        try this.close(probePool, probeTokenId) {
            probeErrors.push("");
        } catch (bytes memory e) {
            probeErrors.push(e);
        }
        try this.open(probePool, -887_220, 887_220, 1, 0, block.timestamp) {
            probeErrors.push("");
        } catch (bytes memory e) {
            probeErrors.push(e);
        }
        // 2. Even without the vault guard, PosM refuses a nested call while the outer one holds its lock. (A
        // delegatecall to the driver from here would carry this frame's msg.value and fail the driver's non-payable
        // check first, so the probe calls PosM directly.)
        bytes[] memory none = new bytes[](0);
        (bool ok, bytes memory ret) = address(positionManager)
            .call(abi.encodeCall(IV4PositionManager.modifyLiquidities, (abi.encode(bytes(""), none), block.timestamp)));
        probeErrors.push(ok ? bytes("") : ret);
    }

    function armProbe(PoolKey calldata pool, uint256 tokenId) external {
        (probeArmed, probePool, probeTokenId) = (true, pool, tokenId);
        delete probeErrors;
    }

    function probeResults() external view returns (bytes[] memory) {
        return probeErrors;
    }

    /// @notice Opens a one-sided position, then runs the vault's post-checks.
    function open(
        PoolKey calldata pool,
        int24 tickLower,
        int24 tickUpper,
        uint256 amount0,
        uint256 amount1,
        uint256 deadline
    ) public nonReentrant returns (uint256 tokenId, uint128 liquidity) {
        bytes32 poolId = driver.validatePool(pool);
        (tokenId, liquidity) = abi.decode(
            _delegate(
                abi.encodeCall(
                    IPositionDriver.mint,
                    (IPositionDriver.MintParams(pool, tickLower, tickUpper, amount0, amount1, deadline))
                )
            ),
            (uint256, uint128)
        );
        (bytes32 id, int24 lo, int24 hi, uint128 live) = driver.positionInfo(tokenId);
        if (id != poolId || lo != tickLower || hi != tickUpper || live != liquidity) {
            revert PostCheckFailed("position");
        }
        _checkCustody(tokenId, address(this));
        _checkAllowances(pool);
    }

    /// @notice Opens only if the band passes the stand-in oracle rules against the pool tick read now.
    function openAnchored(
        PoolKey calldata pool,
        int24 tickLower,
        int24 tickUpper,
        uint256 amount0,
        uint256 amount1,
        uint160 oracleSqrtPriceX96,
        BandRulesStandIn.Limits calldata limits
    ) external returns (uint256 tokenId, uint128 liquidity) {
        (, int24 poolTick) = driver.poolPrice(pool);
        BandRulesStandIn.check(amount0 != 0, oracleSqrtPriceX96, poolTick, tickLower, tickUpper, limits);
        return open(pool, tickLower, tickUpper, amount0, amount1, block.timestamp);
    }

    function collect(PoolKey calldata pool, uint256 tokenId)
        public
        nonReentrant
        returns (uint256 fees0, uint256 fees1)
    {
        (fees0, fees1) = _collect(pool, tokenId);
        _checkCustody(tokenId, address(this));
        _checkAllowances(pool);
    }

    /// @notice Collects fees, then burns with exact principal minimums computed from the pre-call pool state.
    function close(PoolKey calldata pool, uint256 tokenId)
        public
        nonReentrant
        returns (uint256 principal0, uint256 principal1, uint256 fees0, uint256 fees1)
    {
        (uint160 sqrtPriceX96, int24 tick) = driver.poolPrice(pool);
        (, int24 lo, int24 hi, uint128 liquidity) = driver.positionInfo(tokenId);
        (uint256 min0, uint256 min1) = V4LiquidityMath.principal(sqrtPriceX96, tick, lo, hi, liquidity);

        (fees0, fees1) = _collect(pool, tokenId);
        (principal0, principal1) = abi.decode(
            _delegate(abi.encodeCall(IPositionDriver.burn, (pool, tokenId, liquidity, min0, min1, block.timestamp))),
            (uint256, uint256)
        );
        if (principal0 != min0 || principal1 != min1) revert PostCheckFailed("principal");
        _checkCustody(tokenId, address(0));
        _checkAllowances(pool);
    }

    /// @notice Delegatecalls any driver function without the post-checks, for testing the driver's own guards.
    function delegateRaw(bytes calldata data) external nonReentrant returns (bytes memory) {
        return _delegate(data);
    }

    function _collect(PoolKey calldata pool, uint256 tokenId) internal returns (uint256, uint256) {
        return abi.decode(
            _delegate(abi.encodeCall(IPositionDriver.collectFees, (pool, tokenId, block.timestamp))), (uint256, uint256)
        );
    }

    function _checkCustody(uint256 tokenId, address expectedOwner) internal view {
        (address owner, bool encumbered) = driver.custody(tokenId);
        if (owner != expectedOwner || encumbered) revert PostCheckFailed("custody");
    }

    function _checkAllowances(PoolKey calldata pool) internal view {
        if (!driver.allowancesClear(address(this), pool.token0) || !driver.allowancesClear(address(this), pool.token1))
        {
            revert PostCheckFailed("allowance");
        }
    }

    function _delegate(bytes memory data) internal returns (bytes memory ret) {
        bool ok;
        (ok, ret) = address(driver).delegatecall(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
    }
}
