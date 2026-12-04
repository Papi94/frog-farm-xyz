import type { Address } from "viem";
import { describe, expect, it } from "vitest";
import { getChainConfig, type TokenInfo } from "@/config/chains";
import {
  buildCanonicalSettings,
  buildHireContractHeadline,
  createInitialHireDraft,
  deriveBasketAssetChecks,
  describeTrigger,
  splitBasketByTarget,
  summarizeHireTotals,
  validateHireSettings,
} from "./hireSettings";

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
  it("builds valid canonical weathervane.v1 JSON and deterministic keccak256 hash for a 10-asset basket", () => {
    const draft = createInitialHireDraft({
      farmhand: "weathervane",
      stable: STABLE,
      initialAssets: TEST_BASE_TEN_ASSET_TOKENS,
      comfort: "standard",
    });
    expect(draft.basket).toHaveLength(10);
    expect(validateHireSettings(draft)).toEqual([]);

    const bundle = buildCanonicalSettings(draft, 8453);
    expect(bundle?.schemaId).toBe("weathervane.v1");
    expect(bundle?.payload.farmhand).toBe("weathervane");
    expect(bundle?.payload.stable).toBe(USDC.toLowerCase());
    expect(bundle?.hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(bundle?.canonicalJson).not.toContain(USDC); // lowercase address required by schema
  });

  it("provides gentle inline validation and one-click fixes for Weathervane target total and trim line", () => {
    const draft = createInitialHireDraft({
      farmhand: "weathervane",
      stable: STABLE,
      initialAssets: TEST_BASE_TEN_ASSET_TOKENS.slice(0, 2),
    });
    const broken = {
      ...draft,
      basket: [
        { ...draft.basket[0], targetPct: 55, trimAbovePct: 50 },
        { ...draft.basket[1], targetPct: 45, trimAbovePct: 60 },
      ],
    };
    const issues = validateHireSettings(broken);
    const sumIssue = issues.find((i) => i.id === "wv-target-sum");
    const trimIssue = issues.find((i) => i.id.startsWith("wv-trim-"));
    expect(sumIssue?.fix?.label).toBe("Lower cbBTC target to 45%");
    expect(trimIssue?.fix?.label).toContain("Set cbBTC trim");

    const fixedOnce = sumIssue!.fix!.apply(broken);
    const afterFixes = validateHireSettings(fixedOnce).reduce((d, iss) => (iss.fix ? iss.fix.apply(d) : d), fixedOnce);
    expect(validateHireSettings(afterFixes)).toEqual([]);
  });

  it("validates Trench Digger (trench-digger.v1) dip triggers, buySize cap, and cross-check bounds", () => {
    const draft = createInitialHireDraft({
      farmhand: "trench-digger",
      stable: STABLE,
      initialAssets: TEST_BASE_TEN_ASSET_TOKENS.slice(0, 2),
    });
    expect(validateHireSettings(draft)).toEqual([]);
    const bundle = buildCanonicalSettings(draft, 296);
    expect(bundle?.schemaId).toBe("trench-digger.v1");
    expect(describeTrigger({ kind: "drop24hPct", pct: 3 }, "BTC")).toBe("Buy when BTC drops 3% in a day");

    // Buy size above per-trade cap gets a one-click fix
    const tooLarge = { ...draft, buySize: "999" };
    const capIssue = validateHireSettings(tooLarge).find((i) => i.id === "td-buy-size-cap");
    expect(capIssue?.fix).toBeDefined();
    expect(validateHireSettings(capIssue!.fix!.apply(tooLarge))).toEqual([]);
  });

  it("validates Balancer (balancer.v1) 100% total and band fit with one-click fixes", () => {
    const draft = createInitialHireDraft({
      farmhand: "balancer",
      stable: STABLE,
      initialAssets: TEST_BASE_TEN_ASSET_TOKENS.slice(0, 2),
    });
    expect(validateHireSettings(draft)).toEqual([]);

    const unbalanced = { ...draft, stableTargetPct: 50 };
    const sumIssue = validateHireSettings(unbalanced).find((i) => i.id === "bal-sum-100");
    expect(sumIssue?.fix?.label).toBe("Set cash share to 20%");
    expect(validateHireSettings(sumIssue!.fix!.apply(unbalanced))).toEqual([]);
  });

  it("computes plain combined basket totals and auto-splits caps by target without overriding manual rows", () => {
    const draft = createInitialHireDraft({
      farmhand: "weathervane",
      stable: STABLE,
      initialAssets: TEST_BASE_TEN_ASSET_TOKENS.slice(0, 2),
    });
    const totals = summarizeHireTotals(draft);
    expect(totals.permitCount).toBe(4);
    expect(totals.maxTradesPerWindow).toBe(16);
    expect(totals.sentence).toBe("At most 16 trades every 6 hours across 2 assets, at most $100 per trade.");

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
    expect(deriveBasketAssetChecks({ config: baseSepolia, basket: [
      { ...draft.basket[0], address: baseSepolia.tokens[1].address, symbol: baseSepolia.tokens[1].symbol },
    ] })[0].status).toBe("blocked-price");

    const headline = buildHireContractHeadline(draft);
    expect(draft.execution).toBe("swap");
    expect(headline).not.toMatch(/[()—]/);
  });
});
