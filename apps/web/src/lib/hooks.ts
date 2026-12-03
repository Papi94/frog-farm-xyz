"use client";

import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import { getAddress, isAddress, type Address, type Hex } from "viem";
import { useConfig, usePublicClient } from "wagmi";
import { waitForTransactionReceipt } from "wagmi/actions";
import type { ChainConfig } from "@/config/chains";
import { features } from "@/config/features";
import type { SupportedChainId } from "@/config/wagmi";
import { demoActivity, demoFieldName, demoOwnedVaults, demoVaultState, DEMO_FACTORY, DEMO_OWNER } from "@/demo/fixture";
import { errorMessage } from "./errors";
import { fetchActivity, fetchGrant, fetchOwnedVaults, fetchVaultState, verifyVaultOrigin, type VaultOrigin } from "./chainReads";
import { shortAddress } from "./format";
import { executeTx, wasSubmitted, type TxOutcome, type TxState } from "./tx";

const demo = features.demoMode;

export function useOwnedVaults(config: ChainConfig, owner: Address | undefined) {
  const client = usePublicClient({ chainId: config.id });
  return useQuery({
    queryKey: ["ownedVaults", demo, config.id, config.factory, owner],
    enabled: demo || Boolean(client && owner && config.factory),
    queryFn: async () => (demo ? demoOwnedVaults() : fetchOwnedVaults(client!, config, owner!)),
  });
}

export function useVaultState(config: ChainConfig, vault: Address | undefined, extraTokens: readonly Address[] = []) {
  const client = usePublicClient({ chainId: config.id });
  return useQuery({
    queryKey: ["vault", demo, config.id, vault, extraTokens.join(",")],
    enabled: Boolean(vault) && (demo || Boolean(client)),
    queryFn: async () => {
      if (!demo) return fetchVaultState(client!, config, vault!, extraTokens);
      const state = demoVaultState(vault!);
      if (!state) throw new Error("This address is not one of the demo fields.");
      return state;
    },
  });
}

/** useVaultState for several vaults at once, sharing its cache entries. */
export function useVaultStates(config: ChainConfig, vaults: readonly Address[]) {
  const client = usePublicClient({ chainId: config.id });
  return useQueries({
    queries: vaults.map((vault) => ({
      queryKey: ["vault", demo, config.id, vault, ""],
      enabled: demo || Boolean(client),
      queryFn: async () => {
        if (!demo) return fetchVaultState(client!, config, vault);
        const state = demoVaultState(vault);
        if (!state) throw new Error("This address is not one of the demo fields.");
        return state;
      },
    })),
  });
}

export function useActivity(config: ChainConfig, vault: Address | undefined) {
  const client = usePublicClient({ chainId: config.id });
  return useQuery({
    queryKey: ["activity", demo, config.id, vault],
    enabled: Boolean(vault) && (demo || Boolean(client)),
    queryFn: async () => (demo ? demoActivity(vault!) : fetchActivity(client!, config, vault!)),
  });
}

/**
 * Whether the configured factory created this vault. Vaults found through the owner's VaultCreated scan are verified
 * by construction; any other address (added by hand, from localStorage, or from a URL) is checked here before the UI
 * offers owner actions.
 */
export function useVaultOrigin(config: ChainConfig, vault: Address | undefined, fromFactoryScan: boolean) {
  const client = usePublicClient({ chainId: config.id });
  return useQuery<VaultOrigin>({
    queryKey: ["origin", demo, config.id, config.factory, vault, fromFactoryScan],
    enabled: Boolean(vault) && (demo || fromFactoryScan || Boolean(client)),
    staleTime: Infinity,
    queryFn: async () => {
      if (demo) {
        return demoVaultState(vault!)
          ? { status: "verified", factory: DEMO_FACTORY, createdFor: DEMO_OWNER, blockNumber: 39_000_000n, transactionHash: null }
          : { status: "unverified", reason: "Not a demo field." };
      }
      if (fromFactoryScan && config.factory) {
        return { status: "verified", factory: config.factory, blockNumber: null, transactionHash: null };
      }
      return verifyVaultOrigin(client!, config, vault!);
    },
  });
}

/** Looks up one grant by id, including grants older than the newest MAX_GRANTS_SHOWN. */
export function useGrantLookup(config: ChainConfig, vault: Address | undefined, id: bigint | undefined) {
  const client = usePublicClient({ chainId: config.id });
  return useQuery({
    queryKey: ["grant", demo, config.id, vault, id?.toString()],
    enabled: Boolean(vault) && id !== undefined && (demo || Boolean(client)),
    queryFn: async () => {
      if (demo) return demoVaultState(vault!)?.grants.find((g) => g.id === id) ?? null;
      return (await fetchGrant(client!, vault!, id!)) ?? null;
    },
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// localStorage-backed state (vaults added by address or created here, field names, saved Farmhand parameters)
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

/** A display name for a field, kept in this browser only. Vaults have no on-chain name. */
export function useFieldName(chainId: number, vault: Address | undefined): [string, (name: string) => void] {
  const [raw, setRaw] = useLocalStorage(`frogfarm:name:${chainId}:${vault?.toLowerCase() ?? "none"}`);
  const fallback = vault ? (demo ? (demoFieldName(vault) ?? `Field ${shortAddress(vault)}`) : `Field ${shortAddress(vault)}`) : "No field selected";
  const name = raw?.trim() ? raw.trim().slice(0, 40) : fallback;
  const set = useCallback((next: string) => setRaw(next.trim() ? next.trim().slice(0, 40) : null), [setRaw]);
  return [name, set];
}

// ---------------------------------------------------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------------------------------------------------

export { errorMessage };

export type { TxOutcome, TxState };

/** Runs one wallet transaction: sign, wait for the receipt, then refresh all chain reads. Disabled in demo mode. */
export function useTx() {
  const config = useConfig();
  const queryClient = useQueryClient();
  const [state, setState] = useState<TxState>({ status: "idle" });
  // Blocks a second wallet request (for example a double click) before React re-renders the disabled button.
  const inFlight = useRef(false);

  const run = useCallback(
    async (chainId: number, send: () => Promise<Hex>): Promise<TxOutcome> => {
      if (demo) {
        setState({ status: "failed", error: "Demo mode never signs or sends transactions." });
        return { kind: "not-sent" };
      }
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
