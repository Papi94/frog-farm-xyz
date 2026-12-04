"use client";

import { useQueries } from "@tanstack/react-query";
import { useSearchParams } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from "react";
import { getAddress, isAddress, type Address } from "viem";
import { useConnection, usePublicClient } from "wagmi";
import { frogVaultAbi } from "@/abi";
import { verifyVaultOrigin } from "@/lib/chainReads";
import { CHAIN_PREFERENCE_KEY, chainConfigs, defaultChainConfig, getChainConfig, type ChainConfig } from "@/config/chains";
import { useLocalStorage, useOwnedVaults, useWatchedVaults } from "@/lib/hooks";
import { resolveSelectedVault, selectedVaultKey } from "@/lib/selectedVault";

export interface FarmContextValue {
  config: ChainConfig;
  pickChain: (chainId: number) => void;
  account?: Address;
  walletChainId?: number;
  /** A wallet is connected on the selected chain and the factory is deployed there. */
  canSign: boolean;
  /** Most recently selected vault on the current chain, persisted across screen navigation. */
  selectedVault?: Address;
  selectVault: (vault: Address | undefined) => void;
}

const FarmContext = createContext<FarmContextValue | null>(null);

export function FarmProvider({ children }: { children: ReactNode }) {
  const { address, chainId, isConnected } = useConnection();
  const [storedChain, setStoredChain] = useLocalStorage(CHAIN_PREFERENCE_KEY);
  const config = getChainConfig(Number(storedChain)) ?? defaultChainConfig;
  const [storedVault, setStoredVault] = useLocalStorage(selectedVaultKey(config.id));
  const selectedVault = storedVault && isAddress(storedVault, { strict: false }) ? getAddress(storedVault) : undefined;
  const selectVault = useCallback(
    (vault: Address | undefined) => {
      setStoredVault(vault ? getAddress(vault) : null);
    },
    [setStoredVault],
  );
  const value = useMemo<FarmContextValue>(
    () => ({
      config,
      pickChain: (id) => setStoredChain(chainConfigs.some((c) => c.id === id) ? String(id) : null),
      account: isConnected ? address : undefined,
      walletChainId: chainId,
      canSign: Boolean(config.factory) && isConnected && chainId === config.id,
      selectedVault,
      selectVault,
    }),
    [config, setStoredChain, isConnected, address, chainId, selectedVault, selectVault],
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

/** The vault in `?vault=`, else the remembered selected vault on this chain, else the owner's first vault. */
export function useSelectedVault() {
  const params = useSearchParams();
  const { selectedVault, selectVault } = useFarm();
  const { list, owned } = useFarmVaults();
  const raw = params.get("vault")?.trim();
  const resolved = resolveSelectedVault({ urlVault: raw, rememberedVault: selectedVault, list });
  useEffect(() => {
    if (resolved.explicit && resolved.vault && resolved.vault.toLowerCase() !== selectedVault?.toLowerCase()) {
      selectVault(resolved.vault);
    }
  }, [resolved.explicit, resolved.vault, selectedVault, selectVault]);
  return { ...resolved, discovery: owned };
}

/** Route with the selected vault in the query string. */
export function vaultHref(path: string, vault: Address | undefined): string {
  return vault ? `${path}?vault=${vault}` : path;
}
