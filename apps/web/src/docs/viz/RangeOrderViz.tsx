"use client";

import { useState } from "react";
import { Icon } from "@/components/icons";

interface StageData {
  id: string;
  label: string;
  title: string;
  priceLabel: string;
  fillPct: number;
  bandState: string;
  vaultFlow: string;
  summary: string;
  points: readonly [number, number][];
  expired?: boolean;
}

// Band sits vertically between y=84 ($2,000 top) and y=132 ($1,950 bottom)
const STAGES: readonly StageData[] = [
  {
    id: "placed",
    label: "1. Placed",
    title: "Buy band placed just below market price",
    priceLabel: "$2,040",
    fillPct: 0,
    bandState: "Resting below price",
    vaultFlow: "100% USDC resting in the band",
    summary:
      "Instead of swapping right away, the order places USDC into a Uniswap liquidity band from $1,950 to $2,000.",
    points: [
      [48, 56],
      [130, 50],
      [215, 58],
    ],
  },
  {
    id: "entering",
    label: "2. Price dips",
    title: "Price drops into the buy band and fills start",
    priceLabel: "$1,978",
    fillPct: 45,
    bandState: "Filling inside band",
    vaultFlow: "45% target asset · 55% USDC",
    summary:
      "As market price moves halfway through the band, swaps crossing the pool convert part of the resting USDC into the target asset.",
    points: [
      [48, 56],
      [130, 50],
      [215, 58],
      [310, 76],
      [395, 102],
    ],
  },
  {
    id: "filled",
    label: "3. Filled",
    title: "Price crosses the bottom of the band",
    priceLabel: "$1,938",
    fillPct: 100,
    bandState: "Closed after fill",
    vaultFlow: "100% target asset returned to vault",
    summary:
      "Once price clears the lower edge of the band, the buy order is 100% filled even if price keeps falling. The band closes and proceeds return straight to your vault.",
    points: [
      [48, 56],
      [130, 50],
      [215, 58],
      [310, 76],
      [395, 102],
      [490, 124],
      [585, 152],
    ],
  },
  {
    id: "expired",
    label: "4. Unfilled expires",
    title: "Price stays above band and order expires unfilled",
    priceLabel: "$2,065",
    fillPct: 0,
    bandState: "Expired unfilled",
    vaultFlow: "100% unfilled USDC returned to your vault",
    summary:
      "If price stays above the band until the deadline, the range order expires unfilled and misses the move. Every token returns straight to your vault.",
    points: [
      [48, 56],
      [130, 50],
      [215, 58],
      [310, 48],
      [410, 42],
      [520, 46],
      [625, 38],
    ],
    expired: true,
  },
];

function pointsToPath(points: readonly [number, number][]): string {
  return points.map(([x, y], i) => `${i === 0 ? "M" : "L"} ${x} ${y}`).join(" ");
}

export function RangeOrderViz() {
  const [stageIndex, setStageIndex] = useState<number>(1);
  const stage = STAGES[stageIndex] ?? STAGES[0];
  const lastPoint = stage.points[stage.points.length - 1] ?? [48, 56];

  return (
    <figure className="docs-viz-plate" aria-labelledby="viz-range-order-title">
      <div className="docs-viz-head">
        <div>
          <span className="docs-viz-tag">Interactive illustration · On hold · Not live data</span>
          <h3 id="viz-range-order-title" className="docs-viz-title">
            How range orders work
          </h3>
        </div>
        <div className="docs-viz-controls" role="group" aria-label="Range order stage">
          {STAGES.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              className={`docs-seg-btn ${stageIndex === idx ? "is-active" : ""}`}
              aria-pressed={stageIndex === idx}
              onClick={() => setStageIndex(idx)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <div className="docs-price-stage">
        <svg
          className="docs-price-svg"
          viewBox="0 0 690 198"
          role="img"
          aria-label={`Range order illustration at stage ${stage.label}. Current example price ${stage.priceLabel}. Fill ${stage.fillPct} percent.`}
        >
          {/* Quiet grid lines */}
          <line x1="48" y1="36" x2="660" y2="36" stroke="#d8caa6" strokeWidth="1" strokeDasharray="4 4" />
          <line x1="48" y1="84" x2="660" y2="84" stroke="#5b8240" strokeWidth="1.8" strokeDasharray="6 4" />
          <line x1="48" y1="132" x2="660" y2="132" stroke="#5b8240" strokeWidth="1.8" strokeDasharray="6 4" />
          <line x1="48" y1="170" x2="660" y2="170" stroke="#d8caa6" strokeWidth="1" strokeDasharray="4 4" />

          {/* Shaded buy liquidity band ($1,950 to $2,000) */}
          <rect
            x="48"
            y="84"
            width="612"
            height="48"
            rx="8"
            fill={stage.expired ? "#f4ead0" : "#e1efd0"}
            stroke={stage.expired ? "#b78d39" : "#5b8240"}
            strokeWidth="2"
          />

          {/* Fill progress inside band */}
          {stage.fillPct > 0 && (
            <rect
              x="50"
              y="86"
              width={Math.round((608 * stage.fillPct) / 100)}
              height="44"
              rx="6"
              fill="#b8d994"
              fillOpacity="0.65"
            />
          )}

          {/* Band label cleanly tucked at bottom-left, never colliding with price line */}
          <text x="62" y="125" textAnchor="start" className="docs-svg-band-label is-allowed">
            {stage.expired ? "BAND EXPIRED · FUNDS RETURNED" : `BUY BAND $1,950 TO $2,000 · ${stage.fillPct}% FILLED`}
          </text>

          {/* Left price axis labels */}
          <text x="42" y="40" textAnchor="end" className="docs-svg-tick">$2,060</text>
          <text x="42" y="88" textAnchor="end" className="docs-svg-tick">$2,000</text>
          <text x="42" y="136" textAnchor="end" className="docs-svg-tick">$1,950</text>
          <text x="42" y="174" textAnchor="end" className="docs-svg-tick">$1,910</text>

          {/* Expiry vertical deadline line */}
          <line x1="625" y1="22" x2="625" y2="174" stroke="#b04334" strokeWidth="2" strokeDasharray="4 4" />
          <rect x="572" y="4" width="106" height="20" rx="6" fill="#fae5dd" stroke="#b04334" strokeWidth="1.4" />
          <text x="625" y="18" textAnchor="middle" className="docs-svg-pin-label is-blocked">
            Order expiry
          </text>

          {/* Price path */}
          <path
            d={pointsToPath(stage.points)}
            fill="none"
            stroke="#162e20"
            strokeWidth="3.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx={lastPoint[0]} cy={lastPoint[1]} r="8" fill="#efc44f" stroke="#162e20" strokeWidth="2.4" />
          <rect x={Math.min(548, lastPoint[0] - 28)} y={Math.max(24, lastPoint[1] - 32)} width="66" height="22" rx="7" fill="#1f4a32" stroke="#162e20" strokeWidth="1.5" />
          <text x={Math.min(548, lastPoint[0] - 28) + 33} y={Math.max(24, lastPoint[1] - 32) + 15} textAnchor="middle" className="docs-svg-pin-label is-chainlink">
            {stage.priceLabel}
          </text>
        </svg>
      </div>

      {/* Live readout */}
      <div className="docs-viz-inspector" aria-live="polite">
        <div className="docs-price-metrics">
          <div>
            <small>Order filled</small>
            <strong className="mono">{stage.fillPct}%</strong>
          </div>
          <div>
            <small>Band state</small>
            <strong>{stage.bandState}</strong>
          </div>
          <div>
            <small>Vault custody</small>
            <strong>{stage.vaultFlow}</strong>
          </div>
        </div>
        <h4 className="docs-viz-inspector-title">{stage.title}</h4>
        <p className="docs-viz-inspector-copy">{stage.summary}</p>
        <p className="docs-viz-verdict is-pass">
          <Icon name="shield" />
          <span>Proceeds and unfilled funds only ever return to your vault contract.</span>
        </p>
      </div>

      <figcaption className="docs-viz-caption">
        Illustrative Uniswap v3/v4 buy band. Range orders are on hold because plain swaps cost less for the order sizes
        Farmhands use today.
      </figcaption>
    </figure>
  );
}
