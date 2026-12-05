"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { isAddress, type Address } from "viem";
import { schemaIssues, type SchemaNode } from "@/farmhands/settings/schemaRules";
import { credentialsFor, sessionAddressFor, sessionScopeFor } from "@/lib/auth/session";
import { useSessionScope } from "@/lib/auth/useWalletSession";
import authorizationRequestSchema from "../../../../../schemas/reports/envelopes/authorization-request.v1.schema.json";
import proposalRequestSchema from "../../../../../schemas/byo/proposal-request.v1.schema.json";
import reportRecord from "../../../../../schemas/reports/envelopes/report-record.v1.schema.json";
import { IndexerStatusUnavailableError, readIndexerChainStatus } from "../reports/indexer";
import { object, strictJson } from "../reports/json";

export type IndexerConfig = { id: number; indexerUrl?: string };
export type VaultScope = { chainId: number; vault: Address };
export type IndexerParser<T> = (value: unknown, scope: VaultScope) => T;
type Endpoint = "summary" | "heartbeat" | "activity" | "history" | "adapters";

export type IndexerSnapshot<T> = {
  status: "available";
  data: T;
  etag?: string;
  requestKey: string;
  indexedBlock: number;
  houseOperators?: readonly Address[];
  /** Owner wallet address when fetched with credentials "include"; undefined for public omit-mode reads. */
  sessionAddress?: Address;
} | { status: "not-configured" | "not-available" | "unknown-vault"; message: string };

export const NOT_AVAILABLE = "This indexer view is not available yet.";
export const NOT_CONFIGURED = "The indexer is not connected on this network.";
/** Temporary 404 retry cadence: endpoints returning not-available or unknown-vault retry while the tab is visible. */
export const INDEXER_UNAVAILABLE_RETRY_MS = 15_000;
const REQUEST_TIMEOUT = 8_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const references = {
  [reportRecord.$id]: reportRecord,
  [proposalRequestSchema.$id]: proposalRequestSchema,
  [authorizationRequestSchema.$id]: authorizationRequestSchema,
};

export function checkedResponse<T>(schema: SchemaNode, input: unknown): T {
  const [issue] = schemaIssues(schema, input, references);
  if (issue) throw new Error(`The indexer returned invalid data at ${issue.path}.`);
  return input as T;
}

export function assertVaultScope(value: VaultScope, scope: VaultScope): void {
  if (value.chainId !== scope.chainId) throw new Error("The indexer response is for a different chain.");
  if (value.vault.toLowerCase() !== scope.vault.toLowerCase()) throw new Error("The indexer response is for a different vault.");
}

export async function readBoundedIndexerJson(response: Response, cap: number): Promise<unknown> {
  if (!response.body || Number(response.headers.get("content-length")) > cap ||
      !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error("The indexer did not return a bounded JSON response.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return strictJson(text + decoder.decode());
      bytes += value.byteLength;
      if (bytes > cap) throw new Error("The indexer response exceeded the size limit.");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

export async function readVaultIndexer<T>(config: IndexerConfig, vault: Address, endpoint: Endpoint, params: URLSearchParams,
  parse: IndexerParser<T>, signal: AbortSignal, previous?: IndexerSnapshot<T>): Promise<IndexerSnapshot<T>> {
  if (!config.indexerUrl) return { status: "not-configured", message: NOT_CONFIGURED };
  if (!isAddress(vault, { strict: false })) throw new Error("Choose a valid vault address.");
  const base = new URL(config.indexerUrl);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT)]);
  const status = await readIndexerChainStatus(base, config.id, deadline).catch((error: unknown) => {
    if (error instanceof IndexerStatusUnavailableError) return undefined;
    throw error;
  });
  if (!status) return { status: "not-available", message: NOT_AVAILABLE };
  const { indexedBlock, houseOperators } = status;
  if (typeof indexedBlock !== "number" || !Number.isSafeInteger(indexedBlock) || indexedBlock < 0) throw new Error("The indexer returned an invalid indexed block.");
  const url = new URL(base);
  url.pathname = `${base.pathname.replace(/\/$/, "")}/v1/vaults/${vault.toLowerCase()}/${endpoint}`;
  url.search = params.toString();
  const creds = credentialsFor(base);
  const scopeToken = sessionScopeFor(base);
  const sessionAddress = creds === "include" ? sessionAddressFor(base) : undefined;
  const requestKey = `${config.id}:${scopeToken}:${url.href}`;
  const cached = previous?.status === "available" && previous.requestKey === requestKey ? previous : undefined;
  const get = (etag?: string) => fetch(url, { method: "GET", signal: deadline,
    credentials: creds, cache: "no-cache", redirect: "error", referrerPolicy: "no-referrer",
    headers: { Accept: "application/json", ...(etag ? { "If-None-Match": etag } : {}) } });
  let response: Response;
  let sentETag = cached?.etag;
  try {
    response = await get(sentETag);
  } catch (error) {
    // A cross-origin server may expose ETag without allowing If-None-Match in its preflight.
    if (!cached?.etag || !(error instanceof TypeError) || deadline.aborted) throw error;
    sentETag = undefined;
    response = await get();
  }
  if (response.status === 304) {
    if (!cached || !sentETag) throw new Error("The indexer returned 304 without a matching cached response.");
    if (cached.indexedBlock === indexedBlock && cached.houseOperators?.join(",") === houseOperators?.join(",")) return cached;
    return { ...cached, indexedBlock, houseOperators };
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
  const data = parse(body, { chainId: config.id, vault });
  const etag = response.headers.get("etag") ?? undefined;
  return { status: "available", data, requestKey, indexedBlock, houseOperators, sessionAddress,
    etag: etag && /^(?:W\/)?"[\x21\x23-\x7e]{1,128}"$/.test(etag) ? etag : undefined };
}

function subscribeVisibility(callback: () => void) {
  document.addEventListener("visibilitychange", callback);
  return () => document.removeEventListener("visibilitychange", callback);
}

export function useTabVisible() {
  return useSyncExternalStore(subscribeVisibility, () => document.visibilityState !== "hidden", () => true);
}

export function indexerRefetchInterval<T>(
  visible: boolean,
  indexerUrl: string | undefined,
  snapshot: IndexerSnapshot<T> | undefined,
  poll?: () => number,
): number | false {
  if (!visible || !indexerUrl) return false;
  if (snapshot && (snapshot.status === "not-available" || snapshot.status === "unknown-vault")) {
    return INDEXER_UNAVAILABLE_RETRY_MS;
  }
  return poll ? poll() : false;
}

export function useIndexerView<T>(config: IndexerConfig, vault: Address | undefined, endpoint: Endpoint, params: URLSearchParams,
  parse: IndexerParser<T>, poll?: () => number) {
  const cache = useQueryClient();
  const visible = useTabVisible();
  const sessionScope = useSessionScope(config.indexerUrl);
  const queryKey = ["vault-indexer", endpoint, config.id, config.indexerUrl, vault?.toLowerCase(), params.toString(), sessionScope] as const;
  const query = useQuery({ queryKey, enabled: Boolean(vault && visible),
    queryFn: ({ signal }) => readVaultIndexer(config, vault!, endpoint, params, parse, signal,
      cache.getQueryData<IndexerSnapshot<T>>(queryKey)),
    retry: false,
    refetchInterval: (current) => indexerRefetchInterval(visible, config.indexerUrl, current.state.data, poll),
    refetchIntervalInBackground: false,
  });
  return { ...query, data: query.isError || query.data?.status !== "available" ? undefined : query.data.data,
    indexedBlock: query.data?.status === "available" ? query.data.indexedBlock : undefined,
    houseOperators: query.data?.status === "available" ? query.data.houseOperators : undefined,
    sessionAddress: query.isError || query.data?.status !== "available" ? undefined : query.data.sessionAddress,
    availability: query.data?.status, unavailableMessage: query.data && query.data.status !== "available" ? query.data.message : undefined };
}
