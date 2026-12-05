import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { MoneyTiles, PlanResults, type VaultSummaryV1 } from "@/components/money";
import { PlanStory, TakeProfitBar, type HoldPayloadV2, type VaultPlanSummary } from "@/components/plan";
import { Meter } from "./Meter";
import { MetricTile, MetricTileGrid } from "./MetricTile";
import { PlanPath } from "./PlanPath";
import { WalletPreview } from "./WalletPreview";

import heartbeatLivePlan from "../../../../../schemas/examples/indexer/heartbeat.v1/valid/live-plan.json";
import summaryTrenchDiggerTp from "../../../../../schemas/examples/indexer/summary.v1/valid/trench-digger-take-profit.json";
import summaryWeathervaneSellOnly from "../../../../../schemas/examples/indexer/summary.v1/valid/weathervane-sell-only.json";

const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const UI_DIR = fileURLToPath(new URL(".", import.meta.url));

const tdSummary = summaryTrenchDiggerTp as unknown as VaultSummaryV1;
const wvSummary = summaryWeathervaneSellOnly as unknown as VaultSummaryV1;
const tdPlan = summaryTrenchDiggerTp.plan as unknown as VaultPlanSummary;

const livePayload = JSON.parse(
  Buffer.from(
    (heartbeatLivePlan.reports[0] as { payloadBase64: string }).payloadBase64,
    "base64",
  ).toString("utf8"),
) as HoldPayloadV2;

describe("Shared UI primitives unification (U2 + U3)", () => {
  it("uses the exact same 3-beat PlanPath labels and order in both PlanStory and PlanResults", () => {
    const storyHtml = renderToStaticMarkup(
      createElement(PlanStory, {
        plan: tdPlan,
        latestReport: livePayload,
        nowSeconds: tdSummary.asOf.time,
      }),
    );
    const resultsHtml = renderToStaticMarkup(createElement(PlanResults, { summary: tdSummary }));

    for (const [name, html] of [
      ["PlanStory", storyHtml],
      ["PlanResults", resultsHtml],
    ]) {
      expect(html, `${name} should use .ff-plan-path`).toContain('class="ff-plan-path"');
      const iStarted = html.indexOf("<span>Started</span>");
      const iRightNow = html.indexOf("<span>Right now</span>");
      const iHowItEnds = html.indexOf("<span>How it ends</span>");
      expect(iStarted, `${name} Started`).toBeGreaterThan(-1);
      expect(iRightNow, `${name} Right now`).toBeGreaterThan(iStarted);
      expect(iHowItEnds, `${name} How it ends`).toBeGreaterThan(iRightNow);
      expect(html, `${name} must not render legacy ON YOUR PATH`).not.toContain("ON YOUR PATH");
      expect(html, `${name} must not render legacy plan-story-beats`).not.toContain("plan-story-beats");
    }
  });

  it("uses the single shared Meter across take-profit, budget used, term progress, and Weathervane share", () => {
    const storyHtml = renderToStaticMarkup(
      createElement(PlanStory, {
        plan: tdPlan,
        latestReport: livePayload,
        nowSeconds: tdSummary.asOf.time,
      }),
    );
    const tdResultsHtml = renderToStaticMarkup(createElement(PlanResults, { summary: tdSummary }));
    const wvResultsHtml = renderToStaticMarkup(createElement(PlanResults, { summary: wvSummary }));

    for (const [name, html] of [
      ["PlanStory", storyHtml],
      ["PlanResults:TD", tdResultsHtml],
      ["PlanResults:WV", wvResultsHtml],
    ]) {
      expect(html, `${name} should render .ff-meter-track`).toContain('class="ff-meter-track"');
      expect(html, `${name} must not render legacy farm-crop-track`).not.toContain("farm-crop-track");
      expect(html, `${name} must not render legacy hire-mix-bar`).not.toContain("hire-mix-bar");
    }

    // Both U2 TakeProfitBar and U3 PlanResults render the target tick on take-profit meters.
    const tpHtml = renderToStaticMarkup(
      createElement(TakeProfitBar, {
        asset: tdPlan.assets[0],
        exitRule: tdPlan.settings?.exit,
        reportCheckedAt: livePayload.checkedAt,
      }),
    );
    expect(tpHtml).toContain('class="ff-meter-tick is-end"');
    expect(tpHtml).toContain('data-target-pct="100"');
    expect(tdResultsHtml).toContain('class="ff-meter-tick is-end"');
    expect(tdResultsHtml).toContain('data-meter-tone="budget"');
    expect(wvResultsHtml).toContain('data-meter-tone="share"');

    // Direct target tick positioning at mid-track (e.g. 60% target).
    const customTick = renderToStaticMarkup(
      createElement(Meter, {
        percent: 40,
        targetPct: 60,
        targetLabel: "Target 60%",
        ariaLabel: "Target share",
      }),
    );
    expect(customTick).toContain('data-target-pct="60"');
    expect(customTick).toContain("left:60.0%");
  });

  it("uses shared MetricTile across TakeProfitBar, MoneyTiles, and PlanResults, and collapses secondary PlanResults tiles behind More details", () => {
    const moneyHtml = renderToStaticMarkup(createElement(MoneyTiles, { summary: tdSummary }));
    const resultsHtml = renderToStaticMarkup(createElement(PlanResults, { summary: tdSummary }));
    const tpHtml = renderToStaticMarkup(
      createElement(TakeProfitBar, {
        asset: tdPlan.assets[0],
        exitRule: tdPlan.settings?.exit,
      }),
    );

    expect(moneyHtml).toContain("ff-metric-tile");
    expect(resultsHtml).toContain("ff-metric-tile");
    expect(tpHtml).toContain("ff-metric-tile ff-metric-tile--compact");

    // Secondary details live in the responsive More details disclosure.
    expect(resultsHtml).toContain('<details class="ff-more-details"><summary>More details</summary>');

    // Direct standalone primitive checks.
    const standalone = renderToStaticMarkup(
      createElement(
        MetricTileGrid,
        { columns: 2, ariaLabel: "Standalone metrics" },
        createElement(MetricTile, { label: "COST BASIS", value: "$150.00" }),
        createElement(MetricTile, { label: "WORTH NOW", value: "$155.22" }),
      ),
    );
    expect(standalone).toContain("ff-metric-grid--2");
    expect(standalone).toContain("$150.00");
    expect(standalone).toContain("$155.22");

    const pathStandalone = renderToStaticMarkup(
      createElement(PlanPath, {
        started: { value: "Dec 04 · 200 tUSDC budget" },
        rightNow: { value: "+3.47% toward +10%", detail: "Last signed report at 12:50 UTC." },
        howItEnds: { value: "Sell 50% at +10%, then stop" },
      }),
    );
    expect(pathStandalone).toContain('data-beat="right-now" aria-current="step"');

    const walletHtml = renderToStaticMarkup(
      createElement(WalletPreview, {
        variant: "strip",
        whatThisDoes: "Stops all future buys on your vault.",
        targetAddress: tdSummary.vault,
        estimatedFeeLabel: "0.06 HBAR",
      }),
    );
    expect(walletHtml).toContain("ff-wallet-strip");
    expect(walletHtml).toContain("Before your wallet opens:");
  });

  it("keeps primitives.css built strictly from existing design tokens with zero hardcoded hex, rgba, or box-shadow", () => {
    const css = readFileSync(path.join(REPO_ROOT, "apps/web/src/styles/primitives.css"), "utf8");
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/\brgba?\s*\(/i);
    expect(css).not.toMatch(/\bbox-shadow\s*:/i);
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain(".reduce-motion .ff-meter-fill");
  });

  it("satisfies Q1 copy rules across all shared UI primitive TSX files", () => {
    const files = ["PlanPath.tsx", "Meter.tsx", "MetricTile.tsx", "WalletPreview.tsx"];
    const proseRules: ReadonlyArray<readonly [string, RegExp]> = [
      ["parentheses", /[()]/],
      ["em or en dash", /[—–]/],
      ["safety claim", /\bsafe(?:ly|ty)?\b/i],
      ["recommendation", /\brecommended\b/i],
      ["APY", /\bAPY\b/i],
      ["hype", /\b(?:guaranteed|risk[-\s]+free|AI-powered)\b/i],
      ["AI mention", /\bAI\b/],
    ];
    const codeAttribute =
      /^(?:className|style|id|key|ref|href|src|role|data-.+|aria-(?:controls|describedby|labelledby))$/;

    const failures: string[] = [];
    for (const file of files) {
      const source = readFileSync(path.join(UI_DIR, file), "utf8");
      const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isTypeNode(node)) return;
        if (ts.isJsxAttribute(node) && codeAttribute.test(node.name.getText(parsed))) return;
        if (ts.isStringLiteralLike(node) || ts.isJsxText(node)) {
          const parent = node.parent;
          const isCodeId =
            ("name" in parent && parent.name === node) ||
            (ts.isCaseClause(parent) && parent.expression === node) ||
            (ts.isBinaryExpression(parent) && /^(?:===?|!==?)$/.test(parent.operatorToken.getText(parsed)));
          if (!isCodeId) {
            const text = node.text.replace(/\s+/g, " ").trim();
            for (const [label, pattern] of proseRules) {
              if (text && pattern.test(text)) failures.push(`${file} [${label}] ${text}`);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(parsed);
    }
    expect(failures, failures.join("\n")).toEqual([]);
  });
});
