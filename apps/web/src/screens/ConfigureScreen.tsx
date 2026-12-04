"use client";

import Link from "next/link";
import { art } from "@/art/manifest";
import { useFarm, useSelectedVault, vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";
import { FieldPlaque, Notice, PageHeading, Status } from "@/components/ui";
import { WEATHERVANE_STEPS } from "@/lib/farmhandRoster";
import { useFieldName } from "@/lib/hooks";

/**
 * Honest read-only explainer of how Weathervane decides.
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
        description="One strategy family across Frog Farm. Fixed rules lead, a signal score proposes moves, and your vault enforces every limit on-chain."
        actions={
          config.factory ? (
            <Link className="game-btn game-btn-gold game-btn-sm" href={vaultHref("/permissions", vault)}>
              <Icon name="permit" /> Set permissions
            </Link>
          ) : (
            <Status label={`Not deployed on ${config.name} yet`} kind="warning" />
          )
        }
      />

      {vault && <FieldPlaque name={name} config={config} />}

      <Notice kind="info">
        This page is read-only. Strategy logic is built into Weathervane. Your vault limits, pairs, caps, and expiry are set on-chain on the Permissions screen.
      </Notice>

      <div className="flow-two-columns">
        <section className="card flow-form-sheet">
          <div className="card-head">
            <div>
              <span className="flow-form-kicker">
                <Icon name="sprout" /> FOUR-STEP DECISION CHAIN
              </span>
              <h2>How Weathervane decides</h2>
            </div>
            <Status label="Read-only" kind="neutral" />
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
            <strong>Markets covered</strong>
            <p className="muted small">
              Hedera: BTC and ETH. Base: BTC, ETH, and about 10 tokenized stocks once Base mainnet deploys. Every decision writes a signed journal entry in plain sentences.
            </p>
          </div>

          <div className="actions flow-form-actions">
            {config.factory && (
              <Link className="game-btn game-btn-gold" href={vaultHref("/permissions", vault)}>
                <Icon name="permit" /> Set permissions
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
              Builds BTC or ETH on pullbacks and trims when heavy. News can only make it hold back, never force a trade.
            </p>
          </section>

          <section className="card">
            <span className="eyebrow">COMING NEXT</span>
            <h3>Range orders</h3>
            <p className="muted small">
              Weathervane will be able to post fee-earning orders as Uniswap liquidity bands instead of swapping, like fence lines laid out at price levels.
            </p>
          </section>
        </aside>
      </div>
    </>
  );
}
