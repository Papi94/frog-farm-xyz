import { decodeFunctionData, encodeFunctionResult, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import { expect, it, vi } from "vitest";
import { frogVaultAbi } from "@/abi";
import { baseSepoliaConfig, hederaTestnetConfig } from "@/config/chains";
import { getHireRegistry } from "@/config/hireRegistry";
import { encodeTokenPair, routeHash } from "@/lib/route";
import { buildSignedHirePlan, createInitialHireDraft } from "@/lib/hireSettings";
import { isLivePermit } from "@/lib/policy";
import { checkHireRoutes, readActiveHirePermit, readHireSnapshot, readLiveHireGrantIds, type HireSnapshot } from "./chainFacts";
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

it("retains dormant authority in the complete pinned Replace grant set", async () => {
  const nowSeconds = 1000n;
  const live = { operator, expiry: 1200n, revoked: false, maxExecutionsPerWindow: 2, executionsInWindow: 2,
    totalBudget: 100n, spent: 0n };
  const grants = [live, { ...live, spent: 100n }, { ...live, revoked: true }, { ...live, expiry: nowSeconds },
    { ...live, expiry: nowSeconds - 1n }, { ...live, operator: owner }];
  expect(grants.slice(0, 5).map((grant) => isLivePermit(grant, nowSeconds))).toEqual([true, true, false, false, false]);
  const readContract = vi.fn(async ({ functionName, args }: { functionName: string; args: readonly [bigint] }) =>
    functionName === "grantInvalidated" ? false : grants[Number(args[0] - 1n)]);
  const client = { readContract } as unknown as PublicClient;
  await expect(readLiveHireGrantIds(client, { vault, operator, snapshot: { blockNumber: 100n, nowSeconds, firstGrantId: 7n } }))
    .resolves.toEqual([1n, 2n]);
  expect(readContract.mock.calls.filter(([{ functionName }]) => functionName === "getGrant")).toHaveLength(6);
  expect(readContract.mock.calls.every(([request]) => Reflect.get(request, "blockNumber") === 100n)).toBe(true);
});

it("quotes the new Base Sepolia v3 grants after a leading revoke without shifting their simulated floors", async () => {
  const config = baseSepoliaConfig;
  const market = getHireRegistry(config);
  const stable = market.settlement!;
  const asset = market.assets[0];
  const feedPrices = new Map([stable, asset].map((token) => [token.address.toLowerCase(), {
    answer: token === stable ? 100_000_000n : 200_000_000_000n, decimals: 8, updatedAt: 1000n,
  }]));
  const snapshot: HireSnapshot = { blockNumber: 200n, nowSeconds: 1000n, owner, vault, operator, firstGrantId: 9n, prices: feedPrices, checks: [] };
  const plan = buildSignedHirePlan({ mode: "hire", draft: createInitialHireDraft({ farmhand: "weathervane", stable, initialAssets: [asset] }),
    registry: market, snapshot, liveGrantIds: [3n], replaceGrantIds: [3n] });
  const v3 = config.uniswapV3!;
  const factory: Address = "0x4444444444444444444444444444444444444444";
  const quoter = parseAbi(["function quoteExactInput(bytes path, uint256 amountIn) returns (uint256, uint160[], uint32[], uint256)"]);
  const readContract = vi.fn(async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
    if (functionName === "router") return v3.swapRouter02;
    if (functionName === "factory") return factory;
    if (functionName === "liquidity") return 100n;
    if (functionName === "getPool") {
      const pool = v3.pools.find(({ fee }) => fee === args?.[2]);
      expect(pool).toBeDefined();
      return pool!.address;
    }
    throw new Error(`Unexpected read: ${functionName}`);
  });
  const call = vi.fn(async ({ to, data, blockNumber }: { to: Address; data: Hex; blockNumber: bigint }) => {
    expect(blockNumber).toBe(snapshot.blockNumber);
    if (to === v3.quoterV2) {
      const quote = decodeFunctionData({ abi: quoter, data });
      const grant = plan.grants.find(({ route }) => route === quote.args[0]);
      expect(grant?.params.maxAmountPerTrade).toBe(quote.args[1]);
      return { data: encodeFunctionResult({ abi: quoter, functionName: "quoteExactInput", result: [grant?.side === "buy" ? 90n : 900n, [], [], 1n] }) };
    }
    expect(to).toBe(vault);
    const multicall = decodeFunctionData({ abi: frogVaultAbi, data });
    expect(multicall.functionName).toBe("multicall");
    if (multicall.functionName !== "multicall") throw new Error("Expected multicall");
    const inner = multicall.args[0].map((data) => decodeFunctionData({ abi: frogVaultAbi, data }));
    expect(inner.map(({ functionName }) => functionName)).toEqual(["revoke", "setAdapter", "setTokens", "grant", "priceFloor", "priceFloor"]);
    expect(inner[0].args).toEqual([[3n]]);
    expect(inner.slice(4).map(({ args }) => args)).toEqual(plan.grants.map(({ params }, i) => [9n + BigInt(i), params.maxAmountPerTrade]));
    const floors = [100n, 800n].map((floor) => encodeFunctionResult({ abi: frogVaultAbi, functionName: "priceFloor", result: [true, floor] }));
    return { data: encodeFunctionResult({ abi: frogVaultAbi, functionName: "multicall", result: ["0x", "0x", "0x", "0x", ...floors] }) };
  });
  const client = { readContract, call } as unknown as PublicClient;
  const checks = await checkHireRoutes(client, config, market, snapshot, plan.transaction.calls, plan.grants);
  expect(checks.map(({ side, code }) => [side, code])).toEqual([
    ["buy", "route-exists"], ["buy", "price-blocked"], ["sell", "route-exists"], ["sell", "quote-passes"],
  ]);
  expect(call).toHaveBeenCalledTimes(3);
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
    if (functionName === "grantInvalidated") return false;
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
