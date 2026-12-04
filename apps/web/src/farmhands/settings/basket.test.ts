import { decodeFunctionData, type Address } from "viem";
import { expect, it } from "vitest";
import { frogVaultAbi } from "@/abi";
import { hederaTestnetConfig } from "@/config/chains";
import { getHireRegistry } from "@/config/hireRegistry";
import { buildBasketFromIntent } from "./basket";
import type { HireSnapshot } from "./chainFacts";
import { decodeSettingsTransaction } from "./transaction";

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

it("values the signed stable-token buy cap at the stable feed and keeps raw authority unchanged", () => {
  const prices = new Map(snapshot.prices);
  prices.set(stable.address.toLowerCase(), { answer: 90_000_000n, decimals: 8, updatedAt: 100n });
  const review = buildBasketFromIntent(registry, { ...snapshot, prices }, settings, [{ ...intent[0], sides: ["buy"] }], {
    comfort: "Standard", overrides: { [asset.address]: { buy: { capTokens: "50", budgetTokens: "200" } } },
  });
  expect(review.grants[0].params).toMatchObject({ maxAmountPerTrade: 50_000_000n, totalBudget: 200_000_000n });
  expect(review.limits.maxReviewTradeUsd).toBe("45");
  expect(review.limits.statement).toContain("$45 per trade");
});


it.each([0, -1])("refuses a nonpositive weight of %i before creating a grant", (weight) => {
  expect(() => buildBasketFromIntent(registry, snapshot, settings, [{ ...intent[0], weight }], { comfort: "Standard" }))
    .toThrow(/positive allocation weight.*tWBTC/);
});

it("refuses a zero weight even alongside a positive target and an explicit sell budget", () => {
  const second = { ...asset, symbol: "Other", address: "0x4444444444444444444444444444444444444444" } as const;
  const mixed = { ...registry, assets: [asset, second] };
  expect(() => buildBasketFromIntent(mixed, snapshot, settings, [
    intent[0], { token: second.address, weight: 0, sides: ["buy", "sell"] },
  ], { comfort: "Standard", overrides: { [second.address]: { sell: { budgetUsd: "20" } } } }))
    .toThrow(/positive allocation weight.*Other/);
});

it("threads explicit expiryDays and windowSeconds onto every grant and rejects out-of-range values", () => {
  const custom = buildBasketFromIntent(registry, snapshot, settings, intent, {
    comfort: "Standard",
    expiryDays: 14,
    windowSeconds: 12 * 3_600,
  });
  for (const grant of custom.grants) {
    expect(grant.params.expiry).toBe(snapshot.nowSeconds + 14n * 86_400n);
    expect(grant.params.windowSeconds).toBe(12 * 3_600);
  }
  expect(custom.limits.statement).toContain("12 hours");
  expect(() => buildBasketFromIntent(registry, snapshot, settings, intent, { comfort: "Standard", expiryDays: 0 }))
    .toThrow(/Expiry/);
  expect(() => buildBasketFromIntent(registry, snapshot, settings, intent, { comfort: "Standard", windowSeconds: 60 }))
    .toThrow(/Rate window/);
});
