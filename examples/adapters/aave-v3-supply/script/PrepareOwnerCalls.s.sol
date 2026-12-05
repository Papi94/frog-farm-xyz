// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {AaveBaseSepolia as A, IFrogVaultOwner} from "./OwnerCalls.sol";

/// @notice Prints the owner calldata that lets a Frog Farm vault lend USDC on Aave V3 Base Sepolia through a deployed
/// AaveV3SupplyAdapter. Read-only: it sends nothing. The calldata does not depend on the vault address; each call is
/// sent `to` the vault by its owner.
///   ADAPTER=0x... OPERATOR=0x... EXPIRY=<unix seconds> forge script script/PrepareOwnerCalls.s.sol
contract PrepareOwnerCalls is Script {
    function run() external view {
        address adapter = vm.envAddress("ADAPTER");
        address operator = vm.envAddress("OPERATOR");
        uint64 expiry = uint64(vm.envUint("EXPIRY"));

        bytes memory setTokens = A.setTokensCall();
        bytes memory setAdapter = A.setAdapterCall(adapter);
        bytes memory grant = A.grantCall(operator, adapter, expiry);
        bytes[] memory batch = new bytes[](2);
        batch[0] = setTokens;
        batch[1] = grant;

        console.log("supply route");
        console.logBytes(A.route(A.SUPPLY));
        console.log("supply route hash");
        console.logBytes32(keccak256(A.route(A.SUPPLY)));
        console.log("withdraw route");
        console.logBytes(A.route(A.WITHDRAW));
        console.log("withdraw route hash");
        console.logBytes32(keccak256(A.route(A.WITHDRAW)));
        console.log("1. setTokens");
        console.logBytes(setTokens);
        console.log("2. setAdapter");
        console.logBytes(setAdapter);
        console.log("3. grant");
        console.logBytes(grant);
        console.log("1+3 as one multicall, after setAdapter");
        console.logBytes(abi.encodeCall(IFrogVaultOwner.multicall, (batch)));
    }
}
