import { decodeFunctionData, type Address } from "viem";
import { expect, it } from "vitest";
import { frogVaultAbi } from "@/abi";
import { hederaTestnetConfig } from "@/config/chains";
import { getHireRegistry } from "@/config/hireRegistry";
import { buildBasketFromIntent } from "./basket";
import type { HireSnapshot } from "./chainFacts";
import { decodeSettingsTransaction } from "./transaction";
import type { WeathervaneSettings } from "./generated";
import { settingsBasket } from "./validation";

const registry = getHireRegistry(hederaTestnetConfig);
const [asset] = registry.assets;
const stable = registry.settlement!;
const owner: Address = "0x1111111111111111111111111111111111111111";
const vault: Address = "0x2222222222222222222222222222222222222222";
const operator: Address = "0x3333333333333333333333333333333333333333";
const snapshot: HireSnapshot = {
  blockNumber: 100n, nowSeconds: 100n, owner, vault, operator, firstGrantId: 1n, stableBalance: 0n, checks: [],
  prices: new Map([
    [stable.address.toLowerCase(), { answer: 100_000_000n, decimals: 8, updatedAt: 100n }],
    [asset.address.toLowerCase(), { answer: 5_000_000_000_000n, decimals: 8, updatedAt: 100n }],
  ]),
};
const settings = { farmhand: "balancer", notes: "One asset" };
const intent = [{ token: asset.address, sides: ["buy", "sell"] as const, weight: 50 }];

it("whitelists the whole pair, inserts exact raw limits and route hashes, and binds the canonical settings", () => {
  const review = buildBasketFromIntent(registry, snapshot, settings, intent, {
    comfort: "Standard", overrides: { [asset.address]: { sell: { capUsd: "50", budgetUsd: "200", executionsPerWindow: 1 } } },
  });
  expect(review.tokenSettings.map(({ token }) => token)).toEqual([stable.address, asset.address]);
  expect(review.grants.map(({ params }) => [params.maxAmountPerTrade, params.totalBudget, params.windowSeconds])).toEqual([
    [100_000_000n, 500_000_000n, 21_600], [100_000n, 400_000n, 21_600],
  ]);
  const [adapter, tokens, grants] = review.transaction.inner.map((data) => decodeFunctionData({ abi: frogVaultAbi, data }));
  expect([adapter.functionName, tokens.functionName, grants.functionName]).toEqual(["setAdapter", "setTokens", "grant"]);
  expect(grants.args?.[0]).toEqual(review.grants.map(({ params }) => params));
  expect(decodeSettingsTransaction(review.transaction.data).value).toEqual(settings);
  expect(review.checks).toContainEqual(expect.objectContaining({ code: "stable-low", severity: "warning" }));
  expect(review.limits).toMatchObject({
    fixedWindowTradeCount: 3, rollingSixHourTradeCount: 6,
    statement: "At most 6 trades in any six hours across these new permits, at most $100 per trade at review prices.",
  });
});

it("requires Advanced confirmation for wider spreads and keeps the configured buy size within the raw cap", () => {
  const overrides = { [asset.address]: { maxSpreadBps: 125 } };
  expect(() => buildBasketFromIntent(registry, snapshot, settings, intent, { comfort: "Standard", overrides }))
    .toThrow("Confirm Advanced");
  expect(buildBasketFromIntent(registry, snapshot, settings, intent, { comfort: "Standard", overrides, advancedConfirmed: true })
    .tokenSettings[1].config.maxSpreadBps).toBe(125);
  expect(() => buildBasketFromIntent(registry, snapshot, settings,
    [{ ...intent[0], requiredBuyStable: "100.000001" }], { comfort: "Standard" })).toThrow("configured buy amount");
});


function weathervaneSettings(basket: WeathervaneSettings["basket"]): WeathervaneSettings {
  return {
    farmhand: "weathervane", schemaVersion: "1", rulebook: "weathervane-btc-1.1.0", chainId: 296,
    stable: stable.address.toLowerCase(), comfort: "standard", decisionModel: "rules-only",
    newsCaution: "standard", execution: "swap", basket,
  };
}

it("builds only a sell grant for a lone zero-target asset", () => {
  const settings = weathervaneSettings([{ asset: asset.address.toLowerCase(), targetPct: 0, trimAbovePct: 10 }]);
  const intents = settingsBasket(settings, stable.decimals);
  expect(intents).toEqual([{ token: asset.address.toLowerCase(), weight: 0, sides: ["sell"] }]);
  const permit = buildBasketFromIntent(registry, snapshot, settings, intents, { comfort: "Standard" });
  expect(permit.grants.map(({ side, params }) => [side, params.tokenIn, params.totalBudget])).toEqual([
    ["sell", asset.address, 1_000_000n],
  ]);
  expect(permit.checks).not.toContainEqual(expect.objectContaining({ code: "stable-low" }));
});

it("allocates the mixed basket budget to positive targets and never buys a zero target", () => {
  const additional = [{ ...asset, symbol: "A", address: "0x4444444444444444444444444444444444444444" },
    { ...asset, symbol: "B", address: "0x5555555555555555555555555555555555555555" }] as const;
  const mixed = { ...registry, assets: [asset, ...additional] };
  const snapshotWithPrices = { ...snapshot, prices: new Map(snapshot.prices) };
  for (const token of additional) snapshotWithPrices.prices.set(token.address.toLowerCase(), snapshot.prices.get(asset.address.toLowerCase())!);
  const settings = weathervaneSettings([
    { asset: asset.address.toLowerCase(), targetPct: 0, trimAbovePct: 10 },
    { asset: additional[0].address, targetPct: 20, trimAbovePct: 30 },
    { asset: additional[1].address, targetPct: 30, trimAbovePct: 40 },
  ]);
  const intents = settingsBasket(settings, stable.decimals);
  // Also exercise the builder guard in case a caller supplies an unfiltered intent.
  intents[0] = { ...intents[0], sides: ["buy", "sell"] };
  const permit = buildBasketFromIntent(mixed, snapshotWithPrices, settings, intents, {
    comfort: "Standard", overrides: { [asset.address]: { buy: { budgetUsd: "500" } } },
  });
  expect(permit.grants.filter(({ side }) => side === "buy").map(({ params }) => [params.tokenOut, params.totalBudget])).toEqual([
    [additional[0].address, 200_000_000n], [additional[1].address, 300_000_000n],
  ]);
  expect(permit.grants.some(({ params }) => params.tokenIn === asset.address)).toBe(false);
  const sellOnly = buildBasketFromIntent(mixed, snapshotWithPrices, settings, intents, {
    comfort: "Standard", overrides: { [asset.address]: { sell: { budgetUsd: "20" } } },
  });
  expect(sellOnly.grants.filter(({ params }) => params.tokenIn === asset.address || params.tokenOut === asset.address)
    .map(({ side, params }) => [side, params.totalBudget])).toEqual([["sell", 40_000n]]);
});
