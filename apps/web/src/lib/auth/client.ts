import { getAddress, isAddress, type Address, type Hex } from "viem";
import { exact, strictJson } from "@/lib/reports/json";
import type { NonceGrant } from "./siwe";

/**
 * The indexer's sign-in endpoints (design.md, "Sign in with your wallet"). The session is an HttpOnly cookie the page
 * never sees; this client only learns whether it is signed in, as whom, until when, and the CSRF token logout needs.
 */
export const AUTH_HEADER = "X-Frogfarm-Auth";
export const CSRF_HEADER = "X-Frogfarm-CSRF";

const timeoutMs = 10_000;
const maxBytes = 2048;

export type SignedIn = { signedIn: true; chainId: number; address: Address; expiresAt: string; csrfToken: string };
export type SignedOut = { signedIn: false; chainId: number };
export type SessionInfo = SignedIn | SignedOut;

/** A refusal from the indexer, by its error code (rate-limited, bad-nonce, bad-signature, ...). */
export class AuthError extends Error {
  constructor(readonly code: string, readonly status: number, readonly retryAfterSeconds?: number) {
    super(messages[code] ?? `Sign-in failed (${code}).`);
  }
}

const messages: Record<string, string> = {
  "not-found": "This indexer does not offer sign-in.",
  "rate-limited": "Too many sign-in attempts. Wait a moment and try again.",
  "bad-nonce": "The sign-in request expired. Try again.",
  "bad-signature": "The signature does not match this wallet.",
  "signature-check-unavailable": "The network could not check this wallet's signature. Try again shortly.",
  "origin-not-allowed": "Sign-in is not available on this site.",
  "wrong-domain": "The message was for another site.",
  "wrong-chain": "The message was for another network.",
  expired: "The sign-in request expired. Try again.",
  busy: "Sign-in is busy. Try again shortly.",
};

async function call(base: URL, path: string, init: RequestInit, signal: AbortSignal): Promise<unknown> {
  const url = new URL(base);
  url.pathname = `${base.pathname.replace(/\/$/, "")}${path}`;
  url.search = "";
  const response = await fetch(url, {
    ...init,
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
  });
  const text = await response.text();
  if (text.length > maxBytes || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
    throw new AuthError("bad-response", response.status);
  }
  const body = strictJson(text);
  if (response.ok) return body;
  const code = exact(body, ["error"]) && typeof body.error === "string" ? body.error : "bad-response";
  const retry = Number(response.headers.get("retry-after"));
  throw new AuthError(code, response.status, Number.isFinite(retry) && retry > 0 ? retry : undefined);
}

const rfc3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export function parseNonce(value: unknown): NonceGrant {
  if (!exact(value, ["nonce", "chainId", "issuedAt", "expirationTime", "nonceExpiresAt", "statement"]) ||
    typeof value.nonce !== "string" || !/^[A-Za-z0-9]{8,64}$/.test(value.nonce) ||
    typeof value.chainId !== "number" || !Number.isSafeInteger(value.chainId) || value.chainId <= 0 ||
    typeof value.issuedAt !== "string" || !rfc3339.test(value.issuedAt) ||
    typeof value.expirationTime !== "string" || !rfc3339.test(value.expirationTime) ||
    typeof value.nonceExpiresAt !== "string" || !rfc3339.test(value.nonceExpiresAt) ||
    typeof value.statement !== "string" || value.statement.length > 200) {
    throw new AuthError("bad-response", 200);
  }
  return value as NonceGrant;
}

export function parseSession(value: unknown, chainId: number): SessionInfo {
  if (exact(value, ["signedIn", "chainId"]) && value.signedIn === false && value.chainId === chainId) {
    return { signedIn: false, chainId };
  }
  if (exact(value, ["signedIn", "chainId", "address", "expiresAt", "csrfToken"]) && value.signedIn === true &&
    value.chainId === chainId && typeof value.address === "string" && isAddress(value.address, { strict: false }) &&
    typeof value.expiresAt === "string" && rfc3339.test(value.expiresAt) &&
    typeof value.csrfToken === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(value.csrfToken)) {
    return { signedIn: true, chainId, address: getAddress(value.address), expiresAt: value.expiresAt, csrfToken: value.csrfToken };
  }
  throw new AuthError("bad-response", 200);
}

/** Sign-in calls against one chain's indexer. */
export function authClient(base: URL, chainId: number) {
  const post = (path: string, body: unknown, signal: AbortSignal, extra: Record<string, string> = {}) =>
    call(base, path, {
      method: "POST", credentials: "include", body: JSON.stringify(body),
      headers: { Accept: "application/json", "Content-Type": "application/json", [AUTH_HEADER]: "1", ...extra },
    }, signal);
  return {
    async nonce(signal: AbortSignal): Promise<NonceGrant> {
      const grant = parseNonce(await call(base, "/v1/auth/nonce", { method: "GET", credentials: "omit", headers: { Accept: "application/json" } }, signal));
      if (grant.chainId !== chainId) throw new AuthError("wrong-chain", 200);
      return grant;
    },
    async verify(message: string, signature: Hex, signal: AbortSignal): Promise<SessionInfo> {
      return parseSession(await post("/v1/auth/verify", { message, signature }, signal), chainId);
    },
    async session(signal: AbortSignal): Promise<SessionInfo> {
      return parseSession(await call(base, "/v1/auth/session", { method: "GET", credentials: "include", headers: { Accept: "application/json" } }, signal), chainId);
    },
    /** End this session, or with all every session of the signed-in wallet on this indexer. */
    async logout(csrfToken: string, signal: AbortSignal, all = false): Promise<SessionInfo> {
      return parseSession(await post("/v1/auth/logout", all ? { all: true } : {}, signal, { [CSRF_HEADER]: csrfToken }), chainId);
    },
  };
}
