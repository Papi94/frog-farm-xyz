import type { Address, Chain } from "viem";
import { base, hederaTestnet } from "viem/chains";
import { optionalAddress, optionalBlock, rawEnv, urlOr } from "./env";

/**
 * Chain-specific settings for the web app. Every address the UI pre-fills comes from this module; deployment
 * addresses (factory, adapters) come from NEXT_PUBLIC_* variables so they are never hard-coded per environment.
 */

/** Recommended default spread per token (design.md: 100 bps). Default Farmhands refuse wider spreads. */
export const DEFAULT_SPREAD_BPS = 100;
/** Contract cap for one token's spread (FrogVault.MAX_TOKEN_SPREAD_BPS). */
export const MAX_TOKEN_SPREAD_BPS = 2_500;
/** Default maximum feed age: the 24h heartbeat of the configured feeds plus one hour. */
export const DEFAULT_MAX_FEED_AGE_SECONDS = 25 * 60 * 60;

export type TokenKind = "stable" | "stock" | "crypto" | "test";

export interface PriceFeed {
  address: Address;
  description: string;
  decimals: number;
  heartbeatSeconds: number;
}

export interface TokenInfo {
  address: Address;
  symbol: string;
  name: string;
  decimals: number;
  kind: TokenKind;
  /** Chainlink USD feed for the token. Undefined when none is configured; the owner must supply one. */
  feed?: PriceFeed;
  note?: string;
}

export interface V3Pool {
  address: Address;
  token0: Address;
  token1: Address;
  fee: number;
}

export interface UniswapV3Config {
  swapRouter02: Address;
  quoterV2: Address;
  pools: V3Pool[];
}

export interface UniswapV4Config {
  poolManager: Address;
  stateView: Address;
  quoter: Address;
  /** DynamicFee hook used by most stock/USDC v4 pools. Its owner can raise fees, so only the oracle floor protects output. */
  dynamicFeeHook: Address;
}

export interface AdapterInfo {
  address: Address;
  label: string;
  /** How the adapter expects routes to be encoded. */
  routeEncoding: "uniswap-v3-path";
}

export interface ChainConfig {
  chain: Chain;
  id: number;
  name: string;
  shortName: string;
  rpcUrl: string;
  testnet: boolean;
  /** FrogVaultFactory deployment, from NEXT_PUBLIC_*_FACTORY_ADDRESS. */
  factory?: Address;
  /** First block to scan for VaultCreated events. */
  factoryDeployBlock?: bigint;
  /** Largest block range per eth_getLogs request on the configured RPC. */
  logChunkBlocks: bigint;
  /** Largest total block range scanned for vaults or activity in one refresh. */
  maxScanBlocks: bigint;
  /** Chainlink L2 sequencer uptime feed the factory passes to vaults, or null where none applies. */
  sequencerUptimeFeed: Address | null;
  adapters: AdapterInfo[];
  tokens: TokenInfo[];
  /** Feeds available for custom tokens on this chain. */
  feeds: PriceFeed[];
  uniswapV3?: UniswapV3Config;
  uniswapV4?: UniswapV4Config;
  /** Stock Trader defaults. */
  stockTrader?: { stableToken: Address; stockToken: Address; v3Fee: number };
}

const HOUR = 60 * 60;

// ---------------------------------------------------------------------------------------------------------------------
// Base mainnet (8453)
// ---------------------------------------------------------------------------------------------------------------------

const BASE_USDC: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const BASE_NVDAC: Address = "0xb20000000000000000000078ee7ce2fE4908108C";
const BASE_AAPLC: Address = "0xb200000000000000000000C2e324d24d7eEcd1fb";
const BASE_TSLAC: Address = "0xb2000000000000000000001e800a7f5189430cD0";

const BASE_USDC_USD_FEED: PriceFeed = {
  address: "0x7e860098F58bBFC8648a4311b374B1D669a2bc6B",
  description: "Chainlink USDC / USD",
  decimals: 8,
  heartbeatSeconds: 24 * HOUR,
};

const BASE_NVDA_FEED: PriceFeed = {
  address: "0x04689a41629776563E6822F76f2e57D148d28513",
  description: "Chainlink Coinbase NVDA token / USD (incl. multiplier, 24/5 market hours)",
  decimals: 8,
  heartbeatSeconds: 24 * HOUR,
};

const baseAdapter = optionalAddress(
  "NEXT_PUBLIC_BASE_UNISWAP_V3_ADAPTER_ADDRESS",
  rawEnv.baseUniswapV3Adapter,
);

export const baseConfig: ChainConfig = {
  chain: base,
  id: base.id,
  name: "Base",
  shortName: "base",
  rpcUrl: urlOr("NEXT_PUBLIC_BASE_RPC_URL", rawEnv.baseRpcUrl, "https://mainnet.base.org"),
  testnet: false,
  factory: optionalAddress("NEXT_PUBLIC_BASE_FACTORY_ADDRESS", rawEnv.baseFactory),
  factoryDeployBlock: optionalBlock("NEXT_PUBLIC_BASE_FACTORY_DEPLOY_BLOCK", rawEnv.baseFactoryDeployBlock),
  logChunkBlocks: 10_000n,
  maxScanBlocks: 200_000n,
  sequencerUptimeFeed: "0xBCF85224fc0756B9Fa45aA7892530B47e10b6433",
  adapters: baseAdapter
    ? [{ address: baseAdapter, label: "Uniswap v3 adapter (SwapRouter02)", routeEncoding: "uniswap-v3-path" }]
    : [],
  tokens: [
    {
      address: BASE_USDC,
      symbol: "USDC",
      name: "USD Coin",
      decimals: 6,
      kind: "stable",
      feed: BASE_USDC_USD_FEED,
    },
    {
      address: BASE_NVDAC,
      symbol: "NVDAc",
      name: "Coinbase NVIDIA stock token",
      decimals: 8,
      kind: "stock",
      feed: BASE_NVDA_FEED,
      note: "Feed updates follow 24/5 market hours; trades revert when the feed is older than the max age.",
    },
    {
      address: BASE_AAPLC,
      symbol: "AAPLc",
      name: "Coinbase Apple stock token",
      decimals: 8,
      kind: "stock",
      note: "No Chainlink feed configured. Enter the verified Coinbase AAPL feed before whitelisting.",
    },
    {
      address: BASE_TSLAC,
      symbol: "TSLAc",
      name: "Coinbase Tesla stock token",
      decimals: 8,
      kind: "stock",
      note: "No Chainlink feed configured. Enter the verified Coinbase TSLA feed before whitelisting.",
    },
  ],
  feeds: [BASE_USDC_USD_FEED, BASE_NVDA_FEED],
  uniswapV3: {
    swapRouter02: "0x2626664c2603336E57B271c5C0b26F421741e481",
    quoterV2: "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a",
    pools: [
      {
        address: "0x60661b315553EB81872deEA9a66d567Cf0CCd33B",
        token0: BASE_USDC,
        token1: BASE_NVDAC,
        fee: 3000,
      },
    ],
  },
  uniswapV4: {
    poolManager: "0x498581fF718922c3f8e6A244956aF099B2652b2b",
    stateView: "0xA3c0c9b65baD0b08107Aa264b0f3dB444b867A71",
    quoter: "0xE1A6C5803e3c44368b171BD680c7D32dfc92CA47",
    dynamicFeeHook: "0x81f989dcB1677ccEa3A4f822aa871c08bD2400C4",
  },
  stockTrader: { stableToken: BASE_USDC, stockToken: BASE_NVDAC, v3Fee: 3000 },
};

// ---------------------------------------------------------------------------------------------------------------------
// Hedera testnet (296)
// ---------------------------------------------------------------------------------------------------------------------

const hederaAdapter = optionalAddress(
  "NEXT_PUBLIC_HEDERA_TESTNET_SWAP_ADAPTER_ADDRESS",
  rawEnv.hederaTestnetSwapAdapter,
);

export const hederaTestnetConfig: ChainConfig = {
  chain: hederaTestnet,
  id: hederaTestnet.id,
  name: "Hedera testnet",
  shortName: "hedera-testnet",
  rpcUrl: urlOr("NEXT_PUBLIC_HEDERA_TESTNET_RPC_URL", rawEnv.hederaTestnetRpcUrl, "https://testnet.hashio.io/api"),
  testnet: true,
  factory: optionalAddress("NEXT_PUBLIC_HEDERA_TESTNET_FACTORY_ADDRESS", rawEnv.hederaTestnetFactory),
  factoryDeployBlock: optionalBlock(
    "NEXT_PUBLIC_HEDERA_TESTNET_FACTORY_DEPLOY_BLOCK",
    rawEnv.hederaTestnetFactoryDeployBlock,
  ),
  // The Hashio relay limits eth_getLogs ranges, so scan in small chunks.
  logChunkBlocks: 1_000n,
  maxScanBlocks: 50_000n,
  // Hedera has no sequencer uptime feed.
  sequencerUptimeFeed: null,
  adapters: hederaAdapter
    ? [{ address: hederaAdapter, label: "Swap adapter (SaucerSwap V2)", routeEncoding: "uniswap-v3-path" }]
    : [],
  // No tokens with liquidity are pre-configured. Add deployed test tokens as custom tokens in the setup wizard.
  tokens: [],
  feeds: [
    {
      address: "0x058fE79CB5775d4b167920Ca6036B824805A9ABd",
      description: "Chainlink BTC / USD (testnet)",
      decimals: 8,
      heartbeatSeconds: 24 * HOUR,
    },
    {
      address: "0xb9d461e0b962aF219866aDfA7DD19C52bB9871b9",
      description: "Chainlink ETH / USD (testnet)",
      decimals: 8,
      heartbeatSeconds: 24 * HOUR,
    },
    {
      address: "0xb632a7e7e02d76c0Ce99d9C62c7a2d1B5F92B6B5",
      description: "Chainlink USDC / USD (testnet)",
      decimals: 8,
      heartbeatSeconds: 24 * HOUR,
    },
  ],
};

export const chainConfigs: readonly ChainConfig[] = [baseConfig, hederaTestnetConfig];

export function getChainConfig(chainId: number | undefined): ChainConfig | undefined {
  return chainConfigs.find((c) => c.id === chainId);
}

export const defaultChainConfig: ChainConfig =
  getChainConfig(Number(rawEnv.defaultChainId)) ?? baseConfig;

/** Looks up a configured token on a chain (case-insensitive). */
export function findToken(config: ChainConfig, address: string | undefined): TokenInfo | undefined {
  if (!address) return undefined;
  const lower = address.toLowerCase();
  return config.tokens.find((t) => t.address.toLowerCase() === lower);
}

/** Looks up a configured feed on a chain, including token feeds (case-insensitive). */
export function findFeed(config: ChainConfig, address: string | undefined): PriceFeed | undefined {
  if (!address) return undefined;
  const lower = address.toLowerCase();
  return (
    config.feeds.find((f) => f.address.toLowerCase() === lower) ??
    config.tokens.map((t) => t.feed).find((f) => f?.address.toLowerCase() === lower)
  );
}

/** Default max feed age for a feed: heartbeat plus one hour, or the 25h default. */
export function defaultMaxFeedAge(feed: PriceFeed | undefined): number {
  return feed ? feed.heartbeatSeconds + HOUR : DEFAULT_MAX_FEED_AGE_SECONDS;
}
