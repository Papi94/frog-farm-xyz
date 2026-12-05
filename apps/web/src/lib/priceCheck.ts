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

/** A guarded adapter with its oracleRequired() profile, as ChainConfig.guardedAdapters lists it. */
export type GuardProfile = { address: Address | string; oracleRequired: boolean };

/**
 * The guarded adapters in the oracle-optional profile: the only ones that bound a price-check-off grant on-chain. The
 * shared settings permit context's guardedAdapters is this list (settings rule 21).
 */
export function oracleOptionalGuards(config: { guardedAdapters: readonly GuardProfile[] }): Address[] {
  return config.guardedAdapters.filter(({ oracleRequired }) => !oracleRequired).map(({ address }) => address as Address);
}

/** The guarded adapters in the production profile, which refuse every swap while a token's price check is off. */
export function oracleRequiredGuards(config: { guardedAdapters: readonly GuardProfile[] }): Address[] {
  return config.guardedAdapters.filter(({ oracleRequired }) => oracleRequired).map(({ address }) => address as Address);
}

/**
 * How a grant with a price-check-off token is classified by its adapter:
 * - guard-twap: an oracle-optional guarded adapter bounds the price on-chain; allowed;
 * - oracle-check-required: a production-profile guarded adapter will refuse the swap; blocked on every chain;
 * - unbounded-price: a plain (or unknown) adapter; blocked on mainnet, a plain warning on testnets.
 */
export type CheckOffClass = "guard-twap" | "oracle-check-required" | "unbounded-price";

export function classifyCheckOff(adapter: Address | string | undefined, guards: readonly GuardProfile[]): CheckOffClass {
  const guard = adapter && adapter.toLowerCase() !== zeroAddress
    ? guards.find(({ address }) => address.toLowerCase() === adapter.toLowerCase()) : undefined;
  if (!guard) return "unbounded-price";
  return guard.oracleRequired ? "oracle-check-required" : "guard-twap";
}

export const ORACLE_CHECK_REQUIRED_TEXT =
  "This route's guarded adapter requires the Chainlink price check; turn the check on for this token.";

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
