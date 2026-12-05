"use client";

import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Address } from "viem";
import { useConnection, useSignMessage } from "wagmi";
import type { ChainConfig } from "@/config/chains";
import { AuthError, authClient, type SessionInfo, type SignedIn } from "./client";
import {
  cookieSupport,
  deriveSessionState,
  rememberSession,
  sessionScopeFor,
  subscribeSessionStore,
  type WalletSessionState,
} from "./session";
import { siweMessageFor } from "./siwe";

const sessionKey = (chainId: number, indexerUrl?: string) => ["wallet-session", chainId, indexerUrl] as const;

/**
 * Exact query key prefixes whose answers can change with the wallet sign-in session:
 * - ["signed-reports"] -> lib/reports/useReports.ts
 * - ["owner-gated"] -> owner-gated indexer reads
 * - ["vault-indexer"] -> lib/indexer/client.ts (summary, heartbeat, activity, history) and lib/indexer/fills.ts
 * - ["heartbeat-proofs"] -> lib/indexer/heartbeat.ts
 * - ["vault-activity-proofs"] -> screens/VaultScreen.tsx
 */
export const GATED_QUERY_KEYS = [
  ["signed-reports"],
  ["owner-gated"],
  ["vault-indexer"],
  ["heartbeat-proofs"],
  ["vault-activity-proofs"],
] as const;

const MAX_TIMEOUT_MS = 2_147_483_647;

/** Returns the live session only when it matches the connected wallet and has not expired. */
export function activeSessionForWallet(
  info: SessionInfo | undefined,
  connected: Address | undefined,
  nowMs: number,
): SignedIn | undefined {
  if (!info?.signedIn || !connected) return undefined;
  if (info.address.toLowerCase() !== connected.toLowerCase()) return undefined;
  if (Date.parse(info.expiresAt) <= nowMs) return undefined;
  return info;
}

/**
 * Cancels in-flight gated queries and removes all cached owner-gated responses from TanStack Query so private
 * details disappear immediately on sign-out, "Sign out everywhere", wallet switch, disconnect, or expiry,
 * even while refetches are pending or offline.
 */
export async function clearGatedQueries(queryClient: QueryClient): Promise<void> {
  await Promise.all(
    GATED_QUERY_KEYS.map((queryKey) => queryClient.cancelQueries({ queryKey })),
  );
  for (const queryKey of GATED_QUERY_KEYS) {
    queryClient.removeQueries({ queryKey });
  }
  await Promise.all(
    GATED_QUERY_KEYS.map((queryKey) =>
      queryClient.refetchQueries({ queryKey, type: "active" }, { cancelRefetch: false }),
    ),
  );
}

/** Reactive session scope key ("omit" or "include:<address>") for scoping indexer/report query keys. */
export function useSessionScope(indexerUrl: string | undefined): string {
  return useSyncExternalStore(
    subscribeSessionStore,
    () => sessionScopeFor(indexerUrl),
    () => "omit",
  );
}

/** Reactive combined session scope key across multiple chain indexer URLs. */
export function useSessionScopes(indexerUrls: readonly (string | undefined)[]): string {
  const key = indexerUrls.map((url) => url ?? "").join("|");
  return useSyncExternalStore(
    subscribeSessionStore,
    () =>
      key
        .split("|")
        .map((url) => sessionScopeFor(url || undefined))
        .join("|"),
    () =>
      key
        .split("|")
        .map(() => "omit")
        .join("|"),
  );
}

/**
 * "Sign in with your wallet" for one chain's indexer: the session state, signIn (nonce, EIP-4361 message, wallet
 * signature, verify), and signOut. Signing costs no gas and sends no transaction. The UI renders the state; this hook
 * has no markup.
 */
export function useWalletSession(config: ChainConfig): {
  state: WalletSessionState;
  signIn: () => Promise<void>;
  signOut: (everywhere?: boolean) => Promise<void>;
} {
  const queryClient = useQueryClient();
  const { address } = useConnection();
  const { mutateAsync: signMessage } = useSignMessage();
  const indexerUrl = config.indexerUrl;
  const appOrigin = typeof window === "undefined" ? "" : window.location.origin;
  const support = appOrigin ? cookieSupport(appOrigin, indexerUrl) : "no-indexer";
  const client = useMemo(() => (indexerUrl ? authClient(new URL(indexerUrl), config.id) : undefined), [indexerUrl, config.id]);
  const [expiryTick, setExpiryTick] = useState(0);

  const session = useQuery({
    queryKey: sessionKey(config.id, indexerUrl),
    enabled: support === "ok" && Boolean(client),
    retry: false,
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
    refetchOnWindowFocus: true,
    queryFn: async ({ signal }) => {
      try {
        return { enabled: true, info: await client!.session(signal) };
      } catch (error) {
        if (error instanceof AuthError && error.code === "not-found") return { enabled: false, info: undefined };
        throw error;
      }
    },
  });

  const settle = async (info: SessionInfo) => {
    const nextActive = activeSessionForWallet(info, address, Date.now());
    if (indexerUrl) rememberSession(indexerUrl, nextActive);
    queryClient.setQueryData(sessionKey(config.id, indexerUrl), { enabled: true, info });
    await clearGatedQueries(queryClient);
  };

  const signInMutation = useMutation({
    mutationFn: async () => {
      if (!client || support !== "ok") throw new Error("Sign-in is not available on this site.");
      if (!address) throw new Error("Connect a wallet first.");
      const signal = AbortSignal.timeout(5 * 60_000);
      const grant = await client.nonce(signal);
      const message = siweMessageFor(appOrigin, address, grant);
      const signature = await signMessage({ account: address, message });
      const verified = await client.verify(message, signature, signal);
      // The cookie must come back on the next read; if it does not, the browser blocked it.
      const check = await client.session(signal);
      if (verified.signedIn && !check.signedIn) throw new Error("This browser blocked the sign-in cookie.");
      await settle(check);
    },
  });

  const signOutMutation = useMutation({
    mutationFn: async (everywhere: boolean) => {
      const info = session.data?.info;
      if (indexerUrl) rememberSession(indexerUrl, undefined);
      await clearGatedQueries(queryClient);
      if (!client || !info?.signedIn) return;
      await settle(await client.logout(info.csrfToken, AbortSignal.timeout(10_000), everywhere));
    },
  });

  // Send the cookie only while the connected wallet is the signed-in one and the session has not expired.
  // Switching, disconnecting, signing out, or expiring removes cached owner details at once so one person's
  // private payloads never remain visible under another wallet or after sign-out.
  const info = session.data?.info;
  // Re-evaluate expiry using both the query read timestamp and any expiry timer tick.
  const effectiveNow = Math.max(session.dataUpdatedAt, expiryTick);
  const active = activeSessionForWallet(info, address, effectiveNow);
  const activeKey = active ? `${active.address.toLowerCase()}:${active.expiresAt}` : "";
  const previousIdentityRef = useRef<{ indexerUrl: string | undefined; activeKey: string } | null>(null);

  useEffect(() => {
    if (!indexerUrl) return;
    rememberSession(indexerUrl, active);
    const prev = previousIdentityRef.current;
    previousIdentityRef.current = { indexerUrl, activeKey };
    if (prev && (prev.indexerUrl !== indexerUrl || prev.activeKey !== activeKey)) {
      void clearGatedQueries(queryClient);
    }
    // activeKey stands for active, which is a new object on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [indexerUrl, activeKey, queryClient]);

  useEffect(() => {
    if (!active || !indexerUrl) return;
    const remaining = Date.parse(active.expiresAt) - Date.now();
    const delay = remaining <= 0 ? 0 : Math.min(remaining + 50, MAX_TIMEOUT_MS);
    if (remaining <= 0) {
      rememberSession(indexerUrl, undefined);
      void clearGatedQueries(queryClient);
    }
    const timer = window.setTimeout(() => {
      const now = Date.now();
      if (Date.parse(active.expiresAt) <= now) {
        rememberSession(indexerUrl, undefined);
        void clearGatedQueries(queryClient);
      }
      setExpiryTick(now);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [active, indexerUrl, queryClient]);

  const error = signInMutation.error ?? signOutMutation.error ?? session.error;
  const state = deriveSessionState({
    support,
    enabled: session.data?.enabled ?? true,
    connected: address,
    session: session.data?.info,
    loading: session.isLoading,
    pending: signInMutation.isPending || signOutMutation.isPending,
    error: error ? errorMessage(error) : undefined,
    // Reflect both the latest session read and any exact expiry timer firing.
    now: effectiveNow,
  });
  return {
    state,
    signIn: async () => {
      signOutMutation.reset();
      await signInMutation.mutateAsync();
    },
    signOut: async (everywhere = false) => {
      signInMutation.reset();
      await signOutMutation.mutateAsync(everywhere);
    },
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof AuthError) return error.message;
  // A wallet rejection reads as cancelled, not as an error worth alarming about.
  if (error instanceof Error && /reject|denied|cancel/i.test(error.message)) return "Signing was cancelled.";
  return error instanceof Error ? error.message : "Sign-in failed.";
}
