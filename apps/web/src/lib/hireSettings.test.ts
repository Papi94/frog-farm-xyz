import type { Address } from "viem";
import { describe, expect, it } from "vitest";
import { getChainConfig, type TokenInfo } from "@/config/chains";
import { getHireRegistry } from "@/config/hireRegistry";
import { buildBasketFromIntent } from "@/farmhands/settings/basket";
import type { HireSnapshot } from "@/farmhands/settings/chainFacts";
import { decodeSettingsSuffix } from "@/farmhands/settings/suffix";
import { readFarmhandSettings } from "@/farmhands/settings/validation";
import vectors from "../../../../schemas/farmhands/vectors.json";
import { initialWizardForm } from "./wizard";
import {
  applyHirePreset,
  buildBasketPermitOptions,
  buildCanonicalSettings,
  buildHireContractHeadline,
  COMFORT_DEFAULTS,
  createInitialHireDraft,
  deriveBasketAssetChecks,
  describeTrigger,
  splitBasketByTarget,
  summarizeHireTotals,
  validateHireSettings,
} from "./hireSettings";
import type { VaultState } from "./chainReads";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;

/** Test-only 10-asset Base tokenized stock & blue-chip basket fixture (never shipped in runtime code). */
export const TEST_BASE_TEN_ASSET_TOKENS: readonly TokenInfo[] = [
  { symbol: "cbBTC", name: "Coinbase Wrapped BTC", address: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", decimals: 8, kind: "crypto" },
  { symbol: "WETH", name: "Wrapped Ether", address: "0x4200000000000000000000000000000000000006", decimals: 18, kind: "crypto" },
  { symbol: "AAPLx", name: "Apple Tokenized Stock", address: "0x1000000000000000000000000000000000000001", decimals: 18, kind: "stock" },
  { symbol: "NVDAx", name: "NVIDIA Tokenized Stock", address: "0x1000000000000000000000000000000000000002", decimals: 18, kind: "stock" },
  { symbol: "MSFTx", name: "Microsoft Tokenized Stock", address: "0x1000000000000000000000000000000000000003", decimals: 18, kind: "stock" },
  { symbol: "GOOGLx", name: "Alphabet Tokenized Stock", address: "0x1000000000000000000000000000000000000004", decimals: 18, kind: "stock" },
  { symbol: "AMZNx", name: "Amazon Tokenized Stock", address: "0x1000000000000000000000000000000000000005", decimals: 18, kind: "stock" },
  { symbol: "METAx", name: "Meta Tokenized Stock", address: "0x1000000000000000000000000000000000000006", decimals: 18, kind: "stock" },
  { symbol: "TSLAx", name: "Tesla Tokenized Stock", address: "0x1000000000000000000000000000000000000007", decimals: 18, kind: "stock" },
  { symbol: "SPYx", name: "S&P 500 Tokenized ETF", address: "0x1000000000000000000000000000000000000008", decimals: 18, kind: "stock" },
];

const STABLE: TokenInfo = { symbol: "USDC", name: "USD Coin", address: USDC, decimals: 6, kind: "stable" };

describe("hireSettings schemas, validation, one-click fixes, and totals", () => {
  it("builds valid canonical weathervane.v3 JSON and deterministic FFS1 suffix with 50-day trend defaults", () => {
    const draft = createInitialHireDraft({
      farmhand: "weathervane",
      stable: STABLE,
      initialAssets: TEST_BASE_TEN_ASSET_TOKENS,
      comfort: "standard",
    });
    expect(draft.basket).toHaveLength(1);
    expect(draft.exitBeforeExpiry).toBe(false);
    expect(validateHireSettings(draft, { chainId: 8453, stableDecimals: 6 })).toEqual([]);

    const bundle = buildCanonicalSettings(draft, 8453);
    expect(bundle?.schemaId).toBe("weathervane.v3");
    expect(bundle?.payload).toMatchObject({
      schemaVersion: "3",
      farmhand: "weathervane",
      rulebook: "regime-switch-2.0.0",
      chainId: 8453,
      stable: USDC.toLowerCase(),
      asset: TEST_BASE_TEN_ASSET_TOKENS[0].address.toLowerCase(),
      maDays: 50,
      hysteresisPct: 3,
      riskOnSharePct: 60,
      rebalanceBandPct: 10,
      lossParkPct: 12,
      onPark: "hold",
      resumeNonce: 0,
      decisionModel: "off",
      newsGate: "on",
    });
    expect("exitBeforeExpiry" in bundle!.payload).toBe(false);
    expect(readFarmhandSettings(bundle!.payload, { chainId: 8453, stableDecimals: 6 })).toMatchObject({
      ok: true,
      settings: { schemaVersion: "3" },
    });
    expect(bundle?.hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(bundle?.dataSuffix).toMatch(/^0x[0-9a-f]+$/);
    expect(bundle?.canonicalJson).not.toContain(USDC);
    const decoded = decodeSettingsSuffix(bundle!.dataSuffix!);
    expect(decoded.settingsHash).toBe(bundle!.hash);
    expect(decoded.canonicalJson).toBe(bundle!.canonicalJson);

    const withExit = { ...draft, exitBeforeExpiry: true };
    expect(validateHireSettings(withExit, { chainId: 8453, stableDecimals: 6 })).toEqual([]);
    const exitBundle = buildCanonicalSettings(withExit, 8453)!;
    expect(exitBundle.schemaId).toBe("weathervane.v3");
    expect(exitBundle.payload).toMatchObject({ schemaVersion: "3", exitBeforeExpiry: true });
    expect(exitBundle.canonicalJson).toContain('"exitBeforeExpiry":true');
    expect(readFarmhandSettings(exitBundle.payload, { chainId: 8453, stableDecimals: 6 })).toMatchObject({
      ok: true,
      settings: { schemaVersion: "3", exitBeforeExpiry: true },
    });
    expect(buildHireContractHeadline(draft)).not.toContain("24 hours before the plan ends");
    expect(buildHireContractHeadline(withExit)).toContain("Sells back to USDC 24 hours before the plan ends.");
  });

  it("provides gentle inline validation and one-click fixes for Weathervane v2 bounds and single-asset rule", () => {
    const draft = createInitialHireDraft({
      farmhand: "weathervane",
      stable: STABLE,
      initialAssets: TEST_BASE_TEN_ASSET_TOKENS.slice(0, 1),
    });
    const broken = {
      ...draft,
      maDays: 10,
      hysteresisPct: 15,
      riskOnSharePct: 90,
      rebalanceBandPct: 2,
      lossParkPct: 25,
      fillCostAlertBps: 200,
    };
    const issues = validateHireSettings(broken, { chainId: 8453, stableDecimals: 6 });
    expect(issues.map((i) => i.id)).toEqual(
      expect.arrayContaining([
        "wv-ma-days",
        "wv-hysteresis",
        "wv-risk-on-share",
        "wv-rebalance-band",
        "wv-loss-park",
        "wv-fill-cost",
      ]),
    );

    const fixed = issues.reduce((d, iss) => (iss.fix ? iss.fix.apply(d) : d), broken as typeof draft);
    expect(validateHireSettings(fixed, { chainId: 8453, stableDecimals: 6 })).toEqual([]);
  });

  it("validates Trench Digger v2 dip triggers, newsGate, buySize cap, and cross-check bounds", () => {
    const draft = createInitialHireDraft({
      farmhand: "trench-digger",
      stable: STABLE,
      initialAssets: TEST_BASE_TEN_ASSET_TOKENS.slice(0, 2),
    });
    expect(draft.newsGate).toBe("on");
    expect(validateHireSettings(draft, { chainId: 296, stableDecimals: 6 })).toEqual([]);
    const bundle = buildCanonicalSettings(draft, 296);
    expect(bundle?.schemaId).toBe("trench-digger.v2");
    expect(bundle?.payload).toMatchObject({ newsGate: "on", exit: { mode: "hold" } });
    expect(buildCanonicalSettings({ ...draft, newsGate: "off" }, 296)?.payload).toMatchObject({ newsGate: "off" });
    expect(describeTrigger({ kind: "drop24hPct", pct: 3 }, "BTC")).toBe("Buy when BTC drops 3% in a day");

    // Every asset budget must cover the derived buy cap.
    const tooLarge = { ...draft, buySize: "999" };
    const capIssues = validateHireSettings(tooLarge, { chainId: 296, stableDecimals: 6 }).filter((i) => i.id.startsWith("td-budget-below-buy-cap"));
    expect(capIssues).toHaveLength(2);
    const fixed = capIssues.reduce((draft, issue) => issue.fix!.apply(draft), tooLarge);
    expect(validateHireSettings(fixed, { chainId: 296, stableDecimals: 6 })).toEqual([]);

    // Cooldown must align with whole 6-hour permit windows (hireCadenceIssue)
    const badCooldown = { ...draft, cooldownHours: 5 };
    const cadenceIssue = validateHireSettings(badCooldown, { chainId: 296, stableDecimals: 6 }).find((i) => i.field === "cooldownHours");
    expect(cadenceIssue?.fix).toBeDefined();
    expect(validateHireSettings(cadenceIssue!.fix!.apply(badCooldown), { chainId: 296, stableDecimals: 6 })).toEqual([]);

    // Precision beyond settlement decimals caught by readFarmhandSettings
    const badPrecision = { ...draft, buySize: "25.1234567" };
    expect(validateHireSettings(badPrecision, { chainId: 296, stableDecimals: 6 }).some((i) => i.field === "buySize")).toBe(true);
  });

  it.each(["1.5", "abc", "", "0"])("reports an invalid Trench Digger budget %j without comparing it to the cap", (buyBudget) => {
    const draft = createInitialHireDraft({ farmhand: "trench-digger", stable: STABLE, initialAssets: TEST_BASE_TEN_ASSET_TOKENS.slice(0, 1) });
    draft.basket[0].buyBudget = buyBudget;
    const issues = validateHireSettings(draft, { chainId: 296, stableDecimals: 6 });
    expect(issues).toMatchObject([{ id: `row-buy-budget-${draft.basket[0].address.toLowerCase()}`,
      field: "buyBudget", severity: "error", message: expect.stringContaining("positive total buy budget in whole USDC") }]);
  });

  it("marks Blue Chip as Base mainnet coming later with a one-click switch to Weathervane", () => {
    const draft = createInitialHireDraft({
      farmhand: "blue-chip",
      stable: STABLE,
      initialAssets: TEST_BASE_TEN_ASSET_TOKENS.slice(0, 1),
    });
    expect(buildCanonicalSettings(draft, 8453)).toBeUndefined();
    const issue = validateHireSettings(draft).find((i) => i.id === "bc-coming-later");
    expect(issue?.fix?.label).toBe("Switch to Weathervane");
    expect(validateHireSettings(issue!.fix!.apply(draft))).toEqual([]);
  });

  it("computes plain combined basket totals and auto-splits caps by target without overriding manual rows", () => {
    const draft = createInitialHireDraft({
      farmhand: "trench-digger",
      stable: STABLE,
      initialAssets: TEST_BASE_TEN_ASSET_TOKENS.slice(0, 2),
    });
    const totals = summarizeHireTotals(draft);
    expect(totals.permitCount).toBe(2);
    expect(totals.maxTradesPerWindow).toBe(8);
    expect(totals.sentence).toBe("At most 8 trades every 6 hours across 2 assets, with a 50 USDC cap per buy.");

    const manual = splitBasketByTarget(
      [
        { ...draft.basket[0], targetPct: 60, buyCap: "77", manualOverride: true },
        { ...draft.basket[1], targetPct: 20, manualOverride: false },
      ],
      200,
      1000,
    );
    expect(manual[0].buyCap).toBe("77");
    expect(manual[1].buyCap).toBe("50");
  });

  it("derives live readiness chips and keeps copy free of parentheses and em dashes", () => {
    const hedera = getChainConfig(296)!;
    const baseSepolia = getChainConfig(84532)!;
    const draft = createInitialHireDraft({
      farmhand: "weathervane",
      stable: hedera.tokens[0],
      initialAssets: [hedera.tokens[1]],
    });
    expect(deriveBasketAssetChecks({ config: hedera, basket: draft.basket })[0].status).toBe("ready");
    const baseBasket = [{ ...draft.basket[0], address: baseSepolia.tokens[1].address, symbol: baseSepolia.tokens[1].symbol }];
    expect(deriveBasketAssetChecks({ config: baseSepolia, basket: baseBasket })[0].status).toBe("ready");
    expect(deriveBasketAssetChecks({
      config: { ...baseSepolia, routeUnavailable: "Test pool prices sit below the oracle floor." },
      basket: baseBasket,
    })[0].status).toBe("blocked-price");

    const headline = buildHireContractHeadline(draft);
    expect(headline).toContain("60%");
    expect(headline).toContain("50-day average");
    expect(headline).toContain("News Gate");
    expect(headline).not.toMatch(/[()—]/);
  });

  it("marks a token whose price check is off as ready with the slippage line, and a stale feed only blocks a checked token", () => {
    const hedera = getChainConfig(296)!;
    const draft = createInitialHireDraft({ farmhand: "weathervane", stable: hedera.tokens[0], initialAssets: [hedera.tokens[1]] });
    const token = hedera.tokens[1];
    const state = (oracleCheckDisabled: boolean) => ({
      tokens: [{ address: token.address, symbol: token.symbol, decimals: token.decimals, balance: 10n,
        config: { allowed: true, oracleCheckDisabled, feed: token.feed!.address, maxSpreadBps: 100, maxStaleness: 90_000 } }],
    }) as unknown as VaultState;
    const off = deriveBasketAssetChecks({ config: hedera, state: state(true), basket: draft.basket, maxSlippageBps: 75 })[0];
    // Hedera testnet's adapter is a plain one, so the off check is ready with a plain testnet warning.
    expect(off).toMatchObject({ status: "ready", priceCheck: "off", priceBound: "unbounded", unboundedPrice: "warning",
      detail: expect.stringMatching(new RegExp(`^Price check off for ${token.symbol}; using your slippage limit of 0\\.75%\\. Testnet only: `)) });
    const adapter = getHireRegistry(hedera).adapter!.address;
    const guarded = deriveBasketAssetChecks({ config: { ...hedera, guardedAdapters: [{ address: adapter, oracleRequired: false }] }, state: state(true), basket: draft.basket, maxSlippageBps: 75 })[0];
    expect(guarded).toMatchObject({ status: "ready", priceBound: "guard-twap", detail: `Price check off for ${token.symbol}; using your slippage limit of 0.75%.` });
    expect(guarded.unboundedPrice).toBeUndefined();
    // On a mainnet the same plain-adapter row is blocked.
    const mainnet = deriveBasketAssetChecks({ config: { ...hedera, id: 8453 }, state: state(true), basket: draft.basket })[0];
    expect(mainnet).toMatchObject({ status: "blocked-price", label: "No on-chain price bound", unboundedPrice: "error" });
    // A production-profile guard refuses check-off swaps: blocked as oracle-check-required on every chain.
    for (const id of [296, 8453]) {
      const required = deriveBasketAssetChecks({ config: { ...hedera, id, guardedAdapters: [{ address: adapter, oracleRequired: true }] },
        state: state(true), basket: draft.basket })[0];
      expect(required).toMatchObject({ status: "blocked-price", oracleCheckRequired: true,
        detail: "This route's guarded adapter requires the Chainlink price check; turn the check on for this token." });
    }
    // An oracle-optional guard on a mainnet is allowed.
    const mainGuarded = deriveBasketAssetChecks({ config: { ...hedera, id: 8453, guardedAdapters: [{ address: adapter, oracleRequired: false }] },
      state: state(true), basket: draft.basket })[0];
    expect(mainGuarded).toMatchObject({ status: "ready", priceBound: "guard-twap" });
    const on = deriveBasketAssetChecks({ config: hedera, state: state(false), basket: draft.basket })[0];
    expect(on).toMatchObject({ status: "feed-stale", priceCheck: "on" });
  });

  it("writes maxSlippageBps only when set, and rejects values outside 1 to 500 without clamping", () => {
    const hedera = getChainConfig(296)!;
    for (const farmhand of ["weathervane", "trench-digger"] as const) {
      const draft = createInitialHireDraft({ farmhand, stable: hedera.tokens[0], initialAssets: [hedera.tokens[1]] });
      expect(buildCanonicalSettings(draft, 296)!.canonicalJson).not.toContain("maxSlippageBps");
      for (const maxSlippageBps of [1, 500]) {
        const set = { ...draft, maxSlippageBps };
        expect(buildCanonicalSettings(set, 296)!.canonicalJson).toContain(`"maxSlippageBps":${maxSlippageBps}`);
        expect(validateHireSettings(set, { chainId: 296, stableDecimals: 6 }).filter(({ field }) => field === "maxSlippageBps")).toEqual([]);
      }
      for (const maxSlippageBps of [0, 501, 50.5]) {
        const set = { ...draft, maxSlippageBps };
        expect(buildCanonicalSettings(set, 296)!.payload).toMatchObject({ maxSlippageBps });
        const issue = validateHireSettings(set, { chainId: 296, stableDecimals: 6 }).find(({ field }) => field === "maxSlippageBps");
        expect(issue).toMatchObject({ id: "max-slippage-bounds", severity: "error" });
        expect(issue!.fix!.apply(set).maxSlippageBps).toBeUndefined();
      }
    }
  });

  it("matches official Go weathervane.v3 settingsHash and suffixHex byte for byte on Hedera testnet", () => {
    const hedera = getChainConfig(296)!;
    const baseDraft = createInitialHireDraft({
      farmhand: "weathervane",
      stable: hedera.tokens[0],
      initialAssets: [hedera.tokens[1]],
    });
    const offBundle = buildCanonicalSettings(baseDraft, 296)!;
    const goDefaults = vectors.settings.find((v) => v.name === "weathervane.v3/hedera-btc-defaults")!;
    expect(offBundle.canonicalJson).toBe(goDefaults.canonical);
    expect(offBundle.hash).toBe(goDefaults.settingsHash);
    expect(offBundle.dataSuffix).toBe(goDefaults.suffixHex);
    expect(readFarmhandSettings(offBundle.payload, { chainId: 296, stableDecimals: 6 })).toMatchObject({ ok: true });

    const exitBundle = buildCanonicalSettings({ ...baseDraft, exitBeforeExpiry: true }, 296)!;
    const goExit = vectors.settings.find((v) => v.name === "weathervane.v3/exit-before-expiry")!;
    expect(exitBundle.canonicalJson).toBe(goExit.canonical);
    expect(exitBundle.hash).toBe(goExit.settingsHash);
    expect(exitBundle.dataSuffix).toBe(goExit.suffixHex);
    expect(readFarmhandSettings(exitBundle.payload, { chainId: 296, stableDecimals: 6 })).toMatchObject({ ok: true });

    const exitSlippageBundle = buildCanonicalSettings(
      { ...baseDraft, exitBeforeExpiry: true, maxSlippageBps: 45 },
      296,
    )!;
    const goExitSlippage = vectors.settings.find((v) => v.name === "weathervane.v3/exit-slippage-limit")!;
    expect(exitSlippageBundle.canonicalJson).toBe(goExitSlippage.canonical);
    expect(exitSlippageBundle.hash).toBe(goExitSlippage.settingsHash);
    expect(exitSlippageBundle.dataSuffix).toBe(goExitSlippage.suffixHex);
    expect(readFarmhandSettings(exitSlippageBundle.payload, { chainId: 296, stableDecimals: 6 })).toMatchObject({ ok: true });
  });

  it("rejects empty, zero, or non-canonical buy and sell limits before review instead of falling back to preset defaults", () => {
    const hedera = getChainConfig(296)!;
    const base = createInitialHireDraft({
      farmhand: "weathervane",
      stable: hedera.tokens[0],
      initialAssets: [hedera.tokens[1]],
    });
    const adv = initialWizardForm(hedera);
    for (const bad of ["", "0", "-5", "abc", "1.1234567"]) {
      const brokenBuy = { ...base, basket: [{ ...base.basket[0], buyCap: bad }] };
      expect(validateHireSettings(brokenBuy, { chainId: 296, stableDecimals: 6 }).some((i) => i.field === "buyCap")).toBe(true);
      expect(() => buildBasketPermitOptions(brokenBuy, adv)).toThrow(/buy cap/i);

      const brokenSell = { ...base, basket: [{ ...base.basket[0], sellCap: bad }] };
      expect(validateHireSettings(brokenSell, { chainId: 296, stableDecimals: 6 }).some((i) => i.field === "sellCap")).toBe(true);
      expect(() => buildBasketPermitOptions(brokenSell, adv)).toThrow(/sell cap/i);
    }
    const capAboveBudget = { ...base, basket: [{ ...base.basket[0], buyCap: "600", buyBudget: "500" }] };
    expect(validateHireSettings(capAboveBudget, { chainId: 296, stableDecimals: 6 }).some((i) => i.field === "buyCap")).toBe(true);
    expect(() => buildBasketPermitOptions(capAboveBudget, adv)).toThrow(/exceed/);
  });

  it("threads draft expiryDays, windowHours, and distinct Weathervane sell limits into the exact signed grants", () => {
    const hedera = getChainConfig(296)!;
    const registry = getHireRegistry(hedera);
    const stable = registry.settlement!;
    const [asset] = registry.assets;
    const draft = createInitialHireDraft({
      farmhand: "weathervane",
      stable,
      initialAssets: [asset],
    });
    const edited = {
      ...draft,
      expiryDays: 21,
      windowHours: 12,
      maxTradesPerWindow: 3,
      basket: [
        {
          ...draft.basket[0],
          buyCap: "100",
          buyBudget: "400",
          sellCap: "40",
          sellBudget: "160",
          manualOverride: true,
        },
      ],
    };
    expect(validateHireSettings(edited, { chainId: 296, stableDecimals: stable.decimals })).toEqual([]);
    const options = buildBasketPermitOptions(edited, initialWizardForm(hedera));
    expect(options.expiryDays).toBe(21);
    expect(options.windowSeconds).toBe(12 * 3_600);

    const snapshot: HireSnapshot = {
      blockNumber: 100n,
      nowSeconds: 1_000n,
      owner: "0x1111111111111111111111111111111111111111",
      vault: "0x2222222222222222222222222222222222222222",
      operator: "0x3333333333333333333333333333333333333333",
      firstGrantId: 1n,
      stableBalance: 1_000_000_000n,
      checks: [],
      prices: new Map([
        [stable.address.toLowerCase(), { answer: 100_000_000n, decimals: 8, updatedAt: 1_000n }],
        [asset.address.toLowerCase(), { answer: 5_000_000_000_000n, decimals: 8, updatedAt: 1_000n }], // $50,000 BTC
      ]),
    };
    const bundle = buildCanonicalSettings(edited, 296)!;
    const permit = buildBasketFromIntent(
      registry,
      snapshot,
      bundle.payload,
      [{ token: asset.address, weight: 60, sides: ["buy", "sell"] }],
      options,
    );
    const buyGrant = permit.grants.find((g) => g.side === "buy")!;
    const sellGrant = permit.grants.find((g) => g.side === "sell")!;
    // Buy grant: $100 cap / $400 budget in 6-decimal tUSDC
    expect(buyGrant.params.maxAmountPerTrade).toBe(100_000_000n);
    expect(buyGrant.params.totalBudget).toBe(400_000_000n);
    // Sell grant: $40 cap / $160 budget at $50,000/BTC -> 80,000 / 320,000 sats (NOT copied from buy!)
    expect(sellGrant.params.maxAmountPerTrade).toBe(80_000n);
    expect(sellGrant.params.totalBudget).toBe(320_000n);
    // Expiry & window match rendered draft values exactly
    expect(buyGrant.params.expiry).toBe(1_000n + 21n * 86_400n);
    expect(sellGrant.params.expiry).toBe(1_000n + 21n * 86_400n);
    expect(buyGrant.params.windowSeconds).toBe(12 * 3_600);
    expect(sellGrant.params.windowSeconds).toBe(12 * 3_600);
    expect(buyGrant.params.maxExecutionsPerWindow).toBe(3);
    expect(sellGrant.params.maxExecutionsPerWindow).toBe(3);
  });

  it("applies complete Comfort presets in applyHirePreset including budget, term, and pace", () => {
    const hedera = getChainConfig(296)!;
    const base = createInitialHireDraft({
      farmhand: "trench-digger",
      stable: hedera.tokens[0],
      initialAssets: [hedera.tokens[1]],
    });

    const careful = applyHirePreset({ ...base, totalBudgetUsd: 350 }, "careful");
    expect(careful.totalBudgetUsd).toBe(COMFORT_DEFAULTS.careful.totalBudgetUsd);
    expect(careful.totalPerTradeUsd).toBe(COMFORT_DEFAULTS.careful.totalPerTradeUsd);
    expect(careful.expiryDays).toBe(COMFORT_DEFAULTS.careful.expiryDays);

    const standard = applyHirePreset({ ...base, totalBudgetUsd: 0 }, "standard");
    expect(standard.totalBudgetUsd).toBe(COMFORT_DEFAULTS.standard.totalBudgetUsd);
    const busy = applyHirePreset({ ...base, totalBudgetUsd: Number.NaN }, "busy");
    expect(busy.totalBudgetUsd).toBe(COMFORT_DEFAULTS.busy.totalBudgetUsd);
  });
});
