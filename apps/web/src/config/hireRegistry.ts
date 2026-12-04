import { getAddress } from "viem";
import type { ChainConfig, PriceFeed, TokenInfo, AdapterInfo } from "./chains";

export type HireToken = Omit<TokenInfo, "feed"> & { feed: PriceFeed };
export type HireRegistry = {
  chainId: number;
  deployment: "deployed" | "not-deployed";
  settlement?: HireToken;
  assets: readonly HireToken[];
  adapter?: AdapterInfo;
  v3Pools: NonNullable<ChainConfig["uniswapV3"]>["pools"];
};

const baseExtraAssets: readonly HireToken[] = [
  {
    address: "0x4200000000000000000000000000000000000006", symbol: "WETH", name: "Wrapped Ether", decimals: 18, kind: "crypto",
    feed: { address: "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70", description: "Chainlink ETH / USD", decimals: 8, heartbeatSeconds: 1_200 },
  },
  {
    address: getAddress("0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf"), symbol: "cbBTC", name: "Coinbase Wrapped BTC", decimals: 8, kind: "crypto",
    feed: { address: "0x64c911996D3c6aC71f9b455B1E8E7266BcbD848F", description: "Chainlink BTC / USD (cbBTC underlying)", decimals: 8, heartbeatSeconds: 1_200 },
  },
];

/** Additional Hedera test tokens can be registered here when their feeds and adapter configuration are deployed. */
export const hederaHireTestTokens: readonly (HireToken & { kind: "test" })[] = [];

export function getHireRegistry(config: ChainConfig): HireRegistry {
  const fed = config.tokens.filter((token): token is HireToken => token.feed !== undefined);
  const settlement = fed.find((token) => token.address.toLowerCase() === config.stockTrader?.stableToken.toLowerCase());
  const assets = [...fed.filter((token) => token !== settlement),
    ...(config.id === 8453 ? baseExtraAssets : config.id === 296 ? hederaHireTestTokens : [])];
  return {
    chainId: config.id,
    deployment: config.factory ? "deployed" : "not-deployed",
    settlement,
    assets,
    adapter: config.adapters.find(({ kind }) => kind === "uniswap-v3" || (config.testnet && kind === "oracle-swap")),
    v3Pools: config.uniswapV3?.pools ?? [],
  };
}

export function findHireAsset(registry: HireRegistry, token: string): HireToken | undefined {
  const key = token.toLowerCase();
  return registry.assets.find(({ address, symbol }) => address.toLowerCase() === key || symbol.toLowerCase() === key);
}

export function sameToken(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
