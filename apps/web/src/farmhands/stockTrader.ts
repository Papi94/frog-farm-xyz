import type { Address, Hex } from "viem";
import {
  encodeSingleHop,
  encodeTokenPair,
  encodeV4PoolKey,
  routeHash,
  RouteError,
  type RouteEncoding,
  type V4PoolKey,
} from "@/lib/route";
import type { GrantParamsInput } from "@/lib/vaultCalls";

export interface StockTraderSide {
  enabled: boolean;
  /** Raw amounts in the side's input token (stable for buy, stock for sell). */
  maxAmountPerTrade: bigint;
  totalBudget: bigint;
  /** Rate limit: successful executions per window, and the window length in seconds. */
  maxExecutionsPerWindow: number;
  windowSeconds: number;
}

/** The single route a Stock Trader grant allows, in the adapter's encoding. */
export type StockTraderRoute =
  | { encoding: "uniswap-v3-path"; fee: number }
  | { encoding: "uniswap-v4-poolkey"; key: V4PoolKey }
  | { encoding: "token-pair" };

export interface StockTraderGrantForm {
  operator: Address;
  adapter: Address;
  stableToken: Address;
  stockToken: Address;
  route: StockTraderRoute;
  expiry: bigint;
  buy: StockTraderSide;
  sell: StockTraderSide;
}

export interface BuiltGrant {
  side: "buy" | "sell";
  params: GrantParamsInput;
  route: Hex;
  encoding: RouteEncoding;
}

function encodeRoute(route: StockTraderRoute, tokenIn: Address, tokenOut: Address): Hex {
  if (route.encoding === "uniswap-v3-path") return encodeSingleHop(tokenIn, route.fee, tokenOut);
  if (route.encoding === "token-pair") return encodeTokenPair(tokenIn, tokenOut);
  const { currency0, currency1 } = route.key;
  const pair = [currency0.toLowerCase(), currency1.toLowerCase()];
  if (!pair.includes(tokenIn.toLowerCase()) || !pair.includes(tokenOut.toLowerCase())) {
    throw new RouteError("The v4 PoolKey currencies must be exactly the grant's two tokens.");
  }
  return encodeV4PoolKey(route.key);
}

/**
 * Stock Trader v1 grants: a buy grant (stable -> stock) and a sell grant (stock -> stable), each limited to one route
 * in the adapter's encoding (a single-hop v3 path, one exact v4 PoolKey, or the OracleSwapAdapter token pair) and to
 * its own rate limit.
 */
export function buildStockTraderGrants(form: StockTraderGrantForm): BuiltGrant[] {
  const out: BuiltGrant[] = [];
  const sides: { side: "buy" | "sell"; cfg: StockTraderSide; tokenIn: Address; tokenOut: Address }[] = [
    { side: "buy", cfg: form.buy, tokenIn: form.stableToken, tokenOut: form.stockToken },
    { side: "sell", cfg: form.sell, tokenIn: form.stockToken, tokenOut: form.stableToken },
  ];
  for (const { side, cfg, tokenIn, tokenOut } of sides) {
    if (!cfg.enabled) continue;
    const route = encodeRoute(form.route, tokenIn, tokenOut);
    out.push({
      side,
      route,
      encoding: form.route.encoding,
      params: {
        operator: form.operator,
        adapter: form.adapter,
        tokenIn,
        tokenOut,
        maxAmountPerTrade: cfg.maxAmountPerTrade,
        totalBudget: cfg.totalBudget,
        expiry: form.expiry,
        maxExecutionsPerWindow: cfg.maxExecutionsPerWindow,
        windowSeconds: cfg.windowSeconds,
        routeHashes: [routeHash(route)],
      },
    });
  }
  return out;
}
