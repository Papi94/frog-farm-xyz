import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Hex } from "viem";
import { getChainConfig } from "@/config/chains";
import {
  deriveHireWakeupSteps,
  HireWakeupScene,
  WAKEUP_FALLBACK_SECONDS,
} from "../SignedFlowState";
import {
  deriveSpriteState,
  describePausedActivity,
  FarmhandSprite,
  Heartbeat,
  PLAN_ACTION_COPY,
  PlanStory,
  ProofPill,
  renderCatalogReason,
  renderPlanHowItEndsLine,
  resolveFarmhandArt,
  settingsHashMatches,
  TakeProfitBar,
  WatchLine,
  type ActivityHireItem,
  type DecisionPayloadV2,
  type HeartbeatResponse,
  type HoldPayloadV2,
  type ProofResult,
  type ReportReason,
  type VaultPlanSummary,
} from "./index";

import activityHostedInvalidHire from "../../../../../schemas/examples/indexer/activity.v1/valid/hosted-settings-invalid-hire.json";
import heartbeatByoQuiet from "../../../../../schemas/examples/indexer/heartbeat.v1/valid/byo-quiet.json";
import heartbeatHostedMissing from "../../../../../schemas/examples/indexer/heartbeat.v1/valid/hosted-settings-missing.json";
import heartbeatLivePlan from "../../../../../schemas/examples/indexer/heartbeat.v1/valid/live-plan.json";
import heartbeatStarting from "../../../../../schemas/examples/indexer/heartbeat.v1/valid/starting.json";
import summaryByoStarting from "../../../../../schemas/examples/indexer/summary.v1/valid/byo-starting.json";
import summaryFinishedTookProfit from "../../../../../schemas/examples/indexer/summary.v1/valid/finished-took-profit.json";
import summaryHostedInvalid from "../../../../../schemas/examples/indexer/summary.v1/valid/hosted-settings-invalid.json";
import summaryHostedMissing from "../../../../../schemas/examples/indexer/summary.v1/valid/hosted-settings-missing.json";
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
const hostedMissingPlan = summaryHostedMissing.plan as unknown as VaultPlanSummary;
const hostedInvalidPlan = summaryHostedInvalid.plan as unknown as VaultPlanSummary;

const hbLive = heartbeatLivePlan as unknown as HeartbeatResponse;
const hbStarting = heartbeatStarting as unknown as HeartbeatResponse;
const hbByoQuiet = heartbeatByoQuiet as unknown as HeartbeatResponse;
const hbHostedMissing = heartbeatHostedMissing as unknown as HeartbeatResponse;
const hireHostedInvalid = activityHostedInvalidHire.items[0] as unknown as ActivityHireItem;

const repTdWaiting = holdTdTpWaiting as unknown as HoldPayloadV2;
const repWvInCash = holdWvInCash as unknown as HoldPayloadV2;
const repWvParked = holdWvParkedHolding as unknown as HoldPayloadV2;
const repByoCustom = holdByoCustom as unknown as HoldPayloadV2;
const repTdBuy = decisionTdDipBuy as unknown as DecisionPayloadV2;
const repTdSell = decisionTdTpSell as unknown as DecisionPayloadV2;

const liveEnvelope = hbLive.reports[0] as {
  payloadBase64: string;
  report: {
    grantId: string;
    sequence: string;
    reporter: string;
    operator: string;
    payloadHash: string;
  };
};

// Coherent signed v2 payload embedded in heartbeat.v1/valid/live-plan.json (matches summary upBps 347).
const repLiveEmbedded = JSON.parse(
  Buffer.from(liveEnvelope.payloadBase64, "base64").toString("utf8"),
) as HoldPayloadV2;

/**
 * TEST-ONLY fixture mimicking C2's verified ProofResult output (`lib/reports/verify.ts`).
 * Production runtime components NEVER construct `status: "verified"`; only C2's verifier does.
 */
const TEST_VERIFIED_PROOF: ProofResult = {
  status: "verified",
  verified: true,
  grantId: liveEnvelope.report.grantId,
  sequence: liveEnvelope.report.sequence,
  reporter: liveEnvelope.report.reporter,
  operator: liveEnvelope.report.operator,
  payloadHash: liveEnvelope.report.payloadHash,
  settingsHash: repLiveEmbedded.settingsHash,
};

const TEST_FAILED_PROOF_WITH_MATCHING_HASH: ProofResult = {
  status: "failed",
  verified: false,
  failureCode: "bad-signature",
  grantId: liveEnvelope.report.grantId,
  sequence: liveEnvelope.report.sequence,
  reporter: liveEnvelope.report.reporter,
  operator: liveEnvelope.report.operator,
  payloadHash: liveEnvelope.report.payloadHash,
  settingsHash: repLiveEmbedded.settingsHash,
};

const TEST_PENDING_PROOF_WITH_MATCHING_HASH: ProofResult = {
  status: "pending",
  verified: false,
  grantId: liveEnvelope.report.grantId,
  sequence: liveEnvelope.report.sequence,
  settingsHash: repLiveEmbedded.settingsHash,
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
    // The trend line states both prices and never a signed percentage such as "-2.12% against the average".
    expect(renderedByName.get("wv-trend-negative-bps")).not.toContain("-2.12%");
    expect(renderedByName.get("wv-trend-negative-bps")).toContain("tWBTC closed at $52,976.10.");
    expect(renderedByName.get("wv-trend-negative-bps")).toContain("$54,123.00");
    expect(renderedByName.get("wv-parked-holding-amount")).toContain("0.00293 tWBTC");
    expect(renderedByName.get("wv-model-veto-prob")).toContain("41% against the 55% bar");
    expect(renderedByName.get("shared-watch-dip")).toBe("Buys 50 tUSDC if the price falls to $90,290.00.");
    expect(renderedByName.get("shared-watch-news-name")).toBe(
      "Buying pauses at Tue Dec 8, 16:00 UTC, 4 hours before US inflation data.",
    );
    // The Fed statement on Wed Dec 9, 2026 is at 14:00 ET, 19:00 UTC; buying pauses 4 hours earlier, with the date.
    expect(
      renderCatalogReason({
        code: "watch-news",
        fields: [
          { key: "event", kind: "name", value: "fomc" },
          { key: "at", kind: "time", value: "1796828400" },
        ],
      }),
    ).toBe("Buying pauses at Wed Dec 9, 15:00 UTC, 4 hours before the Fed rate decision.");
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

    // Strategy-scoped settings-mismatch and book-unreadable codes from S0 review.
    expect(renderCatalogReason({ code: "settings-mismatch", fields: [] }, "trench-digger")).toBe(
      "Held. The settings do not match this vault, chain or asset.",
    );
    expect(renderCatalogReason({ code: "book-unreadable", fields: [] }, "trench-digger")).toBe(
      "Held. Past buys could not be read, so the pace cannot be checked.",
    );
    expect(renderCatalogReason({ code: "settings-mismatch", fields: [] }, "weathervane")).toBe(
      "Held. The settings do not match this vault, chain or asset.",
    );
    expect(renderCatalogReason({ code: "book-unreadable", fields: [] }, "weathervane")).toBe(
      "Held. Past trades could not be read, so the safeguards cannot be checked.",
    );
  });
});

describe("FarmhandSprite & plan.css token purity", () => {
  it("renders all three motion states with strategy-matched art, reduced-motion CSS, and zero hardcoded colors", () => {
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
    // Item 7: zero hardcoded hex or rgba colors in plan.css.
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/\brgba?\s*\(/i);

    // Confirm every CSS custom property referenced in plan.css and primitives.css (including --pf-soft, --pale, --danger)
    // is defined in the app stylesheet bundle.
    const stylesDir = path.resolve(process.cwd(), "src/styles");
    const bundleCss = ["base.css", "components.css", "game.css", "primitives.css", "plan.css"]
      .map((name) => readFileSync(path.join(stylesDir, name), "utf8"))
      .join("\n");
    const definedVars = new Set([...bundleCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
    const checkedCss = [
      readFileSync(path.join(stylesDir, "plan.css"), "utf8"),
      readFileSync(path.join(stylesDir, "primitives.css"), "utf8"),
    ].join("\n");
    const referencedVars = [...new Set([...checkedCss.matchAll(/var\(\s*(--[a-z0-9-]+)\s*[,)]/gi)].map((m) => m[1]))];
    const undefinedVars = referencedVars.filter((name) => !definedVars.has(name));
    expect(undefinedVars).toEqual([]);
    expect(definedVars.has("--pf-soft")).toBe(true);
    expect(definedVars.has("--pale")).toBe(true);
    expect(definedVars.has("--danger")).toBe(true);

    for (const [name, html] of [
      ["checking", checkingHtml],
      ["waiting", waitingHtml],
      ["acting", actingHtml],
      ["byo", byoHtml],
    ]) {
      assertCopyRules(html, `FarmhandSprite:${name}`);
    }
  });

  it("maps idle, working, celebrating, and parked sprite states strictly from real plan states and manifest art", () => {
    expect(deriveSpriteState({ planState: "running", activity: "holding", liveness: "live" })).toBe("working");
    expect(deriveSpriteState({ planState: "running", activity: "sell-only", liveness: "live" })).toBe("working");
    expect(deriveSpriteState({ planState: "finished", endReason: "took-profit", liveness: "live" })).toBe("celebrating");
    expect(deriveSpriteState({ planState: "parked", liveness: "live" })).toBe("parked");
    // Only a real park shows Parked; a pause without a park rests in the waiting pose.
    expect(deriveSpriteState({ planState: "running", activity: "paused", liveness: "live" })).toBe("waiting");
    expect(deriveSpriteState({ planState: "running", reportState: "paused", liveness: "live" })).toBe("waiting");
    expect(deriveSpriteState({ planState: "running", reportState: "parked", liveness: "live" })).toBe("parked");
    expect(deriveSpriteState({ planState: "finished", endReason: "stopped", liveness: "live" })).toBe("idle");
    expect(deriveSpriteState({ planState: "running", activity: "no-cash", liveness: "live" })).toBe("idle");
    expect(deriveSpriteState({ planState: "running", activity: "waiting", liveness: "quiet" })).toBe("idle");
    expect(deriveSpriteState({ planState: "running", unverifiedHosted: true })).toBe("idle");
    // Unverified hosted and parked plans must never celebrate even if endReason is took-profit.
    expect(
      deriveSpriteState({ planState: "finished", endReason: "took-profit", liveness: "live", unverifiedHosted: true }),
    ).toBe("idle");
    expect(
      deriveSpriteState({ planState: "parked", endReason: "took-profit", liveness: "live", unverifiedHosted: true }),
    ).toBe("idle");
    expect(deriveSpriteState({ planState: "parked", endReason: "took-profit", liveness: "live" })).toBe("parked");

    expect(resolveFarmhandArt("weathervane", "hosted", "parked", true).src).toContain("farmhand-weathervane-resting.webp");
    expect(resolveFarmhandArt("trench-digger", "hosted", "idle", true).src).toContain("resting-farmhand.webp");
    expect(resolveFarmhandArt("blue-chip", "hosted", "working", false).src).toContain("blue-chip-at-work.webp");
    expect(resolveFarmhandArt(null, "hosted", "working", false).src).toContain("hash-at-work.webp");
    expect(resolveFarmhandArt(null, "hosted", "celebrating", false).src).toContain("farmer-welcome.webp");
    expect(resolveFarmhandArt(null, "byo", "parked", true).src).toContain("custom-agent-farmhand.webp");

    const workingHtml = renderToStaticMarkup(
      createElement(FarmhandSprite, { farmhand: "blue-chip", state: "working" }),
    );
    const celebratingHtml = renderToStaticMarkup(
      createElement(FarmhandSprite, { farmhand: "trench-digger", state: "celebrating" }),
    );
    const parkedSpriteHtml = renderToStaticMarkup(
      createElement(FarmhandSprite, { farmhand: "weathervane", state: "parked", resting: true }),
    );
    const idleHtml = renderToStaticMarkup(
      createElement(FarmhandSprite, { farmhand: "trench-digger", state: "idle", resting: true }),
    );

    expect(workingHtml).toContain('data-sprite-state="working"');
    expect(workingHtml).toContain("Working");
    expect(workingHtml).toContain("blue-chip-at-work.webp");
    expect(celebratingHtml).toContain('data-sprite-state="celebrating"');
    expect(celebratingHtml).toContain("Target reached");
    expect(parkedSpriteHtml).toContain('data-sprite-state="parked"');
    expect(parkedSpriteHtml).toContain("Parked");
    expect(parkedSpriteHtml).toContain("farmhand-weathervane-resting.webp");
    expect(idleHtml).toContain('data-sprite-state="idle"');
    expect(idleHtml).toContain("Idle");
    expect(idleHtml).toContain("resting-farmhand.webp");

    const hbCelebratingHtml = renderToStaticMarkup(
      createElement(Heartbeat, {
        liveness: hbLive.liveness!,
        report: null,
        farmhand: "trench-digger",
        planState: "finished",
        endReason: "took-profit",
      }),
    );
    expect(hbCelebratingHtml).toContain('data-sprite-state="celebrating"');

    const css = readFileSync(path.resolve(process.cwd(), "src/styles/plan.css"), "utf8");
    for (const state of ["checking", "waiting", "working", "acting", "celebrating", "parked", "idle"]) {
      expect(css).toContain(`data-sprite-state="${state}"`);
    }
    expect(css).toContain(".vault-toast");

    for (const [name, html] of [
      ["working", workingHtml],
      ["celebrating", celebratingHtml],
      ["parked", parkedSpriteHtml],
      ["idle", idleHtml],
    ]) {
      assertCopyRules(html, `FarmhandSprite:${name}`);
    }
  });
});

describe("ProofPill & runtime verifier boundary", () => {
  it("gates Matches your signed settings strictly on verified === true and matching settingsHash", () => {
    expect(settingsHashMatches(repLiveEmbedded.settingsHash, tdPlan.settings?.hash)).toBe(true);
    expect(settingsHashMatches(repWvInCash.settingsHash, tdPlan.settings?.hash)).toBe(false);
    expect(settingsHashMatches(undefined, tdPlan.settings?.hash)).toBe(false);

    // Verified + matching hash => shows signed pill and match chip.
    const matchedHtml = renderToStaticMarkup(
      createElement(ProofPill, {
        proof: TEST_VERIFIED_PROOF,
        expectedSettingsHash: tdPlan.settings?.hash,
        config: hedera,
        signerLabel: "Trench Digger",
        defaultOpen: true,
      }),
    );
    expect(matchedHtml).toContain("Signed by Trench Digger");
    expect(matchedHtml).toContain("Matches your signed settings");
    expect(matchedHtml).toContain("Signed report proof");
    expect(matchedHtml).toContain("Dollar totals come from on-chain events.");
    // Technical terms stay one click down, in the proof dialog.
    expect(matchedHtml).toContain("<dt>Operator</dt>");
    expect(matchedHtml).toContain("<dt>Grant</dt>");
    assertCopyRules(matchedHtml, "ProofPill:matched");

    // Verified + mismatched hash => signed pill without match chip.
    const mismatchHtml = renderToStaticMarkup(
      createElement(ProofPill, {
        proof: TEST_VERIFIED_PROOF,
        expectedSettingsHash: repWvInCash.settingsHash,
        signerLabel: "your agent",
      }),
    );
    expect(mismatchHtml).toContain("Signed by your agent");
    expect(mismatchHtml).not.toContain("Matches your signed settings");
    assertCopyRules(mismatchHtml, "ProofPill:mismatch");

    // Item 1 regression: matching hash + absent proof => neutral "Not verified yet" and NEVER match chip.
    const noProofHtml = renderToStaticMarkup(
      createElement(ProofPill, {
        proof: null,
        expectedSettingsHash: tdPlan.settings?.hash,
        reportSettingsHash: tdPlan.settings?.hash,
        defaultOpen: true,
      }),
    );
    expect(noProofHtml).toContain("Checking signature…");
    expect(noProofHtml).toContain("plan-proof-pill is-pending");
    expect(noProofHtml).not.toContain("Matches your signed settings");
    expect(noProofHtml).toContain("Not confirmed until signature verifies");
    assertCopyRules(noProofHtml, "ProofPill:no-proof");

    // Item 1 regression: matching hash + failed proof => neutral "Not verified yet" and NEVER match chip.
    const failedProofHtml = renderToStaticMarkup(
      createElement(ProofPill, {
        proof: TEST_FAILED_PROOF_WITH_MATCHING_HASH,
        expectedSettingsHash: tdPlan.settings?.hash,
        reportSettingsHash: tdPlan.settings?.hash,
        defaultOpen: true,
      }),
    );
    expect(failedProofHtml).toContain("Signature did not verify");
    // The raw failure code never reaches the page.
    expect(failedProofHtml).not.toContain("bad-signature");
    expect(failedProofHtml).not.toContain("Matches your signed settings");
    assertCopyRules(failedProofHtml, "ProofPill:failed-proof");

    // Item 1 regression: matching hash + pending proof => neutral "Not verified yet" and NEVER match chip.
    const pendingProofHtml = renderToStaticMarkup(
      createElement(ProofPill, {
        proof: TEST_PENDING_PROOF_WITH_MATCHING_HASH,
        expectedSettingsHash: tdPlan.settings?.hash,
        reportSettingsHash: tdPlan.settings?.hash,
      }),
    );
    expect(pendingProofHtml).toContain("Checking signature…");
    expect(pendingProofHtml).not.toContain("Matches your signed settings");
    assertCopyRules(pendingProofHtml, "ProofPill:pending-proof");
  });

  it("never fabricates verified: true in non-test plan or SignedFlowState runtime modules", () => {
    const planDir = path.resolve(process.cwd(), "src/components/plan");
    const files = [
      ...readdirSync(planDir)
        .filter((name) => name.endsWith(".tsx") || (name.endsWith(".ts") && !name.endsWith(".test.ts")))
        .map((name) => path.join(planDir, name)),
      path.resolve(process.cwd(), "src/components/SignedFlowState.tsx"),
    ];
    for (const file of files) {
      if (file.endsWith("types.ts")) continue;
      const src = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      expect(src, `${path.basename(file)} must not fabricate verified: true`).not.toMatch(/verified\s*:\s*true/);
    }
  });
});

describe("WatchLine", () => {
  it("renders signed watch[] entries verbatim for Trench Digger, Weathervane, and BYO custom codes", () => {
    const tdHtml = renderToStaticMarkup(
      createElement(WatchLine, { watch: repTdWaiting.watch, strategy: repTdWaiting.strategy.name }),
    );
    expect(tdHtml).toContain("Buys 50 tUSDC if the price falls to $90,290.00.");
    expect(tdHtml).toContain("Sells to take profit when the position is worth $165.00.");
    expect(tdHtml).toMatch(/Buying pauses at [A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2} UTC, 4 hours before US inflation data\./);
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
  it("renders plain Take-profit goal title, neutral progress, separate timestamps, and honest price-unavailable state", () => {
    const html = renderToStaticMarkup(
      createElement(TakeProfitBar, {
        asset: tdPlan.assets[0],
        exitRule: tdPlan.settings?.exit,
        reportCheckedAt: repLiveEmbedded.checkedAt,
      }),
    );
    expect(html).toContain("<h3>Take-profit goal</h3>");
    expect(html).toContain("Up 3.47%");
    expect(html).toContain("$150.00");
    expect(html).toContain("$155.22");
    expect(html).toContain("$165.00");
    expect(html).toContain('aria-valuenow="35"');
    expect(html).toContain("Signed check at");
    expect(html).toContain("Indexer price at");
    expect(html).toContain("0.001465 tWBTC");
    assertCopyRules(html, "TakeProfitBar:trench-digger");

    // Item 4: when fills exist (fills > 0) but upBps is null, show "Price unavailable right now", NOT "Tracking" or "No fills".
    const priceMissingAsset = {
      ...tdPlan.assets[0],
      book: {
        ...tdPlan.assets[0].book!,
        upBps: null,
        valueE8: null,
      },
      price: null,
    };
    const priceMissingHtml = renderToStaticMarkup(
      createElement(TakeProfitBar, {
        asset: priceMissingAsset,
        exitRule: tdPlan.settings?.exit,
      }),
    );
    expect(priceMissingHtml).toContain("Price unavailable right now");
    expect(priceMissingHtml).not.toContain("No fills on this plan yet");
    expect(priceMissingHtml).not.toContain(">Tracking<");
    assertCopyRules(priceMissingHtml, "TakeProfitBar:price-unavailable");

    // No fills yet => "No fills on this plan yet" + "Waiting for buys".
    const noFillsAsset = {
      ...tdPlan.assets[0],
      book: null,
    };
    const noFillsHtml = renderToStaticMarkup(
      createElement(TakeProfitBar, {
        asset: noFillsAsset,
        exitRule: tdPlan.settings?.exit,
      }),
    );
    expect(noFillsHtml).toContain("No fills on this plan yet");
    expect(noFillsHtml).toContain("Waiting for buys");
    assertCopyRules(noFillsHtml, "TakeProfitBar:no-fills");

    const nullTpHtml = renderToStaticMarkup(
      createElement(TakeProfitBar, {
        asset: wvSellOnlyPlan.assets[0],
      }),
    );
    expect(nullTpHtml).toBe("");
  });
});

describe("Heartbeat", () => {
  it("renders live, acting, parked, starting, BYO quiet, and never shows settings match on unverified reports", () => {
    const liveHtml = renderToStaticMarkup(
      createElement(Heartbeat, {
        liveness: hbLive.liveness!,
        report: repLiveEmbedded,
        proof: TEST_VERIFIED_PROOF,
        expectedSettingsHash: hbLive.settingsHash,
        farmhand: "trench-digger",
        config: hedera,
      }),
    );
    expect(liveHtml).toContain("Live");
    expect(liveHtml).toContain("Up 3.47% on tWBTC. Selling 50% at +10%.");
    expect(liveHtml).toContain("Checked 6 times since");
    expect(liveHtml).toContain("Matches your signed settings");
    expect(liveHtml).toContain("The check before trading passed");
    expect(liveHtml).not.toContain("Checks before every trade");
    assertCopyRules(liveHtml, "Heartbeat:live");

    // Item 1 regression inside Heartbeat: matching settingsHash + unverified/absent/failed proof => NO match chip!
    const unverifiedMatchHashHtml = renderToStaticMarkup(
      createElement(Heartbeat, {
        liveness: hbLive.liveness!,
        report: repLiveEmbedded,
        proof: null,
        expectedSettingsHash: hbLive.settingsHash,
        farmhand: "trench-digger",
      }),
    );
    expect(unverifiedMatchHashHtml).toContain("Checking signature…");
    expect(unverifiedMatchHashHtml).not.toContain("Matches your signed settings");

    const failedMatchHashHtml = renderToStaticMarkup(
      createElement(Heartbeat, {
        liveness: hbLive.liveness!,
        report: repLiveEmbedded,
        proof: TEST_FAILED_PROOF_WITH_MATCHING_HASH,
        expectedSettingsHash: hbLive.settingsHash,
        farmhand: "trench-digger",
      }),
    );
    expect(failedMatchHashHtml).toContain("Signature did not verify");
    expect(failedMatchHashHtml).not.toContain("Matches your signed settings");

    const buyHtml = renderToStaticMarkup(
      createElement(Heartbeat, {
        liveness: hbLive.liveness!,
        report: repTdBuy,
        proof: TEST_VERIFIED_PROOF,
        expectedSettingsHash: hbLive.settingsHash,
        farmhand: "trench-digger",
      }),
    );
    expect(buyHtml).toContain('data-sprite-state="acting"');
    // Spend reads as "Spent X on asset", never "X tUSDC of tWBTC".
    expect(buyHtml).toContain("Spent 50 tUSDC on tWBTC.");
    expect(buyHtml).not.toContain("tUSDC of tWBTC");
    assertCopyRules(buyHtml, "Heartbeat:buying");

    const sellHtml = renderToStaticMarkup(
      createElement(Heartbeat, {
        liveness: hbLive.liveness!,
        report: repTdSell,
        proof: TEST_VERIFIED_PROOF,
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
        proof: { ...TEST_VERIFIED_PROOF, settingsHash: repWvParked.settingsHash },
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
    expect(startingHtml).toContain("Your permissions are live. Your money is in your vault. Waiting for the first signed report.");
    assertCopyRules(startingHtml, "Heartbeat:starting");

    const byoQuietHtml = renderToStaticMarkup(
      createElement(Heartbeat, {
        liveness: hbByoQuiet.liveness!,
        report: repByoCustom,
        proof: { ...TEST_VERIFIED_PROOF, settingsHash: undefined },
        expectedSettingsHash: null,
        farmhand: null,
        kind: "byo",
      }),
    );
    expect(byoQuietHtml).toContain("Quiet");
    expect(byoQuietHtml).toContain("Custom reason from your agent: x-rsi-high");
    expect(byoQuietHtml).not.toContain("Matches your signed settings");
    assertCopyRules(byoQuietHtml, "Heartbeat:byo-quiet");

    // Item 3 regression: running or finished plan with null report and non-pending liveness must NOT render plan-starting.
    const runningLiveNoReportHtml = renderToStaticMarkup(
      createElement(Heartbeat, {
        liveness: hbLive.liveness!,
        report: null,
        farmhand: "trench-digger",
        planState: "running",
      }),
    );
    expect(runningLiveNoReportHtml).toContain("Last signed report at 12:50 UTC.");
    expect(runningLiveNoReportHtml).toContain("Latest check details are not available yet.");
    expect(runningLiveNoReportHtml).not.toMatch(/Waiting for the first signed (?:check|report)/);
    assertCopyRules(runningLiveNoReportHtml, "Heartbeat:running-live-null-report");

    const runningPendingProofHtml = renderToStaticMarkup(
      createElement(Heartbeat, {
        liveness: hbLive.liveness!,
        report: null,
        proof: { status: "pending", verified: false },
        farmhand: "weathervane",
        planState: "running",
      }),
    );
    expect(runningPendingProofHtml).toContain("Checking the latest signed report…");
    expect(runningPendingProofHtml).not.toContain("Latest check details are not available yet.");
    assertCopyRules(runningPendingProofHtml, "Heartbeat:running-live-pending-proof");

    const runningLateNoReportHtml = renderToStaticMarkup(
      createElement(Heartbeat, {
        liveness: { status: "late", lastCheckAt: hbLive.liveness!.lastCheckAt, nextCheckAt: null },
        report: null,
        farmhand: "trench-digger",
        planState: "running",
      }),
    );
    expect(runningLateNoReportHtml).toContain("Check late");
    expect(runningLateNoReportHtml).not.toMatch(/Waiting for the first signed (?:check|report)/);
    assertCopyRules(runningLateNoReportHtml, "Heartbeat:running-late-null-report");

    const finishedNoReportHtml = renderToStaticMarkup(
      createElement(Heartbeat, {
        liveness: hbLive.liveness!,
        report: null,
        farmhand: "trench-digger",
        planState: "finished",
      }),
    );
    expect(finishedNoReportHtml).not.toMatch(/Waiting for the first signed (?:check|report)/);
    expect(finishedNoReportHtml).not.toContain("Latest check details are not available yet.");
    expect(finishedNoReportHtml).not.toContain("Next check");
    assertCopyRules(finishedNoReportHtml, "Heartbeat:finished-null-report");
  });
});

describe("PlanStory", () => {
  it("renders catalog sentences once without duplication or non-catalog prose", () => {
    expect(PLAN_ACTION_COPY.stopDescription).toBe("Stops all trading. Your money stays in your vault.");

    const tdStoryHtml = renderToStaticMarkup(
      createElement(PlanStory, {
        plan: tdPlan,
        latestReport: repLiveEmbedded,
        proof: TEST_VERIFIED_PROOF,
        nowSeconds: summaryTrenchDiggerTp.asOf.time,
        config: hedera,
        actions: [
          {
            id: "deposit",
            label: "Deposit",
            description: PLAN_ACTION_COPY.depositDescription("tUSDC"),
            tone: "primary",
            href: "/vault",
          },
          {
            id: "limits",
            label: "Change limits",
            description: PLAN_ACTION_COPY.changeLimitsDescription,
            href: "/permissions",
          },
          {
            id: "stop",
            label: "Stop Farmhand",
            description: PLAN_ACTION_COPY.stopDescription,
            tone: "danger",
            href: "/revoke",
          },
        ],
      }),
    );
    expect(tdStoryHtml).toContain("Trench Digger");
    expect(tdStoryHtml).toContain("Day 1 of 30");
    expect(tdStoryHtml).toContain("<h3>Take-profit goal</h3>");
    expect(tdStoryHtml).toContain("Stops all trading. Your money stays in your vault.");

    // Take-profit status sentence appears ONCE; liveness line appears ONCE; watch[0] trigger appears ONCE (owned by WatchLine).
    const tpLine = "Up 3.47% on tWBTC. Selling 50% at +10%.";
    expect(tdStoryHtml.split(tpLine).length - 1).toBe(1);
    expect(tdStoryHtml.split("Last signed report at 12:50 UTC.").length - 1).toBe(1);
    expect(tdStoryHtml.split("Buys 50 tUSDC if the price falls to $51,958.00.").length - 1).toBe(1);
    // Right now beat must not repeat header badge ("Running") verbatim.
    const rightNowMatch = tdStoryHtml.match(/data-beat="right-now"[\s\S]*?<strong class="ff-plan-path-value">([^<]+)<\/strong>/);
    expect(rightNowMatch?.[1]).toBeDefined();
    expect(rightNowMatch?.[1]).not.toBe("Running");
    expect(tdStoryHtml).toContain(
      '<div class="plan-heartbeat-sentence">Held. No dip big enough yet. The closest trigger waits for 3% and tWBTC is down 1.1%.</div>',
    );
    assertCopyRules(tdStoryHtml, "PlanStory:trench-digger");

    // Item 3 & 5: liveness fallback with no report renders liveness line ONLY ONCE and never says "Waiting for the first signed report".
    const noReportRunningHtml = renderToStaticMarkup(
      createElement(PlanStory, {
        plan: tdPlan,
        latestReport: null,
        nowSeconds: summaryTrenchDiggerTp.asOf.time,
      }),
    );
    expect(noReportRunningHtml.split("Last signed report at 12:50 UTC.").length - 1).toBe(1);
    expect(noReportRunningHtml).not.toMatch(/Waiting for the first signed (?:check|report)/);
    assertCopyRules(noReportRunningHtml, "PlanStory:no-report-liveness");

    const wvStoryHtml = renderToStaticMarkup(
      createElement(PlanStory, {
        plan: wvSellOnlyPlan,
        latestReport: repWvInCash,
        proof: { ...TEST_VERIFIED_PROOF, settingsHash: repWvInCash.settingsHash },
        nowSeconds: summaryWeathervaneSellOnly.asOf.time,
      }),
    );
    expect(wvStoryHtml).toContain("Weathervane");
    expect(wvStoryHtml).toContain("Sell-only");
    expect(wvStoryHtml).toContain("Buying is stopped. Weathervane can still move your tWBTC to cash.");
    expect(wvStoryHtml).toContain(
      '<div class="plan-heartbeat-sentence">Stayed in tUSDC. The 50-day trend for tWBTC is off, so Weathervane waits in cash.</div>',
    );
    expect(wvStoryHtml).not.toContain("Take-profit goal");
    assertCopyRules(wvStoryHtml, "PlanStory:weathervane-sell-only");

    // Item 5: every finished endReason renders its exact catalog plan-ended-* template once.
    const finishedCases: Array<readonly [VaultPlanSummary["endReason"], string]> = [
      ["took-profit", "Trench Digger took profit and finished. Your tokens are in your vault."],
      ["budget-used", "Trench Digger used its whole budget. Your tokens are in your vault."],
      ["ended-on-date", "Trench Digger reached its end date. Your tokens are in your vault."],
      ["stopped", "Trench Digger stopped. No more trades can run. Your tokens are in your vault."],
    ];
    for (const [endReason, expectedCatalogLine] of finishedCases) {
      const html = renderToStaticMarkup(
        createElement(PlanStory, {
          plan: { ...finishedTpPlan, endReason },
          latestReport: null,
          proof: TEST_VERIFIED_PROOF,
          nowSeconds: summaryFinishedTookProfit.asOf.time,
        }),
      );
      expect(html.split(expectedCatalogLine).length - 1, `plan-ended-${endReason}`).toBe(1);
      // Item 3: finished plan with null report must NOT render plan-starting.
      expect(html, `finished-${endReason} no plan-starting`).not.toMatch(/Waiting for the first signed (?:check|report)/);
      // Item 8: finished plan must NOT attach permit endsAt date under "How it ends".
      const howItEndsMatch = html.match(/data-beat="how-it-ends"[\s\S]*?<\/div>/);
      expect(howItEndsMatch?.[0], `finished-${endReason} has How it ends beat`).toBeDefined();
      expect(howItEndsMatch?.[0], `finished-${endReason} no endsAt in How it ends`).not.toContain("Jan 3, 2027");
      assertCopyRules(html, `PlanStory:finished-${endReason}`);
    }

    // Starting plan renders plan-starting once.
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
    expect(
      byoChainNoteHtml.split("Your permissions are live. Your money is in your vault. Waiting for the first signed report.")
        .length - 1,
    ).toBe(1);
    assertCopyRules(byoChainNoteHtml, "PlanStory:byo-starting");
  });

  it("uses plan-exit-* catalog codes for PlanPath 'How it ends' and plan-parked for parked fallback", () => {
    // 1. plan-exit-take-profit (stop)
    expect(renderPlanHowItEndsLine(tdPlan)).toBe(
      "Sells 50% of its tWBTC once it is up 10% on cost, then stops buying tWBTC.",
    );
    // 2. plan-exit-take-profit-repeat
    expect(
      renderPlanHowItEndsLine({
        ...tdPlan,
        settings: tdPlan.settings
          ? {
              ...tdPlan.settings,
              exit: { mode: "takeProfit", upPct: 20, sellSharePct: 25, after: "repeat" },
            }
          : null,
      }),
    ).toBe("Sells 25% of its tWBTC once it is up 20% on cost, then keeps buying dips with the budget left.");
    // 3. plan-exit-on-park-hold
    expect(renderPlanHowItEndsLine(wvSellOnlyPlan)).toBe(
      "If your loss stop trips, Weathervane stops trading. Your tWBTC stays in your vault.",
    );
    // 4. plan-exit-on-park-cash
    expect(
      renderPlanHowItEndsLine({
        ...wvSellOnlyPlan,
        settings: wvSellOnlyPlan.settings ? { ...wvSellOnlyPlan.settings, onPark: "exit-to-cash" } : null,
      }),
    ).toBe("If your loss stop trips, Weathervane sells your tWBTC for tUSDC, then stops trading.");
    // 5. plan-exit-on-date
    expect(renderPlanHowItEndsLine(byoStartingPlan)).toBe(
      "The plan ends on Dec 7, 2026. Your tokens stay in your vault until you withdraw.",
    );
    // 6. plan-exit-until-stopped
    expect(renderPlanHowItEndsLine({ ...byoStartingPlan, endsAt: null })).toBe(
      "The plan runs until you stop it. Your tokens stay in your vault until you withdraw.",
    );

    // Verify PlanStory mounts plan-exit-take-profit in PlanPath.
    const tdStoryHtml = renderToStaticMarkup(
      createElement(PlanStory, { plan: tdPlan, latestReport: repLiveEmbedded, proof: TEST_VERIFIED_PROOF }),
    );
    expect(tdStoryHtml).toContain("Sells 50% of its tWBTC once it is up 10% on cost, then stops buying tWBTC.");

    // Verify parked fallback uses plan-parked when latestReport is null (and does NOT print plan-starting).
    const parkedPlan: VaultPlanSummary = {
      ...wvSellOnlyPlan,
      state: "parked",
      activity: null,
    };
    const parkedHtml = renderToStaticMarkup(
      createElement(PlanStory, { plan: parkedPlan, latestReport: null, nowSeconds: summaryWeathervaneSellOnly.asOf.time }),
    );
    expect(parkedHtml).toContain(
      "A safeguard stopped Weathervane. It makes no trades until you review it and let it trade again.",
    );
    expect(parkedHtml).not.toContain("Your permissions are live. Your money is in your vault.");
    assertCopyRules(parkedHtml, "PlanStory:parked-fallback");
  });

  it("renders catalog settings-missing and settings-invalid lines for unverified hosted plans without ever naming a Farmhand", () => {
    expect(hbHostedMissing.planKind).toBe("hosted");
    expect(hbHostedMissing.settingsStatus).toBe("missing");
    expect(hbHostedMissing.settingsInvalidCode).toBeNull();
    expect(hbHostedMissing.settingsHash).toBeNull();

    expect(hireHostedInvalid.planKind).toBe("hosted");
    expect(hireHostedInvalid.farmhand).toBeNull();
    expect(hireHostedInvalid.settingsStatus).toBe("invalid");
    expect(hireHostedInvalid.settingsInvalidCode).toBe("buy-not-granted");
    expect(hireHostedInvalid.settingsHash).toBeNull();

    // Hosted + settings missing in PlanStory
    const missingHtml = renderToStaticMarkup(
      createElement(PlanStory, {
        plan: hostedMissingPlan,
        latestReport: null,
        nowSeconds: summaryHostedMissing.asOf.time,
      }),
    );
    const missingText = stripTags(missingHtml);
    expect(missingText).toContain("This plan's settings aren't on-chain yet, so its Farmhand holds.");
    expect(missingText).toContain("The plan ends on Jan 3, 2027. Your tokens stay in your vault until you withdraw.");
    expect(missingText).not.toContain("Trench Digger");
    expect(missingText).not.toContain("Weathervane");
    expect(missingText).not.toContain("Blue Chip");
    expect(missingText).not.toContain("Your own agent");
    expect(missingText).not.toContain("Your permissions are live. Your money is in your vault.");
    assertCopyRules(missingHtml, "PlanStory:hosted-missing");

    // Hosted + settings invalid in PlanStory (catalog line + code description in fine print)
    const invalidHtml = renderToStaticMarkup(
      createElement(PlanStory, {
        plan: hostedInvalidPlan,
        latestReport: null,
        nowSeconds: summaryHostedInvalid.asOf.time,
      }),
    );
    const invalidText = stripTags(invalidHtml);
    expect(invalidText).toContain("This plan's settings didn't pass checks, so its Farmhand holds.");
    expect(invalidText).toContain("No live permission lets it buy an asset in the settings.");
    expect(invalidText).toContain("buy-not-granted");
    expect(invalidText).not.toContain("Trench Digger");
    expect(invalidText).not.toContain("Weathervane");
    expect(invalidText).not.toContain("Blue Chip");
    expect(invalidText).not.toContain("Your own agent");
    assertCopyRules(invalidHtml, "PlanStory:hosted-invalid");

    // Standalone Heartbeat driven directly from heartbeat.v1/valid/hosted-settings-missing.json
    const hbMissingHtml = renderToStaticMarkup(
      createElement(Heartbeat, {
        liveness: hbHostedMissing.liveness!,
        kind: hbHostedMissing.planKind!,
        settingsStatus: hbHostedMissing.settingsStatus,
        settingsInvalidCode: hbHostedMissing.settingsInvalidCode,
        report: null,
      }),
    );
    const hbMissingText = stripTags(hbMissingHtml);
    expect(hbMissingText).toContain("This plan's settings aren't on-chain yet, so its Farmhand holds.");
    expect(hbMissingText).not.toContain("Trench Digger");
    expect(hbMissingText).not.toContain("Weathervane");
    expect(hbMissingText).not.toContain("Your own agent");
    assertCopyRules(hbMissingHtml, "Heartbeat:hosted-missing");
  });
});

describe("SignedFlowState HireWakeupScene", () => {
  const txHash = (hbLive.latestExecution?.txHash ?? tdPlan.planId) as Hex;

  it("defaults to unconfirmed, derives all copy from step statuses, and forces fresh live liveness on first check", () => {
    expect(WAKEUP_FALLBACK_SECONDS).toBe(90);

    // Item 2: default render (onChainConfirmed and settingsBound omitted => false) must NOT claim confirmation.
    const defaultUnconfirmedHtml = renderToStaticMarkup(
      createElement(HireWakeupScene, {
        config: hedera,
        hash: txHash,
        farmhand: "trench-digger",
        expectedSettingsHash: tdPlan.settings?.hash,
        latestReport: repLiveEmbedded,
        proof: TEST_VERIFIED_PROOF,
        elapsedSeconds: 120,
        primary: { label: "Open vault", href: "/vault" },
      }),
    );
    expect(defaultUnconfirmedHtml).toContain('data-wakeup-state="confirming"');
    expect(defaultUnconfirmedHtml).toContain("Confirming on-chain");
    expect(defaultUnconfirmedHtml).toContain("Hiring Trench Digger");
    expect(defaultUnconfirmedHtml).toContain("Waiting for your permissions to be recorded on-chain.");
    expect(defaultUnconfirmedHtml).toContain("Waiting for GrantCreated in the block receipt.");
    expect(defaultUnconfirmedHtml).not.toContain("Permissions sealed on-chain");
    expect(defaultUnconfirmedHtml).not.toContain("Your browser matched the settings suffix");
    expect(defaultUnconfirmedHtml).not.toContain("Trench Digger is live");
    assertCopyRules(defaultUnconfirmedHtml, "HireWakeupScene:default-unconfirmed");

    // Confirmed on-chain, still checking settings binding.
    const bindingHtml = renderToStaticMarkup(
      createElement(HireWakeupScene, {
        config: hedera,
        hash: txHash,
        farmhand: "trench-digger",
        onChainConfirmed: true,
        settingsBound: false,
        expectedSettingsHash: tdPlan.settings?.hash,
        elapsedSeconds: 95,
        primary: { label: "Open vault", href: "/vault" },
      }),
    );
    expect(bindingHtml).toContain('data-wakeup-state="binding"');
    expect(bindingHtml).toContain("Checking signed settings");
    expect(bindingHtml).not.toContain("Permissions sealed on-chain");
    expect(bindingHtml).not.toContain("Check again");
    assertCopyRules(bindingHtml, "HireWakeupScene:binding");

    const beforeFallbackSteps = deriveHireWakeupSteps({
      onChainConfirmed: true,
      settingsBound: true,
      firstCheckArrived: false,
      elapsedSeconds: 89,
    });
    expect(beforeFallbackSteps).toHaveLength(3);
    expect(beforeFallbackSteps.map((s) => s.status)).toEqual(["done", "done", "active"]);
    expect(beforeFallbackSteps[0].detail).toBe("Your permissions are recorded on-chain.");
    expect(beforeFallbackSteps[1].detail).toBe("Your settings are part of the transaction you signed.");

    const beforeFallbackHtml = renderToStaticMarkup(
      createElement(HireWakeupScene, {
        config: hedera,
        hash: txHash,
        farmhand: "trench-digger",
        onChainConfirmed: true,
        settingsBound: true,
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
    expect(beforeFallbackHtml).toContain("Your permissions are recorded on-chain.");
    expect(beforeFallbackHtml).toContain("Your settings are part of the transaction you signed.");
    expect(beforeFallbackHtml).toContain("<summary>Read the fine print</summary>");
    expect(beforeFallbackHtml).toContain("GrantCreated confirmed in the block receipt.");
    expect(beforeFallbackHtml).toContain("Your browser matched the settings suffix in the transaction input.");
    assertCopyRules(beforeFallbackHtml, "HireWakeupScene:starting");

    const fallbackHtml = renderToStaticMarkup(
      createElement(HireWakeupScene, {
        config: hedera,
        hash: txHash,
        farmhand: "trench-digger",
        onChainConfirmed: true,
        settingsBound: true,
        expectedSettingsHash: tdPlan.settings?.hash,
        liveness: hbStarting.liveness,
        latestReport: null,
        elapsedSeconds: 90,
        onCheckAgain: () => {},
        primary: { label: "Open vault", href: "/vault" },
      }),
    );
    expect(fallbackHtml).toContain('data-wakeup-state="fallback"');
    expect(fallbackHtml).toContain("Your permissions are live. Your money is in your vault. Waiting for the first signed report.");
    expect(fallbackHtml).toContain("Check again");
    assertCopyRules(fallbackHtml, "HireWakeupScene:fallback");

    // A report with a mismatched settingsHash or failed proof must NOT mark a hosted plan's first check as live.
    const wrongHashHtml = renderToStaticMarkup(
      createElement(HireWakeupScene, {
        config: hedera,
        hash: txHash,
        farmhand: "trench-digger",
        onChainConfirmed: true,
        settingsBound: true,
        expectedSettingsHash: tdPlan.settings?.hash,
        liveness: hbLive.liveness,
        latestReport: repWvInCash,
        proof: { ...TEST_VERIFIED_PROOF, settingsHash: repWvInCash.settingsHash },
        elapsedSeconds: 12,
        primary: { label: "Open vault", href: "/vault" },
      }),
    );
    expect(wrongHashHtml).toContain('data-wakeup-state="starting"');
    assertCopyRules(wrongHashHtml, "HireWakeupScene:wrong-hash");

    // Item 6: even when passed STALE liveness (first-check-pending), embedded Heartbeat forces status="live" and lastCheckAt=latestReport.checkedAt.
    const liveWakeupHtml = renderToStaticMarkup(
      createElement(HireWakeupScene, {
        config: hedera,
        hash: txHash,
        farmhand: "trench-digger",
        onChainConfirmed: true,
        settingsBound: true,
        expectedSettingsHash: tdPlan.settings?.hash,
        liveness: hbStarting.liveness,
        latestReport: repLiveEmbedded,
        proof: TEST_VERIFIED_PROOF,
        elapsedSeconds: 8,
        primary: { label: "Open vault", href: "/vault" },
        secondary: { label: "View activity", href: "/activity" },
      }),
    );
    expect(liveWakeupHtml).toContain('data-wakeup-state="live"');
    expect(liveWakeupHtml).toContain("Trench Digger is live");
    expect(liveWakeupHtml).toContain("Last signed report at 12:50 UTC.");
    expect(liveWakeupHtml).not.toMatch(/Waiting for the first signed (?:check|report)/);
    expect(liveWakeupHtml).toContain("Matches your signed settings");
    expect(liveWakeupHtml).toContain("Buys 50 tUSDC if the price falls to $51,958.00.");
    expect(liveWakeupHtml).not.toContain("Check again");
    assertCopyRules(liveWakeupHtml, "HireWakeupScene:live");

    // N1: On-chain trade observed during wakeup appears immediately without fabricating EIP-712 proof verification.
    const tradedWakeupHtml = renderToStaticMarkup(
      createElement(HireWakeupScene, {
        config: hedera,
        hash: txHash,
        farmhand: "trench-digger",
        onChainConfirmed: true,
        settingsBound: true,
        expectedSettingsHash: tdPlan.settings?.hash,
        latestReport: null,
        proof: null,
        latestExecution: {
          side: "buy",
          amountInLabel: "50 tUSDC",
          amountOutLabel: "0.00100173 tWBTC",
          txHash: "0x4120020e17cf4aaa7a49554ed1f55500afb1ecf807b08a741eea7edb4de3c818" as Hex,
          blockTime: "1796388647",
        },
        elapsedSeconds: 95,
        onCheckAgain: () => {},
        primary: { label: "Open vault", href: "/vault" },
      }),
    );
    expect(tradedWakeupHtml).toContain('data-wakeup-state="traded"');
    expect(tradedWakeupHtml).toContain("First trade on-chain");
    expect(tradedWakeupHtml).toContain("Trench Digger made its first trade");
    expect(tradedWakeupHtml).toContain("Bought 0.00100173 tWBTC for 50 tUSDC");
    expect(tradedWakeupHtml).toContain("0x4120");
    expect(tradedWakeupHtml).not.toContain("First check verified");
    expect(tradedWakeupHtml).not.toContain("Signed by Trench Digger");
    expect(tradedWakeupHtml).not.toMatch(/Waiting for the first signed (?:check|report)/);
    assertCopyRules(tradedWakeupHtml, "HireWakeupScene:traded");
  });
});

describe("Routine paused activities vs alert pauses in PlanStory and FarmhandSprite", () => {
  const cooldownReport: HoldPayloadV2 = {
    schemaVersion: "2",
    strategy: { name: "trench-digger", version: "2.0.0", rulebook: "trench-digger-2.0.0" },
    provider: { name: "rules" },
    settingsHash: tdPlan.settings?.hash,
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

  const VAULT = "0xc27ee903d5dba3bb844a3aa15f303231ed9a1272";
  const BEFORE_NEXT = "1796447456";
  const boundContext = {
    latest: { report: cooldownReport, grantId: "5", vault: VAULT },
    planGrantId: "5",
    vault: VAULT,
    nowSeconds: BEFORE_NEXT,
  };

  it("renders cooldown, news window, max-buys, unknown pauses, and real parked stops with matching copy catalog labels and sprite states", () => {
    const pausedPlan = (reasonCode: string | null): VaultPlanSummary => ({
      ...tdPlan,
      state: "running",
      activity: "paused",
      latest: reasonCode === null ? null : { grantId: "5", sequence: "116", reasonCode },
    });

    // 1. Cooldown -> calm info badge, Next buy detail in Right now beat, Resting sprite (not Parked)
    expect(describePausedActivity("cooldown", boundContext)).toEqual({
      label: "Resting between buys",
      rightNowLabel: "Resting between buys",
      kind: "info",
      detail: "Next buy after 07:56 UTC",
      routine: true,
    });
    expect(deriveSpriteState({ planState: "running", activity: "paused", liveness: "live" })).toBe("waiting");

    const cooldownHtml = renderToStaticMarkup(
      createElement(PlanStory, {
        plan: pausedPlan("cooldown"),
        latestReport: cooldownReport,
        latestReportGrantId: "5",
        latestReportVault: VAULT,
        vault: VAULT,
        proof: TEST_VERIFIED_PROOF,
        nowSeconds: BEFORE_NEXT,
        config: hedera,
      }),
    );
    expect(cooldownHtml).toContain("badge-info");
    expect(cooldownHtml).toContain("Resting between buys");
    expect(cooldownHtml).toContain("Next buy after 07:56 UTC");
    expect(cooldownHtml).toContain('data-sprite-state="waiting"');
    expect(cooldownHtml).toContain(">Resting<");
    expect(cooldownHtml).not.toContain("Trading paused");
    expect(cooldownHtml).not.toContain(">Parked<");
    assertCopyRules(cooldownHtml, "PlanStory:cooldown");

    // 2. News window -> calm info badge "Waiting out a news event" and Resting sprite
    for (const newsCode of [
      "news-fomc",
      "news-cpi",
      "news-hack",
      "news-panic",
      "news-stable-depeg",
      "news-usdt-depeg",
    ]) {
      expect(describePausedActivity(newsCode), newsCode).toEqual({
        label: "Waiting out a news event",
        rightNowLabel: "Waiting out a news event",
        kind: "info",
        routine: true,
      });
    }

    const newsHtml = renderToStaticMarkup(
      createElement(PlanStory, {
        plan: pausedPlan("news-fomc"),
        latestReport: null,
        nowSeconds: "1796447456",
        config: hedera,
      }),
    );
    expect(newsHtml).toContain("badge-info");
    expect(newsHtml).toContain("Waiting out a news event");
    expect(newsHtml).not.toContain("Trading paused");
    assertCopyRules(newsHtml, "PlanStory:news");

    // 3. Max buys reached -> warning badge "Buy limit reached"
    expect(describePausedActivity("max-buys-today")).toEqual({
      label: "Buy limit reached",
      rightNowLabel: "Buy limit reached",
      kind: "warning",
      routine: false,
    });

    const maxBuysHtml = renderToStaticMarkup(
      createElement(PlanStory, {
        plan: pausedPlan("max-buys-today"),
        latestReport: null,
        nowSeconds: "1796447456",
        config: hedera,
      }),
    );
    expect(maxBuysHtml).toContain("badge-warning");
    expect(maxBuysHtml).toContain("Buy limit reached");
    // A buy limit is a warning pause, not a park: resting pose, never the Parked pill.
    expect(maxBuysHtml).toContain('data-sprite-state="waiting"');
    expect(maxBuysHtml).toContain(">Resting<");
    expect(maxBuysHtml).not.toContain('data-sprite-state="parked"');
    expect(maxBuysHtml).not.toContain(">Parked<");
    assertCopyRules(maxBuysHtml, "PlanStory:max-buys");

    // 4. Unknown / null paused reason -> fail-safe warning "Paused" / "Trading paused"
    expect(describePausedActivity("unrecognized-pause")).toEqual({
      label: "Paused",
      rightNowLabel: "Trading paused",
      kind: "warning",
      routine: false,
    });
    expect(describePausedActivity(null)).toEqual({
      label: "Paused",
      rightNowLabel: "Trading paused",
      kind: "warning",
      routine: false,
    });

    const unknownHtml = renderToStaticMarkup(
      createElement(PlanStory, {
        plan: pausedPlan("unrecognized-pause"),
        latestReport: null,
        nowSeconds: "1796447456",
        config: hedera,
      }),
    );
    expect(unknownHtml).toContain("badge-warning");
    expect(unknownHtml).toContain(">Paused<");
    expect(unknownHtml).toContain("Trading paused");
    expect(unknownHtml).toContain('data-sprite-state="waiting"');
    expect(unknownHtml).not.toContain(">Parked<");
    assertCopyRules(unknownHtml, "PlanStory:unknown-pause");

    // 5. Real parked stop stays "Parked" / "Paused at your loss stop" even if reasonCode were cooldown
    const parkedHtml = renderToStaticMarkup(
      createElement(PlanStory, {
        plan: { ...pausedPlan("cooldown"), state: "parked" },
        latestReport: null,
        nowSeconds: "1796447456",
        config: hedera,
      }),
    );
    expect(parkedHtml).toContain("Paused at your loss stop");
    expect(parkedHtml).toContain('data-sprite-state="parked"');
    assertCopyRules(parkedHtml, "PlanStory:parked");
  });
});

describe("Cooldown detail binding: plan reason, grant, vault, and time", () => {
  const VAULT = "0xc27ee903d5dba3bb844a3aa15f303231ed9a1272";
  const BEFORE_NEXT = "1796447456";
  const cooldownReport: HoldPayloadV2 = {
    schemaVersion: "2",
    strategy: { name: "trench-digger", version: "2.0.0", rulebook: "trench-digger-2.0.0" },
    provider: { name: "rules" },
    settingsHash: tdPlan.settings?.hash,
    dryRun: false,
    state: "paused",
    reasonCode: "cooldown",
    reasons: [
      {
        code: "cooldown",
        fields: [
          { key: "every", kind: "seconds", value: "21600" },
          { key: "next", kind: "time", value: "1796457371" },
        ],
      },
    ],
    watch: [],
    checkedAt: "1796447305",
    nextCheckAt: "1796447605",
    coalesce: { count: "39", sinceAt: "1796436072" },
    checks: [{ name: "cooldown", ok: false }],
  };
  const bound = { report: cooldownReport, grantId: "5", vault: VAULT };
  const pausedPlan = (latest: VaultPlanSummary["latest"]): VaultPlanSummary => ({
    ...tdPlan,
    state: "running",
    activity: "paused",
    latest,
  });
  const renderStory = (plan: VaultPlanSummary, grantId: string | null, nowSeconds = BEFORE_NEXT) =>
    renderToStaticMarkup(
      createElement(PlanStory, {
        plan,
        latestReport: cooldownReport,
        latestReportGrantId: grantId,
        latestReportVault: VAULT,
        vault: VAULT,
        proof: TEST_VERIFIED_PROOF,
        nowSeconds,
        config: hedera,
      }),
    );

  it("classifies a null plan reason as warning Paused even with a verified cooldown report", () => {
    expect(
      describePausedActivity(null, { latest: bound, planGrantId: "5", vault: VAULT, nowSeconds: BEFORE_NEXT }),
    ).toEqual({ label: "Paused", rightNowLabel: "Trading paused", kind: "warning", routine: false });
    expect(
      describePausedActivity(undefined, { latest: bound, planGrantId: "5", vault: VAULT, nowSeconds: BEFORE_NEXT }),
    ).toEqual({ label: "Paused", rightNowLabel: "Trading paused", kind: "warning", routine: false });

    // PlanStory badge and Right now beat agree with the header: warning Paused, no detail.
    const html = renderStory(pausedPlan(null), "5");
    expect(html).toContain("badge-warning");
    expect(html).toContain(">Paused<");
    expect(html).toContain("Trading paused");
    expect(html).not.toContain("Resting between buys");
    expect(html).not.toContain("Next buy after");
  });

  it("shows the detail only for a report bound to plan.latest.grantId and the vault on screen", () => {
    const ctx = { planGrantId: "5", vault: VAULT, nowSeconds: BEFORE_NEXT };
    expect(describePausedActivity("cooldown", { ...ctx, latest: bound }).detail).toBe("Next buy after 07:56 UTC");
    // Cross-grant: the verified report belongs to another grant of the same plan.
    expect(describePausedActivity("cooldown", { ...ctx, latest: { ...bound, grantId: "6" } })).toEqual({
      label: "Resting between buys",
      rightNowLabel: "Resting between buys",
      kind: "info",
      routine: true,
    });
    // Other vault, missing binding, or missing plan grant.
    expect(
      describePausedActivity("cooldown", {
        ...ctx,
        latest: { ...bound, vault: "0x1111111111111111111111111111111111111111" },
      }).detail,
    ).toBeUndefined();
    expect(
      describePausedActivity("cooldown", { ...ctx, latest: { report: cooldownReport, grantId: null, vault: null } })
        .detail,
    ).toBeUndefined();
    expect(describePausedActivity("cooldown", { ...ctx, planGrantId: null, latest: bound }).detail).toBeUndefined();
    // Vault comparison ignores address case.
    expect(
      describePausedActivity("cooldown", { ...ctx, vault: VAULT.toUpperCase().replace("0X", "0x"), latest: bound })
        .detail,
    ).toBe("Next buy after 07:56 UTC");

    const matchHtml = renderStory(pausedPlan({ grantId: "5", sequence: "116", reasonCode: "cooldown" }), "5");
    expect(matchHtml).toContain("Next buy after 07:56 UTC");
    const crossGrantHtml = renderStory(pausedPlan({ grantId: "5", sequence: "116", reasonCode: "cooldown" }), "6");
    expect(crossGrantHtml).toContain("Resting between buys");
    expect(crossGrantHtml).not.toContain("Next buy after");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("defaults the comparison time to the wall clock when no time is injected", () => {
    const ctx = { latest: bound, planGrantId: "5", vault: VAULT };
    vi.useFakeTimers();
    vi.setSystemTime(1796457000 * 1000);
    expect(describePausedActivity("cooldown", ctx).detail).toBe("Next buy after 07:56 UTC");
    vi.setSystemTime(1796457400 * 1000);
    expect(describePausedActivity("cooldown", ctx).detail).toBeUndefined();
  });

  it("hides the detail once the cooldown next time is not in the future", () => {
    const ctx = { latest: bound, planGrantId: "5", vault: VAULT };
    expect(describePausedActivity("cooldown", { ...ctx, nowSeconds: "1796457370" }).detail).toBe(
      "Next buy after 07:56 UTC",
    );
    expect(describePausedActivity("cooldown", { ...ctx, nowSeconds: "1796457371" }).detail).toBeUndefined();
    expect(describePausedActivity("cooldown", { ...ctx, nowSeconds: 1796460000n }).detail).toBeUndefined();

    const pastHtml = renderStory(
      pausedPlan({ grantId: "5", sequence: "116", reasonCode: "cooldown" }),
      "5",
      "1796460000",
    );
    expect(pastHtml).toContain("Resting between buys");
    expect(pastHtml).not.toContain("Next buy after");
  });
});
