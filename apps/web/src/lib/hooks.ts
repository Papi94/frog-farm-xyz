"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import { getAddress, isAddress, type Address, type Hex, type TransactionReceipt } from "viem";
import { useConfig, usePublicClient } from "wagmi";
import { waitForTransactionReceipt } from "wagmi/actions";
import type { ChainConfig } from "@/config/chains";
import type { SupportedChainId } from "@/config/wagmi";
import { errorMessage } from "./errors";
import { fetchActivity, fetchOwnedVaults, fetchVaultState } from "./chainReads";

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
    enabled: Boolean(client && vault),
    queryFn: () => fetchVaultState(client!, config, vault!, extraTokens),
  });
}

export function useActivity(config: ChainConfig, vault: Address | undefined) {
  const client = usePublicClient({ chainId: config.id });
  return useQuery({
    queryKey: ["activity", config.id, vault],
    enabled: Boolean(client && vault),
    queryFn: () => fetchActivity(client!, config, vault!),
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

/** Vault addresses the user created or added on this chain, stored locally per owner. */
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

// ---------------------------------------------------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------------------------------------------------

export { errorMessage };

export type TxState =
  | { status: "idle" }
  | { status: "signing" }
  | { status: "pending"; hash: Hex }
  | { status: "confirmed"; hash: Hex }
  | { status: "failed"; hash?: Hex; error: string };

/** Runs one wallet transaction: sign, wait for the receipt, then refresh all chain reads. */
export function useTx() {
  const config = useConfig();
  const queryClient = useQueryClient();
  const [state, setState] = useState<TxState>({ status: "idle" });
  // Blocks a second wallet request (for example a double click) before React re-renders the disabled button.
  const inFlight = useRef(false);

  const run = useCallback(
    async (chainId: number, send: () => Promise<Hex>): Promise<TransactionReceipt | undefined> => {
      if (inFlight.current) return undefined;
      inFlight.current = true;
      setState({ status: "signing" });
      let hash: Hex | undefined;
      try {
        hash = await send();
        setState({ status: "pending", hash });
        const receipt = await waitForTransactionReceipt(config, { hash, chainId: chainId as SupportedChainId });
        if (receipt.status !== "success") {
          setState({ status: "failed", hash, error: "Transaction reverted." });
          return undefined;
        }
        setState({ status: "confirmed", hash });
        // Refresh reads in the background; slow log scans must not hold up the caller.
        void queryClient.invalidateQueries();
        return receipt;
      } catch (error) {
        setState({ status: "failed", hash, error: errorMessage(error) });
        return undefined;
      } finally {
        inFlight.current = false;
      }
    },
    [config, queryClient],
  );

  const reset = useCallback(() => setState({ status: "idle" }), []);
  return { state, run, reset, busy: state.status === "signing" || state.status === "pending" };
}
