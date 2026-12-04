"use client";

import { useEffect, useState } from "react";
import { Icon } from "@/components/icons";

type FarmhandMode = "weathervane" | "trench-digger";
type ScenarioId = "pass" | "blocked-permit" | "blocked-price";

interface GateDefinition {
  id: string;
  step: number;
  shortLabel: string;
  title: string;
  zone: "farmhand" | "vault";
  zoneLabel: string;
  x: number;
  y: number;
  summary: string;
  passDetail: string;
  failDetail?: string;
  bypassed?: boolean;
}

const FARMHAND_GATES: Record<FarmhandMode, readonly GateDefinition[]> = {
  weathervane: [
    {
      id: "signal",
      step: 1,
      shortLabel: "Signal",
      title: "Market signal proposes a direction",
      zone: "farmhand",
      zoneLabel: "Farmhand promise · Off-chain",
      x: 68,
      y: 128,
      summary: "Weathervane scores trend, volatility, and market data, then proposes a 100 USDC buy.",
      passDetail: "Published signal leans buy with enough strength to check fixed rules.",
    },
    {
      id: "rules",
      step: 2,
      shortLabel: "Rules",
      title: "Fixed rules decide what is allowed",
      zone: "farmhand",
      zoneLabel: "Farmhand promise · Off-chain",
      x: 192,
      y: 108,
      summary: "Fixed rules check trade sizing, quiet hours, news holds, and loss safeguards.",
      passDetail: "No news hold active and loss safeguards are clear. Safe to continue.",
    },
    {
      id: "model",
      step: 3,
      shortLabel: "Model",
      title: "Model check, Weathervane only",
      zone: "farmhand",
      zoneLabel: "Farmhand promise · Off-chain",
      x: 316,
      y: 128,
      summary: "Weathervane's decision model can confirm or veto a proposed trade. It never starts a trade alone.",
      passDetail: "Model confirms the proposal and writes a signed plain-sentence journal entry.",
    },
    {
      id: "permit",
      step: 4,
      shortLabel: "Permit",
      title: "Vault checks your signed permit",
      zone: "vault",
      zoneLabel: "Vault hard limit · On-chain",
      x: 454,
      y: 108,
      summary: "Your vault contract checks the token pair, per-trade cap, total budget, expiry, and 6-hour window.",
      passDetail: "100 USDC fits your 100 USDC cap, budget has room, and 3 of 4 window slots remain.",
      failDetail: "Blocked on-chain. The requested 140 USDC trade exceeds your 100 USDC per-trade permit cap.",
    },
    {
      id: "price",
      step: 5,
      shortLabel: "Price check",
      title: "The price check enforces the Chainlink floor",
      zone: "vault",
      zoneLabel: "Vault hard limit · On-chain",
      x: 578,
      y: 128,
      summary: "A rule built into the vault checks that output is no worse than Chainlink minus your allowed spread.",
      passDetail: "Quoted fill sits inside your allowed 2.0% gap below Chainlink.",
      failDetail: "Blocked on-chain. The pool quote lands $30.00 below your minimum allowed price.",
    },
    {
      id: "outcome",
      step: 6,
      shortLabel: "Result",
      title: "Trade settles or stops at the fence",
      zone: "vault",
      zoneLabel: "Vault outcome · On-chain",
      x: 706,
      y: 118,
      summary: "Approved swaps settle straight into your vault. Blocked trades revert and leave funds untouched.",
      passDetail: "Executed. The bought tokens land inside your vault under your sole withdrawal control.",
      failDetail: "Trade reverted. Your vault funds never leave.",
    },
  ],
  "trench-digger": [
    {
      id: "signal",
      step: 1,
      shortLabel: "Drop rule",
      title: "Your drop trigger fires on a dip",
      zone: "farmhand",
      zoneLabel: "Farmhand promise · Off-chain",
      x: 68,
      y: 128,
      summary: "Trench Digger checks if the market dropped your chosen percentage in 24 hours, below its recent high, or below its recent average.",
      passDetail: "Market fell below your chosen 24-hour drop trigger. Proposing a 100 USDC buy. Never sells.",
    },
    {
      id: "rules",
      step: 2,
      shortLabel: "Feed check",
      title: "Coinbase data cross-checked against Chainlink",
      zone: "farmhand",
      zoneLabel: "Farmhand promise · Off-chain",
      x: 192,
      y: 108,
      summary: "Trench Digger compares free Coinbase market data against Chainlink. It holds if they disagree by more than about 2%.",
      passDetail: "Coinbase and Chainlink agree within 0.3%. Safe to send the buy.",
    },
    {
      id: "model",
      step: 3,
      shortLabel: "No model",
      title: "Rules only, no decision model",
      zone: "farmhand",
      zoneLabel: "Skipped · Rules-only Farmhand",
      x: 316,
      y: 128,
      summary: "Trench Digger and Balancer follow pure rules. No decision model runs here.",
      passDetail: "Bypassed cleanly. Trench Digger sends the rule-triggered buy straight to your vault.",
      bypassed: true,
    },
    {
      id: "permit",
      step: 4,
      shortLabel: "Permit",
      title: "Vault checks your signed permit",
      zone: "vault",
      zoneLabel: "Vault hard limit · On-chain",
      x: 454,
      y: 108,
      summary: "Your vault enforces the exact same on-chain permit for every Farmhand: pair, cap, budget, window, and expiry.",
      passDetail: "100 USDC fits your 100 USDC cap, budget has room, and 3 of 4 window slots remain.",
      failDetail: "Blocked on-chain. The requested 140 USDC trade exceeds your 100 USDC per-trade permit cap.",
    },
    {
      id: "price",
      step: 5,
      shortLabel: "Price check",
      title: "The price check enforces the Chainlink floor",
      zone: "vault",
      zoneLabel: "Vault hard limit · On-chain",
      x: 578,
      y: 128,
      summary: "A rule built into the vault checks that swap output stays within your allowed spread below Chainlink.",
      passDetail: "Quoted fill sits inside your allowed 2.0% gap below Chainlink.",
      failDetail: "Blocked on-chain. The pool quote lands $30.00 below your minimum allowed price.",
    },
    {
      id: "outcome",
      step: 6,
      shortLabel: "Result",
      title: "Trade settles or stops at the fence",
      zone: "vault",
      zoneLabel: "Vault outcome · On-chain",
      x: 706,
      y: 118,
      summary: "Approved swaps settle straight into your vault. Blocked trades revert and leave funds untouched.",
      passDetail: "Executed. The bought tokens land inside your vault under your sole withdrawal control.",
      failDetail: "Trade reverted. Your vault funds never leave.",
    },
  ],
};

interface ScenarioConfig {
  id: ScenarioId;
  label: string;
  tradeExample: string;
  stopIndex: number;
  blocked: boolean;
  verdictTitle: string;
  verdictCopy: string;
}

const SCENARIOS: Record<ScenarioId, ScenarioConfig> = {
  pass: {
    id: "pass",
    label: "Passing trade",
    tradeExample: "Example: 100 USDC swap inside a 100 USDC cap and 2.0% allowed gap",
    stopIndex: 5,
    blocked: false,
    verdictTitle: "Trade executed inside your vault",
    verdictCopy: "Every active gate opened. Proceeds returned directly to your vault and were logged on-chain.",
  },
  "blocked-permit": {
    id: "blocked-permit",
    label: "Blocked by permit",
    tradeExample: "Example: 140 USDC swap against a 100 USDC per-trade permit cap",
    stopIndex: 3,
    blocked: true,
    verdictTitle: "Stopped at Gate 4 · Permit limits",
    verdictCopy: "Your vault contract rejected the trade before any swap ran. Every token stayed inside your vault.",
  },
  "blocked-price": {
    id: "blocked-price",
    label: "Blocked by price check",
    tradeExample: "Example: 100 USDC swap on a pool quoted $30 below the minimum allowed price",
    stopIndex: 4,
    blocked: true,
    verdictTitle: "Stopped at Gate 5 · The price check",
    verdictCopy: "The permit allowed the size, then the price check blocked the bad fill on-chain. Nothing moved.",
  },
};

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined") return false;
  return (
    document.body.classList.contains("reduce-motion") ||
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export function TradeJourneyViz() {
  const [farmhand, setFarmhand] = useState<FarmhandMode>("weathervane");
  const [scenarioId, setScenarioId] = useState<ScenarioId>("pass");
  const [activeIndex, setActiveIndex] = useState<number>(5);
  const [playing, setPlaying] = useState<boolean>(false);

  const gates = FARMHAND_GATES[farmhand];
  const scenario = SCENARIOS[scenarioId];
  const activeGate = gates[activeIndex] ?? gates[0];

  useEffect(() => {
    if (!playing) return;
    const delay = prefersReducedMotion() ? 950 : 1200;
    const timer = window.setTimeout(() => {
      if (activeIndex >= scenario.stopIndex) {
        setPlaying(false);
        return;
      }
      setActiveIndex((prev) => Math.min(prev + 1, scenario.stopIndex));
    }, delay);
    return () => window.clearTimeout(timer);
  }, [playing, activeIndex, scenario.stopIndex]);

  const pickScenario = (next: ScenarioId) => {
    setScenarioId(next);
    if (prefersReducedMotion()) {
      setPlaying(false);
      setActiveIndex(SCENARIOS[next].stopIndex);
    } else {
      setActiveIndex(0);
      setPlaying(true);
    }
  };

  const pickFarmhand = (next: FarmhandMode) => {
    setFarmhand(next);
    setPlaying(false);
    setActiveIndex(SCENARIOS[scenarioId].stopIndex);
  };

  const replay = () => {
    setActiveIndex(0);
    setPlaying(true);
  };

  const gateState = (index: number): "passed" | "blocked" | "active" | "pending" | "skipped" | "bypassed" => {
    if (gates[index]?.bypassed) {
      if (index === activeIndex) return "bypassed";
      return index < activeIndex ? "bypassed" : "pending";
    }
    if (scenario.blocked && index > scenario.stopIndex) return "skipped";
    if (scenario.blocked && index === scenario.stopIndex) {
      return activeIndex >= scenario.stopIndex ? "blocked" : "pending";
    }
    if (index < activeIndex) return "passed";
    if (index === activeIndex) {
      return !playing && index === scenario.stopIndex && !scenario.blocked ? "passed" : "active";
    }
    return "pending";
  };

  const activeState = gateState(activeIndex);
  const activeIsBlocked = activeState === "blocked";
  const puckGate = gates[Math.min(activeIndex, scenario.stopIndex)] ?? gates[0];

  return (
    <figure className="docs-viz-plate" aria-labelledby="viz-trade-journey-title">
      <div className="docs-viz-head">
        <div>
          <span className="docs-viz-tag">Interactive illustration · Not live data</span>
          <h3 id="viz-trade-journey-title" className="docs-viz-title">
            One trade&apos;s journey through the fence
          </h3>
        </div>
        <div className="docs-viz-control-stack">
          <div className="docs-viz-controls" role="group" aria-label="Farmhand type">
            <button
              type="button"
              className={`docs-seg-btn ${farmhand === "weathervane" ? "is-active" : ""}`}
              aria-pressed={farmhand === "weathervane"}
              onClick={() => pickFarmhand("weathervane")}
            >
              Weathervane
            </button>
            <button
              type="button"
              className={`docs-seg-btn ${farmhand === "trench-digger" ? "is-active" : ""}`}
              aria-pressed={farmhand === "trench-digger"}
              onClick={() => pickFarmhand("trench-digger")}
            >
              Trench Digger · Rules only
            </button>
          </div>
          <div className="docs-viz-controls" role="group" aria-label="Trade journey scenario">
            {(["pass", "blocked-permit", "blocked-price"] as const).map((id) => (
              <button
                key={id}
                type="button"
                className={`docs-seg-btn ${scenarioId === id ? "is-active" : ""}`}
                aria-pressed={scenarioId === id}
                onClick={() => pickScenario(id)}
              >
                {SCENARIOS[id].label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <p className="docs-viz-example">{scenario.tradeExample}</p>

      <div className="docs-journey-stage">
        <svg
          className="docs-journey-svg"
          viewBox="0 0 774 228"
          role="img"
          aria-label={`Diagram showing a ${
            farmhand === "weathervane" ? "Weathervane" : "Trench Digger"
          } trade moving through checkpoints. Current scenario: ${scenario.label}.`}
        >
          <defs>
            <pattern id="ff-dots-meadow" width="10" height="10" patternUnits="userSpaceOnUse">
              <circle cx="2" cy="2" r="0.9" fill="#162e20" fillOpacity="0.08" />
            </pattern>
            <pattern id="ff-dots-vault" width="10" height="10" patternUnits="userSpaceOnUse">
              <circle cx="3" cy="3" r="0.95" fill="#1f4a32" fillOpacity="0.11" />
            </pattern>
          </defs>

          {/* Left side: Farmhand promise */}
          <rect x="10" y="12" width="368" height="204" rx="16" fill="#f7efda" stroke="#c8b68c" strokeWidth="1.5" />
          <rect x="10" y="12" width="368" height="204" rx="16" fill="url(#ff-dots-meadow)" />
          <rect x="24" y="24" width="218" height="24" rx="12" fill="#fbf5e6" stroke="#162e20" strokeWidth="1.5" />
          <text x="133" y="40" textAnchor="middle" className="docs-svg-zone-label">
            FARMHAND PROMISE · OFF-CHAIN
          </text>

          {/* Right side: Vault hard limits */}
          <rect x="394" y="12" width="370" height="204" rx="16" fill="#edf4e1" stroke="#5b8240" strokeWidth="2" />
          <rect x="394" y="12" width="370" height="204" rx="16" fill="url(#ff-dots-vault)" />
          <rect x="520" y="24" width="230" height="24" rx="12" fill="#1f4a32" stroke="#162e20" strokeWidth="1.5" />
          <text x="635" y="40" textAnchor="middle" className="docs-svg-zone-label is-vault">
            YOUR VAULT · ON-CHAIN LIMITS
          </text>

          {/* Winding sandy farm footpath */}
          <path
            d="M 68 128 C 122 128, 138 108, 192 108 C 246 108, 262 128, 316 128 C 374 128, 396 108, 454 108 C 510 108, 524 128, 578 128 C 632 128, 654 118, 706 118"
            fill="none"
            stroke="#162e20"
            strokeWidth="22"
            strokeLinecap="round"
          />
          <path
            d="M 68 128 C 122 128, 138 108, 192 108 C 246 108, 262 128, 316 128 C 374 128, 396 108, 454 108 C 510 108, 524 128, 578 128 C 632 128, 654 118, 706 118"
            fill="none"
            stroke="#f2dfb3"
            strokeWidth="17"
            strokeLinecap="round"
          />
          <path
            d="M 68 128 C 122 128, 138 108, 192 108 C 246 108, 262 128, 316 128 C 374 128, 396 108, 454 108 C 510 108, 524 128, 578 128 C 632 128, 654 118, 706 118"
            fill="none"
            stroke="#c78b3c"
            strokeWidth="2"
            strokeDasharray="6 7"
            strokeLinecap="round"
          />

          {/* Hand-inked wooden fence dividing Farmhand side from on-chain Vault */}
          <g className="docs-svg-fence" aria-hidden="true">
            <rect x="382" y="42" width="8" height="164" rx="3" fill="#c78b3c" stroke="#162e20" strokeWidth="2" />
            <rect x="373" y="72" width="26" height="8" rx="3" fill="#e1b160" stroke="#162e20" strokeWidth="1.8" />
            <rect x="373" y="156" width="26" height="8" rx="3" fill="#e1b160" stroke="#162e20" strokeWidth="1.8" />
            <circle cx="386" cy="36" r="13" fill="#efc44f" stroke="#162e20" strokeWidth="2" />
            <path d="M 386 29 L 392 32 V 37 C 392 40.5 389 42.8 386 44 C 383 42.8 380 40.5 380 37 V 32 Z" fill="#1f4a32" stroke="#162e20" strokeWidth="1.2" />
          </g>

          {/* Gate stations */}
          {gates.map((gate, index) => {
            const state = gateState(index);
            const isSelected = index === activeIndex;
            const fill =
              state === "passed"
                ? "#5b8240"
                : state === "blocked"
                  ? "#b04334"
                  : state === "active"
                    ? "#efc44f"
                    : state === "bypassed"
                      ? "#e8e1cc"
                      : state === "skipped"
                        ? "#e6dfc9"
                        : "#fbf5e6";
            const textColor = state === "passed" || state === "blocked" ? "#fffdf5" : "#162e20";
            return (
              <g key={gate.id} className={`docs-svg-node is-${state}`}>
                {isSelected && (
                  <circle
                    cx={gate.x}
                    cy={gate.y}
                    r="31"
                    fill="none"
                    stroke={state === "blocked" ? "#b04334" : "#162e20"}
                    strokeWidth="2.5"
                    strokeDasharray="5 4"
                  />
                )}
                <rect
                  x={gate.x - 4}
                  y={gate.y + 20}
                  width="8"
                  height="22"
                  rx="2"
                  fill="#c78b3c"
                  stroke="#162e20"
                  strokeWidth="1.8"
                />
                {state === "blocked" && (
                  <rect
                    x={gate.x - 32}
                    y={gate.y - 36}
                    width="64"
                    height="9"
                    rx="4"
                    fill="#b04334"
                    stroke="#162e20"
                    strokeWidth="1.8"
                  />
                )}
                <circle
                  cx={gate.x}
                  cy={gate.y}
                  r="23"
                  fill={fill}
                  stroke={state === "bypassed" ? "#8c8269" : "#162e20"}
                  strokeWidth={state === "bypassed" ? "2" : "2.4"}
                  strokeDasharray={state === "bypassed" ? "4 3" : undefined}
                />
                {state === "passed" ? (
                  <path
                    d={`M ${gate.x - 8} ${gate.y + 1} L ${gate.x - 2} ${gate.y + 7} L ${gate.x + 9} ${gate.y - 7}`}
                    fill="none"
                    stroke="#fffdf5"
                    strokeWidth="3.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                ) : state === "blocked" ? (
                  <path
                    d={`M ${gate.x - 7} ${gate.y - 7} L ${gate.x + 7} ${gate.y + 7} M ${gate.x + 7} ${gate.y - 7} L ${gate.x - 7} ${gate.y + 7}`}
                    fill="none"
                    stroke="#fffdf5"
                    strokeWidth="3.2"
                    strokeLinecap="round"
                  />
                ) : state === "bypassed" ? (
                  <line
                    x1={gate.x - 9}
                    y1={gate.y}
                    x2={gate.x + 9}
                    y2={gate.y}
                    stroke="#6c6552"
                    strokeWidth="3"
                    strokeLinecap="round"
                  />
                ) : (
                  <text
                    x={gate.x}
                    y={gate.y + 5}
                    textAnchor="middle"
                    fill={textColor}
                    className="docs-svg-step-num"
                  >
                    {gate.step}
                  </text>
                )}
                <rect
                  x={gate.x - 45}
                  y={gate.y + 39}
                  width="90"
                  height="24"
                  rx="8"
                  fill={isSelected ? "#162e20" : "#fbf5e6"}
                  stroke={state === "bypassed" && !isSelected ? "#9b8f74" : "#162e20"}
                  strokeWidth="1.6"
                />
                <text
                  x={gate.x}
                  y={gate.y + 55}
                  textAnchor="middle"
                  fill={isSelected ? "#fbf5e6" : state === "bypassed" ? "#5c6652" : "#162e20"}
                  className="docs-svg-node-label"
                >
                  {gate.shortLabel}
                </text>
              </g>
            );
          })}

          {/* Traveling trade token marker */}
          <g
            className="docs-svg-puck"
            style={{
              transform: `translate(${puckGate.x}px, ${
                scenario.blocked && activeIndex >= scenario.stopIndex ? puckGate.y - 50 : puckGate.y - 38
              }px)`,
            }}
            aria-hidden="true"
          >
            <circle
              cx="0"
              cy="0"
              r="11"
              fill={scenario.blocked && activeIndex >= scenario.stopIndex ? "#b04334" : "#efc44f"}
              stroke="#162e20"
              strokeWidth="2.2"
            />
            <circle cx="0" cy="0" r="4" fill="#fbf5e6" />
          </g>
        </svg>
      </div>

      {/* Keyboard-accessible gate selector strip */}
      <div className="docs-journey-steps" role="group" aria-label="Inspect each checkpoint">
        {gates.map((gate, index) => {
          const state = gateState(index);
          const disabled = state === "skipped";
          return (
            <button
              key={gate.id}
              type="button"
              disabled={disabled}
              className={`docs-step-chip is-${state} ${activeIndex === index ? "is-selected" : ""}`}
              aria-pressed={activeIndex === index}
              onClick={() => {
                setPlaying(false);
                setActiveIndex(index);
              }}
            >
              <span className="docs-step-peg" aria-hidden="true">
                {state === "passed" ? "✓" : state === "blocked" ? "✕" : state === "bypassed" ? "–" : gate.step}
              </span>
              <span>{gate.shortLabel}</span>
            </button>
          );
        })}
      </div>

      {/* Live inspector card for the highlighted gate */}
      <div className={`docs-viz-inspector ${activeIsBlocked ? "is-blocked" : ""}`} aria-live="polite">
        <div className="docs-viz-inspector-top">
          <span className={`docs-zone-badge is-${activeGate.zone}`}>{activeGate.zoneLabel}</span>
          <div className="docs-viz-transport">
            <button
              type="button"
              className="docs-mini-btn"
              onClick={() => {
                setPlaying(false);
                setActiveIndex((prev) => Math.max(0, prev - 1));
              }}
              disabled={activeIndex === 0}
            >
              Previous
            </button>
            <button
              type="button"
              className="docs-mini-btn"
              onClick={() => {
                setPlaying(false);
                setActiveIndex((prev) => Math.min(scenario.stopIndex, prev + 1));
              }}
              disabled={activeIndex >= scenario.stopIndex}
            >
              Next
            </button>
            <button
              type="button"
              className="docs-mini-btn is-gold"
              onClick={() => (playing ? setPlaying(false) : replay())}
            >
              <Icon name={playing ? "clock" : "arrow"} />
              <span>{playing ? "Pause" : "Replay trade"}</span>
            </button>
          </div>
        </div>

        <h4 className="docs-viz-inspector-title">
          Gate {activeGate.step}: {activeGate.title}
        </h4>
        <p className="docs-viz-inspector-copy">{activeGate.summary}</p>
        <p className={`docs-viz-verdict ${activeIsBlocked ? "is-blocked" : "is-pass"}`}>
          <Icon name={activeIsBlocked ? "alert" : "shield"} />
          <span>{activeIsBlocked ? activeGate.failDetail : activeGate.passDetail}</span>
        </p>

        {activeIndex === scenario.stopIndex && !playing && (
          <div className={`docs-viz-final ${scenario.blocked ? "is-blocked" : "is-pass"}`}>
            <strong>{scenario.verdictTitle}.</strong> {scenario.verdictCopy}
          </div>
        )}
      </div>

      <figcaption className="docs-viz-caption">
        Illustrative walkthrough. Switch between Weathervane and rules-only Trench Digger to see where off-chain steps
        differ while your on-chain vault limits stay identical.
      </figcaption>
    </figure>
  );
}
