"use client";

import "@/styles/plan.css";
import Link from "next/link";
import type { Address } from "viem";
import type { ChainConfig } from "@/config/chains";
import type { DetailsAccess } from "@/lib/auth/gated";
import { sessionMatchesPayload, type WalletSessionState } from "@/lib/auth/session";
import { formatTokenAmount } from "@/lib/format";
import { Meter } from "../ui/Meter";
import { PlanPath } from "../ui/PlanPath";
import { Notice, Status, type StatusKind } from "../ui";
import {
  catalogDisplayName,
  describePausedActivity,
  formatUtcDay,
  isHostedSettingsUnverified,
  type PausedActivityContext,
  renderCatalogReason,
  renderHostedSettingsLine,
  renderPlanCatalogLine,
  renderPlanHowItEndsLine,
  renderPlanParkedLine,
} from "./catalogAdapter";
import { Heartbeat } from "./Heartbeat";
import { TakeProfitBar, type TakeProfitValuationState } from "./TakeProfitBar";
import type {
  PlanStoryAction,
  ProofResult,
  ReportPayloadV2,
  VaultPlanSummary,
} from "./types";
import { WatchLine } from "./WatchLine";

export interface PlanStoryProps {
  /** Active or most recent vault plan from /summary. */
  plan: VaultPlanSummary;
  /** Optional latest v2 report payload matching this plan. */
  latestReport?: ReportPayloadV2 | null;
  /** Grant ID from latestReport's verified signed envelope; the cooldown detail needs it to equal plan.latest.grantId. */
  latestReportGrantId?: string | null;
  /** Vault from latestReport's verified signed envelope; the cooldown detail needs it to equal `vault`. */
  latestReportVault?: string | null;
  /** Vault on screen, used to bind the cooldown "Next buy after" detail to this vault's report. */
  vault?: string | null;
  /** Typed browser EIP-712 verification result produced by C2's verifier. */
  proof?: ProofResult | null;
  /** Optional chain-level catalog code from /summary, e.g. "chain-no-trading". */
  chainNote?: string | null;
  /** Deterministic unix seconds for elapsed day count; defaults to latest report or hire time. */
  nowSeconds?: string | number | bigint;
  /** Optional chain config for ProofPill explorer links. */
  config?: ChainConfig;
  /** Optional per-asset take-profit valuation states keyed by lowercase token address (e.g. not-priced when a token has no feed). */
  takeProfitValuations?: ReadonlyMap<string, TakeProfitValuationState>;
  /** Optional money actions rendered as tiles beneath the plan summary. */
  actions?: readonly PlanStoryAction[];
  /** Result of detailsAccess(withheld, session) when the latest check payload is withheld for the owner. */
  detailsAccess?: DetailsAccess;
  /** Opens the Wallet Sign-In prompt when detailsAccess is "sign-in" or "switch-account". */
  onSignIn?: () => void;
  /** Owner wallet address when latestReport/proof came from an authenticated include-mode read. */
  payloadSessionAddress?: Address | null;
  /** Current wallet sign-in session; authenticated owner payloads stay hidden unless matching payloadSessionAddress. */
  walletSession?: WalletSessionState;
  className?: string;
}

/** Canonical money-first subtitles for vault plan action tiles (shared with screens mounting PlanStory). */
export const PLAN_ACTION_COPY = {
  depositDescription: (stableSymbol: string) => `Add ${stableSymbol} to your vault.`,
  changeLimitsDescription: "Adjust trade cap or budget.",
  stopDescription: "Stops all trading. Your money stays in your vault.",
} as const;

function planBadge(plan: VaultPlanSummary): { label: string; kind: StatusKind } {
  if (plan.kind === "hosted" && plan.settingsStatus === "missing") {
    return { label: "Settings missing", kind: "warning" };
  }
  if (plan.kind === "hosted" && plan.settingsStatus === "invalid") {
    return { label: "Settings invalid", kind: "danger" };
  }
  if (plan.state === "starting") return { label: "Starting", kind: "info" };
  if (plan.state === "parked") return { label: "Parked", kind: "warning" };
  if (plan.state === "finished") return { label: "Finished", kind: "neutral" };
  switch (plan.activity) {
    case "buying":
      return { label: "Buying", kind: "success" };
    case "selling":
      return { label: "Selling", kind: "success" };
    case "sell-only":
      return { label: "Sell-only", kind: "warning" };
    case "no-cash":
      return { label: "Needs cash", kind: "warning" };
    case "paused": {
      const paused = describePausedActivity(plan.latest?.reasonCode);
      return { label: paused.label, kind: paused.kind };
    }
    case "holding":
      return { label: "Holding", kind: "success" };
    default:
      return { label: "Running", kind: "success" };
  }
}

function planKicker(plan: VaultPlanSummary): string {
  if (plan.kind === "hosted" && plan.settingsStatus === "missing") return "Farmhand · settings pending";
  if (plan.kind === "hosted" && plan.settingsStatus === "invalid") return "Farmhand · settings check";
  if (plan.state === "finished") return "Finished plan";
  if (plan.state === "parked") return "Parked plan";
  if (plan.kind === "byo") return "Your own agent plan";
  return "Active Farmhand plan";
}

/**
 * Resolves the hero subtitle strictly from schemas/reports/catalog.json.
 * Returns null when the liveness line in Heartbeat or the finished plan-end line in PlanPath already covers the status,
 * preventing liveness or plan-end repetition.
 */
function planHeadline(
  plan: VaultPlanSummary,
  latestReport: ReportPayloadV2 | null,
): { text: string | null; usedPrimaryReason: boolean; usedStartingLine: boolean } {
  if (isHostedSettingsUnverified(plan.kind, plan.settingsStatus)) {
    return {
      text: renderHostedSettingsLine(plan.settingsStatus),
      usedPrimaryReason: false,
      usedStartingLine: true,
    };
  }

  const farmhandValue = plan.farmhand ?? catalogDisplayName(null, plan.kind, plan.settingsStatus);
  const primaryAsset = plan.assets[0]?.asset.symbol ?? "tokens";
  const primaryStable = plan.assets[0]?.stable.symbol ?? "cash";

  // Finished plans render their catalog plan-ended-* sentence once in PlanPath's "How it ends" beat.
  if (plan.state === "finished" && plan.endReason) {
    return { text: null, usedPrimaryReason: false, usedStartingLine: false };
  }
  if (plan.state === "parked") {
    if (latestReport && latestReport.reasons.length > 0) {
      return {
        text: renderCatalogReason(latestReport.reasons[0], latestReport.strategy.name),
        usedPrimaryReason: true,
        usedStartingLine: false,
      };
    }
    return {
      text: renderPlanParkedLine(plan.farmhand, plan.kind, plan.settingsStatus),
      usedPrimaryReason: false,
      usedStartingLine: true,
    };
  }
  if (plan.state === "starting") {
    return { text: renderPlanCatalogLine("plan-starting"), usedPrimaryReason: false, usedStartingLine: true };
  }
  if (plan.state === "running" && plan.activity === "sell-only") {
    return {
      text: renderPlanCatalogLine("plan-sell-only", [
        { key: "farmhand", kind: "name", value: farmhandValue },
        { key: "asset", kind: "symbol", value: primaryAsset },
      ]),
      usedPrimaryReason: false,
      usedStartingLine: false,
    };
  }
  if (plan.state === "running" && plan.activity === "no-cash") {
    return {
      text: renderPlanCatalogLine("plan-no-cash", [{ key: "stable", kind: "symbol", value: primaryStable }]),
      usedPrimaryReason: false,
      usedStartingLine: false,
    };
  }
  if (latestReport && latestReport.reasons.length > 0) {
    return {
      text: renderCatalogReason(latestReport.reasons[0], latestReport.strategy.name),
      usedPrimaryReason: true,
      usedStartingLine: false,
    };
  }
  // No duplicate liveness fallback here: Heartbeat renders renderLivenessLine(plan.liveness) once.
  return { text: null, usedPrimaryReason: false, usedStartingLine: false };
}

function planStartedValue(plan: VaultPlanSummary): string {
  const startDate = formatUtcDay(plan.hiredAt.time, false);
  const buyGrant = plan.grants.find((g) => g.role === "buy");
  const primaryStable = plan.assets[0]?.stable;
  if (buyGrant && primaryStable) {
    return `${startDate} · ${formatTokenAmount(BigInt(buyGrant.totalBudgetRaw), primaryStable.decimals, primaryStable.symbol)} budget`;
  }
  return startDate;
}

/**
 * Resolves the "How it ends" beat strictly from schemas/reports/catalog.json:
 * - Finished plans render `plan-ended-*` without attaching the permit end date.
 * - Active plans render `plan-exit-take-profit`, `plan-exit-take-profit-repeat`,
 *   `plan-exit-on-park-cash`, `plan-exit-on-park-hold`, `plan-exit-on-date`, or `plan-exit-until-stopped`.
 */
function planHowItEndsBeat(plan: VaultPlanSummary): { value: string; detail?: string } {
  const unverified = isHostedSettingsUnverified(plan.kind, plan.settingsStatus);
  const hasRuleAboveDate =
    plan.state !== "finished" &&
    !unverified &&
    (plan.settings?.exit?.mode === "takeProfit" || Boolean(plan.settings?.onPark));
  return {
    value: renderPlanHowItEndsLine(plan),
    detail: hasRuleAboveDate && plan.endsAt ? `Permit ends ${formatUtcDay(plan.endsAt)}` : undefined,
  };
}

/**
 * Counts the plan's own on-chain trades by side from its book: "2 sells so far", "1 buy so far", or
 * "3 trades so far" when it both bought and sold. Null before the first trade.
 */
export function describeTradesSoFar(
  book: { fills: number; bought: string; sold: string } | null,
): string | undefined {
  if (!book || book.fills <= 0) return undefined;
  const bought = BigInt(book.bought) > 0n;
  const sold = BigInt(book.sold) > 0n;
  const noun = bought && !sold ? "buy" : sold && !bought ? "sell" : "trade";
  return `${book.fills} ${noun}${book.fills === 1 ? "" : "s"} so far`;
}

/**
 * Resolves the "Right now" beat directly from plan state and budget progress without repeating
 * the header status badge, Heartbeat's liveness line, or WatchLine's watch[] triggers.
 */
function planRightNowBeat(
  plan: VaultPlanSummary,
  pausedContext: PausedActivityContext,
): { value: string; detail?: string } {
  if (plan.kind === "hosted" && plan.settingsStatus === "missing") {
    return { value: "Waiting for on-chain settings" };
  }
  if (plan.kind === "hosted" && plan.settingsStatus === "invalid") {
    return { value: "Holding while settings fail checks" };
  }
  if (plan.state === "finished") {
    return { value: "Trading ended" };
  }
  if (plan.state === "parked") {
    return { value: "Paused at your loss stop" };
  }
  if (plan.state === "starting") {
    return { value: "Waiting for the first signed report" };
  }

  const primaryAsset = plan.assets[0];
  const buyGrant = plan.grants.find((g) => g.role === "buy");
  const spendSummary =
    buyGrant && primaryAsset
      ? `${formatTokenAmount(BigInt(buyGrant.spentRaw), primaryAsset.stable.decimals, primaryAsset.stable.symbol)} of ${formatTokenAmount(BigInt(buyGrant.totalBudgetRaw), primaryAsset.stable.decimals, primaryAsset.stable.symbol)} buy budget used`
      : undefined;
  const tradesSoFar = describeTradesSoFar(primaryAsset?.book ?? null);

  switch (plan.activity) {
    case "buying":
      return { value: "Executing a buy order", detail: spendSummary };
    case "selling":
      return { value: "Executing a sell order", detail: spendSummary };
    case "sell-only":
      return { value: "Buying off, sell monitor active", detail: spendSummary };
    case "no-cash":
      return {
        value: `Needs ${primaryAsset?.stable.symbol ?? "cash"} for next buy`,
        detail: spendSummary,
      };
    case "paused": {
      const paused = describePausedActivity(plan.latest?.reasonCode, pausedContext);
      return { value: paused.rightNowLabel, detail: paused.detail ?? spendSummary };
    }
    case "holding":
      return {
        value: primaryAsset ? `Holding ${primaryAsset.asset.symbol}` : "Holding current balance",
        detail: spendSummary,
      };
    default:
      return {
        value: tradesSoFar ?? spendSummary ?? "Monitoring market rules",
        detail: tradesSoFar ? spendSummary : undefined,
      };
  }
}

function computeTermProgress(
  hiredAtSec: string,
  endsAtSec: string | null,
  nowSec: number,
): { dayNow: number; totalDays: number; pct: number; endsLabel: string } | null {
  if (!endsAtSec) return null;
  const start = Number(hiredAtSec);
  const end = Number(endsAtSec);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  const totalSec = end - start;
  const totalDays = Math.max(1, Math.round(totalSec / 86_400));
  const clampedNow = Math.max(start, Math.min(end, nowSec));
  const elapsedSec = clampedNow - start;
  const dayNow = Math.min(totalDays, Math.floor(elapsedSec / 86_400) + 1);
  const pct = Math.max(0, Math.min(100, (elapsedSec / totalSec) * 100));
  return { dayNow, totalDays, pct, endsLabel: formatUtcDay(end) };
}

/**
 * Complete story for a vault's one Farmhand plan: header, term progress, unified PlanPath strip,
 * live Heartbeat, signed WatchLine, and Trench Digger TakeProfitBar when applicable.
 */
export function PlanStory({
  plan,
  latestReport = null,
  latestReportGrantId = null,
  latestReportVault = null,
  vault = null,
  proof = null,
  chainNote = null,
  nowSeconds,
  config,
  takeProfitValuations,
  actions = [],
  detailsAccess,
  onSignIn,
  payloadSessionAddress = null,
  walletSession,
  className = "",
}: PlanStoryProps) {
  const sessionAllowed = sessionMatchesPayload(payloadSessionAddress, walletSession);
  const safeLatestReport = sessionAllowed ? latestReport : null;
  const safeProof = sessionAllowed ? proof : null;
  const settingsUnverified = isHostedSettingsUnverified(plan.kind, plan.settingsStatus);
  const verifiedFarmhand = settingsUnverified ? null : plan.farmhand;
  const displayName = catalogDisplayName(verifiedFarmhand, plan.kind, plan.settingsStatus);
  const badge = planBadge(plan);
  const headline = planHeadline(plan, safeLatestReport);

  const fallbackNow = Number(
    nowSeconds ?? safeLatestReport?.checkedAt ?? plan.liveness.lastCheckAt ?? plan.hiredAt.time,
  );
  const term = computeTermProgress(plan.hiredAt.time, plan.endsAt, fallbackNow);

  // Strict one-Farmhand-per-vault guard: TakeProfitBar renders ONLY on verified Trench Digger plans with takeProfit set.
  const takeProfitAssets =
    verifiedFarmhand === "trench-digger"
      ? plan.assets.filter((asset) => asset.takeProfit !== null)
      : [];

  return (
    <div className={`plan-story${className ? ` ${className}` : ""}`} data-plan-state={plan.state}>
      {chainNote && <Notice kind="warning">{renderPlanCatalogLine(chainNote)}</Notice>}

      <section className="plan-story-hero" aria-label={`${displayName} plan summary`}>
        <header className="plan-story-head">
          <div>
            <span className="plan-watch-kicker">{planKicker(plan)}</span>
            <h2 className="plan-story-title">{displayName}</h2>
            {headline.text && <p className="plan-story-lead">{headline.text}</p>}
          </div>
          <Status label={badge.label} kind={badge.kind} />
        </header>

        {plan.kind === "hosted" && plan.settingsStatus === "invalid" && plan.settingsInvalidCode && (
          <details className="game-fine-print">
            <summary>Read the fine print</summary>
            <div className="game-fine-print-body">
              <p className="small">{renderPlanCatalogLine(plan.settingsInvalidCode)}</p>
              <p className="small muted mono">Code: {plan.settingsInvalidCode}</p>
            </div>
          </details>
        )}

        {term && (
          <Meter
            percent={term.pct}
            role="progressbar"
            tone={plan.state === "finished" ? "complete" : "progress"}
            label={`Day ${term.dayNow} of ${term.totalDays}`}
            rightHeader={`Ends ${term.endsLabel}`}
            ariaLabel="Plan permission term progress"
            ariaValueText={`Day ${term.dayNow} of ${term.totalDays}`}
          />
        )}

        <PlanPath
          started={{
            value: planStartedValue(plan),
            detail: term ? `Day ${term.dayNow} of ${term.totalDays}` : undefined,
          }}
          rightNow={planRightNowBeat(plan, {
            latest: { report: safeLatestReport, grantId: latestReportGrantId, vault: latestReportVault },
            planGrantId: plan.latest?.grantId ?? null,
            vault,
            nowSeconds,
          })}
          howItEnds={planHowItEndsBeat(plan)}
          activeBeat={plan.state === "finished" ? "how-it-ends" : "right-now"}
        />

        {actions.length > 0 && (
          <div className="plan-story-actions">
            {actions.map((action) => {
              const toneClass =
                action.tone === "primary"
                  ? " is-primary"
                  : action.tone === "danger"
                    ? " is-danger"
                    : "";
              if (action.href && !action.disabled) {
                return (
                  <Link key={action.id} href={action.href} className={`plan-action-tile${toneClass}`}>
                    <strong>{action.label}</strong>
                    <small>{action.description}</small>
                  </Link>
                );
              }
              return (
                <button
                  key={action.id}
                  type="button"
                  className={`plan-action-tile${toneClass}`}
                  onClick={action.onClick}
                  disabled={action.disabled}
                >
                  <strong>{action.label}</strong>
                  <small>{action.description}</small>
                </button>
              );
            })}
          </div>
        )}
      </section>

      <Heartbeat
        liveness={plan.liveness}
        report={safeLatestReport}
        proof={safeProof}
        expectedSettingsHash={plan.settings?.hash ?? null}
        farmhand={verifiedFarmhand}
        kind={plan.kind}
        settingsStatus={plan.settingsStatus}
        settingsInvalidCode={plan.settingsInvalidCode}
        planState={plan.state}
        activity={plan.activity}
        endReason={plan.endReason}
        config={config}
        omitLeadingReason={headline.usedPrimaryReason}
        omitStartingSentence={headline.usedStartingLine}
        detailsAccess={detailsAccess}
        onSignIn={onSignIn}
        payloadSessionAddress={payloadSessionAddress}
        walletSession={walletSession}
      />

      {safeLatestReport && safeLatestReport.watch.length > 0 && (
        <WatchLine watch={safeLatestReport.watch} strategy={safeLatestReport.strategy.name} />
      )}

      {takeProfitAssets.map((asset) => (
        <TakeProfitBar
          key={asset.asset.address}
          asset={asset}
          exitRule={plan.settings?.exit}
          valuation={takeProfitValuations?.get(asset.asset.address.toLowerCase())}
          reportCheckedAt={safeLatestReport?.checkedAt ?? null}
        />
      ))}
    </div>
  );
}
