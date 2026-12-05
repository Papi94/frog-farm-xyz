"use client";

import { useId, useState } from "react";
import { Icon } from "@/components/icons";
import { PROTECTION_PRESETS } from "@/lib/protections";

const REFERENCE_PRICE = 2000;
const MIN_PCT = -5.0;
const MAX_PCT = 1.5;

/**
 * The vault's Strict, Standard, and Relaxed choices, stated as the pair total. A swap's minimum output adds the
 * input and output tokens' spreads, so a pair allows twice the per-token figure.
 */
export const PRICE_CHECK_SPREAD_OPTIONS = PROTECTION_PRESETS.map((preset) => ({
  id: preset.id,
  pairPct: (preset.maxSpreadBps * 2) / 100,
  perTokenPct: preset.maxSpreadBps / 100,
  label: `${preset.label} ${formatPct((preset.maxSpreadBps * 2) / 100)}`,
}));

const DEFAULT_PAIR_PCT = PRICE_CHECK_SPREAD_OPTIONS.find((option) => option.id === "standard")?.pairPct ?? 2;

function formatPct(pct: number): string {
  return `${Number.isInteger(pct) ? pct.toFixed(0) : pct.toString()}%`;
}

function pctToSvgX(pct: number): number {
  const minX = 28;
  const maxX = 712;
  const ratio = (pct - MIN_PCT) / (MAX_PCT - MIN_PCT);
  return minX + Math.max(0, Math.min(1, ratio)) * (maxX - minX);
}

function formatUsd(value: number): string {
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatSignedPct(pct: number): string {
  if (Math.abs(pct) < 0.05) return "0.0%";
  return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

/** Neutral fair-price scale and vault-seal emblem representing the on-chain price check rule. */
function PriceScaleEmblem({ allowed }: { allowed: boolean }) {
  const tilt = allowed ? 0 : -11;
  const accent = allowed ? "#5b8240" : "#b04334";
  const badgeFill = allowed ? "#e3efd3" : "#fae4dc";

  return (
    <svg
      className="docs-price-emblem"
      viewBox="0 0 88 88"
      role="img"
      aria-label={allowed ? "Balanced fair-price scale inside vault seal" : "Tipped price scale showing blocked fill"}
    >
      {/* Vault shield seal backdrop */}
      <circle cx="44" cy="44" r="39" fill={badgeFill} stroke="#162e20" strokeWidth="2.6" />
      <circle cx="44" cy="44" r="33" fill="none" stroke={accent} strokeWidth="1.6" strokeDasharray="4 3" />

      {/* Base and wooden pillar */}
      <rect x="26" y="64" width="36" height="7" rx="3" fill="#c78b3c" stroke="#162e20" strokeWidth="2" />
      <rect x="41" y="25" width="6" height="40" rx="2.5" fill="#e1b160" stroke="#162e20" strokeWidth="2" />

      {/* Balance beam */}
      <g style={{ transformOrigin: "44px 31px", transform: `rotate(${tilt}deg)` }} className="docs-svg-scale-beam">
        <line x1="20" y1="31" x2="68" y2="31" stroke="#162e20" strokeWidth="3.2" strokeLinecap="round" />
        {/* Left pan */}
        <line x1="23" y1="31" x2="18" y2="48" stroke="#162e20" strokeWidth="1.6" />
        <line x1="23" y1="31" x2="28" y2="48" stroke="#162e20" strokeWidth="1.6" />
        <path d="M 14 48 Q 23 56 32 48 Z" fill="#efc44f" stroke="#162e20" strokeWidth="1.8" strokeLinejoin="round" />
        {/* Right pan */}
        <line x1="65" y1="31" x2="60" y2="48" stroke="#162e20" strokeWidth="1.6" />
        <line x1="65" y1="31" x2="70" y2="48" stroke="#162e20" strokeWidth="1.6" />
        <path d="M 56 48 Q 65 56 74 48 Z" fill={allowed ? "#efc44f" : "#d98272"} stroke="#162e20" strokeWidth="1.8" strokeLinejoin="round" />
      </g>

      {/* Center pivot seal */}
      <circle cx="44" cy="31" r="6" fill={accent} stroke="#162e20" strokeWidth="2" />
      <circle cx="44" cy="31" r="2" fill="#fbf5e6" />
    </svg>
  );
}

export function PriceCheckViz() {
  const sliderId = useId();
  const [spreadPct, setSpreadPct] = useState<number>(DEFAULT_PAIR_PCT);
  const perTokenPct = spreadPct / 2;
  const [fillOffsetPct, setFillOffsetPct] = useState<number>(-0.6);

  const floorPct = -spreadPct;
  const floorPrice = REFERENCE_PRICE * (1 - spreadPct / 100);
  const fillPrice = REFERENCE_PRICE * (1 + fillOffsetPct / 100);
  const diffDollars = Math.abs(fillPrice - floorPrice);
  const allowed = fillOffsetPct >= floorPct - 1e-9;

  const minX = pctToSvgX(MIN_PCT);
  const maxX = pctToSvgX(MAX_PCT);
  const floorX = pctToSvgX(floorPct);
  const chainlinkX = pctToSvgX(0);
  const fillX = pctToSvgX(fillOffsetPct);
  const floorStopPct = ((floorPct - MIN_PCT) / (MAX_PCT - MIN_PCT)) * 100;

  const sliderValueText = `${formatUsd(fillPrice)}, ${formatSignedPct(fillOffsetPct)} versus Chainlink, ${
    allowed ? "allowed by the price check" : "blocked by the price check"
  }`;

  return (
    <figure className="docs-viz-plate" aria-labelledby="viz-price-check-title">
      <div className="docs-viz-head">
        <div>
          <span className="docs-viz-tag">Interactive illustration · Example prices, not live data</span>
          <h3 id="viz-price-check-title" className="docs-viz-title">
            Test the price check
          </h3>
        </div>
        <div className="docs-viz-controls" role="group" aria-label="Allowed spread for the pair">
          {PRICE_CHECK_SPREAD_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={`docs-seg-btn ${spreadPct === opt.pairPct ? "is-active" : ""}`}
              aria-pressed={spreadPct === opt.pairPct}
              title={`${formatPct(opt.perTokenPct)} per token`}
              onClick={() => setSpreadPct(opt.pairPct)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Hand-inked SVG price ruler */}
      <div className="docs-price-stage">
        <svg
          className="docs-price-svg"
          viewBox="0 0 740 202"
          role="img"
          aria-label={`Price check ruler. Chainlink price is ${formatUsd(REFERENCE_PRICE)}. Minimum allowed price is ${formatUsd(
            floorPrice,
          )}. Current fill is ${formatUsd(fillPrice)} and is ${allowed ? "allowed" : "blocked"}.`}
        >
          <defs>
            <pattern id="ff-blocked-hatch" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line x1="0" y1="0" x2="0" y2="10" stroke="#b04334" strokeWidth="2.2" strokeOpacity="0.24" />
            </pattern>
          </defs>

          {/* Chainlink reference pill anchored cleanly in top lane */}
          <line x1={chainlinkX} y1="32" x2={chainlinkX} y2="146" stroke="#162e20" strokeWidth="2.8" />
          <rect x={chainlinkX - 78} y="6" width="156" height="26" rx="9" fill="#1f4a32" stroke="#162e20" strokeWidth="2" />
          <text x={chainlinkX} y="23" textAnchor="middle" className="docs-svg-pin-label is-chainlink">
            Chainlink {formatUsd(REFERENCE_PRICE)}
          </text>

          {/* Outer wooden ruler frame */}
          <rect x="24" y="76" width="692" height="62" rx="13" fill="#fbf5e6" stroke="#162e20" strokeWidth="2.6" />

          {/* Blocked zone: below the minimum allowed price */}
          <rect x={minX} y="80" width={Math.max(0, floorX - minX)} height="54" rx="9" fill="#f7ddd3" />
          <rect x={minX} y="80" width={Math.max(0, floorX - minX)} height="54" rx="9" fill="url(#ff-blocked-hatch)" />

          {/* Allowed spread band: minimum allowed price to Chainlink */}
          <rect x={floorX} y="80" width={Math.max(0, chainlinkX - floorX)} height="54" fill="#e4f0cf" />

          {/* Better than Chainlink zone */}
          <rect x={chainlinkX} y="80" width={Math.max(0, maxX - chainlinkX)} height="54" rx="9" fill="#cfe5b3" />

          {/* Zone labels anchored cleanly in lower lane of track, clear of marker */}
          <text x={(minX + floorX) / 2} y="117" textAnchor="middle" className="docs-svg-band-label is-blocked">
            BLOCKED ZONE
          </text>
          <text x={(floorX + chainlinkX) / 2} y="117" textAnchor="middle" className="docs-svg-band-label is-allowed">
            {formatPct(spreadPct)} SPREAD
          </text>
          <text x={(chainlinkX + maxX) / 2} y="117" textAnchor="middle" className="docs-svg-band-label is-allowed">
            AT OR ABOVE
          </text>

          {/* Scale tick marks */}
          {[-5, -4, -3, -2, -1, 0, 1].map((tick) => {
            const x = pctToSvgX(tick);
            return (
              <g key={tick}>
                <line x1={x} y1="138" x2={x} y2="147" stroke="#162e20" strokeWidth="1.8" />
                <text x={x} y="163" textAnchor="middle" className="docs-svg-tick">
                  {tick === 0 ? "0%" : `${tick > 0 ? "+" : ""}${tick}%`}
                </text>
              </g>
            );
          })}

          {/* Minimum allowed price boundary */}
          <line x1={floorX} y1="68" x2={floorX} y2="146" stroke="#b04334" strokeWidth="3.2" strokeDasharray="5 3" />
          <rect x={floorX - 66} y="172" width="132" height="24" rx="8" fill="#f9e6df" stroke="#b04334" strokeWidth="1.8" />
          <text x={floorX} y="188" textAnchor="middle" className="docs-svg-pin-label is-blocked">
            Minimum {formatUsd(floorPrice)}
          </text>

          {/* Re-stroke Chainlink stake line across track for clarity */}
          <line x1={chainlinkX} y1="76" x2={chainlinkX} y2="138" stroke="#162e20" strokeWidth="2.8" />

          {/* Live draggable fill marker riding cleanly on the top rail */}
          <g className="docs-svg-fill-marker" style={{ transform: `translateX(${fillX}px)` }}>
            <line x1="0" y1="62" x2="0" y2="140" stroke="#162e20" strokeWidth="3" />
            <polygon
              points="0,63 -11,45 11,45"
              fill={allowed ? "#5b8240" : "#b04334"}
              stroke="#162e20"
              strokeWidth="2.2"
              strokeLinejoin="round"
            />
            <circle
              cx="0"
              cy="84"
              r="11.5"
              fill={allowed ? "#efc44f" : "#b04334"}
              stroke="#162e20"
              strokeWidth="2.4"
            />
            {allowed ? (
              <path
                d="M -4.2 84 L -1 87.2 L 5 80.8"
                fill="none"
                stroke="#162e20"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ) : (
              <path
                d="M -4 80 L 4 88 M 4 80 L -4 88"
                fill="none"
                stroke="#fffdf5"
                strokeWidth="2.5"
                strokeLinecap="round"
              />
            )}
          </g>
        </svg>
      </div>

      {/* Tactile range slider + quick test presets */}
      <div className="docs-price-slider-box">
        <div className="docs-price-slider-row">
          <label htmlFor={sliderId} className="docs-price-slider-label">
            Drag pool fill price
          </label>
          <span className={`docs-price-live-chip ${allowed ? "is-pass" : "is-blocked"}`}>
            {formatUsd(fillPrice)} · {formatSignedPct(fillOffsetPct)}
          </span>
        </div>

        <input
          id={sliderId}
          type="range"
          className="docs-range"
          style={{ ["--docs-floor-stop" as string]: `${floorStopPct.toFixed(1)}%` }}
          min={MIN_PCT}
          max={MAX_PCT}
          step={0.1}
          value={fillOffsetPct}
          aria-valuetext={sliderValueText}
          onChange={(e) => setFillOffsetPct(Number(e.target.value))}
        />

        <div className="docs-price-presets" role="group" aria-label="Example pool prices">
          <button type="button" className="docs-mini-btn" onClick={() => setFillOffsetPct(-0.5)}>
            Fair pool -0.5%
          </button>
          <button type="button" className="docs-mini-btn" onClick={() => setFillOffsetPct(floorPct)}>
            At the minimum {formatSignedPct(floorPct)}
          </button>
          <button type="button" className="docs-mini-btn" onClick={() => setFillOffsetPct(-4.5)}>
            Mispriced pool -4.5%
          </button>
        </div>
      </div>

      {/* Ledger readout + vault-rule scale emblem live verdict */}
      <div className={`docs-price-verdict ${allowed ? "is-pass" : "is-blocked"}`} aria-live="polite">
        <PriceScaleEmblem allowed={allowed} />
        <div className="docs-price-verdict-body">
          <div className="docs-price-metrics">
            <div>
              <small>Chainlink price</small>
              <strong className="mono">{formatUsd(REFERENCE_PRICE)}</strong>
            </div>
            <div>
              <small>Minimum allowed</small>
              <strong className="mono">{formatUsd(floorPrice)}</strong>
            </div>
            <div>
              <small>Quoted fill</small>
              <strong className="mono">{formatUsd(fillPrice)}</strong>
            </div>
          </div>

          <p className="docs-price-verdict-text">
            <Icon name={allowed ? "shield" : "alert"} />
            <span>
              {allowed ? (
                diffDollars < 0.01 ? (
                  <>
                    <strong>Allowed.</strong> This fill lands right on the minimum allowed price of{" "}
                    {formatUsd(floorPrice)}, within your {formatPct(spreadPct)} spread for the pair. That is{" "}
                    {formatPct(perTokenPct)} per token. Your vault lets the swap settle.
                  </>
                ) : (
                  <>
                    <strong>Allowed.</strong> This fill is {formatUsd(diffDollars)} above the minimum allowed price of{" "}
                    {formatUsd(floorPrice)}, within your {formatPct(spreadPct)} spread for the pair. That is{" "}
                    {formatPct(perTokenPct)} per token. Your vault lets the swap settle.
                  </>
                )
              ) : (
                <>
                  <strong>Blocked by the price check.</strong> This fill is {formatUsd(diffDollars)} below the minimum
                  allowed price of {formatUsd(floorPrice)}. Your vault reverts the swap and keeps every token.
                </>
              )}
            </span>
          </p>
        </div>
      </div>

      <figcaption className="docs-viz-caption">
        Illustrative prices only. The price check is a rule built into your vault contract, not a person or a Farmhand.
      </figcaption>
    </figure>
  );
}

