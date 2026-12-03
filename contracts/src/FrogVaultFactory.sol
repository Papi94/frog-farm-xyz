// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FrogVault} from "./FrogVault.sol";

/// @title FrogVaultFactory
/// @notice Deploys user-owned FrogVaults with the chain's sequencer uptime feed. The factory keeps no control over
/// the vaults it creates.
contract FrogVaultFactory {
    address public immutable sequencerUptimeFeed;

    event VaultCreated(address indexed owner, address indexed vault);

    constructor(address sequencerUptimeFeed_) {
        sequencerUptimeFeed = sequencerUptimeFeed_;
    }

    function createVault(address owner) external returns (FrogVault vault) {
        vault = new FrogVault(owner, sequencerUptimeFeed);
        emit VaultCreated(owner, address(vault));
    }
}
