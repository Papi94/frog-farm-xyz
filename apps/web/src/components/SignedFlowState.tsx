"use client";

import "@/styles/plan.css";
import Link from "next/link";
import type { ReactNode } from "react";
import type { Hex } from "viem";
import { art, type ArtAsset } from "@/art/manifest";
import type { ChainConfig } from "@/config/chains";
import { shortAddress } from "@/lib/format";
import type { NextStepLink } from "@/lib/journey";
import { Icon } from "./icons";
import {
  catalogDisplayName,
  FarmhandSprite,
  formatUtcClock,
  Heartbeat,
  renderPlanCatalogLine,
  settingsHashMatches,
  WatchLine,
  type PlanLiveness,
  type ReportPayloadV2,
  type ReportVerificationProof,
} from "./plan";
import { SpotArt } from "./SpotArt";
import { explorerUrl, Kv, Notice } from "./ui";

/** Calm in-world waiting card shown in place of the form while a transaction is being signed or mined. */
export function FlowInFlightCard({
  config,
  status,
  hash,
  title,
  artwork = art.contractScrollSeal,
}: {
  config: ChainConfig;
  status: "signing" | "pending";
  hash?: Hex;
  title?: string;
  artwork?: ArtAsset;
}) {
  const url = hash ? explorerUrl(config, "tx", hash) : undefined;
  return (
    <section className="flow-stage-card flow-stage-flight" role="status" aria-live="polite">
      <div className="flow-stage-art-wrap">
        <SpotArt asset={artwork} className="flow-stage-art" />
      </div>
      <div className="flow-stage-copy">
        <span className="flow-stage-pill flow-stage-pill-wait">
          <Icon name="clock" /> {status === "signing" ? "Waiting for wallet" : "Confirming on-chain"}
        </span>
        <h3>
          {title ?? (status === "signing" ? "Confirm in your wallet…" : "Sending to the chain… waiting for confirmation")}
        </h3>
        <p className="muted">
          {status === "signing"
            ? "Check your browser wallet prompt to review and sign this exact transaction."
            : `Your transaction is on ${config.name}. Waiting for the confirmed block receipt. No need to submit again.`}
        </p>
        {hash && (
          <p className="flow-stage-tx">
            Transaction{" "}
            {url ? (
              <a className="text-link mono" href={url} target="_blank" rel="noreferrer">
                {shortAddress(hash)} ↗
              </a>
            ) : (
              <span className="mono">{shortAddress(hash)}</span>
            )}
          </p>
        )}
      </div>
    </section>
  );
}

/** Celebratory post-confirmation scene with real chain readback and ONE obvious next quest step. */
export function FlowDoneScene({
  config,
  hash,
  eyebrow = "Confirmed on-chain",
  title,
  summary,
  details,
  artwork = art.contractScrollSeal,
  companionArt,
  primary,
  secondary,
  onAgain,
  onNavigate,
}: {
  config: ChainConfig;
  hash?: Hex;
  eyebrow?: string;
  title: string;
  summary: ReactNode;
  details?: ReactNode;
  artwork?: ArtAsset;
  companionArt?: ArtAsset;
  primary: NextStepLink;
  secondary?: NextStepLink;
  onAgain?: { label: string; onClick: () => void };
  onNavigate?: () => void;
}) {
  const url = hash ? explorerUrl(config, "tx", hash) : undefined;
  return (
    <section className="flow-stage-card flow-stage-done" role="region" aria-label={title}>
      <div className="flow-stage-visuals">
        <SpotArt asset={artwork} className="flow-stage-art flow-stage-seal" />
        {companionArt && <SpotArt asset={companionArt} className="flow-stage-art flow-stage-companion" />}
      </div>
      <div className="flow-stage-copy">
        <span className="flow-stage-pill flow-stage-pill-done">
          <Icon name="check" /> {eyebrow}
        </span>
        <h2>{title}</h2>
        <div className="flow-stage-summary">{summary}</div>
        {details && <div className="flow-stage-details">{details}</div>}
        {hash && (
          <p className="flow-stage-tx">
            Confirmed receipt:{" "}
            {url ? (
              <a className="text-link mono" href={url} target="_blank" rel="noreferrer">
                {shortAddress(hash)} ↗
              </a>
            ) : (
              <span className="mono">{shortAddress(hash)}</span>
            )}
          </p>
        )}
        <div className="flow-stage-actions">
          <Link className="game-btn game-btn-gold" href={primary.href} onClick={onNavigate}>
            {primary.label} <Icon name="arrow" />
          </Link>
          {secondary && (
            <Link className="game-btn game-btn-wood" href={secondary.href} onClick={onNavigate}>
              {secondary.label}
            </Link>
          )}
          {onAgain && (
            <button type="button" className="text-link flow-stage-again" onClick={onAgain.onClick}>
              {onAgain.label}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

/** Safety-locked state when a tx was broadcast but no receipt was seen yet (blocks duplicate re-signing). */
export function FlowUnconfirmedCard({
  config,
  hash,
  detail,
  checking = false,
  onCheckAgain,
  fallback,
  onNavigate,
}: {
  config: ChainConfig;
  hash: Hex;
  detail?: string;
  checking?: boolean;
  onCheckAgain: () => void;
  fallback?: NextStepLink;
  onNavigate?: () => void;
}) {
  const url = explorerUrl(config, "tx", hash);
  return (
    <section className="flow-stage-card flow-stage-unconfirmed" role="status" aria-live="polite">
      <div className="flow-stage-art-wrap">
        <SpotArt asset={art.priceGuardScale} className="flow-stage-art" />
      </div>
      <div className="flow-stage-copy">
        <span className="flow-stage-pill flow-stage-pill-warn">
          <Icon name="clock" /> Submitted, still confirming
        </span>
        <h3>Submitted, still confirming</h3>
        <p className="muted">
          Your transaction was sent to {config.name}, so we locked this form to prevent duplicate submissions. Check the explorer or re-read chain state below.
        </p>
        {detail && <p className="small muted">{detail}</p>}
        <p className="flow-stage-tx">
          Transaction{" "}
          {url ? (
            <a className="text-link mono" href={url} target="_blank" rel="noreferrer">
              {shortAddress(hash)} ↗
            </a>
          ) : (
            <span className="mono">{shortAddress(hash)}</span>
          )}
        </p>
        <div className="flow-stage-actions">
          <button type="button" className="game-btn game-btn-gold" onClick={onCheckAgain} disabled={checking}>
            <Icon name="search" /> {checking ? "Checking chain…" : "Check again"}
          </button>
          {fallback && (
            <Link className="game-btn game-btn-wood" href={fallback.href} onClick={onNavigate}>
              {fallback.label}
            </Link>
          )}
        </div>
      </div>
    </section>
  );
}

/** Explicit recovery card when a submitted transaction reverted on-chain. */
export function FlowRevertedCard({
  config,
  hash,
  error,
  onReset,
  resetLabel = "Start a fresh draft",
}: {
  config: ChainConfig;
  hash?: Hex;
  error: string;
  onReset: () => void;
  resetLabel?: string;
}) {
  const url = hash ? explorerUrl(config, "tx", hash) : undefined;
  return (
    <section className="flow-stage-card flow-stage-reverted" role="alert">
      <div className="flow-stage-copy">
        <span className="flow-stage-pill flow-stage-pill-danger">
          <Icon name="alert" /> Reverted on-chain
        </span>
        <h3>Transaction did not go through</h3>
        <p className="muted">{error}</p>
        {hash && (
          <p className="flow-stage-tx">
            Transaction{" "}
            {url ? (
              <a className="text-link mono" href={url} target="_blank" rel="noreferrer">
                {shortAddress(hash)} ↗
              </a>
            ) : (
              <span className="mono">{shortAddress(hash)}</span>
            )}
          </p>
        )}
        <div className="flow-stage-actions">
          <button type="button" className="game-btn game-btn-wood" onClick={onReset}>
            {resetLabel}
          </button>
        </div>
      </div>
    </section>
  );
}

/** Seconds to wait for the first signed check before showing the calm fallback line and Check again button. */
export const WAKEUP_FALLBACK_SECONDS = 90;

export type WakeupStepStatus = "done" | "active" | "pending";

export interface HireWakeupStep {
  id: "on-chain" | "settings-bound" | "first-check";
  title: string;
  detail: string;
  tag: string;
  status: WakeupStepStatus;
}

export interface HireWakeupSceneProps {
  config: ChainConfig;
  /** Transaction hash of the confirmed hire or permit transaction. */
  hash?: Hex;
  /** Strategy or Farmhand slug ("trench-digger", "weathervane", etc.) or null for BYO. */
  farmhand?: string | null;
  kind?: "hosted" | "byo";
  /** True once the on-chain receipt and GrantCreated event are confirmed. */
  onChainConfirmed?: boolean;
  /** True once the browser confirmed the receipt input carries the built settings suffix hash. */
  settingsBound?: boolean;
  /** Owner-signed settingsHash expected on hosted v2 reports. */
  expectedSettingsHash?: Hex | string | null;
  /** Liveness object from /heartbeat. */
  liveness?: PlanLiveness | null;
  /** Latest verified v2 report payload from /heartbeat once the first check arrives. */
  latestReport?: ReportPayloadV2 | null;
  /** Browser EIP-712 verification result for latestReport. */
  proof?: ReportVerificationProof | null;
  /** Elapsed seconds since confirmation; triggers the calm 90-second fallback at >= 90. */
  elapsedSeconds?: number;
  /** Triggered by the "Check again" button during the 90-second fallback. */
  onCheckAgain?: () => void;
  /** Disables the "Check again" button while a manual poll is in flight. */
  checking?: boolean;
  /** Primary destination CTA (for example "Open vault"). */
  primary: NextStepLink;
  /** Optional secondary destination CTA. */
  secondary?: NextStepLink;
  onNavigate?: () => void;
}

/** Derives the three honest post-sign wakeup steps from receipt, settings binding, and first verified check. */
export function deriveHireWakeupSteps(input: {
  kind?: "hosted" | "byo";
  onChainConfirmed: boolean;
  settingsBound: boolean;
  firstCheckArrived: boolean;
  checkedAt?: string | null;
  elapsedSeconds: number;
}): HireWakeupStep[] {
  const isByo = input.kind === "byo";
  const onChainStatus: WakeupStepStatus = input.onChainConfirmed ? "done" : "active";
  const settingsStatus: WakeupStepStatus = !input.onChainConfirmed
    ? "pending"
    : input.settingsBound
      ? "done"
      : "active";
  const firstCheckStatus: WakeupStepStatus =
    !input.onChainConfirmed || !input.settingsBound
      ? "pending"
      : input.firstCheckArrived
        ? "done"
        : "active";

  return [
    {
      id: "on-chain",
      title: "Sealed on-chain",
      detail: input.onChainConfirmed
        ? "Your permissions are recorded on-chain."
        : "Waiting for your permissions to be recorded on-chain.",
      tag: input.onChainConfirmed ? "Confirmed" : "Confirming",
      status: onChainStatus,
    },
    {
      id: "settings-bound",
      title: isByo
        ? "Your permit limits are bound to this transaction"
        : "Your settings are bound to this transaction",
      detail: isByo
        ? "Your permit limits are part of the transaction you signed."
        : "Your settings are part of the transaction you signed.",
      tag: input.settingsBound ? "Verified" : "Checking",
      status: settingsStatus,
    },
    {
      id: "first-check",
      title: "First signed check",
      detail: input.firstCheckArrived
        ? input.checkedAt
          ? `Signed check verified in your browser at ${formatUtcClock(input.checkedAt)}.`
          : "Signed check verified in your browser."
        : input.elapsedSeconds >= WAKEUP_FALLBACK_SECONDS
          ? "Still waiting for the first signed check from your Farmhand."
          : "Your Farmhand runs an immediate check and signs what it sees.",
      tag: input.firstCheckArrived ? "Live" : "Waiting",
      status: firstCheckStatus,
    },
  ];
}

/**
 * Three-step post-sign wakeup scene for a newly hired Farmhand.
 * Shows honest on-chain confirmation, receipt settings binding, and the immediate first signed check,
 * with a calm 90-second fallback and no fake replay controls.
 */
export function HireWakeupScene({
  config,
  hash,
  farmhand,
  kind = "hosted",
  onChainConfirmed = true,
  settingsBound = true,
  expectedSettingsHash = null,
  liveness = null,
  latestReport = null,
  proof = null,
  elapsedSeconds = 0,
  onCheckAgain,
  checking = false,
  primary,
  secondary,
  onNavigate,
}: HireWakeupSceneProps) {
  const displayName = catalogDisplayName(farmhand, kind);
  const hashMatches = kind === "byo" || settingsHashMatches(latestReport?.settingsHash, expectedSettingsHash);
  const firstCheckArrived = Boolean(latestReport && proof?.verified && hashMatches);
  const showFallback = !firstCheckArrived && onChainConfirmed && elapsedSeconds >= WAKEUP_FALLBACK_SECONDS;

  const steps = deriveHireWakeupSteps({
    kind,
    onChainConfirmed,
    settingsBound,
    firstCheckArrived,
    checkedAt: latestReport?.checkedAt ?? liveness?.lastCheckAt ?? null,
    elapsedSeconds,
  });

  const url = hash ? explorerUrl(config, "tx", hash) : undefined;
  const effectiveLiveness: PlanLiveness = liveness ?? {
    status: firstCheckArrived ? "live" : "first-check-pending",
    lastCheckAt: latestReport?.checkedAt ?? null,
    nextCheckAt: latestReport?.nextCheckAt ?? null,
  };

  const finePrintRows: [ReactNode, ReactNode][] = [
    [
      "On-chain event",
      onChainConfirmed
        ? "GrantCreated confirmed in the block receipt."
        : "Waiting for GrantCreated in the block receipt.",
    ],
    [
      "Transaction input",
      kind === "byo"
        ? "Your browser checked the receipt against the limits you signed."
        : "Your browser matched the settings suffix in the transaction input.",
    ],
  ];
  if (hash) {
    finePrintRows.push([
      "Transaction hash",
      <span key="tx" className="mono" title={hash}>
        {shortAddress(hash)}
      </span>,
    ]);
  }
  if (expectedSettingsHash) {
    finePrintRows.push([
      "Settings hash",
      <span key="sh" className="mono" title={expectedSettingsHash}>
        {shortAddress(expectedSettingsHash)}
      </span>,
    ]);
  }

  return (
    <section
      className="wakeup-scene"
      role="region"
      aria-label={`${displayName} hired and waking up`}
      data-wakeup-state={firstCheckArrived ? "live" : showFallback ? "fallback" : "starting"}
    >
      <header className="wakeup-head">
        <div className="wakeup-head-main">
          <SpotArt asset={art.contractScrollSeal} className="wakeup-head-art" />
          <div>
            <span className="flow-stage-pill flow-stage-pill-done">
              <Icon name="check" /> {firstCheckArrived ? "First signed check live" : "Permissions sealed on-chain"}
            </span>
            <h2>{firstCheckArrived ? `${displayName} is live` : `${displayName} is waking up`}</h2>
            <p>
              {firstCheckArrived
                ? "Your permissions are live on-chain and the first signed check is verified in your browser."
                : "Your permissions are live on-chain. Watching for the first signed check on your plan."}
            </p>
          </div>
        </div>

        {hash && (
          <p className="flow-stage-tx">
            Receipt{" "}
            {url ? (
              <a className="text-link mono" href={url} target="_blank" rel="noreferrer">
                {shortAddress(hash)} ↗
              </a>
            ) : (
              <span className="mono">{shortAddress(hash)}</span>
            )}
          </p>
        )}
      </header>

      <div className="wakeup-grid">
        <FarmhandSprite
          farmhand={farmhand}
          kind={kind}
          state={firstCheckArrived ? "waiting" : "checking"}
          caption={firstCheckArrived ? "First check verified" : "Listening for first check"}
          size="sm"
        />

        <ol className="wakeup-steps" aria-label="Hire confirmation steps">
          {steps.map((step, index) => (
            <li key={step.id} className={`wakeup-step is-${step.status}`} data-step={step.id}>
              <span className="wakeup-step-badge" aria-hidden="true">
                {step.status === "done" ? <Icon name="check" /> : index + 1}
              </span>
              <div className="wakeup-step-copy">
                <strong>{step.title}</strong>
                <small>{step.detail}</small>
              </div>
              <span className="wakeup-step-tag">{step.tag}</span>
            </li>
          ))}
        </ol>
      </div>

      <details className="plan-checks-disclosure">
        <summary>Read the fine print</summary>
        <Kv rows={finePrintRows} />
      </details>

      {showFallback && (
        <Notice kind="info">
          <p>{renderPlanCatalogLine("plan-starting")}</p>
          {onCheckAgain && (
            <div className="wakeup-actions wakeup-fallback-actions">
              <button
                type="button"
                className="game-btn game-btn-wood"
                onClick={onCheckAgain}
                disabled={checking}
              >
                <Icon name="search" /> {checking ? "Checking..." : "Check again"}
              </button>
            </div>
          )}
        </Notice>
      )}

      {firstCheckArrived && latestReport && (
        <>
          <Heartbeat
            liveness={effectiveLiveness}
            report={latestReport}
            proof={proof}
            expectedSettingsHash={expectedSettingsHash}
            farmhand={farmhand}
            kind={kind}
            config={config}
            hideSprite
          />
          {latestReport.watch.length > 0 && (
            <WatchLine watch={latestReport.watch} strategy={latestReport.strategy.name} />
          )}
        </>
      )}

      <div className="wakeup-actions">
        <Link className="game-btn game-btn-gold" href={primary.href} onClick={onNavigate}>
          {primary.label} <Icon name="arrow" />
        </Link>
        {secondary && (
          <Link className="game-btn game-btn-wood" href={secondary.href} onClick={onNavigate}>
            {secondary.label}
          </Link>
        )}
      </div>
    </section>
  );
}
