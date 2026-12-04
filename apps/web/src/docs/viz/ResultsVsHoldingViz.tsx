"use client";

import { useState } from "react";
import { Icon } from "@/components/icons";

type ChartScenario = "choppy-ahead" | "trend-behind";

interface DayPoint {
  day: number;
  vault: number;
  holding: number;
  note: string;
}

const SCENARIOS: Record<
  ChartScenario,
  {
    label: string;
    summary: string;
    points: readonly DayPoint[];
  }
> = {
  "choppy-ahead": {
    label: "Sideways dips · Ahead",
    summary: "Example where buying dips in a sideways market finished ahead of simply holding.",
    points: [
      { day: 1, vault: 1000, holding: 1000, note: "Starting balances recorded on-chain." },
      { day: 4, vault: 985, holding: 960, note: "Market dipped. Farmhand waited until rules cleared, then bought a slice." },
      { day: 8, vault: 1030, holding: 995, note: "Rebound lifted the vault slightly ahead of just holding." },
      { day: 11, vault: 1018, holding: 980, note: "Small pullback. Rate window kept trade count calm." },
      { day: 14, vault: 1054, holding: 1012, note: "Example finish: $42 ahead of just holding, counted from chain events." },
    ],
  },
  "trend-behind": {
    label: "Sharp dip · Behind holding",
    summary: "Example where a Farmhand lost money inside its budget and trailed just holding.",
    points: [
      { day: 1, vault: 1000, holding: 1000, note: "Starting balances recorded on-chain." },
      { day: 4, vault: 970, holding: 982, note: "Farmhand bought into a dip that kept falling." },
      { day: 8, vault: 938, holding: 958, note: "Loss safeguards watched drawdown while permit caps held spend bounded." },
      { day: 11, vault: 924, holding: 950, note: "Weathervane parked itself after hitting its loss safeguard and waited for you." },
      { day: 14, vault: 932, holding: 968, note: "Example finish: $36 behind just holding. Vault limits capped total spend." },
    ],
  },
};

function mapX(index: number, count: number): number {
  const left = 64;
  const right = 648;
  return left + (index / Math.max(1, count - 1)) * (right - left);
}

function mapY(value: number): number {
  const minVal = 900;
  const maxVal = 1080;
  const top = 28;
  const bottom = 164;
  const ratio = (value - minVal) / (maxVal - minVal);
  return bottom - Math.max(0, Math.min(1, ratio)) * (bottom - top);
}

export function ResultsVsHoldingViz() {
  const [scenarioId, setScenarioId] = useState<ChartScenario>("choppy-ahead");
  const [selectedIdx, setSelectedIdx] = useState<number>(4);

  const scenario = SCENARIOS[scenarioId];
  const points = scenario.points;
  const selected = points[selectedIdx] ?? points[points.length - 1];
  const delta = selected.vault - selected.holding;
  const ahead = delta >= 0;

  const vaultPath = points
    .map((p, i) => `${i === 0 ? "M" : "L"} ${mapX(i, points.length)} ${mapY(p.vault)}`)
    .join(" ");
  const holdingPath = points
    .map((p, i) => `${i === 0 ? "M" : "L"} ${mapX(i, points.length)} ${mapY(p.holding)}`)
    .join(" ");

  return (
    <figure className="docs-viz-plate" aria-labelledby="viz-results-title">
      <div className="docs-viz-head">
        <div>
          <span className="docs-viz-tag">Illustrative example · Not real or live performance</span>
          <h3 id="viz-results-title" className="docs-viz-title">
            How vault results compare with just holding
          </h3>
        </div>
        <div className="docs-viz-controls" role="group" aria-label="Example market outcome">
          {(["choppy-ahead", "trend-behind"] as const).map((id) => (
            <button
              key={id}
              type="button"
              className={`docs-seg-btn ${scenarioId === id ? "is-active" : ""}`}
              aria-pressed={scenarioId === id}
              onClick={() => {
                setScenarioId(id);
                setSelectedIdx(4);
              }}
            >
              {SCENARIOS[id].label}
            </button>
          ))}
        </div>
      </div>

      <p className="docs-viz-example">{scenario.summary}</p>

      <div className="docs-price-stage">
        <svg
          className="docs-price-svg"
          viewBox="0 0 690 202"
          role="img"
          aria-label={`Illustrative comparison chart for ${scenario.label}. On day ${selected.day}, vault is $${selected.vault} and just holding is $${selected.holding}.`}
        >
          {/* Horizontal grid lines */}
          {[920, 960, 1000, 1040, 1080].map((val) => {
            const y = mapY(val);
            return (
              <g key={val}>
                <line x1="64" y1={y} x2="648" y2={y} stroke="#dfd2b1" strokeWidth="1.2" strokeDasharray="4 4" />
                <text x="56" y={y + 4} textAnchor="end" className="docs-svg-tick">
                  ${val}
                </text>
              </g>
            );
          })}

          {/* Just holding dashed line */}
          <path
            d={holdingPath}
            fill="none"
            stroke="#c78b3c"
            strokeWidth="3"
            strokeDasharray="7 5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />

          {/* Vault solid line */}
          <path
            d={vaultPath}
            fill="none"
            stroke="#1f4a32"
            strokeWidth="3.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />

          {/* Selected day vertical guide */}
          <line
            x1={mapX(selectedIdx, points.length)}
            y1="24"
            x2={mapX(selectedIdx, points.length)}
            y2="168"
            stroke="#162e20"
            strokeWidth="1.6"
            strokeDasharray="3 3"
          />

          {/* Day markers */}
          {points.map((pt, i) => {
            const cx = mapX(i, points.length);
            const isActive = i === selectedIdx;
            return (
              <g key={pt.day}>
                <circle
                  cx={cx}
                  cy={mapY(pt.holding)}
                  r={isActive ? 6.5 : 4.5}
                  fill="#efc44f"
                  stroke="#162e20"
                  strokeWidth="2"
                />
                <circle
                  cx={cx}
                  cy={mapY(pt.vault)}
                  r={isActive ? 7.5 : 5}
                  fill="#1f4a32"
                  stroke="#fbf5e6"
                  strokeWidth="2"
                />
                <text x={cx} y="188" textAnchor="middle" className="docs-svg-tick">
                  Day {pt.day}
                </text>
              </g>
            );
          })}

          {/* Legend */}
          <g transform="translate(80, 6)">
            <rect x="0" y="0" width="296" height="24" rx="8" fill="#fbf5e6" stroke="#c5b48c" strokeWidth="1.4" />
            <line x1="12" y1="12" x2="34" y2="12" stroke="#1f4a32" strokeWidth="3.6" strokeLinecap="round" />
            <text x="42" y="16" className="docs-svg-tick">Your vault</text>
            <line x1="146" y1="12" x2="168" y2="12" stroke="#c78b3c" strokeWidth="3" strokeDasharray="5 4" strokeLinecap="round" />
            <text x="176" y="16" className="docs-svg-tick">Just holding</text>
          </g>
        </svg>
      </div>

      {/* Day selector buttons */}
      <div className="docs-day-strip" role="group" aria-label="Select example day">
        {points.map((pt, i) => (
          <button
            key={pt.day}
            type="button"
            className={`docs-mini-btn ${selectedIdx === i ? "is-gold" : ""}`}
            aria-pressed={selectedIdx === i}
            onClick={() => setSelectedIdx(i)}
          >
            Day {pt.day}
          </button>
        ))}
      </div>

      <div className="docs-viz-inspector" aria-live="polite">
        <div className="docs-price-metrics">
          <div>
            <small>Vault on Day {selected.day}</small>
            <strong className="mono">${selected.vault.toLocaleString("en-US")}</strong>
          </div>
          <div>
            <small>Just holding</small>
            <strong className="mono">${selected.holding.toLocaleString("en-US")}</strong>
          </div>
          <div>
            <small>Difference</small>
            <strong className="mono">
              {delta === 0 ? "$0" : `${delta > 0 ? "+" : "-"}$${Math.abs(delta)}`}
            </strong>
          </div>
        </div>
        <p className={`docs-viz-verdict ${ahead ? "is-pass" : "is-blocked"}`}>
          <Icon name={ahead ? "journal" : "alert"} />
          <span>{selected.note}</span>
        </p>
      </div>

      <figcaption className="docs-viz-caption">
        Made-up example numbers to show how the Activity ledger compares your vault against just holding. Farmhands can
        lose money. Your vault limits how much.
      </figcaption>
    </figure>
  );
}
