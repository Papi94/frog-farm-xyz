import { getAddress, isAddress, type Address } from "viem";

// Next.js inlines NEXT_PUBLIC_* variables at build time only for literal `process.env.NAME` reads, so every variable
// is listed here explicitly. These values are public configuration, never secrets.
export const rawEnv = {
  defaultChainId: process.env.NEXT_PUBLIC_DEFAULT_CHAIN_ID,
  baseRpcUrl: process.env.NEXT_PUBLIC_BASE_RPC_URL,
  baseFactory: process.env.NEXT_PUBLIC_BASE_FACTORY_ADDRESS,
  baseFactoryDeployBlock: process.env.NEXT_PUBLIC_BASE_FACTORY_DEPLOY_BLOCK,
  baseUniswapV3Adapter: process.env.NEXT_PUBLIC_BASE_UNISWAP_V3_ADAPTER_ADDRESS,
  baseUniswapV4Adapter: process.env.NEXT_PUBLIC_BASE_UNISWAP_V4_ADAPTER_ADDRESS,
  baseFarmhandOperator: process.env.NEXT_PUBLIC_BASE_FARMHAND_OPERATOR_ADDRESS,
  baseSepoliaRpcUrl: process.env.NEXT_PUBLIC_BASE_SEPOLIA_RPC_URL,
  baseSepoliaFactory: process.env.NEXT_PUBLIC_BASE_SEPOLIA_FACTORY_ADDRESS,
  baseSepoliaFactoryDeployBlock: process.env.NEXT_PUBLIC_BASE_SEPOLIA_FACTORY_DEPLOY_BLOCK,
  baseSepoliaUniswapV3Adapter: process.env.NEXT_PUBLIC_BASE_SEPOLIA_UNISWAP_V3_ADAPTER_ADDRESS,
  baseSepoliaTusdc: process.env.NEXT_PUBLIC_BASE_SEPOLIA_TUSDC_ADDRESS,
  baseSepoliaTwbtc: process.env.NEXT_PUBLIC_BASE_SEPOLIA_TWBTC_ADDRESS,
  baseSepoliaFarmhandOperator: process.env.NEXT_PUBLIC_BASE_SEPOLIA_FARMHAND_OPERATOR_ADDRESS,
  baseSepoliaFaucet: process.env.NEXT_PUBLIC_BASE_SEPOLIA_FAUCET_ADDRESS,
  hederaRpcUrl: process.env.NEXT_PUBLIC_HEDERA_RPC_URL,
  hederaFactory: process.env.NEXT_PUBLIC_HEDERA_FACTORY_ADDRESS,
  hederaFactoryDeployBlock: process.env.NEXT_PUBLIC_HEDERA_FACTORY_DEPLOY_BLOCK,
  hederaTestnetRpcUrl: process.env.NEXT_PUBLIC_HEDERA_TESTNET_RPC_URL,
  hederaTestnetFactory: process.env.NEXT_PUBLIC_HEDERA_TESTNET_FACTORY_ADDRESS,
  hederaTestnetFactoryDeployBlock: process.env.NEXT_PUBLIC_HEDERA_TESTNET_FACTORY_DEPLOY_BLOCK,
  hederaTestnetSwapAdapter: process.env.NEXT_PUBLIC_HEDERA_TESTNET_SWAP_ADAPTER_ADDRESS,
  hederaTestnetTusdc: process.env.NEXT_PUBLIC_HEDERA_TESTNET_TUSDC_ADDRESS,
  hederaTestnetTwbtc: process.env.NEXT_PUBLIC_HEDERA_TESTNET_TWBTC_ADDRESS,
  hederaTestnetFarmhandOperator: process.env.NEXT_PUBLIC_HEDERA_TESTNET_FARMHAND_OPERATOR_ADDRESS,
  hederaTestnetFaucet: process.env.NEXT_PUBLIC_HEDERA_TESTNET_FAUCET_ADDRESS,
  featureAgentProposals: process.env.NEXT_PUBLIC_FEATURE_AGENT_PROPOSALS,
  indexerUrls: {
    8453: process.env.NEXT_PUBLIC_INDEXER_URL_8453,
    84532: process.env.NEXT_PUBLIC_INDEXER_URL_84532,
    295: process.env.NEXT_PUBLIC_INDEXER_URL_295,
    296: process.env.NEXT_PUBLIC_INDEXER_URL_296,
  },
  dripUrls: {
    84532: process.env.NEXT_PUBLIC_DRIP_URL_84532,
    296: process.env.NEXT_PUBLIC_DRIP_URL_296,
  },
  dripTurnstileSiteKeys: {
    84532: process.env.NEXT_PUBLIC_DRIP_TURNSTILE_SITE_KEY_84532,
    296: process.env.NEXT_PUBLIC_DRIP_TURNSTILE_SITE_KEY_296,
  },
} as const;

/** Problems found while reading public configuration, shown in the UI instead of failing silently. */
export const configWarnings: string[] = [];

/** Parses an optional address variable. Empty values are allowed; malformed ones are reported and ignored. */
export function optionalAddress(name: string, value: string | undefined): Address | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (!isAddress(trimmed, { strict: false })) {
    configWarnings.push(`${name} is not a valid address and was ignored.`);
    return undefined;
  }
  const address = getAddress(trimmed);
  if (address === "0x0000000000000000000000000000000000000000") {
    configWarnings.push(`${name} is the zero address and was ignored.`);
    return undefined;
  }
  return address;
}

/** Parses an optional non-negative block number variable. */
export function optionalBlock(name: string, value: string | undefined): bigint | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (!/^\d+$/.test(trimmed)) {
    configWarnings.push(`${name} must be a block number and was ignored.`);
    return undefined;
  }
  return BigInt(trimmed);
}

/** Parses an optional http(s) URL variable, falling back to `fallback`. */
export function urlOr(name: string, value: string | undefined, fallback: string): string {
  const trimmed = value?.trim();
  if (!trimmed) return fallback;
  if (!/^https?:\/\//.test(trimmed)) {
    configWarnings.push(`${name} must be an http(s) URL; using the default.`);
    return fallback;
  }
  return trimmed;
}

/** Public read API base for one chain. Ignore empty or invalid values without exposing them in warnings. */
export function optionalIndexerUrl(chainId: keyof typeof rawEnv.indexerUrls, value = rawEnv.indexerUrls[chainId]): string | undefined {
  if (!value?.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) {
      return url.href;
    }
  } catch {
    // Invalid URLs are reported with the variable name only.
  }
  configWarnings.push(`NEXT_PUBLIC_INDEXER_URL_${chainId} must be a public HTTP(S) URL without credentials, a query, or a fragment.`);
  return undefined;
}

/**
 * Public testnet drip API base URL for one chain. Uses `fallback` when unset; set to `"off"` to disable.
 * Invalid values are ignored with a warning naming the variable only.
 */
export function optionalDripUrl(
  chainId: keyof typeof rawEnv.dripUrls,
  value = rawEnv.dripUrls[chainId],
  fallback?: string,
): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return fallback;
  if (/^(?:off|false|none)$/i.test(trimmed)) return undefined;
  try {
    const url = new URL(trimmed);
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) {
      return url.href.replace(/\/$/, "");
    }
  } catch {
    // Invalid URLs are reported with the variable name only.
  }
  configWarnings.push(`NEXT_PUBLIC_DRIP_URL_${chainId} must be a public HTTP(S) URL without credentials, a query, or a fragment.`);
  return fallback;
}

/** Public Cloudflare Turnstile site key for a testnet drip API, if configured. */
export function optionalTurnstileSiteKey(
  chainId: keyof typeof rawEnv.dripTurnstileSiteKeys,
  value = rawEnv.dripTurnstileSiteKeys[chainId],
  fallback?: string,
): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return fallback;
  if (/^[\x21-\x7e]{1,128}$/.test(trimmed)) return trimmed;
  configWarnings.push(`NEXT_PUBLIC_DRIP_TURNSTILE_SITE_KEY_${chainId} is not a valid site key and was ignored.`);
  return fallback;
}

/** Feature flags are off unless explicitly set to "true". */
export function flag(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === "true";
}
