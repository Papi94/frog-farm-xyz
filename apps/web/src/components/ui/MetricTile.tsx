"use client";

import "@/styles/primitives.css";
import type { ReactNode } from "react";

export interface MetricTileProps {
  /** Short plain label describing the figure. */
  label: string;
  /** Primary formatted value rendered in neutral ink with tabular numerals. */
  value: ReactNode;
  /** Optional provenance badge shown next to the label, e.g. "On-chain" or "Chainlink · 12:47 UTC". */
  badge?: ReactNode;
  /** Optional supporting caption lines or structured breakdown rows. */
  children?: ReactNode;
  /** Compact layout for tight stat strips such as TakeProfitBar. */
  compact?: boolean;
  className?: string;
}

/** Unified neutral-ink metric tile shared across U2 living-plan cards and U3 vault money cards. */
export function MetricTile({
  label,
  value,
  badge,
  children,
  compact = false,
  className = "",
}: MetricTileProps) {
  return (
    <article
      className={`ff-metric-tile${compact ? " ff-metric-tile--compact" : ""}${className ? ` ${className}` : ""}`}
    >
      <div className="ff-metric-tile-head">
        <span className="ff-metric-tile-label">{label}</span>
        {badge}
      </div>
      <strong className="ff-metric-tile-value">{value}</strong>
      {children && <div className="ff-metric-tile-body">{children}</div>}
    </article>
  );
}

export interface MetricTileGridProps {
  columns?: 1 | 2 | 3 | 4;
  ariaLabel: string;
  children?: ReactNode;
  className?: string;
}

/** Responsive grid wrapper for MetricTile collections. */
export function MetricTileGrid({
  columns = 3,
  ariaLabel,
  children,
  className = "",
}: MetricTileGridProps) {
  return (
    <div
      className={`ff-metric-grid ff-metric-grid--${columns}${className ? ` ${className}` : ""}`}
      role="group"
      aria-label={ariaLabel}
    >
      {children}
    </div>
  );
}
