// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FrogVaultTest} from "../FrogVault.t.sol";
import {FrogVaultV2} from "../../src/FrogVaultV2.sol";

/// @notice Runs the unchanged v1 `FrogVault.t.sol` suite against FrogVaultV2 bytecode (invariant P10).
/// @dev After the v1 setUp deploys and configures a v1 vault, `beforeTestSetup` replaces its code with FrogVaultV2's
/// runtime code. V2 inherits v1's storage layout and appends its own, so every v1 test then exercises v2 code on the
/// same state. The v2 copy is built with the same sequencer feed, which v1 tests read as an immutable.
contract FrogVaultV2CompatTest is FrogVaultTest {
    function beforeTestSetup(bytes4) public pure returns (bytes[] memory calls) {
        calls = new bytes[](1);
        calls[0] = abi.encodeCall(FrogVaultV2CompatTest.useV2Code, ());
    }

    function useV2Code() external {
        FrogVaultV2 v2 = new FrogVaultV2(owner, address(sequencerFeed), address(0), address(0));
        vm.etch(address(vault), address(v2).code);
        // Sanity check that the etched code is v2.
        FrogVaultV2(payable(address(vault))).nextPositionId();
    }
}
