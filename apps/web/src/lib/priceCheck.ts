import { DEFAULT_MAX_SLIPPAGE_BPS } from "@/farmhands/settings/validation";

/**
 * Whether the vault's Chainlink price check is on for a token. Off is a supported owner choice, never a blocker: the
 * vault then sets no oracle floor, and Farmhands bound each trade's minimum output by a fresh venue quote less the
 * owner's slippage limit.
 */
export type PriceCheckState = "on" | "off";

/** 50 → "0.5%", 1 → "0.01%", 500 → "5%". */
export function formatBpsPercent(bps: number): string {
  return `${Number((bps / 100).toFixed(2))}%`;
}

/** The plain line for a token whose price check is off, matching the runner's price-check-off journal line. */
export function priceCheckOffLine(symbol: string, maxSlippageBps: number = DEFAULT_MAX_SLIPPAGE_BPS): string {
  return `Price check off for ${symbol}; using your slippage limit of ${formatBpsPercent(maxSlippageBps)}.`;
}
