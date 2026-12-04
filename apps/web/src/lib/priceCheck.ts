import { zeroAddress, type Address } from "viem";

/** The owner's slippage limit below a fresh venue quote when the settings omit maxSlippageBps: 0.5%. */
export const DEFAULT_MAX_SLIPPAGE_BPS = 50;
/** The largest maxSlippageBps the settings schemas accept: 5%. */
export const MAX_SLIPPAGE_BPS = 500;

/**
 * Whether the vault's Chainlink price check is on for a token. Off is a supported owner choice: the vault then sets no
 * oracle floor, and Farmhands bound each trade's minimum output by a fresh venue quote less the owner's slippage limit.
 * That bound is enforced on-chain only through a guarded adapter (see priceBound).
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

/**
 * What bounds a grant's fill price on-chain, matching backend minout.PriceBound:
 * - vault-floor: both tokens have the price check on, so the vault enforces its Chainlink floor;
 * - guard-twap: a token's check is off and the adapter is a guarded adapter, which enforces the owner's slippage limit
 *   against its TWAP quote;
 * - unbounded: a token's check is off and the adapter is a plain one (or unknown). The vault only requires a non-zero
 *   minimum, so only the operator's own client-side quote limit protects the fill.
 */
export type PriceBound = "vault-floor" | "guard-twap" | "unbounded";

export function priceBound(oracleChecked: boolean, adapter: Address | string | undefined, guardedAdapters: readonly (Address | string)[]): PriceBound {
  if (oracleChecked) return "vault-floor";
  if (adapter && adapter.toLowerCase() !== zeroAddress &&
      guardedAdapters.some((guarded) => guarded.toLowerCase() === adapter.toLowerCase())) return "guard-twap";
  return "unbounded";
}

/** Testnets, where an unbounded price is a plain warning: Hedera testnet, Base Sepolia, and a local anvil chain. */
const TESTNET_CHAIN_IDS: ReadonlySet<number> = new Set([296, 84532, 31337]);

/** Any chain but the known testnets counts as a mainnet, so an unknown chain fails closed. */
export function isMainnet(chainId: number): boolean {
  return !TESTNET_CHAIN_IDS.has(chainId);
}

/** unbounded-price blocks a hire or proposal on mainnet and is a plain warning on testnets. */
export function unboundedPriceSeverity(chainId: number): "error" | "warning" {
  return isMainnet(chainId) ? "error" : "warning";
}

/** The settings rule message (rule 21, mainnets). */
export const UNBOUNDED_PRICE_MESSAGE =
  "No on-chain price bound: the price check is off and this route's adapter is not a guarded adapter. Turn the check on or use a guarded adapter.";

export const UNBOUNDED_PRICE_TESTNET_TEXT =
  "Testnet only: the price check is off and this route's adapter does not enforce a price, so nothing on-chain bounds the fill price. Only the Farmhand's own quote limit protects it.";

export const UNBOUNDED_PRICE_MAINNET_TEXT =
  "Blocked on mainnet: the price check is off and this route's adapter does not enforce a price, so nothing on-chain would bound the fill price. Turn the price check on or use a guarded adapter.";

/** The plain text for unbounded-price on this chain. */
export function unboundedPriceText(chainId: number): string {
  return isMainnet(chainId) ? UNBOUNDED_PRICE_MAINNET_TEXT : UNBOUNDED_PRICE_TESTNET_TEXT;
}
