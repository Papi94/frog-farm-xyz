import type { Address } from "viem";
import { afterEach, expect, it, vi } from "vitest";
import sampleHeartbeat from "../../../../../schemas/examples/indexer/heartbeat.v1/valid/no-plan.json";
import { INDEXER_UNAVAILABLE_RETRY_MS, indexerRefetchInterval, NOT_AVAILABLE } from "./client";
import { readHeartbeat } from "./heartbeat";

const config = { id: 296, indexerUrl: "https://indexer.example" };
const vault = sampleHeartbeat.vault as Address;
const otherVault: Address = "0x4444444444444444444444444444444444444444";
const status = { chainId: config.id, factory: vault, startBlock: 1, indexedBlock: 43922302, vaults: 2 };
const signal = new AbortController().signal;
const tagged = () => Response.json(sampleHeartbeat, { headers: { ETag: '"abc123"' } });

afterEach(() => vi.unstubAllGlobals());

it("sends the scoped ETag and reuses the parsed result on 304", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(status)).mockResolvedValueOnce(tagged())
    .mockResolvedValueOnce(Response.json(status)).mockResolvedValueOnce(new Response(null, { status: 304 }));
  vi.stubGlobal("fetch", fetch);
  const first = await readHeartbeat(config, vault, signal);
  expect(first).toMatchObject({ status: "available", etag: '"abc123"', data: sampleHeartbeat });
  await expect(readHeartbeat(config, vault, signal, first)).resolves.toBe(first);
  expect(fetch.mock.calls[3][1].headers).toMatchObject({ "If-None-Match": '"abc123"' });
});

it("takes the full house operator set from the latest status even when heartbeat returns 304", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ ...status, houseOperators: [vault] })).mockResolvedValueOnce(tagged())
    .mockResolvedValueOnce(Response.json({ ...status, houseOperators: [vault, otherVault] }))
    .mockResolvedValueOnce(new Response(null, { status: 304 }));
  vi.stubGlobal("fetch", fetch);
  const first = await readHeartbeat(config, vault, signal);
  expect(first).toMatchObject({ status: "available", houseOperators: [vault] });
  await expect(readHeartbeat(config, vault, signal, first)).resolves.toMatchObject({
    status: "available", houseOperators: [vault, otherVault], data: sampleHeartbeat,
  });
});

it("rejects a 304 for an unrelated vault and never sends that vault's cached ETag", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(status)).mockResolvedValueOnce(tagged())
    .mockResolvedValueOnce(Response.json(status)).mockResolvedValueOnce(new Response(null, { status: 304 }));
  vi.stubGlobal("fetch", fetch);
  const first = await readHeartbeat(config, vault, signal);
  await expect(readHeartbeat(config, otherVault, signal, first)).rejects.toThrow("304 without a matching cached response");
  expect(fetch.mock.calls[3][1].headers).not.toHaveProperty("If-None-Match");
});

it("retries without a custom conditional header if CORS refuses the conditional request", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(status)).mockResolvedValueOnce(tagged())
    .mockResolvedValueOnce(Response.json(status)).mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValueOnce(Response.json(sampleHeartbeat));
  vi.stubGlobal("fetch", fetch);
  const first = await readHeartbeat(config, vault, signal);
  await expect(readHeartbeat(config, vault, signal, first)).resolves.toMatchObject({ status: "available", etag: undefined });
  expect(fetch.mock.calls[3][1].headers).toHaveProperty("If-None-Match");
  expect(fetch.mock.calls[4][1].headers).not.toHaveProperty("If-None-Match");
});

it("exposes the real availability states and rejects a wrong-chain endpoint before making the vault request", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(status)).mockResolvedValueOnce(new Response("404 page not found", { status: 404 }))
    .mockResolvedValueOnce(Response.json(status)).mockResolvedValueOnce(Response.json({ error: "unknown-vault" }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ ...status, chainId: 84532 }));
  vi.stubGlobal("fetch", fetch);
  await expect(readHeartbeat({ id: 296 }, vault, signal)).resolves.toMatchObject({ status: "not-configured" });
  await expect(readHeartbeat(config, vault, signal)).resolves.toEqual({ status: "not-available", message: "This indexer view is not available yet." });
  await expect(readHeartbeat(config, vault, signal)).resolves.toMatchObject({ status: "unknown-vault" });
  await expect(readHeartbeat(config, vault, signal)).rejects.toThrow("serves chain 84532");
  expect(fetch).toHaveBeenCalledTimes(5);
});

it("retries temporary 404 not-available and unknown-vault snapshots while visible instead of getting stuck (L2)", () => {
  const notAvailable = { status: "not-available" as const, message: NOT_AVAILABLE };
  const unknownVault = { status: "unknown-vault" as const, message: "The indexer has not found this vault yet." };
  const notConfigured = { status: "not-configured" as const, message: "not configured" };
  const available = {
    status: "available" as const,
    data: sampleHeartbeat,
    requestKey: "296:https://indexer.example/v1/vaults/0x/history",
    indexedBlock: 43922302,
  };

  // Retries temporary 404 states even if the caller did not supply a steady-state poll interval.
  expect(indexerRefetchInterval(true, config.indexerUrl, notAvailable)).toBe(INDEXER_UNAVAILABLE_RETRY_MS);
  expect(indexerRefetchInterval(true, config.indexerUrl, unknownVault)).toBe(INDEXER_UNAVAILABLE_RETRY_MS);
  expect(indexerRefetchInterval(true, config.indexerUrl, notAvailable, () => 60_000)).toBe(INDEXER_UNAVAILABLE_RETRY_MS);

  // Switches to the steady-state poll cadence once available, and stops when hidden or unconfigured.
  expect(indexerRefetchInterval(true, config.indexerUrl, available, () => 60_000)).toBe(60_000);
  expect(indexerRefetchInterval(true, config.indexerUrl, available)).toBe(false);
  expect(indexerRefetchInterval(false, config.indexerUrl, notAvailable, () => 60_000)).toBe(false);
  expect(indexerRefetchInterval(true, undefined, notConfigured, () => 60_000)).toBe(false);
});

it.each([404, 200])("does not read a vault when /v1/status returns an unavailable HTML response (%i)", async (status) => {
  const fetch = vi.fn().mockResolvedValue(new Response("<html>Unavailable</html>", { status, headers: { "content-type": "text/html" } }));
  vi.stubGlobal("fetch", fetch);
  await expect(readHeartbeat(config, vault, signal)).resolves.toEqual({ status: "not-available", message: "This indexer view is not available yet." });
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch.mock.calls[0][0].pathname).toBe("/v1/status");
});
