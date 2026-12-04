import type { PublicClient } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChainConfig } from "@/config/chains";
import { baseSepoliaConfig, hederaTestnetConfig } from "@/config/chains";
import type { VaultState } from "@/lib/chainReads";
import vectors from "../../../../../schemas/reports/vectors.json";
import { readGrantEvidence } from "./chain";
import { reportsQueryOptions } from "./useReports";

vi.mock("./chain", () => ({ readGrantEvidence: vi.fn() }));

const hederaStatus = { chainId: 296, factory: "0x6b78579c70ea83507a79fc7c8ca881c7ac19272f",
  startBlock: 43891186, indexedBlock: 43911428, vaults: 3 };
const baseStatus = { chainId: 84532, factory: "0x725ac6355fa3d7d0a722f2b32021916a16837b16",
  startBlock: 67025755, indexedBlock: 67238112, vaults: 2 };
const hedera = { ...hederaTestnetConfig, indexerUrl: "http://127.0.0.1:8787/" };
const base = { ...baseSepoliaConfig, indexerUrl: "http://127.0.0.1:8788/" };
const vault = "0xc9Ba16C1BE988E2D541948dcc09f68B096872E25";

function options(config: ChainConfig) {
  const state: VaultState = {
    address: vault, owner: "0x53aa6424FBDc2AB89A00A39fbdBeDaCb6dcb92c9", nextGrantId: 4n,
    grants: [], omittedGrants: 0n, tokens: [], adapters: [], nowSeconds: 1796357158n,
  };
  return reportsQueryOptions(config, state, [], {} as PublicClient, 1n);
}

const signal = new AbortController().signal;
const authorization = vectors.authorizations[0].request;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "content-type": "application/json" },
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("reports query routing", () => {
  it("sends report requests only to the indexer for the selected chain", async () => {
    const get = vi.fn((url: URL) => {
      if (url.pathname === "/v1/status") return Promise.resolve(json(url.port === "8787" ? hederaStatus : baseStatus));
      if (url.pathname.endsWith("/authorization")) return Promise.resolve(json(authorization));
      return Promise.resolve(json({ items: [], total: 0, nextOffset: null }));
    });
    vi.stubGlobal("fetch", get);
    const hederaQuery = options(hedera);
    const baseQuery = options(base);
    expect(hederaQuery.enabled).toBe(true);
    expect(baseQuery.enabled).toBe(true);
    expect(hederaQuery.queryKey).not.toEqual(baseQuery.queryKey);
    for (const query of [hederaQuery, baseQuery]) {
      await expect(query.queryFn({ signal })).resolves.toEqual({ rows: [], offset: 0, nextOffset: null });
    }
    expect(get.mock.calls.map(([url]) => [url.port, url.pathname])).toEqual([
      ["8787", "/v1/status"], ["8787", `/v1/vaults/${vault}/grants/1/reports`], ["8787", `/v1/vaults/${vault}/grants/1/authorization`],
      ["8788", "/v1/status"], ["8788", `/v1/vaults/${vault}/grants/1/reports`], ["8788", `/v1/vaults/${vault}/grants/1/authorization`],
    ]);
    expect(options({ ...base, indexerUrl: undefined }).enabled).toBe(false);
  });

  it("stops at status when the configured indexer serves a different chain", async () => {
    const get = vi.fn().mockResolvedValue(json(baseStatus));
    vi.stubGlobal("fetch", get);
    await expect(options(hedera).queryFn({ signal })).rejects.toThrow("The configured indexer serves chain 84532.");
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][0].pathname).toBe("/v1/status");
  });

  it("keeps unknown-grant distinct if authorization disappears after the report page", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(json(hederaStatus))
      .mockResolvedValueOnce(json({ items: [{}], total: 1, nextOffset: null }))
      .mockResolvedValueOnce(json({ error: "unknown-grant" }, 404)));
    vi.mocked(readGrantEvidence).mockResolvedValue(undefined);
    await expect(options(hedera).queryFn({ signal })).resolves.toEqual({ missing: "unknown-grant" });
  });

  it.each([
    ["no reports", { items: [], total: 0, nextOffset: null }],
    ["reports", { items: [{}], total: 1, nextOffset: null }],
  ])("returns one no-authorization notice before verifying %s", async (_, page) => {
    const get = vi.fn((url: URL) => Promise.resolve(url.pathname === "/v1/status" ? json(hederaStatus)
      : url.pathname.endsWith("/authorization") ? json({ error: "no-authorization" }, 404) : json(page)));
    vi.stubGlobal("fetch", get);
    await expect(options(hedera).queryFn({ signal })).resolves.toEqual({ missing: "no-authorization" });
    expect(get.mock.calls.at(-1)![0].pathname).toBe(`/v1/vaults/${vault}/grants/1/authorization`);
    expect(readGrantEvidence).not.toHaveBeenCalled();
  });
});
