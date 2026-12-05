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
import {
  fetchAllOperatorGrants,
  OperatorGrantScanLimitError,
  fetchGrant,
  fetchOwnedVaults,
  fetchVaultState,
  verifyVaultOrigin,
  type GrantView,
  type VaultOrigin,
  type VaultState,
} from "./chainReads";
import { legacyActivityEvidence, readActivityReceipts, settingsActivity, useActivity as useGroupedActivity } from "./indexer/activity";
import type { DepositAssetOption } from "./depositForm";
import { shortAddress } from "./format";
import { readIndexerJson } from "./reports/indexer";
import { object } from "./reports/json";
import { executeTx, wasSubmitted, type TxOutcome, type TxState } from "./tx";

export function useOwnedVaults(config: ChainConfig, owner: Address | undefined) {
  const client = usePublicClient({ chainId: config.id });
  return useQuery({
    queryKey: ["ownedVaults", config.id, config.factory?.toLowerCase(), owner?.toLowerCase()],
    enabled: Boolean(client && owner && config.factory),
    staleTime: 30_000,
    refetchOnReconnect: false,
    queryFn: () => fetchOwnedVaults(client!, config, owner!),
  });
}

export function useVaultState(config: ChainConfig, vault: Address | undefined, extraTokens: readonly Address[] = []) {
  const client = usePublicClient({ chainId: config.id });
  const extraKey = extraTokens.map((t) => t.toLowerCase()).sort().join(",");
  return useQuery({
    queryKey: ["vault", config.id, vault?.toLowerCase(), extraKey],
    enabled: Boolean(vault && client),
    staleTime: 30_000,
    refetchOnReconnect: false,
    queryFn: () => fetchVaultState(client!, config, vault!, extraTokens),
  });
}

/** useVaultState for several vaults at once, sharing its cache entries. */
export function useVaultStates(config: ChainConfig, vaults: readonly Address[]) {
  const client = usePublicClient({ chainId: config.id });
  return useQueries({
    queries: vaults.map((vault) => ({
      queryKey: ["vault", config.id, vault.toLowerCase(), ""],
      enabled: Boolean(client),
      staleTime: 30_000,
      refetchOnReconnect: false,
      queryFn: () => fetchVaultState(client!, config, vault),
    })),
  });
}

export function useActivity(config: ChainConfig, vault: Address | undefined) {
  const client = usePublicClient({ chainId: config.id });
  const activity = useGroupedActivity(config, vault);
  const settings = settingsActivity(activity.data?.items ?? []);
  const receipts = useQuery({
    queryKey: ["activity-settings-receipts", config.id, config.rpcUrl, vault, settings.map(({ txHash, block }) => [txHash, block])],
    enabled: Boolean(vault && client && settings.length), staleTime: 30_000,
    queryFn: ({ signal }) => readActivityReceipts(client!, vault!, settings, signal),
  });
  const block = BigInt(activity.indexedBlock ?? 0);
  const projected = activity.data && vault ? legacyActivityEvidence(activity.data, vault, receipts.isError ? undefined : receipts.data) : undefined;
  const blocks = activity.data?.items.flatMap((item) => "block" in item ? [BigInt(item.block)] : []) ?? [];
  const fromBlock = blocks.reduce((oldest, current) => current < oldest ? current : oldest, block);
  const toBlock = blocks.reduce((newest, current) => current > newest ? current : newest, block);
  const error = activity.error ?? (activity.unavailableMessage ? new Error(activity.unavailableMessage) : null);
  return { ...activity, data: projected ? { ...projected, fromBlock, toBlock, inboundTransfersPartial: activity.data?.nextCursor !== null } : undefined,
    error, isError: Boolean(error), isPending: activity.isPending || (receipts.isPending && receipts.isFetching),
    settingsReceiptsLoading: receipts.isPending && receipts.isFetching,
    isFetching: activity.isFetching || receipts.isFetching,
    refetch: async () => {
      const result = await activity.refetch();
      if (vault && client && settings.length) await receipts.refetch();
      return result;
    } };
}

const VAULT_HINT_MAX_BYTES = 2048;
const VAULT_HINT_TIMEOUT_MS = 2_500;

/**
 * Fetches an advisory vault creation block hint from GET /v1/vaults/{vault}.
 * The indexer response is never trusted on its own: verifyVaultOrigin verifies the VaultCreated log
 * directly on-chain at that exact block (1 eth_getLogs call) and falls back to a full bounded scan on mismatch.
 */
export async function readIndexerVaultCreatedBlock(
  config: Pick<ChainConfig, "indexerUrl">,
  vault: Address,
  signal?: AbortSignal,
): Promise<bigint | undefined> {
  if (!config.indexerUrl) return undefined;
  try {
    const base = new URL(config.indexerUrl);
    const timeout = AbortSignal.timeout(VAULT_HINT_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const body = await readIndexerJson(
      base,
      `/v1/vaults/${vault.toLowerCase()}`,
      VAULT_HINT_MAX_BYTES,
      combined,
      { allowMissingEndpoint: true },
    );
    if (!object(body)) return undefined;
    if (typeof body.address !== "string" || body.address.toLowerCase() !== vault.toLowerCase()) return undefined;
    if (typeof body.createdBlock !== "number" || !Number.isSafeInteger(body.createdBlock) || body.createdBlock < 0) {
      return undefined;
    }
    return BigInt(body.createdBlock);
  } catch {
    return undefined;
  }
}

/**
 * Whether the configured factory created this vault. Vaults found through the owner's VaultCreated scan are verified
 * by construction; any other address (added by hand, from localStorage, or from a URL) is checked here before the UI
 * offers owner actions. Uses the indexer's createdBlock as an untrusted hint verified in 1 on-chain eth_getLogs call.
 */
export function useVaultOrigin(config: ChainConfig, vault: Address | undefined, fromFactoryScan: boolean) {
  const client = usePublicClient({ chainId: config.id });
  const scanned: VaultOrigin | undefined =
    fromFactoryScan && config.factory
      ? { status: "verified", factory: config.factory, blockNumber: null, transactionHash: null }
      : undefined;
  return useQuery<VaultOrigin>({
    queryKey: ["origin", config.id, config.factory?.toLowerCase(), vault?.toLowerCase(), fromFactoryScan],
    enabled: Boolean(vault && (fromFactoryScan || client)),
    staleTime: Infinity,
    refetchOnReconnect: false,
    initialData: scanned,
    queryFn: async ({ signal }) => {
      if (scanned) return scanned;
      return verifyVaultOrigin(client!, config, vault!, {
        hintBlock: () => readIndexerVaultCreatedBlock(config, vault!, signal),
      });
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

/**
 * Ensures the one-hosted-Farmhand guard and Stop flow always see the COMPLETE set of hosted-operator grants
 * on a vault. When `state.omittedGrants === 0n`, reuses `state.grants` with zero extra RPC calls; when older
 * grants were omitted from the display window, scans within the RPC limit and holds if it cannot read the full set.
 */
export function useCompleteHostedGrants(
  config: ChainConfig,
  state: Pick<VaultState, "address" | "grants" | "nextGrantId" | "omittedGrants" | "nowSeconds"> | undefined,
): {
  complete: boolean;
  grants: GrantView[];
  nowSeconds: bigint;
  loading: boolean;
  error?: string;
  fetching: boolean;
  refetch: () => Promise<unknown>;
} {
  const client = usePublicClient({ chainId: config.id });
  const hosted = config.farmhandOperator;
  const needsFullScan = Boolean(state && hosted && state.omittedGrants > 0n);

  const query = useQuery({
    queryKey: [
      "completeHostedGrants",
      config.id,
      state?.address.toLowerCase(),
      hosted?.toLowerCase(),
      state?.nextGrantId.toString(),
    ],
    enabled: Boolean(needsFullScan && client && state && hosted),
    staleTime: 30_000,
    refetchOnReconnect: false,
    queryFn: () => fetchAllOperatorGrants(client!, state!.address, hosted!),
    retry: (failures, error) => !(error instanceof OperatorGrantScanLimitError) && failures < 3,
  });

  if (!state) {
    return {
      complete: false,
      grants: [],
      nowSeconds: 0n,
      loading: true,
      fetching: false,
      refetch: async () => undefined,
    };
  }

  if (!needsFullScan) {
    return {
      complete: true,
      grants: state.grants,
      nowSeconds: state.nowSeconds,
      loading: false,
      fetching: false,
      refetch: async () => undefined,
    };
  }

  if (query.data) {
    return {
      complete: true,
      grants: query.data.grants,
      nowSeconds: query.data.nowSeconds,
      loading: false,
      fetching: query.isFetching,
      refetch: () => query.refetch(),
    };
  }

  return {
    complete: false,
    grants: state.grants,
    nowSeconds: state.nowSeconds,
    loading: query.isPending,
    error: query.isError ? errorMessage(query.error) : undefined,
    fetching: query.isFetching,
    refetch: () => query.refetch(),
  };
}

/**
 * Reads a wallet's native gas balance on `config.id`, the selected network, never the chain the wallet happens to be on.
 * One cache key for the faucet zero-gas guard, the test funds modal, and the low-HBAR helper, so a refetch in one place
 * updates all of them. `pollWhileZero` re-reads every `pollWhileZero` ms while the balance is exactly zero.
 */
export function useNativeGasBalance(
  config: ChainConfig,
  account: Address | undefined,
  opts: { enabled?: boolean; pollWhileZero?: number } = {},
) {
  const client = usePublicClient({ chainId: config.id });
  const { enabled = true, pollWhileZero } = opts;
  return useQuery<bigint>({
    queryKey: ["walletNativeBalance", config.id, account?.toLowerCase() ?? "none"],
    enabled: Boolean(enabled && client && account),
    staleTime: 30_000,
    refetchOnReconnect: false,
    refetchInterval: pollWhileZero ? (query) => (query.state.data === 0n ? pollWhileZero : false) : false,
    queryFn: () => client!.getBalance({ address: account! }),
  });
}

/**
 * Reads the connected wallet's live ERC-20 balance for each token address on `config.id`, the selected network.
 * Result keys are always lowercase token addresses, whatever casing the caller passes in.
 */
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
    staleTime: 30_000,
    refetchOnReconnect: false,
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
