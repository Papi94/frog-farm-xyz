"use client";

import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { isAddress, type Address } from "viem";
import type { StatusKind } from "@/components/ui";
import type { ChainConfig } from "@/config/chains";
import type { View } from "@/lib/auth/gated";
import {
  credentialsFor,
  sessionAddressFor,
  sessionMatchesPayload,
  sessionScopeFor,
  type WalletSessionState,
} from "@/lib/auth/session";
import { useSessionScope, useSessionScopes } from "@/lib/auth/useWalletSession";
import { same } from "@/lib/reports/envelopes";
import { readIndexerChainStatus } from "@/lib/reports/indexer";
import { object } from "@/lib/reports/json";
import proposalsSchema from "../../../../../schemas/indexer/proposals.v1.schema.json";
import {
  assertVaultScope,
  checkedResponse,
  NOT_AVAILABLE,
  NOT_CONFIGURED,
  readBoundedIndexerJson,
  useTabVisible,
  type IndexerConfig,
  type IndexerParser,
} from "./client";
import type { ProposalsPage, ProposalsPageProposal } from "./generated";

export type { ProposalsPage, ProposalsPageProposal } from "./generated";
export type ProposalStatus = ProposalsPageProposal["status"];
export type ProposalFilter = ProposalsPage["status"];

/** Poll cadence specified by schemas/indexer/proposals.v1.schema.json. */
export const PROPOSALS_POLL_MS = 15_000;
/** Threshold beyond which an unrefreshed visible inbox list is marked stale (3x poll cadence). */
export const PROPOSALS_STALE_MS = 45_000;
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const OWNER_VAULTS_MAX_BYTES = 256 * 1024;
const OWNER_VAULTS_POLL_MS = 60_000;
const MAX_PROPOSAL_LIMIT = 200;

export type ProposalsSnapshot =
  | {
      status: "available";
      data: ProposalsPage;
      etag?: string;
      requestKey: string;
      indexedBlock: number;
      /** Owner wallet address when fetched with credentials "include"; undefined for public omit-mode reads. */
      sessionAddress?: Address;
      view: View;
      fetchedAtMs: number;
    }
  | {
      status:
        | "not-configured"
        | "not-available"
        | "unknown-vault"
        | "sign-in-required"
        | "not-vault-owner"
        | "owner-check-unavailable";
      message: string;
    };

export interface ProposalStatusInfo {
  status: ProposalStatus;
  label: string;
  badgeKind: StatusKind;
  meaning: string;
  actionLabel: string;
}

const STATUS_RANK: Record<ProposalStatus, number> = {
  pending: 0,
  executed: 1,
  superseded: 2,
  expired: 3,
};

/** Maps each advisory indexer proposal status to its display label and plain-English meaning. */
export function describeProposalStatus(status: ProposalStatus): ProposalStatusInfo {
  switch (status) {
    case "pending":
      return {
        status,
        label: "Pending",
        badgeKind: "warning",
        meaning: "Waiting for your review. Open to verify the signature and check live vault state on-chain before signing.",
        actionLabel: "Review request",
      };
    case "executed":
      return {
        status,
        label: "Executed",
        badgeKind: "success",
        meaning: "An indexed on-chain vault change matched this request before its deadline.",
        actionLabel: "Inspect request",
      };
    case "superseded":
      return {
        status,
        label: "Superseded",
        badgeKind: "neutral",
        meaning: "A newer request of the same kind from this agent replaced this one while it was open.",
        actionLabel: "Inspect request",
      };
    case "expired":
      return {
        status,
        label: "Expired",
        badgeKind: "neutral",
        meaning: "Its deadline passed before it ran. Ask your agent for a fresh request if you still want this change.",
        actionLabel: "Inspect request",
      };
  }
}

/**
 * Sorts indexer-backed proposals for `/inbox`:
 * pending first, then executed, superseded, and expired; newest first within each status.
 */
export function sortProposalsForInbox(
  items: readonly ProposalsPageProposal[],
): ProposalsPageProposal[] {
  return [...items].sort((a, b) => {
    const rankDiff = STATUS_RANK[a.status] - STATUS_RANK[b.status];
    if (rankDiff !== 0) return rankDiff;
    const receivedDiff = BigInt(b.receivedAt) - BigInt(a.receivedAt);
    if (receivedDiff !== 0n) return receivedDiff > 0n ? 1 : -1;
    const issuedDiff = BigInt(b.issuedAt) - BigInt(a.issuedAt);
    if (issuedDiff !== 0n) return issuedDiff > 0n ? 1 : -1;
    const nonceDiff = BigInt(b.nonce) - BigInt(a.nonce);
    if (nonceDiff !== 0n) return nonceDiff > 0n ? 1 : -1;
    return a.id.localeCompare(b.id);
  });
}

/** Merges paginated proposal pages by unique proposal id while preserving the sorted inbox order. */
export function mergeProposalPages(
  pages: readonly ProposalsPage[],
): ProposalsPageProposal[] {
  const byId = new Map<string, ProposalsPageProposal>();
  for (const page of pages) {
    for (const item of page.items) {
      if (!byId.has(item.id)) byId.set(item.id, item);
    }
  }
  return sortProposalsForInbox([...byId.values()]);
}

export function proposalsParser(expectedStatus: ProposalFilter): IndexerParser<ProposalsPage> {
  return (value, scope) => {
    const data = checkedResponse<ProposalsPage>(proposalsSchema, value);
    assertVaultScope(data, scope);
    if (data.status !== expectedStatus) {
      throw new Error("The indexer returned proposals for a different status filter.");
    }
    const seen = new Set<string>();
    for (const item of data.items) {
      if (seen.has(item.id)) throw new Error("The indexer returned duplicate proposals.");
      seen.add(item.id);
      if (item.request.chainId !== scope.chainId) {
        throw new Error("The indexer returned a proposal request for a different chain.");
      }
      if (!same(item.request.proposal.vault, scope.vault)) {
        throw new Error("The indexer returned a proposal request for a different vault.");
      }
      if (
        !same(item.operator, item.request.proposal.operator) ||
        !same(item.proposer, item.request.proposal.proposer) ||
        item.kind !== item.request.proposal.kind ||
        item.nonce !== item.request.proposal.nonce ||
        item.issuedAt !== item.request.proposal.issuedAt ||
        item.expiresAt !== item.request.proposal.expiresAt
      ) {
        throw new Error("The indexer proposal metadata does not match the signed request.");
      }
      if (item.request.authorization) {
        if (item.request.authorization.chainId !== scope.chainId) {
          throw new Error("The indexer returned a reporter authorization for a different chain.");
        }
        if (!same(item.request.authorization.authorization.vault, scope.vault)) {
          throw new Error("The indexer returned a reporter authorization for a different vault.");
        }
      }
    }
    return data;
  };
}

export interface ProposalsQueryOptions {
  status?: ProposalFilter;
  limit?: number;
  cursor?: string;
}

function buildProposalsParams({ status = "pending", limit = 50, cursor }: ProposalsQueryOptions): URLSearchParams {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PROPOSAL_LIMIT) {
    throw new Error("Choose a valid proposals page limit.");
  }
  if (cursor !== undefined && !/^(0|[1-9][0-9]{0,9})(?![\s\S])/.test(cursor)) {
    throw new Error("Choose a valid proposals cursor.");
  }
  const params = new URLSearchParams({ status, limit: String(limit) });
  if (cursor !== undefined) params.set("cursor", cursor);
  return params;
}

/**
 * Reads `GET /v1/vaults/{vault}/proposals` with chain verification, scoped ETag/304 caching,
 * bounded streaming JSON parsing, strict `proposals.v1` schema validation, and explicit gated handling
 * for 401 `sign-in-required`, 403 `not-vault-owner`, and 503 `owner-check-unavailable`.
 */
export async function readVaultProposals(
  config: IndexerConfig,
  vault: Address,
  options: ProposalsQueryOptions,
  signal: AbortSignal,
  previous?: ProposalsSnapshot,
  nowMs = Date.now(),
): Promise<ProposalsSnapshot> {
  if (!config.indexerUrl) return { status: "not-configured", message: NOT_CONFIGURED };
  if (!isAddress(vault, { strict: false })) throw new Error("Choose a valid vault address.");
  const filter: ProposalFilter = options.status ?? "pending";
  const params = buildProposalsParams({ ...options, status: filter });
  const base = new URL(config.indexerUrl);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
  const chainStatus = await readIndexerChainStatus(base, config.id, deadline);
  const indexedBlock = chainStatus.indexedBlock;
  if (typeof indexedBlock !== "number" || !Number.isSafeInteger(indexedBlock) || indexedBlock < 0) {
    throw new Error("The indexer returned an invalid indexed block.");
  }

  const url = new URL(base);
  url.pathname = `${base.pathname.replace(/\/$/, "")}/v1/vaults/${vault.toLowerCase()}/proposals`;
  url.search = params.toString();

  const creds = credentialsFor(base);
  const scopeToken = sessionScopeFor(base);
  const sessionAddress = creds === "include" ? sessionAddressFor(base) : undefined;
  const requestKey = `${config.id}:${scopeToken}:${url.href}`;
  const cached = previous?.status === "available" && previous.requestKey === requestKey ? previous : undefined;

  const sendGet = (etag?: string) =>
    fetch(url, {
      method: "GET",
      signal: deadline,
      credentials: creds,
      cache: "no-cache",
      redirect: "error",
      referrerPolicy: "no-referrer",
      headers: { Accept: "application/json", ...(etag ? { "If-None-Match": etag } : {}) },
    });

  let response: Response;
  let sentETag = cached?.etag;
  try {
    response = await sendGet(sentETag);
  } catch (error) {
    if (!cached?.etag || !(error instanceof TypeError) || deadline.aborted) throw error;
    sentETag = undefined;
    response = await sendGet();
  }

  if (response.status === 304) {
    if (!cached || !sentETag) throw new Error("The indexer returned 304 without a matching cached response.");
    return { ...cached, indexedBlock, fetchedAtMs: nowMs };
  }

  if (response.status === 401) {
    const body = await readBoundedIndexerJson(response, 512).catch(() => undefined);
    deadline.throwIfAborted();
    if (!body || (object(body) && body.error === "sign-in-required")) {
      return { status: "sign-in-required", message: "Sign in to see requests." };
    }
    return { status: "sign-in-required", message: "Sign in to see requests." };
  }

  if (response.status === 403) {
    await readBoundedIndexerJson(response, 512).catch(() => undefined);
    deadline.throwIfAborted();
    return { status: "not-vault-owner", message: "Sign in with the vault owner wallet to see requests." };
  }

  if (response.status === 503) {
    const body = await readBoundedIndexerJson(response, 512).catch(() => undefined);
    deadline.throwIfAborted();
    if (object(body) && body.error === "owner-check-unavailable") {
      return { status: "owner-check-unavailable", message: "The indexer could not verify vault ownership right now." };
    }
    throw new Error("The indexer read failed with HTTP 503.");
  }

  if (response.status === 404) {
    const body = await readBoundedIndexerJson(response, 512).catch(() => undefined);
    deadline.throwIfAborted();
    return object(body) && body.error === "unknown-vault"
      ? { status: "unknown-vault", message: "The indexer has not found this vault yet." }
      : { status: "not-available", message: NOT_AVAILABLE };
  }

  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`The indexer read failed with HTTP ${response.status}.`);
  }

  const body = await readBoundedIndexerJson(response, MAX_RESPONSE_BYTES);
  const data = proposalsParser(filter)(body, { chainId: config.id, vault });
  const rawView = response.headers.get("x-frogfarm-view");
  const view: View = rawView === "owner" || rawView === "public" ? rawView : "ungated";
  const etag = response.headers.get("etag") ?? undefined;
  return {
    status: "available",
    data,
    requestKey,
    indexedBlock,
    sessionAddress,
    view,
    fetchedAtMs: nowMs,
    etag: etag && /^(?:W\/)?"[\x21\x23-\x7e]{1,128}"$/.test(etag) ? etag : undefined,
  };
}

/**
 * Advisory vault discovery from `GET /v1/owners/{owner}/vaults` on one chain's indexer.
 * Used only to locate the connected owner's vaults across indexed chains for the Requests badge;
 * every proposal review still verifies vault origin and ownership directly on-chain.
 */
export async function readOwnerIndexedVaults(
  config: IndexerConfig,
  owner: Address,
  signal: AbortSignal,
): Promise<Address[]> {
  if (!config.indexerUrl || !isAddress(owner, { strict: false })) return [];
  const base = new URL(config.indexerUrl);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
  await readIndexerChainStatus(base, config.id, deadline);
  const url = new URL(base);
  url.pathname = `${base.pathname.replace(/\/$/, "")}/v1/owners/${owner.toLowerCase()}/vaults`;
  url.search = "limit=200";
  const response = await fetch(url, {
    method: "GET",
    signal: deadline,
    credentials: "omit",
    cache: "no-cache",
    redirect: "error",
    referrerPolicy: "no-referrer",
    headers: { Accept: "application/json" },
  });
  if (response.status === 404) {
    void response.body?.cancel().catch(() => undefined);
    return [];
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`Owner vault lookup failed with HTTP ${response.status}.`);
  }
  const body = await readBoundedIndexerJson(response, OWNER_VAULTS_MAX_BYTES);
  if (!object(body) || !Array.isArray(body.items)) {
    throw new Error("The indexer returned an invalid owner vault list.");
  }
  const found: Address[] = [];
  const seen = new Set<string>();
  for (const item of body.items) {
    if (!object(item) || typeof item.address !== "string" || typeof item.owner !== "string") continue;
    if (!isAddress(item.address, { strict: false })) continue;
    if (!same(item.owner, owner)) continue;
    const lower = item.address.toLowerCase() as Address;
    if (!seen.has(lower)) {
      seen.add(lower);
      found.push(lower);
    }
  }
  return found;
}

/**
 * Polling interval for proposals reads:
 * - Never polls when the tab is hidden or no indexer URL is configured.
 * - Does not poll while gated behind 401/403 (sign-in changes sessionScope and refetches immediately).
 * - Polls every 15 s while visible for readable, unavailable, unknown-vault, or temporary owner-check states.
 */
export function proposalsRefetchInterval(
  visible: boolean,
  indexerUrl: string | undefined,
  snapshot: ProposalsSnapshot | undefined,
): number | false {
  if (!visible || !indexerUrl) return false;
  if (
    snapshot?.status === "not-configured" ||
    snapshot?.status === "sign-in-required" ||
    snapshot?.status === "not-vault-owner"
  ) {
    return false;
  }
  return PROPOSALS_POLL_MS;
}

export interface VaultPendingInput {
  chainId: number;
  chainName: string;
  vault: Address;
  snapshot?: ProposalsSnapshot;
  isError?: boolean;
}

export type RequestsBadgeSummary =
  | { kind: "none" }
  | {
      kind: "count";
      count: number;
      truncated: boolean;
      label: string;
      byChain: ReadonlyArray<{ chainId: number; chainName: string; count: number; vault: Address }>;
    }
  | {
      kind: "sign-in-required";
      reason: "sign-in-required" | "not-vault-owner";
      label: "Sign in to see requests";
      gatedVaults: ReadonlyArray<{ chainId: number; chainName: string; vault: Address }>;
    };

/**
 * Aggregates pending proposal counts across all of the connected owner's vaults across chains.
 * Never returns a fake count when any vault's proposals route returns 401 `sign-in-required` or 403 `not-vault-owner`.
 */
export function summarizePendingRequests(
  entries: readonly VaultPendingInput[],
): RequestsBadgeSummary {
  const gatedVaults: Array<{ chainId: number; chainName: string; vault: Address }> = [];
  let hasSignInRequired = false;
  let total = 0;
  let truncated = false;
  const byChainMap = new Map<number, { chainId: number; chainName: string; count: number; vault: Address }>();

  for (const entry of entries) {
    const snap = entry.snapshot;
    if (!snap) continue;
    if (snap.status === "sign-in-required" || snap.status === "not-vault-owner") {
      if (snap.status === "sign-in-required") hasSignInRequired = true;
      gatedVaults.push({ chainId: entry.chainId, chainName: entry.chainName, vault: entry.vault });
      continue;
    }
    if (snap.status === "available") {
      const count = snap.data.items.length;
      total += count;
      if (snap.data.nextCursor !== null) truncated = true;
      if (count > 0) {
        const existing = byChainMap.get(entry.chainId);
        if (existing) {
          existing.count += count;
        } else {
          byChainMap.set(entry.chainId, {
            chainId: entry.chainId,
            chainName: entry.chainName,
            count,
            vault: entry.vault,
          });
        }
      }
    }
  }

  if (gatedVaults.length > 0) {
    return {
      kind: "sign-in-required",
      reason: hasSignInRequired ? "sign-in-required" : "not-vault-owner",
      label: "Sign in to see requests",
      gatedVaults,
    };
  }

  if (total > 0) {
    return {
      kind: "count",
      count: total,
      truncated,
      label: truncated ? `${total}+` : String(total),
      byChain: [...byChainMap.values()],
    };
  }

  return { kind: "none" };
}

/** Whether a previously fetched proposals snapshot should be flagged as stale. */
export function isProposalsSnapshotStale(
  fetchedAtMs: number | undefined,
  nowMs: number,
  refreshFailed: boolean,
  isFetching: boolean,
): boolean {
  if (refreshFailed) return true;
  if (fetchedAtMs === undefined || isFetching) return false;
  return nowMs - fetchedAtMs > PROPOSALS_STALE_MS;
}

/**
 * Live indexer-backed proposals hook for one vault on `/inbox` (`status=all`),
 * polling every 15 s only while the tab is visible, with ETag/304, pagination, stale detection,
 * and immediate cache purge on wallet sign-out / account switch via `["owner-gated", "proposals", ...]`.
 */
export function useVaultProposals(
  config: IndexerConfig,
  vault: Address | undefined,
  walletSession?: WalletSessionState,
  limit = 50,
) {
  const queryClient = useQueryClient();
  const visible = useTabVisible();
  const sessionScope = useSessionScope(config.indexerUrl);
  const [clockMs, setClockMs] = useState(0);
  const [extraPagesState, setExtraPagesState] = useState<{
    scopeKey: string;
    pages: ProposalsPage[];
    loadingMore: boolean;
    loadMoreError?: string;
  }>({ scopeKey: "", pages: [], loadingMore: false });

  const scopeKey = `${config.id}:${config.indexerUrl ?? ""}:${vault?.toLowerCase() ?? ""}:${sessionScope}:${limit}`;
  const queryKey = useMemo(
    () => ["owner-gated", "proposals", "all", config.id, config.indexerUrl, vault?.toLowerCase(), limit, sessionScope] as const,
    [config.id, config.indexerUrl, vault, limit, sessionScope],
  );

  const query = useQuery<ProposalsSnapshot>({
    queryKey,
    enabled: Boolean(vault && visible && config.indexerUrl),
    retry: false,
    queryFn: ({ signal }) =>
      readVaultProposals(
        config,
        vault!,
        { status: "all", limit },
        signal,
        queryClient.getQueryData<ProposalsSnapshot>(queryKey),
      ),
    refetchInterval: (current) => proposalsRefetchInterval(visible, config.indexerUrl, current.state.data),
    refetchIntervalInBackground: false,
  });

  useEffect(() => {
    if (!visible || !vault || !config.indexerUrl) return;
    const timer = window.setInterval(() => setClockMs(Date.now()), PROPOSALS_POLL_MS);
    return () => window.clearInterval(timer);
  }, [visible, vault, config.indexerUrl]);

  const rawSnapshot = query.data;
  const sessionAllowed =
    rawSnapshot?.status !== "available" || sessionMatchesPayload(rawSnapshot.sessionAddress, walletSession);
  const snapshot = sessionAllowed ? rawSnapshot : undefined;
  const firstPage = snapshot?.status === "available" ? snapshot.data : undefined;
  const activeExtra = extraPagesState.scopeKey === scopeKey ? extraPagesState : undefined;

  const pages = useMemo(() => {
    if (!firstPage) return [];
    return activeExtra ? [firstPage, ...activeExtra.pages] : [firstPage];
  }, [firstPage, activeExtra]);

  const items = useMemo(() => mergeProposalPages(pages), [pages]);
  const lastCursor = pages.length > 0 ? pages[pages.length - 1]!.nextCursor : null;
  const fetchedAtMs = snapshot?.status === "available" ? snapshot.fetchedAtMs : undefined;
  const effectiveNow = Math.max(clockMs, fetchedAtMs ?? 0);
  const stale =
    snapshot?.status === "available" &&
    isProposalsSnapshotStale(fetchedAtMs, effectiveNow, query.isError, query.isFetching);

  const loadMore = useCallback(async () => {
    if (!vault || !config.indexerUrl || !lastCursor) return;
    setExtraPagesState((prev) => ({
      scopeKey,
      pages: prev.scopeKey === scopeKey ? prev.pages : [],
      loadingMore: true,
      loadMoreError: undefined,
    }));
    try {
      const controller = new AbortController();
      const next = await readVaultProposals(
        config,
        vault,
        { status: "all", limit, cursor: lastCursor },
        controller.signal,
      );
      if (next.status !== "available") {
        setExtraPagesState((prev) => ({
          scopeKey,
          pages: prev.scopeKey === scopeKey ? prev.pages : [],
          loadingMore: false,
          loadMoreError: next.message,
        }));
        return;
      }
      setExtraPagesState((prev) => ({
        scopeKey,
        pages: [...(prev.scopeKey === scopeKey ? prev.pages : []), next.data],
        loadingMore: false,
        loadMoreError: undefined,
      }));
    } catch (error) {
      setExtraPagesState((prev) => ({
        scopeKey,
        pages: prev.scopeKey === scopeKey ? prev.pages : [],
        loadingMore: false,
        loadMoreError: error instanceof Error ? error.message : "Could not load older requests.",
      }));
    }
  }, [config, vault, lastCursor, limit, scopeKey]);

  const refresh = useCallback(() => {
    setExtraPagesState({ scopeKey, pages: [], loadingMore: false });
    return query.refetch();
  }, [query, scopeKey]);

  return {
    snapshot,
    items,
    indexedBlock: snapshot?.status === "available" ? snapshot.indexedBlock : undefined,
    fetchedAtMs,
    stale,
    staleError: stale && query.error instanceof Error ? query.error.message : undefined,
    hasMore: lastCursor !== null,
    loadingMore: activeExtra?.loadingMore ?? false,
    loadMoreError: activeExtra?.loadMoreError,
    loadMore,
    refresh,
    isLoading: Boolean(vault && config.indexerUrl) && !snapshot && (query.isPending || query.isFetching),
    isFetching: query.isFetching,
    isError: query.isError,
    error: query.error,
  };
}

/**
 * Polls `GET /v1/vaults/{v}/proposals?status=pending` across all of the connected owner's vaults
 * on every chain that has a configured indexer URL, pausing whenever the browser tab is hidden.
 */
export function useOwnerPendingRequests(
  chains: readonly ChainConfig[],
  activeChainId: number,
  activeChainVaults: readonly Address[],
  account: Address | undefined,
  activeWalletSession?: WalletSessionState,
): {
  summary: RequestsBadgeSummary;
  targets: ReadonlyArray<{ chain: ChainConfig; vault: Address }>;
  isFetching: boolean;
} {
  const queryClient = useQueryClient();
  const visible = useTabVisible();
  const indexedChains = useMemo(() => chains.filter((c) => Boolean(c.indexerUrl)), [chains]);
  const sessionScopesKey = useSessionScopes(indexedChains.map((c) => c.indexerUrl));

  const ownerVaultQueries = useQueries({
    queries: indexedChains.map((chain) => ({
      queryKey: ["owner-indexed-vaults", chain.id, chain.indexerUrl, account?.toLowerCase()] as const,
      enabled: Boolean(account && visible && chain.indexerUrl),
      retry: false,
      staleTime: 30_000,
      refetchInterval: visible && account ? OWNER_VAULTS_POLL_MS : false,
      refetchIntervalInBackground: false,
      queryFn: ({ signal }: { signal: AbortSignal }) => readOwnerIndexedVaults(chain, account!, signal),
    })),
  });

  const targets = useMemo(() => {
    if (!account) return [];
    const byKey = new Map<string, { chain: ChainConfig; vault: Address }>();
    const activeChain = indexedChains.find((c) => c.id === activeChainId);
    if (activeChain) {
      for (const vault of activeChainVaults) {
        const lower = vault.toLowerCase() as Address;
        byKey.set(`${activeChain.id}:${lower}`, { chain: activeChain, vault: lower });
      }
    }
    indexedChains.forEach((chain, idx) => {
      const vaults = ownerVaultQueries[idx]?.data ?? [];
      for (const vault of vaults) {
        const lower = vault.toLowerCase() as Address;
        byKey.set(`${chain.id}:${lower}`, { chain, vault: lower });
      }
    });
    return [...byKey.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, target]) => target);
  }, [account, indexedChains, activeChainId, activeChainVaults, ownerVaultQueries]);

  const pendingQueries = useQueries({
    queries: targets.map(({ chain, vault }) => {
      const scope = sessionScopeFor(chain.indexerUrl);
      const queryKey = [
        "owner-gated",
        "proposals",
        "pending",
        chain.id,
        chain.indexerUrl,
        vault.toLowerCase(),
        scope,
      ] as const;
      return {
        queryKey,
        enabled: Boolean(account && visible && chain.indexerUrl),
        retry: false,
        refetchInterval: (current: { state: { data?: ProposalsSnapshot } }) =>
          proposalsRefetchInterval(visible, chain.indexerUrl, current.state.data),
        refetchIntervalInBackground: false,
        queryFn: ({ signal }: { signal: AbortSignal }) =>
          readVaultProposals(
            chain,
            vault,
            { status: "pending", limit: MAX_PROPOSAL_LIMIT },
            signal,
            queryClient.getQueryData<ProposalsSnapshot>(queryKey),
          ),
      };
    }),
  });

  const summary = useMemo(() => {
    void sessionScopesKey;
    if (!account || targets.length === 0) return { kind: "none" } as const;
    const entries: VaultPendingInput[] = targets.map(({ chain, vault }, idx) => {
      const q = pendingQueries[idx];
      const raw = q?.data;
      const matchesSession =
        raw?.status !== "available" ||
        chain.id !== activeChainId ||
        sessionMatchesPayload(raw.sessionAddress, activeWalletSession);
      return {
        chainId: chain.id,
        chainName: chain.name,
        vault,
        snapshot: matchesSession ? raw : undefined,
        isError: q?.isError,
      };
    });
    return summarizePendingRequests(entries);
  }, [account, targets, pendingQueries, activeChainId, activeWalletSession, sessionScopesKey]);

  return {
    summary,
    targets,
    isFetching: pendingQueries.some((q) => q.isFetching),
  };
}
