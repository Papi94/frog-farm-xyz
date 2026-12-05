"use client";

import { useEffect, useState } from "react";
import { Icon } from "@/components/icons";

type AgentMode = "weathervane" | "trench-digger";
type ScenarioId = "pass" | "paused-news" | "blocked-permissions" | "blocked-price";

interface StepDefinition {
  id: string;
  step: number;
  shortLabel: string;
  title: string;
  zone: "agent" | "vault";
  zoneLabel: string;
  x: number;
  y: number;
  summary: string;
  passDetail: string;
  failDetail?: string;
}

const AGENT_STEPS: Record<AgentMode, readonly StepDefinition[]> = {
  weathervane: [
    {
      id: "rule",
      step: 1,
      shortLabel: "50-day rule",
      title: "Weathervane checks the 50-day trend",
      zone: "agent",
      zoneLabel: "Farmhand check · Off-chain",
      x: 68,
      y: 128,
      summary:
        "Weathervane compares market price to its 50-day average. More than 3% above targets 60% in the asset; more than 3% below moves to cash; in between holds steady.",
      passDetail: "Price sits 4.2% above its 50-day average, so Weathervane prepares a 100 USDC buy.",
    },
    {
      id: "news-gate",
      step: 2,
      shortLabel: "News Gate",
      title: "News Gate checks for scheduled events and hacks",
      zone: "agent",
      zoneLabel: "Farmhand check · Off-chain",
      x: 192,
      y: 108,
      summary:
        "Pauses new buys around Fed and CPI announcements, during a USDC depeg, and for 72 hours after a large exchange hack. Never forces a trade.",
      passDetail: "No Fed, CPI, USDC depeg, or 72-hour hack pause is active. Clear to continue.",
      failDetail: "Paused off-chain. A CPI announcement window is open, so the Farmhand skips the buy and sends no transaction.",
    },
    {
      id: "simulate",
      step: 3,
      shortLabel: "Simulate",
      title: "Farmhand simulates the swap before sending",
      zone: "agent",
      zoneLabel: "Farmhand check · Off-chain",
      x: 316,
      y: 128,
      summary: "Before touching the chain, the Farmhand checks the quote, simulates the transaction, and prepares a signed report.",
      passDetail: "Simulation succeeds. The Farmhand sends the trade to your vault contract.",
    },
    {
      id: "permissions",
      step: 4,
      shortLabel: "Permissions",
      title: "Vault checks your signed permissions",
      zone: "vault",
      zoneLabel: "Vault limit · On-chain",
      x: 454,
      y: 108,
      summary: "Your vault contract checks the token pair, per-trade cap, total budget, 6-hour trade window, and expiry.",
      passDetail: "100 USDC fits your 100 USDC cap, budget has room, and 3 of 4 window slots remain.",
      failDetail: "Blocked on-chain. The requested 140 USDC trade exceeds your 100 USDC per-trade cap.",
    },
    {
      id: "price",
      step: 5,
      shortLabel: "Price check",
      title: "The price check compares the fill with Chainlink",
      zone: "vault",
      zoneLabel: "Vault limit · On-chain",
      x: 578,
      y: 128,
      summary: "A rule built into your vault checks that swap output is no worse than Chainlink minus your allowed spread.",
      passDetail: "The quoted fill is within 2% below Chainlink for the pair, the default spread.",
      failDetail: "Blocked on-chain. The pool quote lands $30.00 below your minimum allowed price.",
    },
    {
      id: "outcome",
      step: 6,
      shortLabel: "Vault",
      title: "Swap settles inside your vault",
      zone: "vault",
      zoneLabel: "Vault outcome · On-chain",
      x: 706,
      y: 118,
      summary: "Approved swaps settle straight into your vault. Blocked trades revert and leave every token untouched.",
      passDetail: "Executed. The bought tokens stay inside your vault, where only your wallet can withdraw.",
      failDetail: "Trade reverted. Your vault funds never leave.",
    },
  ],
  "trench-digger": [
    {
      id: "rule",
      step: 1,
      shortLabel: "Drop rule",
      title: "Trench Digger checks your drop triggers",
      zone: "agent",
      zoneLabel: "Farmhand check · Off-chain",
      x: 68,
      y: 128,
      summary:
        "Checks your chosen dip triggers, default 5% in 24 hours, 15% below the 30-day high, or 7% below the 20-day average, with Coinbase prices cross-checked against Chainlink. Holds what it buys unless you chose take profit.",
      passDetail: "Price dropped 5.4% in 24 hours and Coinbase agrees with Chainlink within 0.3%. Prepares a 100 USDC buy.",
    },
    {
      id: "news-gate",
      step: 2,
      shortLabel: "News Gate",
      title: "News Gate checks for scheduled events and hacks",
      zone: "agent",
      zoneLabel: "Farmhand check · Off-chain",
      x: 192,
      y: 108,
      summary:
        "Pauses new buys around Fed and CPI announcements, during a USDC depeg, and for 72 hours after a large exchange hack. Never forces a trade.",
      passDetail: "No Fed, CPI, USDC depeg, or 72-hour hack pause is active. Clear to continue.",
      failDetail: "Paused off-chain. A large exchange hack happened inside the last 72 hours, so Trench Digger holds back.",
    },
    {
      id: "simulate",
      step: 3,
      shortLabel: "Simulate",
      title: "Farmhand simulates the buy before sending",
      zone: "agent",
      zoneLabel: "Farmhand check · Off-chain",
      x: 316,
      y: 128,
      summary: "Before touching the chain, the Farmhand checks the quote, simulates the transaction, and prepares a signed report.",
      passDetail: "Simulation succeeds. The Farmhand sends the buy to your vault contract.",
    },
    {
      id: "permissions",
      step: 4,
      shortLabel: "Permissions",
      title: "Vault checks your signed permissions",
      zone: "vault",
      zoneLabel: "Vault limit · On-chain",
      x: 454,
      y: 108,
      summary: "Your vault enforces the exact same on-chain permissions for every Farmhand: pair, cap, budget, 6-hour window, and expiry.",
      passDetail: "100 USDC fits your 100 USDC cap, budget has room, and 3 of 4 window slots remain.",
      failDetail: "Blocked on-chain. The requested 140 USDC buy exceeds your 100 USDC per-trade cap.",
    },
    {
      id: "price",
      step: 5,
      shortLabel: "Price check",
      title: "The price check compares the fill with Chainlink",
      zone: "vault",
      zoneLabel: "Vault limit · On-chain",
      x: 578,
      y: 128,
      summary: "A rule built into your vault checks that swap output stays within your allowed spread below Chainlink.",
      passDetail: "The quoted fill is within 2% below Chainlink for the pair, the default spread.",
      failDetail: "Blocked on-chain. The pool quote lands $30.00 below your minimum allowed price.",
    },
    {
      id: "outcome",
      step: 6,
      shortLabel: "Vault",
      title: "Swap settles inside your vault",
      zone: "vault",
      zoneLabel: "Vault outcome · On-chain",
      x: 706,
      y: 118,
      summary: "Approved buys settle straight into your vault. Blocked trades revert and leave every token untouched.",
      passDetail: "Executed. The bought tokens stay inside your vault, where only your wallet can withdraw.",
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
    tradeExample: "Example: 100 USDC swap inside a 100 USDC cap and the default 2% spread",
    stopIndex: 5,
    blocked: false,
    verdictTitle: "Trade executed inside your vault",
    verdictCopy: "Every check passed. Output tokens stayed inside your vault and appeared in Activity.",
  },
  "paused-news": {
    id: "paused-news",
    label: "Paused by News Gate",
    tradeExample: "Example: buy signal fires during a CPI window or within 72 hours of a large exchange hack",
    stopIndex: 1,
    blocked: true,
    verdictTitle: "Paused at Step 2 · News Gate",
    verdictCopy: "The Farmhand paused off-chain and sent no transaction. Your vault balances did not move.",
  },
  "blocked-permissions": {
    id: "blocked-permissions",
    label: "Blocked by permissions",
    tradeExample: "Example: 140 USDC swap against a 100 USDC per-trade cap",
    stopIndex: 3,
    blocked: true,
    verdictTitle: "Blocked at Step 4 · Permissions",
    verdictCopy: "Your vault contract rejected the trade before any swap ran. Every token stayed inside your vault.",
  },
  "blocked-price": {
    id: "blocked-price",
    label: "Blocked by price check",
    tradeExample: "Example: 100 USDC swap on a pool quoted $30 below the minimum allowed price",
    stopIndex: 4,
    blocked: true,
    verdictTitle: "Blocked at Step 5 · The price check",
    verdictCopy: "Permissions allowed the size, then the price check blocked the bad fill on-chain. Nothing moved.",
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
  const [agent, setAgent] = useState<AgentMode>("weathervane");
  const [scenarioId, setScenarioId] = useState<ScenarioId>("pass");
  const [activeIndex, setActiveIndex] = useState<number>(5);
  const [playing, setPlaying] = useState<boolean>(false);

  const steps = AGENT_STEPS[agent];
  const scenario = SCENARIOS[scenarioId];
  const activeStep = steps[activeIndex] ?? steps[0];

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

  const pickAgent = (next: AgentMode) => {
    setAgent(next);
    setPlaying(false);
    setActiveIndex(SCENARIOS[scenarioId].stopIndex);
  };

  const replay = () => {
    setActiveIndex(0);
    setPlaying(true);
  };

  const stepState = (index: number): "passed" | "blocked" | "active" | "pending" | "skipped" => {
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

  const activeState = stepState(activeIndex);
  const showFinal = activeIndex === scenario.stopIndex && !playing;
  // A passing trade states its outcome once, in the final box, not in the step text as well.
  const passedFinal = showFinal && !scenario.blocked;
  const activeIsBlocked = activeState === "blocked";
  const puckStep = steps[Math.min(activeIndex, scenario.stopIndex)] ?? steps[0];

  return (
    <figure className="docs-viz-plate" aria-labelledby="viz-trade-journey-title">
      <div className="docs-viz-head">
        <div>
          <span className="docs-viz-tag">Interactive illustration · Not live data</span>
          <h3 id="viz-trade-journey-title" className="docs-viz-title">
            How a trade moves from Farmhand to vault
          </h3>
        </div>
        <div className="docs-viz-control-stack">
          <div className="docs-viz-controls" role="group" aria-label="Farmhand">
            <button
              type="button"
              className={`docs-seg-btn ${agent === "weathervane" ? "is-active" : ""}`}
              aria-pressed={agent === "weathervane"}
              onClick={() => pickAgent("weathervane")}
            >
              Weathervane
            </button>
            <button
              type="button"
              className={`docs-seg-btn ${agent === "trench-digger" ? "is-active" : ""}`}
              aria-pressed={agent === "trench-digger"}
              onClick={() => pickAgent("trench-digger")}
            >
              Trench Digger
            </button>
          </div>
          <div className="docs-viz-controls" role="group" aria-label="Trade scenario">
            {(["pass", "paused-news", "blocked-permissions", "blocked-price"] as const).map((id) => (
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
            agent === "weathervane" ? "Weathervane" : "Trench Digger"
          } trade moving from off-chain checks into your on-chain vault. Current scenario: ${scenario.label}.`}
        >
          <defs>
            <pattern id="ff-dots-agent" width="10" height="10" patternUnits="userSpaceOnUse">
              <circle cx="2" cy="2" r="0.9" fill="#162e20" fillOpacity="0.08" />
            </pattern>
            <pattern id="ff-dots-vault" width="10" height="10" patternUnits="userSpaceOnUse">
              <circle cx="3" cy="3" r="0.95" fill="#1f4a32" fillOpacity="0.11" />
            </pattern>
          </defs>

          {/* Left zone: Off-chain agent checks */}
          <rect x="10" y="12" width="368" height="204" rx="16" fill="#f7efda" stroke="#c8b68c" strokeWidth="1.5" />
          <rect x="10" y="12" width="368" height="204" rx="16" fill="url(#ff-dots-agent)" />
          <rect x="24" y="24" width="204" height="24" rx="12" fill="#fbf5e6" stroke="#162e20" strokeWidth="1.5" />
          <text x="126" y="40" textAnchor="middle" className="docs-svg-zone-label">
            FARMHAND CHECKS · OFF-CHAIN
          </text>

          {/* Right zone: On-chain vault limits */}
          <rect x="394" y="12" width="370" height="204" rx="16" fill="#edf4e1" stroke="#5b8240" strokeWidth="2" />
          <rect x="394" y="12" width="370" height="204" rx="16" fill="url(#ff-dots-vault)" />
          <rect x="520" y="24" width="230" height="24" rx="12" fill="#1f4a32" stroke="#162e20" strokeWidth="1.5" />
          <text x="635" y="40" textAnchor="middle" className="docs-svg-zone-label is-vault">
            YOUR VAULT · ON-CHAIN LIMITS
          </text>

          {/* Path connecting steps */}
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

          {/* On-chain boundary divider */}
          <g aria-hidden="true">
            <line x1="386" y1="48" x2="386" y2="206" stroke="#162e20" strokeWidth="3" strokeDasharray="6 4" />
            <circle cx="386" cy="36" r="13" fill="#efc44f" stroke="#162e20" strokeWidth="2" />
            <path
              d="M 386 29 L 392 32 V 37 C 392 40.5 389 42.8 386 44 C 383 42.8 380 40.5 380 37 V 32 Z"
              fill="#1f4a32"
              stroke="#162e20"
              strokeWidth="1.2"
            />
          </g>

          {/* Step stations */}
          {steps.map((step, index) => {
            const state = stepState(index);
            const isSelected = index === activeIndex;
            const fill =
              state === "passed"
                ? "#5b8240"
                : state === "blocked"
                  ? "#b04334"
                  : state === "active"
                    ? "#efc44f"
                    : state === "skipped"
                      ? "#e6dfc9"
                      : "#fbf5e6";
            const textColor = state === "passed" || state === "blocked" ? "#fffdf5" : "#162e20";
            return (
              <g key={step.id} className={`docs-svg-node is-${state}`}>
                {isSelected && (
                  <circle
                    cx={step.x}
                    cy={step.y}
                    r="31"
                    fill="none"
                    stroke={state === "blocked" ? "#b04334" : "#162e20"}
                    strokeWidth="2.5"
                    strokeDasharray="5 4"
                  />
                )}
                <rect
                  x={step.x - 4}
                  y={step.y + 20}
                  width="8"
                  height="22"
                  rx="2"
                  fill="#c78b3c"
                  stroke="#162e20"
                  strokeWidth="1.8"
                />
                {state === "blocked" && (
                  <rect
                    x={step.x - 32}
                    y={step.y - 36}
                    width="64"
                    height="9"
                    rx="4"
                    fill="#b04334"
                    stroke="#162e20"
                    strokeWidth="1.8"
                  />
                )}
                <circle cx={step.x} cy={step.y} r="23" fill={fill} stroke="#162e20" strokeWidth="2.4" />
                {state === "passed" ? (
                  <path
                    d={`M ${step.x - 8} ${step.y + 1} L ${step.x - 2} ${step.y + 7} L ${step.x + 9} ${step.y - 7}`}
                    fill="none"
                    stroke="#fffdf5"
                    strokeWidth="3.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                ) : state === "blocked" ? (
                  <path
                    d={`M ${step.x - 7} ${step.y - 7} L ${step.x + 7} ${step.y + 7} M ${step.x + 7} ${step.y - 7} L ${step.x - 7} ${step.y + 7}`}
                    fill="none"
                    stroke="#fffdf5"
                    strokeWidth="3.2"
                    strokeLinecap="round"
                  />
                ) : (
                  <text
                    x={step.x}
                    y={step.y + 5}
                    textAnchor="middle"
                    fill={textColor}
                    className="docs-svg-step-num"
                  >
                    {step.step}
                  </text>
                )}
                <rect
                  x={step.x - 45}
                  y={step.y + 39}
                  width="90"
                  height="24"
                  rx="8"
                  fill={isSelected ? "#162e20" : "#fbf5e6"}
                  stroke="#162e20"
                  strokeWidth="1.6"
                />
                <text
                  x={step.x}
                  y={step.y + 55}
                  textAnchor="middle"
                  fill={isSelected ? "#fbf5e6" : "#162e20"}
                  className="docs-svg-node-label"
                >
                  {step.shortLabel}
                </text>
              </g>
            );
          })}

          {/* Traveling trade marker */}
          <g
            className="docs-svg-puck"
            style={{
              transform: `translate(${puckStep.x}px, ${
                scenario.blocked && activeIndex >= scenario.stopIndex ? puckStep.y - 50 : puckStep.y - 38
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

      {/* Keyboard-accessible step selector */}
      <div className="docs-journey-steps" role="group" aria-label="Inspect each step">
        {steps.map((step, index) => {
          const state = stepState(index);
          const disabled = state === "skipped";
          return (
            <button
              key={step.id}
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
                {state === "passed" ? "✓" : state === "blocked" ? "✕" : step.step}
              </span>
              <span>{step.shortLabel}</span>
            </button>
          );
        })}
      </div>

      {/* Live inspector card */}
      <div className={`docs-viz-inspector ${activeIsBlocked ? "is-blocked" : ""}`} aria-live="polite">
        <div className="docs-viz-inspector-top">
          <span className={`docs-zone-badge is-${activeStep.zone === "vault" ? "vault" : "farmhand"}`}>
            {activeStep.zoneLabel}
          </span>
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
          Step {activeStep.step}: {activeStep.title}
        </h4>
        {!passedFinal && (
          <>
            <p className="docs-viz-inspector-copy">{activeStep.summary}</p>
            <p className={`docs-viz-verdict ${activeIsBlocked ? "is-blocked" : "is-pass"}`}>
              <Icon name={activeIsBlocked ? "alert" : "shield"} />
              <span>{activeIsBlocked ? activeStep.failDetail : activeStep.passDetail}</span>
            </p>
          </>
        )}

        {showFinal && (
          <div className={`docs-viz-final ${scenario.blocked ? "is-blocked" : "is-pass"}`}>
            <strong>{scenario.verdictTitle}.</strong> {scenario.verdictCopy}
          </div>
        )}
      </div>

      <figcaption className="docs-viz-caption">
        Illustrative walkthrough. Switch between Weathervane and Trench Digger or pick a scenario to see where off-chain
        checks end and on-chain vault limits take over.
      </figcaption>
    </figure>
  );
}
