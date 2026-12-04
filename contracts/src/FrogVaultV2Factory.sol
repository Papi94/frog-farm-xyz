// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FrogVaultV2} from "./FrogVaultV2.sol";

/// @title FrogVaultV2Factory
/// @notice Deploys user-owned FrogVaultV2 vaults with the chain's sequencer uptime feed and position drivers. The
/// factory keeps no control over the vaults it creates.
contract FrogVaultV2Factory {
    address public immutable sequencerUptimeFeed;
    address public immutable v3Driver;
    address public immutable v4Driver;

    /// @dev Same event as the v1 factory, so the indexer can follow both factories with one handler.
    event VaultCreated(address indexed owner, address indexed vault);

    constructor(address sequencerUptimeFeed_, address v3Driver_, address v4Driver_) {
        sequencerUptimeFeed = sequencerUptimeFeed_;
        v3Driver = v3Driver_;
        v4Driver = v4Driver_;
    }

    function createVault(address owner) external returns (FrogVaultV2 vault) {
        vault = new FrogVaultV2(owner, sequencerUptimeFeed, v3Driver, v4Driver);
        emit VaultCreated(owner, address(vault));
    }
}
