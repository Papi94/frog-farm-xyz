import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PlanResults } from "@/components/money/PlanResults";
import { HireWakeupScene } from "@/components/SignedFlowState";
import { hederaTestnetConfig } from "@/config/chains";
import type { ActivityPage, VaultHistory, VaultSummary } from "@/lib/indexer/generated";
import type { HeartbeatReport } from "@/lib/indexer/heartbeat";
import type { ReportRecord } from "@/lib/reports/envelopes";
import { failedProof, verifyReport } from "@/lib/reports/verify";
import {
  createExecutionRefreshState,
  detectStaleSummary,
  EXECUTION_REFRESH_BASE_BACKOFF_MS,
  EXECUTION_REFRESH_MAX_BACKOFF_MS,
  filterActivityByPermit,
  indexVerifiedReports,
  mergeActivityPages,
  planExecutionRefresh,
  resolveTradeSide,
  resolveVaultNowSeconds,
  selectLatestVerifiedReport,
  toSummaryV1,
} from "./vaultAdapters";
import { VaultActivityFeed } from "./VaultActivityFeed";
import { VaultDashboard } from "./VaultDashboard";

const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const EXAMPLES_DIR = path.join(REPO_ROOT, "schemas/examples/indexer");

function loadSummary(name: string): VaultSummary {
  return JSON.parse(
    readFileSync(path.join(EXAMPLES_DIR, "summary.v1/valid", `${name}.json`), "utf8"),
  ) as VaultSummary;
}

function loadHistory(name: string): VaultHistory {
  return JSON.parse(
    readFileSync(path.join(EXAMPLES_DIR, "history.v1/valid", `${name}.json`), "utf8"),
  ) as VaultHistory;
}

function loadActivity(name: string): ActivityPage {
  return JSON.parse(
    readFileSync(path.join(EXAMPLES_DIR, "activity.v1/valid", `${name}.json`), "utf8"),
  ) as ActivityPage;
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

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) return count;
    count += 1;
    pos = idx + needle.length;
  }
}

async function verifyFixtureRecord(record: ReportRecord, settingsHash: `0x${string}`, now: bigint): Promise<HeartbeatReport> {
  const { report, chainId, schemaVersion, payloadBase64, signature, authorization } = record;
  const request = { report, chainId, schemaVersion, payloadBase64, signature };
  const covered = { ...authorization, chainId, schemaVersion };
  const result = await verifyReport(
    request,
    covered,
    {
      chainId,
      vault: report.vault,
      grantId: BigInt(report.grantId),
      operator: report.operator,
    },
    now,
    covered,
    async () => settingsHash,
  );
  return { record, result };
}

describe("VaultDashboard money-first mount", () => {
  it("renders worth today and gain/loss first, then plan story with ONE take-profit bar, then chart, results, actions, and activity", async () => {
    const summary = loadSummary("trench-digger-take-profit");
    const history = loadHistory("seven-days");
    const activity = loadActivity("every-kind");

    const checksItem = activity.items.find((item) => item.kind === "checks");
    expect(checksItem?.kind).toBe("checks");
    const verifiedCheck = await verifyFixtureRecord(
      checksItem!.kind === "checks" ? checksItem!.latest : (null as never),
      summary.plan!.settings!.hash,
      1796388700n,
    );
    expect(verifiedCheck.result.status).toBe("verified");

    const tradeWithReports = activity.items.find(
      (item) => item.kind === "trade" && item.reports.length > 0,
    );
    expect(tradeWithReports?.kind).toBe("trade");
    const verifiedDecision = await verifyFixtureRecord(
      tradeWithReports!.kind === "trade" ? tradeWithReports!.reports[0] : (null as never),
      summary.plan!.settings!.hash,
      1796388700n,
    );
    expect(verifiedDecision.result.status).toBe("verified");

    const verifiedMap = indexVerifiedReports([verifiedCheck, verifiedDecision]);

    const html = renderToStaticMarkup(
      createElement(VaultDashboard, {
        config: hederaTestnetConfig,
        vaultName: "Treasury Vault",
        nowSeconds: BigInt(summary.asOf.time),
        origin: { status: "verified" },
        summary: { status: "ready", data: summary, indexedBlock: summary.asOf.block },
        heartbeat: {
          status: "ready",
          data: {
            chainId: summary.chainId,
            vault: summary.vault,
            planId: summary.plan!.planId,
            planKind: summary.plan!.kind,
            settingsStatus: summary.plan!.settingsStatus,
            settingsInvalidCode: summary.plan!.settingsInvalidCode,
            settingsHash: summary.plan!.settings!.hash,
            indexedBlock: summary.asOf.block,
            liveness: summary.plan!.liveness,
            reports: [verifiedCheck.record],
            latestExecution: null,
          },
          verifiedReports: [verifiedCheck],
          verifiedLiveness: summary.plan!.liveness,
        },
        history: { status: "ready", data: history, range: "7d" },
        fills: { status: "ready", fills: [] },
        activity: { status: "ready", items: activity.items },
        verifiedActivityReports: verifiedMap,
        hireHref: `/permissions?vault=${summary.vault}`,
        pairAgentHref: `/permissions?vault=${summary.vault}&operator=custom`,
        fullActivityHref: `/vault?vault=${summary.vault}&tab=activity`,
      }),
    );

    const text = stripTags(html);

    // Money-first order: Worth today & gain/loss -> PlanStory -> ValueChart -> PlanResults -> MoneyActions -> Recent activity
    const worthIdx = text.indexOf("Worth today");
    const gainIdx = text.indexOf("vs net deposited");
    const planIdx = text.indexOf("Active Farmhand plan");
    const chartIdx = text.indexOf("Vault value over time");
    const resultsIdx = text.indexOf("YOUR COST BASIS · OWN BUYS ONLY");
    const actionsIdx = text.indexOf("What can I do with my money right now?");
    const activityIdx = text.indexOf("Recent activity");

    expect(worthIdx).toBeGreaterThan(-1);
    expect(gainIdx).toBeGreaterThan(worthIdx);
    expect(planIdx).toBeGreaterThan(gainIdx);
    expect(chartIdx).toBeGreaterThan(planIdx);
    expect(resultsIdx).toBeGreaterThan(chartIdx);
    expect(actionsIdx).toBeGreaterThan(resultsIdx);
    expect(activityIdx).toBeGreaterThan(actionsIdx);

    // Take-profit progress MUST appear ONCE (TakeProfitBar inside PlanStory; PlanResults duplicate suppressed)
    expect(countOccurrences(text, "Take-profit goal")).toBe(1);
    expect(countOccurrences(text, "Progress to take profit")).toBe(0);

    // PlanPath MUST appear ONCE (not duplicated inside PlanResults)
    expect(countOccurrences(text, "How it ends")).toBe(1);

    // Real browser EIP-712 verified report renders ProofPill, Matches your signed settings, and WatchLine
    expect(text).toContain("Signed by Trench Digger");
    expect(text).toContain("Matches your signed settings");
    expect(text).toContain("What would make it act next");
  });

  it("renders Weathervane sell-only EndStateCard and gates MoneyActions via C3 planActions", () => {
    const summary = loadSummary("weathervane-sell-only");
    const html = renderToStaticMarkup(
      createElement(VaultDashboard, {
        config: hederaTestnetConfig,
        vaultName: "Trend Vault",
        nowSeconds: BigInt(summary.asOf.time),
        origin: { status: "verified" },
        summary: { status: "ready", data: summary, indexedBlock: summary.asOf.block },
        heartbeat: { status: "not-available", verifiedReports: [], verifiedLiveness: null },
        history: { status: "not-available", range: "7d" },
        fills: { status: "idle" },
        activity: { status: "ready", items: [] },
        hireHref: `/permissions?vault=${summary.vault}`,
      }),
    );

    const text = stripTags(html);
    expect(text).toContain("Buying is stopped");
    expect(text).toContain("Stop Weathervane");
    expect(text).toContain("Take my money out");
    // planActions(weathervane-sell-only) excludes "extend" and "deposit", so Extend the budget must not appear
    expect(text).not.toContain("Extend the budget");
    // No take-profit progress on Weathervane
    expect(countOccurrences(text, "Take-profit goal")).toBe(0);
    expect(countOccurrences(text, "Progress to take profit")).toBe(0);
  });

  it("renders Partial USD total notice ONCE when no plan is active with partial pricing", () => {
    const summary = loadSummary("no-plan-partial-pricing");
    const html = renderToStaticMarkup(
      createElement(VaultDashboard, {
        config: hederaTestnetConfig,
        vaultName: "Starter Vault",
        nowSeconds: BigInt(summary.asOf.time),
        origin: { status: "verified" },
        summary: { status: "ready", data: summary, indexedBlock: summary.asOf.block },
        heartbeat: { status: "ready", verifiedReports: [], verifiedLiveness: null },
        history: { status: "ready", data: loadHistory("empty-all"), range: "all" },
        fills: { status: "idle" },
        activity: { status: "ready", items: [] },
        hireHref: `/permissions?vault=${summary.vault}`,
        pairAgentHref: `/permissions?vault=${summary.vault}&operator=custom`,
      }),
    );

    const text = stripTags(html);
    expect(countOccurrences(text, "Partial USD total.")).toBe(1);
    expect(text).toContain("No active plan on this vault");
    expect(text).toContain("Hire a Farmhand");
    expect(text).toContain("Connect your own agent");
  });

  it("renders honest loading, not-available-yet, error, and stale states without mock data", () => {
    const loadingText = stripTags(
      renderToStaticMarkup(
        createElement(VaultDashboard, {
          config: hederaTestnetConfig,
          vaultName: "My Vault",
          nowSeconds: 1796388600n,
          summary: { status: "loading" },
          heartbeat: { status: "loading", verifiedReports: [], verifiedLiveness: null },
          history: { status: "loading", range: "7d" },
          fills: { status: "idle" },
          activity: { status: "loading", items: [] },
          hireHref: "/permissions?vault=0x1",
        }),
      ),
    );
    expect(loadingText).toContain("Loading vault summary and money totals");
    expect(loadingText).toContain("Reading vault activity");

    const notAvailableText = stripTags(
      renderToStaticMarkup(
        createElement(VaultDashboard, {
          config: hederaTestnetConfig,
          vaultName: "My Vault",
          nowSeconds: 1796388600n,
          summary: {
            status: "not-available",
            unavailableMessage: "This indexer view is not available yet.",
          },
          heartbeat: { status: "not-available", verifiedReports: [], verifiedLiveness: null },
          history: { status: "not-available", range: "7d" },
          fills: { status: "idle" },
          activity: {
            status: "not-available",
            items: [],
            unavailableMessage: "This indexer view is not available yet.",
          },
          hireHref: "/permissions?vault=0x1",
        }),
      ),
    );
    expect(notAvailableText).toContain("Vault summary is not available yet.");
    expect(notAvailableText).toContain("Activity view is not available yet.");

    const errorText = stripTags(
      renderToStaticMarkup(
        createElement(VaultDashboard, {
          config: hederaTestnetConfig,
          vaultName: "My Vault",
          nowSeconds: 1796388600n,
          summary: { status: "error", errorMessage: "The indexer read failed with HTTP 503." },
          heartbeat: { status: "error", verifiedReports: [], verifiedLiveness: null },
          history: { status: "error", range: "7d" },
          fills: { status: "idle" },
          activity: {
            status: "error",
            items: [],
            errorMessage: "The indexer read failed with HTTP 503.",
          },
          hireHref: "/permissions?vault=0x1",
        }),
      ),
    );
    expect(errorText).toContain("Vault summary read failed");
    expect(errorText).toContain("HTTP 503");
    expect(errorText).toContain("Vault activity read failed");

    // Disconnected visitor (no RPC nowSeconds) still gets stale-summary banner via wall-clock comparison
    const summary = loadSummary("trench-digger-take-profit");
    const disconnectedNow = resolveVaultNowSeconds(undefined, (Number(summary.asOf.time) + 600) * 1000);
    expect(disconnectedNow).toBe(BigInt(summary.asOf.time) + 600n);
    expect(resolveVaultNowSeconds(BigInt(summary.asOf.time) + 30n, (Number(summary.asOf.time) + 600) * 1000)).toBe(
      BigInt(summary.asOf.time) + 30n,
    );
    expect(detectStaleSummary(summary, disconnectedNow, summary.asOf.block).isIndexerStale).toBe(true);

    const staleText = stripTags(
      renderToStaticMarkup(
        createElement(VaultDashboard, {
          config: hederaTestnetConfig,
          vaultName: "My Vault",
          nowSeconds: disconnectedNow,
          summary: { status: "ready", data: summary, indexedBlock: summary.asOf.block },
          heartbeat: { status: "ready", verifiedReports: [], verifiedLiveness: null },
          history: {
            status: "error",
            range: "7d",
            errorMessage: "History endpoint timed out.",
          },
          fills: {
            status: "error",
            errorMessage: "Fills endpoint timed out.",
          },
          activity: { status: "ready", items: [] },
          hireHref: "/permissions?vault=0x1",
          onRefreshAll: () => undefined,
        }),
      ),
    );
    expect(staleText).toContain("Vault summary is behind the latest chain block.");
    expect(staleText).toContain("Chart history read failed");
    expect(staleText).toContain("On-chain trade list could not load.");

    // N1: When /heartbeat reports a trade newer than summary.asOf.block, surface it immediately on overview.
    const freshTradeHtml = renderToStaticMarkup(
      createElement(VaultDashboard, {
        config: hederaTestnetConfig,
        vaultName: "My Vault",
        nowSeconds: BigInt(summary.asOf.time) + 10n,
        summary: { status: "ready", data: summary, indexedBlock: summary.asOf.block },
        heartbeat: {
          status: "ready",
          data: {
            chainId: summary.chainId,
            vault: summary.vault,
            planId: summary.plan!.planId,
            planKind: summary.plan!.kind,
            settingsStatus: summary.plan!.settingsStatus,
            settingsInvalidCode: summary.plan!.settingsInvalidCode,
            settingsHash: summary.plan!.settings!.hash,
            indexedBlock: summary.asOf.block + 2,
            liveness: summary.plan!.liveness,
            reports: [],
            latestExecution: {
              grantId: "6",
              txHash: "0x4120020e17cf4aaa7a49554ed1f55500afb1ecf807b08a741eea7edb4de3c818",
              block: summary.asOf.block + 2,
              blockTime: String(Number(summary.asOf.time) + 5),
              tokenIn: summary.money.byToken.find((t) => t.symbol === "tUSDC")!.token,
              tokenOut: summary.money.byToken.find((t) => t.symbol === "tWBTC")!.token,
              amountIn: "50000000",
              amountOut: "100173",
              minAmountOut: "99000",
            },
          },
          verifiedReports: [],
          verifiedLiveness: summary.plan!.liveness,
        },
        history: { status: "not-available", range: "7d" },
        fills: { status: "idle" },
        activity: { status: "ready", items: [] },
        hireHref: "/permissions?vault=0x1",
      }),
    );
    const freshTradeText = stripTags(freshTradeHtml);
    expect(freshTradeText).toContain("Latest trade on-chain:");
    expect(freshTradeText).toContain("Bought 0.00100173 tWBTC for 50 tUSDC");
  });
});

describe("selectLatestVerifiedReport security boundary", () => {
  it("never exposes unverified payloads or fabricates verified status", () => {
    const activity = loadActivity("every-kind");
    const checksItem = activity.items.find((item) => item.kind === "checks");
    expect(checksItem?.kind).toBe("checks");
    const record = checksItem!.kind === "checks" ? checksItem!.latest : (null as never);

    const failedRow: HeartbeatReport = {
      record,
      result: failedProof("bad-signature", {}, {
        grantId: record.report.grantId,
        sequence: record.report.sequence,
        settingsHash: "0x5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c",
      }),
    };

    const selected = selectLatestVerifiedReport([failedRow]);
    expect(selected.report).toBeNull();
    expect(selected.proof?.status).toBe("failed");
    expect(selected.proof?.verified).toBe(false);

    const summary = loadSummary("trench-digger-take-profit");
    const html = renderToStaticMarkup(
      createElement(VaultDashboard, {
        config: hederaTestnetConfig,
        vaultName: "Vault",
        nowSeconds: BigInt(summary.asOf.time),
        summary: { status: "ready", data: summary, indexedBlock: summary.asOf.block },
        heartbeat: {
          status: "ready",
          verifiedReports: [failedRow],
          verifiedLiveness: { status: "quiet", lastCheckAt: null, nextCheckAt: null },
        },
        history: { status: "not-available", range: "7d" },
        fills: { status: "idle" },
        activity: { status: "ready", items: [checksItem!] },
        hireHref: `/permissions?vault=${summary.vault}`,
      }),
    );

    const text = stripTags(html);
    expect(text).toMatch(/Checking signature…|Signature did not verify/);
    expect(text).not.toContain("Matches your signed settings");
    expect(text).not.toContain("Signed by Trench Digger");
    expect(text).not.toContain("What would make it act next");
  });
});

describe("VaultActivityFeed (activity.v1)", () => {
  it("renders all 8 activity.v1 item kinds, permit filtering, pagination, and hosted invalid settings", async () => {
    const everyKind = loadActivity("every-kind");
    const invalidHire = loadActivity("hosted-settings-invalid-hire");
    const summary = loadSummary("trench-digger-take-profit");

    const checksItem = everyKind.items.find((item) => item.kind === "checks")!;
    const verifiedCheck = await verifyFixtureRecord(
      checksItem.kind === "checks" ? checksItem.latest : (null as never),
      summary.plan!.settings!.hash,
      1796388700n,
    );

    const merged = mergeActivityPages(everyKind.items, invalidHire.items);
    const tokens = summary.money.byToken.map((t) => ({
      address: t.token,
      symbol: t.symbol,
      decimals: t.decimals,
    }));

    const html = renderToStaticMarkup(
      createElement(VaultActivityFeed, {
        items: merged,
        status: "ready",
        config: hederaTestnetConfig,
        tokens,
        verifiedReports: indexVerifiedReports([verifiedCheck]),
        expectedSettingsHash: summary.plan!.settings!.hash,
        signerLabel: "Trench Digger",
        nextCursor: "cursor-page-2",
        onLoadMore: () => undefined,
      }),
    );

    // Every single activity.v1 kind is present in the DOM
    for (const kind of [
      "checks",
      "trade",
      "hire",
      "owner-call",
      "withdraw",
      "stop",
      "settings-update",
      "deposit",
    ]) {
      expect(html).toContain(`data-activity-kind="${kind}"`);
    }

    const text = stripTags(html);
    expect(text).toContain("Started Trench Digger plan");
    expect(text).toContain("Farmhand plan created on-chain");
    expect(text).not.toContain("Hosted plan");
    expect(text).toContain("buy-not-granted");
    expect(text).toContain("Deposited 600.00 tUSDC");
    expect(text).toContain("Withdrew 100.00 tUSDC");
    expect(text).toContain("Bought 0.00097168 tWBTC with 50.00 tUSDC");
    expect(text).toContain("Stopped part of plan on-chain");
    expect(text).toContain("Updated signed plan settings");
    expect(text).toContain("Executed direct owner call");
    expect(text).toContain("Signed by Trench Digger");
    expect(text).toContain("Matches your signed settings");
    expect(text).toContain("Load earlier activity");

    // Permit filtering keeps only entries tied to permit #7
    const filtered = filterActivityByPermit(everyKind.items, 7n);
    expect(filtered.every((item) => item.kind === "checks" || item.kind === "trade" || item.kind === "hire")).toBe(
      true,
    );
    const permitHtml = renderToStaticMarkup(
      createElement(VaultActivityFeed, {
        items: everyKind.items,
        status: "ready",
        config: hederaTestnetConfig,
        tokens,
        permit: 7n,
        clearPermitHref: `/vault?vault=${summary.vault}&tab=activity`,
      }),
    );
    const permitText = stripTags(permitHtml);
    expect(permitText).toContain("Activity for permission #7");
    expect(permitText).toContain("See full vault activity");
    // Unverified checks item never shows Matches your signed settings
    expect(permitText).toMatch(/Checking signature…|Signature did not verify/);
    expect(permitText).not.toContain("Matches your signed settings");
  });
});

describe("Live hook wiring and security invariants", () => {
  it("wires VaultScreen and PermissionsScreen strictly to real C3 hooks without fabricating verified proofs", () => {
    const vaultScreenSrc = readFileSync(
      path.join(REPO_ROOT, "apps/web/src/screens/VaultScreen.tsx"),
      "utf8",
    );
    const permissionsScreenSrc = readFileSync(
      path.join(REPO_ROOT, "apps/web/src/screens/PermissionsScreen.tsx"),
      "utf8",
    );
    const hireWorkspaceSrc = readFileSync(
      path.join(REPO_ROOT, "apps/web/src/components/HireWorkspace.tsx"),
      "utf8",
    );
    const dashboardSrc = readFileSync(
      path.join(REPO_ROOT, "apps/web/src/components/vault/VaultDashboard.tsx"),
      "utf8",
    );
    const adaptersSrc = readFileSync(
      path.join(REPO_ROOT, "apps/web/src/components/vault/vaultAdapters.ts"),
      "utf8",
    );
    const verifyActivitySrc = readFileSync(
      path.join(REPO_ROOT, "apps/web/src/components/vault/verifyActivityReports.ts"),
      "utf8",
    );

    // Real C3 hooks wired into VaultScreen
    expect(vaultScreenSrc).toContain("@/lib/indexer/summary");
    expect(vaultScreenSrc).toContain("@/lib/indexer/heartbeat");
    expect(vaultScreenSrc).toContain("@/lib/indexer/history");
    expect(vaultScreenSrc).toContain("@/lib/indexer/fills");
    expect(vaultScreenSrc).toContain("@/lib/indexer/activity");
    expect(vaultScreenSrc).not.toContain("schemas/examples");

    // Live HireWakeupScene wiring in PermissionsScreen & HireWorkspace
    expect(permissionsScreenSrc).toContain("useHeartbeat");
    expect(permissionsScreenSrc).toContain("useVaultSummary");
    expect(permissionsScreenSrc).toContain("useTabVisible");
    expect(permissionsScreenSrc).toContain("hireConfirmedAtMs");
    expect(permissionsScreenSrc).toContain("verifiedSettingsHash");
    expect(permissionsScreenSrc).not.toContain('useActivity,');
    expect(hireWorkspaceSrc).toContain("settingsBound={Boolean(completion.settingsBound)}");
    expect(hireWorkspaceSrc).not.toContain("completion.settingsBound ?? completion.settingsHash");

    // No mounted module ever fabricates verified: true in executable code
    const stripComments = (source: string) =>
      source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    for (const src of [
      vaultScreenSrc,
      permissionsScreenSrc,
      dashboardSrc,
      adaptersSrc,
      verifyActivitySrc,
    ]) {
      expect(stripComments(src)).not.toMatch(/verified\s*:\s*true/);
    }

    // L1: VaultScreen renders VaultBody in parallel with origin verification instead of blocking behind VaultGate
    // and defers heavy RPC vault state reads on the indexer-backed Overview tab until needed.
    expect(vaultScreenSrc).not.toContain("<VaultGate");
    expect(vaultScreenSrc).toContain("origin={originView}");
    expect(vaultScreenSrc).toContain("useVaultScope({ loadState })");

    // PR #66 #1 & #6: VaultScreen uses planExecutionRefresh with cancelRefetch: false, no query objects in effect deps,
    // and does not key activity proof verification on heartbeatQuery.verifiedReports.length.
    expect(vaultScreenSrc).toContain("planExecutionRefresh");
    expect(vaultScreenSrc).toContain("cancelRefetch: false");
    expect(vaultScreenSrc).not.toContain("heartbeatQuery.verifiedReports.length");
  });
});

describe("PR #66 review fixes (#1 lagging refresh backoff, #4 historical hash, #5 non-USD trade side)", () => {
  it("#1: refreshes once when a lagging summary trails latestExecution, then backs off without looping on re-renders", () => {
    const txHash = "0x4120020e17cf4aaa7a49554ed1f55500afb1ecf807b08a741eea7edb4de3c818";
    let state = createExecutionRefreshState();
    let refreshCount = 0;

    // Initial detection: execution at block 43930900 is ahead of summary at 43930800 -> refreshes ONCE.
    const first = planExecutionRefresh(state, {
      txHash,
      executionBlock: 43930900,
      summaryAsOfBlock: 43930800,
      isFetching: false,
      nowMs: 100_000,
    });
    state = first.nextState;
    expect(first.shouldRefresh).toBe(true);
    refreshCount += 1;

    // Simulate 10 consecutive re-renders while summary stays behind (both while fetching and idle inside backoff):
    for (let i = 0; i < 10; i += 1) {
      const next = planExecutionRefresh(state, {
        txHash,
        executionBlock: 43930900,
        summaryAsOfBlock: 43930800,
        isFetching: i < 3,
        nowMs: 100_000 + i * 500,
      });
      state = next.nextState;
      expect(next.shouldRefresh).toBe(false);
      if (i >= 3) {
        expect(next.retryAfterMs).toBeGreaterThan(0);
      }
    }
    expect(refreshCount).toBe(1);

    // After base backoff (10s), allows one retry and doubles the next backoff (20s).
    const retry1 = planExecutionRefresh(state, {
      txHash,
      executionBlock: 43930900,
      summaryAsOfBlock: 43930800,
      isFetching: false,
      nowMs: 100_000 + EXECUTION_REFRESH_BASE_BACKOFF_MS,
    });
    state = retry1.nextState;
    expect(retry1.shouldRefresh).toBe(true);

    const tooSoon = planExecutionRefresh(state, {
      txHash,
      executionBlock: 43930900,
      summaryAsOfBlock: 43930800,
      isFetching: false,
      nowMs: 100_000 + EXECUTION_REFRESH_BASE_BACKOFF_MS + EXECUTION_REFRESH_BASE_BACKOFF_MS,
    });
    expect(tooSoon.shouldRefresh).toBe(false);
    expect(tooSoon.retryAfterMs).toBe(EXECUTION_REFRESH_BASE_BACKOFF_MS);

    // Backoff caps at EXECUTION_REFRESH_MAX_BACKOFF_MS (60s) and resets once summary catches up.
    const caughtUp = planExecutionRefresh(
      { ...state, consecutiveBackoffs: 10 },
      {
        txHash,
        executionBlock: 43930900,
        summaryAsOfBlock: 43930900,
        isFetching: false,
        nowMs: 100_000 + EXECUTION_REFRESH_MAX_BACKOFF_MS,
      },
    );
    expect(caughtUp.shouldRefresh).toBe(false);
    expect(caughtUp.retryAfterMs).toBeNull();
    expect(caughtUp.nextState.consecutiveBackoffs).toBe(0);
  });

  it("#4: does not compare a verified historical earlier-plan row against the active plan's settingsHash", async () => {
    const summary = loadSummary("trench-digger-take-profit");
    const everyKind = loadActivity("every-kind");
    const baseChecks = everyKind.items.find((item) => item.kind === "checks")!;
    const baseHire = everyKind.items.find((item) => item.kind === "hire")!;
    expect(baseChecks.kind).toBe("checks");
    expect(baseHire.kind).toBe("hire");

    const verifiedPriorCheck = await verifyFixtureRecord(
      baseChecks.kind === "checks" ? baseChecks.latest : (null as never),
      summary.plan!.settings!.hash,
      1796388700n,
    );
    expect(verifiedPriorCheck.result.status).toBe("verified");

    const newerHire: Extract<ActivityPage["items"][number], { kind: "hire" }> = {
      ...(baseHire as Extract<ActivityPage["items"][number], { kind: "hire" }>),
      id: "newer-td-hire",
      grants: ["99", "100"],
      replacedPlanId: summary.plan!.planId,
      settingsHash: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      block: 43940000,
      time: "1796420000",
    };

    const html = renderToStaticMarkup(
      createElement(VaultActivityFeed, {
        items: [newerHire, baseChecks],
        status: "ready",
        config: hederaTestnetConfig,
        verifiedReports: indexVerifiedReports([verifiedPriorCheck]),
        expectedSettingsHash: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        activePlanGrantIds: new Set(["99", "100"]),
        currentPlanKind: "hosted",
        signerLabel: "Trench Digger",
      }),
    );
    const text = stripTags(html);
    expect(text).toContain("Previous plan");
    expect(text).toContain("Signed by Trench Digger");
    // Must NEVER falsely flag the verified historical row as differing from the newer active plan's settings.
    expect(text).not.toContain("Settings differ");
    expect(text).not.toContain("Matches your signed settings");
  });

  it("#5: resolves buy/sell side from stable token config and plan direction even when the stable symbol lacks USD (e.g. DAI)", () => {
    const daiAddress = "0x6b175474e89094c44da98b954eedeac495271d0f" as const;
    const wethAddress = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2" as const;
    const daiConfig = {
      ...hederaTestnetConfig,
      tokens: [
        { address: daiAddress, symbol: "DAI", name: "Dai Stablecoin", decimals: 18, kind: "stable" as const },
        { address: wethAddress, symbol: "WETH", name: "Wrapped Ether", decimals: 18, kind: "crypto" as const },
      ],
    };

    expect(
      resolveTradeSide({
        tokenIn: daiAddress,
        tokenOut: wethAddress,
        config: daiConfig,
      }),
    ).toBe("buy");
    expect(
      resolveTradeSide({
        tokenIn: wethAddress,
        tokenOut: daiAddress,
        config: daiConfig,
      }),
    ).toBe("sell");

    // End-to-end freshHeartbeatTrade banner on VaultDashboard with DAI (no "USD" in symbol)
    const summary = loadSummary("trench-digger-take-profit");
    const buyText = stripTags(
      renderToStaticMarkup(
        createElement(VaultDashboard, {
          config: daiConfig,
          vaultName: "DAI Vault",
          nowSeconds: BigInt(summary.asOf.time),
          summary: { status: "ready", data: summary, indexedBlock: summary.asOf.block },
          heartbeat: {
            status: "ready",
            data: {
              chainId: summary.chainId,
              vault: summary.vault,
              planId: summary.plan!.planId,
              planKind: summary.plan!.kind,
              settingsStatus: summary.plan!.settingsStatus,
              settingsInvalidCode: summary.plan!.settingsInvalidCode,
              settingsHash: summary.plan!.settings!.hash,
              indexedBlock: summary.asOf.block + 5,
              liveness: summary.plan!.liveness,
              reports: [],
              latestExecution: {
                grantId: "999",
                txHash: "0x123400000000000000000000000000000000000000000000000000000000abcd",
                block: summary.asOf.block + 5,
                blockTime: String(BigInt(summary.asOf.time) + 30n),
                tokenIn: daiAddress,
                tokenOut: wethAddress,
                amountIn: "50000000000000000000",
                amountOut: "20000000000000000",
                minAmountOut: "19000000000000000",
              },
            },
            verifiedReports: [],
            verifiedLiveness: summary.plan!.liveness,
          },
          history: { status: "ready", data: loadHistory("empty-all"), range: "all" },
          fills: { status: "idle" },
          activity: { status: "ready", items: [] },
          hireHref: `/permissions?vault=${summary.vault}`,
        }),
      ),
    );
    expect(buyText).toContain("Bought 0.02 WETH for 50 DAI");
    expect(buyText).not.toContain("Sold 50 DAI");
  });
});

describe("Live preview fixes L1, L2, L4, L5", () => {
  it("L1: renders checking, verified, failed, and unverified origin states without blocking the money header or claiming unverified data is verified", () => {
    const summary = loadSummary("trench-digger-take-profit");
    const baseProps = {
      config: hederaTestnetConfig,
      vaultName: "Treasury Vault",
      nowSeconds: BigInt(summary.asOf.time),
      summary: { status: "ready" as const, data: summary, indexedBlock: summary.asOf.block },
      heartbeat: { status: "ready" as const, verifiedReports: [], verifiedLiveness: null },
      history: { status: "not-available" as const, range: "7d" as const, onRetry: () => undefined },
      fills: { status: "idle" as const },
      activity: { status: "ready" as const, items: [] },
      onDeposit: () => undefined,
      withdrawHref: `/withdraw?vault=${summary.vault}`,
      onMoneyAction: () => undefined,
      hireHref: `/permissions?vault=${summary.vault}`,
    };

    const checkingHtml = renderToStaticMarkup(
      createElement(VaultDashboard, { ...baseProps, origin: { status: "checking" } }),
    );
    const checkingText = stripTags(checkingHtml);
    expect(checkingText).toContain("Worth today");
    expect(checkingText).toContain("Checking origin…");
    expect(checkingText).not.toContain("Origin verified");
    expect(checkingText).not.toContain("What can I do with my money right now?");
    expect(checkingHtml).not.toContain("/withdraw?vault=");
    expect(checkingHtml).not.toMatch(/<button[^>]*>[\s\S]*?Deposit[\s\S]*?<\/button>/);

    const unspecifiedHtml = renderToStaticMarkup(createElement(VaultDashboard, { ...baseProps }));
    const unspecifiedText = stripTags(unspecifiedHtml);
    expect(unspecifiedText).not.toContain("What can I do with my money right now?");
    expect(unspecifiedHtml).not.toContain("/withdraw?vault=");
    expect(unspecifiedHtml).not.toMatch(/<button[^>]*>[\s\S]*?Deposit[\s\S]*?<\/button>/);

    const verifiedHtml = renderToStaticMarkup(
      createElement(VaultDashboard, { ...baseProps, origin: { status: "verified" } }),
    );
    const verifiedText = stripTags(verifiedHtml);
    expect(verifiedText).toContain("Origin verified");
    expect(verifiedText).toContain("What can I do with my money right now?");
    expect(verifiedHtml).toContain("/withdraw?vault=");
    expect(verifiedHtml).toMatch(/<button[^>]*>[\s\S]*?Deposit[\s\S]*?<\/button>/);

    const failedHtml = renderToStaticMarkup(
      createElement(VaultDashboard, {
        ...baseProps,
        origin: { status: "error", message: "RPC timeout", onRetry: () => undefined },
      }),
    );
    const failedText = stripTags(failedHtml);
    expect(failedText).toContain("Origin check failed");
    expect(failedText).toContain("Owner actions stay off until origin verification succeeds.");
    expect(failedText).not.toContain("Origin verified");
    expect(failedText).not.toContain("What can I do with my money right now?");
    expect(failedHtml).not.toContain("/withdraw?vault=");
    expect(failedHtml).not.toMatch(/<button[^>]*>[\s\S]*?Deposit[\s\S]*?<\/button>/);

    const unverifiedHtml = renderToStaticMarkup(
      createElement(VaultDashboard, {
        ...baseProps,
        origin: {
          status: "unverified",
          reason: "No VaultCreated event found.",
          vault: summary.vault,
        },
      }),
    );
    const unverifiedText = stripTags(unverifiedHtml);
    expect(unverifiedText).toContain("Unverified vault");
    expect(unverifiedText).toContain("Not a Frog Farm vault from the configured factory.");
    expect(unverifiedText).not.toContain("Origin verified");
    expect(unverifiedText).not.toContain("What can I do with my money right now?");
    expect(unverifiedHtml).not.toContain("/withdraw?vault=");
    expect(unverifiedHtml).not.toMatch(/<button[^>]*>[\s\S]*?Deposit[\s\S]*?<\/button>/);

    // EndStateCard actions stay OFF during checking/error and render ONLY when verified.
    const sellOnlySummary = loadSummary("weathervane-sell-only");
    const checkingEndStateText = stripTags(
      renderToStaticMarkup(
        createElement(VaultDashboard, {
          ...baseProps,
          summary: { status: "ready", data: sellOnlySummary, indexedBlock: sellOnlySummary.asOf.block },
          origin: { status: "checking" },
        }),
      ),
    );
    expect(checkingEndStateText).toContain("Buying is stopped");
    expect(checkingEndStateText).not.toContain("Stop Weathervane");
    expect(checkingEndStateText).not.toContain("Take my money out");

    // HireWakeupScene uses neutral "Swapped" when execution side is unresolved.
    const swapWakeupText = stripTags(
      renderToStaticMarkup(
        createElement(HireWakeupScene, {
          config: hederaTestnetConfig,
          farmhand: "trench-digger",
          kind: "hosted",
          onChainConfirmed: true,
          settingsBound: true,
          latestExecution: {
            side: "swap",
            amountInLabel: "100 tUSDC",
            amountOutLabel: "0.002 tWBTC",
            txHash: "0x1111111111111111111111111111111111111111111111111111111111111111",
          },
          primary: { label: "Open vault", href: "/vault" },
        }),
      ),
    );
    expect(swapWakeupText).toContain("Swapped 100 tUSDC for 0.002 tWBTC");
    expect(swapWakeupText).not.toContain("Bought ");
    expect(swapWakeupText).not.toContain("Sold ");
  });

  it("L2: offers a Check again retry button on temporary /history 404 and hides it when indexer is not configured", () => {
    const summary = loadSummary("trench-digger-take-profit");
    const retryableText = stripTags(
      renderToStaticMarkup(
        createElement(VaultDashboard, {
          config: hederaTestnetConfig,
          vaultName: "Treasury Vault",
          nowSeconds: BigInt(summary.asOf.time),
          summary: { status: "ready", data: summary, indexedBlock: summary.asOf.block },
          heartbeat: { status: "ready", verifiedReports: [], verifiedLiveness: null },
          history: { status: "not-available", range: "7d", onRetry: () => undefined },
          fills: { status: "idle" },
          activity: { status: "ready", items: [] },
          hireHref: `/permissions?vault=${summary.vault}`,
        }),
      ),
    );
    expect(retryableText).toContain("Value chart is not available yet.");
    expect(retryableText).toContain("Check again");

    const unconfiguredText = stripTags(
      renderToStaticMarkup(
        createElement(VaultDashboard, {
          config: hederaTestnetConfig,
          vaultName: "Treasury Vault",
          nowSeconds: BigInt(summary.asOf.time),
          summary: { status: "ready", data: summary, indexedBlock: summary.asOf.block },
          heartbeat: { status: "ready", verifiedReports: [], verifiedLiveness: null },
          history: { status: "not-configured", range: "7d", onRetry: () => undefined },
          fills: { status: "idle" },
          activity: { status: "ready", items: [] },
          hireHref: `/permissions?vault=${summary.vault}`,
        }),
      ),
    );
    expect(unconfiguredText).toContain("Value chart is not available yet.");
    expect(unconfiguredText).not.toContain("Check again");
  });

  it("L4: renders BYO status pill 'Your own agent · Waiting for first check' ONCE across the dashboard while keeping Not run by Frog Farm", () => {
    const byoSummary = loadSummary("byo-starting");
    const html = renderToStaticMarkup(
      createElement(VaultDashboard, {
        config: hederaTestnetConfig,
        vaultName: "BYO Vault",
        nowSeconds: BigInt(byoSummary.asOf.time),
        summary: { status: "ready", data: byoSummary, indexedBlock: byoSummary.asOf.block },
        heartbeat: { status: "ready", verifiedReports: [], verifiedLiveness: null },
        history: { status: "ready", data: loadHistory("empty-all"), range: "all" },
        fills: { status: "idle" },
        activity: { status: "ready", items: [] },
        hireHref: `/permissions?vault=${byoSummary.vault}`,
      }),
    );
    const text = stripTags(html);
    expect(countOccurrences(text, "Your own agent · Waiting for first check")).toBe(1);
    expect(text).toContain("Not run by Frog Farm");
  });

  it("L5: words prior-plan house checks before a BYO switch plainly without showing '2 checks · paused' or 'Not verified yet'", () => {
    const everyKind = loadActivity("every-kind");
    const summary = loadSummary("byo-starting");
    const baseChecks = everyKind.items.find((item) => item.kind === "checks")!;
    const baseTrade = everyKind.items.find((item) => item.kind === "trade" && item.reports.length > 0)!;
    const baseHire = everyKind.items.find((item) => item.kind === "hire")!;
    expect(baseChecks.kind).toBe("checks");
    expect(baseTrade.kind).toBe("trade");
    expect(baseHire.kind).toBe("hire");

    const priorGrantId = "6";
    const byoGrantId = summary.plan!.grants[0].grantId;

    const items: ActivityPage["items"] = [
      {
        ...(baseTrade as Extract<ActivityPage["items"][number], { kind: "trade" }>),
        id: "byo-trade-1",
        grantId: byoGrantId,
        reports: [],
        block: 43930643,
        time: "1796408940",
      },
      {
        ...(baseHire as Extract<ActivityPage["items"][number], { kind: "hire" }>),
        id: "byo-hire-1",
        planKind: "byo",
        farmhand: null,
        settingsStatus: null,
        settingsInvalidCode: null,
        settingsHash: null,
        grants: [byoGrantId],
        replacedPlanId: "0x150d00000000000000000000000000000000000000000000000000000000cecc",
        block: 43930441,
        time: "1796408520",
      },
      {
        ...(baseChecks as Extract<ActivityPage["items"][number], { kind: "checks" }>),
        id: "house-checks-prior",
        grantId: priorGrantId,
        count: "2",
        state: "paused",
      },
      {
        ...(baseTrade as Extract<ActivityPage["items"][number], { kind: "trade" }>),
        id: "house-trade-prior",
        grantId: priorGrantId,
        block: 43930070,
        time: "1796407740",
      },
      {
        ...(baseHire as Extract<ActivityPage["items"][number], { kind: "hire" }>),
        id: "house-hire-prior",
        planKind: "hosted",
        farmhand: "trench-digger",
        settingsStatus: "verified",
        grants: [priorGrantId, "7"],
        replacedPlanId: null,
        block: 43930048,
        time: "1796407700",
      },
    ];

    const html = renderToStaticMarkup(
      createElement(VaultActivityFeed, {
        items,
        status: "ready",
        config: hederaTestnetConfig,
        activePlanGrantIds: new Set([byoGrantId]),
        currentPlanKind: "byo",
        signerLabel: "Your own agent",
      }),
    );
    const text = stripTags(html);

    expect(text).toContain("Checked 2 times, then you switched to your own agent.");
    expect(text).toContain("Previous plan");
    expect(text).not.toContain("2 checks · paused");
    expect(text).not.toContain("Not verified yet");
    expect(text).not.toContain("Signed by");
    expect(text).not.toContain("Matches your signed settings");
  });

  it("L6: uses 'Signed by your agent' consistently on both BYO check cards and BYO activity rows, never 'Signed by Your own agent'", async () => {
    const byoSummary = loadSummary("byo-starting");
    const byoHeartbeat = JSON.parse(
      readFileSync(path.join(EXAMPLES_DIR, "heartbeat.v1/valid/byo-quiet.json"), "utf8"),
    ) as { reports: ReportRecord[]; liveness: NonNullable<VaultSummary["plan"]>["liveness"] };
    const record = byoHeartbeat.reports[0];

    const { report, chainId, schemaVersion, payloadBase64, signature, authorization } = record;
    const request = { report, chainId, schemaVersion, payloadBase64, signature };
    const covered = { ...authorization, chainId, schemaVersion };
    const verifiedResult = await verifyReport(
      request,
      covered,
      {
        chainId,
        vault: report.vault,
        grantId: BigInt(report.grantId),
        operator: report.operator,
      },
      1796380100n,
      covered,
      async () => null,
    );
    expect(verifiedResult.status).toBe("verified");
    const verifiedEntry: HeartbeatReport = { record, result: verifiedResult };

    const byoChecksItem: Extract<ActivityPage["items"][number], { kind: "checks" }> = {
      id: "byo-checks-live",
      kind: "checks",
      grantId: report.grantId,
      from: report.issuedAt,
      to: report.issuedAt,
      count: "1",
      state: "waiting",
      reasonCode: "byo-waiting-signal",
      latest: record,
    };

    const html = renderToStaticMarkup(
      createElement(VaultDashboard, {
        config: hederaTestnetConfig,
        vaultName: "BYO Vault",
        nowSeconds: BigInt(byoSummary.asOf.time),
        summary: { status: "ready", data: byoSummary, indexedBlock: byoSummary.asOf.block },
        heartbeat: {
          status: "ready",
          verifiedReports: [verifiedEntry],
          verifiedLiveness: byoHeartbeat.liveness,
        },
        history: { status: "ready", data: loadHistory("empty-all"), range: "all" },
        fills: { status: "idle" },
        activity: { status: "ready", items: [byoChecksItem] },
        verifiedActivityReports: indexVerifiedReports([verifiedEntry]),
        hireHref: `/permissions?vault=${byoSummary.vault}`,
      }),
    );

    const text = stripTags(html);
    // Appears in BOTH the PlanStory/Heartbeat check card AND the VaultActivityFeed row with identical capitalization.
    expect(countOccurrences(text, "Signed by your agent")).toBeGreaterThanOrEqual(2);
    expect(text).not.toContain("Signed by Your own agent");
  });

  it("wires live tokenPricing not-priced state from VaultDashboard through PlanStory into TakeProfitBar", () => {
    const summary = loadSummary("trench-digger-take-profit");
    const unpricedSummary: VaultSummary = {
      ...summary,
      plan: summary.plan
        ? {
            ...summary.plan,
            assets: summary.plan.assets.map((asset) => ({
              ...asset,
              price: null,
              book: asset.book ? { ...asset.book, valueE8: null, upBps: null } : null,
            })),
          }
        : null,
    };
    const assetAddress = unpricedSummary.plan!.assets[0].asset.address.toLowerCase();
    const assetSymbol = unpricedSummary.plan!.assets[0].asset.symbol;

    const html = renderToStaticMarkup(
      createElement(VaultDashboard, {
        config: hederaTestnetConfig,
        vaultName: "Test Vault",
        nowSeconds: BigInt(unpricedSummary.asOf.time),
        summary: { status: "ready", data: unpricedSummary, indexedBlock: unpricedSummary.asOf.block },
        heartbeat: { status: "ready", verifiedReports: [], verifiedLiveness: null },
        history: { status: "ready", data: loadHistory("empty-all"), range: "all" },
        fills: { status: "idle" },
        activity: { status: "ready", items: [] },
        tokenPricing: new Map([[assetAddress, { kind: "not-priced" as const, reason: "no-feed" as const }]]),
        hireHref: `/permissions?vault=${unpricedSummary.vault}`,
      }),
    );

    const text = stripTags(html);
    expect(text).toContain("Take-profit goal");
    expect(text).toContain(`Not priced · ${assetSymbol}`);
    expect(text).not.toContain("Price unavailable right now");
  });
});

describe("Weathervane final-day exit in the vault detail panel", () => {
  const finalDay = "Final day rule: Sells back to cash 24 hours before the plan ends.";
  const render = (name: string) =>
    stripTags(renderToStaticMarkup(createElement(PlanResults, { summary: toSummaryV1(loadSummary(name)) })));

  it("shows the v3 final-day exit the owner chose", () => {
    expect(render("weathervane-v3-exit-before-expiry")).toContain(finalDay);
  });

  it("omits the line when the plan has no final-day exit", () => {
    expect(render("weathervane-sell-only")).not.toContain("Final day rule");
  });
});

describe("Cooldown routine pause header wiring in VaultDashboard", () => {
  it("shows calm Resting between buys and verified Next buy detail in VaultMoneyHeader and gates session-scoped payloads", () => {
    const base = loadSummary("trench-digger-take-profit");
    const grantId = base.plan!.grants[0].grantId;
    const cooldownSummary: VaultSummary = {
      ...base,
      plan: {
        ...base.plan!,
        state: "running",
        activity: "paused",
        latest: { grantId, sequence: "116", reasonCode: "cooldown" },
      },
    };
    const cooldownPayload = {
      schemaVersion: "2" as const,
      strategy: { name: "trench-digger", version: "2.0.0", rulebook: "trench-digger-2.0.0" },
      provider: { name: "rules" as const },
      settingsHash: base.plan!.settings!.hash as `0x${string}`,
      dryRun: false,
      state: "paused" as const,
      reasonCode: "cooldown",
      reasons: [
        {
          code: "cooldown",
          fields: [
            { key: "every", kind: "seconds" as const, value: "21600" },
            { key: "next", kind: "time" as const, value: "1796457371" },
          ],
        },
      ],
      watch: [],
      checkedAt: "1796447305",
      nextCheckAt: "1796447605",
      coalesce: { count: "39", sinceAt: "1796436072" },
      checks: [{ name: "cooldown", ok: false }],
    };
    const verifiedCooldownRow: HeartbeatReport = {
      record: {
        schemaVersion: "1",
        chainId: base.chainId,
        report: {
          vault: base.vault as `0x${string}`,
          grantId,
          operator: base.plan!.operator as `0x${string}`,
          reporter: "0xae5dfcc3b33adbad31835d0e357cf441fd82df08",
          sequence: "116",
          issuedAt: "1796447310",
          kind: "hold",
          payloadHash: "0xf29e70451829e11590a4b38193a511a1edfb346c01a817a7e3ed91aaaa791d8a",
        },
        signature: "0x01",
        payloadBase64: "",
        authorization: {
          authorization: {
            vault: base.vault as `0x${string}`,
            grantId,
            operator: base.plan!.operator as `0x${string}`,
            reporter: "0xae5dfcc3b33adbad31835d0e357cf441fd82df08",
            nonce: "1",
            expiresAt: "1799006009",
          },
          signature: "0x02",
        },
        receivedAt: 1796447310,
      },
      result: {
        status: "verified",
        verified: true,
        grantId,
        sequence: "116",
        reporter: "0xae5dfcc3b33adbad31835d0e357cf441fd82df08",
        operator: base.plan!.operator as `0x${string}`,
        payloadHash: "0xf29e70451829e11590a4b38193a511a1edfb346c01a817a7e3ed91aaaa791d8a",
        settingsHash: base.plan!.settings!.hash as `0x${string}`,
        eip712: {},
        proof: {},
        payload: { kind: "hold", value: cooldownPayload },
      },
    };

    const html = renderToStaticMarkup(
      createElement(VaultDashboard, {
        config: hederaTestnetConfig,
        vaultName: "Base Vault",
        nowSeconds: BigInt(cooldownSummary.asOf.time),
        summary: { status: "ready", data: cooldownSummary, indexedBlock: cooldownSummary.asOf.block },
        heartbeat: { status: "ready", verifiedReports: [], verifiedLiveness: null },
        verifiedActivityReports: indexVerifiedReports([verifiedCooldownRow]),
        history: { status: "ready", data: loadHistory("empty-all"), range: "all" },
        fills: { status: "idle" },
        activity: { status: "ready", items: [] },
        hireHref: `/permissions?vault=${cooldownSummary.vault}`,
      }),
    );
    const headerSlice = html.slice(0, html.indexOf("vault-dash-overview"));
    const overviewSlice = html.slice(html.indexOf("vault-dash-overview"));
    expect(headerSlice).toContain("Trench Digger · Resting between buys");
    expect(headerSlice).toContain("Next buy after 07:56 UTC");
    expect(headerSlice).not.toContain("Trench Digger · Paused");
    expect(overviewSlice).toContain("Resting between buys");
    expect(overviewSlice).toContain("Next buy after 07:56 UTC");
    expect(overviewSlice).not.toContain("Trading paused");

    // Authenticated activity payload for another address stays hidden in header too
    const wrongSessionHtml = renderToStaticMarkup(
      createElement(VaultDashboard, {
        config: hederaTestnetConfig,
        vaultName: "Base Vault",
        nowSeconds: BigInt(cooldownSummary.asOf.time),
        summary: { status: "ready", data: cooldownSummary, indexedBlock: cooldownSummary.asOf.block },
        heartbeat: { status: "ready", verifiedReports: [], verifiedLiveness: null },
        verifiedActivityReports: indexVerifiedReports([verifiedCooldownRow]),
        history: { status: "ready", data: loadHistory("empty-all"), range: "all" },
        fills: { status: "idle" },
        activity: {
          status: "ready",
          items: [],
          sessionAddress: "0x1111111111111111111111111111111111111111",
        },
        walletSession: { status: "signed-out" },
        hireHref: `/permissions?vault=${cooldownSummary.vault}`,
      }),
    );
    const wrongHeaderSlice = wrongSessionHtml.slice(0, wrongSessionHtml.indexOf("vault-dash-overview"));
    expect(wrongHeaderSlice).toContain("Trench Digger · Resting between buys");
    expect(wrongHeaderSlice).not.toContain("Next buy after 07:56 UTC");
    // The overview PlanStory gates the same session-scoped payload.
    const wrongOverviewStart = wrongSessionHtml.indexOf("vault-dash-overview");
    expect(wrongOverviewStart).toBeGreaterThan(0);
    const wrongOverviewSlice = wrongSessionHtml.slice(wrongOverviewStart);
    expect(wrongOverviewSlice).toContain("Resting between buys");
    expect(wrongOverviewSlice).not.toContain("Next buy after");

    // The selection carries the verified report's signed grant and vault.
    const selected = selectLatestVerifiedReport([verifiedCooldownRow], {
      grantIds: cooldownSummary.plan!.grants.map((grant) => grant.grantId),
      preferredGrantId: grantId,
    });
    expect(selected.grantId).toBe(grantId);
    expect(selected.vault).toBe(base.vault);

    const renderWith = (data: VaultSummary) => {
      const out = renderToStaticMarkup(
        createElement(VaultDashboard, {
          config: hederaTestnetConfig,
          vaultName: "Base Vault",
          nowSeconds: BigInt(data.asOf.time),
          summary: { status: "ready", data, indexedBlock: data.asOf.block },
          heartbeat: { status: "ready", verifiedReports: [], verifiedLiveness: null },
          verifiedActivityReports: indexVerifiedReports([verifiedCooldownRow]),
          history: { status: "ready", data: loadHistory("empty-all"), range: "all" },
          fills: { status: "idle" },
          activity: { status: "ready", items: [] },
          hireHref: `/permissions?vault=${data.vault}`,
        }),
      );
      const split = out.indexOf("vault-dash-overview");
      expect(split).toBeGreaterThan(0);
      return { header: out.slice(0, split), overview: out.slice(split) };
    };

    // Cross-grant: the plan's latest grant is another grant of the same plan, and only the
    // first grant has a verified cooldown report. No detail in the header or the overview.
    const otherGrantId = base.plan!.grants[1].grantId;
    expect(otherGrantId).not.toBe(grantId);
    const crossGrant = renderWith({
      ...cooldownSummary,
      plan: {
        ...cooldownSummary.plan!,
        latest: { grantId: otherGrantId, sequence: "117", reasonCode: "cooldown" },
      },
    });
    expect(crossGrant.header).toContain("Trench Digger · Resting between buys");
    expect(crossGrant.header).not.toContain("Next buy after");
    expect(crossGrant.overview).toContain("Resting between buys");
    expect(crossGrant.overview).not.toContain("Next buy after");

    // Null plan reason with a verified cooldown report: warning Paused in the header and the
    // PlanStory overview, no detail anywhere.
    const nullReason = renderWith({
      ...cooldownSummary,
      plan: { ...cooldownSummary.plan!, latest: null },
    });
    expect(nullReason.header).toContain("Trench Digger · Paused");
    expect(nullReason.header).toContain("badge-warning");
    expect(nullReason.header).not.toContain("Resting between buys");
    expect(nullReason.header).not.toContain("Next buy after");
    expect(nullReason.overview).toContain(">Paused<");
    expect(nullReason.overview).toContain("Trading paused");
    expect(nullReason.overview).not.toContain("Resting between buys");
    expect(nullReason.overview).not.toContain("Next buy after");

    // A cooldown `next` already in the past: no detail in the header or the overview.
    const pastNext = renderWith({
      ...cooldownSummary,
      asOf: { ...cooldownSummary.asOf, time: "1796460000" },
    });
    expect(pastNext.header).toContain("Trench Digger · Resting between buys");
    expect(pastNext.header).not.toContain("Next buy after");
    expect(pastNext.overview).toContain("Resting between buys");
    expect(pastNext.overview).not.toContain("Next buy after");
  });
});
