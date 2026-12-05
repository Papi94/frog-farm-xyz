// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FrogVault} from "./FrogVault.sol";
import {IAggregatorV3} from "./interfaces/IAggregatorV3.sol";

/// @title FrogVaultFactory
/// @notice Deploys user-owned FrogVaults with the chain's sequencer uptime feed and oracle policy. The factory keeps no
/// control over the vaults it creates.
/// @dev Both settings are fixed per chain at construction. The sequencer feed is validated: chains with an L2 sequencer
/// must have one, Base mainnet must use Chainlink's published Base feed, and any feed must answer like an uptime feed.
/// `requireOracle` is on everywhere except the local and public testnets, so mainnet vaults always enforce the oracle
/// price floor. `isVault` records every vault this factory created, so a client can check a vault's origin in one call.
contract FrogVaultFactory {
    uint256 internal constant BASE_CHAIN_ID = 8453;
    uint256 internal constant OP_MAINNET_CHAIN_ID = 10;
    uint256 internal constant ARBITRUM_ONE_CHAIN_ID = 42161;
    uint256 internal constant BASE_SEPOLIA_CHAIN_ID = 84532;
    uint256 internal constant HEDERA_TESTNET_CHAIN_ID = 296;
    uint256 internal constant LOCAL_CHAIN_ID = 31337;
    /// @notice Chainlink's L2 sequencer uptime feed on Base mainnet.
    address public constant BASE_SEQUENCER_UPTIME_FEED = 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433;

    address public immutable sequencerUptimeFeed;
    /// @notice Passed to every vault: true outside testnets (see FrogVault.requireOracle).
    bool public immutable requireOracle;
    /// @notice True for every vault this factory created.
    mapping(address vault => bool) public isVault;

    event VaultCreated(address indexed owner, address indexed vault);

    error SequencerFeedRequired(uint256 chainId);
    error UnexpectedSequencerFeed(address expected, address feed);
    error InvalidSequencerFeed(address feed);

    constructor(address sequencerUptimeFeed_) {
        uint256 chainId = block.chainid;
        if (sequencerUptimeFeed_ == address(0)) {
            if (hasSequencer(chainId)) revert SequencerFeedRequired(chainId);
        } else {
            if (chainId == BASE_CHAIN_ID && sequencerUptimeFeed_ != BASE_SEQUENCER_UPTIME_FEED) {
                revert UnexpectedSequencerFeed(BASE_SEQUENCER_UPTIME_FEED, sequencerUptimeFeed_);
            }
            _checkSequencerFeed(sequencerUptimeFeed_);
        }
        sequencerUptimeFeed = sequencerUptimeFeed_;
        requireOracle = !isTestnet(chainId);
    }

    function createVault(address owner) external returns (FrogVault vault) {
        vault = new FrogVault(owner, sequencerUptimeFeed, requireOracle);
        isVault[address(vault)] = true;
        emit VaultCreated(owner, address(vault));
    }

    /// @notice Chains whose vaults must check an L2 sequencer uptime feed.
    function hasSequencer(uint256 chainId) public pure returns (bool) {
        return chainId == BASE_CHAIN_ID || chainId == OP_MAINNET_CHAIN_ID || chainId == ARBITRUM_ONE_CHAIN_ID;
    }

    /// @notice Chains where vaults may opt out of the oracle check: a local chain and the public testnets Frog Farm uses.
    function isTestnet(uint256 chainId) public pure returns (bool) {
        return chainId == LOCAL_CHAIN_ID || chainId == BASE_SEPOLIA_CHAIN_ID || chainId == HEDERA_TESTNET_CHAIN_ID;
    }

    /// @dev An uptime feed has code and reports 0 (up) or 1 (down) with a past, non-zero start time.
    function _checkSequencerFeed(address feed) internal view {
        if (feed.code.length == 0) revert InvalidSequencerFeed(feed);
        try IAggregatorV3(feed).latestRoundData() returns (uint80, int256 answer, uint256 startedAt, uint256, uint80) {
            if ((answer != 0 && answer != 1) || startedAt == 0 || startedAt > block.timestamp) {
                revert InvalidSequencerFeed(feed);
            }
        } catch {
            revert InvalidSequencerFeed(feed);
        }
    }
}
