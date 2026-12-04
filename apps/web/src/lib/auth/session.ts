import type { Address } from "viem";
import type { SessionInfo, SignedIn } from "./client";

/**
 * Session state for one chain's indexer, derived from plain inputs so it is testable without React or a wallet.
 *
 * The session cookie is HttpOnly and set by the indexer's hostname. A browser sends it from the app only when the app
 * and the indexer are the same site (frogfarm.xyz and indexer-*.frogfarm.xyz). On another site, such as a pages.dev
 * preview, sign-in is unavailable and owner-only details stay hidden; everything public still works.
 */
export type CookieSupport = "ok" | "cross-site" | "no-indexer";

export type WalletSessionState =
  | { status: "unavailable"; reason: CookieSupport | "not-enabled" }
  | { status: "disconnected" }
  | { status: "checking" }
  | { status: "signed-out" }
  | { status: "signing-in" }
  | { status: "signed-in"; address: Address; expiresAt: string; csrfToken: string }
  /** Signed in as another address than the connected wallet; sign in again to switch. */
  | { status: "other-account"; address: Address }
  | { status: "error"; message: string };

// Hosts under these suffixes are separate sites per subdomain (Public Suffix List entries the app could meet).
const publicSuffixes = ["pages.dev", "workers.dev", "github.io", "vercel.app", "netlify.app", "co.uk", "com.au"];

/** The registrable domain ("site") of a hostname: the last two labels, or three under a listed public suffix. */
export function siteOf(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || /^[\d.]+$/.test(host) || host.includes(":")) return host;
  const labels = host.split(".");
  const suffix = publicSuffixes.find((s) => host === s || host.endsWith(`.${s}`));
  const keep = suffix ? suffix.split(".").length + 1 : 2;
  return labels.slice(-keep).join(".");
}

/** Whether the indexer's cookie can reach requests from the page at appOrigin. */
export function cookieSupport(appOrigin: string, indexerUrl: string | undefined): CookieSupport {
  if (!indexerUrl) return "no-indexer";
  try {
    const app = new URL(appOrigin);
    const indexer = new URL(indexerUrl);
    // Secure cookies need https, except on localhost, which browsers treat as secure.
    const secure = (u: URL) => u.protocol === "https:" || u.hostname === "localhost";
    if (!secure(app) || !secure(indexer)) return "cross-site";
    return siteOf(app.hostname) === siteOf(indexer.hostname) ? "ok" : "cross-site";
  } catch {
    return "cross-site";
  }
}

export type SessionInputs = {
  support: CookieSupport;
  /** False when the indexer answered the session read with not-found: sign-in is not configured there. */
  enabled: boolean;
  connected?: Address;
  session?: SessionInfo;
  loading: boolean;
  pending: boolean;
  error?: string;
  /** Unix milliseconds. */
  now: number;
};

export function deriveSessionState(i: SessionInputs): WalletSessionState {
  if (i.support !== "ok") return { status: "unavailable", reason: i.support };
  if (!i.enabled) return { status: "unavailable", reason: "not-enabled" };
  if (i.pending) return { status: "signing-in" };
  if (i.error) return { status: "error", message: i.error };
  if (!i.connected) return { status: "disconnected" };
  if (i.loading && !i.session) return { status: "checking" };
  const s = i.session;
  if (!s?.signedIn || Date.parse(s.expiresAt) <= i.now) return { status: "signed-out" };
  if (s.address.toLowerCase() !== i.connected.toLowerCase()) return { status: "other-account", address: s.address };
  return { status: "signed-in", address: s.address, expiresAt: s.expiresAt, csrfToken: s.csrfToken };
}

// Indexers this page holds a live session with, by origin. Readers of owner-gated routes send cookies only to these:
// a credentialed request to an indexer without sign-in fails CORS, so the default stays credentials "omit".
const sessions = new Map<string, SignedIn>();

export function rememberSession(indexerUrl: string, session: SessionInfo | undefined) {
  const key = new URL(indexerUrl).origin;
  if (session?.signedIn) sessions.set(key, session);
  else sessions.delete(key);
}

/** The fetch credentials mode for a read from base: "include" only while signed in there. */
export function credentialsFor(base: URL | string, now = Date.now()): RequestCredentials {
  const key = new URL(base).origin;
  const s = sessions.get(key);
  if (!s) return "omit";
  if (Date.parse(s.expiresAt) <= now) {
    sessions.delete(key);
    return "omit";
  }
  return "include";
}
