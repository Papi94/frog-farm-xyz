// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {console} from "forge-std/console.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {DemoToken} from "../src/demo/DemoToken.sol";
import {TestnetFaucet} from "../src/TestnetFaucet.sol";
import {ChainConfig} from "./ChainConfig.sol";

/// @notice DEMO / TESTNET ONLY. Deploys `TestnetFaucet` on Hedera testnet for the existing tUSDC and tWBTC demo tokens
/// and funds it by minting to it. A claim pays 1,000 tUSDC and 0.01 tWBTC once per address per 24 hours.
/// @dev Reads tUSDC and tWBTC from `deploy/chains.json`. The broadcaster must own both DemoTokens and becomes the
/// faucet owner. Three transactions: the faucet creation and one mint per token. After them the script checks the
/// faucet's balances and claim amounts and reverts on any mismatch.
contract DeployFaucet is ChainConfig {
    uint256 internal constant HEDERA_TESTNET_CHAIN_ID = 296;

    uint256 public constant CLAIM_TUSDC = 1_000e6;
    uint256 public constant CLAIM_TWBTC = 0.01e8;
    uint256 public constant FUND_TUSDC = 1_000_000e6;
    uint256 public constant FUND_TWBTC = 10e8;

    error UnsupportedChain(uint256 chainId);
    error NotTokenOwner(address token, address tokenOwner, address sender);
    error UnexpectedDecimals(address token, uint8 decimals);
    error FundingMismatch(address token, uint256 balance, uint256 expected);
    error FaucetMisconfigured(address faucet);

    function run() external returns (TestnetFaucet faucet) {
        if (block.chainid != HEDERA_TESTNET_CHAIN_ID) revert UnsupportedChain(block.chainid);
        string memory json = _chainsJson();
        uint256 id = block.chainid;
        DemoToken tUSDC = DemoToken(_configAddress(json, id, ".demo.tUSDC.address"));
        DemoToken tWBTC = DemoToken(_configAddress(json, id, ".demo.tWBTC.address"));
        if (address(tUSDC) == address(0) || address(tWBTC) == address(0)) revert UnconfiguredChain(id);

        faucet = deployFaucet(msg.sender, tUSDC, tWBTC);

        console.log("TestnetFaucet", address(faucet));
        console.log("  tUSDC balance (raw, 6 decimals)", tUSDC.balanceOf(address(faucet)));
        console.log("  tWBTC balance (raw, 8 decimals)", tWBTC.balanceOf(address(faucet)));
        if (_isBroadcasting()) {
            string memory path = _writeRecord(_record(msg.sender, faucet, tUSDC, tWBTC), "testnet-faucet");
            console.log("record", path);
        }
    }

    /// @notice Deploys the faucet owned by `owner` and mints its funding, broadcasting as `owner`.
    function deployFaucet(address owner, DemoToken tUSDC, DemoToken tWBTC) public returns (TestnetFaucet faucet) {
        _checkToken(tUSDC, owner, 6);
        _checkToken(tWBTC, owner, 8);

        vm.startBroadcast(owner);
        faucet = new TestnetFaucet(owner, IERC20(address(tUSDC)), IERC20(address(tWBTC)), CLAIM_TUSDC, CLAIM_TWBTC);
        tUSDC.mint(address(faucet), FUND_TUSDC);
        tWBTC.mint(address(faucet), FUND_TWBTC);
        vm.stopBroadcast();

        _checkBalance(tUSDC, address(faucet), FUND_TUSDC);
        _checkBalance(tWBTC, address(faucet), FUND_TWBTC);
        if (faucet.amountA() != CLAIM_TUSDC || faucet.amountB() != CLAIM_TWBTC || faucet.owner() != owner) {
            revert FaucetMisconfigured(address(faucet));
        }
    }

    function _checkToken(DemoToken token, address owner, uint8 decimals) internal view {
        if (token.owner() != owner) revert NotTokenOwner(address(token), token.owner(), owner);
        if (token.decimals() != decimals) revert UnexpectedDecimals(address(token), token.decimals());
    }

    function _checkBalance(DemoToken token, address faucet, uint256 expected) internal view {
        uint256 balance = token.balanceOf(faucet);
        if (balance != expected) revert FundingMismatch(address(token), balance, expected);
    }

    function _record(address owner, TestnetFaucet faucet, DemoToken tUSDC, DemoToken tWBTC)
        internal
        returns (string memory)
    {
        string memory k = "testnet-faucet";
        vm.serializeUint(k, "schemaVersion", 1);
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeUint(k, "blockNumber", block.number);
        vm.serializeUint(k, "timestamp", block.timestamp);
        vm.serializeAddress(k, "owner", owner);
        vm.serializeAddress(k, "faucet", address(faucet));
        vm.serializeUint(k, "cooldownSeconds", faucet.COOLDOWN());
        vm.serializeString(k, "tUSDC", _tokenRecord("tUSDC", tUSDC, CLAIM_TUSDC, FUND_TUSDC));
        vm.serializeString(k, "tWBTC", _tokenRecord("tWBTC", tWBTC, CLAIM_TWBTC, FUND_TWBTC));
        return vm.serializeString(
            k,
            "transactions",
            string.concat("See contracts/broadcast/DeployFaucet.s.sol/", vm.toString(block.chainid), "/run-latest.json")
        );
    }

    function _tokenRecord(string memory key, DemoToken token, uint256 claimAmount, uint256 funded)
        internal
        returns (string memory)
    {
        vm.serializeAddress(key, "address", address(token));
        vm.serializeUint(key, "decimals", token.decimals());
        vm.serializeUint(key, "claimAmount", claimAmount);
        return vm.serializeUint(key, "funded", funded);
    }
}
