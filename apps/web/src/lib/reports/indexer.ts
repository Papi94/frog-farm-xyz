import { isAddress, zeroAddress, type Address } from "viem";
import { isAuthorizationRequest } from "./envelopes";
import { credentialsFor } from "@/lib/auth/session";
import { exact, object, strictJson } from "./json";

const timeoutMs = 8000;
export const REPORTS_PAGE_SIZE = 20;
const maxPageBytes = 256 * 1024;
const maxAuthorizationBytes = 2048;
const maxStatusBytes = 2048;
const maxOffset = 1 << 30;

export type Missing = "unknown-vault" | "unknown-grant" | "no-authorization";
const requestErrors = {
  "bad-grant-id": "The indexer rejected the grant ID. Choose a valid grant.",
  "bad-address": "The indexer rejected the vault address. Check that it is a valid address.",
  "bad-limit": "The indexer rejected the page size. Reopen the report list to reset paging.",
  "bad-offset": "The indexer rejected the report offset. Reopen the report list to reset paging.",
} as const;
type RequestErrorCode = keyof typeof requestErrors;

export class IndexerBadRequestError extends Error {
  constructor(readonly code: RequestErrorCode) {
    super(requestErrors[code]);
  }
}

type ResponseBody = { body: unknown } | { missing: Missing };

async function read(base: URL, path: string, cap: number, signal: AbortSignal, allowMissingEndpoint = false): Promise<ResponseBody> {
  const url = new URL(base);
  const [pathname, search] = path.split("?");
  url.pathname = `${base.pathname.replace(/\/$/, "")}${pathname}`;
  url.search = search ?? "";
  const response = await fetch(url, {
    method: "GET", signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    // Cookies go only to an indexer this page is signed in to, so the owner sees withheld report payloads.
    credentials: credentialsFor(base), cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
    headers: { Accept: "application/json" },
  });
  if (allowMissingEndpoint && response.status === 404) {
    void response.body?.cancel().catch(() => undefined);
    return { missing: "unknown-vault" };
  }
  const recognizedErrorStatus = response.status === 400 || response.status === 404;
  const maxBytes = recognizedErrorStatus ? Math.min(512, cap) : cap;
  if ((!response.ok && !recognizedErrorStatus) || Number(response.headers.get("content-length")) > maxBytes ||
    !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "") || !response.body) {
    await response.body?.cancel();
    throw new Error("The indexer did not return a bounded JSON response.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let consumed = 0;
  let source = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      consumed += value.byteLength;
      if (consumed > maxBytes) throw new Error("The indexer response exceeded the size limit.");
      source += decoder.decode(value, { stream: true });
    }
    const body = strictJson(source + decoder.decode());
    if (response.ok) return { body };
    if (exact(body, ["error"])) {
      const code = body.error;
      if (response.status === 400 && typeof code === "string" && Object.hasOwn(requestErrors, code)) {
        throw new IndexerBadRequestError(code as RequestErrorCode);
      }
      if (response.status === 404 && (code === "unknown-vault" || code === "unknown-grant" || code === "no-authorization")) {
        return { missing: code };
      }
    }
    throw new Error("The indexer returned an unrecognized response.");
  } finally {
    await reader.cancel();
  }
}

/** Read a bounded public JSON resource. Missing or disabled features can fall back to chain reads. */
export async function readIndexerJson(base: URL, path: string, maxBytes: number, signal: AbortSignal,
  options?: { allowMissingEndpoint?: boolean }): Promise<unknown> {
  const response = await read(base, path, maxBytes, signal, options?.allowMissingEndpoint);
  return "body" in response ? response.body : undefined;
}

export class IndexerChainMismatchError extends Error {
  constructor(expected: number, actual: number) {
    super(`The configured indexer serves chain ${actual}. This vault is on chain ${expected}.`);
  }
}

export class IndexerStatusUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("The indexer returned an invalid chain status.", { cause });
  }
}

export async function readIndexerChainStatus(base: URL, expected: number, signal: AbortSignal) {
  const response = await read(base, "/v1/status", maxStatusBytes, signal, true).catch((error: unknown) => {
    signal.throwIfAborted();
    if (error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError")) throw error;
    throw new IndexerStatusUnavailableError(error);
  });
  if (!("body" in response) || !object(response.body)) throw new IndexerStatusUnavailableError();
  const keys = ["chainId", "factory", "startBlock", "indexedBlock", "vaults"];
  if (Object.hasOwn(response.body, "houseOperators")) keys.push("houseOperators");
  if (!exact(response.body, keys) || typeof response.body.chainId !== "number" || !Number.isSafeInteger(response.body.chainId) || response.body.chainId <= 0) {
    throw new IndexerStatusUnavailableError();
  }
  if (response.body.chainId !== expected) throw new IndexerChainMismatchError(expected, response.body.chainId);
  const { houseOperators: operators, chainId, factory, startBlock, indexedBlock, vaults } = response.body;
  const status = { chainId, factory, startBlock, indexedBlock, vaults };
  if (operators === undefined) return { ...status, houseOperators: undefined };
  if (!Array.isArray(operators) || operators.length > 32 || !operators.every((operator): operator is Address =>
    typeof operator === "string" && isAddress(operator, { strict: false }) && operator.toLowerCase() !== zeroAddress)) {
    throw new IndexerStatusUnavailableError();
  }
  const houseOperators = operators.map((operator) => operator.toLowerCase() as Address);
  if (new Set(houseOperators).size !== houseOperators.length) throw new IndexerStatusUnavailableError();
  return { ...status, houseOperators };
}

/** Confirm the chain before sending vault or grant identifiers to a configured endpoint. */
export async function checkIndexerChain(base: URL, expected: number, signal: AbortSignal): Promise<void> {
  await readIndexerChainStatus(base, expected, signal);
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maxOffset;
}

export type PageRequest = { offset: number; limit?: number };
export type ReportsPage = { items: unknown[]; total: number; nextOffset: number | null };
function parsePage(value: unknown, offset: number, limit: number): ReportsPage {
  if (!exact(value, ["items", "total", "nextOffset"]) || !integer(value.total) ||
    !Array.isArray(value.items) || value.items.length !== Math.max(0, Math.min(limit, value.total - offset))) {
    throw new Error("The indexer returned an invalid report page.");
  }
  const end = offset + value.items.length;
  const nextOffset = end < value.total ? end : null;
  if (value.nextOffset !== nextOffset) throw new Error("The indexer returned an invalid page offset.");
  return { items: value.items, total: value.total, nextOffset };
}

export function reportClient(base: URL, vault: Address, grantId: bigint) {
  const path = `/v1/vaults/${vault}/grants/${grantId}`;
  async function page(signal: AbortSignal, offset = 0, limit = REPORTS_PAGE_SIZE) {
    if (!integer(offset) || !integer(limit) || limit < 1 || limit > REPORTS_PAGE_SIZE) throw new Error("Invalid report page request.");
    const result = await read(base, `${path}/reports?offset=${offset}&limit=${limit}`, maxPageBytes, signal);
    if ("missing" in result) {
      if (result.missing === "no-authorization") throw new Error("The report page response was invalid.");
      return result;
    }
    return { page: parsePage(result.body, offset, limit), offset };
  }
  async function latest(signal: AbortSignal) {
    const first = await page(signal, 0, 1);
    if (!("page" in first)) return first;
    const offset = Math.max(0, first.page.total - REPORTS_PAGE_SIZE);
    if (first.page.total <= 1) return first;
    return page(signal, offset);
  }
  async function authorization(signal: AbortSignal) {
    const result = await read(base, `${path}/authorization`, maxAuthorizationBytes, signal);
    if ("missing" in result) return result;
    if (!isAuthorizationRequest(result.body)) throw new Error("The indexer returned a malformed reporter authorization.");
    return { authorization: result.body };
  }
  return { page, latest, authorization };
}
