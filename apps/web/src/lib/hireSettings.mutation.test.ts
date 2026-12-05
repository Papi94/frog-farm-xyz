import { decodeFunctionData } from "viem";
import { expect, it } from "vitest";
import { frogVaultAbi } from "@/abi";
import { selectHireComfort } from "@/components/HireWorkspace";
import { baseSepoliaConfig, hederaTestnetConfig } from "@/config/chains";
import { getHireRegistry, type HireRegistry } from "@/config/hireRegistry";
import type { HireSnapshot } from "@/farmhands/settings/chainFacts";
import { decodeSettingsTransaction } from "@/farmhands/settings/transaction";
import vectors from "../../../../schemas/farmhands/hire-plan-vectors.json";
import { buildBasketPermitOptions, buildCanonicalSettings, buildSignedHirePlan, createInitialHireDraft,
  splitHireBasketByTarget, summarizeHireTotals, trenchDiggerBuyCap, TRENCH_DIGGER_TAKE_PROFIT_DEFAULTS, validateHireSettings,
  type HireBasketRow, type HireSettingsDraft, type HostedHireAdvanced } from "./hireSettings";
import { initialWizardForm } from "./wizard";

const hedera = getHireRegistry(hederaTestnetConfig);
const [btc] = hedera.assets;
const eth = { ...btc, symbol: "tETH", address: "0x4444444444444444444444444444444444444444" } as const;
const registry = { ...hedera, assets: [btc, eth] };
const base = getHireRegistry(baseSepoliaConfig);

function snapshot(registry: HireRegistry): HireSnapshot {
  return {
    blockNumber: 10n, firstGrantId: 9n, nowSeconds: 1000n,
    vault: "0x1111111111111111111111111111111111111111", owner: "0x2222222222222222222222222222222222222222",
    operator: "0x3333333333333333333333333333333333333333",
    prices: new Map([registry.settlement!, ...registry.assets].map((token) => [token.address.toLowerCase(), {
      answer: token === registry.settlement ? 99_900_000n : 5_000_000_000_000n, decimals: 8, updatedAt: 1000n,
    }])), checks: [],
  };
}

function makeDraft(farmhand: "weathervane" | "trench-digger", market: HireRegistry = registry) {
  return createInitialHireDraft({ farmhand, stable: market.settlement, initialAssets: market.assets.slice(0, 1) });
}

function build(draft: HireSettingsDraft, advanced?: HostedHireAdvanced, market: HireRegistry = registry) {
  return buildSignedHirePlan({ mode: "hire", draft, advanced, snapshot: snapshot(market), registry: market, liveGrantIds: [] });
}

type Mutation = readonly [string, (draft: HireSettingsDraft) => HireSettingsDraft];
const field = (change: Partial<HireSettingsDraft>) => (draft: HireSettingsDraft) => ({ ...draft, ...change });
const row = (change: Partial<HireBasketRow>) => (draft: HireSettingsDraft) => ({ ...draft, basket: [{ ...draft.basket[0], ...change }] });
const selectBusy = (draft: HireSettingsDraft) => {
  let next = draft;
  selectHireComfort((update) => { next = update(next); }, "busy");
  return next;
};
const budget = (cap: number, total: number) => (draft: HireSettingsDraft) => ({ ...draft,
  totalPerTradeUsd: cap, totalBudgetUsd: total, basket: splitHireBasketByTarget({ ...draft, totalPerTradeUsd: cap, totalBudgetUsd: total }),
});

const common: Mutation[] = [
  ["asset", row({ address: eth.address })], ["comfort", selectBusy],
  ["date", field({ expiryDays: 21 })], ["window", field({ windowHours: 12 })], ["runs", field({ maxTradesPerWindow: 5 })],
  ["total budget", budget(100, 420)], ["per-asset buy budget", row({ buyBudget: "420" })], ["News Gate", field({ newsGate: "off" })],
];
const wv: Mutation[] = [
  ...common, ["per-trade limits", budget(125, 500)], ["buy cap", row({ buyCap: "80" })], ["sell cap", row({ sellCap: "80" })],
  ["sell budget", row({ sellBudget: "420" })], ["look-back", field({ maDays: 55 })], ["flip buffer", field({ hysteresisPct: 4 })],
  ["target share", field({ riskOnSharePct: 70 })], ["rebalance band", field({ rebalanceBandPct: 12 })],
  ["loss stop", field({ lossParkPct: 16 })], ["loss outcome", field({ onPark: "exit-to-cash" })],
  ["final-day exit", field({ exitBeforeExpiry: true })],
  ["resume nonce", field({ resumeNonce: 1 })], ["fill-cost alert", field({ fillCostAlertBps: 40 })],
  ["decision model", field({ decisionModel: "shadow" })],
];
const td: Mutation[] = [
  ...common, ["add an asset", (draft) => ({ ...draft, basket: [...draft.basket, { ...draft.basket[0], address: eth.address }] })],
  ["buy size", field({ buySize: "41.25" })], ["cadence", field({ cooldownHours: 18 })], ["daily limit", field({ maxBuysPerDay: 3 })],
  ["source", field({ priceSource: "chainlink" })], ["source gap", field({ maxSourceGapPct: 2.5 })],
  ["enable deeper dip", field({ useDeeperDip: true })],
  ["dip amount", field({ triggers: [{ kind: "drop24hPct", pct: 5 }, { kind: "belowHighPct", pct: 8, days: 7 }] })],
  ["dip look-back", field({ triggers: [{ kind: "drop24hPct", pct: 3 }, { kind: "belowHighPct", pct: 8, days: 8 }] })],
  ["dip type", field({ triggers: [{ kind: "belowAvgPct", pct: 5, days: 7 }] })],
  ["take-profit exit", field({ exit: TRENCH_DIGGER_TAKE_PROFIT_DEFAULTS })],
];

for (const [farmhand, mutations] of [["weathervane", wv], ["trench-digger", td]] as const) {
  it.each(mutations)(`${farmhand} encodes changes to %s`, (_name, mutate) => {
    const draft = makeDraft(farmhand);
    const before = build(draft);
    const after = build(mutate(draft));
    expect(after.transaction.data).not.toBe(before.transaction.data);
    expect(decodeSettingsTransaction(after.transaction.data).value).toEqual(after.settings);
  });
}

it.each([
  { ...TRENCH_DIGGER_TAKE_PROFIT_DEFAULTS, upPct: 15 },
  { ...TRENCH_DIGGER_TAKE_PROFIT_DEFAULTS, sellSharePct: 100 as const },
  { ...TRENCH_DIGGER_TAKE_PROFIT_DEFAULTS, after: "repeat" as const },
])("encodes changes to Take Profit options %j", (exit) => {
  const draft = makeDraft("trench-digger");
  const before = build({ ...draft, exit: TRENCH_DIGGER_TAKE_PROFIT_DEFAULTS });
  expect(build({ ...draft, exit }).transaction.settingsHash).not.toBe(before.transaction.settingsHash);
});

it("encodes a changed deeper-dip multiplier and sets an exact whole-token cap with a below-peg stable", () => {
  const draft = { ...makeDraft("trench-digger"), buySize: "25.25", useDeeperDip: true, deeperDipMultiplier: 1.5 };
  const before = build(draft);
  const after = build({ ...draft, deeperDipMultiplier: 1.6 });
  expect(before.grants[0].params.maxAmountPerTrade).toBe(57_000_000n);
  expect(after.grants[0].params.maxAmountPerTrade).toBe(65_000_000n);
  expect(before.grants[0].params.totalBudget).toBe(500_000_000n);
  expect(after.transaction.data).not.toBe(before.transaction.data);
  expect(before.grants.map(({ side }) => side)).toEqual(["buy"]);
  expect(build({ ...draft, exit: TRENCH_DIGGER_TAKE_PROFIT_DEFAULTS }).grants.map(({ side }) => side)).toEqual(["buy", "sell"]);
});

it("ignores stale Trench Digger row caps in the editor summary, validation and both signing paths", () => {
  const draft = { ...makeDraft("trench-digger"), buySize: "25.25", useDeeperDip: true, deeperDipMultiplier: 1.5 };
  const edited = row({ buyCap: "stale", buyBudget: "57" })(draft);
  const cap = trenchDiggerBuyCap(edited, 6);
  expect(cap).toBe(57n);
  expect(summarizeHireTotals(edited, 6).sentence).toContain("57 tUSDC cap per buy");
  expect(validateHireSettings(edited, { chainId: 296, stableDecimals: 6 })).toEqual([]);
  const review = build(edited);
  const fromEditor = buildSignedHirePlan({ mode: "hire", settings: buildCanonicalSettings(edited, 296)?.payload,
    options: buildBasketPermitOptions(edited, initialWizardForm(hederaTestnetConfig)), snapshot: snapshot(registry), registry, liveGrantIds: [] });
  expect(review.grants[0].params.maxAmountPerTrade).toBe(57_000_000n);
  expect(fromEditor.transaction.data).toBe(review.transaction.data);
  const underfunded = row({ buyBudget: "56" })(edited);
  expect(validateHireSettings(underfunded, { chainId: 296, stableDecimals: 6 })).toMatchObject([{ field: "buyBudget" }]);
  expect(() => build(underfunded)).toThrow("57 tUSDC signed buy cap");
});

it("encodes changes from basket target splits and manual budget overrides", () => {
  const draft = createInitialHireDraft({ farmhand: "trench-digger", stable: registry.settlement, initialAssets: [btc, eth] });
  const baseline = build(draft);
  const split = splitHireBasketByTarget({ ...draft, basket: draft.basket.map((row, i) => ({ ...row, targetPct: i === 0 ? 75 : 25 })) });
  const weighted = build({ ...draft, basket: split });
  const manual = build({ ...draft, basket: splitHireBasketByTarget({ ...draft, basket: [
    { ...split[0], buyBudget: "180", manualOverride: true }, split[1],
  ] }) });
  const budgets = (plan: typeof baseline) => plan.grants.map(({ params }) => params.totalBudget);
  expect(budgets(baseline)).toEqual([250_000_000n, 250_000_000n]);
  expect(budgets(weighted)).toEqual([375_000_000n, 125_000_000n]);
  expect(budgets(manual)).toEqual([180_000_000n, 125_000_000n]);
  expect(new Set([baseline, weighted, manual].map(({ transaction }) => transaction.data)).size).toBe(3);
});

it("the editor's Comfort handler updates Weathervane's totals, strategy settings and signed grants together", () => {
  const draft = selectBusy(makeDraft("weathervane"));
  expect(draft).toMatchObject({ comfort: "busy", totalPerTradeUsd: 250, totalBudgetUsd: 2_000,
    riskOnSharePct: 75, lossParkPct: 16, basket: [{ buyCap: "250", buyBudget: "2000", targetPct: 75 }] });
  const plan = build(draft);
  expect(decodeSettingsTransaction(plan.transaction.data).value).toMatchObject({ riskOnSharePct: 75, lossParkPct: 16 });
  expect(plan.grants[0].params).toMatchObject({ maxAmountPerTrade: 250_000_000n, totalBudget: 2_000_000_000n });
});

it("signs only hosted Advanced controls and rejects a fee that cannot affect the route", () => {
  const draft = makeDraft("weathervane", base);
  const start = build(draft, undefined, base);
  for (const token of [draft.stableAddress, draft.basket[0].address]) {
    expect(build(draft, { spreadBps: { [token]: 90 } }, base).transaction.data).not.toBe(start.transaction.data);
  }
  // Use a second configured tier in the fixture, independent of the live pool's default.
  const [defaultPool] = base.v3Pools;
  const v3Fee = defaultPool.fee === 3_000 ? 500 : 3_000;
  const twoTierMarket = { ...base, v3Pools: [defaultPool, { ...defaultPool, fee: v3Fee,
    address: "0x5555555555555555555555555555555555555555" as const }] };
  const defaultRoute = build(draft, undefined, twoTierMarket);
  expect(build(draft, { v3Fee }, twoTierMarket).transaction.data).not.toBe(defaultRoute.transaction.data);
  expect(() => build(draft, { spreadBps: { [draft.stableAddress]: 120 } }, base)).toThrow("Confirm Advanced");
  expect(build(draft, { spreadBps: { [draft.stableAddress]: 120 }, confirmed: true }, base).transaction.data).not.toBe(start.transaction.data);
  expect(() => build(makeDraft("weathervane"), { v3Fee: 500 })).toThrow("cannot be signed");
});

it("requires the acknowledged complete live set and puts one exact revoke first", () => {
  const draft = { ...makeDraft("trench-digger"), exit: TRENCH_DIGGER_TAKE_PROFIT_DEFAULTS };
  const args = { mode: "hire" as const, draft, snapshot: snapshot(registry), registry, liveGrantIds: [5n, 2n] };
  expect(() => buildSignedHirePlan(args)).toThrow("differ");
  expect(() => buildSignedHirePlan({ ...args, replaceGrantIds: [5n] })).toThrow("differ");
  const replacement = buildSignedHirePlan({ ...args, replaceGrantIds: [5n, 2n] });
  expect(decodeFunctionData({ abi: frogVaultAbi, data: replacement.transaction.inner[0] })).toEqual({ functionName: "revoke", args: [[2n, 5n]] });
  expect(replacement.transaction.calls.map(({ functionName }) => functionName)).toEqual(["revoke", "setAdapter", "setTokens", "grant"]);
  expect(decodeSettingsTransaction(replacement.transaction.data).settingsHash).toBe(replacement.transaction.settingsHash);
  const vector = vectors.cases[0];
  expect(replacement.transaction.data).toBe(vector.calldata);
  expect(replacement.transaction.settingsHash).toBe(vector.settingsHash);
});
