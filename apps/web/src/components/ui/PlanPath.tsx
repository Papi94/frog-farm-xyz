"use client";

import "@/styles/primitives.css";

export interface PlanPathStep {
  /** Primary plain value for this beat. */
  value: string;
  /** Optional secondary detail line, e.g. the next signed trigger under Right now. */
  detail?: string | null;
}

export interface PlanPathProps {
  started: PlanPathStep;
  rightNow: PlanPathStep;
  howItEnds: PlanPathStep;
  /** Highlights the current beat; defaults to "right-now". */
  activeBeat?: "started" | "right-now" | "how-it-ends";
  ariaLabel?: string;
  className?: string;
}

/**
 * Unified 3-beat plan strip shared across PlanStory (U2) and PlanResults (U3).
 * Always renders the same labels and order: Started, Right now, How it ends.
 */
export function PlanPath({
  started,
  rightNow,
  howItEnds,
  activeBeat = "right-now",
  ariaLabel = "Plan path",
  className = "",
}: PlanPathProps) {
  const beats = [
    { id: "started" as const, num: "1", label: "Started", step: started },
    { id: "right-now" as const, num: "2", label: "Right now", step: rightNow },
    { id: "how-it-ends" as const, num: "3", label: "How it ends", step: howItEnds },
  ];

  return (
    <dl className={`ff-plan-path${className ? ` ${className}` : ""}`} aria-label={ariaLabel}>
      {beats.map((beat) => {
        const active = beat.id === activeBeat;
        return (
          <div
            key={beat.id}
            className={`ff-plan-path-step${active ? " is-active" : ""}`}
            data-beat={beat.id}
            aria-current={active ? "step" : undefined}
          >
            <dt className="ff-plan-path-label">
              <span className="ff-plan-path-num" aria-hidden="true">
                {beat.num}
              </span>
              <span>{beat.label}</span>
            </dt>
            <dd className="ff-plan-path-body">
              <strong className="ff-plan-path-value">{beat.step.value}</strong>
              {beat.step.detail && <span className="ff-plan-path-detail">{beat.step.detail}</span>}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
