"use client";

import "@/styles/primitives.css";
import type { ReactNode } from "react";

export type MeterTone = "progress" | "complete" | "budget" | "over" | "share";

export interface MeterProps {
  /** Current percentage fill in the range 0..100 (clamped visually). */
  percent: number;
  /** Accessible label for the meter or progress bar. */
  ariaLabel: string;
  /** Accessible text description read by assistive technology. */
  ariaValueText?: string;
  /** ARIA role: "progressbar" for goal/term progress, "meter" for budget or share gauges. */
  role?: "progressbar" | "meter";
  /** Visual tone using strictly existing storybook CSS tokens. */
  tone?: MeterTone;
  /** Optional header label shown above the left side of the track. */
  label?: ReactNode;
  /** Optional header readout or badges shown above the right side of the track. */
  rightHeader?: ReactNode;
  /** Optional vertical target tick mark positioned at 0..100% along the track. */
  targetPct?: number;
  /** Optional accessible title for the target tick. */
  targetLabel?: string;
  /** Optional caption beneath the left side of the track. */
  leftCaption?: ReactNode;
  /** Optional caption beneath the right side of the track. */
  rightCaption?: ReactNode;
  className?: string;
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

/**
 * Unified storybook progress and ratio meter shared across PlanStory, TakeProfitBar, and PlanResults.
 * Supports take-profit progress, budget spent, term progress, and Weathervane asset share with an optional target tick.
 */
export function Meter({
  percent,
  ariaLabel,
  ariaValueText,
  role = "meter",
  tone = "progress",
  label,
  rightHeader,
  targetPct,
  targetLabel,
  leftCaption,
  rightCaption,
  className = "",
}: MeterProps) {
  const clamped = clampPct(percent);
  const clampedTarget = targetPct !== undefined ? clampPct(targetPct) : undefined;
  const toneClass = tone === "progress" ? "" : ` is-${tone}`;

  return (
    <div className={`ff-meter${className ? ` ${className}` : ""}`} data-meter-tone={tone}>
      {(label || rightHeader) && (
        <div className="ff-meter-head">
          {label && <span className="ff-meter-label">{label}</span>}
          {rightHeader && <span className="ff-meter-value">{rightHeader}</span>}
        </div>
      )}

      <div className="ff-meter-track-wrap">
        <div
          className="ff-meter-track"
          role={role}
          aria-label={ariaLabel}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(clamped)}
          aria-valuetext={ariaValueText}
        >
          <div className={`ff-meter-fill${toneClass}`} style={{ width: `${clamped.toFixed(1)}%` }} />
        </div>
        {clampedTarget !== undefined && (
          <span
            className={`ff-meter-tick${clampedTarget >= 99 ? " is-end" : ""}`}
            style={{ left: `${clampedTarget.toFixed(1)}%` }}
            title={targetLabel}
            aria-hidden="true"
            data-target-pct={Math.round(clampedTarget)}
          />
        )}
      </div>

      {(leftCaption || rightCaption) && (
        <div className="ff-meter-captions">
          <span>{leftCaption}</span>
          <span>{rightCaption}</span>
        </div>
      )}
    </div>
  );
}
