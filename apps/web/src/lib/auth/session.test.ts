import { describe, expect, it } from "vitest";
import type { Address } from "viem";
import { cookieSupport, credentialsFor, deriveSessionState, rememberSession, siteOf, type SessionInputs } from "./session";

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

  it("sends cookies only to an indexer with a live session", () => {
    const url = "https://indexer-hedera.frogfarm.xyz/";
    expect(credentialsFor(url)).toBe("omit");
    rememberSession(url, signedIn);
    expect(credentialsFor(new URL("https://indexer-hedera.frogfarm.xyz/v1/x"), now)).toBe("include");
    expect(credentialsFor("https://indexer-base.frogfarm.xyz/", now)).toBe("omit");
    expect(credentialsFor(url, Date.parse(signedIn.expiresAt))).toBe("omit");
    rememberSession(url, signedIn);
    rememberSession(url, { signedIn: false, chainId: 296 });
    expect(credentialsFor(url, now)).toBe("omit");
  });
});
