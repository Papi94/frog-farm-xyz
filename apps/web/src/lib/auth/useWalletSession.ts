"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { useConnection, useSignMessage } from "wagmi";
import type { ChainConfig } from "@/config/chains";
import { AuthError, authClient, type SessionInfo } from "./client";
import { cookieSupport, deriveSessionState, rememberSession, type WalletSessionState } from "./session";
import { siweMessageFor } from "./siwe";

const sessionKey = (chainId: number, indexerUrl?: string) => ["wallet-session", chainId, indexerUrl] as const;

// Queries whose answers can change with the session: report pages, vault indexer views, and owner-gated reads.
const gatedQueryKeys = [
  ["signed-reports"],
  ["owner-gated"],
  ["vault-indexer"],
  ["heartbeat-proofs"],
  ["activity-report-proofs"],
] as const;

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
    if (indexerUrl) rememberSession(indexerUrl, info);
    queryClient.setQueryData(sessionKey(config.id, indexerUrl), { enabled: true, info });
    await Promise.all(gatedQueryKeys.map((queryKey) => queryClient.invalidateQueries({ queryKey })));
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
      if (!client || !info?.signedIn) return;
      await settle(await client.logout(info.csrfToken, AbortSignal.timeout(10_000), everywhere));
    },
  });

  // Send the cookie only while the connected wallet is the signed-in one. Switching or disconnecting the wallet stops
  // owner reads at once and refetches what was shown, so one person's details never sit under another's wallet.
  const info = session.data?.info;
  const active = info?.signedIn && address && info.address.toLowerCase() === address.toLowerCase() ? info : undefined;
  const activeKey = active ? `${active.address}:${active.expiresAt}` : "";
  useEffect(() => {
    if (!indexerUrl) return;
    rememberSession(indexerUrl, active);
    for (const queryKey of gatedQueryKeys) void queryClient.invalidateQueries({ queryKey });
    // activeKey stands for active, which is a new object on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [indexerUrl, activeKey, queryClient]);

  const error = signInMutation.error ?? signOutMutation.error ?? session.error;
  const state = deriveSessionState({
    support,
    enabled: session.data?.enabled ?? true,
    connected: address,
    session: session.data?.info,
    loading: session.isLoading,
    pending: signInMutation.isPending || signOutMutation.isPending,
    error: error ? errorMessage(error) : undefined,
    // The read's own time: the query refetches every 5 minutes, so an expired session shows within that.
    now: session.dataUpdatedAt,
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
