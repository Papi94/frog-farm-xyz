import { afterEach, expect, it, vi } from "vitest";
import { ContractFunctionZeroDataError, type Address, type PublicClient } from "viem";
import { baseSepoliaConfig } from "@/config/chains";
import { fetchOwnedVaults, scanLogRanges, verifyVaultOrigin } from "./chainReads";
import { readIndexerVaultCreatedBlock } from "./hooks";

afterEach(() => vi.unstubAllGlobals());

/** A pre-hardening factory: isVault returns no data, so origin checks fall back to VaultCreated logs. */
const legacyFactory = () => vi.fn().mockRejectedValue(new ContractFunctionZeroDataError({ functionName: "isVault" }));

it("splits an RPC-rejected range without losing the first or last block", async () => {
  const read = vi.fn(async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
    if (toBlock - fromBlock >= 2n) throw new Error("eth_getLogs is limited to a 2 range");
    return Array.from({ length: Number(toBlock - fromBlock + 1n) }, (_, i) => fromBlock + BigInt(i));
  });
  expect(await scanLogRanges([{ fromBlock: 100n, toBlock: 104n }], read)).toEqual([100n, 101n, 102n, 103n, 104n]);
  const unavailable = vi.fn().mockRejectedValue(new Error("provider unavailable"));
  await expect(scanLogRanges([{ fromBlock: 100n, toBlock: 104n }], unavailable)).rejects.toThrow("provider unavailable");
  expect(unavailable).toHaveBeenCalledTimes(1);
});

it("includes transferred-in farms, excludes former holdings, and reads from deployment through head", async () => {
  const factory: Address = "0x1111111111111111111111111111111111111111";
  const owner = "0x2222222222222222222222222222222222222222";
  const other = "0x3333333333333333333333333333333333333333";
  const transferredIn = "0x4444444444444444444444444444444444444444";
  const transferredOut = "0x5555555555555555555555555555555555555555";
  const getLogs = vi.fn().mockResolvedValue([
    { address: factory, args: { vault: transferredIn, owner: other }, blockNumber: 91n },
    { address: factory, args: { vault: transferredOut, owner }, blockNumber: 92n },
    { address: other, args: { vault: other, owner }, blockNumber: 93n },
  ]);
  const readContract = vi.fn(async ({ address }) => address === transferredIn ? owner : other);
  const client = { getBlockNumber: vi.fn().mockResolvedValue(100n), getLogs, readContract } as unknown as PublicClient;
  const config = { ...baseSepoliaConfig, factory, factoryDeployBlock: 90n, maxScanBlocks: 5n };
  await expect(fetchOwnedVaults(client, config, owner)).resolves.toEqual({
    items: [{ vault: transferredIn, blockNumber: 91n }], fromBlock: 90n, toBlock: 100n, partial: false,
  });
  expect(getLogs).toHaveBeenCalledWith(expect.objectContaining({ address: factory, fromBlock: 90n, toBlock: 100n }));
  expect(readContract).toHaveBeenCalledTimes(2);
});


const factory: Address = "0x1111111111111111111111111111111111111111";
const owner: Address = "0x2222222222222222222222222222222222222222";
const vault: Address = "0x3333333333333333333333333333333333333333";
const boundedConfig = {
  ...baseSepoliaConfig,
  factory,
  factoryDeployBlock: 50n,
  logChunkBlocks: 10n,
  factoryScanLimits: { originChunks: 1, discoveryChunks: 2, rpcRequests: 4 },
};

it("returns owned vaults from the newest configured discovery window and flags older history", async () => {
  const getLogs = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([
    { address: factory, args: { vault, owner }, blockNumber: 99n },
  ]);
  const readContract = vi.fn().mockResolvedValue(owner);
  const client = { getBlockNumber: vi.fn().mockResolvedValue(100n), getLogs, readContract } as unknown as PublicClient;
  await expect(fetchOwnedVaults(client, boundedConfig, owner)).resolves.toEqual({
    items: [{ vault, blockNumber: 99n }], fromBlock: 81n, toBlock: 100n, partial: true,
  });
  expect(getLogs.mock.calls.map(([{ fromBlock, toBlock }]) => [fromBlock, toBlock])).toEqual([[81n, 90n], [91n, 100n]]);
  expect(readContract).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ address: vault, functionName: "owner" }));

  getLogs.mockReset().mockResolvedValue([]);
  await expect(fetchOwnedVaults(client, boundedConfig, owner)).resolves.toEqual({
    items: [], fromBlock: 81n, toBlock: 100n, partial: true,
  });
});

it("checks only the newest configured origin window and verifies a recent factory event", async () => {
  const getLogs = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([
    { address: factory, args: { vault, owner }, blockNumber: 95n, transactionHash: null },
  ]);
  const client = { readContract: legacyFactory(), getCode: vi.fn().mockResolvedValue("0x6080"), getBlockNumber: vi.fn().mockResolvedValue(100n), getLogs } as unknown as PublicClient;
  await expect(verifyVaultOrigin(client, boundedConfig, vault)).resolves.toMatchObject({
    status: "unverified", partial: true, reason: expect.stringContaining("Earlier blocks were outside the scan window"),
  });
  await expect(verifyVaultOrigin(client, boundedConfig, vault)).resolves.toMatchObject({
    status: "verified", factory, createdFor: owner, blockNumber: 95n,
  });
  expect(getLogs).toHaveBeenCalledTimes(2);
  for (const [query] of getLogs.mock.calls) {
    expect(query).toMatchObject({ address: factory, args: { vault }, fromBlock: 91n, toBlock: 100n });
  }
});

it("fails closed when provider range splits use the configurable origin request budget", async () => {
  const getLogs = vi.fn().mockRejectedValue(new Error("eth_getLogs is limited to a 1 range"));
  const client = { readContract: legacyFactory(), getCode: vi.fn().mockResolvedValue("0x6080"), getBlockNumber: vi.fn().mockResolvedValue(100n), getLogs } as unknown as PublicClient;
  const config = { ...boundedConfig, factoryScanLimits: { ...boundedConfig.factoryScanLimits, rpcRequests: 2 } };
  await expect(verifyVaultOrigin(client, config, vault)).resolves.toMatchObject({
    status: "unverified", partial: true, reason: expect.stringContaining("RPC request limit"),
  });
  expect(getLogs).toHaveBeenCalledTimes(2);
});

it("verifies in one getLogs call when given a valid hintBlock and falls back cleanly on a stale hint (L1)", async () => {
  const getLogs = vi.fn(async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
    if (fromBlock <= 142n && toBlock >= 142n) {
      return [{ address: factory, args: { vault, owner }, blockNumber: 142n, transactionHash: "0xabc" }];
    }
    return [];
  });
  const getBlockNumber = vi.fn().mockResolvedValue(200n);
  const client = {
    getCode: vi.fn().mockResolvedValue("0x6080"),
    readContract: legacyFactory(),
    getBlockNumber,
    getLogs,
  } as unknown as PublicClient;
  const multiConfig = {
    ...baseSepoliaConfig,
    factory,
    factoryDeployBlock: 50n,
    logChunkBlocks: 10n,
    factoryScanLimits: { originChunks: 40, discoveryChunks: 40, rpcRequests: 40 },
  };

  // Exact hintBlock verifies directly on-chain in 1 getLogs call without scanning or fetching latest block.
  await expect(verifyVaultOrigin(client, multiConfig, vault, { hintBlock: 142n })).resolves.toMatchObject({
    status: "verified", factory, createdFor: owner, blockNumber: 142n,
  });
  expect(getLogs).toHaveBeenCalledTimes(1);
  expect(getBlockNumber).not.toHaveBeenCalled();

  // A stale/wrong hintBlock falls through to the bounded scan and still verifies.
  getLogs.mockClear();
  getBlockNumber.mockClear();
  await expect(verifyVaultOrigin(client, multiConfig, vault, { hintBlock: 80n })).resolves.toMatchObject({
    status: "verified", factory, createdFor: owner, blockNumber: 142n,
  });
  expect(getBlockNumber).toHaveBeenCalledTimes(1);
});

it("stops scanning early once VaultCreated is found across many chunks (L1)", async () => {
  const getLogs = vi.fn(async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
    if (fromBlock <= 298n && toBlock >= 298n) {
      return [{ address: factory, args: { vault, owner }, blockNumber: 298n, transactionHash: "0xdef" }];
    }
    return [];
  });
  const client = {
    getCode: vi.fn().mockResolvedValue("0x6080"),
    readContract: legacyFactory(),
    getBlockNumber: vi.fn().mockResolvedValue(300n),
    getLogs,
  } as unknown as PublicClient;
  const largeConfig = {
    ...baseSepoliaConfig,
    factory,
    factoryDeployBlock: 1n,
    logChunkBlocks: 10n,
    factoryScanLimits: { originChunks: 50, discoveryChunks: 50, rpcRequests: 50 },
  };

  // 30 chunks exist (1..300), but newest-first interleaved early-exit matches in the first concurrent wave (<= 6 calls).
  await expect(verifyVaultOrigin(client, largeConfig, vault)).resolves.toMatchObject({
    status: "verified", factory, createdFor: owner, blockNumber: 298n,
  });
  expect(getLogs.mock.calls.length).toBeLessThanOrEqual(6);
});

it("reads advisory createdBlock hints from GET /v1/vaults/{vault} and ignores malformed or mismatched responses (L1)", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        address: vault.toLowerCase(),
        owner: owner.toLowerCase(),
        creator: owner.toLowerCase(),
        createdBlock: 43930021,
        createdAt: 1796407600,
        createdTx: "0xabc",
      }),
    )
    .mockResolvedValueOnce(Response.json({ address: owner.toLowerCase(), createdBlock: 43930021 }))
    .mockResolvedValueOnce(Response.json({ error: "unknown-vault" }, { status: 404 }))
    .mockRejectedValueOnce(new Error("offline"));
  vi.stubGlobal("fetch", fetch);

  await expect(
    readIndexerVaultCreatedBlock({ indexerUrl: "https://indexer.example" }, vault),
  ).resolves.toBe(43930021n);
  expect(fetch.mock.calls[0][0].pathname).toBe(`/v1/vaults/${vault.toLowerCase()}`);

  // Mismatched vault address, 404, and network errors all degrade safely to undefined (full RPC scan fallback).
  await expect(
    readIndexerVaultCreatedBlock({ indexerUrl: "https://indexer.example" }, vault),
  ).resolves.toBeUndefined();
  await expect(
    readIndexerVaultCreatedBlock({ indexerUrl: "https://indexer.example" }, vault),
  ).resolves.toBeUndefined();
  await expect(
    readIndexerVaultCreatedBlock({ indexerUrl: "https://indexer.example" }, vault),
  ).resolves.toBeUndefined();
  await expect(readIndexerVaultCreatedBlock({}, vault)).resolves.toBeUndefined();
});

it("skips the lazy hintBlock indexer lookup whenever factoryIsVault answers true or false", async () => {
  const hintResolver = vi.fn(async () => 250n);

  const yesClient = {
    getCode: vi.fn().mockResolvedValue("0x6080"),
    readContract: vi.fn().mockResolvedValue(true),
    getBlockNumber: vi.fn(),
    getLogs: vi.fn(),
  } as unknown as PublicClient;
  await expect(
    verifyVaultOrigin(yesClient, { ...baseSepoliaConfig, factory, factoryDeployBlock: 100n }, vault, {
      hintBlock: hintResolver,
    }),
  ).resolves.toMatchObject({ status: "verified", factory });
  expect(hintResolver).not.toHaveBeenCalled();

  const noClient = {
    getCode: vi.fn().mockResolvedValue("0x6080"),
    readContract: vi.fn().mockResolvedValue(false),
    getBlockNumber: vi.fn(),
    getLogs: vi.fn(),
  } as unknown as PublicClient;
  await expect(
    verifyVaultOrigin(noClient, { ...baseSepoliaConfig, factory, factoryDeployBlock: 100n }, vault, {
      hintBlock: hintResolver,
    }),
  ).resolves.toMatchObject({ status: "unverified" });
  expect(hintResolver).not.toHaveBeenCalled();

  // Only when isVault is unavailable (pre-hardening factory) does verifyVaultOrigin invoke the lazy hintBlock callback.
  const fallbackClient = {
    getCode: vi.fn().mockResolvedValue("0x6080"),
    readContract: legacyFactory(),
    getBlockNumber: vi.fn(),
    getLogs: vi.fn().mockResolvedValue([
      { address: factory, args: { vault, owner }, blockNumber: 250n, transactionHash: "0xabc" },
    ]),
  } as unknown as PublicClient;
  await expect(
    verifyVaultOrigin(fallbackClient, { ...baseSepoliaConfig, factory, factoryDeployBlock: 100n }, vault, {
      hintBlock: hintResolver,
    }),
  ).resolves.toMatchObject({ status: "verified", factory, blockNumber: 250n });
  expect(hintResolver).toHaveBeenCalledTimes(1);
});
