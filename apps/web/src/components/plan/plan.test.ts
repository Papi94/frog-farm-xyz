import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Hex } from "viem";
import { getChainConfig } from "@/config/chains";
import {
  deriveHireWakeupSteps,
  HireWakeupScene,
  WAKEUP_FALLBACK_SECONDS,
} from "../SignedFlowState";
import {
  deriveSpriteState,
  FarmhandSprite,
  Heartbeat,
  PlanStory,
  ProofPill,
  renderCatalogReason,
  settingsHashMatches,
  TakeProfitBar,
  WatchLine,
  type DecisionPayloadV2,
  type HeartbeatResponse,
  type HoldPayloadV2,
  type ReportReason,
  type ReportVerificationProof,
  type VaultPlanSummary,
} from "./index";

import heartbeatByoQuiet from "../../../../../schemas/examples/indexer/heartbeat.v1/valid/byo-quiet.json";
import heartbeatLivePlan from "../../../../../schemas/examples/indexer/heartbeat.v1/valid/live-plan.json";
import heartbeatStarting from "../../../../../schemas/examples/indexer/heartbeat.v1/valid/starting.json";
import summaryByoStarting from "../../../../../schemas/examples/indexer/summary.v1/valid/byo-starting.json";
import summaryFinishedTookProfit from "../../../../../schemas/examples/indexer/summary.v1/valid/finished-took-profit.json";
import summaryTrenchDiggerTp from "../../../../../schemas/examples/indexer/summary.v1/valid/trench-digger-take-profit.json";
import summaryWeathervaneSellOnly from "../../../../../schemas/examples/indexer/summary.v1/valid/weathervane-sell-only.json";
import decisionTdDipBuy from "../../../../../schemas/examples/reports/decision.v2/valid/trench-digger-dip-buy.json";
import decisionTdTpSell from "../../../../../schemas/examples/reports/decision.v2/valid/trench-digger-take-profit-sell.json";
import holdByoCustom from "../../../../../schemas/examples/reports/hold.v2/valid/byo-external-custom-code.json";
import holdTdTpWaiting from "../../../../../schemas/examples/reports/hold.v2/valid/trench-digger-take-profit-waiting.json";
import holdWvInCash from "../../../../../schemas/examples/reports/hold.v2/valid/weathervane-in-cash.json";
import holdWvParkedHolding from "../../../../../schemas/examples/reports/hold.v2/valid/weathervane-parked-holding.json";
import renderVectors from "../../../../../schemas/reports/render-vectors.json";

const hedera = getChainConfig(296)!;

const tdPlan = summaryTrenchDiggerTp.plan as unknown as VaultPlanSummary;
const wvSellOnlyPlan = summaryWeathervaneSellOnly.plan as unknown as VaultPlanSummary;
const finishedTpPlan = summaryFinishedTookProfit.plan as unknown as VaultPlanSummary;
const byoStartingPlan = summaryByoStarting.plan as unknown as VaultPlanSummary;

const hbLive = heartbeatLivePlan as unknown as HeartbeatResponse;
const hbStarting = heartbeatStarting as unknown as HeartbeatResponse;
const hbByoQuiet = heartbeatByoQuiet as unknown as HeartbeatResponse;

const repTdWaiting = holdTdTpWaiting as unknown as HoldPayloadV2;
const repWvInCash = holdWvInCash as unknown as HoldPayloadV2;
const repWvParked = holdWvParkedHolding as unknown as HoldPayloadV2;
const repByoCustom = holdByoCustom as unknown as HoldPayloadV2;
const repTdBuy = decisionTdDipBuy as unknown as DecisionPayloadV2;
const repTdSell = decisionTdTpSell as unknown as DecisionPayloadV2;

const liveReportEnvelope = (hbLive.reports[0] as {
  report: {
    grantId: string;
    sequence: string;
    reporter: string;
    operator: string;
    payloadHash: string;
  };
}).report;

const verifiedProof: ReportVerificationProof = {
  verified: true,
  grantId: liveReportEnvelope.grantId,
  sequence: liveReportEnvelope.sequence,
  reporter: liveReportEnvelope.reporter,
  operator: liveReportEnvelope.operator,
  payloadHash: liveReportEnvelope.payloadHash,
  settingsHash: repTdWaiting.settingsHash,
};

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function assertCopyRules(html: string, label: string): void {
  const text = stripTags(html);
  expect(text, `${label} must not say safe/safely/safety`).not.toMatch(/\bsafe(?:ly|ty)?\b/i);
  expect(text, `${label} must not contain parentheses`).not.toMatch(/[()]/);
  expect(text, `${label} must not contain em or en dashes`).not.toMatch(/[—–]/);
  expect(text, `${label} must not contain banned hype words`).not.toMatch(/\b(?:Recommended|APY|guaranteed)\b/i);
  expect(text, `${label} must not include Replay wake-up`).not.toMatch(/\bReplay\b/i);
  const aiMatches = text.match(/\bAI\b/g) ?? [];
  expect(aiMatches.length, `${label} must mention AI at most once`).toBeLessThanOrEqual(1);
}

describe("catalogAdapter over schemas/reports/render-vectors.json", () => {
  it("renders every case cleanly with fallback, custom code, and strategy precedence", () => {
    const renderedByName = new Map<string, string>();
    for (const c of renderVectors.cases) {
      const sentence = renderCatalogReason(c.reason as unknown as ReportReason, c.strategy);
      renderedByName.set(c.name, sentence);
      expect(sentence.length, c.name).toBeGreaterThan(0);
      expect(sentence, `${c.name} must not leave raw placeholders`).not.toMatch(/\{[a-zA-Z0-9_]+\}/);
      assertCopyRules(sentence, `vector:${c.name}`);
    }

    expect(renderedByName.get("td-take-profit-waiting")).toBe("Up 3.48% on tWBTC. Selling 50% at +10%.");
    expect(renderedByName.get("td-no-dip-extra-field")).toBe(
      "Held. No dip big enough yet. The closest trigger waits for 3% and tWBTC is down 1.1%.",
    );
    expect(renderedByName.get("td-cooldown-vs-wv-cooldown-td")).toContain("less than 6 hours ago");
    expect(renderedByName.get("wv-cooldown")).toContain("Held back a tWBTC buy.");
    expect(renderedByName.get("wv-trend-negative-bps")).toContain("50-day trend for tWBTC is off");
    expect(renderedByName.get("wv-trend-negative-bps")).toContain("$52,976.10");
    expect(renderedByName.get("wv-trend-negative-bps")).toContain("-2.12%");
    expect(renderedByName.get("wv-trend-negative-bps")).toContain("$54,123.00");
    expect(renderedByName.get("wv-parked-holding-amount")).toContain("0.00293 tWBTC");
    expect(renderedByName.get("wv-model-veto-prob")).toContain("41% against the 55% bar");
    expect(renderedByName.get("shared-watch-dip")).toBe("Buys 50 tUSDC if the price falls to $90,290.00.");
    expect(renderedByName.get("shared-watch-news-name")).toContain("Buying pauses for US inflation data at");
    expect(renderedByName.get("shared-seconds")).toContain("1 hour 30 minutes");
    expect(renderedByName.get("byo-buy-signal")).toBe("Your agent saw its buy signal on tWBTC at $52,976.10.");
    expect(renderedByName.get("byo-practice-no-fields")).toBe("Practice check. Your agent did not trade.");
    expect(renderedByName.get("byo-custom-code")).toBe("Custom reason from your agent: x-rsi-high");
    expect(renderedByName.get("unknown-code-fallback")).toBe(
      "Held for a reason this version does not describe yet.",
    );
    expect(renderedByName.get("missing-field-fallback")).toBe(
      "Held for a reason this version does not describe yet.",
    );
    expect(renderedByName.get("wrong-kind-fallback")).toBe(
      "Held for a reason this version does not describe yet.",
    );
    expect(renderedByName.get("plan-sell-only")).toBe(
      "Buying is stopped. Weathervane can still move your tWBTC to cash.",
    );
  });
});

describe("FarmhandSprite", () => {
  it("renders all three motion states with strategy-matched art and reduced-motion CSS", () => {
    expect(deriveSpriteState({ planState: "starting" })).toBe("checking");
    expect(deriveSpriteState({ liveness: "first-check-pending" })).toBe("checking");
    expect(deriveSpriteState({ activity: "buying" })).toBe("acting");
    expect(deriveSpriteState({ reportState: "selling" })).toBe("acting");
    expect(deriveSpriteState({ planState: "running", activity: "waiting", liveness: "live" })).toBe("waiting");

    const checkingHtml = renderToStaticMarkup(
      createElement(FarmhandSprite, { farmhand: "trench-digger", state: "checking" }),
    );
    const waitingHtml = renderToStaticMarkup(
      createElement(FarmhandSprite, { farmhand: "weathervane", state: "waiting", resting: true }),
    );
    const actingHtml = renderToStaticMarkup(
      createElement(FarmhandSprite, { farmhand: "trench-digger", state: "acting" }),
    );
    const byoHtml = renderToStaticMarkup(
      createElement(FarmhandSprite, { farmhand: null, kind: "byo", state: "waiting" }),
    );

    expect(checkingHtml).toContain('data-sprite-state="checking"');
    expect(checkingHtml).toContain("farmhand-trench-digger.webp");
    expect(waitingHtml).toContain('data-sprite-state="waiting"');
    expect(waitingHtml).toContain("farmhand-weathervane-resting.webp");
    expect(actingHtml).toContain('data-sprite-state="acting"');
    expect(byoHtml).toContain("custom-agent-farmhand.webp");

    const css = readFileSync(path.resolve(process.cwd(), "src/styles/plan.css"), "utf8");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain(".reduce-motion .plan-sprite-art");
    expect(css).toContain("animation: none !important");

    for (const [name, html] of [
      ["checking", checkingHtml],
      ["waiting", waitingHtml],
      ["acting", actingHtml],
      ["byo", byoHtml],
    ]) {
      assertCopyRules(html, `FarmhandSprite:${name}`);
    }
  });
});

describe("ProofPill", () => {
  it("shows Matches your signed settings only on exact settingsHash match", () => {
    expect(settingsHashMatches(repTdWaiting.settingsHash, tdPlan.settings?.hash)).toBe(true);
    expect(settingsHashMatches(repWvInCash.settingsHash, tdPlan.settings?.hash)).toBe(false);
    expect(settingsHashMatches(undefined, tdPlan.settings?.hash)).toBe(false);

    const matchedHtml = renderToStaticMarkup(
      createElement(ProofPill, {
        verified: true,
        settingsMatch: true,
        proof: verifiedProof,
        config: hedera,
        signerLabel: "Trench Digger",
        defaultOpen: true,
      }),
    );
    expect(matchedHtml).toContain("Signed by Trench Digger");
    expect(matchedHtml).toContain("Matches your signed settings");
    expect(matchedHtml).toContain("Signed check proof");
    expect(matchedHtml).toContain("Dollar totals always come straight from on-chain events.");
    assertCopyRules(matchedHtml, "ProofPill:matched");

    const mismatchHtml = renderToStaticMarkup(
      createElement(ProofPill, {
        verified: true,
        settingsMatch: false,
        proof: verifiedProof,
        signerLabel: "your agent",
      }),
    );
    expect(mismatchHtml).toContain("Signed by your agent");
    expect(mismatchHtml).not.toContain("Matches your signed settings");
    assertCopyRules(mismatchHtml, "ProofPill:mismatch");

    const unverifiedHtml = renderToStaticMarkup(
      createElement(ProofPill, {
        verified: false,
        settingsMatch: false,
      }),
    );
    expect(unverifiedHtml).toContain("Signature not verified");
    expect(unverifiedHtml).not.toContain("Matches your signed settings");
    assertCopyRules(unverifiedHtml, "ProofPill:unverified");
  });
});

describe("WatchLine", () => {
  it("renders signed watch[] entries verbatim for Trench Digger, Weathervane, and BYO custom codes", () => {
    const tdHtml = renderToStaticMarkup(
      createElement(WatchLine, { watch: repTdWaiting.watch, strategy: repTdWaiting.strategy.name }),
    );
    expect(tdHtml).toContain("Buys 50 tUSDC if the price falls to $90,290.00.");
    expect(tdHtml).toContain("Sells to take profit when the position is worth $165.00.");
    expect(tdHtml).toContain("Buying pauses for US inflation data at");
    assertCopyRules(tdHtml, "WatchLine:trench-digger");

    const wvHtml = renderToStaticMarkup(
      createElement(WatchLine, { watch: repWvInCash.watch, strategy: repWvInCash.strategy.name }),
    );
    expect(wvHtml).toContain("Buys after a daily close above $55,746.69.");
    expect(wvHtml).toContain("The next daily close is checked at");
    assertCopyRules(wvHtml, "WatchLine:weathervane");

    const byoHtml = renderToStaticMarkup(
      createElement(WatchLine, { watch: repByoCustom.watch, strategy: repByoCustom.strategy.name }),
    );
    expect(byoHtml).toContain("Custom reason from your agent: x-rsi-below");
    expect(byoHtml).toContain("<details");
    expect(byoHtml).toContain("Read the fine print");
    expect(byoHtml).toContain("30%");
    assertCopyRules(byoHtml, "WatchLine:byo");

    const emptyHtml = renderToStaticMarkup(createElement(WatchLine, { watch: [], strategy: "weathervane" }));
    expect(emptyHtml).toBe("");
  });
});

describe("TakeProfitBar", () => {
  it("renders Trench Digger take-profit progress with separate signed-check and indexer-price times", () => {
    const html = renderToStaticMarkup(
      createElement(TakeProfitBar, {
        asset: tdPlan.assets[0],
        exitRule: tdPlan.settings?.exit,
        reportReason: repTdWaiting.reasons[0],
        reportCheckedAt: repTdWaiting.checkedAt,
      }),
    );
    expect(html).toContain("Up 3.48% on tWBTC. Selling 50% at +10%.");
    expect(html).toContain("$150.00");
    expect(html).toContain("$155.22");
    expect(html).toContain("$165.00");
    expect(html).toContain('aria-valuenow="35"');
    expect(html).toContain("Signed check at");
    expect(html).toContain("Indexer price at");
    expect(html).toContain("0.001465 tWBTC");
    assertCopyRules(html, "TakeProfitBar:trench-digger");

    const nullTpHtml = renderToStaticMarkup(
      createElement(TakeProfitBar, {
        asset: wvSellOnlyPlan.assets[0],
      }),
    );
    expect(nullTpHtml).toBe("");
  });
});

describe("Heartbeat", () => {
  it("renders live, acting, parked, starting, and BYO quiet states straight from schema fixtures", () => {
    const liveHtml = renderToStaticMarkup(
      createElement(Heartbeat, {
        liveness: hbLive.liveness!,
        report: repTdWaiting,
        proof: verifiedProof,
        expectedSettingsHash: hbLive.settingsHash,
        farmhand: "trench-digger",
        config: hedera,
      }),
    );
    expect(liveHtml).toContain("Live");
    expect(liveHtml).toContain("Up 3.48% on tWBTC. Selling 50% at +10%.");
    expect(liveHtml).toContain("Checked 6 times since");
    expect(liveHtml).toContain("Matches your signed settings");
    expect(liveHtml).toContain("Checks before every trade: 1 of 1 passed");
    assertCopyRules(liveHtml, "Heartbeat:live");

    const buyHtml = renderToStaticMarkup(
      createElement(Heartbeat, {
        liveness: hbLive.liveness!,
        report: repTdBuy,
        proof: verifiedProof,
        expectedSettingsHash: hbLive.settingsHash,
        farmhand: "trench-digger",
      }),
    );
    expect(buyHtml).toContain('data-sprite-state="acting"');
    expect(buyHtml).toContain("Bought 50 tUSDC of tWBTC.");
    assertCopyRules(buyHtml, "Heartbeat:buying");

    const sellHtml = renderToStaticMarkup(
      createElement(Heartbeat, {
        liveness: hbLive.liveness!,
        report: repTdSell,
        proof: verifiedProof,
        expectedSettingsHash: hbLive.settingsHash,
        farmhand: "trench-digger",
      }),
    );
    expect(sellHtml).toContain('data-sprite-state="acting"');
    expect(sellHtml).toContain("Sold 0.001465 tWBTC to take profit on tWBTC.");
    assertCopyRules(sellHtml, "Heartbeat:selling");

    const parkedHtml = renderToStaticMarkup(
      createElement(Heartbeat, {
        liveness: hbLive.liveness!,
        report: repWvParked,
        proof: { ...verifiedProof, settingsHash: repWvParked.settingsHash },
        expectedSettingsHash: repWvParked.settingsHash,
        farmhand: "weathervane",
        planState: "parked",
      }),
    );
    expect(parkedHtml).toContain("Parked Weathervane on tWBTC");
    expect(parkedHtml).toContain("farmhand-weathervane-resting.webp");
    assertCopyRules(parkedHtml, "Heartbeat:parked");

    const startingHtml = renderToStaticMarkup(
      createElement(Heartbeat, {
        liveness: hbStarting.liveness!,
        report: null,
        farmhand: "trench-digger",
        planState: "starting",
      }),
    );
    expect(startingHtml).toContain('data-sprite-state="checking"');
    expect(startingHtml).toContain("Your permissions are live. Your money is in your vault. Waiting for the first signed check.");
    assertCopyRules(startingHtml, "Heartbeat:starting");

    const byoQuietHtml = renderToStaticMarkup(
      createElement(Heartbeat, {
        liveness: hbByoQuiet.liveness!,
        report: repByoCustom,
        proof: { ...verifiedProof, settingsHash: undefined },
        expectedSettingsHash: null,
        farmhand: null,
        kind: "byo",
      }),
    );
    expect(byoQuietHtml).toContain("Quiet");
    expect(byoQuietHtml).toContain("Custom reason from your agent: x-rsi-high");
    expect(byoQuietHtml).not.toContain("Matches your signed settings");
    assertCopyRules(byoQuietHtml, "Heartbeat:byo-quiet");
  });
});

describe("PlanStory", () => {
  it("renders Trench Digger with TakeProfitBar and never renders TakeProfitBar on Weathervane", () => {
    const tdStoryHtml = renderToStaticMarkup(
      createElement(PlanStory, {
        plan: tdPlan,
        latestReport: repTdWaiting,
        proof: verifiedProof,
        nowSeconds: summaryTrenchDiggerTp.asOf.time,
        config: hedera,
        actions: [
          { id: "deposit", label: "Deposit", description: "Add tUSDC to your vault.", tone: "primary", href: "/deposit" },
          { id: "stop", label: "Stop Farmhand", description: "Revoke live permissions.", tone: "danger", href: "/revoke" },
        ],
      }),
    );
    expect(tdStoryHtml).toContain("Trench Digger");
    expect(tdStoryHtml).toContain("Day 1 of 30");
    expect(tdStoryHtml).toContain("Take-profit goal");
    expect(tdStoryHtml).toContain("Sells 50% at +10% and stops.");
    expect(tdStoryHtml).toContain("Stop Farmhand");
    assertCopyRules(tdStoryHtml, "PlanStory:trench-digger");

    const wvStoryHtml = renderToStaticMarkup(
      createElement(PlanStory, {
        plan: wvSellOnlyPlan,
        latestReport: repWvInCash,
        proof: { ...verifiedProof, settingsHash: repWvInCash.settingsHash },
        nowSeconds: summaryWeathervaneSellOnly.asOf.time,
      }),
    );
    expect(wvStoryHtml).toContain("Weathervane");
    expect(wvStoryHtml).toContain("Sell-only");
    expect(wvStoryHtml).toContain("Buying is stopped. Weathervane can still move your tWBTC to cash.");
    expect(wvStoryHtml).not.toContain("Take-profit goal");
    assertCopyRules(wvStoryHtml, "PlanStory:weathervane-sell-only");

    const finishedHtml = renderToStaticMarkup(
      createElement(PlanStory, {
        plan: finishedTpPlan,
        latestReport: repTdSell,
        proof: verifiedProof,
        nowSeconds: summaryFinishedTookProfit.asOf.time,
      }),
    );
    expect(finishedHtml).toContain("Trench Digger took profit and finished. Your tokens are in your vault.");
    assertCopyRules(finishedHtml, "PlanStory:finished-took-profit");

    const byoChainNoteHtml = renderToStaticMarkup(
      createElement(PlanStory, {
        plan: byoStartingPlan,
        latestReport: null,
        chainNote: "chain-no-trading",
        nowSeconds: summaryByoStarting.asOf.time,
      }),
    );
    expect(byoChainNoteHtml).toContain("Your own agent");
    expect(byoChainNoteHtml).toContain("Farmhands can&#x27;t trade on this network yet. Your vault still holds your tokens.");
    assertCopyRules(byoChainNoteHtml, "PlanStory:byo-starting");
  });
});

describe("SignedFlowState HireWakeupScene", () => {
  const txHash = (hbLive.latestExecution?.txHash ?? tdPlan.planId) as Hex;

  it("renders three honest steps, triggers the 90-second fallback cleanly, and rejects mismatched settings hashes", () => {
    expect(WAKEUP_FALLBACK_SECONDS).toBe(90);

    const beforeFallbackSteps = deriveHireWakeupSteps({
      onChainConfirmed: true,
      settingsBound: true,
      firstCheckArrived: false,
      elapsedSeconds: 89,
    });
    expect(beforeFallbackSteps).toHaveLength(3);
    expect(beforeFallbackSteps.map((s) => s.status)).toEqual(["done", "done", "active"]);

    const beforeFallbackHtml = renderToStaticMarkup(
      createElement(HireWakeupScene, {
        config: hedera,
        hash: txHash,
        farmhand: "trench-digger",
        expectedSettingsHash: tdPlan.settings?.hash,
        liveness: hbStarting.liveness,
        latestReport: null,
        elapsedSeconds: 89,
        onCheckAgain: () => {},
        primary: { label: "Open vault", href: "/vault" },
      }),
    );
    expect(beforeFallbackHtml).toContain('data-wakeup-state="starting"');
    expect(beforeFallbackHtml).not.toContain("Check again");
    assertCopyRules(beforeFallbackHtml, "HireWakeupScene:starting");

    const fallbackHtml = renderToStaticMarkup(
      createElement(HireWakeupScene, {
        config: hedera,
        hash: txHash,
        farmhand: "trench-digger",
        expectedSettingsHash: tdPlan.settings?.hash,
        liveness: hbStarting.liveness,
        latestReport: null,
        elapsedSeconds: 90,
        onCheckAgain: () => {},
        primary: { label: "Open vault", href: "/vault" },
      }),
    );
    expect(fallbackHtml).toContain('data-wakeup-state="fallback"');
    expect(fallbackHtml).toContain("Your permissions are live. Your money is in your vault. Waiting for the first signed check.");
    expect(fallbackHtml).toContain("Check again");
    assertCopyRules(fallbackHtml, "HireWakeupScene:fallback");

    // A report with a mismatched settingsHash must NOT mark a hosted plan's first check as live.
    const wrongHashHtml = renderToStaticMarkup(
      createElement(HireWakeupScene, {
        config: hedera,
        hash: txHash,
        farmhand: "trench-digger",
        expectedSettingsHash: tdPlan.settings?.hash,
        liveness: hbLive.liveness,
        latestReport: repWvInCash,
        proof: { ...verifiedProof, settingsHash: repWvInCash.settingsHash },
        elapsedSeconds: 12,
        primary: { label: "Open vault", href: "/vault" },
      }),
    );
    expect(wrongHashHtml).toContain('data-wakeup-state="starting"');
    assertCopyRules(wrongHashHtml, "HireWakeupScene:wrong-hash");

    // Once a verified report arrives with the matching settingsHash, step 3 completes and mounts Heartbeat + WatchLine.
    const liveWakeupHtml = renderToStaticMarkup(
      createElement(HireWakeupScene, {
        config: hedera,
        hash: txHash,
        farmhand: "trench-digger",
        expectedSettingsHash: tdPlan.settings?.hash,
        liveness: hbLive.liveness,
        latestReport: repTdWaiting,
        proof: verifiedProof,
        elapsedSeconds: 8,
        primary: { label: "Open vault", href: "/vault" },
        secondary: { label: "View activity", href: "/activity" },
      }),
    );
    expect(liveWakeupHtml).toContain('data-wakeup-state="live"');
    expect(liveWakeupHtml).toContain("Trench Digger is live");
    expect(liveWakeupHtml).toContain("Matches your signed settings");
    expect(liveWakeupHtml).toContain("Buys 50 tUSDC if the price falls to $90,290.00.");
    expect(liveWakeupHtml).not.toContain("Check again");
    assertCopyRules(liveWakeupHtml, "HireWakeupScene:live");
  });
});
