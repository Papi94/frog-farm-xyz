import type { Address, PublicClient } from "viem";
import { expect, it, vi } from "vitest";
import type { FillsLedger } from "./indexer";
import { positionProgress, readCostBasisPrices } from "./progress";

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
  expect(prices).toEqual(staleStable ? { kind: "not-priced", token: stable, reason: "feed-stale" } : { kind: "priced", prices: {
    stableE8: 99_000_000n, assetE8: 5_000_000_000_000n, stableDecimals: 6, assetDecimals: 8,
  } });
  expect(readContract.mock.calls).toHaveLength(8);
  expect(readContract.mock.calls.every(([{ blockNumber }]) => blockNumber === 120n)).toBe(true);
});

function priceClient(token: (address: Address) => { oracleCheckDisabled: boolean; feed: Address; maxStaleness: number }) {
  const readContract = vi.fn(async ({ address, functionName, args }: { address: Address; functionName: string; args?: Address[] }) => {
    if (functionName === "getToken") return { allowed: true, maxSpreadBps: 100, ...token(args![0]) };
    if (functionName === "latestRoundData") {
      return [1n, address === stableFeed ? 100_000_000n : 5_000_000_000_000n, now - 30n, now - 30n, 1n];
    }
    if (functionName === "decimals") return address === stable ? 6 : 8;
    throw new Error(`Unexpected call: ${functionName}`);
  });
  return { client: { readContract, getBlock: vi.fn().mockResolvedValue({ number: 120n, timestamp: now }) } as unknown as PublicClient, readContract };
}

it("prices with the configured feed when the price check is off", async () => {
  const { client } = priceClient((token) => ({
    oracleCheckDisabled: true, feed: token === stable ? stableFeed : assetFeed, maxStaleness: 0,
  }));
  expect(await readCostBasisPrices(client, { vault, stable, asset })).toEqual({ kind: "priced", prices: {
    stableE8: 100_000_000n, assetE8: 5_000_000_000_000n, stableDecimals: 6, assetDecimals: 8,
  } });
});

it("reports a token with the price check off and no feed as not priced, never zero", async () => {
  const { client, readContract } = priceClient((token) => ({
    oracleCheckDisabled: token === asset, feed: token === stable ? stableFeed : "0x0000000000000000000000000000000000000000", maxStaleness: token === asset ? 0 : 3600,
  }));
  const read = await readCostBasisPrices(client, { vault, stable, asset });
  expect(read).toEqual({ kind: "not-priced", token: asset, reason: "no-feed" });
  expect(readContract.mock.calls.some(([call]) => call.functionName === "latestRoundData" && call.address === "0x0000000000000000000000000000000000000000")).toBe(false);

  const ledger: FillsLedger = { fills: [], count: 0, byGrant: [], fingerprint: "0x00" } as unknown as FillsLedger;
  const progress = positionProgress(ledger, { vault, stable, asset, buyGrantId: 1n, sellGrantId: 2n, upPct: 20 }, read);
  expect(progress.atCurrentPrice).toBeUndefined();
  expect(progress.valuation).toEqual({ kind: "not-priced", token: asset, reason: "no-feed" });
});
