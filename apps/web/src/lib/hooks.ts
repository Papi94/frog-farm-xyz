"use client";

import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import { getAddress, isAddress, zeroAddress, type Address, type Hex } from "viem";
import { useConfig, usePublicClient } from "wagmi";
import { waitForTransactionReceipt } from "wagmi/actions";
import { erc20Abi, frogVaultAbi } from "@/abi";
import { findToken, type ChainConfig } from "@/config/chains";
import type { SupportedChainId } from "@/config/wagmi";
import { errorMessage } from "./errors";
import { fetchActivity, fetchGrant, fetchOwnedVaults, fetchVaultState, verifyVaultOrigin, type VaultOrigin } from "./chainReads";
import type { DepositAssetOption } from "./depositForm";
import { shortAddress } from "./format";
import { executeTx, wasSubmitted, type TxOutcome, type TxState } from "./tx";

export function useOwnedVaults(config: ChainConfig, owner: Address | undefined) {
  const client = usePublicClient({ chainId: config.id });
  return useQuery({
    queryKey: ["ownedVaults", config.id, config.factory, owner],
    enabled: Boolean(client && owner && config.factory),
    queryFn: () => fetchOwnedVaults(client!, config, owner!),
  });
}

export function useVaultState(config: ChainConfig, vault: Address | undefined, extraTokens: readonly Address[] = []) {
  const client = usePublicClient({ chainId: config.id });
  return useQuery({
    queryKey: ["vault", config.id, vault, extraTokens.join(",")],
    enabled: Boolean(vault && client),
    queryFn: () => fetchVaultState(client!, config, vault!, extraTokens),
  });
}

/** useVaultState for several vaults at once, sharing its cache entries. */
export function useVaultStates(config: ChainConfig, vaults: readonly Address[]) {
  const client = usePublicClient({ chainId: config.id });
  return useQueries({
    queries: vaults.map((vault) => ({
      queryKey: ["vault", config.id, vault, ""],
      enabled: Boolean(client),
      queryFn: () => fetchVaultState(client!, config, vault),
    })),
  });
}

export function useActivity(config: ChainConfig, vault: Address | undefined) {
  const client = usePublicClient({ chainId: config.id });
  return useQuery({
    queryKey: ["activity", config.id, vault],
    enabled: Boolean(vault && client),
    queryFn: () => fetchActivity(client!, config, vault!),
  });
}

/**
 * Whether the configured factory created this vault. Vaults found through the owner's VaultCreated scan are verified
 * by construction; any other address (added by hand, from localStorage, or from a URL) is checked here before the UI
 * offers owner actions.
 */
export function useVaultOrigin(config: ChainConfig, vault: Address | undefined, fromFactoryScan: boolean) {
  const client = usePublicClient({ chainId: config.id });
  const scanned: VaultOrigin | undefined =
    fromFactoryScan && config.factory
      ? { status: "verified", factory: config.factory, blockNumber: null, transactionHash: null }
      : undefined;
  return useQuery<VaultOrigin>({
    queryKey: ["origin", config.id, config.factory, vault, fromFactoryScan],
    enabled: Boolean(vault && (fromFactoryScan || client)),
    staleTime: Infinity,
    initialData: scanned,
    queryFn: async () => {
      if (scanned) return scanned;
      return verifyVaultOrigin(client!, config, vault!);
    },
  });
}

/** Looks up one grant by id, including grants older than the newest MAX_GRANTS_SHOWN. */
export function useGrantLookup(config: ChainConfig, vault: Address | undefined, id: bigint | undefined) {
  const client = usePublicClient({ chainId: config.id });
  return useQuery({
    queryKey: ["grant", config.id, vault, id?.toString()],
    enabled: Boolean(vault && client) && id !== undefined,
    queryFn: async () => (await fetchGrant(client!, vault!, id!)) ?? null,
  });
}

/** Reads the connected wallet's live ERC-20 balance for each token address on the active chain. */
export function useWalletTokenBalances(
  config: ChainConfig,
  account: Address | undefined,
  tokens: readonly Address[],
) {
  const client = usePublicClient({ chainId: config.id });
  const key = tokens.map((t) => t.toLowerCase()).sort().join(",");
  return useQuery<Record<string, bigint | undefined>>({
    queryKey: ["walletTokenBalances", config.id, account?.toLowerCase(), key],
    enabled: Boolean(client && account && tokens.length > 0),
    queryFn: async () => {
      const entries = await Promise.all(
        tokens.map(async (address) => {
          try {
            const balance = await client!.readContract({
              abi: erc20Abi,
              address,
              functionName: "balanceOf",
              args: [account!],
            });
            return [address.toLowerCase(), balance] as const;
          } catch {
            return [address.toLowerCase(), undefined] as const;
          }
        }),
      );
      return Object.fromEntries(entries);
    },
  });
}

/** Inspects a user-entered ERC-20 address against the vault whitelist and the connected wallet's balance. */
export function useCustomDepositToken(
  config: ChainConfig,
  vault: Address | undefined,
  account: Address | undefined,
  rawAddress: string,
) {
  const client = usePublicClient({ chainId: config.id });
  const trimmed = rawAddress.trim();
  const valid = isAddress(trimmed, { strict: false }) && trimmed.toLowerCase() !== zeroAddress;
  const token = valid ? getAddress(trimmed) : undefined;
  return useQuery<DepositAssetOption | null>({
    queryKey: ["customDepositToken", config.id, vault?.toLowerCase(), account?.toLowerCase(), token?.toLowerCase()],
    enabled: Boolean(client && vault && token),
    queryFn: async () => {
      const [{ allowed }, decimals, symbol, vaultBalance, walletBalance] = await Promise.all([
        client!.readContract({ abi: frogVaultAbi, address: vault!, functionName: "getToken", args: [token!] }),
        client!.readContract({ abi: erc20Abi, address: token!, functionName: "decimals" }),
        client!.readContract({ abi: erc20Abi, address: token!, functionName: "symbol" }).catch(() => shortAddress(token!)),
        client!.readContract({ abi: erc20Abi, address: token!, functionName: "balanceOf", args: [vault!] }).catch(() => undefined),
        account
          ? client!.readContract({ abi: erc20Abi, address: token!, functionName: "balanceOf", args: [account] }).catch(() => undefined)
          : Promise.resolve(undefined),
      ]);
      return {
        address: token!,
        symbol: symbol.trim().slice(0, 24) || shortAddress(token!),
        decimals,
        allowed,
        configured: Boolean(findToken(config, token!)),
        vaultBalance,
        walletBalance,
      };
    },
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// localStorage-backed state (vaults added by address or created here, saved Farmhand parameters)
// ---------------------------------------------------------------------------------------------------------------------

const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

export function useLocalStorage(key: string): [string | null, (value: string | null) => void] {
  const value = useSyncExternalStore(
    subscribe,
    () => window.localStorage.getItem(key),
    () => null,
  );
  const set = useCallback(
    (next: string | null) => {
      if (next === null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, next);
      listeners.forEach((l) => l());
    },
    [key],
  );
  return [value, set];
}

/** Vault addresses the user created or added on this chain, stored locally per owner. They still need verification. */
export function useWatchedVaults(chainId: number, owner: Address | undefined) {
  const [raw, setRaw] = useLocalStorage(`frogfarm:vaults:${chainId}:${owner?.toLowerCase() ?? "none"}`);
  let vaults: Address[] = [];
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) {
      vaults = parsed.filter((v): v is string => typeof v === "string" && isAddress(v)).map((v) => getAddress(v));
    }
  } catch {
    vaults = [];
  }
  const key = vaults.join(",");
  const add = useCallback(
    (vault: Address) => {
      const current = key ? key.split(",") : [];
      if (!current.some((v) => v.toLowerCase() === vault.toLowerCase())) setRaw(JSON.stringify([...current, vault]));
    },
    [key, setRaw],
  );
  const remove = useCallback(
    (vault: Address) => {
      const current = key ? key.split(",") : [];
      setRaw(JSON.stringify(current.filter((v) => v.toLowerCase() !== vault.toLowerCase())));
    },
    [key, setRaw],
  );
  return { vaults, add, remove };
}

const ignoreFieldName = () => {};

/** The address is the display name. The old setter is retained as a no-op for callers updating to the live API. */
export function useFieldName(...[, vault]: [chainId: number, vault: Address | undefined]): [string, (name: string) => void] {
  return [vault ? shortAddress(vault) : "No farm selected", ignoreFieldName];
}

// ---------------------------------------------------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------------------------------------------------

export { errorMessage };

export type { TxOutcome, TxState };

/** Runs one wallet transaction: sign, wait for the receipt, then refresh all chain reads. */
export function useTx() {
  const config = useConfig();
  const queryClient = useQueryClient();
  const [state, setState] = useState<TxState>({ status: "idle" });
  // Blocks a second wallet request (for example a double click) before React re-renders the disabled button.
  const inFlight = useRef(false);

  const run = useCallback(
    async (chainId: number, send: () => Promise<Hex>): Promise<TxOutcome> => {
      const outcome = await executeTx({
        guard: inFlight,
        send,
        wait: (hash) => waitForTransactionReceipt(config, { hash, chainId: chainId as SupportedChainId }),
        setState,
      });
      // Refresh reads in the background whenever something may have changed; slow log scans must not hold up the
      // caller.
      if (wasSubmitted(outcome)) void queryClient.invalidateQueries();
      return outcome;
    },
    [config, queryClient],
  );

  const reset = useCallback(() => setState({ status: "idle" }), []);
  return { state, run, reset, busy: state.status === "signing" || state.status === "pending" };
}
