// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";

/// @notice Reads the explicit per-chain configuration in `deploy/chains.json` and writes deployment records under
/// `deploy/records/<chainId>/`. Paths are relative to the Foundry project root (`contracts/`); `foundry.toml` grants
/// file access to exactly these two locations.
abstract contract ChainConfig is Script {
    string internal constant CHAINS_JSON = "../deploy/chains.json";
    string internal constant RECORDS_DIR = "../deploy/records";
    uint256 internal constant LOCAL_CHAIN_ID = 31_337;

    error UnconfiguredChain(uint256 chainId);

    function _chainsJson() internal view returns (string memory) {
        return vm.readFile(CHAINS_JSON);
    }

    function _chainPath(uint256 chainId) internal pure returns (string memory) {
        return string.concat(".chains.", vm.toString(chainId));
    }

    function _isConfigured(string memory json, uint256 chainId) internal view returns (bool) {
        return vm.keyExistsJson(json, _chainPath(chainId));
    }

    /// @dev Reads an address at `.chains.<chainId><key>`. Missing keys and JSON null read as address(0).
    function _configAddress(string memory json, uint256 chainId, string memory key) internal view returns (address) {
        string memory path = string.concat(_chainPath(chainId), key);
        if (!vm.keyExistsJson(json, path)) return address(0);
        // vm.parseJson ABI-encodes both a JSON address and null as one 32-byte word.
        bytes memory raw = vm.parseJson(json, path);
        if (raw.length != 32 || bytes32(raw) == bytes32(0)) return address(0);
        return vm.parseJsonAddress(json, path);
    }

    function _configString(string memory json, uint256 chainId, string memory key)
        internal
        view
        returns (string memory)
    {
        string memory path = string.concat(_chainPath(chainId), key);
        if (!vm.keyExistsJson(json, path)) return "";
        return vm.parseJsonString(json, path);
    }

    /// @dev True only when forge is sending transactions, so dry runs leave no deployment records behind.
    function _isBroadcasting() internal view returns (bool) {
        return vm.isContext(VmSafe.ForgeContext.ScriptBroadcast) || vm.isContext(VmSafe.ForgeContext.ScriptResume);
    }

    /// @dev Writes `json` to `deploy/records/<chainId>/<name>-<timestamp>.json` and returns the path.
    function _writeRecord(string memory json, string memory name) internal returns (string memory path) {
        string memory dir = string.concat(RECORDS_DIR, "/", vm.toString(block.chainid));
        vm.createDir(dir, true);
        path = string.concat(dir, "/", name, "-", vm.toString(block.timestamp), ".json");
        vm.writeJson(json, path);
    }
}
