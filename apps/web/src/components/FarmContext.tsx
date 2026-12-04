"use client";

import { useQueries } from "@tanstack/react-query";
import { useSearchParams } from "next/navigation";
import { createContext, useContext, useMemo, type ReactNode } from "react";
import { getAddress, isAddress, type Address } from "viem";
import { useConnection, usePublicClient } from "wagmi";
import { frogVaultAbi } from "@/abi";
import { verifyVaultOrigin } from "@/lib/chainReads";
import { CHAIN_PREFERENCE_KEY, chainConfigs, defaultChainConfig, getChainConfig, type ChainConfig } from "@/config/chains";
import { useLocalStorage, useOwnedVaults, useWatchedVaults } from "@/lib/hooks";

export interface FarmContextValue {
  config: ChainConfig;
  pickChain: (chainId: number) => void;
  account?: Address;
  walletChainId?: number;
  /** A wallet is connected on the selected chain and the factory is deployed there. */
  canSign: boolean;
}

const FarmContext = createContext<FarmContextValue | null>(null);

export function FarmProvider({ children }: { children: ReactNode }) {
  const { address, chainId, isConnected } = useConnection();
  const [storedChain, setStoredChain] = useLocalStorage(CHAIN_PREFERENCE_KEY);
  const config = getChainConfig(Number(storedChain)) ?? defaultChainConfig;
  const value = useMemo<FarmContextValue>(
    () => ({
      config,
      pickChain: (id) => setStoredChain(chainConfigs.some((c) => c.id === id) ? String(id) : null),
      account: isConnected ? address : undefined,
      walletChainId: chainId,
      canSign: Boolean(config.factory) && isConnected && chainId === config.id,
    }),
    [config, setStoredChain, isConnected, address, chainId],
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
  /** "factory": found in the owner's VaultCreated scan. "local": added in this browser and checked on-chain. */
  source: "factory" | "local";
}

/** The owner's fields: VaultCreated scan results first, then vaults remembered in this browser. */
export function useFarmVaults() {
  const { config, account } = useFarm();
  const owned = useOwnedVaults(config, account);
  const watched = useWatchedVaults(config.id, account);
  const client = usePublicClient({ chainId: config.id });
  const vaults = new Map<string, FarmVault>();
  for (const v of owned.isSuccess ? owned.data.items : []) {
    vaults.set(v.vault.toLowerCase(), { vault: v.vault, source: "factory" });
  }
  const remembered = account && config.factory
    ? watched.vaults.filter((vault) => !vaults.has(vault.toLowerCase()))
    : [];
  const checks = useQueries({
    queries: remembered.map((vault) => ({
      queryKey: ["rememberedVaultOwner", config.id, config.factory, vault, account],
      enabled: Boolean(client) && !owned.isFetching,
      queryFn: async (): Promise<Address | null> => {
        if (!client || !account) return null;
        const origin = await verifyVaultOrigin(client, config, vault);
        if (origin.status !== "verified") return null;
        const owner = await client.readContract({ address: vault, abi: frogVaultAbi, functionName: "owner" });
        return owner.toLowerCase() === account.toLowerCase() ? vault : null;
      },
    })),
  });
  for (const check of checks) {
    if (check.isSuccess && check.data) vaults.set(check.data.toLowerCase(), { vault: check.data, source: "local" });
  }
  return { list: [...vaults.values()], owned, watched, checkingRemembered: checks.some((check) => check.isFetching) };
}

/** The vault in `?vault=`, else the owner's first field. */
export function useSelectedVault() {
  const params = useSearchParams();
  const { list, owned } = useFarmVaults();
  const raw = params.get("vault")?.trim();
  if (raw && isAddress(raw, { strict: false })) {
    const vault = getAddress(raw);
    const entry = list.find((v) => v.vault.toLowerCase() === vault.toLowerCase());
    return { vault, fromFactoryScan: entry?.source === "factory", explicit: true, discovery: owned };
  }
  const first = list[0];
  return { vault: first?.vault, fromFactoryScan: first?.source === "factory", explicit: false, discovery: owned };
}

/** Route with the selected vault in the query string. */
export function vaultHref(path: string, vault: Address | undefined): string {
  return vault ? `${path}?vault=${vault}` : path;
}
