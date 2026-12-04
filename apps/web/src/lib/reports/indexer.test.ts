import { afterEach, describe, expect, it, vi } from "vitest";
import vectors from "../../../../../schemas/reports/vectors.json";
import type { Address } from "viem";
import { rememberSession } from "@/lib/auth/session";
import { checkIndexerChain, IndexerBadRequestError, IndexerChainMismatchError, reportClient } from "./indexer";

const base = new URL("https://example.test/indexer");
const client = reportClient(base, vectors.vault as Address, 1n);
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "content-type": "application/json" },
});
const signal = () => new AbortController().signal;
afterEach(() => vi.unstubAllGlobals());

describe("public indexer reports reader", () => {
  it("reads the newest bounded page and follows append-only offsets", async () => {
    const get = vi.fn()
      .mockResolvedValueOnce(json({ items: [{}], total: 41, nextOffset: 1 }))
      .mockResolvedValueOnce(json({ items: Array.from({ length: 20 }, () => ({})), total: 41, nextOffset: null }))
      .mockResolvedValueOnce(json(vectors.authorizations[0].request));
    vi.stubGlobal("fetch", get);
    expect(await client.latest(signal())).toMatchObject({ offset: 21, page: { total: 41, nextOffset: null } });
    expect(get.mock.calls.map(([url]) => new URL(url).search)).toEqual(["?offset=0&limit=1", "?offset=21&limit=20"]);
    expect(get.mock.calls[0][1]).toMatchObject({ method: "GET", credentials: "omit", redirect: "error" });
    expect(get.mock.calls[0][0].pathname).toContain("/indexer/v1/vaults/");
    await expect(client.authorization(signal())).resolves.toEqual({ authorization: vectors.authorizations[0].request });
  });

  it("includes session credentials only for report reads to the signed-in indexer", async () => {
    const otherBase = new URL("https://other.example.test/indexer");
    const otherClient = reportClient(otherBase, vectors.vault as Address, 1n);
    const get = vi.fn<(url: URL, init: RequestInit) => Promise<Response>>()
      .mockImplementation(async () => json({ items: [], total: 0, nextOffset: null }));
    vi.stubGlobal("fetch", get);
    rememberSession(base.href, {
      signedIn: true, chainId: vectors.chainId, address: vectors.vault as Address,
      expiresAt: new Date(Date.now() + 60_000).toISOString(), csrfToken: "test-session",
    });
    try {
      await client.page(signal());
      await otherClient.page(signal());
    } finally {
      rememberSession(base.href, undefined);
    }
    await client.page(signal());
    expect(get.mock.calls.map(([, init]) => init.credentials)).toEqual(["include", "omit", "omit"]);
  });

  it("reads the recorded Hedera report and authorization responses for grants 1–3", async () => {
    // The live 8787 indexer returned this empty report page and a distinct 404 for all three authorizations.
    const vault = "0xc9Ba16C1BE988E2D541948dcc09f68B096872E25";
    const hedera = new URL("http://127.0.0.1:8787");
    const emptyReports = { items: [], total: 0, nextOffset: null };
    const get = vi.fn((url: URL) =>
      Promise.resolve(url.pathname.endsWith("/authorization") ? json({ error: "no-authorization" }, 404) : json(emptyReports)));
    vi.stubGlobal("fetch", get);

    for (const id of [1n, 2n, 3n]) {
      const grant = reportClient(hedera, vault, id);
      await expect(grant.latest(signal())).resolves.toEqual({ page: emptyReports, offset: 0 });
      await expect(grant.authorization(signal())).resolves.toEqual({ missing: "no-authorization" });
      const [report, auth] = get.mock.calls.slice(-2).map(([url]) => url);
      expect(report.href).toBe(`${hedera.origin}/v1/vaults/${vault}/grants/${id}/reports?offset=0&limit=1`);
      expect(auth.href).toBe(`${hedera.origin}/v1/vaults/${vault}/grants/${id}/authorization`);
    }
  });

  it("preserves the recorded difference between an unknown vault and an unknown grant", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(json({ error: "unknown-vault" }, 404))
      .mockResolvedValueOnce(json({ error: "unknown-grant" }, 404))
      .mockResolvedValueOnce(json({ error: "unknown-grant" }, 404)));
    await expect(client.page(signal())).resolves.toEqual({ missing: "unknown-vault" });
    await expect(client.authorization(signal())).resolves.toEqual({ missing: "unknown-grant" });
    await expect(client.page(signal())).resolves.toEqual({ missing: "unknown-grant" });
  });

  it("rejects owner-vault cursor pagination on the report endpoint", async () => {
    // Shape recorded from the live 8787 owner-vault endpoint with limit=1.
    const ownerPage = { items: [{
      address: "0xc27ee903d5dba3bb844a3aa15f303231ed9a1272",
      owner: "0x53aa6424fbdc2ab89a00a39fbdbedacb6dcb92c9",
      creator: "0x53aa6424fbdc2ab89a00a39fbdbedacb6dcb92c9",
      createdBlock: 43891188,
      createdAt: 1796328118,
      createdTx: "0xb6b71c2abb9c624ec676dfb8f4f9d1ef6e9e4a2514ef3bfaec4f3b7982c44d02",
    }], total: 3, nextCursor: 1 };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(ownerPage)));
    await expect(client.page(signal(), 0, 1)).rejects.toThrow("invalid report page");
  });

  it("validates the recorded status shape for both chains and rejects a swapped endpoint", async () => {
    const hedera = { chainId: 296, factory: "0x6b78579c70ea83507a79fc7c8ca881c7ac19272f",
      startBlock: 43891186, indexedBlock: 43911428, vaults: 3 };
    const base = { chainId: 84532, factory: "0x725ac6355fa3d7d0a722f2b32021916a16837b16",
      startBlock: 67025755, indexedBlock: 67238112, vaults: 2 };
    const get = vi.fn((url: URL) => Promise.resolve(json(url.port === "8787" ? hedera : base)));
    vi.stubGlobal("fetch", get);
    await expect(checkIndexerChain(new URL("http://127.0.0.1:8787"), 296, signal())).resolves.toBeUndefined();
    await expect(checkIndexerChain(new URL("http://127.0.0.1:8788"), 84532, signal())).resolves.toBeUndefined();
    await expect(checkIndexerChain(new URL("http://127.0.0.1:8788"), 296, signal())).rejects.toBeInstanceOf(IndexerChainMismatchError);
    expect(get.mock.calls.map(([url]) => url.pathname)).toEqual(["/v1/status", "/v1/status", "/v1/status"]);
  });

  it.each([
    ["bad-grant-id", /rejected the grant ID/],
    ["bad-address", /rejected the vault address/],
    ["bad-limit", /rejected the page size/],
    ["bad-offset", /rejected the report offset/],
  ])("maps HTTP 400 %s to a safe message", async (code, message) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ error: code }, 400)));
    const error = await client.page(signal()).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(IndexerBadRequestError);
    expect(error).toMatchObject({ code, message });
  });

  it("rejects unrecognized HTTP 400 error bodies without echoing their text", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ error: "untrusted detail" }, 400)));
    await expect(client.page(signal())).rejects.toThrow("The indexer returned an unrecognized response.");
  });

  it("rejects invalid sizes, duplicate JSON and inconsistent offset metadata", async () => {
    const get = vi.fn()
      .mockResolvedValueOnce(new Response(" ".repeat(256 * 1024 + 1), { headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response('{"items":[],"total":0,"total":0,"nextOffset":null}', { headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(json({ items: [{}], total: 3, nextOffset: 0 }));
    vi.stubGlobal("fetch", get);
    await expect(client.page(signal())).rejects.toThrow(/size limit/);
    await expect(client.page(signal())).rejects.toThrow(/Duplicate/);
    await expect(client.page(signal(), 0, 1)).rejects.toThrow(/invalid page offset/);
  });

  it("propagates cancellation to the request signal", async () => {
    const controller = new AbortController();
    vi.stubGlobal("fetch", vi.fn((_url: URL, init: RequestInit) => {
      expect(init.signal?.aborted).toBe(true);
      return Promise.reject(init.signal?.reason);
    }));
    controller.abort();
    await expect(client.page(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  });
});
