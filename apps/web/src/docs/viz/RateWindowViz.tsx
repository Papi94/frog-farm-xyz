"use client";

import { useId, useState } from "react";
import { Icon } from "@/components/icons";

const MAX_TRADES = 4;
const WINDOW_HOURS = 6;

export function RateWindowViz() {
  const sliderId = useId();
  const [usedSlots, setUsedSlots] = useState<number>(2);
  const [elapsedHours, setElapsedHours] = useState<number>(2.5);
  const [blockedAttempt, setBlockedAttempt] = useState<boolean>(false);

  const remainingSlots = MAX_TRADES - usedSlots;
  const remainingHours = Math.max(0, WINDOW_HOURS - elapsedHours);
  const isFull = usedSlots >= MAX_TRADES;

  // Sweep angle from -90 deg (top) clockwise up to 270 deg across 6 hours
  const progress = Math.min(1, Math.max(0, elapsedHours / WINDOW_HOURS));
  const handAngle = -90 + progress * 360;
  const handRad = (handAngle * Math.PI) / 180;
  const handX = 92 + Math.cos(handRad) * 54;
  const handY = 92 + Math.sin(handRad) * 54;

  // SVG arc path for elapsed portion of the 6-hour dial
  const arcRadius = 68;
  const arcEndX = 92 + Math.cos(handRad) * arcRadius;
  const arcEndY = 92 + Math.sin(handRad) * arcRadius;
  const largeArc = progress > 0.5 ? 1 : 0;

  const runTrade = () => {
    if (usedSlots < MAX_TRADES) {
      setUsedSlots((prev) => prev + 1);
      setBlockedAttempt(false);
    } else {
      setBlockedAttempt(true);
    }
  };

  const advanceTime = (hours: number) => {
    const next = elapsedHours + hours;
    if (next >= WINDOW_HOURS) {
      setElapsedHours(0);
      setUsedSlots(0);
      setBlockedAttempt(false);
    } else {
      setElapsedHours(Number(next.toFixed(1)));
      setBlockedAttempt(false);
    }
  };

  const handleSliderChange = (value: number) => {
    if (value >= WINDOW_HOURS) {
      setElapsedHours(0);
      setUsedSlots(0);
      setBlockedAttempt(false);
    } else {
      setElapsedHours(value);
      setBlockedAttempt(false);
    }
  };

  const resetWindow = () => {
    setElapsedHours(0);
    setUsedSlots(0);
    setBlockedAttempt(false);
  };

  return (
    <figure className="docs-viz-plate" aria-labelledby="viz-rate-window-title">
      <div className="docs-viz-head">
        <div>
          <span className="docs-viz-tag">Interactive illustration · Default 4 trades every 6 hours</span>
          <h3 id="viz-rate-window-title" className="docs-viz-title">
            How the 6-hour trade window works
          </h3>
        </div>
        <div className="docs-viz-transport">
          <button type="button" className="docs-mini-btn is-gold" onClick={runTrade}>
            <Icon name="sprout" />
            <span>Run example trade</span>
          </button>
          <button type="button" className="docs-mini-btn" onClick={() => advanceTime(2)}>
            <Icon name="clock" />
            <span>Advance 2h</span>
          </button>
          <button type="button" className="docs-mini-btn" onClick={resetWindow}>
            Reset window
          </button>
        </div>
      </div>

      <div className="docs-window-grid">
        {/* Hand-inked 6-hour SVG farm dial */}
        <div className="docs-window-clock-wrap">
          <svg
            className="docs-window-clock"
            viewBox="0 0 184 184"
            role="img"
            aria-label={`6-hour rate window clock showing ${elapsedHours.toFixed(1)} hours elapsed and ${remainingSlots} of ${MAX_TRADES} trade slots left.`}
          >
            {/* Outer honey-wood rim */}
            <circle cx="92" cy="92" r="84" fill="#e1b160" stroke="#162e20" strokeWidth="3" />
            <circle cx="92" cy="92" r="74" fill="#fbf5e6" stroke="#162e20" strokeWidth="2.2" />

            {/* Elapsed wedge arc */}
            {progress > 0.001 && (
              <path
                d={`M 92 92 L 92 ${92 - arcRadius} A ${arcRadius} ${arcRadius} 0 ${largeArc} 1 ${arcEndX.toFixed(
                  1,
                )} ${arcEndY.toFixed(1)} Z`}
                fill={isFull ? "#f7ddd3" : "#e3efd2"}
              />
            )}

            {/* 6 hourly tick marks */}
            {[0, 1, 2, 3, 4, 5].map((hour) => {
              const angle = ((-90 + (hour / 6) * 360) * Math.PI) / 180;
              const x1 = 92 + Math.cos(angle) * 63;
              const y1 = 92 + Math.sin(angle) * 63;
              const x2 = 92 + Math.cos(angle) * 72;
              const y2 = 92 + Math.sin(angle) * 72;
              const lx = 92 + Math.cos(angle) * 51;
              const ly = 92 + Math.sin(angle) * 51;
              return (
                <g key={hour}>
                  <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="#162e20" strokeWidth="2.2" strokeLinecap="round" />
                  <text x={lx} y={ly + 4} textAnchor="middle" className="docs-svg-clock-hour">
                    {hour === 0 ? "0h" : `${hour}h`}
                  </text>
                </g>
              );
            })}

            {/* Clock hand */}
            <line
              x1="92"
              y1="92"
              x2={handX}
              y2={handY}
              stroke={isFull ? "#b04334" : "#1f4a32"}
              strokeWidth="4"
              strokeLinecap="round"
            />
            <circle cx="92" cy="92" r="8" fill="#efc44f" stroke="#162e20" strokeWidth="2.4" />
            <circle cx="92" cy="92" r="2.5" fill="#162e20" />
          </svg>
          <p className="docs-window-clock-caption mono">
            {elapsedHours === 0
              ? "Fresh window · 6.0h left"
              : `${elapsedHours.toFixed(1)}h elapsed · ${remainingHours.toFixed(1)}h to reset`}
          </p>
        </div>

        {/* 4 trade slots + time scrubber + status readout */}
        <div className="docs-window-detail" aria-live="polite">
          <div className="docs-window-slots-head">
            <strong>Trade slots in open window</strong>
            <span className={`docs-price-live-chip ${isFull ? "is-blocked" : "is-pass"}`}>
              {remainingSlots} of {MAX_TRADES} left
            </span>
          </div>

          <div className="docs-window-slots" role="list" aria-label="Four trade slots">
            {[1, 2, 3, 4].map((slot) => {
              const filled = slot <= usedSlots;
              return (
                <div key={slot} role="listitem" className={`docs-slot-card ${filled ? "is-used" : "is-open"}`}>
                  <span className="docs-slot-dot" aria-hidden="true">
                    {filled ? "✓" : slot}
                  </span>
                  <div>
                    <strong>Slot {slot}</strong>
                    <small>{filled ? "Used" : "Available"}</small>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="docs-price-slider-box">
            <div className="docs-price-slider-row">
              <label htmlFor={sliderId} className="docs-price-slider-label">
                Scrub time across the 6-hour window
              </label>
              <span className="mono small">{elapsedHours.toFixed(1)}h of 6.0h</span>
            </div>
            <input
              id={sliderId}
              type="range"
              className="docs-range"
              style={{ ["--docs-floor-stop" as string]: "0%" }}
              min={0}
              max={WINDOW_HOURS}
              step={0.5}
              value={elapsedHours}
              aria-valuetext={`${elapsedHours.toFixed(1)} hours elapsed of 6 hours. Reaching 6 hours resets all 4 slots.`}
              onChange={(e) => handleSliderChange(Number(e.target.value))}
            />
          </div>

          <p className={`docs-viz-verdict ${blockedAttempt || isFull ? "is-blocked" : "is-pass"}`}>
            <Icon name={blockedAttempt || isFull ? "clock" : "shield"} />
            <span>
              {blockedAttempt ? (
                <>
                  <strong>Blocked on-chain · Waiting for its window.</strong> All 4 slots are used. A 5th trade reverts
                  until the 6-hour clock rolls over in {remainingHours.toFixed(1)} hours.
                </>
              ) : isFull ? (
                <>
                  <strong>Status: Waiting for its window.</strong> All 4 slots are full. Advance time to 6.0 hours to
                  open a fresh 4-trade window.
                </>
              ) : usedSlots === 0 ? (
                <>
                  <strong>Window fresh and ready.</strong> All 4 slots are open. The next trade starts the 6-hour
                  countdown.
                </>
              ) : (
                <>
                  <strong>Status: Working.</strong> {usedSlots} of 4 slots used. {remainingSlots}{" "}
                  {remainingSlots === 1 ? "slot stays" : "slots stay"} open until reset.
                </>
              )}
            </span>
          </p>
        </div>
      </div>

      <figcaption className="docs-viz-caption">
        Illustrative clock. Every vault permit tracks its own rate window on-chain so a Farmhand can never fire a flood
        of rapid trades.
      </figcaption>
    </figure>
  );
}
