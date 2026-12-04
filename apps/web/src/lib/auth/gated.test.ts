import { afterEach, describe, expect, it, vi } from "vitest";
import { detailsAccess, isWithheld, readGated } from "./gated";
import { rememberSession } from "./session";

const json = (value: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(value), {
  status, headers: { "content-type": "application/json", ...headers },
});
const signal = () => new AbortController().signal;
const base = new URL("https://indexer-hedera.frogfarm.xyz");
afterEach(() => {
  vi.unstubAllGlobals();
  rememberSession(base.href, undefined);
});

describe("owner-gated reads", () => {
  it("reports the view and sends cookies only while signed in", async () => {
    const get = vi.fn().mockResolvedValue(json({ items: [] }, 200, { "x-frogfarm-view": "public" }));
    vi.stubGlobal("fetch", get);
    await expect(readGated(base, "/v1/vaults/0x1/proposals?status=all", 1024, signal())).resolves.toEqual({ status: "ok", view: "public", body: { items: [] } });
    expect(get.mock.calls[0][1].credentials).toBe("omit");
    expect(new URL(get.mock.calls[0][0]).search).toBe("?status=all");
    rememberSession(base.href, { signedIn: true, chainId: 296, address: "0x00000000000000000000000000000000000000Aa", expiresAt: "2999-01-01T00:00:00Z", csrfToken: "c".repeat(32) });
    get.mockResolvedValue(json({ items: [] }, 200, { "x-frogfarm-view": "owner" }));
    await expect(readGated(base, "/v1/x", 1024, signal())).resolves.toMatchObject({ view: "owner" });
    expect(get.mock.calls[1][1].credentials).toBe("include");
    get.mockResolvedValue(json({ items: [] }));
    await expect(readGated(base, "/v1/x", 1024, signal())).resolves.toMatchObject({ view: "ungated" });
  });

  it("turns refusals into sign-in states", async () => {
    for (const [status, error] of [[401, "sign-in-required"], [403, "not-vault-owner"], [503, "owner-check-unavailable"], [404, "unknown-vault"]] as const) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ error }, status)));
      await expect(readGated(base, "/v1/x", 1024, signal())).resolves.toEqual({ status: error });
    }
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ error: "sign-in-required" }, 403)));
    await expect(readGated(base, "/v1/x", 1024, signal())).rejects.toThrow();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ big: "x".repeat(2000) })));
    await expect(readGated(base, "/v1/x", 1024, signal())).rejects.toThrow();
  });

  it("maps withheld details to what the panel can offer", () => {
    expect(isWithheld({ payloadBase64: "" })).toBe(true);
    expect(isWithheld({ payloadBase64: "e30=" })).toBe(false);
    expect(isWithheld(null)).toBe(false);
    expect(detailsAccess(false, { status: "signed-out" })).toBe("visible");
    expect(detailsAccess(true, { status: "signed-out" })).toBe("sign-in");
    expect(detailsAccess(true, { status: "disconnected" })).toBe("sign-in");
    expect(detailsAccess(true, { status: "unavailable", reason: "cross-site" })).toBe("unavailable-here");
    expect(detailsAccess(true, { status: "checking" })).toBe("checking");
    expect(detailsAccess(true, { status: "other-account", address: "0x00000000000000000000000000000000000000Aa" })).toBe("switch-account");
    expect(detailsAccess(true, { status: "signed-in", address: "0x00000000000000000000000000000000000000Aa", expiresAt: "x", csrfToken: "y" })).toBe("owner-only");
  });
});
