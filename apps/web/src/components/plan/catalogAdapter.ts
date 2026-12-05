import catalogData from "../../../../../schemas/reports/catalog.json";
import { formatTokenAmount } from "@/lib/format";
import type {
  PlanEndReason,
  PlanKind,
  PlanLiveness,
  PlanSettingsStatus,
  PlanState,
  ReportField,
  ReportFieldKind,
  ReportPayloadV2,
  ReportReason,
} from "./types";

/**
 * Thin catalog render adapter over schemas/reports/catalog.json.
 * Every sentence shown in U2 living-plan components flows through this module.
 *
 * TODO(C2): swap this thin adapter to `@/lib/reports/catalog` once Codex's C2 PR lands.
 */

interface CatalogFieldSpec {
  key: string;
  kind: ReportFieldKind;
}

interface CatalogEntry {
  group: string;
  template: string;
  fields: readonly CatalogFieldSpec[];
}

interface CatalogJson {
  schemaVersion: string;
  source: string;
  names: Record<string, string>;
  fallback: { template: string };
  custom: { template: string };
  shared: Record<string, CatalogEntry>;
  strategies: Record<string, Record<string, CatalogEntry>>;
  plan: Record<string, CatalogEntry>;
}

const catalog = catalogData as unknown as CatalogJson;

const UTC_DAY_FMT = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

const UTC_SHORT_DAY_FMT = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

/** Formats integer basis points (100 bps = 1%) cleanly without trailing zero noise. */
export function formatBpsPercent(bpsRaw: string | number | bigint): string {
  const n = typeof bpsRaw === "bigint" ? bpsRaw : BigInt(String(bpsRaw));
  const negative = n < 0n;
  const abs = negative ? -n : n;
  const whole = abs / 100n;
  const frac = abs % 100n;
  const sign = negative ? "-" : "";
  if (frac === 0n) return `${sign}${whole.toString()}%`;
  const fracStr = frac.toString().padStart(2, "0").replace(/0+$/, "");
  return `${sign}${whole.toString()}.${fracStr}%`;
}

/** Formats an 8-decimal USD integer string (price-e8) using exact bigint math, e.g. "$52,976.10". */
export function formatPriceE8(priceE8Raw: string | bigint): string {
  const n = typeof priceE8Raw === "bigint" ? priceE8Raw : BigInt(priceE8Raw);
  const negative = n < 0n;
  const abs = negative ? -n : n;
  // Round to nearest cent (10^6 units of e8) using half-up integer rounding.
  const cents = (abs + 500_000n) / 1_000_000n;
  const dollars = cents / 100n;
  const remCents = cents % 100n;
  const groupedDollars = dollars.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const sign = negative ? "-" : "";
  return `${sign}$${groupedDollars}.${remCents.toString().padStart(2, "0")}`;
}

/** Formats unix seconds as "HH:MM UTC" (PLAN §2.8). */
export function formatUtcClock(unixSeconds: string | bigint | number): string {
  const sec = Number(unixSeconds);
  if (!Number.isFinite(sec) || sec <= 0) return "unknown time";
  const d = new Date(sec * 1000);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm} UTC`;
}

const UTC_WEEKDAY_DAY_FMT = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

/** Formats unix seconds as "Wed Dec 9, 15:00 UTC" for a scheduled moment a reader needs to place on a calendar. */
export function formatUtcWeekdayClock(unixSeconds: string | bigint | number): string {
  const sec = Number(unixSeconds);
  if (!Number.isFinite(sec) || sec <= 0) return "unknown time";
  const parts = UTC_WEEKDAY_DAY_FMT.formatToParts(new Date(sec * 1000));
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("weekday")} ${part("month")} ${part("day")}, ${formatUtcClock(sec)}`;
}

/** Codes whose time fields name a scheduled day, so they render with the weekday and date, not only the clock. */
const DATED_TIME_CODES = new Set(["watch-news"]);

/** Formats unix seconds as "Jan 3, 2027" or short "Jan 3". */
export function formatUtcDay(unixSeconds: string | bigint | number, includeYear = true): string {
  const sec = Number(unixSeconds);
  if (!Number.isFinite(sec) || sec <= 0) return "unknown date";
  return (includeYear ? UTC_DAY_FMT : UTC_SHORT_DAY_FMT).format(new Date(sec * 1000));
}

/** Formats a duration in seconds in plain words ("6 hours", "1 hour 30 minutes"). */
export function formatSecondsDuration(secondsRaw: string | number | bigint): string {
  const total = Number(secondsRaw);
  if (!Number.isFinite(total) || total < 0) return "0 seconds";
  if (total === 0) return "0 seconds";
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = Math.floor(total % 60);
  const parts: string[] = [];
  if (days > 0) parts.push(`${days} ${days === 1 ? "day" : "days"}`);
  if (hours > 0) parts.push(`${hours} ${hours === 1 ? "hour" : "hours"}`);
  if (minutes > 0) parts.push(`${minutes} ${minutes === 1 ? "minute" : "minutes"}`);
  if (parts.length === 0 && seconds > 0) parts.push(`${seconds} ${seconds === 1 ? "second" : "seconds"}`);
  return parts.join(" ");
}

/** Formats one typed sdk.Field / report v2 field value cleanly. */
export function formatCatalogField(field: ReportField): string {
  switch (field.kind) {
    case "bps":
    case "prob":
      return formatBpsPercent(field.value);
    case "price-e8":
      return formatPriceE8(field.value);
    case "amount": {
      if (field.decimals === undefined || !field.symbol) return field.value;
      return `${formatTokenAmount(BigInt(field.value), field.decimals)} ${field.symbol}`;
    }
    case "time":
      return field.key === "endsAt" ? formatUtcDay(field.value) : formatUtcClock(field.value);
    case "seconds":
      return formatSecondsDuration(field.value);
    case "name":
      return catalog.names[field.value] ?? field.value;
    case "count":
    case "symbol":
      return field.value;
  }
}

/** True when a hosted plan's settings are missing or failed verification (so no Farmhand name is verified). */
export function isHostedSettingsUnverified(
  kind: PlanKind,
  settingsStatus?: PlanSettingsStatus | null,
): settingsStatus is "missing" | "invalid" {
  return kind === "hosted" && (settingsStatus === "missing" || settingsStatus === "invalid");
}

/**
 * Resolves a verified Farmhand slug through catalog.names.
 * Never returns a Farmhand name for BYO plans or for hosted plans with missing/invalid settings.
 */
export function catalogDisplayName(
  slug: string | null | undefined,
  kind: PlanKind = "hosted",
  settingsStatus?: PlanSettingsStatus | null,
): string {
  if (kind === "byo") return "Your own agent";
  if (isHostedSettingsUnverified(kind, settingsStatus) || !slug) return "Farmhand";
  return catalog.names[slug] ?? "Farmhand";
}

/**
 * Resolves the signer phrase used after "Signed by ..." in ProofPill across check cards and activity rows.
 * Uses lowercase "your agent" for BYO plans (matching schemas/reports/catalog.json) and catalog.names for
 * verified hosted Farmhands so check cards and activity rows share one capitalization.
 */
export function proofSignerLabel(
  slug: string | null | undefined,
  kind: PlanKind = "hosted",
  settingsStatus?: PlanSettingsStatus | null,
): string {
  if (kind === "byo") return "your agent";
  if (isHostedSettingsUnverified(kind, settingsStatus) || !slug) return "your Farmhand";
  return catalog.names[slug] ?? "your Farmhand";
}

function lookupCatalogEntry(code: string, strategy?: string | null): CatalogEntry | undefined {
  if (strategy && catalog.strategies[strategy]?.[code]) {
    return catalog.strategies[strategy][code];
  }
  if (catalog.shared[code]) return catalog.shared[code];
  if (catalog.plan[code]) return catalog.plan[code];
  return undefined;
}

/**
 * Renders one typed reason or watch entry through schemas/reports/catalog.json.
 * - `x-*` custom codes render `catalog.custom.template` (never free text).
 * - Unknown standard codes, missing template fields, or mismatched field kinds return `catalog.fallback.template`.
 */
export function renderCatalogReason(reason: ReportReason, strategy?: string | null): string {
  if (reason.code.startsWith("x-")) {
    return catalog.custom.template.replaceAll("{code}", reason.code);
  }

  const entry = lookupCatalogEntry(reason.code, strategy);
  if (!entry) return catalog.fallback.template;

  const byKey = new Map<string, ReportField>();
  for (const field of reason.fields) {
    if (!byKey.has(field.key)) byKey.set(field.key, field);
  }

  let rendered = entry.template;
  for (const spec of entry.fields) {
    const field = byKey.get(spec.key);
    if (!field || field.kind !== spec.kind) {
      return catalog.fallback.template;
    }
    try {
      const text =
        field.kind === "time" && DATED_TIME_CODES.has(reason.code)
          ? formatUtcWeekdayClock(field.value)
          : formatCatalogField(field);
      rendered = rendered.replaceAll(`{${spec.key}}`, text);
    } catch {
      return catalog.fallback.template;
    }
  }

  return rendered;
}

/** Renders one plan-level catalog code (e.g. plan-starting, plan-sell-only, plan-ended-took-profit). */
export function renderPlanCatalogLine(code: string, fields: readonly ReportField[] = []): string {
  return renderCatalogReason({ code, fields }, null);
}

/** Renders the canonical catalog sentence for hosted plans whose settings are missing or invalid. */
export function renderHostedSettingsLine(settingsStatus: "missing" | "invalid"): string {
  return renderPlanCatalogLine(settingsStatus === "missing" ? "settings-missing" : "settings-invalid");
}

/** Renders the canonical catalog sentence when a plan is parked without a latest report. */
export function renderPlanParkedLine(
  farmhand: string | null | undefined,
  kind: PlanKind,
  settingsStatus?: PlanSettingsStatus | null,
): string {
  const farmhandValue = isHostedSettingsUnverified(kind, settingsStatus)
    ? catalogDisplayName(null, kind, settingsStatus)
    : farmhand ?? catalogDisplayName(null, kind, settingsStatus);
  return renderPlanCatalogLine("plan-parked", [
    { key: "farmhand", kind: "name", value: farmhandValue },
  ]);
}

const PLAN_END_REASON_CODE: Record<Exclude<PlanEndReason, null>, string> = {
  stopped: "plan-ended-stopped",
  "took-profit": "plan-ended-took-profit",
  "budget-used": "plan-ended-budget-used",
  "ended-on-date": "plan-ended-on-date",
};

export interface PlanExitSummaryInput {
  kind: PlanKind;
  farmhand: string | null;
  settingsStatus?: PlanSettingsStatus | null;
  settings: {
    exit?:
      | { mode: "hold" }
      | {
          mode: "takeProfit";
          upPct: number;
          sellSharePct: 25 | 50 | 100;
          after: "stop" | "repeat";
        };
    onPark?: "hold" | "exit-to-cash";
  } | null;
  state: PlanState;
  endReason: PlanEndReason;
  endsAt: string | null;
  assets: readonly {
    asset: { symbol: string };
    stable: { symbol: string };
  }[];
}

/**
 * Renders PlanPath's "How it ends" sentence strictly through schemas/reports/catalog.json:
 * - Finished plans -> plan-ended-{stopped,took-profit,budget-used,on-date}
 * - Take profit -> plan-exit-take-profit / plan-exit-take-profit-repeat
 * - Weathervane onPark -> plan-exit-on-park-cash / plan-exit-on-park-hold
 * - End date -> plan-exit-on-date
 * - Open-ended -> plan-exit-until-stopped
 */
export function renderPlanHowItEndsLine(plan: PlanExitSummaryInput): string {
  const unverified = isHostedSettingsUnverified(plan.kind, plan.settingsStatus);
  const farmhandValue = unverified
    ? catalogDisplayName(null, plan.kind, plan.settingsStatus)
    : plan.farmhand ?? catalogDisplayName(null, plan.kind, plan.settingsStatus);
  const primaryAsset = plan.assets[0]?.asset.symbol ?? "tokens";
  const primaryStable = plan.assets[0]?.stable.symbol ?? "cash";

  if (plan.state === "finished" && plan.endReason) {
    return renderPlanCatalogLine(PLAN_END_REASON_CODE[plan.endReason], [
      { key: "farmhand", kind: "name", value: farmhandValue },
    ]);
  }
  if (!unverified && plan.settings?.exit?.mode === "takeProfit") {
    const exit = plan.settings.exit;
    const code = exit.after === "repeat" ? "plan-exit-take-profit-repeat" : "plan-exit-take-profit";
    return renderPlanCatalogLine(code, [
      { key: "sellSharePct", kind: "count", value: String(exit.sellSharePct) },
      { key: "asset", kind: "symbol", value: primaryAsset },
      { key: "upPct", kind: "count", value: String(exit.upPct) },
    ]);
  }
  if (!unverified && plan.settings?.onPark) {
    if (plan.settings.onPark === "exit-to-cash") {
      return renderPlanCatalogLine("plan-exit-on-park-cash", [
        { key: "farmhand", kind: "name", value: farmhandValue },
        { key: "asset", kind: "symbol", value: primaryAsset },
        { key: "stable", kind: "symbol", value: primaryStable },
      ]);
    }
    return renderPlanCatalogLine("plan-exit-on-park-hold", [
      { key: "farmhand", kind: "name", value: farmhandValue },
      { key: "asset", kind: "symbol", value: primaryAsset },
    ]);
  }
  if (plan.endsAt) {
    return renderPlanCatalogLine("plan-exit-on-date", [
      { key: "endsAt", kind: "time", value: plan.endsAt },
    ]);
  }
  return renderPlanCatalogLine("plan-exit-until-stopped");
}

/** Renders the canonical liveness sentence strictly from catalog.json plan templates. */
export function renderLivenessLine(liveness: PlanLiveness): string {
  switch (liveness.status) {
    case "first-check-pending":
      return renderPlanCatalogLine("liveness-first-check-pending");
    case "live":
      if (!liveness.lastCheckAt) return "Signed checks active.";
      return renderPlanCatalogLine("liveness-live", [
        { key: "lastCheckAt", kind: "time", value: liveness.lastCheckAt },
      ]);
    case "late":
      if (liveness.nextCheckAt) {
        return renderPlanCatalogLine("liveness-late", [
          { key: "nextCheckAt", kind: "time", value: liveness.nextCheckAt },
        ]);
      }
      if (liveness.lastCheckAt) {
        return renderPlanCatalogLine("liveness-quiet", [
          { key: "lastCheckAt", kind: "time", value: liveness.lastCheckAt },
        ]);
      }
      return "Check is late.";
    case "quiet":
      if (!liveness.lastCheckAt) return "No recent signed checks.";
      return renderPlanCatalogLine("liveness-quiet", [
        { key: "lastCheckAt", kind: "time", value: liveness.lastCheckAt },
      ]);
  }
}

/** Case-insensitive 32-byte equality check for settingsHash matching. */
export function settingsHashMatches(
  reportSettingsHash: string | null | undefined,
  expectedSettingsHash: string | null | undefined,
): boolean {
  if (!reportSettingsHash || !expectedSettingsHash) return false;
  return reportSettingsHash.toLowerCase() === expectedSettingsHash.toLowerCase();
}

/** News Gate event codes that temporarily pause new buys for a scheduled or active news window. */
export const NEWS_PAUSE_REASON_CODES: ReadonlySet<string> = new Set([
  "news-fomc",
  "news-cpi",
  "news-hack",
  "news-panic",
  "news-stable-depeg",
  "news-usdt-depeg",
]);

export function isNewsPauseReasonCode(code: string | null | undefined): boolean {
  return Boolean(code && NEWS_PAUSE_REASON_CODES.has(code));
}

export function isRoutinePauseReasonCode(code: string | null | undefined): boolean {
  return code === "cooldown" || isNewsPauseReasonCode(code);
}

/** Extracts a valid unix-seconds `next` field from a verified cooldown hold report payload. */
export function extractCooldownNextTime(latestReport?: ReportPayloadV2 | null): string | undefined {
  if (!latestReport || latestReport.state !== "paused") return undefined;
  if (!("reasonCode" in latestReport) || latestReport.reasonCode !== "cooldown") return undefined;
  const reason = latestReport.reasons.find((entry) => entry.code === "cooldown");
  const nextField = reason?.fields.find((field) => field.key === "next" && field.kind === "time");
  if (!nextField) return undefined;
  const sec = Number(nextField.value);
  if (!Number.isFinite(sec) || sec <= 0) return undefined;
  return nextField.value;
}

/** Browser-verified latest report plus the vault and grant from its signed envelope. */
export interface VerifiedLatestReport {
  report: ReportPayloadV2 | null;
  /** Grant ID bound in the verified report's signed envelope. */
  grantId: string | null;
  /** Vault bound in the verified report's signed envelope. */
  vault: string | null;
}

export interface PausedActivityContext {
  /** Verified latest report; read only for the cooldown "Next buy after" detail, never for classification. */
  latest?: VerifiedLatestReport | null;
  /** The plan's latest grant, plan.latest.grantId; the detail shows only when the report's grant equals it. */
  planGrantId?: string | null;
  /** The vault on screen; the detail shows only when the report's vault equals it. */
  vault?: string | null;
  /** Current unix seconds; the detail shows only while `next` is still ahead. Defaults to the wall clock. */
  nowSeconds?: string | number | bigint | null;
}

function sameGrantId(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  try {
    return BigInt(a) === BigInt(b);
  } catch {
    return false;
  }
}

function sameVault(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return a.toLowerCase() === b.toLowerCase();
}

function resolveNowSeconds(nowSeconds: PausedActivityContext["nowSeconds"]): number {
  if (nowSeconds !== null && nowSeconds !== undefined) {
    const parsed = Number(nowSeconds);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return Math.floor(Date.now() / 1000);
}

/**
 * Returns the cooldown `next` unix time only when the verified report is bound to the plan's
 * latest grant and the vault on screen, and `next` is still in the future.
 */
export function boundCooldownNextTime(context: PausedActivityContext | null | undefined): string | undefined {
  const latest = context?.latest;
  if (!latest?.report) return undefined;
  if (!sameGrantId(latest.grantId, context?.planGrantId)) return undefined;
  if (!sameVault(latest.vault, context?.vault)) return undefined;
  const next = extractCooldownNextTime(latest.report);
  if (!next) return undefined;
  if (Number(next) <= resolveNowSeconds(context?.nowSeconds)) return undefined;
  return next;
}

export interface PausedActivityDescription {
  /** Short badge label rendered from schemas/reports/catalog.json. */
  label: string;
  /** PlanPath "Right now" headline rendered from schemas/reports/catalog.json. */
  rightNowLabel: string;
  /** Calm "info" for expected routine waits; "warning" for buy limits or unknown pause reasons. */
  kind: "info" | "warning";
  /** Optional detail rendered from catalog.json when cooldown carries a verified next-buy time. */
  detail?: string;
  /** True when the pause is an expected routine wait rather than an alert. */
  routine: boolean;
}

/**
 * Classifies a `paused` plan activity strictly by the plan's own reason code, plan.latest.reasonCode,
 * rendering every phrase from catalog.json. The verified report never decides the class; it only adds
 * the cooldown "Next buy after HH:MM UTC" detail when it is bound to the plan's latest grant and vault
 * and its `next` time is still ahead.
 * - Cooldown -> calm info ("Resting between buys").
 * - News window codes -> calm info ("Waiting out a news event").
 * - Max buys reached ("max-buys-today") -> warning ("Buy limit reached").
 * - Unknown / missing / outage pause codes -> fail-safe warning ("Paused" / "Trading paused").
 */
export function describePausedActivity(
  reasonCode: string | null | undefined,
  context?: PausedActivityContext | null,
): PausedActivityDescription {
  if (reasonCode === "cooldown") {
    const label = renderPlanCatalogLine("plan-paused-cooldown");
    const nextUnix = boundCooldownNextTime(context);
    const detail = nextUnix
      ? renderPlanCatalogLine("plan-paused-cooldown-next", [{ key: "next", kind: "time", value: nextUnix }])
      : undefined;
    return { label, rightNowLabel: label, kind: "info", ...(detail ? { detail } : {}), routine: true };
  }
  if (isNewsPauseReasonCode(reasonCode)) {
    const label = renderPlanCatalogLine("plan-paused-news");
    return { label, rightNowLabel: label, kind: "info", routine: true };
  }
  if (reasonCode === "max-buys-today") {
    const label = renderPlanCatalogLine("plan-paused-max-buys");
    return { label, rightNowLabel: label, kind: "warning", routine: false };
  }
  return {
    label: renderPlanCatalogLine("plan-paused-default"),
    rightNowLabel: renderPlanCatalogLine("plan-paused-trading"),
    kind: "warning",
    routine: false,
  };
}

/** One check before trading, in plain words from catalog.json. */
export interface DescribedCheck {
  /** "waiting" marks a hold report's own reason: not a failure, just why it did not trade. */
  state: "ok" | "waiting" | "failed";
  text: string;
}

/** The summary line and plain items for a signed report's checks before trading. */
export interface DescribedChecks {
  summary: string;
  /** "calm" when the report simply holds or every check passed; "held" when a real check stopped a trade. */
  tone: "calm" | "held";
  items: DescribedCheck[];
}

const HOLDING_REASON_CODES: ReadonlySet<string> = new Set(["in-cash", "on-target"]);

function capitalize(text: string): string {
  return text.length > 0 ? text[0].toUpperCase() + text.slice(1) : text;
}

function checkLabel(name: string): string {
  const code = `plan-check-${name}`;
  return catalog.plan[code] ? renderPlanCatalogLine(code) : renderPlanCatalogLine("plan-check-unknown");
}

function failedCheckText(name: string, reasons: readonly ReportReason[], strategy: string): string {
  const reason = reasons.find((entry) => entry.code === name);
  if (reason) return renderCatalogReason(reason, strategy);
  const named = catalog.names[name];
  return named ? capitalize(named) : renderPlanCatalogLine("plan-check-unknown");
}

/**
 * Describes a signed report's checks before trading without ever showing a raw check name or reason code.
 * A hold report lists its own hold reason as the one unmet check; that reads as a calm state, such as
 * "Holding · no trade needed", rather than "0 of 1 passed". Only a check outside the report's own reasons
 * reads as held.
 */
export function describeReportChecks(report: ReportPayloadV2, strategy: string): DescribedChecks {
  const reasons = report.reasons;
  const isHold = "reasonCode" in report;
  const ownReasons = new Set(reasons.map((entry) => entry.code));
  const items: DescribedCheck[] = report.checks.map((check) => ({
    state: check.ok ? "ok" : isHold && ownReasons.has(check.name) ? "waiting" : "failed",
    text: check.ok ? checkLabel(check.name) : failedCheckText(check.name, reasons, strategy),
  }));
  const failing = report.checks.filter((check) => !check.ok);
  if (failing.length === 0) {
    return {
      summary:
        report.checks.length === 1
          ? renderPlanCatalogLine("plan-checks-passed-one")
          : renderPlanCatalogLine("plan-checks-passed", [
              { key: "count", kind: "count", value: String(report.checks.length) },
            ]),
      tone: "calm",
      items,
    };
  }
  if (isHold && failing.every((check) => ownReasons.has(check.name))) {
    const code = report.reasonCode;
    let summary: string;
    if (report.state === "holding" || HOLDING_REASON_CODES.has(code)) {
      summary = renderPlanCatalogLine("plan-checks-holding");
    } else if (code === "cooldown") {
      const every = reasons
        .find((entry) => entry.code === "cooldown")
        ?.fields.find((field) => field.key === "every" && field.kind === "seconds");
      summary = every
        ? renderPlanCatalogLine("plan-checks-waiting-cooldown", [{ key: "every", kind: "seconds", value: every.value }])
        : renderPlanCatalogLine("plan-checks-waiting");
    } else if (report.state === "paused") {
      summary = renderPlanCatalogLine("plan-checks-paused");
    } else {
      summary = renderPlanCatalogLine("plan-checks-waiting");
    }
    return { summary, tone: "calm", items };
  }
  return {
    summary: renderPlanCatalogLine("plan-checks-held", [
      { key: "count", kind: "count", value: String(failing.length) },
      { key: "total", kind: "count", value: String(report.checks.length) },
    ]),
    tone: "held",
    items,
  };
}
