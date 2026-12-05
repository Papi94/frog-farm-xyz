// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {FrogVault} from "../src/FrogVault.sol";
import {FrogVaultWeakensVectors} from "./fixtures/FrogVaultWeakensVectors.sol";

contract WeakensHarness is FrogVault {
    constructor(address owner_) FrogVault(owner_, address(0), false) {}

    function weakens(address token, TokenConfig calldata previous, TokenConfig calldata next) external returns (bool) {
        _tokens[token] = TokenState({
            allowed: previous.allowed,
            oracleCheckDisabled: previous.oracleCheckDisabled,
            feed: previous.feed,
            maxSpreadBps: previous.maxSpreadBps,
            maxStaleness: previous.maxStaleness,
            firstValidGrantId: 0
        });
        return _weakens(_tokens[token], next);
    }

    function setNextGrantId(uint256 id) external {
        nextGrantId = id;
    }
}

contract FrogVaultWeakensVectorsTest is Test {
    address internal constant TOKEN = address(1);
    address internal constant FEED = address(2);
    address internal constant OTHER_FEED = address(3);

    function _bit(uint256 mask, uint256 index) internal pure returns (bool) {
        return mask & (1 << index) != 0;
    }

    function testWeakensVectors() external {
        WeakensHarness vault = new WeakensHarness(address(this));
        uint256 actual;
        for (uint256 mask; mask < 128; ++mask) {
            FrogVault.TokenConfig memory previous = FrogVault.TokenConfig(_bit(mask, 0), _bit(mask, 1), FEED, 100, 3600);
            FrogVault.TokenConfig memory next = FrogVault.TokenConfig(
                _bit(mask, 2),
                _bit(mask, 3),
                _bit(mask, 4) ? OTHER_FEED : FEED,
                _bit(mask, 5) ? 101 : 100,
                _bit(mask, 6) ? 3601 : 3600
            );
            if (vault.weakens(TOKEN, previous, next)) actual |= 1 << mask;
        }
        emit log_named_bytes32("weakens-vectors", bytes32(actual));
        assertEq(actual, uint256(FrogVaultWeakensVectors.EXPECTED));
    }

    function testWeakeningEmitsCutoffsAtBothContractBounds() external {
        WeakensHarness vault = new WeakensHarness(address(this));
        FrogVault.TokenSetting[] memory settings = new FrogVault.TokenSetting[](1);
        settings[0] = FrogVault.TokenSetting(TOKEN, FrogVault.TokenConfig(true, true, FEED, 100, 3600));
        vault.setTokens(settings);
        settings[0].config.allowed = false;
        vm.expectEmit(true, false, false, true, address(vault));
        emit FrogVault.TokenProtectionWeakened(TOKEN, 1);
        vault.setTokens(settings);
        assertEq(vault.tokenFirstValidGrantId(TOKEN), 1);

        settings[0].config.allowed = true;
        vault.setTokens(settings);
        settings[0].config.allowed = false;
        vault.setNextGrantId(type(uint32).max);
        vm.expectEmit(true, false, false, true, address(vault));
        emit FrogVault.TokenProtectionWeakened(TOKEN, type(uint32).max);
        vault.setTokens(settings);
        assertEq(vault.tokenFirstValidGrantId(TOKEN), type(uint32).max);

        settings[0].config.allowed = true;
        vault.setTokens(settings);
        settings[0].config.allowed = false;
        vault.setNextGrantId(uint256(type(uint32).max) + 1);
        vm.expectRevert(abi.encodeWithSelector(FrogVault.InvalidTokenConfig.selector, TOKEN));
        vault.setTokens(settings);
    }
}
