import { afterEach, describe, expect, it, vi } from "vitest";
import { AUTH_HEADER, AuthError, authClient, CSRF_HEADER, parseNonce, parseSession } from "./client";

const json = (value: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(value), {
  status, headers: { "content-type": "application/json", ...headers },
});
const signal = () => new AbortController().signal;
const base = new URL("https://indexer-hedera.frogfarm.xyz");
const grant = {
  nonce: "Abc123def456GHI789jkl0", chainId: 296, issuedAt: "2026-12-05T10:00:00Z", expirationTime: "2026-12-06T10:00:00Z",
  nonceExpiresAt: "2026-12-05T10:05:00Z", statement: "Sign in.",
};
const session = { signedIn: true, chainId: 296, address: "0xd843ee1009d1aeb45b2e7d36879f4844539eccf6", expiresAt: "2026-12-06T10:00:00Z", csrfToken: "a".repeat(32) };
afterEach(() => vi.unstubAllGlobals());

describe("sign-in client", () => {
  it("reads a nonce without cookies and verifies with them and the CSRF header", async () => {
    const get = vi.fn()
      .mockResolvedValueOnce(json(grant))
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json({ signedIn: false, chainId: 296 }));
    vi.stubGlobal("fetch", get);
    const c = authClient(base, 296);
    await expect(c.nonce(signal())).resolves.toEqual(grant);
    expect(get.mock.calls[0][1]).toMatchObject({ method: "GET", credentials: "omit", redirect: "error" });
    const s = await c.verify("message", "0x00", signal());
    expect(s).toMatchObject({ signedIn: true, address: "0xd843eE1009D1Aeb45B2e7d36879f4844539eCcF6" });
    const [url, init] = get.mock.calls[1];
    expect(String(url)).toBe("https://indexer-hedera.frogfarm.xyz/v1/auth/verify");
    expect(init).toMatchObject({ method: "POST", credentials: "include", body: JSON.stringify({ message: "message", signature: "0x00" }) });
    expect(init.headers).toMatchObject({ [AUTH_HEADER]: "1", "Content-Type": "application/json" });
    await c.logout(session.csrfToken, signal(), true);
    expect(get.mock.calls[2][1].headers).toMatchObject({ [AUTH_HEADER]: "1", [CSRF_HEADER]: session.csrfToken });
    expect(get.mock.calls[2][1].body).toBe('{"all":true}');
  });

  it("surfaces indexer refusals by code", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ error: "rate-limited" }, 429, { "retry-after": "8" })));
    const err = await authClient(base, 296).verify("m", "0x00", signal()).catch((e) => e);
    expect(err).toBeInstanceOf(AuthError);
    expect(err).toMatchObject({ code: "rate-limited", status: 429, retryAfterSeconds: 8 });
  });

  it("refuses a nonce for another chain and malformed answers", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ ...grant, chainId: 295 })));
    await expect(authClient(base, 296).nonce(signal())).rejects.toMatchObject({ code: "wrong-chain" });
    expect(() => parseNonce({ ...grant, extra: 1 })).toThrow(AuthError);
    expect(() => parseNonce({ ...grant, nonce: "x" })).toThrow(AuthError);
    expect(() => parseSession({ ...session, chainId: 295 }, 296)).toThrow(AuthError);
    expect(() => parseSession({ signedIn: true, chainId: 296 }, 296)).toThrow(AuthError);
    expect(() => parseSession({ ...session, csrfToken: "short" }, 296)).toThrow(AuthError);
    expect(parseSession({ signedIn: false, chainId: 296 }, 296)).toEqual({ signedIn: false, chainId: 296 });
  });
});
