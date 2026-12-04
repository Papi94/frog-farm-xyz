// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FrogVault} from "./FrogVault.sol";
import {FrogPositions} from "./positions/FrogPositions.sol";

/// @title FrogVaultV2
/// @notice FrogVault with range orders. Swap grants, the oracle floor, owner execution and every other v1 function
/// behave exactly as in `FrogVault`; the position module adds position grants and vault-owned Uniswap positions.
/// @dev Range orders need explicit owner setup: enable a venue with `setVenue`, whitelist both pool tokens with the
/// oracle check, and create a position grant. A vault with none of these behaves like v1. The position drivers are
/// fixed at deployment; pass `address(0)` for a venue the chain does not support.
contract FrogVaultV2 is FrogPositions {
    constructor(address owner_, address sequencerUptimeFeed_, address v3Driver_, address v4Driver_)
        FrogVault(owner_, sequencerUptimeFeed_)
        FrogPositions(v3Driver_, v4Driver_)
    {}
}
