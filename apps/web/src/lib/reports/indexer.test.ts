import { afterEach, describe, expect, it, vi } from "vitest";
import vectors from "../../../../../schemas/reports/vectors.json";
import type { Address } from "viem";
import { indexerUrl, reportClient } from "./indexer";

const base = new URL("https://example.test/indexer");
const client = reportClient(base, vectors.vault as Address, 1n);
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "content-type": "application/json" },
});
const signal = () => new AbortController().signal;
afterEach(() => vi.unstubAllGlobals());

describe("public indexer reports reader", () => {
  it("accepts an optional HTTP(S) base without credentials or a query", () => {
    expect(indexerUrl(undefined)).toBeUndefined();
    expect(indexerUrl("https://example.test/indexer")?.pathname).toBe("/indexer");
    for (const value of ["data:hi", "https://someone@example.test", "https://example.test?a=2"]) expect(indexerUrl(value)).toBeUndefined();
  });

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

  it.each(["unknown-vault", "unknown-grant"])("preserves indexer 404 %s instead of showing an empty result", async (error) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ error }, 404)));
    await expect(client.page(signal())).resolves.toEqual({ missing: error });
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
