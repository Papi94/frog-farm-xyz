import { expect, it, vi } from "vitest";
import { ContractFunctionZeroDataError, type Address, type PublicClient } from "viem";
import { baseSepoliaConfig } from "@/config/chains";
import { fetchOwnedVaults, scanLogRanges, verifyVaultOrigin } from "./chainReads";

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
