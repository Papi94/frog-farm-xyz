"use client";

import "@/styles/plan.css";
import { formatTokenAmount } from "@/lib/format";
import { Status } from "../ui";
import {
  formatBpsPercent,
  formatPriceE8,
  formatUtcClock,
  renderCatalogReason,
} from "./catalogAdapter";
import type { PlanAssetSummary, PlanExitRule, ReportReason } from "./types";

export interface TakeProfitBarProps {
  /** Asset entry from /summary plan.assets. Returns null when takeProfit is null. */
  asset: PlanAssetSummary;
  /** Optional exit rule from plan.settings.exit for sell share and repeat/stop labeling. */
  exitRule?: PlanExitRule;
  /** Optional signed report reason rendered directly through catalog.json. */
  reportReason?: ReportReason | null;
  /** Unix seconds from the signed v2 report checkedAt, kept separate from indexer price.updatedAt. */
  reportCheckedAt?: string | null;
  className?: string;
}

function formatNeutralUpLabel(upBpsRaw: string): string {
  const n = BigInt(upBpsRaw);
  if (n > 0n) return `Up ${formatBpsPercent(n)}`;
  if (n < 0n) return `Down ${formatBpsPercent(-n)}`;
  return "At cost basis";
}

function computeProgressPct(upBpsRaw: string | null | undefined, targetBpsRaw: string, reachedOrFinished: boolean): number {
  if (reachedOrFinished) return 100;
  if (!upBpsRaw) return 0;
  const up = BigInt(upBpsRaw);
  const target = BigInt(targetBpsRaw);
  if (target <= 0n || up <= 0n) return 0;
  if (up >= target) return 100;
  return Number((up * 10_000n) / target) / 100;
}

/**
 * Trench Digger v2 take-profit progress card.
 * Keeps signed report check time separate from indexer Chainlink price time and renders progress in neutral ink.
 */
export function TakeProfitBar({
  asset,
  exitRule,
  reportReason,
  reportCheckedAt,
  className = "",
}: TakeProfitBarProps) {
  const tp = asset.takeProfit;
  if (!tp) return null;

  const book = asset.book;
  const reachedOrFinished = tp.finished || tp.reached;
  const progressPct = computeProgressPct(book?.upBps, tp.targetBps, reachedOrFinished);
  const targetBps = BigInt(tp.targetBps);
  const basisE8 = book?.basisE8 ? BigInt(book.basisE8) : null;
  const targetValueE8 = basisE8 !== null ? (basisE8 * (10_000n + targetBps)) / 10_000n : null;

  const statusBadge = tp.finished
    ? { label: "Took profit", kind: "success" as const }
    : tp.reached
      ? { label: "Target reached", kind: "info" as const }
      : !book || book.fills === 0
        ? { label: "Waiting for buys", kind: "neutral" as const }
        : { label: "Tracking", kind: "neutral" as const };

  let leadSentence: string;
  if (reportReason) {
    leadSentence = renderCatalogReason(reportReason, "trench-digger");
  } else if (book?.upBps !== null && book?.upBps !== undefined && exitRule?.mode === "takeProfit") {
    leadSentence = renderCatalogReason(
      {
        code: "take-profit-waiting",
        fields: [
          { key: "asset", kind: "symbol", value: asset.asset.symbol },
          { key: "upNowPct", kind: "bps", value: book.upBps },
          { key: "targetPct", kind: "bps", value: tp.targetBps },
          { key: "share", kind: "bps", value: String(exitRule.sellSharePct * 100) },
        ],
      },
      "trench-digger",
    );
  } else {
    leadSentence = `Tracking ${asset.asset.symbol} toward +${formatBpsPercent(tp.targetBps)} above this plan's buys.`;
  }

  const leftMeterLabel =
    book?.upBps !== null && book?.upBps !== undefined
      ? formatNeutralUpLabel(book.upBps)
      : "No fills on this plan yet";
  const rightMeterLabel = `Target +${formatBpsPercent(tp.targetBps)}`;
  const sellShareNote =
    exitRule?.mode === "takeProfit"
      ? `${exitRule.sellSharePct}% share · ${exitRule.after === "stop" ? "stops after" : "repeats"}`
      : null;

  return (
    <section
      className={`plan-tp-card${className ? ` ${className}` : ""}`}
      aria-label={`Take profit for ${asset.asset.symbol}`}
    >
      <div className="plan-tp-head">
        <div>
          <span className="plan-watch-kicker">Take-profit goal · {asset.asset.symbol}</span>
          <h3>{leadSentence}</h3>
        </div>
        <Status label={statusBadge.label} kind={statusBadge.kind} />
      </div>

      <div className="plan-tp-meter-wrap">
        <div className="plan-tp-meter-labels">
          <span>{leftMeterLabel}</span>
          <span>{rightMeterLabel}</span>
        </div>
        <div
          className="plan-tp-track"
          role="progressbar"
          aria-label={`Take-profit progress for ${asset.asset.symbol}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progressPct)}
          aria-valuetext={`${leftMeterLabel} toward ${rightMeterLabel}`}
        >
          <div
            className={`plan-tp-fill${reachedOrFinished ? " is-reached" : ""}`}
            style={{ width: `${progressPct.toFixed(1)}%` }}
          />
        </div>
      </div>

      <div className="plan-tp-stats">
        <div className="plan-tp-stat">
          <small>Own buys cost basis</small>
          <strong>{book?.basisE8 ? formatPriceE8(book.basisE8) : "None yet"}</strong>
        </div>
        <div className="plan-tp-stat">
          <small>Position worth now</small>
          <strong>{book?.valueE8 ? formatPriceE8(book.valueE8) : "None yet"}</strong>
        </div>
        <div className="plan-tp-stat">
          <small>{sellShareNote ? `Sells at target · ${sellShareNote}` : "Sells at target"}</small>
          <strong>{targetValueE8 !== null ? formatPriceE8(targetValueE8) : `+${tp.upPct}%`}</strong>
        </div>
      </div>

      <p className="plan-tp-sources">
        {reportCheckedAt && <span>Signed check at {formatUtcClock(reportCheckedAt)}</span>}
        {asset.price?.updatedAt && <span>Indexer price at {formatUtcClock(asset.price.updatedAt)}</span>}
        {tp.sellAmountRaw !== "0" && (
          <span>
            Planned sell size: {formatTokenAmount(BigInt(tp.sellAmountRaw), asset.asset.decimals, asset.asset.symbol)}
          </span>
        )}
      </p>
    </section>
  );
}
