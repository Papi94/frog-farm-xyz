import { exact, strictJson } from "@/lib/reports/json";
import { credentialsFor, type WalletSessionState } from "./session";

/**
 * Reads of owner-gated indexer routes. With the indexer's auth.gate on, a route either withholds report payloads from
 * everyone but the vault owner (served with X-Frogfarm-View: public, payloadBase64 "") or refuses outright
 * (401 sign-in-required, 403 not-vault-owner). With gating off, the same calls read public data as before.
 */
export type View = "owner" | "public" | "ungated";

export type GatedResult<T> =
  | { status: "ok"; view: View; body: T }
  | { status: "sign-in-required" | "not-vault-owner" | "owner-check-unavailable" | "unknown-vault" };

const timeoutMs = 8000;

export async function readGated(base: URL, path: string, maxBytes: number, signal: AbortSignal): Promise<GatedResult<unknown>> {
  const url = new URL(base);
  const [pathname, search] = path.split("?");
  url.pathname = `${base.pathname.replace(/\/$/, "")}${pathname}`;
  url.search = search ?? "";
  const response = await fetch(url, {
    method: "GET", signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    credentials: credentialsFor(base), cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
    headers: { Accept: "application/json" },
  });
  if (Number(response.headers.get("content-length")) > maxBytes ||
    !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
    await response.body?.cancel();
    throw new Error("The indexer did not return a bounded JSON response.");
  }
  const text = await response.text();
  if (text.length > maxBytes) throw new Error("The indexer response exceeded the size limit.");
  const body = strictJson(text);
  if (response.ok) {
    const view = response.headers.get("x-frogfarm-view");
    return { status: "ok", view: view === "owner" || view === "public" ? view : "ungated", body };
  }
  if (exact(body, ["error"])) {
    const code = body.error;
    if ((response.status === 401 && code === "sign-in-required") || (response.status === 403 && code === "not-vault-owner") ||
      (response.status === 503 && code === "owner-check-unavailable") || (response.status === 404 && code === "unknown-vault")) {
      return { status: code };
    }
  }
  throw new Error("The indexer returned an unrecognized response.");
}

/** A served report record whose payload the indexer withheld. Real payloads are never empty. */
export function isWithheld(record: unknown): boolean {
  return typeof record === "object" && record !== null && (record as { payloadBase64?: unknown }).payloadBase64 === "";
}

/** What a details panel should offer for owner-only content. The copy belongs to the UI. */
export type DetailsAccess =
  | "visible"
  /** Connect and sign in to see details. */
  | "sign-in"
  /** Signed in, but as another wallet than the connected one. */
  | "switch-account"
  /** Signed in, and the vault belongs to someone else: details stay private. */
  | "owner-only"
  /** This site cannot hold the sign-in cookie (a preview host); details are visible on frogfarm.xyz. */
  | "unavailable-here"
  /** Checking the session or the owner. */
  | "checking";

export function detailsAccess(withheld: boolean, session: WalletSessionState): DetailsAccess {
  if (!withheld) return "visible";
  switch (session.status) {
    case "unavailable":
      return "unavailable-here";
    case "checking":
    case "signing-in":
      return "checking";
    case "other-account":
      return "switch-account";
    case "signed-in":
      return "owner-only";
    default:
      return "sign-in";
  }
}
