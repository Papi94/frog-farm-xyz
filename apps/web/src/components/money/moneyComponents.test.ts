import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import type { HoldPayloadV2 } from "@/components/plan/types";
import {
  DEFAULT_CHART_RANGES,
  EndStateCard,
  MoneyActions,
  MoneyTiles,
  PlanResults,
  ValueChart,
  WalletPreview,
  buildEndStateView,
  computeStance,
  deriveEndStateKind,
  deriveMoneyActions,
  describeHistoryCoverage,
  describeSummaryStatus,
  fillsForPlanAsset,
  formatBpsPct,
  formatPriceE8,
  formatTokenRaw,
  formatUsdE6,
  formatUsdE8,
  grantsForPlanAsset,
  resolveSelectedPlanAsset,
  type PlanEndStateKind,
  type PlanFill,
  type VaultHistoryV1,
  type VaultSummaryV1,
} from "./index";

const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const EXAMPLES_DIR = path.join(REPO_ROOT, "schemas/examples/indexer");

function loadSummaryFixture(name: string): VaultSummaryV1 {
  const filePath = path.join(EXAMPLES_DIR, "summary.v1/valid", `${name}.json`);
  return JSON.parse(readFileSync(filePath, "utf8")) as VaultSummaryV1;
}

function loadHistoryFixture(name: string): VaultHistoryV1 {
  const filePath = path.join(EXAMPLES_DIR, "history.v1/valid", `${name}.json`);
  return JSON.parse(readFileSync(filePath, "utf8")) as VaultHistoryV1;
}

function loadActivityTradeFills(): PlanFill[] {
  const filePath = path.join(EXAMPLES_DIR, "activity.v1/valid/every-kind.json");
  const parsed = JSON.parse(readFileSync(filePath, "utf8")) as {
    items: Array<Record<string, unknown>>;
  };
  return parsed.items
    .filter((item) => item.kind === "trade")
    .map((item) => ({
      grantId: String(item.grantId),
      tokenIn: String(item.tokenIn),
      tokenOut: String(item.tokenOut),
      amountIn: String(item.amountIn),
      amountOut: String(item.amountOut),
      block: Number(item.block),
      time: String(item.time),
      txHash: String(item.txHash),
      side: item.side as "buy" | "sell",
    }));
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

describe("money BigInt formatters", () => {
  it("formats E6, E8, bps, and raw token amounts without float precision loss", () => {
    expect(formatUsdE6("509910000")).toBe("$509.91");
    expect(formatUsdE6("155219973")).toBe("$155.22");
    expect(formatUsdE6("-1450000")).toBe("-$1.45");
    expect(formatUsdE8("15522000000")).toBe("$155.22");
    expect(formatPriceE8("5297610000000")).toBe("$52,976.10");
    expect(formatPriceE8("5119453924914")).toBe("$51,194.54");
    expect(formatPriceE8("4880000")).toBe("$0.0488");
    expect(formatBpsPct("348")).toBe("+3.48%");
    expect(formatBpsPct("-120")).toBe("-1.20%");
    expect(formatTokenRaw("293000", 8, "tWBTC")).toBe("0.00293 tWBTC");
    expect(formatTokenRaw("350000000", 6, "tUSDC")).toBe("350.00 tUSDC");
  });
});

describe("MoneyTiles", () => {
  it("renders one vault result, the holding comparison, exact fixture amounts, and neutral gain badge", () => {
    const summary = loadSummaryFixture("trench-digger-take-profit");
    const html = renderToStaticMarkup(
      createElement(MoneyTiles, {
        summary,
        depositHref: "/vault#deposit",
        withdrawHref: "/withdraw",
      }),
    );
    const text = stripTags(html);

    expect(text).toContain("Testnet USD · no real value");
    expect(text).toContain("$505.22");
    expect(text).toContain("$500.00");
    expect(text).toContain("Put in $600.00 · Taken out $100.00");
    // One result for the vault: worth today against net deposited, shown once.
    expect(text).toContain("Up $5.22 vs net deposited · +1.04%");
    expect(text.split("Up $5.22").length - 1).toBe(1);
    expect(text).not.toContain("TOTAL GAIN OR LOSS");
    // The comparison with holding is the second and last number.
    expect(text).toContain("COMPARED WITH JUST HOLDING");
    expect(text).toContain("$5.22 better");
    expect(text).toContain("If you had just held $500.00");
    expect(text).not.toContain("Ahead");
    expect(text).not.toContain("Effect of plan trades");
    expect(text).toContain("350.00 tUSDC");
    expect(text).toContain("0.00293 tWBTC");
    expect(text).toContain("Test price feed · tWBTC $52,976.10 · updated");
    expect(text).toContain("Test prices can differ from real market prices.");
    expect(text).toContain("Chainlink");
    expect(text).toContain("On-chain");
    expect(text).toContain("43922302");
    // One testnet note on the page: the header pill. No repeated footer disclaimer.
    expect(text).not.toContain("Testnet values have no real dollar value.");

    // Hero buttons are Deposit and Withdraw only (UX-AUDIT P6).
    expect(text).toContain("Deposit");
    expect(text).toContain("Withdraw");
    expect(text).not.toContain("Revoke access");
    expect(text).not.toContain("Advanced owner call");

    // Gain pill uses neutral badge colour, never green success (DMS 8b).
    expect(html).toContain('class="badge pf-status badge-neutral"');
    expect(html).not.toMatch(/badge-success[^>]*>[^<]*Up \$5\.22/);
  });

  it("hides the comparison tile when marketMoveUsdE6 is null and surfaces partial pricing plus chainNote", () => {
    const summary = loadSummaryFixture("no-plan-partial-pricing");
    const html = renderToStaticMarkup(createElement(MoneyTiles, { summary }));
    const text = stripTags(html);

    expect(text).not.toContain("COMPARED WITH JUST HOLDING");
    expect(text).toContain("Partial USD total");
    expect(text).toContain("A held or deposited token has no Chainlink price feed yet.");
    expect(text).toContain("Farmhands can't trade on this network yet. Your vault still holds your tokens.");
    // Worth today is shown once, in the header; the tile grid keeps only net deposited here.
    expect(html).toContain("ff-metric-grid--1");
  });

  it("gates per-token dollar display on priceStatus === fresh so stale worthTodayUsdE6 never renders dollars", () => {
    const base = loadSummaryFixture("trench-digger-take-profit");
    const staleWithWorth: VaultSummaryV1 = {
      ...base,
      money: {
        ...base.money,
        byToken: base.money.byToken.map((token) =>
          token.symbol === "tWBTC"
            ? { ...token, priceStatus: "stale", worthTodayUsdE6: "155219973" }
            : token,
        ),
      },
    };
    const html = renderToStaticMarkup(createElement(MoneyTiles, { summary: staleWithWorth }));
    const text = stripTags(html);

    expect(text).toContain("0.00293 tWBTC · price unavailable right now");
    expect(text).not.toContain("0.00293 tWBTC · $155.22");
    expect(text).toContain("350.00 tUSDC · $350.00");
  });
});

describe("ValueChart", () => {
  it("renders a hand-rolled SVG with net deposited step line, markers, and round provenance from seven-days fixture", () => {
    const summary = loadSummaryFixture("trench-digger-take-profit");
    const history = loadHistoryFixture("seven-days");
    const html = renderToStaticMarkup(
      createElement(ValueChart, {
        history,
        tokens: summary.money.byToken,
        testnet: true,
      }),
    );
    const text = stripTags(html);

    expect(html).toContain("<svg");
    expect(html).toContain("money-chart-line-deposited");
    expect(html).toContain("money-chart-line-value");
    expect(html).not.toContain("money-chart-stale-band");
    expect(html).toContain("money-chart-marker-deposit");
    expect(html).toContain("money-chart-marker-withdraw");
    expect(html).toContain("money-chart-marker-buy");

    expect(text).toContain("Vault value over time");
    expect(text).toContain("On-chain balances · Chainlink rounds");
    expect(text).not.toContain("Price feed stale during shaded window");
    expect(text).toContain("tWBTC");
    expect(text).toContain("Bought 0.00097168 tWBTC with 50.00 tUSDC");
    expect(text).toContain("Chainlink round 18446744073709562402");
    expect(text).toContain("Chainlink $51,400.00");
    expect(text).toContain("Testnet USD");
  });

  it("renders a calm empty state for empty-all fixture without crashing", () => {
    const history = loadHistoryFixture("empty-all");
    const html = renderToStaticMarkup(createElement(ValueChart, { history, testnet: true }));
    const text = stripTags(html);

    expect(text).toContain("No chart history in this range yet.");
    expect(text).toContain("tWBTC");
    expect(html).not.toContain("money-chart-line-value");
  });

  it("drives the stale-window note strictly from rendered shaded bands", () => {
    const summary = loadSummaryFixture("trench-digger-take-profit");
    const base = loadHistoryFixture("seven-days");
    const wbtcAddr = "0x9a65000000000000000000000000000000000002";
    const usdcAddr = "0x600d000000000000000000000000000000000001";

    // Non-null vaultValueUsdE6 with staleTokens draws no band and must not render the shaded-window note.
    const noBandHistory: VaultHistoryV1 = {
      ...base,
      points: base.points.map((pt, idx) =>
        idx === 1 ? { ...pt, vaultValueUsdE6: "505000000", staleTokens: [wbtcAddr] } : pt,
      ),
    };
    const noBandHtml = renderToStaticMarkup(
      createElement(ValueChart, { history: noBandHistory, tokens: summary.money.byToken, testnet: true }),
    );
    expect(noBandHtml).not.toContain("money-chart-stale-band");
    expect(stripTags(noBandHtml)).not.toContain("Price feed stale during shaded window");

    // When a band IS drawn for tWBTC while another non-null point mentions tUSDC, only tWBTC is named.
    const mixedHistory: VaultHistoryV1 = {
      ...base,
      points: [
        { ...base.points[0], vaultValueUsdE6: "100000000", staleTokens: [usdcAddr] },
        { ...base.points[1], vaultValueUsdE6: null, staleTokens: [wbtcAddr] },
      ],
    };
    const mixedHtml = renderToStaticMarkup(
      createElement(ValueChart, { history: mixedHistory, tokens: summary.money.byToken, testnet: true }),
    );
    const mixedText = stripTags(mixedHtml);
    expect(mixedHtml).toContain("money-chart-stale-band");
    expect(mixedText).toContain("Price feed stale during shaded window: tWBTC.");
    expect(mixedText).not.toContain("Price feed stale during shaded window: tUSDC");
    expect(mixedText).not.toContain("tWBTC, tUSDC");
    expect(mixedText).not.toContain("tUSDC, tWBTC");
  });

  it("marks partial-priced points with non-null vaultValueUsdE6 in the SVG, legend, and footnote", () => {
    const summary = loadSummaryFixture("trench-digger-take-profit");
    const base = loadHistoryFixture("seven-days");
    const wbtcAddr = "0x9a65000000000000000000000000000000000002";

    const partialHistory: VaultHistoryV1 = {
      ...base,
      points: base.points.map((pt, idx) =>
        idx === 2
          ? { ...pt, vaultValueUsdE6: "350000000", partial: true, staleTokens: [wbtcAddr] }
          : pt,
      ),
    };
    const html = renderToStaticMarkup(
      createElement(ValueChart, { history: partialHistory, tokens: summary.money.byToken, testnet: true }),
    );
    const text = stripTags(html);

    expect(html).toContain("money-chart-partial-dot");
    expect(text).toContain("Partial price");
    expect(text).toContain("Partial price points exclude tokens without a fresh Chainlink feed: tWBTC.");

    // Non-partial history must not show the partial marker or legend entry.
    const cleanHtml = renderToStaticMarkup(
      createElement(ValueChart, { history: base, tokens: summary.money.byToken, testnet: true }),
    );
    expect(cleanHtml).not.toContain("money-chart-partial-dot");
    expect(stripTags(cleanHtml)).not.toContain("Partial price points exclude");
  });

  it("includes UTC time on x-axis ticks when a 7D/30D/All chart spans under 48 hours so dates never repeat", () => {
    const summary = loadSummaryFixture("trench-digger-take-profit");
    const base = loadHistoryFixture("seven-days");
    const t0 = 1_796_405_817; // Dec 04, 2026 17:36 UTC
    const shortSpanHistory: VaultHistoryV1 = {
      ...base,
      range: "7d",
      fromTime: String(t0),
      toTime: String(t0 + 9 * 3600),
      points: [
        { ...base.points[0], t: String(t0) },
        { ...base.points[1], t: String(t0 + 9 * 3600) },
      ],
      markers: [],
    };
    const html = renderToStaticMarkup(
      createElement(ValueChart, { history: shortSpanHistory, tokens: summary.money.byToken, testnet: true }),
    );
    const axisMatch = html.match(/<g class="money-chart-axis">([\s\S]*?)<\/g>/);
    expect(axisMatch).not.toBeNull();
    const labels = [...(axisMatch?.[1].matchAll(/<text[^>]*>([^<]+)<\/text>/g) ?? [])].map((m) => m[1]);
    expect(labels.length).toBe(5);
    expect(new Set(labels).size).toBe(5);
    expect(labels[0]).toMatch(/Dec 04 \d{2}:\d{2}/);
  });

  it("renders 24H, 7D, 30D, and All chips by default plus honest empty and short-history states", () => {
    expect(DEFAULT_CHART_RANGES).toEqual(["24h", "7d", "30d", "all"]);
    const summary = loadSummaryFixture("trench-digger-take-profit");
    const base = loadHistoryFixture("seven-days");

    // Default range chips include 24H, 7D, 30D, All.
    const defaultHtml = renderToStaticMarkup(
      createElement(ValueChart, {
        history: base,
        tokens: summary.money.byToken,
        testnet: true,
        onRangeChange: () => undefined,
      }),
    );
    const defaultText = stripTags(defaultHtml);
    expect(defaultText).toContain("24H");
    expect(defaultText).toContain("7D");
    expect(defaultText).toContain("30D");
    expect(defaultText).toContain("All");

    // Empty 24h window offers a calm action to view All history.
    const empty24h: VaultHistoryV1 = { ...loadHistoryFixture("empty-all"), range: "24h" };
    expect(describeHistoryCoverage(empty24h).kind).toBe("empty");
    const empty24hText = stripTags(
      renderToStaticMarkup(
        createElement(ValueChart, {
          history: empty24h,
          testnet: true,
          onRangeChange: () => undefined,
        }),
      ),
    );
    expect(empty24hText).toContain("No chart history in this range yet.");
    expect(empty24hText).toContain("View All history");

    // Single priced snapshot explains honestly instead of implying a trend line.
    const singlePoint: VaultHistoryV1 = {
      ...base,
      range: "24h",
      points: [base.points[0]],
    };
    expect(describeHistoryCoverage(singlePoint).kind).toBe("single-point");
    const singleHtml = renderToStaticMarkup(
      createElement(ValueChart, { history: singlePoint, tokens: summary.money.byToken, testnet: true }),
    );
    expect(singleHtml).toContain('data-chart-coverage="single-point"');
    expect(stripTags(singleHtml)).toContain("Showing 1 priced snapshot in this range so far.");

    // Short history inside a 30D window surfaces the actual covered span honestly.
    const firstT = Number(base.points[0].t);
    const short30d: VaultHistoryV1 = {
      ...base,
      range: "30d",
      points: [
        base.points[0],
        { ...base.points[1], t: String(firstT + 3 * 3600) },
      ],
    };
    expect(describeHistoryCoverage(short30d).kind).toBe("short");
    const shortHtml = renderToStaticMarkup(
      createElement(ValueChart, { history: short30d, tokens: summary.money.byToken, testnet: true }),
    );
    expect(shortHtml).toContain('data-chart-coverage="short"');
    expect(stripTags(shortHtml)).toContain("Vault history covers 3 hours in this 30D window so far.");

    // All-unpriced snapshots note that prices are left blank.
    const unpricedHistory: VaultHistoryV1 = {
      ...base,
      points: base.points.map((pt) => ({ ...pt, vaultValueUsdE6: null })),
    };
    expect(describeHistoryCoverage(unpricedHistory).kind).toBe("unpriced");
    const unpricedHtml = renderToStaticMarkup(
      createElement(ValueChart, { history: unpricedHistory, tokens: summary.money.byToken, testnet: true }),
    );
    expect(unpricedHtml).toContain('data-chart-coverage="unpriced"');
    expect(stripTags(unpricedHtml)).toContain("No priced vault snapshots in this range yet.");
  });
});

describe("Multi-asset basket tabs (MoneyTiles & PlanResults)", () => {
  it("renders per-asset basket tabs in PlanResults and scopes cost basis, grants, and fills per asset", () => {
    const base = loadSummaryFixture("trench-digger-take-profit");
    const wethAddr = "0x3333000000000000000000000000000000000003";
    const wbtcAsset = base.plan!.assets[0];
    const wethAsset = {
      ...wbtcAsset,
      asset: { address: wethAddr, symbol: "tWETH", decimals: 18 },
      book: {
        ...wbtcAsset.book!,
        fills: 1,
        units: "500000000000000000", // 0.5 tWETH
        bought: "500000000000000000",
        cost: "120000000",
        avgCostE8: "240000000000", // $2,400
        valueE8: "130000000000", // $1,300
        basisE8: "120000000000",
        upBps: "833",
        resultSinceHireUsdE6: "100000000",
        vaultHoldsRaw: "500000000000000000",
      },
      price: {
        ...wbtcAsset.price!,
        assetE8: "260000000000",
      },
    };
    const wethBuyGrant = {
      ...base.plan!.grants[0],
      grantId: "99",
      tokenOut: wethAddr,
      totalBudgetRaw: "300000000",
      spentRaw: "120000000",
    };

    const multiPlanSummary: VaultSummaryV1 = {
      ...base,
      money: {
        ...base.money,
        byToken: [
          ...base.money.byToken,
          {
            token: wethAddr,
            symbol: "tWETH",
            decimals: 18,
            depositedRaw: "0",
            withdrawnRaw: "0",
            balanceNowRaw: "500000000000000000",
            priceE8: "260000000000",
            priceRoundId: "18446744073709562499",
            priceUpdatedAt: base.asOf.time,
            priceStatus: "fresh",
            worthTodayUsdE6: "1300000000",
          },
        ],
      },
      plan: {
        ...base.plan!,
        grants: [...base.plan!.grants, wethBuyGrant],
        assets: [wbtcAsset, wethAsset],
      },
    };

    const fills: PlanFill[] = [
      ...loadActivityTradeFills(),
      {
        grantId: "99",
        tokenIn: wbtcAsset.stable.address,
        tokenOut: wethAddr,
        amountIn: "120000000",
        amountOut: "500000000000000000",
        block: 43922410,
        time: base.asOf.time,
        txHash: "0x9999999999999999999999999999999999999999999999999999999999999999",
        side: "buy",
      },
    ];

    // Single-asset plan stays free of basket tabs.
    const singleHtml = renderToStaticMarkup(createElement(PlanResults, { summary: base }));
    expect(singleHtml).not.toContain("BASKET ASSETS");

    // Multi-asset helpers resolve asset, grants, and fills cleanly.
    expect(resolveSelectedPlanAsset(multiPlanSummary.plan!.assets, wethAddr)?.asset.symbol).toBe("tWETH");
    expect(grantsForPlanAsset(multiPlanSummary.plan!, wethAsset).buyGrant?.grantId).toBe("99");
    expect(fillsForPlanAsset(fills, multiPlanSummary.plan!, wethAsset)).toHaveLength(1);

    // Selected tWETH tab renders tWETH cost basis and budget instead of tWBTC.
    const wethHtml = renderToStaticMarkup(
      createElement(PlanResults, {
        summary: multiPlanSummary,
        fills,
        selectedAssetAddress: wethAddr,
      }),
    );
    const wethText = stripTags(wethHtml);
    expect(wethText).toContain("BASKET ASSETS · 2");
    expect(wethText).toContain("tWBTC");
    expect(wethText).toContain("tWETH");
    expect(wethText).toContain("You've accumulated 0.5 tWETH at an average of $2,400.00");
    expect(wethText).toContain("300 tUSDC");

    // MoneyTiles shows Vault assets basket tabs when 3+ tokens are present, and hides them on 2-token vaults.
    const twoTokenHtml = renderToStaticMarkup(createElement(MoneyTiles, { summary: base }));
    expect(twoTokenHtml).not.toContain("VAULT ASSETS");

    // On the default "All assets" tab, every tab's aria-controls points at a rendered role="tabpanel".
    const defaultThreeTokenHtml = renderToStaticMarkup(
      createElement(MoneyTiles, {
        summary: multiPlanSummary,
      }),
    );
    const defaultControlsMatches = [...defaultThreeTokenHtml.matchAll(/aria-controls="([^"]+)"/g)];
    expect(defaultControlsMatches.length).toBe(4);
    for (const match of defaultControlsMatches) {
      expect(defaultThreeTokenHtml).toContain(`id="${match[1]}" role="tabpanel"`);
    }
    expect(stripTags(defaultThreeTokenHtml)).toContain("All 3 vault assets");

    const threeTokenHtml = renderToStaticMarkup(
      createElement(MoneyTiles, {
        summary: multiPlanSummary,
        initialSelectedToken: wethAddr,
      }),
    );
    const threeTokenText = stripTags(threeTokenHtml);
    expect(threeTokenText).toContain("VAULT ASSETS · 3");
    expect(threeTokenText).toContain("All assets");
    expect(threeTokenText).toContain("tWETH · 0.5 tWETH");
    expect(threeTokenText).toContain("$1,300.00");
    expect(threeTokenText).toContain("Chainlink $2,600.00");
    const selectedControlsMatches = [...threeTokenHtml.matchAll(/aria-controls="([^"]+)"/g)];
    expect(selectedControlsMatches.length).toBe(4);
    for (const match of selectedControlsMatches) {
      expect(threeTokenHtml).toContain(`id="${match[1]}" role="tabpanel"`);
    }

    // PlanResults never resolves celebrating farmerWelcome art for an unverified hosted plan with took-profit.
    const unverifiedTookProfit = {
      ...base,
      plan: {
        ...base.plan!,
        settingsStatus: "missing" as const,
        state: "finished" as const,
        endReason: "took-profit" as const,
      },
    };
    const unverifiedPlanHtml = renderToStaticMarkup(
      createElement(PlanResults, { summary: unverifiedTookProfit }),
    );
    expect(unverifiedPlanHtml).toContain("resting-farmhand.webp");
    expect(unverifiedPlanHtml).not.toContain("farmer-welcome.webp");
  });
});

describe("PlanResults", () => {
  it("renders Trench Digger cost basis, take-profit progress, buy budget, and trades behind the number", () => {
    const summary = loadSummaryFixture("trench-digger-take-profit");
    const fills = loadActivityTradeFills();
    const html = renderToStaticMarkup(createElement(PlanResults, { summary, fills }));
    const text = stripTags(html);

    expect(text).toContain("Trench Digger");
    expect(text).toContain("Sells 50% of its tWBTC once it is up 10% on cost, then stops buying tWBTC.");
    expect(text).toContain("You've accumulated 0.00293 tWBTC at an average of $51,194.54");
    expect(text).toContain("Progress to take profit · +3.47% of +10%");
    expect(text).toContain("Sell 50% · then stop");
    expect(text).toContain("Now $155.22 · Cost basis $150.00");
    expect(text).toContain("Buy budget used");
    expect(text).toContain("150");
    expect(text).toContain("200 tUSDC");
    expect(text).toContain("TRADES");
    expect(text).not.toContain("TRADES BEHIND THE NUMBER");
    expect(text).toContain("50.00 tUSDC");
    expect(text).toContain("0.00097912 tWBTC");
    expect(text).toContain("$51,066.26");
    expect(text).toContain("Previous plans · 1");
  });

  it("renders Weathervane in-market stance, comparison against holding, average cost, sell-only copy, and oversell fallback", () => {
    const summary = loadSummaryFixture("weathervane-sell-only");
    const html = renderToStaticMarkup(createElement(PlanResults, { summary }));
    const text = stripTags(html);

    expect(text).toContain("Weathervane");
    expect(text).toContain("In the market");
    expect(text).toContain("50% tWBTC");
    expect(text).toContain("50% tUSDC");
    expect(text).toContain("Too few trades to judge yet");
    // One number beside the agent's name: the comparison with just holding. No result since hire, no Realized.
    // The holding comparison is the vault's own figure and says so; the agent's trade count is a separate line.
    expect(text).toContain("YOUR VAULT VS JUST HOLDING");
    expect(text).toContain("Your vault is $6.61 better than just holding your deposits.");
    expect(text).toContain("Weathervane on this plan: 2 buys so far. Too few trades to judge yet.");
    expect(text).not.toContain("COMPARED WITH JUST HOLDING · 2 TRADES");
    expect(text).not.toContain("since hire");
    expect(text).not.toContain("Realized");
    expect(text).not.toContain("RESULT SINCE HIRE");
    expect(text).toContain("$51,282.05");
    expect(text).toContain("Buying is stopped. Weathervane can still move your tWBTC to cash.");
    expect(text).toContain("Loss stop rule:");

    // Verify oversell hides the average-cost tile instead of showing a "Not applicable" tile.
    const oversellSummary: VaultSummaryV1 = {
      ...summary,
      plan: summary.plan
        ? {
            ...summary.plan,
            assets: summary.plan.assets.map((entry) => ({
              ...entry,
              book: entry.book ? { ...entry.book, oversell: true, avgCostE8: null } : null,
            })),
          }
        : null,
    };
    const oversellText = stripTags(renderToStaticMarkup(createElement(PlanResults, { summary: oversellSummary })));
    expect(oversellText).not.toContain("Not applicable");
    expect(oversellText).not.toContain("AVG COST OF HELD TWBTC");
    expect(oversellText).toContain("Sold tWBTC that was already in your vault before hire.");
  });

  it("renders Weathervane in-cash state when asset balance is zero", () => {
    const base = loadSummaryFixture("weathervane-sell-only");
    const inCash: VaultSummaryV1 = {
      ...base,
      money: {
        ...base.money,
        byToken: base.money.byToken.map((t) =>
          t.symbol === "tWBTC" ? { ...t, balanceNowRaw: "0", worthTodayUsdE6: "0" } : t,
        ),
      },
    };
    const html = renderToStaticMarkup(createElement(PlanResults, { summary: inCash }));
    const text = stripTags(html);

    expect(text).toContain("In cash · 100% tUSDC");
  });

  it("shows 'Price unavailable right now' without fabricating 0% or 100% when Weathervane prices are null/stale or a token is missing", () => {
    const base = loadSummaryFixture("weathervane-sell-only");

    // Case 1: null worthTodayUsdE6 + stale feed on held tWBTC
    const staleNullPrice: VaultSummaryV1 = {
      ...base,
      money: {
        ...base.money,
        byToken: base.money.byToken.map((t) =>
          t.symbol === "tWBTC" ? { ...t, priceStatus: "stale", worthTodayUsdE6: null } : t,
        ),
      },
    };
    expect(computeStance(staleNullPrice, staleNullPrice.plan?.assets[0])?.status).toBe("unavailable");
    const staleNullHtml = renderToStaticMarkup(createElement(PlanResults, { summary: staleNullPrice }));
    const staleNullText = stripTags(staleNullHtml);
    expect(staleNullText).toContain("Price unavailable right now");
    expect(staleNullText).toContain("Chainlink · stale");
    expect(staleNullText).toContain("0.0039 tWBTC");
    expect(staleNullText).toContain("200.00 tUSDC");
    expect(staleNullText).not.toContain("100%");
    expect(staleNullText).not.toContain("0%");
    expect(staleNullHtml).not.toContain('aria-label="tWBTC share of vault"');

    // Case 2: stale priceStatus even when worthTodayUsdE6 is still populated
    const staleWithValue: VaultSummaryV1 = {
      ...base,
      money: {
        ...base.money,
        byToken: base.money.byToken.map((t) =>
          t.symbol === "tWBTC" ? { ...t, priceStatus: "stale" } : t,
        ),
      },
    };
    expect(computeStance(staleWithValue, staleWithValue.plan?.assets[0])?.status).toBe("unavailable");
    const staleWithValueText = stripTags(renderToStaticMarkup(createElement(PlanResults, { summary: staleWithValue })));
    expect(staleWithValueText).toContain("Price unavailable right now");
    expect(staleWithValueText).not.toContain("100%");
    expect(staleWithValueText).not.toContain("0%");

    // Case 3: token missing from byToken (must never fabricate 0 tWBTC or 0%/100%)
    const missingToken: VaultSummaryV1 = {
      ...base,
      money: {
        ...base.money,
        byToken: base.money.byToken.filter((t) => t.symbol !== "tWBTC"),
      },
    };
    const missingStance = computeStance(missingToken, missingToken.plan?.assets[0]);
    expect(missingStance?.status).toBe("unavailable");
    expect(missingStance?.assetBalance).toBe("tWBTC balance unavailable");
    const missingTokenHtml = renderToStaticMarkup(createElement(PlanResults, { summary: missingToken }));
    const missingTokenText = stripTags(missingTokenHtml);
    const stanceStart = missingTokenHtml.indexOf('aria-label="Weathervane current stance"');
    const stanceEnd = missingTokenHtml.indexOf('class="hire-contract-box"', stanceStart);
    expect(stanceStart).toBeGreaterThan(-1);
    expect(stanceEnd).toBeGreaterThan(stanceStart);
    const stanceText = stripTags(missingTokenHtml.slice(stanceStart, stanceEnd));
    expect(missingTokenText).toContain("Price unavailable right now");
    expect(stanceText).toContain("Price unavailable right now");
    expect(stanceText).toContain("tWBTC balance unavailable");
    expect(stanceText).not.toContain("0 tWBTC");
    expect(missingTokenText).not.toContain("100%");
    expect(missingTokenText).not.toContain("0%");
  });

  it("gates the Weathervane 'Compared with holding' tile on all three comparison fields", () => {
    const base = loadSummaryFixture("weathervane-sell-only");

    const missingMarketMove: VaultSummaryV1 = {
      ...base,
      money: {
        ...base.money,
        planTradesEffectUsdE6: "6606790",
        marketMoveUsdE6: null,
        holdDepositsNowUsdE6: "400000000",
      },
    };
    const missingMarketText = stripTags(
      renderToStaticMarkup(createElement(PlanResults, { summary: missingMarketMove })),
    );
    expect(missingMarketText).not.toContain("COMPARED WITH HOLDING");
    expect(missingMarketText).not.toContain("Comparison requires complete Chainlink prices");
    expect(missingMarketText).not.toContain("compared with holding deposits");

    const missingHoldDeposits: VaultSummaryV1 = {
      ...base,
      money: {
        ...base.money,
        planTradesEffectUsdE6: "6606790",
        marketMoveUsdE6: "0",
        holdDepositsNowUsdE6: null,
      },
    };
    const missingHoldText = stripTags(
      renderToStaticMarkup(createElement(PlanResults, { summary: missingHoldDeposits })),
    );
    expect(missingHoldText).not.toContain("COMPARED WITH HOLDING");
    expect(missingHoldText).not.toContain("Comparison requires complete Chainlink prices");
    expect(missingHoldText).not.toContain("compared with holding deposits");
  });

  it("renders BYO starting state and legacy overlap notice cleanly", () => {
    const byo = loadSummaryFixture("byo-starting");
    const byoText = stripTags(renderToStaticMarkup(createElement(PlanResults, { summary: byo })));
    expect(byoText).toContain("Your own agent");
    expect(byoText).toContain("Not run by Frog Farm");
    expect(byoText).toContain("Waiting for the first signed report.");

    const overlap = loadSummaryFixture("legacy-overlap");
    const overlapText = stripTags(
      renderToStaticMarkup(createElement(PlanResults, { summary: overlap, onStopOverlap: () => {} })),
    );
    expect(overlapText).toMatch(/older .* still (has|have) live limits on this vault\./i);
    expect(overlapText).toMatch(/Stop the older agents?/);
    expect(overlapText).not.toContain("Hosted plan");
  });

  it("renders hosted-settings-missing and hosted-settings-invalid fixtures with catalog copy and never a Farmhand name", () => {
    const missing = loadSummaryFixture("hosted-settings-missing");
    const missingText = stripTags(renderToStaticMarkup(createElement(PlanResults, { summary: missing })));
    expect(missingText).toContain("Farmhand · settings missing");
    expect(missingText).not.toContain("Hosted plan");
    expect(missingText).toContain("This plan's settings aren't on-chain yet, so its Farmhand holds.");
    expect(missingText).toContain("The plan ends on Jan 3, 2027. Your tokens stay in your vault until you withdraw.");
    expect(missingText).not.toContain("Trench Digger");
    expect(missingText).not.toContain("Weathervane");
    expect(missingText).not.toContain("Blue Chip");
    expect(missingText).not.toContain("Your own agent");

    const invalid = loadSummaryFixture("hosted-settings-invalid");
    const invalidText = stripTags(renderToStaticMarkup(createElement(PlanResults, { summary: invalid })));
    expect(invalidText).toContain("Farmhand · settings invalid");
    expect(invalidText).toContain("This plan's settings didn't pass checks, so its Farmhand holds.");
    expect(invalidText).toContain("No live permission lets it buy an asset in the settings.");
    expect(invalidText).toContain("buy-not-granted");
    expect(invalidText).not.toContain("Trench Digger");
    expect(invalidText).not.toContain("Weathervane");
    expect(invalidText).not.toContain("Blue Chip");
    expect(invalidText).not.toContain("Your own agent");
  });

  it("handles fills-with-null-prices, units-0 sold-all, direct-deposit vs withdrawal, grant-scoped fills, and partial-pricing Notice", () => {
    const base = loadSummaryFixture("trench-digger-take-profit");
    const baseFills = loadActivityTradeFills();

    // 1. fills > 0 with null avgCostE8 / upBps / valueE8 / basisE8 must NOT claim "No dip buys" or "Waiting for first buy".
    const nullPricesSummary: VaultSummaryV1 = {
      ...base,
      money: {
        ...base.money,
        pricing: { partial: true, partialReasons: ["price-stale"], oldestPriceAt: null },
      },
      plan: base.plan
        ? {
            ...base.plan,
            assets: base.plan.assets.map((entry) => ({
              ...entry,
              price: null,
              book: entry.book
                ? {
                    ...entry.book,
                    avgCostE8: null,
                    upBps: null,
                    valueE8: null,
                    basisE8: null,
                  }
                : null,
            })),
          }
        : null,
    };
    const nullPricesText = stripTags(renderToStaticMarkup(createElement(PlanResults, { summary: nullPricesSummary })));
    expect(nullPricesText).toContain("You've accumulated 0.00293 tWBTC. Average cost is not available yet.");
    expect(nullPricesText).toContain("Progress to take profit · Price unavailable right now · target +10%");
    expect(nullPricesText).toContain("Not available yet");
    expect(nullPricesText).toContain("Partial USD total.");
    expect(nullPricesText).toContain("A Chainlink price feed is stale, so that token is excluded from live USD totals.");
    expect(nullPricesText).not.toContain("No tWBTC dip buys filled yet");
    expect(nullPricesText).not.toContain("Waiting for first buy");
    expect(nullPricesText).not.toContain("Cost basis starts after the first buy fill");

    // 2. fills > 0 with units === "0" after full take-profit must show sold-all copy, never "no buys".
    const soldAllSummary: VaultSummaryV1 = {
      ...base,
      plan: base.plan
        ? {
            ...base.plan,
            state: "finished",
            endReason: "took-profit",
            assets: base.plan.assets.map((entry) => ({
              ...entry,
              book: entry.book
                ? {
                    ...entry.book,
                    fills: 4,
                    units: "0",
                    vaultHoldsRaw: "0",
                    avgCostE8: null,
                    basisE8: null,
                    valueE8: null,
                    upBps: null,
                  }
                : null,
              takeProfit: entry.takeProfit ? { ...entry.takeProfit, reached: true, finished: true, sellAmountRaw: "0" } : null,
            })),
          }
        : null,
    };
    const soldAllText = stripTags(renderToStaticMarkup(createElement(PlanResults, { summary: soldAllSummary })));
    expect(soldAllText).toContain("All tWBTC bought under this plan was sold at take profit.");
    expect(soldAllText).toContain("Progress to take profit · Take profit completed · target +10%");
    expect(soldAllText).toContain("All bought tWBTC sold at take profit");
    expect(soldAllText).toContain("Take-profit sale completed");
    expect(soldAllText).not.toContain("No tWBTC dip buys filled yet");
    expect(soldAllText).not.toContain("Waiting for first buy");
    expect(soldAllText).not.toContain("Cost basis starts after the first buy fill");

    // 3. vaultHoldsRaw > units (owner deposited directly) must NOT say "after your withdrawal".
    const directDepositSummary: VaultSummaryV1 = {
      ...base,
      plan: base.plan
        ? {
            ...base.plan,
            assets: base.plan.assets.map((entry) => ({
              ...entry,
              book: entry.book ? { ...entry.book, vaultHoldsRaw: "493000" } : null,
            })),
          }
        : null,
    };
    const directDepositText = stripTags(
      renderToStaticMarkup(createElement(PlanResults, { summary: directDepositSummary })),
    );
    expect(directDepositText).toContain("Vault holds 0.00493 tWBTC in total, including 0.002 tWBTC not bought by this plan.");
    expect(directDepositText).not.toContain("after your withdrawal");

    // 4. vaultHoldsRaw < units (owner withdrew) says "after your withdrawal".
    const withdrawnSummary: VaultSummaryV1 = {
      ...base,
      plan: base.plan
        ? {
            ...base.plan,
            assets: base.plan.assets.map((entry) => ({
              ...entry,
              book: entry.book ? { ...entry.book, vaultHoldsRaw: "193000" } : null,
            })),
          }
        : null,
    };
    const withdrawnText = stripTags(renderToStaticMarkup(createElement(PlanResults, { summary: withdrawnSummary })));
    expect(withdrawnText).toContain("Vault holds 0.00193 tWBTC now after your withdrawal.");

    // 5. Fills from unrelated grantIds are filtered out so PlanResults only shows this plan's own fills.
    const foreignFill: PlanFill = {
      ...baseFills[0],
      grantId: "999",
      txHash: "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    };
    const filteredText = stripTags(
      renderToStaticMarkup(createElement(PlanResults, { summary: base, fills: [...baseFills, foreignFill] })),
    );
    expect(filteredText).toContain("0x7a7a");
    expect(filteredText).not.toContain("0xdead");
  });
});

describe("EndStateCard", () => {
  const allSevenStates: PlanEndStateKind[] = [
    "took-profit",
    "budget-used",
    "ended-on-date",
    "stopped",
    "parked",
    "sell-only",
    "no-cash",
  ];

  it("derives end state kinds directly from frozen summary fixtures", () => {
    expect(deriveEndStateKind(loadSummaryFixture("finished-took-profit").plan)).toBe("took-profit");
    expect(deriveEndStateKind(loadSummaryFixture("weathervane-sell-only").plan)).toBe("sell-only");
    expect(deriveEndStateKind(loadSummaryFixture("trench-digger-take-profit").plan)).toBeNull();
    expect(deriveEndStateKind(loadSummaryFixture("no-plan-partial-pricing").plan)).toBeNull();
  });

  it("renders all seven end and attention states with money-only actions and zero jargon", () => {
    const tookProfitFixture = loadSummaryFixture("finished-took-profit");
    const sellOnlyFixture = loadSummaryFixture("weathervane-sell-only");

    for (const kind of allSevenStates) {
      const source = kind === "sell-only" || kind === "parked" ? sellOnlyFixture : tookProfitFixture;
      const view = buildEndStateView(source, kind);
      expect(view).not.toBeNull();
      expect(view!.actions.length).toBeGreaterThanOrEqual(2);

      const html = renderToStaticMarkup(createElement(EndStateCard, { summary: source, state: kind }));
      const text = stripTags(html);

      expect(html).toContain(`data-end-state="${kind}"`);
      expect(text).toContain(`On-chain block ${source.asOf.block}`);

      // Never operator jargon, grant IDs, or "switch to another Farmhand".
      expect(text).not.toMatch(/switch\s+to/i);
      expect(text).not.toMatch(/grant\s*#/i);
      expect(text).not.toContain("resumeNonce");
      expect(text).not.toContain("0x8959");
      expect(text).not.toContain("0x7099");
      expect(text).not.toMatch(/\bsafe(?:ly)?\b/i);
      expect(text).not.toMatch(/[()—–]/);
    }

    // Spot-check specific state money labels.
    expect(buildEndStateView(tookProfitFixture, "took-profit")!.actions.map((a) => a.label)).toEqual([
      "Withdraw $432.63 of tUSDC",
      "Take my money out",
      "Keep holding in vault",
    ]);
    expect(buildEndStateView(tookProfitFixture, "budget-used")!.actions.map((a) => a.label)).toEqual([
      "Withdraw $82.63 of tWBTC",
      "Add more budget",
      "Take my money out",
    ]);
    expect(buildEndStateView(sellOnlyFixture, "parked")!.actions.map((a) => a.label)).toEqual([
      "Let it trade again",
      "Stop for good",
      "Take my money out",
    ]);
    expect(buildEndStateView(sellOnlyFixture, "sell-only")!.actions.map((a) => a.label)).toEqual([
      "Stop Weathervane",
      "Take my money out",
      "Withdraw $206.61 of tWBTC",
    ]);
    expect(buildEndStateView(tookProfitFixture, "no-cash")!.actions.map((a) => a.label)).toEqual([
      "Deposit tUSDC",
      "Stop buying",
      "Withdraw $82.63 of tWBTC",
    ]);
  });

  it("handles zero balances without 'no tokens' or no-op withdraws, missing stable in no-cash, and stale worthTodayUsdE6", () => {
    const base = loadSummaryFixture("finished-took-profit");
    const emptyVault: VaultSummaryV1 = {
      ...base,
      money: {
        ...base.money,
        worthTodayUsdE6: "0",
        byToken: base.money.byToken.map((token) => ({
          ...token,
          balanceNowRaw: "0",
          worthTodayUsdE6: "0",
        })),
      },
    };

    for (const kind of allSevenStates) {
      const view = buildEndStateView(emptyVault, kind);
      expect(view).not.toBeNull();
      expect(view!.actions.some((a) => a.id === "withdraw-all" || a.id === "withdraw-asset" || a.id === "withdraw-stable")).toBe(false);
      const html = renderToStaticMarkup(createElement(EndStateCard, { summary: emptyVault, state: kind }));
      const text = stripTags(html);
      expect(text).not.toContain("no tokens");
      expect(text).not.toContain("Your no tokens");
      expect(text).not.toContain("Moves no tokens");
      expect(text).not.toContain("Take my money out");
    }

    // Missing stable token in no-cash must show cash balance unavailable, never fabricated "0.00 tUSDC".
    const missingStable: VaultSummaryV1 = {
      ...emptyVault,
      money: {
        ...emptyVault.money,
        byToken: emptyVault.money.byToken.filter((token) => token.symbol !== "tUSDC"),
      },
    };
    const missingStableText = stripTags(
      renderToStaticMarkup(createElement(EndStateCard, { summary: missingStable, state: "no-cash" })),
    );
    expect(missingStableText).toContain("Cash balance unavailable for tUSDC right now.");
    expect(missingStableText).not.toContain("0.00 tUSDC");

    // Stale price with populated worthTodayUsdE6 must show raw token amount + "Price unavailable right now.", never dollars.
    const staleWorth: VaultSummaryV1 = {
      ...base,
      money: {
        ...base.money,
        byToken: base.money.byToken.map((token) => ({
          ...token,
          priceStatus: "stale",
        })),
      },
    };
    const staleTpView = buildEndStateView(staleWorth, "took-profit")!;
    expect(staleTpView.actions[0].label).toBe("Withdraw 432.626 tUSDC");
    expect(staleTpView.actions[0].label).not.toContain("$");
    expect(staleTpView.actions[0].description).toContain("Price unavailable right now.");

    const staleBudgetView = buildEndStateView(staleWorth, "budget-used")!;
    expect(staleBudgetView.actions[0].label).toBe("Withdraw 0.001465 tWBTC");
    expect(staleBudgetView.actions[0].label).not.toContain("$");
    expect(staleBudgetView.actions[0].description).toContain("Price unavailable right now.");
  });
});

describe("MoneyActions & WalletPreview", () => {
  it("renders money-only actions and inline pre-MetaMask preview from trench-digger fixture", () => {
    const summary = loadSummaryFixture("trench-digger-take-profit");
    const actions = deriveMoneyActions(summary);
    expect(actions.map((a) => a.buttonLabel)).toEqual([
      "Withdraw $155.22 of tWBTC",
      "Stop buying",
      "Extend the budget",
      "Take my money out",
    ]);

    const html = renderToStaticMarkup(
      createElement(MoneyActions, {
        summary,
        estimatedFeeLabel: "0.06 HBAR",
        chainName: "Hedera testnet",
      }),
    );
    const text = stripTags(html);
    expect(text).toContain("What can I do with my money right now?");
    expect(text).toContain("Withdraw $155.22 of tWBTC");
    expect(text).toContain("Stop buying");
    // No hand-holding strip until the owner cancels a wallet prompt.
    expect(text).not.toContain("Before your wallet opens");
    expect(text).not.toContain("Your wallet will show");
    expect(text).not.toContain("never advises");
    expect(text).toContain("Only you can withdraw");
    expect(text).not.toContain("Owner wallet only");
  });

  it("emits only one 'deposit' action with unique keys for a running no-cash plan with zero balances", () => {
    const base = loadSummaryFixture("trench-digger-take-profit");
    const noCashZero: VaultSummaryV1 = {
      ...base,
      money: {
        ...base.money,
        worthTodayUsdE6: "0",
        byToken: base.money.byToken.map((token) => ({
          ...token,
          balanceNowRaw: "0",
          worthTodayUsdE6: "0",
        })),
      },
      plan: base.plan
        ? {
            ...base.plan,
            state: "running",
            activity: "no-cash",
          }
        : null,
    };

    const actions = deriveMoneyActions(noCashZero);
    const depositActions = actions.filter((action) => action.id === "deposit");
    expect(depositActions).toHaveLength(1);
    expect(depositActions[0].buttonLabel).toBe("Deposit tUSDC");
    expect(new Set(actions.map((action) => action.id)).size).toBe(actions.length);

    const html = renderToStaticMarkup(createElement(MoneyActions, { summary: noCashZero }));
    const text = stripTags(html);
    expect(text).toContain("Deposit tUSDC");
    expect(text).not.toContain("Deposit funds");
    expect(text).not.toContain("no tokens");
    expect(text).toContain("Your vault is currently empty.");
  });

  it("gates withdraw dollar labels on priceStatus === fresh when worthTodayUsdE6 is stale", () => {
    const base = loadSummaryFixture("trench-digger-take-profit");
    const staleAsset: VaultSummaryV1 = {
      ...base,
      money: {
        ...base.money,
        byToken: base.money.byToken.map((token) =>
          token.symbol === "tWBTC"
            ? { ...token, priceStatus: "stale", worthTodayUsdE6: "155219973" }
            : token,
        ),
      },
    };
    const actions = deriveMoneyActions(staleAsset);
    const withdrawAsset = actions.find((action) => action.id === "withdraw-asset");
    expect(withdrawAsset).toBeDefined();
    expect(withdrawAsset!.buttonLabel).toBe("Withdraw 0.00293 tWBTC");
    expect(withdrawAsset!.buttonLabel).not.toContain("$155.22");
    expect(withdrawAsset!.description).toContain("Price unavailable right now.");
  });

  it("renders full WalletPreview card with balance changes, unknown-token hint, and single cancel message", () => {
    const summary = loadSummaryFixture("trench-digger-take-profit");
    const html = renderToStaticMarkup(
      createElement(WalletPreview, {
        whatThisDoes: "Stops all future buys for Trench Digger on your vault.",
        targetAddress: summary.vault,
        fundsMoved: [{ symbol: "tWBTC", before: "0.00293 tWBTC", after: "0 tWBTC", delta: "-0.00293 tWBTC" }],
        estimatedFeeLabel: "0.06 HBAR",
        chainName: "Hedera testnet",
        unknownTokenHintSymbol: "tUSDC",
        cancelled: true,
        finePrintRows: [["Target", summary.vault]],
      }),
    );
    const text = stripTags(html);

    expect(text).toContain("Before your wallet opens");
    expect(text).toContain("Transaction request · Interacting with your vault");
    expect(text).toContain("0.00293 tWBTC to 0 tWBTC");
    expect(text).toContain("about 0.06 HBAR");
    expect(text).toContain("You cancelled in your wallet. Nothing was sent.");
    expect(text).toContain("add tUSDC to your wallet");
  });

  it("aligns Worth today and PlanResults vault-level Chainlink time badges and prefixes single-asset feeds", () => {
    const oldestTs = "1796409408"; // 18:36 UTC
    const assetTs = "1796437842"; // 02:30 UTC
    const wvBase = loadSummaryFixture("weathervane-sell-only");
    const wvSummary: VaultSummaryV1 = {
      ...wvBase,
      money: {
        ...wvBase.money,
        pricing: { ...wvBase.money.pricing, oldestPriceAt: oldestTs },
      },
      plan: wvBase.plan
        ? {
            ...wvBase.plan,
            assets: wvBase.plan.assets.map((entry) => ({
              ...entry,
              price: entry.price ? { ...entry.price, updatedAt: assetTs } : null,
            })),
          }
        : null,
    };

    const tilesText = stripTags(renderToStaticMarkup(createElement(MoneyTiles, { summary: wvSummary })));
    const wvResultsText = stripTags(renderToStaticMarkup(createElement(PlanResults, { summary: wvSummary })));
    // No token carries this oldest time in the fixture, so the header falls back to the plain oldest-price label.
    expect(tilesText).toContain("Oldest price from 18:36 UTC");
    expect(wvResultsText).toContain("Chainlink · 18:36 UTC");
    expect(wvResultsText).not.toContain("Chainlink · 02:30 UTC");

    const tdBase = loadSummaryFixture("trench-digger-take-profit");
    const tdSummary: VaultSummaryV1 = {
      ...tdBase,
      money: {
        ...tdBase.money,
        pricing: { ...tdBase.money.pricing, oldestPriceAt: oldestTs },
      },
      plan: tdBase.plan
        ? {
            ...tdBase.plan,
            assets: tdBase.plan.assets.map((entry) => ({
              ...entry,
              price: entry.price ? { ...entry.price, updatedAt: assetTs } : null,
            })),
          }
        : null,
    };
    const tdResultsText = stripTags(renderToStaticMarkup(createElement(PlanResults, { summary: tdSummary })));
    expect(tdResultsText).toContain("tWBTC Chainlink · 02:30 UTC");

    // When vault oldestPriceAt is absent, vault-level badges show unavailable rather than a single asset's timestamp.
    const wvNullOldestSummary: VaultSummaryV1 = {
      ...wvSummary,
      money: {
        ...wvSummary.money,
        pricing: { ...wvSummary.money.pricing, oldestPriceAt: null },
      },
    };
    const wvNullResultsText = stripTags(
      renderToStaticMarkup(createElement(PlanResults, { summary: wvNullOldestSummary })),
    );
    expect(wvNullResultsText).toContain("Chainlink · unavailable");
    expect(wvNullResultsText).not.toContain("tWBTC Chainlink · 02:30 UTC");

    // Single-asset tiles still carry the asset's Chainlink timestamp even when vault oldestPriceAt is null.
    const tdNullOldestSummary: VaultSummaryV1 = {
      ...tdSummary,
      money: {
        ...tdSummary.money,
        pricing: { ...tdSummary.money.pricing, oldestPriceAt: null },
      },
    };
    const tdNullResultsText = stripTags(
      renderToStaticMarkup(createElement(PlanResults, { summary: tdNullOldestSummary })),
    );
    expect(tdNullResultsText).toContain("tWBTC Chainlink · 02:30 UTC");
  });

  it("maps routine paused activities (cooldown, news window) to calm info badges and keeps max-buys, unknown pauses, and parked stops alerting", () => {
    const base = loadSummaryFixture("trench-digger-take-profit");
    const withPausedReason = (reasonCode: string | null): VaultSummaryV1 => ({
      ...base,
      plan: base.plan
        ? {
            ...base.plan,
            state: "running",
            activity: "paused",
            latest: reasonCode === null ? null : { grantId: "5", sequence: "116", reasonCode },
          }
        : null,
    });

    const cooldownReport: HoldPayloadV2 = {
      schemaVersion: "2",
      strategy: { name: "trench-digger", version: "2.0.0", rulebook: "trench-digger-2.0.0" },
      provider: { name: "rules" },
      dryRun: false,
      state: "paused",
      reasonCode: "cooldown",
      reasons: [
        {
          code: "cooldown",
          fields: [
            { key: "every", kind: "seconds", value: "21600" },
            { key: "next", kind: "time", value: "1796457371" },
            { key: "wait", kind: "seconds", value: "10080" },
          ],
        },
      ],
      watch: [],
      checkedAt: "1796447305",
      nextCheckAt: "1796447605",
      coalesce: { count: "39", sinceAt: "1796436072" },
      checks: [{ name: "cooldown", ok: false }],
    };

    // Cooldown without report -> info badge without next-buy detail
    const cooldownSummary = withPausedReason("cooldown");
    expect(describeSummaryStatus(cooldownSummary)).toEqual({
      label: "Trench Digger · Resting between buys",
      kind: "info",
    });

    // Cooldown with a verified report bound to this vault and plan.latest.grantId, `next` still ahead
    // -> info badge + "Next buy after 07:56 UTC" detail
    const beforeNext = "1796447456";
    const boundCooldown = { report: cooldownReport, grantId: "5", vault: base.vault };
    expect(describeSummaryStatus(cooldownSummary, { latest: boundCooldown, nowSeconds: beforeNext })).toEqual({
      label: "Trench Digger · Resting between buys",
      kind: "info",
      detail: "Next buy after 07:56 UTC",
    });

    const cooldownTilesHtml = renderToStaticMarkup(
      createElement(MoneyTiles, {
        summary: cooldownSummary,
        nowSeconds: beforeNext,
        latestReport: cooldownReport,
        latestReportGrantId: "5",
        latestReportVault: base.vault,
      }),
    );
    expect(cooldownTilesHtml).toContain("badge-info");
    expect(cooldownTilesHtml).toContain("Trench Digger · Resting between buys");
    expect(cooldownTilesHtml).toContain("Next buy after 07:56 UTC");
    expect(cooldownTilesHtml).not.toContain("Trench Digger · Paused");

    // Report from another grant of the same plan -> no detail
    expect(
      describeSummaryStatus(cooldownSummary, {
        latest: { ...boundCooldown, grantId: "6" },
        nowSeconds: beforeNext,
      }),
    ).toEqual({ label: "Trench Digger · Resting between buys", kind: "info" });
    const crossGrantTilesHtml = renderToStaticMarkup(
      createElement(MoneyTiles, {
        summary: cooldownSummary,
        nowSeconds: beforeNext,
        latestReport: cooldownReport,
        latestReportGrantId: "6",
        latestReportVault: base.vault,
      }),
    );
    expect(crossGrantTilesHtml).toContain("Trench Digger · Resting between buys");
    expect(crossGrantTilesHtml).not.toContain("Next buy after");

    // Report signed for another vault, or with no envelope binding -> no detail
    expect(
      describeSummaryStatus(cooldownSummary, {
        latest: { ...boundCooldown, vault: "0x1111111111111111111111111111111111111111" },
        nowSeconds: beforeNext,
      }).detail,
    ).toBeUndefined();
    expect(
      describeSummaryStatus(cooldownSummary, {
        latest: { report: cooldownReport, grantId: null, vault: null },
        nowSeconds: beforeNext,
      }).detail,
    ).toBeUndefined();

    // `next` already passed -> no detail, at the exact second and after it
    expect(
      describeSummaryStatus(cooldownSummary, { latest: boundCooldown, nowSeconds: "1796457371" }).detail,
    ).toBeUndefined();
    expect(
      describeSummaryStatus(cooldownSummary, { latest: boundCooldown, nowSeconds: "1796460000" }).detail,
    ).toBeUndefined();
    const pastTilesHtml = renderToStaticMarkup(
      createElement(MoneyTiles, {
        summary: cooldownSummary,
        nowSeconds: "1796460000",
        latestReport: cooldownReport,
        latestReportGrantId: "5",
        latestReportVault: base.vault,
      }),
    );
    expect(pastTilesHtml).toContain("Trench Digger · Resting between buys");
    expect(pastTilesHtml).not.toContain("Next buy after");

    // Null plan reason with a verified cooldown report -> warning "Paused", no detail.
    // The report never decides the class.
    const nullReasonSummary = withPausedReason(null);
    expect(
      describeSummaryStatus(nullReasonSummary, { latest: boundCooldown, nowSeconds: beforeNext }),
    ).toEqual({ label: "Trench Digger · Paused", kind: "warning" });
    const nullReasonTilesHtml = renderToStaticMarkup(
      createElement(MoneyTiles, {
        summary: nullReasonSummary,
        nowSeconds: beforeNext,
        latestReport: cooldownReport,
        latestReportGrantId: "5",
        latestReportVault: base.vault,
      }),
    );
    expect(nullReasonTilesHtml).toContain("badge-warning");
    expect(nullReasonTilesHtml).toContain("Trench Digger · Paused");
    expect(nullReasonTilesHtml).not.toContain("Resting between buys");
    expect(nullReasonTilesHtml).not.toContain("Next buy after");

    // Non-cooldown latest report must not leak a stale `next` timestamp onto cooldown status
    const mismatchedReport: HoldPayloadV2 = {
      ...cooldownReport,
      state: "waiting",
      reasonCode: "no-dip",
    };
    expect(
      describeSummaryStatus(cooldownSummary, {
        latest: { ...boundCooldown, report: mismatchedReport },
        nowSeconds: beforeNext,
      }),
    ).toEqual({
      label: "Trench Digger · Resting between buys",
      kind: "info",
    });

    // News window codes -> calm info badge "Waiting out a news event"
    for (const newsCode of [
      "news-fomc",
      "news-cpi",
      "news-hack",
      "news-panic",
      "news-stable-depeg",
      "news-usdt-depeg",
    ]) {
      expect(describeSummaryStatus(withPausedReason(newsCode)), newsCode).toEqual({
        label: "Trench Digger · Waiting out a news event",
        kind: "info",
      });
    }

    // News check outage fails safe as warning "Paused" (not a scheduled news event)
    expect(describeSummaryStatus(withPausedReason("news-unavailable"))).toEqual({
      label: "Trench Digger · Paused",
      kind: "warning",
    });

    // Max buys reached -> keep warning styling with plain label
    expect(describeSummaryStatus(withPausedReason("max-buys-today"))).toEqual({
      label: "Trench Digger · Buy limit reached",
      kind: "warning",
    });

    // Unknown or missing paused reason -> fail-safe warning "Paused"
    expect(describeSummaryStatus(withPausedReason("future-unknown-code"))).toEqual({
      label: "Trench Digger · Paused",
      kind: "warning",
    });
    expect(describeSummaryStatus(withPausedReason(null))).toEqual({
      label: "Trench Digger · Paused",
      kind: "warning",
    });

    // Real loss-stop park stays danger "Paused at loss stop"
    const parkedSummary: VaultSummaryV1 = {
      ...base,
      plan: base.plan ? { ...base.plan, state: "parked", activity: "paused" } : null,
    };
    expect(describeSummaryStatus(parkedSummary)).toEqual({
      label: "Trench Digger · Paused at loss stop",
      kind: "danger",
    });
  });
});

describe("Copy rules & design-system guardrails", () => {
  const MONEY_DIR = fileURLToPath(new URL(".", import.meta.url));
  const GAME_CSS_PATH = path.join(REPO_ROOT, "apps/web/src/styles/game.css");

  const proseRules: ReadonlyArray<readonly [string, RegExp]> = [
    ["parentheses", /[()]/],
    ["em or en dash", /[—–]/],
    ["safety claim", /\bsafe(?:ly)?\b/i],
    ["recommendation", /\brecommended\b/i],
    ["APY", /\bAPY\b/i],
    ["hype", /\b(?:guaranteed|risk[-\s]+free|AI-powered)\b/i],
    ["AI mention", /\bAI\b/],
  ];
  const actionJargon = /\b(?:switch\s+to\b|grant\s*#|hire another farmhand\b|resumeNonce\b)/i;
  const codeAttribute =
    /^(?:className|style|id|key|ref|href|src|srcSet|media|d|transform|patternTransform|viewBox|clipPath|fill|stroke|htmlFor|role|data-.+|aria-(?:controls|describedby|labelledby))$/;

  it("satisfies every Q1 copy rule across all money TSX components", () => {
    const files = readdirSync(MONEY_DIR)
      .filter((name) => name.endsWith(".tsx"))
      .sort();
    expect(files.length).toBe(6);

    const failures: string[] = [];
    for (const file of files) {
      const fullPath = path.join(MONEY_DIR, file);
      const source = readFileSync(fullPath, "utf8");
      const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

      const visit = (node: ts.Node, inAction = false) => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isTypeNode(node)) return;
        if (ts.isJsxElement(node)) {
          const tag = node.openingElement.tagName.getText(parsed);
          inAction ||= /^(?:button|a|Link)$/.test(tag);
        }
        if (ts.isJsxAttribute(node)) {
          const attrName = node.name.getText(parsed);
          if (codeAttribute.test(attrName)) return;
          if (/^on[A-Z]/.test(attrName)) inAction = false;
        }
        if (ts.isTemplateExpression(node)) {
          const text = [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join("…").trim();
          for (const [label, pattern] of proseRules) {
            if (pattern.test(text)) failures.push(`${file} [${label}] ${text}`);
          }
          if (inAction && actionJargon.test(text)) failures.push(`${file} [action jargon] ${text}`);
        } else if (ts.isStringLiteralLike(node) || ts.isJsxText(node)) {
          const parent = node.parent;
          const isCodeId =
            ("name" in parent && parent.name === node) ||
            (ts.isCaseClause(parent) && parent.expression === node) ||
            (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) ||
            (ts.isBinaryExpression(parent) && /^(?:===?|!==?)$/.test(parent.operatorToken.getText(parsed)));
          if (!isCodeId) {
            const text = node.text.replace(/\s+/g, " ").trim();
            if (text) {
              for (const [label, pattern] of proseRules) {
                if (pattern.test(text)) failures.push(`${file} [${label}] ${text}`);
              }
              if (inAction && actionJargon.test(text)) failures.push(`${file} [action jargon] ${text}`);
            }
          }
        }
        ts.forEachChild(node, (child) => visit(child, inAction));
      };

      visit(parsed);
    }

    expect(failures, failures.join("\n")).toEqual([]);
  });

  it("keeps the added .money-* CSS section in game.css token-only and free of unused or duplicate primitive selectors", () => {
    const css = readFileSync(GAME_CSS_PATH, "utf8");
    const marker = "Money-First Vault Components (.money-*)";
    const start = css.indexOf(marker);
    expect(start).toBeGreaterThan(-1);
    const added = css.slice(start);

    expect(added).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(added).not.toMatch(/\brgba?\s*\(/i);
    expect(added).not.toMatch(/\bbox-shadow\s*:/i);

    const retiredSelectors = [
      "money-tile",
      "money-tile-value",
      "money-tiles-grid",
      "money-tiles-grid-3",
      "money-tiles-grid-4",
      "money-plan-path",
      "money-mix-asset",
      "money-meter-meta",
      "money-grant-meter",
      "money-wallet-head",
      "money-wallet-strip",
      "money-wallet-strip-copy",
      "money-wallet-card",
      "money-wallet-moves",
    ];
    for (const retired of retiredSelectors) {
      expect(added).not.toMatch(new RegExp(`\\.${retired}(?![a-z0-9-])`));
    }

    const definedClasses = [...new Set([...added.matchAll(/\.(money-[a-z0-9-]+)/g)].map((m) => m[1]))];
    const tsxSources = readdirSync(MONEY_DIR)
      .filter((name) => name.endsWith(".tsx"))
      .map((name) => readFileSync(path.join(MONEY_DIR, name), "utf8"))
      .join("\n");

    const unused = definedClasses.filter(
      (cls) => !new RegExp(`(?<![a-z0-9-])${cls}(?![a-z0-9-])`).test(tsxSources),
    );
    expect(unused).toEqual([]);
  });
});
