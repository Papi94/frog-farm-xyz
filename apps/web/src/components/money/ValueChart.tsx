"use client";

import { useId, useMemo, useState } from "react";
import { Icon } from "@/components/icons";
import { Status } from "@/components/ui";
import { shortAddress } from "@/lib/format";
import {
  formatExplorerTxUrl,
  formatFarmhandName,
  formatPriceE8,
  formatTokenRaw,
  formatUsdE6,
  formatUtcCompact,
  formatUtcDateTime,
  formatUtcShortDate,
  formatUtcTime,
} from "./format";
import type {
  HistoryMarker,
  HistoryRange,
  SummaryTokenBalance,
  VaultHistoryV1,
} from "./types";

const RANGE_LABELS: Record<HistoryRange, string> = {
  "24h": "24H",
  "7d": "7D",
  "30d": "30D",
  all: "All",
};

/** Default range chips shown on Vault value over time (24H, 7D, 30D, and All). */
export const DEFAULT_CHART_RANGES: readonly HistoryRange[] = ["24h", "7d", "30d", "all"];

const RANGE_SECONDS: Record<Exclude<HistoryRange, "all">, number> = {
  "24h": 86_400,
  "7d": 7 * 86_400,
  "30d": 30 * 86_400,
};

export interface HistoryCoverageInfo {
  kind: "empty" | "unpriced" | "single-point" | "short" | "full";
  summary: string | null;
}

function formatCoveredSpan(seconds: number): string {
  if (seconds < 3_600) return "under 1 hour";
  if (seconds < 86_400) {
    const hours = Math.max(1, Math.round(seconds / 3_600));
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  const days = Math.max(1, Math.round(seconds / 86_400));
  return `${days} ${days === 1 ? "day" : "days"}`;
}

/**
 * Classifies how much real history exists in the returned /history response so empty, unpriced,
 * single-snapshot, and shorter-than-window ranges are labelled honestly instead of implied full.
 */
export function describeHistoryCoverage(history: VaultHistoryV1): HistoryCoverageInfo {
  if (history.points.length === 0) {
    return { kind: "empty", summary: "No chart history in this range yet." };
  }
  const priced = history.points.filter((point) => point.vaultValueUsdE6 !== null);
  if (priced.length === 0) {
    return {
      kind: "unpriced",
      summary: "No priced vault snapshots in this range yet. Missing Chainlink prices are left blank instead of estimated.",
    };
  }
  if (history.points.length === 1 || priced.length === 1) {
    return {
      kind: "single-point",
      summary: "Showing 1 priced snapshot in this range so far. A line appears after the next indexed update.",
    };
  }
  if (history.range !== "all") {
    const times = history.points.map((point) => Number(point.t)).filter((n) => Number.isFinite(n));
    if (times.length >= 2) {
      const span = Math.max(...times) - Math.min(...times);
      const expected = RANGE_SECONDS[history.range];
      if (span < expected / 2) {
        return {
          kind: "short",
          summary: `Vault history covers ${formatCoveredSpan(span)} in this ${RANGE_LABELS[history.range]} window so far.`,
        };
      }
    }
  }
  return { kind: "full", summary: null };
}

const SVG_W = 760;
const SVG_H = 236;
const PAD_L = 72;
const PAD_R = 36;
const PAD_T = 22;
const PAD_B = 34;
const PLOT_W = SVG_W - PAD_L - PAD_R;
const PLOT_H = SVG_H - PAD_T - PAD_B;

export interface ValueChartProps {
  history: VaultHistoryV1;
  /** Optional token metadata from summary.money.byToken so marker raw amounts show symbols and decimals. */
  tokens?: readonly Pick<SummaryTokenBalance, "token" | "symbol" | "decimals">[];
  /** True on testnets so USD values carry an explicit testnet label. */
  testnet?: boolean;
  /** Callback when a range chip is clicked. */
  onRangeChange?: (range: HistoryRange) => void;
  /** Range chips to display; defaults to 24H, 7D, 30D, and All. */
  ranges?: readonly HistoryRange[];
  /** Optional explorer base URL for marker transaction links. */
  explorerBaseUrl?: string;
}

interface TokenLookup {
  symbol: string;
  decimals?: number;
}

function buildTokenLookup(
  history: VaultHistoryV1,
  tokens?: readonly Pick<SummaryTokenBalance, "token" | "symbol" | "decimals">[],
): Map<string, TokenLookup> {
  const map = new Map<string, TokenLookup>();
  for (const feed of history.feeds) {
    map.set(feed.token.toLowerCase(), { symbol: feed.symbol });
  }
  if (tokens) {
    for (const token of tokens) {
      map.set(token.token.toLowerCase(), { symbol: token.symbol, decimals: token.decimals });
    }
  }
  return map;
}

function formatMarkerAmount(raw: string | undefined, tokenAddr: string | undefined, lookup: Map<string, TokenLookup>): string {
  if (!raw) return "";
  const meta = tokenAddr ? lookup.get(tokenAddr.toLowerCase()) : undefined;
  if (meta?.decimals !== undefined) {
    return formatTokenRaw(raw, meta.decimals, meta.symbol);
  }
  if (meta?.symbol) {
    return `${raw} raw ${meta.symbol}`;
  }
  return tokenAddr ? `${raw} raw ${shortAddress(tokenAddr)}` : raw;
}

export function describeHistoryMarker(
  marker: HistoryMarker,
  lookup: Map<string, TokenLookup>,
): { kindLabel: string; headline: string } {
  const farmhand = marker.farmhand ? formatFarmhandName(marker.farmhand, "hosted") : null;
  switch (marker.kind) {
    case "deposit":
      return {
        kindLabel: "Deposit",
        headline: `Deposited ${formatMarkerAmount(marker.amountRaw, marker.token, lookup)}`,
      };
    case "withdraw":
      return {
        kindLabel: "Withdrawal",
        headline: `Withdrew ${formatMarkerAmount(marker.amountRaw, marker.token, lookup)}`,
      };
    case "buy":
      return {
        kindLabel: farmhand ? `${farmhand} buy` : "Buy",
        headline: `Bought ${formatMarkerAmount(marker.amountOut, marker.tokenOut, lookup)} with ${formatMarkerAmount(marker.amountIn, marker.tokenIn, lookup)}`,
      };
    case "sell":
      return {
        kindLabel: farmhand ? `${farmhand} sell` : "Sell",
        headline: `Sold ${formatMarkerAmount(marker.amountIn, marker.tokenIn, lookup)} for ${formatMarkerAmount(marker.amountOut, marker.tokenOut, lookup)}`,
      };
    case "hire":
      return {
        kindLabel: "Plan started",
        headline: farmhand ? `Started ${farmhand} plan` : "Started plan on vault",
      };
    case "stop":
      return {
        kindLabel: "Plan stopped",
        headline: farmhand ? `Stopped ${farmhand} plan` : "Stopped plan on vault",
      };
  }
}

function toDollars(usdE6: string): number {
  return Number(BigInt(usdE6)) / 1_000_000;
}

function formatAxisDollar(dollars: number): string {
  const abs = Math.abs(dollars);
  const rounded = abs >= 100 ? Math.round(abs) : Math.round(abs * 100) / 100;
  const text = abs >= 100
    ? rounded.toLocaleString("en-US", { maximumFractionDigits: 0 })
    : rounded.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return dollars < 0 ? `-$${text}` : `$${text}`;
}

/**
 * Hand-rolled responsive SVG chart for GET /v1/vaults/{vault}/history with zero external chart dependencies.
 * Plots Vault value, Net deposited step line, optional If just held comparison, stale feed gaps, and event markers.
 */
export function ValueChart({
  history,
  tokens,
  testnet = false,
  onRangeChange,
  ranges = DEFAULT_CHART_RANGES,
  explorerBaseUrl,
}: ValueChartProps) {
  const rawId = useId();
  const gradientId = `ff-val-fill-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [showHeldLine, setShowHeldLine] = useState(false);
  const [selectedMarkerIdx, setSelectedMarkerIdx] = useState<number | null>(null);

  const tokenLookup = useMemo(() => buildTokenLookup(history, tokens), [history, tokens]);

  const effectiveMarkerIdx =
    selectedMarkerIdx !== null && selectedMarkerIdx < history.markers.length
      ? selectedMarkerIdx
      : history.markers.length > 0
        ? history.markers.length - 1
        : null;
  const activeMarker = effectiveMarkerIdx !== null ? history.markers[effectiveMarkerIdx] : null;

  const hasHeldSeries = history.points.some((point) => point.holdDepositsUsdE6 !== null);

  const geometry = useMemo(() => {
    if (history.points.length === 0) return null;

    const times = [
      Number(history.fromTime),
      Number(history.toTime),
      ...history.points.map((p) => Number(p.t)),
      ...history.markers.map((m) => Number(m.t)),
    ].filter((n) => Number.isFinite(n));
    const minT = Math.min(...times);
    const maxT = Math.max(...times);
    const spanT = maxT > minT ? maxT - minT : 1;
    const xOf = (tSec: number) => PAD_L + ((tSec - minT) / spanT) * PLOT_W;

    const values: number[] = [];
    for (const p of history.points) {
      values.push(toDollars(p.netDepositedUsdE6));
      if (p.vaultValueUsdE6 !== null) values.push(toDollars(p.vaultValueUsdE6));
      if (showHeldLine && p.holdDepositsUsdE6 !== null) values.push(toDollars(p.holdDepositsUsdE6));
    }
    for (const m of history.markers) {
      if (m.vaultValueUsdE6 !== null) values.push(toDollars(m.vaultValueUsdE6));
    }

    const rawMin = values.length > 0 ? Math.min(...values) : 0;
    const rawMax = values.length > 0 ? Math.max(...values) : 100;
    const pad = rawMax > rawMin ? (rawMax - rawMin) * 0.18 : Math.max(25, Math.abs(rawMax) * 0.15);
    const yMin = Math.max(0, rawMin - pad);
    const yMax = rawMax + pad;
    const spanY = yMax > yMin ? yMax - yMin : 1;
    const yOf = (dollars: number) => PAD_T + PLOT_H - ((dollars - yMin) / spanY) * PLOT_H;

    // 4 horizontal grid ticks
    const yTicks = [0, 1, 2, 3].map((idx) => {
      const value = yMin + ((3 - idx) / 3) * (yMax - yMin);
      return { value, y: yOf(value), label: formatAxisDollar(value) };
    });

    // X-axis ticks (1 when all points share one timestamp, otherwise up to 5)
    // Include time when a multi-day range covers less than 48 hours so ticks never repeat the same date.
    const formatTick = (ts: number) =>
      history.range === "24h"
        ? formatUtcTime(ts)
        : spanT < 2 * 86_400
          ? formatUtcCompact(ts)
          : formatUtcShortDate(ts);
    const tickCount = spanT <= 1 ? 1 : 5;
    const xTicks =
      tickCount === 1
        ? [{ t: minT, x: PAD_L + PLOT_W / 2, label: formatTick(minT) }]
        : Array.from({ length: tickCount }, (_, idx) => {
            const t = Math.round(minT + (idx / (tickCount - 1)) * spanT);
            return { t, x: xOf(t), label: formatTick(t) };
          });

    // Net deposited step polyline
    const stepCoords: string[] = [];
    history.points.forEach((p, idx) => {
      const x = xOf(Number(p.t));
      const y = yOf(toDollars(p.netDepositedUsdE6));
      if (idx > 0) {
        const prevY = yOf(toDollars(history.points[idx - 1].netDepositedUsdE6));
        stepCoords.push(`${x.toFixed(1)},${prevY.toFixed(1)}`);
      }
      stepCoords.push(`${x.toFixed(1)},${y.toFixed(1)}`);
    });

    // Vault value contiguous non-null segments + partial price points + stale gap bands
    const valueSegments: Array<Array<{ x: number; y: number }>> = [];
    let currentSeg: Array<{ x: number; y: number }> = [];
    const partialPoints: Array<{ x: number; y: number; t: string; staleTokens: readonly string[] }> = [];
    const staleBands: Array<{ x1: number; x2: number; staleTokens: readonly string[] }> = [];

    history.points.forEach((p, idx) => {
      const x = xOf(Number(p.t));
      if (p.vaultValueUsdE6 !== null) {
        const y = yOf(toDollars(p.vaultValueUsdE6));
        currentSeg.push({ x, y });
        if (p.partial) {
          partialPoints.push({ x, y, t: p.t, staleTokens: p.staleTokens });
        }
      } else {
        if (currentSeg.length > 0) {
          valueSegments.push(currentSeg);
          currentSeg = [];
        }
        const prevX = idx > 0 ? xOf(Number(history.points[idx - 1].t)) : Math.max(PAD_L, x - 36);
        const nextX =
          idx < history.points.length - 1 ? xOf(Number(history.points[idx + 1].t)) : Math.min(PAD_L + PLOT_W, x);
        staleBands.push({
          x1: Math.min(prevX, nextX),
          x2: Math.max(prevX + 24, nextX),
          staleTokens: p.staleTokens,
        });
      }
    });
    if (currentSeg.length > 0) valueSegments.push(currentSeg);

    // Optional "If just held" segments
    const heldSegments: Array<Array<{ x: number; y: number }>> = [];
    if (showHeldLine) {
      let curHeld: Array<{ x: number; y: number }> = [];
      for (const p of history.points) {
        if (p.holdDepositsUsdE6 !== null) {
          curHeld.push({ x: xOf(Number(p.t)), y: yOf(toDollars(p.holdDepositsUsdE6)) });
        } else if (curHeld.length > 0) {
          heldSegments.push(curHeld);
          curHeld = [];
        }
      }
      if (curHeld.length > 0) heldSegments.push(curHeld);
    }

    const plottedMarkers = history.markers
      .map((marker, idx) => {
        if (marker.vaultValueUsdE6 === null) return null;
        return {
          idx,
          marker,
          x: xOf(Number(marker.t)),
          y: yOf(toDollars(marker.vaultValueUsdE6)),
        };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

    return {
      yTicks,
      xTicks,
      stepPoints: stepCoords.join(" "),
      valueSegments,
      partialPoints,
      heldSegments,
      staleBands,
      plottedMarkers,
    };
  }, [history, showHeldLine]);

  const staleBandTokenNames = useMemo(() => {
    const names = new Set<string>();
    for (const band of geometry?.staleBands ?? []) {
      for (const addr of band.staleTokens) {
        const meta = tokenLookup.get(addr.toLowerCase());
        names.add(meta?.symbol ?? shortAddress(addr));
      }
    }
    return [...names];
  }, [geometry, tokenLookup]);
  const hasRenderedStaleBands = (geometry?.staleBands.length ?? 0) > 0;

  const partialPointTokenNames = useMemo(() => {
    const names = new Set<string>();
    for (const pt of geometry?.partialPoints ?? []) {
      for (const addr of pt.staleTokens) {
        const meta = tokenLookup.get(addr.toLowerCase());
        names.add(meta?.symbol ?? shortAddress(addr));
      }
    }
    return [...names];
  }, [geometry, tokenLookup]);
  const hasRenderedPartialPoints = (geometry?.partialPoints.length ?? 0) > 0;

  const activeMarkerInfo = activeMarker ? describeHistoryMarker(activeMarker, tokenLookup) : null;
  const activeMarkerTxUrl = activeMarker ? formatExplorerTxUrl(explorerBaseUrl, activeMarker.txHash) : undefined;
  const baseY = PAD_T + PLOT_H;
  const coverage = useMemo(() => describeHistoryCoverage(history), [history]);
  const canTryAll = history.range !== "all" && Boolean(onRangeChange) && ranges.includes("all");

  return (
    <section className="vault-ledger" aria-label="Vault value over time">
      <header className="vault-ledger-rail money-chart-rail">
        <div className="money-chart-title">
          <h2>
            <Icon name="activity" /> Vault value over time
          </h2>
          <div className="actions">
            <span className="small muted">On-chain balances · Chainlink rounds</span>
            {testnet && <Status label="Testnet USD" kind="warning" />}
          </div>
        </div>

        <div className="game-segment" role="group" aria-label="Chart time range">
          {ranges.map((rangeKey) => {
            const active = history.range === rangeKey;
            return (
              <button
                key={rangeKey}
                type="button"
                className={`game-segment-btn ${active ? "is-active" : ""}`}
                aria-pressed={active}
                disabled={!onRangeChange && !active}
                onClick={() => onRangeChange?.(rangeKey)}
              >
                {RANGE_LABELS[rangeKey]}
              </button>
            );
          })}
        </div>
      </header>

      <div className="money-chart-body">
        <div className="money-chart-legend">
          <div className="money-chart-legend-items">
            <span className="money-chart-legend-item">
              <span className="money-chart-swatch money-chart-swatch-value" aria-hidden="true" />
              Vault value
            </span>
            <span className="money-chart-legend-item">
              <span className="money-chart-swatch money-chart-swatch-deposited" aria-hidden="true" />
              Net deposited
            </span>
            {hasHeldSeries && (
              <button
                type="button"
                className="text-link small"
                aria-pressed={showHeldLine}
                onClick={() => setShowHeldLine((prev) => !prev)}
              >
                {showHeldLine ? "Hide if just held" : "Show if just held"}
              </button>
            )}
            <span className="money-chart-legend-item">
              <svg className="money-chart-legend-icon" viewBox="0 0 14 14" width={14} height={14} aria-hidden="true">
                <circle cx={7} cy={7} r={5} className="money-chart-marker-deposit" />
              </svg>
              Deposit
            </span>
            <span className="money-chart-legend-item">
              <svg className="money-chart-legend-icon" viewBox="0 0 14 14" width={14} height={14} aria-hidden="true">
                <rect x={2} y={2} width={10} height={10} rx={2} className="money-chart-marker-withdraw" />
              </svg>
              Withdrawal
            </span>
            <span className="money-chart-legend-item">
              <svg className="money-chart-legend-icon" viewBox="0 0 14 14" width={14} height={14} aria-hidden="true">
                <polygon points="7,1.5 12.5,12 1.5,12" className="money-chart-marker-buy" />
              </svg>
              Buy
            </span>
            <span className="money-chart-legend-item">
              <svg className="money-chart-legend-icon" viewBox="0 0 14 14" width={14} height={14} aria-hidden="true">
                <polygon points="7,12.5 12.5,2 1.5,2" className="money-chart-marker-sell" />
              </svg>
              Sell
            </span>
            {hasRenderedPartialPoints && (
              <span className="money-chart-legend-item">
                <svg className="money-chart-legend-icon" viewBox="0 0 14 14" width={14} height={14} aria-hidden="true">
                  <circle cx={7} cy={7} r={4.5} className="money-chart-partial-dot" />
                </svg>
                Partial price
              </span>
            )}
          </div>
          <span className="small muted mono">
            {formatUtcShortDate(history.fromTime)} to {formatUtcShortDate(history.toTime)} UTC
          </span>
        </div>

        {!geometry ? (
          <div className="barn-stock-preview money-chart-empty" role="status">
            <strong>No chart history in this range yet.</strong>
            <p className="small muted">
              Range window: {formatUtcDateTime(history.fromTime)} to {formatUtcDateTime(history.toTime)}.
              {history.feeds.length > 0
                ? ` Tracked Chainlink feeds: ${history.feeds.map((f) => f.symbol).join(", ")}.`
                : ""}
            </p>
            {canTryAll && (
              <div className="actions">
                <button
                  type="button"
                  className="btn btn-secondary btn-small"
                  onClick={() => onRangeChange?.("all")}
                >
                  View All history
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="money-chart-svg-wrap">
            <svg
              className="money-chart-svg"
              viewBox={`0 0 ${SVG_W} ${SVG_H}`}
              role="img"
              aria-label={`Vault value over time from ${formatUtcShortDate(history.fromTime)} to ${formatUtcShortDate(history.toTime)}`}
            >
              <defs>
                <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" className="money-chart-area-top" />
                  <stop offset="100%" className="money-chart-area-bottom" />
                </linearGradient>
              </defs>

              {geometry.staleBands.map((band, idx) => (
                <g key={`stale-${idx}`}>
                  <rect
                    x={band.x1}
                    y={PAD_T}
                    width={Math.max(24, band.x2 - band.x1)}
                    height={PLOT_H}
                    className="money-chart-stale-band"
                  />
                  <text
                    x={band.x1 + Math.max(24, band.x2 - band.x1) / 2}
                    y={PAD_T + 18}
                    textAnchor="middle"
                    className="money-chart-stale-label"
                  >
                    Price feed stale
                  </text>
                </g>
              ))}

              <g className="money-chart-grid">
                {geometry.yTicks.map((tick, idx) => (
                  <line key={`y-${idx}`} x1={PAD_L} y1={tick.y} x2={SVG_W - PAD_R} y2={tick.y} />
                ))}
              </g>

              <g className="money-chart-axis" textAnchor="end">
                {geometry.yTicks.map((tick, idx) => (
                  <text key={`yl-${idx}`} x={PAD_L - 10} y={tick.y + 4}>
                    {tick.label}
                  </text>
                ))}
              </g>

              <g className="money-chart-axis">
                {geometry.xTicks.map((tick, idx) => (
                  <text
                    key={`xl-${idx}`}
                    x={tick.x}
                    y={SVG_H - 10}
                    textAnchor={
                      geometry.xTicks.length <= 1
                        ? "middle"
                        : idx === 0
                          ? "start"
                          : idx === geometry.xTicks.length - 1
                            ? "end"
                            : "middle"
                    }
                  >
                    {tick.label}
                  </text>
                ))}
              </g>

              {geometry.stepPoints && (
                <polyline points={geometry.stepPoints} className="money-chart-line-deposited" />
              )}

              {geometry.heldSegments.map((seg, idx) =>
                seg.length >= 2 ? (
                  <polyline
                    key={`held-${idx}`}
                    points={seg.map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(" ")}
                    className="money-chart-line-held"
                  />
                ) : null,
              )}

              {geometry.valueSegments.map((seg, idx) => {
                if (seg.length === 1) {
                  return (
                    <circle
                      key={`val-pt-${idx}`}
                      cx={seg[0].x}
                      cy={seg[0].y}
                      r={5}
                      className="money-chart-value-dot"
                    />
                  );
                }
                const lineStr = seg.map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(" ");
                const areaStr = `${lineStr} ${seg[seg.length - 1].x.toFixed(1)},${baseY.toFixed(1)} ${seg[0].x.toFixed(1)},${baseY.toFixed(1)}`;
                return (
                  <g key={`val-seg-${idx}`}>
                    <polygon points={areaStr} fill={`url(#${gradientId})`} />
                    <polyline points={lineStr} className="money-chart-line-value" />
                  </g>
                );
              })}

              {geometry.partialPoints.map((pt, idx) => (
                <circle
                  key={`partial-${pt.t}-${idx}`}
                  cx={pt.x}
                  cy={pt.y}
                  r={4.5}
                  className="money-chart-partial-dot"
                >
                  <title>{`Partial price total at ${formatUtcDateTime(pt.t)}`}</title>
                </circle>
              ))}

              {geometry.plottedMarkers.map(({ idx, marker, x, y }) => {
                const selected = idx === effectiveMarkerIdx;
                const info = describeHistoryMarker(marker, tokenLookup);
                const select = () => setSelectedMarkerIdx(idx);
                return (
                  <g
                    key={`marker-${marker.txHash}-${idx}`}
                    className="money-chart-marker-hit"
                    role="button"
                    tabIndex={0}
                    aria-label={`${info.kindLabel} on ${formatUtcShortDate(marker.t)}: ${info.headline}`}
                    aria-pressed={selected}
                    onClick={select}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        select();
                      }
                    }}
                  >
                    {selected && <circle cx={x} cy={y} r={12} className="money-chart-marker-halo" />}
                    {marker.kind === "deposit" ? (
                      <circle cx={x} cy={y} r={6} className="money-chart-marker-deposit" />
                    ) : marker.kind === "withdraw" ? (
                      <rect x={x - 5.5} y={y - 5.5} width={11} height={11} rx={2} className="money-chart-marker-withdraw" />
                    ) : marker.kind === "buy" ? (
                      <polygon
                        points={`${x},${y - 7} ${x + 6.5},${y + 5} ${x - 6.5},${y + 5}`}
                        className="money-chart-marker-buy"
                      />
                    ) : marker.kind === "sell" ? (
                      <polygon
                        points={`${x},${y + 7} ${x + 6.5},${y - 5} ${x - 6.5},${y - 5}`}
                        className="money-chart-marker-sell"
                      />
                    ) : (
                      <polygon
                        points={`${x},${y - 6.5} ${x + 6.5},${y} ${x},${y + 6.5} ${x - 6.5},${y}`}
                        className="money-chart-marker-plan"
                      />
                    )}
                  </g>
                );
              })}
            </svg>
          </div>
        )}

        {geometry && coverage.summary && (
          <p className="small muted" role="status" data-chart-coverage={coverage.kind}>
            {coverage.summary}
          </p>
        )}

        {activeMarker && activeMarkerInfo && (
          <div className="barn-stock-preview money-chart-inspector" role="region" aria-label="Selected chart event">
            <div className="money-tile-head">
              <span className="fh-qa-kicker">
                {formatUtcDateTime(activeMarker.t)} · {activeMarkerInfo.kindLabel}
              </span>
              <span className="small muted">Block {activeMarker.block}</span>
            </div>
            <strong>{activeMarkerInfo.headline}</strong>
            <p className="small muted mono">
              {activeMarker.vaultValueUsdE6 !== null ? `Vault ${formatUsdE6(activeMarker.vaultValueUsdE6)} · ` : ""}
              {activeMarker.priceE8 ? `Chainlink ${formatPriceE8(activeMarker.priceE8)} · ` : ""}
              Block {activeMarker.block} · Tx{" "}
              {activeMarkerTxUrl ? (
                <a className="text-link" href={activeMarkerTxUrl} target="_blank" rel="noreferrer">
                  {shortAddress(activeMarker.txHash)}
                </a>
              ) : (
                shortAddress(activeMarker.txHash)
              )}
            </p>
            {activeMarker.roundId && (
              <details className="game-fine-print">
                <summary>Read the fine print</summary>
                <div className="game-fine-print-body">
                  <p className="small mono">Chainlink round {activeMarker.roundId}</p>
                </div>
              </details>
            )}
          </div>
        )}

        {hasRenderedStaleBands && (
          <p className="small muted">
            Price feed stale during shaded window
            {staleBandTokenNames.length > 0 ? `: ${staleBandTokenNames.join(", ")}.` : "."} Missing prices are left blank instead of estimated.
          </p>
        )}

        {hasRenderedPartialPoints && (
          <p className="small muted">
            Partial price points exclude tokens without a fresh Chainlink feed
            {partialPointTokenNames.length > 0 ? `: ${partialPointTokenNames.join(", ")}.` : "."}
          </p>
        )}

        <footer className="money-chart-foot">
          <span className="small muted">
            Net deposited steps up on deposits and down on withdrawals.
          </span>
        </footer>
      </div>
    </section>
  );
}
