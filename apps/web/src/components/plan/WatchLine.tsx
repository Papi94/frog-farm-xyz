"use client";

import "@/styles/plan.css";
import { Icon, type IconName } from "../icons";
import { Kv } from "../ui";
import { formatCatalogField, renderCatalogReason } from "./catalogAdapter";
import type { ReportReason } from "./types";

export interface WatchLineProps {
  /** Signed watch[] entries from the latest v2 report, rendered verbatim through catalog.json. */
  watch: readonly ReportReason[];
  /** Strategy name from report.strategy.name for strategy-specific catalog lookup. */
  strategy?: string | null;
  /** Card heading. Defaults to "What would make it act next". */
  title?: string;
  /** Optional eyebrow kicker above the heading. */
  kicker?: string;
  /** Optional plain message shown when watch is empty; omitted if unset so empty watch renders nothing. */
  emptyMessage?: string;
  className?: string;
}

function watchIcon(code: string): IconName {
  if (code.startsWith("x-")) return "tools";
  switch (code) {
    case "watch-dip":
    case "watch-buy-line":
      return "sprout";
    case "watch-take-profit":
    case "watch-cash-line":
      return "ticket";
    case "watch-news":
    case "watch-close-at":
      return "clock";
    default:
      return "eye";
  }
}

/**
 * Displays up to 3 signed watch[] triggers straight from a v2 report.
 * Never derives triggers or thresholds on its own; custom x-* codes render in code style with fields tucked into
 * a collapsed "Read the fine print" disclosure.
 */
export function WatchLine({
  watch,
  strategy,
  title = "What would make it act next",
  kicker = "Signed watch triggers",
  emptyMessage,
  className = "",
}: WatchLineProps) {
  const items = watch.slice(0, 3);
  if (items.length === 0) {
    if (!emptyMessage) return null;
    return (
      <section className={`plan-watch-card${className ? ` ${className}` : ""}`} aria-label={title}>
        <div className="plan-watch-head">
          <div>
            <span className="plan-watch-kicker">{kicker}</span>
            <h3>{title}</h3>
          </div>
        </div>
        <p className="plan-watch-text">{emptyMessage}</p>
      </section>
    );
  }

  return (
    <section className={`plan-watch-card${className ? ` ${className}` : ""}`} aria-label={title}>
      <div className="plan-watch-head">
        <div>
          <span className="plan-watch-kicker">{kicker}</span>
          <h3>{title}</h3>
        </div>
      </div>

      <ul className="plan-watch-list">
        {items.map((item, idx) => {
          const isCustom = item.code.startsWith("x-");
          const sentence = renderCatalogReason(item, strategy);
          return (
            <li key={`${item.code}-${idx}`} className="plan-watch-item">
              <span className="plan-watch-icon" aria-hidden="true">
                <Icon name={watchIcon(item.code)} />
              </span>
              <div>
                <p className="plan-watch-text">
                  {isCustom ? <code className="plan-watch-code">{sentence}</code> : sentence}
                </p>
                {isCustom && item.fields.length > 0 && (
                  <details className="plan-watch-details">
                    <summary>Read the fine print</summary>
                    <Kv rows={item.fields.map((f) => [f.key, formatCatalogField(f)])} />
                  </details>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
