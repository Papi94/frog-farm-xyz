import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { hederaTestnetConfig } from "@/config/chains";
import { hashDomain, hashTypedData, type TypedData } from "viem";
import vectors from "../../../../../schemas/reports/vectors.json";
import { typedMessage } from "@/lib/reports/verify";
import { recordRequests, type ReportRow } from "@/lib/reports/stream";
import { PlanResults } from "@/components/money/PlanResults";
import { groupHeldRuns, holdSentence, proofTypedData, ReportProofDialog, reportAgentName } from "@/components/FarmhandReports";
import { MoneyTiles } from "@/components/money/MoneyTiles";
import { formatFarmhandName, formatUsdE6 } from "@/components/money/format";
import {
  describeOverlap,
  describePlanLimits,
  formatVsHoldingUsdE6,
  resolvePermissionOwner,
} from "@/components/money/planLimits";
import type { VaultSummaryV1 } from "@/components/money/types";
import { describeReportChecks } from "@/components/plan/catalogAdapter";
import { describeTradesSoFar } from "@/components/plan/PlanStory";
import type { HoldPayloadV2, DecisionPayloadV2 } from "@/components/plan/types";
import { chainHasUniswap, feedCadenceLine, widestPairSpreadBps } from "./VaultProtectionsPanel";

const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));

function loadSummary(name: string): VaultSummaryV1 {
  const file = path.join(REPO_ROOT, "schemas/examples/indexer/summary.v1/valid", `${name}.json`);
  return JSON.parse(readFileSync(file, "utf8")) as VaultSummaryV1;
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

const RAW_CODE = /\b(in-cash|cooldown|x-cooldown|snapshot-binding|grant-operator|trench-digger-2\.0\.0)\b/;

function hold(overrides: Partial<HoldPayloadV2>): HoldPayloadV2 {
  return {
    schemaVersion: "2",
    strategy: { name: "weathervane", version: "2.0.0", rulebook: "regime-switch-2.0.0" },
    provider: { name: "rules" },
    dryRun: false,
    state: "waiting",
    reasonCode: "in-cash",
    reasons: [
      {
        code: "in-cash",
        fields: [
          { key: "stable", kind: "symbol", value: "tUSDC" },
          { key: "days", kind: "count", value: "50" },
          { key: "asset", kind: "symbol", value: "tWBTC" },
        ],
      },
    ],
    watch: [],
    checkedAt: "1796452101",
    nextCheckAt: "1796452401",
    coalesce: { count: "136", sinceAt: "1796411199" },
    checks: [{ name: "in-cash", ok: false }],
    ...overrides,
  };
}

describe("checks before trading (V1)", () => {
  it("reads a Weathervane in-cash hold as a calm holding state, never 0 of 1 passed or a raw code", () => {
    const described = describeReportChecks(hold({}), "weathervane");
    expect(described.summary).toBe("Holding · no trade needed");
    expect(described.tone).toBe("calm");
    expect(described.items).toEqual([
      { state: "waiting", text: "Stayed in tUSDC. The 50-day trend for tWBTC is off, so Weathervane waits in cash." },
    ]);
    expect(JSON.stringify(described)).not.toMatch(RAW_CODE);
    expect(JSON.stringify(described)).not.toContain("0 of 1");
  });

  it("reads a Trench Digger cooldown as waiting with the real interval from the signed report", () => {
    const report = hold({
      strategy: { name: "trench-digger", version: "2.0.0", rulebook: "trench-digger-2.0.0" },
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
      checks: [{ name: "cooldown", ok: false }],
    });
    const described = describeReportChecks(report, "trench-digger");
    expect(described.summary).toBe("Waiting · last buy was under 6 hours ago");
    expect(described.items[0].state).toBe("waiting");
    expect(described.items[0].text).toContain("The last buy was less than 6 hours ago.");
    expect(JSON.stringify(described)).not.toMatch(RAW_CODE);
  });

  it("names every passing runner check in plain words and counts them", () => {
    const decision = {
      ...hold({}),
      state: "buying",
      checks: [
        { name: "snapshot-binding", ok: true },
        { name: "grant-operator", ok: true },
        { name: "some-new-check", ok: true },
      ],
    } as unknown as DecisionPayloadV2;
    const described = describeReportChecks(decision, "weathervane");
    expect(described.summary).toBe("All 3 checks passed");
    expect(described.items.map((item) => item.text)).toEqual([
      "Vault data matches the chain",
      "Limits name this agent",
      "A check before trading",
    ]);
  });

  it("says held only when a check outside the report's own reason stopped the trade", () => {
    const report = hold({ checks: [{ name: "token-spread", ok: false }, { name: "grant-exists", ok: true }] });
    const described = describeReportChecks(report, "weathervane");
    expect(described.summary).toBe("Held · 1 of 2 checks did not pass");
    expect(described.tone).toBe("held");
    expect(described.items[0]).toEqual({ state: "failed", text: "Spread above the default" });
  });
});

describe("one result per vault (V2)", () => {
  it("states the holding comparison as better or worse with the exact amount", () => {
    expect(formatVsHoldingUsdE6("12442942", formatUsdE6)).toBe("$12.44 better");
    expect(formatVsHoldingUsdE6("-774170", formatUsdE6)).toBe("$0.77 worse");
    expect(formatVsHoldingUsdE6("0", formatUsdE6)).toBe("the same");
  });

  it("counts the plan's own trades by side instead of a bare fill count", () => {
    expect(describeTradesSoFar({ fills: 2, bought: "0", sold: "250000" })).toBe("2 sells so far");
    expect(describeTradesSoFar({ fills: 1, bought: "43174", sold: "0" })).toBe("1 buy so far");
    expect(describeTradesSoFar({ fills: 3, bought: "1", sold: "1" })).toBe("3 trades so far");
    expect(describeTradesSoFar({ fills: 0, bought: "0", sold: "0" })).toBeUndefined();
  });
});

describe("limits at the top of the vault page", () => {
  it("builds the header line from the live signed limits in exact units, in the final wording pattern", () => {
    const summary = loadSummary("trench-digger-take-profit");
    const limits = describePlanLimits(summary, undefined, "Trench Digger");
    expect(limits).not.toBeNull();
    expect(limits!.headline).toBe(
      "Trench Digger can spend up to 50 tUSDC per trade and 200 in total, and sell up to 0.003223 tWBTC per trade and 0.003223 in total, until Jan 3. It cannot withdraw.",
    );
    expect(limits!.detail).toBe(
      "Up to 2 trades every 6 hours. It also cannot change its limits. Its limits cover only tUSDC and tWBTC.",
    );
    expect(limits!.used).toBe("150.00 tUSDC of 200.00 tUSDC · 0 tWBTC of 0.003223 tWBTC");
    expect(limits!.grants[0]).toContain("Grant #7 · buy · tUSDC to tWBTC · maxAmountPerTrade 50000000");
  });

  it("shows no limits row once every grant has ended", () => {
    const summary = loadSummary("trench-digger-take-profit");
    expect(describePlanLimits(summary, "1900000000")).toBeNull();
  });

  it("renders the limits row, linked vault address, and labelled feed with its age and heartbeat in MoneyTiles", () => {
    const summary = loadSummary("trench-digger-take-profit");
    const wbtc = summary.money.byToken.find((token) => token.symbol === "tWBTC")!;
    const html = renderToStaticMarkup(
      createElement(MoneyTiles, {
        summary,
        explorerBaseUrl: "https://hashscan.io/testnet",
        feeds: [{ token: wbtc.token, address: "0x058fE79CB5775d4b167920Ca6036B824805A9ABd", description: "Chainlink BTC / USD · testnet", heartbeatSeconds: 86_400 }],
      }),
    );
    const text = stripTags(html);
    expect(text).toContain("Trench Digger can spend up to 50 tUSDC per trade and 200 in total");
    expect(text).toContain("It cannot withdraw.");
    const withActions = stripTags(
      renderToStaticMarkup(createElement(MoneyTiles, { summary, depositHref: "/vault#deposit", withdrawHref: "/withdraw" })),
    );
    expect(withActions).toContain("Only you can withdraw");
    expect(withActions).not.toContain("Owner keys only");
    expect(html).toContain(`href="https://hashscan.io/testnet/address/${summary.vault}"`);
    expect(html).toContain('href="https://hashscan.io/testnet/address/0x058fE79CB5775d4b167920Ca6036B824805A9ABd"');
    expect(text).toContain("Chainlink BTC / USD testnet feed · tWBTC $52,976.10 · updated");
    expect(text).toContain("updates at least every 24 hours");
    expect(text).toContain("Contract details");
  });
});

describe("overlap and permission names (V6, VP1)", () => {
  const summary = {
    plan: { planId: "0xaa", farmhand: "trench-digger", kind: "hosted", settingsStatus: "verified", grants: [{ grantId: "5", role: "buy" }] },
    overlap: {
      plans: [
        { planId: "0xaa", kind: "hosted", farmhand: "trench-digger", settingsStatus: "verified", operator: "0x1", grants: ["5"] },
        { planId: "0xbb", kind: "hosted", farmhand: null, settingsStatus: "missing", operator: "0x1", grants: ["1", "2"] },
      ],
    },
  } as unknown as VaultSummaryV1;

  it("names the older plan and the one that keeps trading", () => {
    expect(describeOverlap(summary, formatFarmhandName)).toEqual({
      text: "An older Farmhand still has live limits on this vault. Stop it so only Trench Digger can trade.",
      button: "Stop the older agent",
    });
  });

  it("names the agent behind each permission without an address", () => {
    expect(resolvePermissionOwner(5n, "0x1", summary, formatFarmhandName)).toEqual({ name: "Trench Digger", role: "buy" });
    // Grants of an earlier plan are named as such, not just "Farmhand".
    expect(resolvePermissionOwner(1n, "0x1", summary, formatFarmhandName)).toEqual({ name: "Earlier Farmhand plan" });
    expect(resolvePermissionOwner(9n, "0x9", null, formatFarmhandName, "0x9")).toEqual({ name: "Earlier Farmhand plan" });
    expect(resolvePermissionOwner(9n, "0x8", null, formatFarmhandName, "0x9")).toEqual({ name: "Agent" });
  });
});

describe("protections price check (P1, P2)", () => {
  it("states the pair figure as the sum of the two widest token spreads", () => {
    expect(widestPairSpreadBps([{ chainlinkEnabled: true, maxSpreadPct: "1" }, { chainlinkEnabled: true, maxSpreadPct: "1" }])).toBe(200);
    expect(widestPairSpreadBps([{ chainlinkEnabled: true, maxSpreadPct: "1" }, { chainlinkEnabled: false, maxSpreadPct: "1" }])).toBeUndefined();
  });

  it("knows Hedera has no Uniswap route and words the feed heartbeat", () => {
    expect(chainHasUniswap(hederaTestnetConfig)).toBe(false);
    expect(chainHasUniswap({ adapters: [{ ...hederaTestnetConfig.adapters[0], kind: "uniswap-v3" }] })).toBe(true);
    expect(feedCadenceLine(86_400)).toBe("This feed updates at least once a day.");
    expect(feedCadenceLine(3_600)).toBe("This feed updates at least every 1 hour.");
  });
});

function holdRow(sequence: number, issuedAt: number, reasonCode = "cooldown", strategy = "trench-digger"): ReportRow {
  return {
    record: { report: { sequence: String(sequence), issuedAt: String(issuedAt) }, signature: `0x${sequence}` },
    result: {
      status: "verified",
      payload: {
        kind: "hold",
        value: { schemaVersion: "2", strategy: { name: strategy }, provider: { name: "rules" }, state: "paused", reasonCode, summary: "s" },
      },
    },
  } as unknown as ReportRow;
}

describe("activity held runs (A1, A2)", () => {
  it("collapses back-to-back identical holds into one run and keeps other rows separate", () => {
    const rows = [holdRow(130, 1796451511), holdRow(129, 1796451210), holdRow(128, 1796450910), holdRow(127, 1796450610, "max-buys")];
    const items = groupHeldRuns(rows);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: "held-run", agent: "Trench Digger", since: "1796450910" });
    expect(items[0].kind === "held-run" && items[0].rows.map((row) => row.record!.report.sequence)).toEqual(["130", "129", "128"]);
    expect(items[1]).toMatchObject({ kind: "single" });
  });

  it("names the agent from the signed strategy, never the word operator", () => {
    expect(reportAgentName(holdRow(1, 1))).toBe("Trench Digger");
    expect(reportAgentName(holdRow(1, 1, "in-cash", "weathervane"))).toBe("Weathervane");
  });

  it("puts vault activity with the trades before the signed reports", () => {
    const source = readFileSync(path.join(REPO_ROOT, "apps/web/src/components/ActivityList.tsx"), "utf8");
    expect(source.indexOf("Vault activity")).toBeGreaterThan(-1);
    expect(source.indexOf("<FarmhandReports")).toBeGreaterThan(source.indexOf("Vault activity"));
  });
});

describe("activity row copy (A5)", () => {
  it("states the executed trade's price check minimum without operator or grant jargon", async () => {
    const { describeActivity } = await import("@/lib/activityText");
    const text = describeActivity(
      {
        kind: "Executed",
        args: {
          grantId: 2n,
          operator: "0x8959ece1cc5b6b330598141d82258e96c45fd05b",
          tokenIn: "0x0000000000000000000000000000000000000001",
          tokenOut: "0x0000000000000000000000000000000000000002",
          amountIn: 51725n,
          amountOut: 25285365n,
          minAmountOut: 24904180n,
        },
      } as unknown as Parameters<typeof describeActivity>[0],
      (token) => (token.endsWith("1") ? { symbol: "tWBTC", decimals: 8 } : { symbol: "tUSDC", decimals: 6 }) as never,
    );
    // The on-chain minAmountOut is not always the price-check floor, so it is labelled as what it is.
    expect(text.summary).toBe("Minimum received 24.90418 tUSDC · grant #2");
    expect(text.summary).not.toMatch(/operator|Grant|enforced|Price check/);
  });
});


describe("review r1 fixes", () => {
  it("never prints the raw latest reason code in Contract details", () => {
    const summary = loadSummary("trench-digger-take-profit");
    const code = summary.plan!.latest!.reasonCode;
    const html = renderToStaticMarkup(createElement(MoneyTiles, { summary, explorerBaseUrl: "https://hashscan.io/testnet" }));
    expect(html).not.toContain(code);
    expect(stripTags(html)).toContain(`Latest signed report #${summary.plan!.latest!.sequence}`);
  });

  it("renders hold rows only from the catalog", () => {
    expect(holdSentence({ schemaVersion: "2", reasonCode: "cooldown", summary: "The last buy was less than 6 hours ago." })).toBe(
      "The last buy was less than 6 hours ago.",
    );
    expect(holdSentence({ schemaVersion: "1", reasonCode: "market-hours", summary: "agent free text" })).toBe(
      "Held. A check before trading did not pass: outside market hours.",
    );
    expect(holdSentence({ schemaVersion: "1", reasonCode: "provider-hold" })).toBe("Held for a reason this version does not describe yet.");
  });

  it("labels the holding comparison as the vault's and notes other plans on an overlap vault", () => {
    const base = loadSummary("weathervane-sell-only");
    const withOverlap: VaultSummaryV1 = {
      ...base,
      overlap: {
        plans: [
          { planId: base.plan!.planId, kind: "hosted", farmhand: "weathervane", settingsStatus: "verified", operator: "0x1", grants: ["1"] },
          { planId: "0xbb", kind: "hosted", farmhand: null, settingsStatus: "missing", operator: "0x1", grants: ["9"] },
        ],
      },
    };
    const single = stripTags(renderToStaticMarkup(createElement(PlanResults, { summary: base })));
    const both = stripTags(renderToStaticMarkup(createElement(PlanResults, { summary: withOverlap })));
    expect(single).toContain("YOUR VAULT VS JUST HOLDING");
    expect(single).not.toContain("Includes every plan on this vault");
    expect(both).toContain("YOUR VAULT VS JUST HOLDING");
    expect(both).toContain("Includes every plan on this vault");
    expect(both).not.toMatch(/JUST HOLDING · \d+ TRADES/);
  });

  it("shows the EIP-712 domains and primary types the verifier checks, matching the signed vectors", () => {
    const reportVector = vectors.reportsV2[0];
    const authVector = vectors.authorizations[0];
    const record = {
      ...reportVector.request,
      authorization: { authorization: authVector.request.authorization, signature: authVector.request.signature },
      receivedAt: 1,
    } as unknown as NonNullable<ReportRow["record"]>;

    const typed = proofTypedData(record);
    expect(typed.authorization).toEqual({ domain: authVector.typedData.domain, primaryType: "ReporterAuthorization" });
    expect(typed.report).toEqual({ domain: reportVector.typedData.domain, primaryType: "FarmhandReport" });

    // The rebuilt typed data hashes to the vectors' digests and domain separators, so the dialog shows what was signed.
    const { request, coveredBy } = recordRequests(record);
    const auth = typedMessage(coveredBy);
    const report = typedMessage(request);
    expect(hashTypedData(auth)).toBe(authVector.digest);
    expect(hashTypedData(report)).toBe(reportVector.digest);
    expect(hashDomain({ domain: auth.domain, types: auth.types as TypedData })).toBe(vectors.domainSeparators.ReporterAuthorization);
    expect(hashDomain({ domain: report.domain, types: report.types as TypedData })).toBe(vectors.domainSeparators.FarmhandReport);

    const html = renderToStaticMarkup(
      createElement(ReportProofDialog, {
        row: { record, result: { status: "verified", proof: {}, payload: { kind: "hold", value: {} } } } as unknown as ReportRow,
        onClose: () => {},
      }),
    );
    const text = stripTags(html);
    expect(text).toContain(
      `Frog Farm Reporter Authorization · version 1 · chainId ${authVector.typedData.domain.chainId} · verifyingContract ${authVector.typedData.domain.verifyingContract}`,
    );
    expect(text).toContain(`Frog Farm Report · version 1 · chainId ${reportVector.typedData.domain.chainId}`);
    expect(text).toContain("ReporterAuthorization");
    expect(text).toContain("FarmhandReport");
  });
});

describe("vault design pass (B3, B4, B6, QA #2, #3, #7)", () => {
  it("names which token's price is oldest and keeps one Worth today", () => {
    const summary = loadSummary("trench-digger-take-profit");
    const oldest = summary.money.byToken[0];
    const withOldest: VaultSummaryV1 = {
      ...summary,
      money: { ...summary.money, pricing: { ...summary.money.pricing, oldestPriceAt: oldest.priceUpdatedAt } },
    };
    const text = stripTags(renderToStaticMarkup(createElement(MoneyTiles, { summary: withOldest })));
    expect(text).toContain(`${oldest.symbol} price from`);
    expect(text).not.toContain("Oldest price");
    expect(text.split("WORTH TODAY").length - 1).toBe(0);
  });

  it("shows a non-owner the vault view only, with no owner buttons", () => {
    const summary = loadSummary("trench-digger-take-profit");
    const html = renderToStaticMarkup(
      createElement(MoneyTiles, { summary, depositHref: "/vault#deposit", withdrawHref: "/withdraw", viewerIsOwner: false }),
    );
    const text = stripTags(html);
    expect(text).toContain("VAULT · VIEW ONLY");
    expect(text).toContain("Only its owner can withdraw");
    expect(text).not.toContain("YOUR VAULT");
    expect(text).not.toMatch(/\bDeposit\b/);
    expect(text).not.toMatch(/\bWithdraw\b/);
  });

  it("keeps Deposit gold only on an empty vault", () => {
    const summary = loadSummary("trench-digger-take-profit");
    const funded = renderToStaticMarkup(createElement(MoneyTiles, { summary, depositHref: "/d" }));
    expect(funded).toContain('class="game-btn game-btn-wood game-btn-sm" href="/d"');
    const empty: VaultSummaryV1 = {
      ...summary,
      money: { ...summary.money, byToken: summary.money.byToken.map((token) => ({ ...token, balanceNowRaw: "0" })) },
    };
    const emptyHtml = renderToStaticMarkup(createElement(MoneyTiles, { summary: empty, depositHref: "/d" }));
    expect(emptyHtml).toContain('class="game-btn game-btn-gold game-btn-sm" href="/d"');
  });

  it("does not claim the agent is the only one when other limits are live", () => {
    const base = loadSummary("trench-digger-take-profit");
    const withOthers: VaultSummaryV1 = {
      ...base,
      overlap: {
        plans: [
          { planId: base.plan!.planId, kind: "hosted", farmhand: "trench-digger", settingsStatus: "verified", operator: "0x1", grants: ["7", "8"] },
          { planId: "0xbb", kind: "hosted", farmhand: null, settingsStatus: "missing", operator: "0x1", grants: ["1", "2"] },
        ],
      },
    };
    const text = stripTags(renderToStaticMarkup(createElement(MoneyTiles, { summary: withOthers })));
    expect(text).toContain("2 more active limits on this vault, from an earlier Farmhand plan.");
    expect(text).toContain("Its limits cover only tUSDC and tWBTC.");
    expect(text).not.toContain("or trade any token except");
  });

  it("shortens hashes in Contract details with a copy control", () => {
    const summary = loadSummary("trench-digger-take-profit");
    const html = renderToStaticMarkup(createElement(MoneyTiles, { summary }));
    const hash = summary.plan!.settings!.hash;
    expect(html).toContain(`aria-label="Copy ${hash}"`);
    expect(stripTags(html)).not.toContain(hash);
  });
});

describe("one gold action per tab (B3, B5)", () => {
  it("keeps a running plan's withdrawal in wood and destructive actions in the game danger style", async () => {
    const { actionButtonClass } = await import("@/components/money/MoneyActions");
    expect(actionButtonClass("primary", "withdraw-asset", true)).toBe("game-btn game-btn-wood game-btn-sm game-btn-block");
    expect(actionButtonClass("primary", "withdraw-asset", false)).toBe("game-btn game-btn-gold game-btn-sm game-btn-block");
    expect(actionButtonClass("primary", "deposit", true)).toBe("game-btn game-btn-gold game-btn-sm game-btn-block");
    expect(actionButtonClass("danger", "stop-plan", true)).toBe("game-btn game-btn-danger game-btn-sm game-btn-block");
  });
});

describe("other live limits from chain reads (QA #2)", () => {
  it("counts active grants outside the plan and names their plan", async () => {
    const { describeOtherChainLimits } = await import("@/screens/VaultScreen");
    const grant = (id: bigint, operator: string, revoked = false) =>
      ({ id, operator, revoked, expiry: 2_000_000_000n, totalBudget: 1n, spent: 0n }) as never;
    const summary = {
      plan: { farmhand: "trench-digger", kind: "hosted", settingsStatus: "verified", grants: [{ grantId: "5", role: "buy" }] },
      overlap: null,
    } as never;
    const state = { nowSeconds: 1_900_000_000n, grants: [grant(5n, "0x1"), grant(1n, "0x1"), grant(2n, "0x1"), grant(3n, "0x1", true)] };
    expect(describeOtherChainLimits(state as never, summary, "0x1")).toBe(
      "2 more active limits on this vault, from an earlier Farmhand plan.",
    );
    expect(describeOtherChainLimits({ ...state, grants: [grant(5n, "0x1")] } as never, summary, "0x1")).toBeNull();
  });
});
