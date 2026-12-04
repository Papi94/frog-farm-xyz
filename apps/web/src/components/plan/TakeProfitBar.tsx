"use client";

import "@/styles/plan.css";
import { formatTokenAmount } from "@/lib/format";
import { Meter } from "../ui/Meter";
import { MetricTile, MetricTileGrid } from "../ui/MetricTile";
import { Status } from "../ui";
import { formatBpsPercent, formatPriceE8, formatUtcClock } from "./catalogAdapter";
import type { PlanAssetSummary, PlanExitRule } from "./types";

export type TakeProfitValuationState =
  | { kind: "priced" }
  | { kind: "not-priced"; tokenSymbol?: string; reason?: string }
  | { kind: "unavailable" };

export interface TakeProfitBarProps {
  /** Asset entry from /summary plan.assets. Returns null when takeProfit is null. */
  asset: PlanAssetSummary;
  /** Optional exit rule from plan.settings.exit for sell share and repeat/stop labeling. */
  exitRule?: PlanExitRule;
  /** Optional typed valuation state from cost-basis progress when a token has no feed (not-priced). */
  valuation?: TakeProfitValuationState;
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
 * Trench Digger v2 take-profit progress card built on the shared Meter and MetricTile primitives.
 * Keeps signed report check time separate from indexer Chainlink price time and renders progress in neutral ink.
 */
export function TakeProfitBar({
  asset,
  exitRule,
  valuation,
  reportCheckedAt,
  className = "",
}: TakeProfitBarProps) {
  const tp = asset.takeProfit;
  if (!tp) return null;

  const book = asset.book;
  const hasFills = Boolean(book && book.fills > 0);
  const hasUpBps = book?.upBps !== null && book?.upBps !== undefined;
  const notPriced = valuation?.kind === "not-priced";
  const notPricedToken = valuation?.kind === "not-priced" ? valuation.tokenSymbol ?? asset.asset.symbol : asset.asset.symbol;
  const priceUnavailable = hasFills && !hasUpBps && !notPriced;

  const reachedOrFinished = tp.finished || tp.reached;
  const progressPct = computeProgressPct(book?.upBps, tp.targetBps, reachedOrFinished);
  const targetBps = BigInt(tp.targetBps);
  const basisE8 = book?.basisE8 ? BigInt(book.basisE8) : null;
  const targetValueE8 = basisE8 !== null ? (basisE8 * (10_000n + targetBps)) / 10_000n : null;

  const statusBadge = tp.finished
    ? { label: "Took profit", kind: "success" as const }
    : tp.reached
      ? { label: "Target reached", kind: "info" as const }
      : !hasFills
        ? { label: "Waiting for buys", kind: "neutral" as const }
        : notPriced
          ? { label: "Not priced", kind: "neutral" as const }
          : priceUnavailable
            ? { label: "Price unavailable right now", kind: "warning" as const }
            : { label: "Tracking", kind: "neutral" as const };

  const leftMeterLabel = hasUpBps
    ? formatNeutralUpLabel(book!.upBps!)
    : !hasFills
      ? "No fills on this plan yet"
      : notPriced
        ? `Not priced · ${notPricedToken}`
        : "Price unavailable right now";
  const rightMeterLabel = `Target +${formatBpsPercent(tp.targetBps)}`;
  const sellShareNote =
    exitRule?.mode === "takeProfit"
      ? `${exitRule.sellSharePct}% share · ${exitRule.after === "stop" ? "stops after" : "repeats"}`
      : null;

  return (
    <section
      className={`plan-tp-card${className ? ` ${className}` : ""}`}
      aria-label={`Take-profit goal for ${asset.asset.symbol}`}
    >
      <div className="plan-tp-head">
        <div>
          <span className="plan-watch-kicker">{asset.asset.symbol}</span>
          <h3>Take-profit goal</h3>
        </div>
        <Status label={statusBadge.label} kind={statusBadge.kind} />
      </div>

      <Meter
        percent={progressPct}
        role="progressbar"
        tone={reachedOrFinished ? "complete" : "progress"}
        label={leftMeterLabel}
        rightHeader={rightMeterLabel}
        targetPct={100}
        targetLabel={rightMeterLabel}
        ariaLabel={`Take-profit progress for ${asset.asset.symbol}`}
        ariaValueText={`${leftMeterLabel} toward ${rightMeterLabel}`}
      />

      <MetricTileGrid columns={3} ariaLabel={`Take-profit breakdown for ${asset.asset.symbol}`}>
        <MetricTile
          compact
          label="Own buys cost basis"
          value={book?.basisE8 ? formatPriceE8(book.basisE8) : "None yet"}
        />
        <MetricTile
          compact
          label="Position worth now"
          value={
            book?.valueE8
              ? formatPriceE8(book.valueE8)
              : notPriced
                ? `Not priced · ${notPricedToken}`
                : hasFills
                  ? "Price unavailable right now"
                  : "None yet"
          }
        />
        <MetricTile
          compact
          label={sellShareNote ? `Sells at target · ${sellShareNote}` : "Sells at target"}
          value={targetValueE8 !== null ? formatPriceE8(targetValueE8) : `+${tp.upPct}%`}
        />
      </MetricTileGrid>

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
