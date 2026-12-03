"use client";

import { useSearchParams } from "next/navigation";
import { createContext, useContext, useMemo, type ReactNode } from "react";
import { getAddress, isAddress, type Address } from "viem";
import { useAccount } from "wagmi";
import { CHAIN_PREFERENCE_KEY, chainConfigs, defaultChainConfig, getChainConfig, type ChainConfig } from "@/config/chains";
import { features } from "@/config/features";
import { DEMO_OWNER } from "@/demo/fixture";
import { useLocalStorage, useOwnedVaults, useWatchedVaults } from "@/lib/hooks";

export interface FarmContextValue {
  config: ChainConfig;
  pickChain: (chainId: number) => void;
  /** Connected wallet, or the demo owner in demo mode. */
  account?: Address;
  walletChainId?: number;
  demo: boolean;
  /** A live wallet is connected on the selected chain. Always false in demo mode. */
  canSign: boolean;
}

const FarmContext = createContext<FarmContextValue | null>(null);

export function FarmProvider({ children }: { children: ReactNode }) {
  const { address, chainId, isConnected } = useAccount();
  const [storedChain, setStoredChain] = useLocalStorage(CHAIN_PREFERENCE_KEY);
  const demo = features.demoMode;
  // Follow the wallet's network when it is supported; otherwise use the chain picked in the app.
  const config = (!demo && getChainConfig(chainId)) || getChainConfig(Number(storedChain)) || defaultChainConfig;
  const value = useMemo<FarmContextValue>(
    () => ({
      config,
      pickChain: (id) => setStoredChain(chainConfigs.some((c) => c.id === id) ? String(id) : null),
      account: demo ? DEMO_OWNER : isConnected ? address : undefined,
      walletChainId: demo ? config.id : chainId,
      demo,
      canSign: !demo && isConnected && chainId === config.id,
    }),
    [config, setStoredChain, demo, isConnected, address, chainId],
  );
  return <FarmContext.Provider value={value}>{children}</FarmContext.Provider>;
}

export function useFarm(): FarmContextValue {
  const ctx = useContext(FarmContext);
  if (!ctx) throw new Error("useFarm must be used inside FarmProvider.");
  return ctx;
}

export interface FarmVault {
  vault: Address;
  /** "factory": found in the owner's VaultCreated scan (or the demo fixture). "local": added in this browser. */
  source: "factory" | "local";
}

/** The owner's fields: VaultCreated scan results first, then vaults remembered in this browser. */
export function useFarmVaults() {
  const { config, account } = useFarm();
  const owned = useOwnedVaults(config, account);
  const watched = useWatchedVaults(config.id, account);
  const vaults = new Map<string, FarmVault>();
  for (const v of owned.data?.items ?? []) vaults.set(v.vault.toLowerCase(), { vault: v.vault, source: "factory" });
  for (const v of watched.vaults) {
    if (!vaults.has(v.toLowerCase())) vaults.set(v.toLowerCase(), { vault: v, source: "local" });
  }
  return { list: [...vaults.values()], owned, watched };
}

/** The vault in `?vault=`, else the owner's first field. */
export function useSelectedVault(): { vault?: Address; fromFactoryScan: boolean; explicit: boolean } {
  const params = useSearchParams();
  const { list } = useFarmVaults();
  const raw = params.get("vault")?.trim();
  if (raw && isAddress(raw, { strict: false })) {
    const vault = getAddress(raw);
    const entry = list.find((v) => v.vault.toLowerCase() === vault.toLowerCase());
    return { vault, fromFactoryScan: entry?.source === "factory", explicit: true };
  }
  const first = list[0];
  return { vault: first?.vault, fromFactoryScan: first?.source === "factory", explicit: false };
}

/** Route with the selected vault in the query string. */
export function vaultHref(path: string, vault: Address | undefined): string {
  return vault ? `${path}?vault=${vault}` : path;
}
