import { describe, expect, it } from "vitest";
import type { Address } from "viem";
import {
  cookieSupport,
  credentialsFor,
  deriveSessionState,
  rememberSession,
  sessionAddressFor,
  sessionMatchesPayload,
  sessionScopeFor,
  siteOf,
  type SessionInputs,
} from "./session";
import { activeSessionForWallet } from "./useWalletSession";

const alice = "0xd843eE1009D1Aeb45B2e7d36879f4844539eCcF6" as Address;
const bob = "0x00000000000000000000000000000000000000Bb" as Address;
const now = Date.parse("2026-12-05T12:00:00Z");
const signedIn = { signedIn: true as const, chainId: 296, address: alice, expiresAt: "2026-12-06T10:00:00Z", csrfToken: "c".repeat(32) };
const base: SessionInputs = { support: "ok", enabled: true, connected: alice, session: { signedIn: false, chainId: 296 }, loading: false, pending: false, now };

describe("cookie reach", () => {
  it("allows frogfarm.xyz and its indexer subdomains, and localhost in development", () => {
    expect(cookieSupport("https://frogfarm.xyz", "https://indexer-hedera.frogfarm.xyz/")).toBe("ok");
    expect(cookieSupport("https://www.frogfarm.xyz", "https://indexer-base.frogfarm.xyz")).toBe("ok");
    expect(cookieSupport("https://preview.frogfarm.xyz", "https://indexer-base.frogfarm.xyz")).toBe("ok");
    expect(cookieSupport("http://localhost:3000", "http://localhost:8787")).toBe("ok");
  });

  it("marks the pages.dev preview and other sites cross-site", () => {
    expect(cookieSupport("https://ui-game-preview.frogfarm.pages.dev", "https://indexer-hedera.frogfarm.xyz")).toBe("cross-site");
    expect(cookieSupport("http://127.0.0.1:3000", "http://localhost:8787")).toBe("cross-site");
    expect(cookieSupport("http://frogfarm.xyz", "https://indexer.frogfarm.xyz")).toBe("cross-site");
    expect(cookieSupport("https://frogfarm.xyz", undefined)).toBe("no-indexer");
    expect(siteOf("a.b.frogfarm.pages.dev")).toBe("frogfarm.pages.dev");
    expect(siteOf("indexer-hedera.frogfarm.xyz")).toBe("frogfarm.xyz");
  });
});

describe("session state", () => {
  it("walks the sign-in states", () => {
    expect(deriveSessionState({ ...base, support: "cross-site" })).toEqual({ status: "unavailable", reason: "cross-site" });
    expect(deriveSessionState({ ...base, enabled: false })).toEqual({ status: "unavailable", reason: "not-enabled" });
    expect(deriveSessionState({ ...base, connected: undefined })).toEqual({ status: "disconnected" });
    expect(deriveSessionState({ ...base, session: undefined, loading: true })).toEqual({ status: "checking" });
    expect(deriveSessionState(base)).toEqual({ status: "signed-out" });
    expect(deriveSessionState({ ...base, pending: true })).toEqual({ status: "signing-in" });
    expect(deriveSessionState({ ...base, session: signedIn })).toEqual({
      status: "signed-in", address: alice, expiresAt: signedIn.expiresAt, csrfToken: signedIn.csrfToken,
    });
    expect(deriveSessionState({ ...base, connected: alice.toLowerCase() as Address, session: signedIn }).status).toBe("signed-in");
    expect(deriveSessionState({ ...base, connected: bob, session: signedIn })).toEqual({ status: "other-account", address: alice });
    expect(deriveSessionState({ ...base, session: signedIn, now: Date.parse(signedIn.expiresAt) })).toEqual({ status: "signed-out" });
    expect(deriveSessionState({ ...base, error: "Signing was cancelled." })).toEqual({ status: "error", message: "Signing was cancelled." });
  });

  it("sends cookies only to an indexer with a live matching session and omits for disconnected, expired, and other-account", () => {
    const url = "https://indexer-hedera.frogfarm.xyz/";
    expect(credentialsFor(url, now)).toBe("omit");
    expect(sessionScopeFor(url, now)).toBe("omit");
    expect(sessionAddressFor(url, now)).toBeUndefined();

    // Disconnected wallet: activeSessionForWallet refuses to activate the session -> omit.
    rememberSession(url, activeSessionForWallet(signedIn, undefined, now));
    expect(credentialsFor(url, now)).toBe("omit");
    expect(sessionScopeFor(url, now)).toBe("omit");

    // Other-account wallet: activeSessionForWallet refuses to activate -> omit.
    rememberSession(url, activeSessionForWallet(signedIn, bob, now));
    expect(credentialsFor(url, now)).toBe("omit");
    expect(sessionScopeFor(url, now)).toBe("omit");

    // Connected matching wallet with live session -> include on this chain's indexer only.
    rememberSession(url, activeSessionForWallet(signedIn, alice, now));
    expect(credentialsFor(new URL("https://indexer-hedera.frogfarm.xyz/v1/x"), now)).toBe("include");
    expect(sessionScopeFor(url, now)).toBe(`include:${alice.toLowerCase()}`);
    expect(sessionAddressFor(url, now)).toBe(alice);
    expect(credentialsFor("https://indexer-base.frogfarm.xyz/", now)).toBe("omit");
    expect(sessionScopeFor("https://indexer-base.frogfarm.xyz/", now)).toBe("omit");

    // Expired session -> omit and pruned automatically.
    expect(credentialsFor(url, Date.parse(signedIn.expiresAt))).toBe("omit");
    expect(sessionScopeFor(url, now)).toBe("omit");
    expect(activeSessionForWallet(signedIn, alice, Date.parse(signedIn.expiresAt))).toBeUndefined();

    // Explicit sign-out -> omit.
    rememberSession(url, signedIn);
    rememberSession(url, { signedIn: false, chainId: 296 });
    expect(credentialsFor(url, now)).toBe("omit");
    expect(sessionScopeFor(url, now)).toBe("omit");
  });

  it("gates authenticated owner payloads to the matching signed-in session while allowing public omit-mode reads", () => {
    expect(sessionMatchesPayload(null, { status: "signed-out" })).toBe(true);
    expect(sessionMatchesPayload(undefined, { status: "disconnected" })).toBe(true);
    expect(sessionMatchesPayload(alice, { status: "signed-out" })).toBe(false);
    expect(sessionMatchesPayload(alice, { status: "disconnected" })).toBe(false);
    expect(sessionMatchesPayload(alice, { status: "other-account", address: alice })).toBe(false);
    expect(sessionMatchesPayload(alice, { status: "signing-in" })).toBe(false);
    expect(
      sessionMatchesPayload(alice, { status: "signed-in", address: bob, expiresAt: signedIn.expiresAt, csrfToken: "x" }),
    ).toBe(false);
    expect(
      sessionMatchesPayload(alice, {
        status: "signed-in",
        address: alice.toLowerCase() as Address,
        expiresAt: signedIn.expiresAt,
        csrfToken: "x",
      }),
    ).toBe(true);
  });
});
