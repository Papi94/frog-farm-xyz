import { parseAbi } from "viem";

export { frogVaultAbi } from "./generated/FrogVault";
export { frogVaultFactoryAbi } from "./generated/FrogVaultFactory";
export { uniswapV3AdapterAbi } from "./generated/UniswapV3Adapter";
export { guardedUniswapV3AdapterAbi } from "./generated/GuardedUniswapV3Adapter";
export { uniswapV4AdapterAbi } from "./generated/UniswapV4Adapter";
export { testnetFaucetAbi } from "./generated/TestnetFaucet";

/**
 * Custom errors of OracleSwapAdapter, the Hedera testnet adapter. Its source is contracts/src/demo/
 * OracleSwapAdapter.sol on the feat/deploy-tooling branch, which this branch does not build, so the errors are listed
 * by hand. misc.test.ts checks every selector against `cast sig`. Replace this with a generated ABI once the adapter
 * is merged.
 */
export const oracleSwapAdapterErrorsAbi = parseAbi([
  "error ZeroAddress()",
  "error ZeroAmount()",
  "error SameToken()",
  "error SpreadTooHigh(uint16 spreadBps)",
  "error InvalidMaxStaleness()",
  "error FeedNotSet(address token)",
  "error InvalidRoute()",
  "error RecipientNotCaller()",
  "error InsufficientOutput(uint256 amountOut, uint256 minAmountOut)",
  "error InsufficientInventory(uint256 available, uint256 amountOut)",
  "error InputShortfall(uint256 received, uint256 amountIn)",
]);

/** Chainlink AggregatorV3 reads used for USD estimates of vault balances (display only). */
export const aggregatorV3Abi = parseAbi([
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

/** Minimal ERC-20 ABI for balances, metadata, and recognising common owner-call selectors. */
export const erc20Abi = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "decimals",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint8" }],
  },
  {
    type: "function",
    name: "symbol",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "string" }],
  },
  {
    type: "function",
    name: "transfer",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "approve",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "transferFrom",
    stateMutability: "nonpayable",
    inputs: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;
