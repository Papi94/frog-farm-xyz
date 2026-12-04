"use client";

import { useState } from "react";
import { Icon } from "@/components/icons";

type ClauseId = "pair" | "per-trade" | "budget" | "window" | "expiry" | "price-check";

interface ClauseInfo {
  id: ClauseId;
  label: string;
  exampleValue: string;
  vaultCheck: string;
  passesExample: string;
  blocksExample: string;
}

const CLAUSES: readonly ClauseInfo[] = [
  {
    id: "pair",
    label: "Token pair",
    exampleValue: "USDC to tWBTC",
    vaultCheck: "Vault verifies the exact input token, output token, swap adapter, and route hash.",
    passesExample: "A USDC-to-tWBTC swap on the approved route matches the permit.",
    blocksExample: "Any other token, unknown router, or unapproved pool reverts on-chain.",
  },
  {
    id: "per-trade",
    label: "Most per trade",
    exampleValue: "100 USDC",
    vaultCheck: "Vault checks that the single swap spends at most your per-trade cap.",
    passesExample: "An 80 USDC buy is inside the 100 USDC cap and may proceed.",
    blocksExample: "A 125 USDC buy breaks the cap and reverts before any tokens move.",
  },
  {
    id: "budget",
    label: "Total budget",
    exampleValue: "500 USDC",
    vaultCheck: "Vault tracks cumulative input spend across the permit's entire lifetime.",
    passesExample: "After 200 USDC spent, 300 USDC remains available for later buys.",
    blocksExample: "Once cumulative spend reaches 500 USDC, every further buy reverts.",
  },
  {
    id: "window",
    label: "Trades per window",
    exampleValue: "4 every 6 hours",
    vaultCheck: "Vault counts trades inside the open 6-hour rolling window.",
    passesExample: "Trade 3 of 4 in the open window proceeds normally.",
    blocksExample: "A 5th trade in the same 6-hour window reverts until the window resets.",
  },
  {
    id: "expiry",
    label: "Expiry",
    exampleValue: "30 days · exact UTC",
    vaultCheck: "Vault compares the current block timestamp against the permit expiry.",
    passesExample: "Before the UTC deadline, the permit stays active.",
    blocksExample: "One second after expiry, all trades stop automatically with no extra click.",
  },
  {
    id: "price-check",
    label: "The price check",
    exampleValue: "Chainlink minus 2.0%",
    vaultCheck: "Vault compares swap output against the Chainlink USD feeds minus your allowed spread.",
    passesExample: "A fill within 2.0% of Chainlink settles directly into your vault.",
    blocksExample: "A mispriced fill below the floor reverts and leaves every token untouched.",
  },
];

export function PermitCardViz() {
  const [selectedId, setSelectedId] = useState<ClauseId>("per-trade");
  const [carryOver, setCarryOver] = useState<boolean>(true);
  const selected = CLAUSES.find((c) => c.id === selectedId) ?? CLAUSES[0];

  return (
    <figure className="docs-viz-plate" aria-labelledby="viz-permit-card-title">
      <div className="docs-viz-head">
        <div>
          <span className="docs-viz-tag">Interactive illustration · Example permit, not live data</span>
          <h3 id="viz-permit-card-title" className="docs-viz-title">
            Inspect every clause on a work permit
          </h3>
        </div>
      </div>

      <p className="docs-viz-example">
        Hover, focus, or select any clause on the scroll to see what your vault enforces on-chain.
      </p>

      <div className="docs-permit-grid">
        {/* Interactive contract scroll card */}
        <div className="docs-permit-scroll" role="group" aria-label="Example work permit clauses">
          <div className="docs-permit-scroll-head">
            <span>WORK PERMIT · EXAMPLE</span>
            <span className="docs-permit-wax" aria-hidden="true">
              <Icon name="permit" />
            </span>
          </div>

          <p className="docs-permit-sentence">
            Weathervane may swap{" "}
            <button
              type="button"
              className={`docs-clause-token ${selectedId === "pair" ? "is-active" : ""}`}
              aria-pressed={selectedId === "pair"}
              onMouseEnter={() => setSelectedId("pair")}
              onFocus={() => setSelectedId("pair")}
              onClick={() => setSelectedId("pair")}
            >
              USDC to tWBTC
            </button>{" "}
            with up to{" "}
            <button
              type="button"
              className={`docs-clause-token ${selectedId === "per-trade" ? "is-active" : ""}`}
              aria-pressed={selectedId === "per-trade"}
              onMouseEnter={() => setSelectedId("per-trade")}
              onFocus={() => setSelectedId("per-trade")}
              onClick={() => setSelectedId("per-trade")}
            >
              100 USDC per trade
            </button>
            , spend up to{" "}
            <button
              type="button"
              className={`docs-clause-token ${selectedId === "budget" ? "is-active" : ""}`}
              aria-pressed={selectedId === "budget"}
              onMouseEnter={() => setSelectedId("budget")}
              onFocus={() => setSelectedId("budget")}
              onClick={() => setSelectedId("budget")}
            >
              500 USDC total
            </button>
            , make up to{" "}
            <button
              type="button"
              className={`docs-clause-token ${selectedId === "window" ? "is-active" : ""}`}
              aria-pressed={selectedId === "window"}
              onMouseEnter={() => setSelectedId("window")}
              onFocus={() => setSelectedId("window")}
              onClick={() => setSelectedId("window")}
            >
              4 trades every 6 hours
            </button>
            , active for{" "}
            <button
              type="button"
              className={`docs-clause-token ${selectedId === "expiry" ? "is-active" : ""}`}
              aria-pressed={selectedId === "expiry"}
              onMouseEnter={() => setSelectedId("expiry")}
              onFocus={() => setSelectedId("expiry")}
              onClick={() => setSelectedId("expiry")}
            >
              30 days
            </button>
            , protected by{" "}
            <button
              type="button"
              className={`docs-clause-token ${selectedId === "price-check" ? "is-active" : ""}`}
              aria-pressed={selectedId === "price-check"}
              onMouseEnter={() => setSelectedId("price-check")}
              onFocus={() => setSelectedId("price-check")}
              onClick={() => setSelectedId("price-check")}
            >
              the price check at 2.0%
            </button>
            .
          </p>

          <div className="docs-permit-clause-pills">
            {CLAUSES.map((clause) => (
              <button
                key={clause.id}
                type="button"
                className={`docs-clause-row ${selectedId === clause.id ? "is-active" : ""}`}
                aria-pressed={selectedId === clause.id}
                onMouseEnter={() => setSelectedId(clause.id)}
                onFocus={() => setSelectedId(clause.id)}
                onClick={() => setSelectedId(clause.id)}
              >
                <span>{clause.label}</span>
                <strong className="mono">{clause.exampleValue}</strong>
              </button>
            ))}
          </div>
        </div>

        {/* On-chain vault check inspector */}
        <div className="docs-permit-inspector" aria-live="polite">
          <span className="docs-zone-badge is-vault">Vault checks on-chain</span>
          <h4 className="docs-viz-inspector-title">
            {selected.label}: {selected.exampleValue}
          </h4>
          <p className="docs-viz-inspector-copy">{selected.vaultCheck}</p>

          <div className="docs-permit-outcomes">
            <p className="docs-viz-verdict is-pass">
              <Icon name="check" />
              <span>
                <strong>Allowed:</strong> {selected.passesExample}
              </span>
            </p>
            <p className="docs-viz-verdict is-blocked">
              <Icon name="alert" />
              <span>
                <strong>Blocked:</strong> {selected.blocksExample}
              </span>
            </p>
          </div>

          {/* Carry-over explainer for changing limits */}
          <div className="docs-permit-carry">
            <div className="docs-permit-carry-head">
              <strong>Changing limits mid-permit</strong>
              <button
                type="button"
                className="docs-mini-btn"
                aria-pressed={carryOver}
                onClick={() => setCarryOver((v) => !v)}
              >
                {carryOver ? "Mode: Keep same total" : "Mode: Fresh budget"}
              </button>
            </div>
            <p className="docs-permit-carry-copy">
              {carryOver
                ? "Example: 200 USDC already spent out of 500 USDC. Choosing keep the same total carries over only the remaining 300 USDC into the updated permit."
                : "Example: 200 USDC already spent out of 500 USDC. Setting a fresh 500 USDC budget starts a new 500 USDC spend cap from zero."}
            </p>
          </div>
        </div>
      </div>

      <figcaption className="docs-viz-caption">
        Illustrative permit card. Your vault smart contract enforces every highlighted clause before any swap executes.
      </figcaption>
    </figure>
  );
}
