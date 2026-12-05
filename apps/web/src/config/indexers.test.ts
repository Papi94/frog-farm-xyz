import { afterEach, expect, it, vi } from "vitest";
import { configWarnings, optionalIndexerUrl } from "./env";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it("validates optional HTTP(S) URLs without leaking a malformed value", () => {
  expect(optionalIndexerUrl(296, "")).toBeUndefined();
  expect(optionalIndexerUrl(296, " http://127.0.0.1:8787 ")).toBe("http://127.0.0.1:8787/");
  expect(optionalIndexerUrl(84532, "https://indexer.example.test/api")).toBe("https://indexer.example.test/api");
  for (const value of ["data:hi", "https://user@example.test", "https://example.test?a=2", "https://example.test#hash"]) {
    expect(optionalIndexerUrl(84532, value)).toBeUndefined();
    expect(configWarnings.at(-1)).toContain("NEXT_PUBLIC_INDEXER_URL_84532");
    expect(configWarnings.at(-1)).not.toContain(value);
  }
});

it("uses explicit endpoints per chain and leaves other chains disconnected", async () => {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_INDEXER_URL_296", "http://127.0.0.1:8787");
  vi.stubEnv("NEXT_PUBLIC_INDEXER_URL_84532", "http://127.0.0.1:8788");
  vi.stubEnv("NEXT_PUBLIC_INDEXER_URL_295", undefined);
  vi.stubEnv("NEXT_PUBLIC_INDEXER_URL_8453", undefined);
  vi.stubEnv("NEXT_PUBLIC_INDEXER_URL", "https://legacy.example.test");
  const { getChainConfig } = await import("./chains");
  expect(getChainConfig(296)?.indexerUrl).toBe("http://127.0.0.1:8787/");
  expect(getChainConfig(84532)?.indexerUrl).toBe("http://127.0.0.1:8788/");
  expect(getChainConfig(295)?.indexerUrl).toBeUndefined();
  expect(getChainConfig(8453)?.indexerUrl).toBeUndefined();
});

it("falls back to the public testnet indexers when no endpoint is set", async () => {
  vi.resetModules();
  for (const id of ["296", "84532", "295", "8453"]) vi.stubEnv(`NEXT_PUBLIC_INDEXER_URL_${id}`, undefined);
  const { getChainConfig } = await import("./chains");
  expect(getChainConfig(296)?.indexerUrl).toBe("https://indexer-hedera.frogfarm.xyz/");
  expect(getChainConfig(84532)?.indexerUrl).toBe("https://indexer-base.frogfarm.xyz/");
  expect(getChainConfig(295)?.indexerUrl).toBeUndefined();
  expect(getChainConfig(8453)?.indexerUrl).toBeUndefined();
});
