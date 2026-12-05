"use client";

import "@/styles/plan.css";
import type { Address } from "viem";
import type { ChainConfig } from "@/config/chains";
import type { DetailsAccess } from "@/lib/auth/gated";
import { sessionMatchesPayload, type WalletSessionState } from "@/lib/auth/session";
import { Icon } from "../icons";
import { Kv, Status, type StatusKind } from "../ui";
import { WithheldDetailsNotice } from "../WithheldDetailsNotice";
import {
  formatCatalogField,
  formatUtcClock,
  isHostedSettingsUnverified,
  isRoutinePauseReasonCode,
  proofSignerLabel,
  renderCatalogReason,
  renderHostedSettingsLine,
  renderLivenessLine,
  renderPlanCatalogLine,
  renderPlanParkedLine,
} from "./catalogAdapter";
import { deriveSpriteState, FarmhandSprite } from "./FarmhandSprite";
import { ProofPill } from "./ProofPill";
import type {
  LivenessStatus,
  PlanActivity,
  PlanEndReason,
  PlanKind,
  PlanLiveness,
  PlanSettingsStatus,
  PlanState,
  ProofResult,
  ReportPayloadV2,
  ReportReason,
} from "./types";

export interface HeartbeatProps {
  /** Liveness status and check timestamps from /heartbeat or /summary. */
  liveness: PlanLiveness;
  /** Latest v2 report payload, or null while starting. */
  report?: ReportPayloadV2 | null;
  /** Typed browser EIP-712 verification result produced by C2's verifier. */
  proof?: ProofResult | null;
  /** Owner-signed settingsHash from the plan; matched ONLY when proof is verified. */
  expectedSettingsHash?: string | null;
  /** Farmhand slug ("trench-digger", "weathervane", etc.) or null for BYO or unverified hosted plans. */
  farmhand?: string | null;
  kind?: PlanKind;
  /** Hosted settings verification status from /summary or /heartbeat ("verified" | "missing" | "invalid" | null). */
  settingsStatus?: PlanSettingsStatus | null;
  /** Settings verifier code from /summary or /heartbeat when settingsStatus === "invalid". */
  settingsInvalidCode?: string | null;
  /** Optional plan state, activity, latest reason code, and end reason to map sprite pose faithfully. */
  planState?: PlanState;
  activity?: PlanActivity;
  latestReasonCode?: string | null;
  endReason?: PlanEndReason;
  /** Optional chain config for ProofPill explorer links. */
  config?: ChainConfig;
  /** Uses compact sprite sizing for tighter containers such as HireWakeupScene. */
  compact?: boolean;
  /** Hides the left sprite column when an outer stage already shows it. */
  hideSprite?: boolean;
  /**
   * Skips repeating report.reasons[0] when PlanStory already renders it as the hero subtitle,
   * promoting the latest check's own reason (reasons[1]) to the Heartbeat headline.
   */
  omitLeadingReason?: boolean;
  /** Skips repeating plan-starting when an outer container such as PlanStory already renders it. */
  omitStartingSentence?: boolean;
  /** Result of detailsAccess(withheld, session) when the latest check payload is withheld for the owner. */
  detailsAccess?: DetailsAccess;
  /** Opens the Wallet Sign-In prompt when detailsAccess is "sign-in" or "switch-account". */
  onSignIn?: () => void;
  /** Owner wallet address when this heartbeat payload came from an authenticated include-mode read. */
  payloadSessionAddress?: Address | null;
  /** Current wallet sign-in session; authenticated owner payloads stay hidden unless matching payloadSessionAddress. */
  walletSession?: WalletSessionState;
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
 * liveness status, typed ProofPill, and collapsed pre-trade checks.
 */
export function Heartbeat({
  liveness,
  report = null,
  proof = null,
  expectedSettingsHash = null,
  farmhand,
  kind = "hosted",
  settingsStatus = null,
  settingsInvalidCode = null,
  planState,
  activity,
  latestReasonCode = null,
  endReason,
  config,
  compact = false,
  hideSprite = false,
  omitLeadingReason = false,
  omitStartingSentence = false,
  detailsAccess: accessOverride,
  onSignIn,
  payloadSessionAddress = null,
  walletSession,
  className = "",
}: HeartbeatProps) {
  const sessionAllowed = sessionMatchesPayload(payloadSessionAddress, walletSession);
  const safeReport = sessionAllowed ? report : null;
  const safeProof = sessionAllowed ? proof : null;
  const isWithheld = !safeReport && safeProof?.status === "failed" && safeProof.failureCode === "withheld";
  const resolvedAccess: DetailsAccess = isWithheld ? accessOverride ?? "sign-in" : "visible";
  const unverifiedHosted = isHostedSettingsUnverified(kind, settingsStatus);
  const effectiveFarmhand = unverifiedHosted
    ? null
    : farmhand ?? (kind === "hosted" ? safeReport?.strategy.name ?? null : null);
  const effectiveReasonCode =
    latestReasonCode ?? (safeReport && "reasonCode" in safeReport ? safeReport.reasonCode : null);
  const routinePaused =
    planState !== "parked" &&
    safeReport?.state !== "parked" &&
    (activity === "paused" || safeReport?.state === "paused") &&
    isRoutinePauseReasonCode(effectiveReasonCode);
  const spriteState = deriveSpriteState({
    planState,
    activity,
    endReason,
    liveness: liveness.status,
    reportState: safeReport?.state,
    reasonCode: effectiveReasonCode,
    unverifiedHosted,
  });
  const isResting =
    unverifiedHosted ||
    routinePaused ||
    planState === "parked" ||
    planState === "finished" ||
    safeReport?.state === "parked" ||
    safeReport?.state === "finished" ||
    liveness.status === "quiet";

  const badge = livenessBadge(liveness.status);
  const livenessLine = renderLivenessLine(liveness);
  const spriteCaption =
    planState === "finished"
      ? undefined
      : liveness.status === "live" && liveness.nextCheckAt
        ? `Next check ${formatUtcClock(liveness.nextCheckAt)}`
        : liveness.status === "first-check-pending" && !unverifiedHosted
          ? "First check on the way"
          : undefined;

  const strategy = unverifiedHosted ? "" : safeReport?.strategy.name ?? effectiveFarmhand ?? "";
  const visibleReasons = safeReport
    ? omitLeadingReason
      ? safeReport.reasons.slice(1)
      : safeReport.reasons
    : [];
  const primaryReason = visibleReasons[0] ?? null;
  const secondaryReasons = visibleReasons.slice(1);
  const isWaitingForFirstCheck =
    planState === "starting" ||
    (planState !== "finished" && planState !== "parked" && liveness.status === "first-check-pending");
  const fallbackSentence =
    !safeReport && !omitStartingSentence
      ? unverifiedHosted
        ? renderHostedSettingsLine(settingsStatus)
        : planState === "parked"
          ? renderPlanParkedLine(effectiveFarmhand, kind, settingsStatus)
          : isWaitingForFirstCheck
            ? renderPlanCatalogLine("plan-starting")
            : planState === "finished"
              ? null
              : safeProof?.status === "pending"
                ? "Checking the latest signed check…"
                : "Latest check details are not available yet."
      : null;
  const showInvalidFinePrint =
    !omitStartingSentence && kind === "hosted" && settingsStatus === "invalid" && Boolean(settingsInvalidCode);
  const coalesce = safeReport && "coalesce" in safeReport ? safeReport.coalesce : null;
  const showCoalesce = coalesce !== null && BigInt(coalesce.count) > 1n;
  const passedChecks = safeReport ? safeReport.checks.filter((c) => c.ok).length : 0;
  const signerLabel = proofSignerLabel(effectiveFarmhand, kind, settingsStatus);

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

        {isWithheld ? (
          <WithheldDetailsNotice access={resolvedAccess} onSignIn={onSignIn} compact />
        ) : (primaryReason || fallbackSentence) ? (
          <div className="plan-heartbeat-sentence">
            {primaryReason ? renderReasonBlock(primaryReason, strategy) : fallbackSentence}
          </div>
        ) : null}

        {showInvalidFinePrint && settingsInvalidCode && (
          <details className="plan-watch-details">
            <summary>Read the fine print</summary>
            <Kv
              rows={[
                ["Check", renderPlanCatalogLine(settingsInvalidCode)],
                ["Code", <span key="code" className="mono">{settingsInvalidCode}</span>],
              ]}
            />
          </details>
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

        {safeReport?.dryRun && (
          <p className="plan-heartbeat-footnote">Practice check. No on-chain trade was sent.</p>
        )}

        {(safeReport || isWithheld) && (
          <ProofPill
            proof={safeProof}
            expectedSettingsHash={expectedSettingsHash}
            reportSettingsHash={safeReport?.settingsHash ?? null}
            config={config}
            signerLabel={signerLabel}
            payloadSessionAddress={payloadSessionAddress}
            walletSession={walletSession}
          />
        )}

        {safeReport && safeReport.checks.length > 0 && (
          <details className="plan-checks-disclosure">
            <summary>
              Checks before every trade: {passedChecks} of {safeReport.checks.length} passed
            </summary>
            <ul className="plan-checks-grid">
              {safeReport.checks.map((check, idx) => (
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
