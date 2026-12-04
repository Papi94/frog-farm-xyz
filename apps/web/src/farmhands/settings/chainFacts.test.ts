import { encodeFunctionResult, type Address, type PublicClient } from "viem";
import { expect, it, vi } from "vitest";
import { frogVaultAbi } from "@/abi";
import { hederaTestnetConfig } from "@/config/chains";
import { getHireRegistry } from "@/config/hireRegistry";
import { encodeTokenPair, routeHash } from "@/lib/route";
import { checkHireRoutes, readActiveHirePermit, readHireSnapshot, type HireSnapshot } from "./chainFacts";
import type { BuiltGrant } from "../stockTrader";

const registry = getHireRegistry(hederaTestnetConfig);
const [asset] = registry.assets;
const stable = registry.settlement!;
const vault: Address = "0x1111111111111111111111111111111111111111";
const owner: Address = "0x2222222222222222222222222222222222222222";
const operator: Address = "0x3333333333333333333333333333333333333333";

it("checks feed rounds, token precision, and operator funding against the same block", async () => {
  const now = 1_000_000n;
  const readContract = vi.fn(async ({ functionName, address }: { functionName: string; address: Address }) => {
    if (functionName === "owner") return owner;
    if (functionName === "nextGrantId") return 1n;
    if (functionName === "balanceOf") return 12n;
    if (functionName === "latestRoundData") return [1n, 100n, 0n, address === asset.feed.address ? 1n : now - 1n, 1n];
    return address === stable.address ? 6 : 8;
  });
  const getBalance = vi.fn().mockResolvedValue(0n);
  const client = { getBlock: vi.fn().mockResolvedValue({ number: 100n, timestamp: now }), getBalance, readContract } as unknown as PublicClient;
  const result = await readHireSnapshot(client, { vault, owner, operator, tokens: [stable, asset], stable });
  expect(result.snapshot?.prices.has(stable.address.toLowerCase())).toBe(true);
  expect(result.snapshot?.prices.has(asset.address.toLowerCase())).toBe(false);
  expect(result.checks).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "feed-fresh", token: stable.address }),
    expect.objectContaining({ code: "feed-stale", token: asset.address, severity: "blocking" }),
    expect.objectContaining({ code: "operator-unfunded", severity: "warning" }),
  ]));
  expect(getBalance).toHaveBeenCalledWith({ address: operator, blockNumber: 100n });
  expect(readContract.mock.calls.every(([params]) => Reflect.get(params, "blockNumber") === 100n)).toBe(true);
});

it("compares the Hedera adapter quote and its inventory with the vault floor", async () => {
  const snapshot: HireSnapshot = { blockNumber: 100n, nowSeconds: 1_000n, owner, vault, operator, firstGrantId: 1n, prices: new Map(), checks: [] };
  const route = encodeTokenPair(stable.address, asset.address);
  const grant: BuiltGrant = { side: "buy", route, encoding: "token-pair", params: {
    tokenIn: stable.address, tokenOut: asset.address, operator, adapter: registry.adapter!.address,
    expiry: 6_000n, routeHashes: [routeHash(route)], windowSeconds: 21_600, maxExecutionsPerWindow: 1,
    maxAmountPerTrade: 1_000_000n, totalBudget: 5_000_000n,
  } };
  const floor = encodeFunctionResult({ abi: frogVaultAbi, functionName: "priceFloor", result: [true, 100n] });
  const data = encodeFunctionResult({ abi: frogVaultAbi, functionName: "multicall", result: [floor] });
  const call = vi.fn().mockResolvedValue({ data });
  const readContract = vi.fn(async ({ functionName }: { functionName: string }) =>
    functionName === "feeds" ? [asset.feed.address, 90_000] : functionName === "quote" ? 90n : 80n);
  const client = { call, readContract } as unknown as PublicClient;
  const checks = await checkHireRoutes(client, hederaTestnetConfig, registry, snapshot, [], [grant]);
  expect(checks.map(({ code }) => code)).toEqual(["route-exists", "price-blocked", "inventory-low"]);
  expect(checks[1].text).toContain("tWBTC buys are blocked by the price check right now");
  expect(call).toHaveBeenCalledWith(expect.objectContaining({ account: owner, to: vault, blockNumber: 100n }));
});

it("treats a price check that is off as a quote-bounded pass, and a missing floor read as unavailable", async () => {
  const snapshot: HireSnapshot = { blockNumber: 100n, nowSeconds: 1_000n, owner, vault, operator, firstGrantId: 1n, prices: new Map(), checks: [] };
  const route = encodeTokenPair(stable.address, asset.address);
  const grant: BuiltGrant = { side: "buy", route, encoding: "token-pair", params: {
    tokenIn: stable.address, tokenOut: asset.address, operator, adapter: registry.adapter!.address,
    expiry: 6_000n, routeHashes: [routeHash(route)], windowSeconds: 21_600, maxExecutionsPerWindow: 1,
    maxAmountPerTrade: 1_000_000n, totalBudget: 5_000_000n,
  } };
  const floor = encodeFunctionResult({ abi: frogVaultAbi, functionName: "priceFloor", result: [false, 0n] });
  const data = encodeFunctionResult({ abi: frogVaultAbi, functionName: "multicall", result: [floor] });
  const readContract = vi.fn(async ({ functionName }: { functionName: string }) =>
    functionName === "feeds" ? [asset.feed.address, 90_000] : functionName === "quote" ? 90n : 1_000n);
  const off = await checkHireRoutes({ call: vi.fn().mockResolvedValue({ data }), readContract } as unknown as PublicClient,
    hederaTestnetConfig, registry, snapshot, [], [grant]);
  expect(off.map(({ code, severity }) => [code, severity])).toEqual([["route-exists", "ok"], ["price-check-off", "ok"]]);
  expect(off[1].text).toContain("Price check off for tWBTC buys; trades use your slippage limit below a fresh quote.");

  const failed = await checkHireRoutes({ call: vi.fn().mockRejectedValue(new Error("rpc")), readContract } as unknown as PublicClient,
    hederaTestnetConfig, registry, snapshot, [], [grant]);
  expect(failed.map(({ code }) => code)).toEqual(["route-exists", "quote-unavailable"]);
});

it("finds the newest active grant for a settings-only update and skips revoked or foreign grants", async () => {
  const now = 1_000n;
  const adapter = registry.adapter!.address;
  const readContract = vi.fn(async ({ functionName, args }: { functionName: string; args?: readonly (Address | bigint)[]; blockNumber: bigint }) => {
    if (functionName === "nextGrantId") return 4n;
    if (functionName === "getToken") return {
      allowed: true, oracleCheckDisabled: false, feed: args?.[0] === stable.address ? stable.feed.address : asset.feed.address,
      maxSpreadBps: 100, maxStaleness: 90_000,
    };
    if (functionName === "latestRoundData") return [1n, 100n, 0n, now - 1n, 1n];
    if (functionName === "isAdapterEnabled") return true;
    expect(functionName).toBe("getGrant");
    const id = args?.[0];
    return {
      operator: id === 3n ? owner : operator, adapter,
      revoked: id === 2n,
      expiry: now + 1_000n,
      tokenIn: stable.address, tokenOut: asset.address,
      maxAmountPerTrade: 12n, totalBudget: 20n, maxExecutionsPerWindow: 1, windowSeconds: 21_600,
    };
  });
  const client = { getBlock: vi.fn().mockResolvedValue({ number: 100n, timestamp: now }), readContract } as unknown as PublicClient;
  const context = await readActiveHirePermit(client, {
    vault, operator, chainId: 296, stableDecimals: stable.decimals, pairs: [{ in: stable.address, out: asset.address }], updateAdapter: adapter,
  });
  expect(context?.grants).toEqual([{ grantId: "1", in: stable.address, out: asset.address, adapter, adapterEnabled: true, maxAmountPerTrade: "12",
    totalBudget: "20", expiry: 2000, revoked: false, maxExecutionsPerWindow: 1, windowSeconds: 21600 }]);
  expect(context?.tokens).toEqual([stable, asset].map(({ address, feed }) => ({
    address, allowed: true, oracleCheckDisabled: false, feed: feed.address, maxSpreadBps: 100, maxStaleness: 90_000,
    feedUpdatedAt: 999, feedAnswer: "100", feedRoundValid: true,
  })));
  expect(context?.updateAdapterEnabled).toBe(true);
  expect(readContract.mock.calls.filter(([{ functionName }]) => functionName === "isAdapterEnabled")).toHaveLength(1);
  expect(readContract.mock.calls.every(([{ blockNumber }]) => blockNumber === 100n)).toBe(true);
});
