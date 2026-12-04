"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import type { Hex } from "viem";
import { art, type ArtAsset } from "@/art/manifest";
import type { ChainConfig } from "@/config/chains";
import { shortAddress } from "@/lib/format";
import type { NextStepLink } from "@/lib/journey";
import { Icon } from "./icons";
import { SpotArt } from "./SpotArt";
import { explorerUrl } from "./ui";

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
