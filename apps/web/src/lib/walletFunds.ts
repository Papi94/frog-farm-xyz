"use client";

import { useCallback, useMemo } from "react";
import type { Address } from "viem";
import type { ChainConfig, TokenInfo } from "@/config/chains";
import { dripConfig, formatNativeBalance } from "./drip";
import { faucetAddress } from "./faucet";
import { formatTokenAmount } from "./format";
import { useNativeGasBalance, useWalletTokenBalances } from "./hooks";
import { renderPlanCatalogLine } from "./reports/catalog";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type TestnetWalletFundsReason =
  | "not-testnet"
  | "loading"
  | "funded"
  | "no-gas-or-tokens"
  | "no-gas"
  | "no-tokens";

export interface TestnetWalletFundsEvaluation {
  /** True only on testnets with a configured drip API or faucet contract. Always false on mainnets. */
  eligible: boolean;
  /** True once native gas and all configured test tokens have resolved. */
  loaded: boolean;
  /** True when native gas balance on the active testnet is greater than zero. */
  hasGas: boolean;
  /** True when at least one configured test token balance (e.g. tUSDC or tWBTC) is greater than zero. */
  hasTokens: boolean;
  /** True when eligible, loaded, and either gas is zero or every tracked test token is zero. */
  needsFunds: boolean;
  reason: TestnetWalletFundsReason;
}

export interface WalletBalanceItem {
  symbol: string;
  label: string;
  isZero: boolean;
}

const DISMISSAL_PREFIX = "frogfarm:test-funds-dismissed";

/** True only when the native gas balance is known and above zero. Unknown or loading counts as not yet safe to sign. */
export function hasNativeGas(balance: bigint | undefined): balance is bigint {
  return balance !== undefined && balance > 0n;
}

/** True only on testnets with a configured drip API or faucet contract. Never true on mainnets (8453, 295). */
export function isTestFundsAvailable(config: ChainConfig): boolean {
  return Boolean(config.testnet && (dripConfig(config) || faucetAddress(config)));
}

/**
 * Configured demo tokens from deploy records for the chain (tUSDC and tWBTC on testnets). Owner-only tokens, such as
 * Aave's test reserve, are not faucet test funds and are left out.
 */
export function testnetTrackedTokens(config: ChainConfig): readonly TokenInfo[] {
  return config.tokens.filter((token) => !token.ownerOnly);
}

/** Evaluates whether a connected wallet on a testnet has gas and at least one demo token to work with. */
export function evaluateTestnetWalletFunds(opts: {
  config: ChainConfig;
  nativeBalance: bigint | undefined;
  tokenBalances: Readonly<Record<string, bigint | undefined>> | undefined;
}): TestnetWalletFundsEvaluation {
  const { config, nativeBalance, tokenBalances } = opts;
  if (!isTestFundsAvailable(config)) {
    return {
      eligible: false,
      loaded: false,
      hasGas: false,
      hasTokens: false,
      needsFunds: false,
      reason: "not-testnet",
    };
  }

  const tokens = testnetTrackedTokens(config);
  const resolvedTokens = tokens.map((token) => tokenBalances?.[token.address.toLowerCase()]);
  const hasAnyPositiveToken = resolvedTokens.some((balance) => balance !== undefined && balance > 0n);
  const allTokensLoaded = resolvedTokens.every((balance) => balance !== undefined);
  const loaded = nativeBalance !== undefined && (hasAnyPositiveToken || allTokensLoaded);

  if (!loaded || nativeBalance === undefined) {
    return {
      eligible: true,
      loaded: false,
      hasGas: nativeBalance !== undefined && nativeBalance > 0n,
      hasTokens: hasAnyPositiveToken,
      needsFunds: false,
      reason: "loading",
    };
  }

  const hasGas = hasNativeGas(nativeBalance);
  const hasTokens = tokens.length === 0 ? true : hasAnyPositiveToken;

  if (hasGas && hasTokens) {
    return {
      eligible: true,
      loaded: true,
      hasGas: true,
      hasTokens: true,
      needsFunds: false,
      reason: "funded",
    };
  }

  const reason: TestnetWalletFundsReason = !hasGas && !hasTokens
    ? "no-gas-or-tokens"
    : !hasGas
      ? "no-gas"
      : "no-tokens";

  return {
    eligible: true,
    loaded: true,
    hasGas,
    hasTokens,
    needsFunds: true,
    reason,
  };
}

/** Per-chain, per-address localStorage key remembering modal dismissal. */
export function testFundsDismissalKey(chainId: number, address: Address): string {
  return `${DISMISSAL_PREFIX}:${chainId}:${address.toLowerCase()}`;
}

function resolveStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) return storage;
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function isTestFundsDismissed(
  chainId: number,
  address: Address | undefined,
  storage?: StorageLike | null,
): boolean {
  if (!address) return false;
  const store = resolveStorage(storage);
  if (!store) return false;
  try {
    return store.getItem(testFundsDismissalKey(chainId, address)) === "1";
  } catch {
    return false;
  }
}

export function markTestFundsDismissed(
  chainId: number,
  address: Address | undefined,
  storage?: StorageLike | null,
): void {
  if (!address) return;
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.setItem(testFundsDismissalKey(chainId, address), "1");
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export function clearTestFundsDismissed(
  chainId: number,
  address: Address | undefined,
  storage?: StorageLike | null,
): void {
  if (!address) return;
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.removeItem(testFundsDismissalKey(chainId, address));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

/** True only when the modal should open automatically after connect for an underfunded testnet wallet. */
export function shouldAutoOpenTestFundsModal(opts: {
  config: ChainConfig;
  account?: Address;
  evaluation: TestnetWalletFundsEvaluation;
  dismissed: boolean;
  route?: string;
  /** True while any other dialog is open, such as connect, wallet, search, or create vault. Auto-open waits for it. */
  otherDialogOpen?: boolean;
}): boolean {
  if (!opts.account) return false;
  if (opts.otherDialogOpen) return false;
  if (!isTestFundsAvailable(opts.config)) return false;
  if (opts.route === "/faucet") return false;
  if (opts.dismissed) return false;
  return opts.evaluation.loaded && opts.evaluation.needsFunds;
}

/** Formats configured testnet token symbols for catalog prose, e.g. "tUSDC or tWBTC". */
export function formatTokenSymbolList(tokens: readonly Pick<TokenInfo, "symbol">[]): string {
  const symbols = tokens.map((token) => token.symbol).filter(Boolean);
  if (symbols.length === 0) return "test tokens";
  if (symbols.length === 1) return symbols[0];
  if (symbols.length === 2) return `${symbols[0]} or ${symbols[1]}`;
  return `${symbols.slice(0, -1).join(", ")}, or ${symbols[symbols.length - 1]}`;
}

/** Renders the copy-catalog summary sentence describing why the Test Funds modal opened. */
export function testFundsSummaryLine(
  config: ChainConfig,
  evaluation: TestnetWalletFundsEvaluation,
): string {
  const tokensText = formatTokenSymbolList(testnetTrackedTokens(config));
  if (evaluation.reason === "no-gas-or-tokens") {
    return renderPlanCatalogLine("plan-test-funds-missing-both", [
      { key: "gas", kind: "symbol", value: config.nativeSymbol },
      { key: "tokens", kind: "symbol", value: tokensText },
      { key: "network", kind: "symbol", value: config.name },
    ]);
  }
  if (evaluation.reason === "no-gas") {
    return renderPlanCatalogLine("plan-test-funds-missing-gas", [
      { key: "gas", kind: "symbol", value: config.nativeSymbol },
      { key: "network", kind: "symbol", value: config.name },
    ]);
  }
  if (evaluation.reason === "no-tokens") {
    return renderPlanCatalogLine("plan-test-funds-missing-tokens", [
      { key: "tokens", kind: "symbol", value: tokensText },
      { key: "network", kind: "symbol", value: config.name },
    ]);
  }
  if (evaluation.reason === "loading") {
    return renderPlanCatalogLine("plan-test-funds-checking", [
      { key: "network", kind: "symbol", value: config.name },
    ]);
  }
  return renderPlanCatalogLine("plan-test-funds-ready-summary", [
    { key: "network", kind: "symbol", value: config.name },
  ]);
}

/** Formats native gas plus configured testnet token balances for display inside the modal. */
export function formatWalletBalanceItems(
  config: ChainConfig,
  nativeBalance: bigint | undefined,
  tokenBalances: Readonly<Record<string, bigint | undefined>> | undefined,
): WalletBalanceItem[] {
  const items: WalletBalanceItem[] = [];
  if (nativeBalance !== undefined) {
    items.push({
      symbol: config.nativeSymbol,
      label: formatNativeBalance(nativeBalance, config),
      isZero: nativeBalance === 0n,
    });
  }
  for (const token of testnetTrackedTokens(config)) {
    const balance = tokenBalances?.[token.address.toLowerCase()];
    if (balance === undefined) continue;
    items.push({
      symbol: token.symbol,
      label: `${formatTokenAmount(balance, token.decimals)} ${token.symbol}`,
      isZero: balance === 0n,
    });
  }
  return items;
}

/**
 * Reads native gas + configured demo token balances on the active testnet once a wallet connects.
 * Stays completely idle on mainnets (8453, 295) and while disconnected.
 */
export function useTestnetWalletFunds(config: ChainConfig, account: Address | undefined) {
  const eligible = isTestFundsAvailable(config);
  const enabled = Boolean(eligible && account);
  const tokenAddresses = useMemo(
    () => (enabled ? testnetTrackedTokens(config).map((token) => token.address) : []),
    [config, enabled],
  );

  const nativeQuery = useNativeGasBalance(config, enabled ? account : undefined);

  const tokenQuery = useWalletTokenBalances(config, enabled ? account : undefined, tokenAddresses);

  const evaluation = useMemo(
    () =>
      evaluateTestnetWalletFunds({
        config,
        nativeBalance: enabled ? nativeQuery.data : undefined,
        tokenBalances: enabled ? tokenQuery.data : undefined,
      }),
    [config, enabled, nativeQuery.data, tokenQuery.data],
  );

  const refetch = useCallback(async () => {
    if (!enabled) return;
    await Promise.all([nativeQuery.refetch(), tokenQuery.refetch()]);
  }, [enabled, nativeQuery, tokenQuery]);

  return {
    eligible,
    evaluation,
    nativeBalance: enabled ? nativeQuery.data : undefined,
    tokenBalances: enabled ? tokenQuery.data : undefined,
    isFetching: enabled && (nativeQuery.isFetching || tokenQuery.isFetching),
    refetch,
  };
}
