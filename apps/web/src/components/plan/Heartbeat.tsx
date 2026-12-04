"use client";

import "@/styles/plan.css";
import type { ChainConfig } from "@/config/chains";
import { Icon } from "../icons";
import { Kv, Status, type StatusKind } from "../ui";
import {
  catalogDisplayName,
  formatCatalogField,
  formatUtcClock,
  renderCatalogReason,
  renderLivenessLine,
  renderPlanCatalogLine,
  settingsHashMatches,
} from "./catalogAdapter";
import { deriveSpriteState, FarmhandSprite } from "./FarmhandSprite";
import { ProofPill } from "./ProofPill";
import type {
  LivenessStatus,
  PlanActivity,
  PlanLiveness,
  PlanState,
  ReportPayloadV2,
  ReportReason,
  ReportVerificationProof,
} from "./types";

export interface HeartbeatProps {
  /** Liveness status and check timestamps from /heartbeat or /summary. */
  liveness: PlanLiveness;
  /** Latest verified v2 report payload, or null while starting. */
  report?: ReportPayloadV2 | null;
  /** Browser EIP-712 verification result for the report. */
  proof?: ReportVerificationProof | null;
  /** Owner-signed settingsHash from the plan; compared against report.settingsHash. */
  expectedSettingsHash?: string | null;
  /** Farmhand slug ("trench-digger", "weathervane", etc.) or null for BYO. */
  farmhand?: string | null;
  kind?: "hosted" | "byo";
  /** Optional plan state and activity to refine sprite pose. */
  planState?: PlanState;
  activity?: PlanActivity;
  /** Optional chain config for ProofPill explorer links. */
  config?: ChainConfig;
  /** Uses compact sprite sizing for tighter containers such as HireWakeupScene. */
  compact?: boolean;
  /** Hides the left sprite column when an outer stage (such as HireWakeupScene) already shows it. */
  hideSprite?: boolean;
  /**
   * Skips repeating report.reasons[0] when PlanStory already renders it as the hero subtitle,
   * promoting the latest check's own reason (reasons[1]) to the Heartbeat headline.
   */
  omitLeadingReason?: boolean;
  className?: string;
}

function livenessBadge(status: LivenessStatus): { label: string; kind: StatusKind } {
  switch (status) {
    case "live":
      return { label: "Live", kind: "success" };
    case "first-check-pending":
      return { label: "Starting", kind: "info" };
    case "late":
      return { label: "Check late", kind: "warning" };
    case "quiet":
      return { label: "Quiet", kind: "warning" };
  }
}

function renderReasonBlock(reason: ReportReason, strategy: string) {
  const isCustom = reason.code.startsWith("x-");
  const text = renderCatalogReason(reason, strategy);
  if (!isCustom) return text;
  return (
    <>
      <code className="plan-watch-code">{text}</code>
      {reason.fields.length > 0 && (
        <details className="plan-watch-details">
          <summary>Read the fine print</summary>
          <Kv rows={reason.fields.map((f) => [f.key, formatCatalogField(f)])} />
        </details>
      )}
    </>
  );
}

/**
 * Living heartbeat card pairing the animated Farmhand sprite, catalog-rendered decisive check sentence,
 * liveness status, ProofPill, and collapsed pre-trade checks.
 */
export function Heartbeat({
  liveness,
  report = null,
  proof = null,
  expectedSettingsHash = null,
  farmhand,
  kind = "hosted",
  planState,
  activity,
  config,
  compact = false,
  hideSprite = false,
  omitLeadingReason = false,
  className = "",
}: HeartbeatProps) {
  const effectiveFarmhand = farmhand ?? (kind === "hosted" ? report?.strategy.name ?? null : null);
  const spriteState = deriveSpriteState({
    planState,
    activity,
    liveness: liveness.status,
    reportState: report?.state,
  });
  const isResting =
    planState === "parked" ||
    planState === "finished" ||
    report?.state === "parked" ||
    report?.state === "finished" ||
    liveness.status === "quiet";

  const badge = livenessBadge(liveness.status);
  const livenessLine = renderLivenessLine(liveness);
  const spriteCaption =
    liveness.status === "live" && liveness.nextCheckAt
      ? `Next check ${formatUtcClock(liveness.nextCheckAt)}`
      : liveness.status === "first-check-pending"
        ? "First check on the way"
        : undefined;

  const strategy = report?.strategy.name ?? effectiveFarmhand ?? "";
  const visibleReasons = report
    ? omitLeadingReason
      ? report.reasons.slice(1)
      : report.reasons
    : [];
  const primaryReason = visibleReasons[0] ?? null;
  const secondaryReasons = visibleReasons.slice(1);
  const showStartingFallback = !report;
  const coalesce = report && "coalesce" in report ? report.coalesce : null;
  const showCoalesce = coalesce !== null && BigInt(coalesce.count) > 1n;
  const passedChecks = report ? report.checks.filter((c) => c.ok).length : 0;
  const signerLabel = kind === "byo" ? "your agent" : catalogDisplayName(effectiveFarmhand, kind);

  const settingsMatch = settingsHashMatches(report?.settingsHash, expectedSettingsHash);
  const proofPayload: ReportVerificationProof | null = report
    ? {
        verified: Boolean(proof?.verified),
        sequence: proof?.sequence,
        grantId: proof?.grantId,
        reporter: proof?.reporter,
        operator: proof?.operator,
        payloadHash: proof?.payloadHash,
        settingsHash: proof?.settingsHash ?? report.settingsHash,
        eip712: proof?.eip712,
        failureCode: proof?.failureCode,
      }
    : null;

  return (
    <section
      className={`plan-heartbeat-card${hideSprite ? " is-no-sprite" : ""}${className ? ` ${className}` : ""}`}
      aria-label="Latest signed check"
    >
      {!hideSprite && (
        <FarmhandSprite
          farmhand={effectiveFarmhand}
          kind={kind}
          state={spriteState}
          resting={isResting}
          caption={spriteCaption}
          size={compact ? "sm" : "md"}
        />
      )}

      <div className="plan-heartbeat-body">
        <div className="plan-heartbeat-top">
          <Status label={badge.label} kind={badge.kind} />
          <span className="plan-heartbeat-meta">{livenessLine}</span>
        </div>

        {(primaryReason || showStartingFallback) && (
          <div className="plan-heartbeat-sentence">
            {primaryReason ? (
              renderReasonBlock(primaryReason, strategy)
            ) : (
              renderPlanCatalogLine("plan-starting")
            )}
          </div>
        )}

        {secondaryReasons.length > 0 && (
          <ul className="plan-heartbeat-secondary">
            {secondaryReasons.map((reason, idx) => (
              <li key={`${reason.code}-${idx}`}>{renderReasonBlock(reason, strategy)}</li>
            ))}
          </ul>
        )}

        {showCoalesce && coalesce && (
          <p className="plan-heartbeat-footnote">
            Checked {coalesce.count} times since {formatUtcClock(coalesce.sinceAt)}.
          </p>
        )}

        {report?.dryRun && (
          <p className="plan-heartbeat-footnote">Practice check. No on-chain trade was sent.</p>
        )}

        {report && (
          <ProofPill
            verified={Boolean(proof?.verified)}
            settingsMatch={settingsMatch}
            proof={proofPayload}
            config={config}
            signerLabel={signerLabel}
          />
        )}

        {report && report.checks.length > 0 && (
          <details className="plan-checks-disclosure">
            <summary>
              Checks before every trade: {passedChecks} of {report.checks.length} passed
            </summary>
            <ul className="plan-checks-grid">
              {report.checks.map((check, idx) => (
                <li key={`${check.name}-${idx}`} className={`plan-check-chip ${check.ok ? "is-ok" : "is-fail"}`}>
                  <Icon name={check.ok ? "check" : "alert"} />
                  <span>{check.name}</span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </section>
  );
}
