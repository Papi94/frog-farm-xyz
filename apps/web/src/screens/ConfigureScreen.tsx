"use client";

import Link from "next/link";
import { art } from "@/art/manifest";
import { useFarm, useSelectedVault } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";
import { ChainLabel, PageHeading, Status } from "@/components/ui";
import { STRATEGY_ROSTER, WEATHERVANE_STEPS } from "@/lib/farmhandRoster";
import { useFieldName } from "@/lib/hooks";
import { farmhandHireHref } from "@/lib/selectedVault";

const WEATHERVANE = STRATEGY_ROSTER.find((entry) => entry.id === "weathervane")!;

/**
 * Read-only explainer of how Weathervane decides.
 * Replaces the old browser-only settings form that was never sent to any Farmhand.
 * Real limits are signed on-chain separately on the Permissions screen.
 */
export function ConfigureScreen() {
  const { config } = useFarm();
  const { vault } = useSelectedVault();
  const [name] = useFieldName(config.id, vault);

  return (
    <>
      <PageHeading
        eyebrow="Farmhands · Strategy guide"
        title="How Weathervane works"
        description="Weathervane follows rules, not predictions. Your vault checks every trade."
        actions={
          config.factory ? undefined : <Status label={`Not deployed on ${config.name} yet`} kind="warning" />
        }
      />

      {vault && (
        <div className="flow-context flow-field-plaque">
          <span className="flow-field-icon">
            <Icon name="barn" />
          </span>
          <div>
            <span className="flow-context-label">YOUR VAULT</span>
            <strong>{name}</strong>
          </div>
          <div className="flow-context-meta">
            <ChainLabel name={config.name} testnet={config.testnet} />
            <span>
              <Icon name="lock" /> Owner only
            </span>
          </div>
        </div>
      )}

      <div className="flow-two-columns">
        <section className="card flow-form-sheet">
          <div className="card-head">
            <div>
              <h2>How Weathervane decides</h2>
            </div>
          </div>

          <ol className="strategy-step-list">
            {WEATHERVANE_STEPS.map((item) => (
              <li key={item.step} className="strategy-step-item">
                <span className="strategy-step-num" aria-hidden="true">{item.step}</span>
                <div>
                  <strong>{item.title}</strong>
                  <p className="muted">{item.body}</p>
                </div>
              </li>
            ))}
          </ol>

          <div className="strategy-footnote">
            <strong>Markets</strong>
            <p className="muted small">
              Today: test Bitcoin on Hedera testnet and Base Sepolia. Every decision is a signed report in plain sentences.
            </p>
          </div>

          <div className="actions flow-form-actions">
            {config.factory && (
              <Link className="game-btn game-btn-gold" href={farmhandHireHref(WEATHERVANE, vault)}>
                <Icon name="permit" /> Hire Weathervane
              </Link>
            )}
            <Link className="game-btn game-btn-wood" href="/farmhands">
              Back to Farmhands
            </Link>
          </div>
        </section>

        <aside className="stack">
          <section className="card strategy-art-card">
            <SpotArt asset={art.weathervane} className="strategy-art-hero" />
            <h3>Weathervane</h3>
            <p className="muted small">
              Follows the 50-day trend. Holds Bitcoin in uptrends, cash in downtrends. News can only make it hold back, never force a trade.
            </p>
          </section>
        </aside>
      </div>
    </>
  );
}
