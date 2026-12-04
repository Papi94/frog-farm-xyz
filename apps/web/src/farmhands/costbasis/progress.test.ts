import type { Address, PublicClient } from "viem";
import { expect, it, vi } from "vitest";
import { readCostBasisPrices } from "./progress";

const vault = "0x1111111111111111111111111111111111111111";
const stable = "0x2222222222222222222222222222222222222222";
const asset = "0x3333333333333333333333333333333333333333";
const stableFeed = "0x4444444444444444444444444444444444444444";
const assetFeed = "0x5555555555555555555555555555555555555555";
const now = 100_000n;

it.each([false, true])("reads both vault feeds at the same block (stale stable: %j)", async (staleStable) => {
  const readContract = vi.fn(async ({ address, functionName, args }: {
    address: Address; functionName: string; args?: Address[]; blockNumber: bigint;
  }) => {
    if (functionName === "getToken") return {
      allowed: true, oracleCheckDisabled: false, feed: args?.[0] === stable ? stableFeed : assetFeed, maxStaleness: 3600,
    };
    if (functionName === "latestRoundData") {
      const updatedAt = address === stableFeed && staleStable ? now - 3601n : now - 30n;
      return [1n, address === stableFeed ? 990_000_000_000_000_000n : 5_000_000_000_000n, updatedAt, updatedAt, 1n];
    }
    if (functionName === "decimals") return address === stableFeed ? 18 : address === stable ? 6 : 8;
    throw new Error(`Unexpected call: ${functionName}`);
  });
  const client = { readContract, getBlock: vi.fn().mockResolvedValue({ number: 120n, timestamp: now }) } as unknown as PublicClient;
  const prices = await readCostBasisPrices(client, { vault, stable, asset });
  expect(prices).toEqual(staleStable ? undefined : {
    stableE8: 99_000_000n, assetE8: 5_000_000_000_000n, stableDecimals: 6, assetDecimals: 8,
  });
  expect(readContract.mock.calls).toHaveLength(8);
  expect(readContract.mock.calls.every(([{ blockNumber }]) => blockNumber === 120n)).toBe(true);
});
