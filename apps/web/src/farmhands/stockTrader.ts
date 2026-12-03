import type { Address, Hex } from "viem";
import { encodeSingleHop, routeHash } from "@/lib/route";
import type { GrantParamsInput } from "@/lib/vaultCalls";

export interface StockTraderSide {
  enabled: boolean;
  /** Raw amounts in the side's input token (stable for buy, stock for sell). */
  maxAmountPerTrade: bigint;
  totalBudget: bigint;
}

export interface StockTraderGrantForm {
  operator: Address;
  adapter: Address;
  stableToken: Address;
  stockToken: Address;
  /** Uniswap v3 pool fee for the stable/stock pool. */
  fee: number;
  expiry: bigint;
  buy: StockTraderSide;
  sell: StockTraderSide;
}

export interface BuiltGrant {
  side: "buy" | "sell";
  params: GrantParamsInput;
  route: Hex;
}

/**
 * Stock Trader v1 grants: a buy grant (stable -> stock) and a sell grant (stock -> stable), each limited to the single
 * v3 pool route `tokenIn | fee | tokenOut`.
 */
export function buildStockTraderGrants(form: StockTraderGrantForm): BuiltGrant[] {
  const out: BuiltGrant[] = [];
  const sides: { side: "buy" | "sell"; cfg: StockTraderSide; tokenIn: Address; tokenOut: Address }[] = [
    { side: "buy", cfg: form.buy, tokenIn: form.stableToken, tokenOut: form.stockToken },
    { side: "sell", cfg: form.sell, tokenIn: form.stockToken, tokenOut: form.stableToken },
  ];
  for (const { side, cfg, tokenIn, tokenOut } of sides) {
    if (!cfg.enabled) continue;
    const route = encodeSingleHop(tokenIn, form.fee, tokenOut);
    out.push({
      side,
      route,
      params: {
        operator: form.operator,
        adapter: form.adapter,
        tokenIn,
        tokenOut,
        maxAmountPerTrade: cfg.maxAmountPerTrade,
        totalBudget: cfg.totalBudget,
        expiry: form.expiry,
        routeHashes: [routeHash(route)],
      },
    });
  }
  return out;
}
