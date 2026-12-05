import { afterEach, expect, it, vi } from "vitest";
import { decodeFunctionData, encodeFunctionResult, numberToHex, parseAbi, zeroAddress, type Address, type Hex } from "viem";
import { aggregatorV3Abi, erc20Abi, frogVaultAbi } from "@/abi";
import { getHireRegistry } from "@/config/hireRegistry";
import { baseConfig, hederaTestnetConfig } from "@/config/chains";
import { createInitialHireDraft } from "@/lib/hireSettings";
import settings from "../../../../../schemas/examples/farmhands/balancer.v1/valid/hedera-half-btc.json";
import { prepareHireReview, unboundedPriceChecks, type HireScope } from "./prepare";
import trenchDigger from "../../../../../schemas/examples/farmhands/trench-digger.v1/valid/hedera-btc-drop.json";
import takeProfit from "../../../../../schemas/examples/farmhands/trench-digger.v2/valid/take-profit-stop.json";
import disallowedToken from "../../../../../schemas/examples/farmhands/trench-digger.v1/rules/token-not-allowed.json";
import highSpread from "../../../../../schemas/examples/farmhands/trench-digger.v1/rules/spread-above-default.json";
import highStaleness from "../../../../../schemas/examples/farmhands/trench-digger.v1/rules/staleness-above-default.json";
import staleFeed from "../../../../../schemas/examples/farmhands/trench-digger.v1/rules/feed-stale.json";
import invalidPrice from "../../../../../schemas/examples/farmhands/trench-digger.v1/rules/feed-answer-invalid.json";
import buyOnly from "../../../../../schemas/examples/farmhands/trench-digger.v1/rules/tokens-ok.json";
import priceCheckOff from "../../../../../schemas/examples/farmhands/weathervane.v2/rules/token-oracle-disabled.json";
import unboundedMainnet from "../../../../../schemas/examples/farmhands/trench-digger.v2/rules/unbounded-price-mainnet.json";
import unboundedSell from "../../../../../schemas/examples/farmhands/trench-digger.v2/rules/unbounded-price-sell-grant.json";
import * as basketBuilder from "./basket";
import type { WeathervaneSettings } from "./generated";
import { encodeSettingsSuffix } from "./suffix";
import { decodeSettingsTransaction } from "./transaction";
import { readFarmhandSettings, TRENCH_DIGGER_DEFAULTS, type SettingsPermitContext } from "./validation";

const scope: HireScope = {
  config: hederaTestnetConfig, vault: "0x1111111111111111111111111111111111111111",
  account: "0x2222222222222222222222222222222222222222", ownerActions: true,
};

it("validates historical Balancer settings and blocks new signing reviews for them", async () => {
  expect(readFarmhandSettings(settings)).toMatchObject({ ok: true });
  for (const review of await Promise.all([
    prepareHireReview(scope, { mode: "hire", settings, options: { comfort: "Standard" } }),
    prepareHireReview(scope, { mode: "settings-only", settings }),
  ])) {
    expect(review).toMatchObject({ simulation: "not-run", canSign: false, checks: [{ code: "farmhand-unavailable" }] });
    expect(review.transaction).toBeUndefined();
  }
});


const adapterAbi = parseAbi([
  "function feeds(address token) view returns (address feed, uint32 maxStaleness)",
  "function quote(address tokenIn, address tokenOut, uint256 amountIn) view returns (uint256)",
]);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type ActivePermitFixture = SettingsPermitContext & { disabledAdapter?: Address; grantAdapter?: Address; unreadableFeed?: string };

function mockHireRpc(scope: HireScope, settings: unknown, caps: readonly bigint[], permit?: ActivePermitFixture, active: readonly bigint[] = []) {
  const registry = getHireRegistry(scope.config);
  const stable = registry.settlement!;
  const [asset] = registry.assets;
  const tokens = [stable, ...registry.assets];
  const adapter = registry.adapter!.address;
  const now = BigInt(permit?.now ?? 1_798_761_600);
  const nextGrantId = permit ? BigInt(permit.grants.length + 1) : 7n;
  const simulated: { to: Address; from?: Address; data: Hex }[] = [];
  const quotes: (readonly [Address, Address, bigint])[] = [];

  vi.stubGlobal("fetch", vi.fn(async (_url: URL | string, init: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init.body)) as {
      id: number; method: string; params: unknown[];
    };
    const respond = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
      headers: { "content-type": "application/json" },
    });
    if (method === "eth_getBlockByNumber") return respond({ number: "0x64", timestamp: numberToHex(now), transactions: [] });
    if (method === "eth_getBalance") {
      expect([(params[0] as string).toLowerCase(), params[1]]).toEqual([scope.config.farmhandOperator?.toLowerCase(), "0x64"]);
      return respond("0x1");
    }
    expect(method).toBe("eth_call");
    const call = params[0] as { to: Address; from?: Address; data: Hex };
    if (call.to === scope.vault) {
      const decoded = decodeFunctionData({ abi: frogVaultAbi, data: call.data });
      if (decoded.functionName === "owner") {
        return respond(encodeFunctionResult({ abi: frogVaultAbi, functionName: "owner", result: scope.account! }));
      }
      if (decoded.functionName === "nextGrantId") {
        return respond(encodeFunctionResult({ abi: frogVaultAbi, functionName: "nextGrantId", result: nextGrantId }));
      }
      if (decoded.functionName === "grantInvalidated" || decoded.functionName === "requireOracle") return respond("0x");
      if (permit && decoded.functionName === "getGrant") {
        const grant = permit.grants.find(({ grantId }) => BigInt(grantId) === decoded.args[0])!;
        return respond(encodeFunctionResult({ abi: frogVaultAbi, functionName: "getGrant", result: {
          operator: scope.config.farmhandOperator!, adapter: permit.grantAdapter ?? adapter,
          tokenIn: grant.in as Address, tokenOut: grant.out as Address,
          maxAmountPerTrade: BigInt(grant.maxAmountPerTrade), totalBudget: BigInt(grant.totalBudget), spent: 0n,
          expiry: BigInt(grant.expiry), revoked: grant.revoked, maxExecutionsPerWindow: grant.maxExecutionsPerWindow,
          windowSeconds: grant.windowSeconds, windowStart: 0n, executionsInWindow: 0,
        } }));
      }
      if (decoded.functionName === "getGrant") {
        expect(params[1]).toBe("0x64");
        return respond(encodeFunctionResult({ abi: frogVaultAbi, functionName: "getGrant", result: {
          operator: scope.config.farmhandOperator!, adapter, tokenIn: stable.address, tokenOut: asset.address,
          maxAmountPerTrade: 50_000_000n, totalBudget: 100_000_000n, spent: 0n, expiry: now + 1_000n,
          revoked: !active.includes(decoded.args[0]), maxExecutionsPerWindow: 2, windowSeconds: 21_600,
          windowStart: 0n, executionsInWindow: 0,
        } }));
      }
      if (permit && decoded.functionName === "getToken") {
        const config = permit.tokens!.find(({ address }) => address === decoded.args[0].toLowerCase())!;
        return respond(encodeFunctionResult({ abi: frogVaultAbi, functionName: "getToken", result: { ...config, feed: config.feed as Address } }));
      }
      if (permit && decoded.functionName === "isAdapterEnabled") {
        const enabled = decoded.args[0].toLowerCase() !== permit.disabledAdapter?.toLowerCase();
        return respond(encodeFunctionResult({ abi: frogVaultAbi, functionName: "isAdapterEnabled", result: enabled }));
      }
      if (decoded.functionName === "multicall") {
        const [inner] = decoded.args;
        const last = decodeFunctionData({ abi: frogVaultAbi, data: inner.at(-1)! });
        if (last.functionName === "priceFloor") {
          const floorCalls = inner.map((data) => decodeFunctionData({ abi: frogVaultAbi, data })).filter(({ functionName }) => functionName === "priceFloor");
          expect(floorCalls.map(({ functionName, args }) => [functionName, args])).toEqual(
            caps.map((cap, index) => ["priceFloor", [nextGrantId + BigInt(index), cap]]),
          );
          const floor = encodeFunctionResult({ abi: frogVaultAbi, functionName: "priceFloor", result: [true, 196_000n] });
          return respond(encodeFunctionResult({ abi: frogVaultAbi, functionName: "multicall",
            result: [...inner.slice(0, inner.length - floorCalls.length).map((): Hex => "0x"), ...floorCalls.map(() => floor)] }));
        }
        simulated.push(call);
        expect(decodeSettingsTransaction(call.data).value).toEqual(settings);
        return respond(encodeFunctionResult({ abi: frogVaultAbi, functionName: "multicall", result: inner.map((): Hex => "0x") }));
      }
      throw new Error(`Unexpected vault function: ${decoded.functionName}`);
    }

    const to = call.to.toLowerCase();
    if (to === permit?.unreadableFeed) return respond("0x");
    const permitFeed = permit?.tokens?.find(({ feed }) => to === feed.toLowerCase());
    if (permitFeed && decodeFunctionData({ abi: aggregatorV3Abi, data: call.data }).functionName === "latestRoundData") {
      const updatedAt = BigInt(permitFeed.feedUpdatedAt!);
      return respond(encodeFunctionResult({ abi: aggregatorV3Abi, functionName: "latestRoundData",
        result: [1n, BigInt(permitFeed.feedAnswer!), updatedAt, updatedAt, 1n] }));
    }
    if (to === adapter.toLowerCase()) {
      const decoded = decodeFunctionData({ abi: adapterAbi, data: call.data });
      if (decoded.functionName === "feeds") {
        const token = tokens.find(({ address }) => address.toLowerCase() === decoded.args[0].toLowerCase())!;
        return respond(encodeFunctionResult({ abi: adapterAbi, functionName: "feeds", result: [token.feed.address, 90_000] }));
      }
      quotes.push(decoded.args);
      return respond(encodeFunctionResult({ abi: adapterAbi, functionName: "quote", result: 200_000n }));
    }

    const token = tokens.find(({ address, feed }) =>
      [address, feed.address].some((candidate) => candidate.toLowerCase() === to));
    if (!token) throw new Error(`Unexpected contract: ${call.to}`);
    if (to === token.feed.address.toLowerCase()) {
      if (decodeFunctionData({ abi: aggregatorV3Abi, data: call.data }).functionName === "decimals") {
        return respond(encodeFunctionResult({ abi: aggregatorV3Abi, functionName: "decimals", result: 8 }));
      }
      const price = token === stable ? 100_000_000n : token === asset ? 5_000_000_000_000n : 200_000_000_000n;
      return respond(encodeFunctionResult({ abi: aggregatorV3Abi, functionName: "latestRoundData", result: [1n, price, now - 1n, now - 1n, 1n] }));
    }
    if (decodeFunctionData({ abi: erc20Abi, data: call.data }).functionName === "decimals") {
      return respond(encodeFunctionResult({ abi: erc20Abi, functionName: "decimals", result: token.decimals }));
    }
    return respond(encodeFunctionResult({ abi: erc20Abi, functionName: "balanceOf", result: 1_000_000_000n }));
  }));

  return { simulated, quotes };
}

it("prepares and simulates a complete Trench Digger hire against mocked JSON-RPC", async () => {
  const settings = { ...trenchDigger, ...TRENCH_DIGGER_DEFAULTS };
  const signedSettings = { ...settings, schemaVersion: "2", rulebook: "trench-digger-2.0.0", exit: { mode: "hold" } };
  const { simulated, quotes } = mockHireRpc(scope, signedSettings, [100_000_000n]);
  const result = await prepareHireReview(scope, { mode: "hire", settings, options: { comfort: "Standard" } });
  expect(result).toMatchObject({ canSign: true, simulation: "passed", settings: signedSettings });
  expect(result.checks.map(({ code }) => code)).toEqual([
    "feed-fresh", "feed-fresh", "operator-funded", "route-exists", "quote-passes", "simulation-passed",
  ]);
  expect(result.transaction?.calls.map(({ functionName }) => functionName)).toEqual(["setAdapter", "setTokens", "grant"]);
  expect(result.permit?.grants.map(({ side }) => side)).toEqual(["buy"]);
  expect(quotes.map(([input, output, amount]) => [input.toLowerCase(), output.toLowerCase(), amount]))
    .toEqual([[settings.stable, settings.assets[0], 100_000_000n]]);
  expect(simulated).toEqual([{ from: scope.account, to: scope.vault, data: result.transaction?.data }]);
});

it("requires the exact live revoke set and simulates a signed replacement as one multicall", async () => {
  const registry = getHireRegistry(scope.config);
  const draft = createInitialHireDraft({ farmhand: "trench-digger", stable: registry.settlement, initialAssets: registry.assets.slice(0, 1) });
  const settings = {
    ...trenchDigger, schemaVersion: "2", rulebook: "trench-digger-2.0.0", buySize: draft.buySize,
    triggers: draft.triggers, cooldownHours: draft.cooldownHours, maxBuysPerDay: draft.maxBuysPerDay,
    newsGate: draft.newsGate, exit: draft.exit,
  };
  const { simulated } = mockHireRpc(scope, settings, [50_000_000n], undefined, [2n, 5n]);
  const stale = await prepareHireReview(scope, { mode: "hire", draft, replaceGrantIds: [2n] });
  expect(stale).toMatchObject({ canSign: false, simulation: "not-run" });
  expect(simulated).toEqual([]);

  const review = await prepareHireReview(scope, { mode: "hire", draft, replaceGrantIds: [5n, 2n] });
  expect(review).toMatchObject({ canSign: true, simulation: "passed", plan: { revokedGrantIds: [2n, 5n] } });
  expect(review.transaction?.calls.map(({ functionName }) => functionName)).toEqual(["revoke", "setAdapter", "setTokens", "grant"]);
  expect(simulated).toEqual([{ from: scope.account, to: scope.vault, data: review.transaction?.data }]);
});

it("validates a take-profit replacement against the sell grant it creates for a buy-only v1 plan", async () => {
  expect(readFarmhandSettings(buyOnly.settings, buyOnly.permit)).toMatchObject({ ok: true });
  const permit = { ...buyOnly.permit, tokens: buyOnly.permit.tokens.map((token) => token.address === takeProfit.stable
    ? { ...token, feedAnswer: "100000000" } : token) };
  const { simulated } = mockHireRpc(scope, takeProfit, [100_000_000n, 440_000n], permit);
  const update = await prepareHireReview(scope, { mode: "settings-only", settings: takeProfit });
  expect(update).toMatchObject({ canSign: false, simulation: "not-run", checks: [{ text: "Add an active sell permit for this asset." }] });
  const options = { comfort: "Standard" as const, overrides: { [takeProfit.assets[0]]: { buy: { budgetUsd: "200" } } } };
  const stacked = await prepareHireReview(scope, { mode: "hire", settings: takeProfit, options });
  expect(stacked).toMatchObject({ canSign: false, simulation: "not-run" });
  expect(simulated).toEqual([]);

  const review = await prepareHireReview(scope, { mode: "hire", settings: takeProfit, options, replaceGrantIds: [1n] });
  expect(review).toMatchObject({ canSign: true, simulation: "passed", settings: takeProfit, plan: { revokedGrantIds: [1n] } });
  expect(review.permit?.grants.map(({ side }) => side)).toEqual(["buy", "sell"]);
  const transaction = review.transaction!;
  const decoded = decodeSettingsTransaction(transaction.data);
  const encoded = encodeSettingsSuffix(review.settings);
  expect(decodeFunctionData({ abi: frogVaultAbi, data: decoded.inner[0] })).toEqual({ functionName: "revoke", args: [[1n]] });
  expect(decoded.inner).toEqual(transaction.inner);
  expect(decoded.value).toEqual(review.settings);
  expect(decoded.canonicalJson).toBe(encoded.canonicalJson);
  expect(decoded.settingsHash).toBe(encoded.settingsHash);
  expect(transaction.settingsHash).toBe(encoded.settingsHash);
  expect(transaction.data.endsWith(encoded.dataSuffix.slice(2))).toBe(true);
  expect(simulated).toEqual([{ from: scope.account, to: scope.vault, data: transaction.data }]);
});


const primaryAsset = getHireRegistry(scope.config).assets[0];
const secondaryAsset = {
  ...primaryAsset, address: "0x4444444444444444444444444444444444444444", symbol: "tWETH",
  feed: { ...primaryAsset.feed, address: "0x5555555555555555555555555555555555555555" },
} as const;
const weathervaneScope: HireScope = {
  ...scope, config: { ...scope.config, tokens: [...scope.config.tokens, secondaryAsset] },
};

it("sizes one exact take-profit sell grant per asset from its signed buy budget", async () => {
  const settings = { ...takeProfit, assets: [primaryAsset.address.toLowerCase(), secondaryAsset.address] };
  const { simulated } = mockHireRpc(weathervaneScope, settings, [100_000_000n, 440_000n, 100_000_000n, 11_000_000n]);
  const review = await prepareHireReview(weathervaneScope, { mode: "hire", settings, options: {
    comfort: "Standard", overrides: {
      [primaryAsset.address]: { buy: { budgetUsd: "200" } },
      [secondaryAsset.address]: { buy: { budgetUsd: "200" } },
    },
  } });

  expect(review).toMatchObject({ canSign: true, simulation: "passed", settings });
  expect(review.permit?.grants.map(({ side, params }) => [side, params.tokenIn.toLowerCase(), params.maxAmountPerTrade, params.totalBudget])).toEqual([
    ["buy", settings.stable, 100_000_000n, 200_000_000n],
    ["sell", settings.assets[0], 440_000n, 800_000n],
    ["buy", settings.stable, 100_000_000n, 200_000_000n],
    ["sell", settings.assets[1], 11_000_000n, 20_000_000n],
  ]);
  const [setAdapter, setTokens, grant] = review.transaction!.inner.map((data) => decodeFunctionData({ abi: frogVaultAbi, data }));
  expect([setAdapter.functionName, setTokens.functionName, grant.functionName]).toEqual(["setAdapter", "setTokens", "grant"]);
  expect(grant.args?.[0]).toEqual(review.permit?.grants.map(({ params }) => params));
  expect(review.permit?.limits.maxReviewTradeUsd).toBe("220");
  expect(simulated).toEqual([{ from: scope.account, to: scope.vault, data: review.transaction?.data }]);
});

function weathervaneSettings(secondaryTarget: number): WeathervaneSettings {
  return {
    schemaVersion: "1", farmhand: "weathervane", rulebook: "weathervane-btc-1.1.0", chainId: 296,
    stable: getHireRegistry(scope.config).settlement!.address.toLowerCase(),
    basket: [
      { asset: primaryAsset.address.toLowerCase(), targetPct: 40, trimAbovePct: 50 },
      { asset: secondaryAsset.address, targetPct: secondaryTarget, trimAbovePct: 30 },
    ],
    comfort: "standard", decisionModel: "rules-only", newsCaution: "standard", execution: "swap",
  };
}

it("rejects a zero-target Weathervane v1 basket at the schema before building or simulating", async () => {
  const fetch = vi.fn().mockRejectedValue(new Error("Unexpected RPC request"));
  vi.stubGlobal("fetch", fetch);
  const build = vi.spyOn(basketBuilder, "buildBasketFromIntent");
  const result = await prepareHireReview(weathervaneScope, {
    mode: "hire", settings: weathervaneSettings(0), options: { comfort: "Standard" },
  });

  expect(result).toMatchObject({
    canSign: false, simulation: "not-run",
    checks: [{ code: "schema-invalid", path: "/basket/1/targetPct", severity: "blocking" }],
  });
  expect(result.transaction).toBeUndefined();
  expect(build).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it("prepares a buy and sell per Weathervane asset and splits budgets by raw weights", async () => {
  const settings = weathervaneSettings(20);
  const { simulated, quotes } = mockHireRpc(weathervaneScope, settings, [100_000_000n, 200_000n, 100_000_000n, 5_000_000n]);
  const result = await prepareHireReview(weathervaneScope, { mode: "hire", settings, options: { comfort: "Standard" } });

  expect(result).toMatchObject({ canSign: true, simulation: "passed" });
  expect(result.permit?.grants.map(({ side, params }) => [
    side, params.tokenIn.toLowerCase(), params.tokenOut.toLowerCase(), params.totalBudget,
  ])).toEqual([
    ["buy", settings.stable, settings.basket[0].asset, 333_333_333n],
    ["sell", settings.basket[0].asset, settings.stable, 666_666n],
    ["buy", settings.stable, settings.basket[1].asset, 166_666_666n],
    ["sell", settings.basket[1].asset, settings.stable, 8_333_333n],
  ]);
  expect(quotes).toHaveLength(4);
  expect(simulated).toEqual([{ from: scope.account, to: scope.vault, data: result.transaction?.data }]);
});

it.each([
  disallowedToken, highSpread, highStaleness, staleFeed, invalidPrice,
])("blocks a settings-only update per Go rules: $description", async ({ settings, permit, expect: expected }) => {
  const { simulated } = mockHireRpc(scope, settings, [], permit);
  const review = await prepareHireReview(scope, { mode: "settings-only", settings });

  expect(review).toMatchObject({ canSign: false, simulation: "not-run" });
  expect(review.checks).toMatchObject(expected.map((issue) => ({ ...issue, severity: "blocking" })));
  expect(review.transaction).toBeUndefined();
  expect(simulated).toEqual([]);
});

function healthyPermit() {
  return { ...priceCheckOff.permit, tokens: priceCheckOff.permit.tokens.map((token) => ({ ...token, oracleCheckDisabled: false })) };
}

it("simulates a settings-only update when a token's price check is off on a testnet, with a plain unbounded-price warning", async () => {
  const { settings, permit, expect: expected } = priceCheckOff;
  expect(expected).toEqual([]);
  const { simulated } = mockHireRpc(scope, settings, [], permit);
  const review = await prepareHireReview(scope, { mode: "settings-only", settings });

  expect(review).toMatchObject({ canSign: true, simulation: "passed", checks: [
    { code: "unbounded-price", severity: "warning", path: "/asset", text: expect.stringMatching(/^Testnet only: .*nothing on-chain bounds the fill price/) },
    { code: "simulation-passed" },
  ] });
  expect(simulated).toEqual([{ from: scope.account, to: scope.vault, data: review.transaction?.data }]);
});

it("drops the testnet warning when the price-check-off grant goes through a guarded adapter", async () => {
  const { settings, permit } = priceCheckOff;
  const adapter = getHireRegistry(scope.config).adapter!.address;
  const guarded: HireScope = { ...scope, config: { ...scope.config, guardedAdapters: [{ address: adapter, oracleRequired: false }] } };
  mockHireRpc(guarded, settings, [], permit);
  const review = await prepareHireReview(guarded, { mode: "settings-only", settings });
  expect(review).toMatchObject({ canSign: true, checks: [{ code: "simulation-passed" }] });
});

it("reads each grant's adapter in a mainnet settings-only update: plain blocks, oracle-optional guard allowed, production guard blocks", async () => {
  // Hedera testnet's wiring with a mainnet chain id, so rule 21 runs on the permit the settings-only path reads.
  const mainnet: HireScope = { ...scope, config: { ...scope.config, id: 8453 } };
  const settings = { ...(priceCheckOff.settings as object), chainId: 8453 };
  const permit = { ...priceCheckOff.permit, chainId: 8453 };
  const adapter = getHireRegistry(mainnet.config).adapter!.address;

  mockHireRpc(mainnet, settings, [], permit);
  const plain = await prepareHireReview(mainnet, { mode: "settings-only", settings });
  expect(plain).toMatchObject({ canSign: false, simulation: "not-run", checks: [{ code: "unbounded-price", path: "/asset" }] });

  const optional: HireScope = { ...mainnet, config: { ...mainnet.config, guardedAdapters: [{ address: adapter, oracleRequired: false }] } };
  vi.unstubAllGlobals();
  mockHireRpc(optional, settings, [], permit);
  expect(await prepareHireReview(optional, { mode: "settings-only", settings }))
    .toMatchObject({ canSign: true, checks: [{ code: "simulation-passed" }] });

  // The grant read from getGrant goes through a different adapter than the configured guard: still a plain adapter.
  vi.unstubAllGlobals();
  mockHireRpc(optional, settings, [], { ...permit, grantAdapter: "0x00000000000000000000000000000000000ada01" });
  expect(await prepareHireReview(optional, { mode: "settings-only", settings }))
    .toMatchObject({ canSign: false, checks: [{ code: "unbounded-price" }] });

  for (const id of [8453, 296]) {
    const production: HireScope = { ...scope, config: { ...scope.config, id, guardedAdapters: [{ address: adapter, oracleRequired: true }] } };
    const docs = id === 296 ? priceCheckOff : { settings, permit };
    vi.unstubAllGlobals();
    mockHireRpc(production, docs.settings, [], docs.permit);
    expect(await prepareHireReview(production, { mode: "settings-only", settings: docs.settings }))
      .toMatchObject({ canSign: false, simulation: "not-run", checks: [{ code: "oracle-check-required", path: "/asset", severity: "blocking" }] });
  }
});

it("classifies unbounded-price by chain: blocking on mainnet, guarded allowed, adapter unknown blocked, sell grant counted", () => {
  type Fixture = { settings: unknown; permit: SettingsPermitContext & { guardedAdapters?: string[] } };
  const parse = (f: Fixture) => {
    const parsed = readFarmhandSettings(f.settings);
    if (!parsed.ok) throw new Error("fixture settings must parse");
    return parsed.settings;
  };
  const main = unboundedMainnet as unknown as Fixture;
  const plain = main.permit.grants[0].adapter as Address;
  // Mainnet, plain adapter: blocking.
  expect(unboundedPriceChecks(baseConfig, parse(main), main.permit)).toEqual([
    expect.objectContaining({ code: "unbounded-price", severity: "blocking", path: "/assets/0", text: expect.stringMatching(/^Blocked on mainnet/) }),
  ]);
  // Mainnet, guarded adapter: allowed.
  const optional = (address: Address) => [{ address, oracleRequired: false }];
  expect(unboundedPriceChecks({ ...baseConfig, guardedAdapters: optional(plain) }, parse(main), main.permit)).toEqual([]);
  // Mainnet or testnet, production-profile guard: oracle-check-required, blocking, instead of unbounded-price.
  for (const config of [baseConfig, hederaTestnetConfig]) {
    expect(unboundedPriceChecks({ ...config, guardedAdapters: [{ address: plain, oracleRequired: true }] }, parse(main), main.permit)).toEqual([
      expect.objectContaining({ code: "oracle-check-required", severity: "blocking", path: "/assets/0" }),
    ]);
  }
  // Mainnet, adapter unknown: fails closed.
  const unknown = { ...main.permit, grants: main.permit.grants.map(({ adapter: _a, ...grant }) => { void _a; return grant; }) };
  expect(unboundedPriceChecks({ ...baseConfig, guardedAdapters: optional(plain) }, parse(main), unknown)).toHaveLength(1);
  // Testnet: the same grant is a warning.
  expect(unboundedPriceChecks(hederaTestnetConfig, parse(main), main.permit)).toEqual([
    expect.objectContaining({ code: "unbounded-price", severity: "warning", path: "/assets/0" }),
  ]);
  // Take-profit: the buy grant is guarded but the sell grant is not, so the asset is unbounded.
  const sell = unboundedSell as unknown as Fixture;
  expect(unboundedPriceChecks({ ...baseConfig, guardedAdapters: (sell.permit.guardedAdapters as Address[]).flatMap(optional) }, parse(sell), sell.permit))
    .toEqual([expect.objectContaining({ path: "/assets/0", severity: "blocking" })]);
  // Checks on everywhere: the vault floor bounds the price, so nothing is reported.
  const on = { ...main.permit, tokens: main.permit.tokens!.map((token) => ({ ...token, oracleCheckDisabled: false })) };
  expect(unboundedPriceChecks(baseConfig, parse(main), on)).toEqual([]);
});

it("simulates the exact settings-only update when Weathervane's tokens and both grants are healthy", async () => {
  const { settings } = priceCheckOff;
  const { simulated } = mockHireRpc(scope, settings, [], healthyPermit());
  const review = await prepareHireReview(scope, { mode: "settings-only", settings });

  expect(review).toMatchObject({ canSign: true, simulation: "passed", checks: [{ code: "simulation-passed" }] });
  expect(review.transaction?.inner.map((data) => decodeFunctionData({ abi: frogVaultAbi, data }))).toEqual([
    { functionName: "setAdapter", args: [getHireRegistry(scope.config).adapter!.address, true] },
  ]);
  expect(simulated).toEqual([{ from: scope.account, to: scope.vault, data: review.transaction?.data }]);
});

it("blocks a settings-only update when a whitelisted token has no feed", async () => {
  const { settings } = priceCheckOff;
  const permit = healthyPermit();
  permit.tokens[0].feed = zeroAddress;
  const { simulated } = mockHireRpc(scope, settings, [], permit);
  const review = await prepareHireReview(scope, { mode: "settings-only", settings });

  expect(review).toMatchObject({ canSign: false, simulation: "not-run", checks: [
    { code: "oracle-check-disabled", path: "/stable", severity: "blocking" },
  ] });
  expect(simulated).toEqual([]);
});

it("blocks a settings-only update when a configured feed cannot be read", async () => {
  const { settings } = priceCheckOff;
  const permit = healthyPermit();
  const { simulated } = mockHireRpc(scope, settings, [], { ...permit, unreadableFeed: permit.tokens[0].feed });
  const review = await prepareHireReview(scope, { mode: "settings-only", settings });

  expect(review).toMatchObject({ canSign: false, simulation: "not-run", checks: [
    { code: "rpc-unavailable", severity: "blocking" },
  ] });
  expect(simulated).toEqual([]);
});

it("blocks a settings-only update when the grant uses a disabled adapter distinct from the configured adapter", async () => {
  const { settings } = priceCheckOff;
  const adapter = "0x7777777777777777777777777777777777777777";
  const { simulated } = mockHireRpc(scope, settings, [], { ...healthyPermit(), grantAdapter: adapter, disabledAdapter: adapter });
  const review = await prepareHireReview(scope, { mode: "settings-only", settings });

  expect(review).toMatchObject({ canSign: false, simulation: "not-run", checks: [
    { code: "adapter-disabled", path: "/asset", severity: "blocking" },
  ] });
  expect(simulated).toEqual([]);
});
