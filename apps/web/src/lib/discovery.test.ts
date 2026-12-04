import { expect, it, vi } from "vitest";
import type { Address, PublicClient } from "viem";
import { baseSepoliaConfig } from "@/config/chains";
import { fetchOwnedVaults, scanLogRanges } from "./chainReads";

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
    items: [{ vault: transferredIn, blockNumber: 91n }], fromBlock: 90n, toBlock: 100n,
  });
  expect(getLogs).toHaveBeenCalledWith(expect.objectContaining({ address: factory, fromBlock: 90n, toBlock: 100n }));
  expect(readContract).toHaveBeenCalledTimes(2);
});
