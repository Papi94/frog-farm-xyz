import { getAddress, type Address, type Chain } from "viem";
import { base, baseSepolia, hedera, hederaTestnet } from "viem/chains";
import type { RouteEncoding, V4PoolKey } from "@/lib/route";
import deployments from "./deployments.json";
import { optionalAddress, optionalBlock, optionalDripUrl, optionalIndexerUrl, optionalTurnstileSiteKey, rawEnv, urlOr } from "./env";

/**
 * Chain-specific settings for the web app. Testnet defaults come from the checked-in deployment records.
 * Public environment overrides can point the app at a different deployment.
 */

/** Recommended default spread per token (design.md: 100 bps). Default Farmhands refuse wider spreads. */
export const DEFAULT_SPREAD_BPS = 100;
/**
 * Contract cap for one token's spread (FrogVault.MAX_TOKEN_SPREAD_BPS). The mainnet-hardened vault caps it at 500 bps,
 * so a pair's spread is at most 10%; the older testnet vaults accept up to 2,500, and the app holds them to 500 too.
 */
export const MAX_TOKEN_SPREAD_BPS = 500;
/** Contract cap for a token's maximum feed age (FrogVault.MAX_STALENESS, mainnet-hardened vaults): two days. */
export const MAX_FEED_AGE_SECONDS = 2 * 24 * 60 * 60;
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
  /**
   * Listed so the owner can allow the token on a vault (setTokens, price check on) and see its balance, but Frog Farm's
   * own Farmhands never trade it: hire baskets and the hosted registry skip it. Agent-built adapters can use it only
   * through a permission the owner signs.
   */
  ownerOnly?: true;
  /**
   * Tokens to allow in the same setTokens call when the owner allows this one, if they are not allowed yet. Aave USDC
   * names its aToken, so one owner transaction sets up both sides of a supply and a withdraw.
   */
  allowWith?: readonly Address[];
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

export interface V4Pool {
  label: string;
  key: V4PoolKey;
}

export interface UniswapV4Config {
  poolManager: Address;
  stateView: Address;
  quoter: Address;
  /** DynamicFee hook used by most stock/USDC v4 pools. Its owner can raise fees, so only the oracle floor protects output. */
  dynamicFeeHook: Address;
  /** Exact PoolKeys the wizard can grant. A grant pins the whole key, including fee and hooks. */
  pools: V4Pool[];
}

export type AdapterKind = "uniswap-v3" | "uniswap-v4" | "oracle-swap";

export interface AdapterInfo {
  address: Address;
  label: string;
  kind: AdapterKind;
  /** How the adapter expects routes to be encoded. */
  routeEncoding: RouteEncoding;
  /** Testnet-only adapters that must never be enabled in a production vault. */
  demoOnly?: boolean;
}

/** A GuardedUniswapV3Adapter and its immutable oracleRequired() profile (PR #74). */
export type GuardedAdapter = { address: Address; oracleRequired: boolean };

export interface ChainConfig {
  chain: Chain;
  id: number;
  name: string;
  shortName: string;
  rpcUrl: string;
  /** Base URL for this chain’s signed-report read API. */
  indexerUrl?: string;
  testnet: boolean;
  /** FrogVaultFactory deployment, from a public deployment record or an environment override. */
  factory?: Address;
  /** First block to scan for VaultCreated events. */
  factoryDeployBlock?: bigint;
  /** Largest block range per eth_getLogs request on the configured RPC. */
  logChunkBlocks: bigint;
  /** Recent activity window, also used for factory scans without a deployment block. */
  maxScanBlocks: bigint;
  factoryScanLimits: {
    /** Maximum chunks in the newest window used to verify one vault's origin. */
    originChunks: number;
    /** Maximum chunks in the newest window used to discover owned vaults. */
    discoveryChunks: number;
    /** Request cap per factory scan, including rejected requests and range splits. */
    rpcRequests: number;
  };
  /** Chainlink L2 sequencer uptime feed the factory passes to vaults, or null where none applies. */
  sequencerUptimeFeed: Address | null;
  adapters: AdapterInfo[];
  /**
   * GuardedUniswapV3Adapter deployments (PR #74), each with its immutable oracleRequired() profile. A guard enforces the
   * owner's per-vault slippage limit against a TWAP quote on-chain. In the oracle-optional profile (oracleRequired
   * false) a grant through it keeps an on-chain price bound with the vault's price check off. In the production
   * profile (oracleRequired true, always on mainnet) it reverts OracleCheckRequired while a token's check is off, so a
   * check-off grant through it is oracle-check-required. Add each adapter once deployed, with the profile read from
   * the contract; until then every adapter counts as plain, and a price-check-off grant is unbounded-price (blocked on
   * mainnet, a warning on testnets).
   */
  guardedAdapters: readonly GuardedAdapter[];
  tokens: TokenInfo[];
  /** Feeds available for custom tokens on this chain. */
  feeds: PriceFeed[];
  uniswapV3?: UniswapV3Config;
  uniswapV4?: UniswapV4Config;
  /** Default pair for the chain's Farmhand: the stable token and the traded asset (a stock token, or tWBTC). */
  stockTrader?: { stableToken: Address; stockToken: Address; v3Fee: number };
  /** Report a known issue that makes the default trading pair unusable in at least one direction. */
  routeUnavailable?: string;
  /** Farmhand template shown for this chain. This does not indicate a running operator. */
  farmhand: "blue-chip" | "hash";
  farmhandOperator?: Address;
  /**
   * True when Frog Farm's hosted Farmhand fleet runs for this chain's hosted operator (frogfarm-fleet@<chainId>), so a
   * hire is served within minutes: Hedera testnet (since OPS1, 2026-12-04) and Base Sepolia.
   */
  hostedRunnerLive?: boolean;
  /**
   * TestnetFaucet (contracts/src/TestnetFaucet.sol) that hands out the chain's demo tokens. Testnets only: from a
   * public deployment record in deployments.json or an environment override. Mainnet configs never set it.
   */
  faucet?: Address;
  /**
   * Optional testnet drip API (sends gas + demo tokens with no wallet signature, gated by Cloudflare Turnstile).
   * Stays off until `NEXT_PUBLIC_DRIP_URL_<chainId>` is configured. Mainnet configs never set it.
   */
  drip?: {
    url: string;
    turnstileSiteKey?: string;
  };
  /** Native fee token, for display. */
  nativeSymbol: string;
}

const HOUR = 60 * 60;
const DEFAULT_FACTORY_SCAN_LIMITS = { originChunks: 400, discoveryChunks: 2_000, rpcRequests: 2_000 } as const;

/** The faucet from a testnet deployment record copied into deployments.json, once one exists. */
function deployedFaucet(deployment: object): Address | undefined {
  const { faucet } = deployment as { faucet?: string };
  return faucet ? getAddress(faucet) : undefined;
}

const HEDERA_TESTNET_DRIP_URL = "https://drip-hedera.frogfarm.xyz";
const HEDERA_TESTNET_TURNSTILE_SITE_KEY = "0x4AAAAAAGgHKDL-IhJcRN-d";

/** Optional drip API configuration for a testnet chain. */
function optionalDripConfig(
  chainId: 296 | 84532,
  defaults?: { url: string; turnstileSiteKey?: string },
): ChainConfig["drip"] {
  const url = optionalDripUrl(chainId, rawEnv.dripUrls[chainId], defaults?.url);
  if (!url) return undefined;
  return {
    url,
    turnstileSiteKey: optionalTurnstileSiteKey(chainId, rawEnv.dripTurnstileSiteKeys[chainId], defaults?.turnstileSiteKey),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Base mainnet (8453)
// ---------------------------------------------------------------------------------------------------------------------

const BASE_USDC: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const BASE_NVDAC: Address = "0xb20000000000000000000078ee7ce2fE4908108C";
const BASE_AAPLC: Address = "0xb200000000000000000000C2e324d24d7eEcd1fb";
const BASE_TSLAC: Address = "0xb2000000000000000000001e800a7f5189430cD0";
const BASE_GOOGLC: Address = "0xb2000000000000000000002D0BA3164cc74f58B7";
const BASE_DYNAMIC_FEE_HOOK: Address = "0x81f989dcB1677ccEa3A4f822aa871c08bD2400C4";

const BASE_USDC_USD_FEED: PriceFeed = {
  address: "0x7e860098F58bBFC8648a4311b374B1D669a2bc6B",
  description: "Chainlink USDC / USD",
  decimals: 8,
  heartbeatSeconds: 24 * HOUR,
};

const BASE_NVDA_FEED: PriceFeed = {
  address: "0x04689a41629776563E6822F76f2e57D148d28513",
  description: "Chainlink Coinbase NVDA token / USD · 24/5 market hours",
  decimals: 8,
  heartbeatSeconds: 24 * HOUR,
};

const BASE_GOOGL_FEED: PriceFeed = {
  address: "0x5bF49E0ffA937CE2FfF033c739aD7C634c4D34F2",
  description: "Chainlink Coinbase GOOGL token / USD · 24/5 market hours",
  decimals: 8,
  heartbeatSeconds: 24 * HOUR,
};

const baseV3Adapter = optionalAddress("NEXT_PUBLIC_BASE_UNISWAP_V3_ADAPTER_ADDRESS", rawEnv.baseUniswapV3Adapter);
const baseV4Adapter = optionalAddress("NEXT_PUBLIC_BASE_UNISWAP_V4_ADAPTER_ADDRESS", rawEnv.baseUniswapV4Adapter);

export const baseConfig: ChainConfig = {
  guardedAdapters: [],
  chain: base,
  id: base.id,
  name: "Base",
  shortName: "base",
  rpcUrl: urlOr("NEXT_PUBLIC_BASE_RPC_URL", rawEnv.baseRpcUrl, "https://mainnet.base.org"),
  indexerUrl: optionalIndexerUrl(base.id),
  testnet: false,
  factory: optionalAddress("NEXT_PUBLIC_BASE_FACTORY_ADDRESS", rawEnv.baseFactory),
  factoryDeployBlock: optionalBlock("NEXT_PUBLIC_BASE_FACTORY_DEPLOY_BLOCK", rawEnv.baseFactoryDeployBlock),
  logChunkBlocks: 10_000n,
  maxScanBlocks: 200_000n,
  factoryScanLimits: { ...DEFAULT_FACTORY_SCAN_LIMITS },
  sequencerUptimeFeed: "0xBCF85224fc0756B9Fa45aA7892530B47e10b6433",
  adapters: [
    ...(baseV3Adapter
      ? [
          {
            address: baseV3Adapter,
            label: "Uniswap v3 adapter · SwapRouter02",
            kind: "uniswap-v3",
            routeEncoding: "uniswap-v3-path",
          } as const,
        ]
      : []),
    ...(baseV4Adapter
      ? [
          {
            address: baseV4Adapter,
            label: "Uniswap v4 adapter · PoolManager",
            kind: "uniswap-v4",
            routeEncoding: "uniswap-v4-poolkey",
          } as const,
        ]
      : []),
  ],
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
    {
      address: BASE_GOOGLC,
      symbol: "GOOGLc",
      name: "Coinbase Alphabet stock token",
      decimals: 8,
      kind: "stock",
      feed: BASE_GOOGL_FEED,
      note: "Feed updates follow 24/5 market hours; trades revert when the feed is older than the max age.",
    },
  ],
  feeds: [BASE_USDC_USD_FEED, BASE_NVDA_FEED, BASE_GOOGL_FEED],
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
    dynamicFeeHook: BASE_DYNAMIC_FEE_HOOK,
    pools: [
      {
        label: "NVDAc/USDC behind the DynamicFee hook",
        key: { currency0: BASE_USDC, currency1: BASE_NVDAC, fee: 0x80_0000, tickSpacing: 10, hooks: BASE_DYNAMIC_FEE_HOOK },
      },
      {
        label: "GOOGLc/USDC 0.25%, no hooks",
        key: {
          currency0: BASE_USDC,
          currency1: BASE_GOOGLC,
          fee: 2500,
          tickSpacing: 25,
          hooks: "0x0000000000000000000000000000000000000000",
        },
      },
    ],
  },
  stockTrader: { stableToken: BASE_USDC, stockToken: BASE_NVDAC, v3Fee: 3000 },
  farmhand: "blue-chip",
  farmhandOperator: optionalAddress("NEXT_PUBLIC_BASE_FARMHAND_OPERATOR_ADDRESS", rawEnv.baseFarmhandOperator),
  nativeSymbol: "ETH",
};

// Base Sepolia (84532)
// The public Base Sepolia Uniswap v3 pools do not track Chainlink, so vault buys fell below the oracle floor. The app
// trades the demo tokens through UniswapV3Adapter and Frog Farm's own tUSDC/tWBTC 0.05% Uniswap v3 pool, initialized at
// the Chainlink price (deploy/records/84532/uniswap-pool-*.json). The vault's Chainlink floor is unchanged.
const baseSepoliaDeployment = deployments[baseSepolia.id];
const baseSepoliaFactory = optionalAddress("NEXT_PUBLIC_BASE_SEPOLIA_FACTORY_ADDRESS", rawEnv.baseSepoliaFactory);
const baseSepoliaTusdc = optionalAddress("NEXT_PUBLIC_BASE_SEPOLIA_TUSDC_ADDRESS", rawEnv.baseSepoliaTusdc) ??
  getAddress(baseSepoliaDeployment.tUSDC);
const baseSepoliaTwbtc = optionalAddress("NEXT_PUBLIC_BASE_SEPOLIA_TWBTC_ADDRESS", rawEnv.baseSepoliaTwbtc) ??
  getAddress(baseSepoliaDeployment.tWBTC);
const SEPOLIA_BTC_USD_FEED: PriceFeed = {
  address: getAddress(baseSepoliaDeployment.btcUsdFeed),
  description: "Chainlink BTC / USD · testnet",
  decimals: 8,
  heartbeatSeconds: 24 * HOUR,
};
const SEPOLIA_USDC_USD_FEED: PriceFeed = {
  address: getAddress(baseSepoliaDeployment.usdcUsdFeed),
  description: "Chainlink USDC / USD · testnet",
  decimals: 8,
  heartbeatSeconds: 24 * HOUR,
};

/** Aave V3 Base Sepolia test USDC and its aToken, from Aave's address book. */
export const AAVE_SEPOLIA_USDC = getAddress("0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f");
export const AAVE_SEPOLIA_AUSDC = getAddress("0x10F1A9D11CDf50041f3f8cB7191CBE2f31750ACC");

/** Frog Farm's tUSDC/tWBTC pool, with its tokens in Uniswap's order (token0 has the lower address). */
function sepoliaDemoPool(deployment: { uniswapV3Pool: string; uniswapV3PoolFee: number }, a: Address, b: Address): V3Pool {
  const [token0, token1] = a.toLowerCase() < b.toLowerCase() ? [a, b] : [b, a];
  return { address: getAddress(deployment.uniswapV3Pool), token0, token1, fee: deployment.uniswapV3PoolFee };
}

/** GuardedUniswapV3Adapter, oracle-optional profile (deploy/records/84532/guarded-uniswap-v3-adapter-*.json). */
const baseSepoliaGuardedAdapter: GuardedAdapter = {
  address: getAddress(baseSepoliaDeployment.guardedUniswapV3Adapter),
  oracleRequired: baseSepoliaDeployment.guardedUniswapV3AdapterOracleRequired,
};

export const baseSepoliaConfig: ChainConfig = {
  guardedAdapters: [baseSepoliaGuardedAdapter],
  chain: baseSepolia,
  id: baseSepolia.id,
  name: "Base Sepolia",
  shortName: "base-sepolia",
  rpcUrl: urlOr("NEXT_PUBLIC_BASE_SEPOLIA_RPC_URL", rawEnv.baseSepoliaRpcUrl, "https://base-sepolia-rpc.publicnode.com"),
  indexerUrl: optionalIndexerUrl(baseSepolia.id) ?? "https://indexer-base.frogfarm.xyz/",
  testnet: true,
  factory: baseSepoliaFactory ?? getAddress(baseSepoliaDeployment.factory),
  factoryDeployBlock: optionalBlock("NEXT_PUBLIC_BASE_SEPOLIA_FACTORY_DEPLOY_BLOCK", rawEnv.baseSepoliaFactoryDeployBlock) ??
    (baseSepoliaFactory ? undefined : BigInt(baseSepoliaDeployment.blockNumber)),
  logChunkBlocks: 20_000n,
  maxScanBlocks: 200_000n,
  factoryScanLimits: { ...DEFAULT_FACTORY_SCAN_LIMITS },
  sequencerUptimeFeed: null,
  adapters: [{
    address: optionalAddress("NEXT_PUBLIC_BASE_SEPOLIA_UNISWAP_V3_ADAPTER_ADDRESS", rawEnv.baseSepoliaUniswapV3Adapter) ??
      getAddress(baseSepoliaDeployment.uniswapV3Adapter),
    label: "Uniswap v3 adapter · SwapRouter02",
    kind: "uniswap-v3",
    routeEncoding: "uniswap-v3-path",
  }, {
    // Second, so the wizard and hires keep the plain adapter until the hosted fleet's configs list this one.
    address: baseSepoliaGuardedAdapter.address,
    label: "Guarded Uniswap v3 adapter · pool manipulation guard",
    kind: "uniswap-v3",
    routeEncoding: "uniswap-v3-path",
  }],
  tokens: [
    { address: baseSepoliaTusdc, symbol: "tUSDC", name: "Test USD Coin", decimals: 6, kind: "test", feed: SEPOLIA_USDC_USD_FEED },
    { address: baseSepoliaTwbtc, symbol: "tWBTC", name: "Test wrapped bitcoin", decimals: 8, kind: "test", feed: SEPOLIA_BTC_USD_FEED },
    // Aave V3's Base Sepolia test reserve, for the agent-built Aave supply adapter (examples/adapters/aave-v3-supply).
    // Both are priced by Chainlink USDC / USD; aUSDC tracks USDC 1:1 while supplied.
    {
      address: AAVE_SEPOLIA_USDC, symbol: "USDC", name: "Aave test USD Coin", decimals: 6, kind: "test",
      feed: SEPOLIA_USDC_USD_FEED, ownerOnly: true, allowWith: [AAVE_SEPOLIA_AUSDC], note: "Aave V3 test asset on Base Sepolia.",
    },
    {
      address: AAVE_SEPOLIA_AUSDC, symbol: "aBasSepUSDC", name: "Aave Base Sepolia USDC", decimals: 6, kind: "test",
      feed: SEPOLIA_USDC_USD_FEED, ownerOnly: true, note: "Aave V3 receipt token. Your vault holds it while its USDC is lent on Aave.",
    },
  ],
  feeds: [SEPOLIA_BTC_USD_FEED, SEPOLIA_USDC_USD_FEED],
  uniswapV3: {
    swapRouter02: getAddress(baseSepoliaDeployment.swapRouter02),
    quoterV2: "0xC5290058841028F1614F3A6F0F5816cAd0df5E27",
    pools: [sepoliaDemoPool(baseSepoliaDeployment, baseSepoliaTusdc, baseSepoliaTwbtc)],
  },
  stockTrader: { stableToken: baseSepoliaTusdc, stockToken: baseSepoliaTwbtc, v3Fee: baseSepoliaDeployment.uniswapV3PoolFee },
  farmhand: "hash",
  // frogfarm-fleet@84532 serves the hosted operator; it traded on 2026-12-04 (deploy/records/84532, PR #71).
  hostedRunnerLive: true,
  farmhandOperator: optionalAddress("NEXT_PUBLIC_BASE_SEPOLIA_FARMHAND_OPERATOR_ADDRESS", rawEnv.baseSepoliaFarmhandOperator) ??
    getAddress(baseSepoliaDeployment.farmhandOperator),
  faucet: optionalAddress("NEXT_PUBLIC_BASE_SEPOLIA_FAUCET_ADDRESS", rawEnv.baseSepoliaFaucet) ??
    deployedFaucet(baseSepoliaDeployment),
  drip: optionalDripConfig(84532),
  nativeSymbol: "ETH",
};

// Hedera testnet (296)
const hederaDeployment = deployments[hederaTestnet.id];
const hederaFactory = optionalAddress("NEXT_PUBLIC_HEDERA_TESTNET_FACTORY_ADDRESS", rawEnv.hederaTestnetFactory);
const hederaTusdc = optionalAddress("NEXT_PUBLIC_HEDERA_TESTNET_TUSDC_ADDRESS", rawEnv.hederaTestnetTusdc) ?? getAddress(hederaDeployment.tUSDC);
const hederaTwbtc = optionalAddress("NEXT_PUBLIC_HEDERA_TESTNET_TWBTC_ADDRESS", rawEnv.hederaTestnetTwbtc) ?? getAddress(hederaDeployment.tWBTC);

const HEDERA_BTC_USD_FEED: PriceFeed = {
  address: getAddress(hederaDeployment.btcUsdFeed),
  description: "Chainlink BTC / USD · testnet",
  decimals: 8,
  heartbeatSeconds: 24 * HOUR,
};
const HEDERA_USDC_USD_FEED: PriceFeed = {
  address: getAddress(hederaDeployment.usdcUsdFeed),
  description: "Chainlink USDC / USD · testnet",
  decimals: 8,
  heartbeatSeconds: 24 * HOUR,
};

export const hederaTestnetConfig: ChainConfig = {
  guardedAdapters: [],
  chain: hederaTestnet,
  id: hederaTestnet.id,
  name: "Hedera testnet",
  shortName: "hedera-testnet",
  rpcUrl: urlOr("NEXT_PUBLIC_HEDERA_TESTNET_RPC_URL", rawEnv.hederaTestnetRpcUrl, "https://testnet.hashio.io/api"),
  indexerUrl: optionalIndexerUrl(hederaTestnet.id) ?? "https://indexer-hedera.frogfarm.xyz/",
  testnet: true,
  factory: hederaFactory ?? getAddress(hederaDeployment.factory),
  factoryDeployBlock: optionalBlock("NEXT_PUBLIC_HEDERA_TESTNET_FACTORY_DEPLOY_BLOCK", rawEnv.hederaTestnetFactoryDeployBlock) ??
    (hederaFactory ? undefined : BigInt(hederaDeployment.blockNumber)),
  logChunkBlocks: 1_000n,
  maxScanBlocks: 50_000n,
  factoryScanLimits: { ...DEFAULT_FACTORY_SCAN_LIMITS },
  sequencerUptimeFeed: null,
  adapters: [{
    address: optionalAddress("NEXT_PUBLIC_HEDERA_TESTNET_SWAP_ADAPTER_ADDRESS", rawEnv.hederaTestnetSwapAdapter) ??
      getAddress(hederaDeployment.oracleSwapAdapter),
    label: "OracleSwapAdapter · testnet",
    kind: "oracle-swap",
    routeEncoding: "token-pair",
    demoOnly: true,
  }],
  tokens: [
    { address: hederaTusdc, symbol: "tUSDC", name: "Test USD Coin", decimals: 6, kind: "test", feed: HEDERA_USDC_USD_FEED },
    { address: hederaTwbtc, symbol: "tWBTC", name: "Test wrapped bitcoin", decimals: 8, kind: "test", feed: HEDERA_BTC_USD_FEED },
  ],
  stockTrader: { stableToken: hederaTusdc, stockToken: hederaTwbtc, v3Fee: 3000 },
  farmhand: "hash",
  // frogfarm-fleet@296 serves the hosted operator; it has traded since OPS1 (2026-12-04).
  hostedRunnerLive: true,
  farmhandOperator: optionalAddress("NEXT_PUBLIC_HEDERA_TESTNET_FARMHAND_OPERATOR_ADDRESS", rawEnv.hederaTestnetFarmhandOperator) ??
    getAddress(hederaDeployment.farmhandOperator),
  faucet: optionalAddress("NEXT_PUBLIC_HEDERA_TESTNET_FAUCET_ADDRESS", rawEnv.hederaTestnetFaucet) ??
    deployedFaucet(hederaDeployment),
  drip: optionalDripConfig(296, {
    url: HEDERA_TESTNET_DRIP_URL,
    turnstileSiteKey: HEDERA_TESTNET_TURNSTILE_SITE_KEY,
  }),
  nativeSymbol: "HBAR",
  feeds: [HEDERA_BTC_USD_FEED, HEDERA_USDC_USD_FEED],
};

export const hederaConfig: ChainConfig = {
  guardedAdapters: [],
  chain: hedera,
  id: hedera.id,
  name: "Hedera mainnet",
  shortName: "hedera",
  rpcUrl: urlOr("NEXT_PUBLIC_HEDERA_RPC_URL", rawEnv.hederaRpcUrl, "https://mainnet.hashio.io/api"),
  indexerUrl: optionalIndexerUrl(hedera.id),
  testnet: false,
  factory: optionalAddress("NEXT_PUBLIC_HEDERA_FACTORY_ADDRESS", rawEnv.hederaFactory),
  factoryDeployBlock: optionalBlock("NEXT_PUBLIC_HEDERA_FACTORY_DEPLOY_BLOCK", rawEnv.hederaFactoryDeployBlock),
  logChunkBlocks: 1_000n,
  maxScanBlocks: 50_000n,
  factoryScanLimits: { ...DEFAULT_FACTORY_SCAN_LIMITS },
  sequencerUptimeFeed: null,
  adapters: [],
  tokens: [],
  feeds: [],
  farmhand: "hash",
  nativeSymbol: "HBAR",
};

export const chainConfigs: readonly ChainConfig[] = [baseSepoliaConfig, hederaTestnetConfig, baseConfig, hederaConfig];
export const CHAIN_PREFERENCE_KEY = "frogfarm:chain";

export function getChainConfig(chainId: number | undefined): ChainConfig | undefined {
  return chainConfigs.find((c) => c.id === chainId);
}

export const defaultChainConfig: ChainConfig =
  getChainConfig(Number(rawEnv.defaultChainId)) ?? baseSepoliaConfig;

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
