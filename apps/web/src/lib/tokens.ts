import { formatUnits, type Address } from "viem";
import { findToken, type ChainConfig } from "@/config/chains";
import type { VaultState } from "./chainReads";
import { shortAddress } from "./format";

export interface TokenMeta {
  symbol: string;
  decimals?: number;
}

/** Token symbol and decimals from the vault's reads, then the chain config, else a shortened address. */
export function tokenMeta(state: Pick<VaultState, "tokens"> | undefined, address: Address, config: ChainConfig): TokenMeta {
  const onChain = state?.tokens.find((t) => t.address.toLowerCase() === address.toLowerCase());
  if (onChain) return { symbol: onChain.symbol, decimals: onChain.decimals };
  const known = findToken(config, address);
  return known ? { symbol: known.symbol, decimals: known.decimals } : { symbol: shortAddress(address) };
}

export function symbolOf(state: Pick<VaultState, "tokens"> | undefined, address: Address, config: ChainConfig): string {
  return tokenMeta(state, address, config).symbol;
}

/** Exact decimal string with thousands separators in the integer part, such as `12,000.5`. Display only. */
export function groupedUnits(raw: bigint, decimals: number): string {
  const [int, frac] = formatUnits(raw, decimals).split(".");
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return frac ? `${grouped}.${frac}` : grouped;
}

/** Exact decimal amount with its symbol, or the raw integer when decimals are unknown. */
export function amountText(raw: bigint, meta: TokenMeta): string {
  return meta.decimals === undefined ? `${raw} (raw) ${meta.symbol}` : `${groupedUnits(raw, meta.decimals)} ${meta.symbol}`;
}

/** Display real balances when a USD total is unavailable. */
export function vaultBalanceSummary(state: Pick<VaultState, "tokens" | "nativeBalance">, native: TokenMeta): string {
  const amounts = state.tokens.flatMap((token) =>
    token.balance !== undefined && token.balance > 0n ? [amountText(token.balance, token)] : []);
  if (state.nativeBalance !== undefined && state.nativeBalance > 0n) amounts.push(amountText(state.nativeBalance, native));
  if (amounts.length > 0) return amounts.slice(0, 2).join(" · ");
  const missingBalance = state.nativeBalance === undefined || state.tokens.some((token) => token.balance === undefined);
  return missingBalance ? "Balances unavailable" : "Empty";
}
