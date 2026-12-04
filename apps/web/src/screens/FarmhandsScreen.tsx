"use client";

import Link from "next/link";
import { art } from "@/art/manifest";
import { useFarm, useSelectedVault, vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { RangeOrderLadder } from "@/components/RangeOrderLadder";
import { SpotArt } from "@/components/SpotArt";
import { PageHeading, Status } from "@/components/ui";
import { features } from "@/config/features";
import {
  deriveChainPerformance,
  deriveFarmhandStatus,
  latestJournalEntry,
  STRATEGY_ROSTER,
  WEATHERVANE_STEPS,
} from "@/lib/farmhandRoster";
import { useActivity, useVaultState } from "@/lib/hooks";
import type { RangeOrderHookAdapter } from "@/lib/rangeOrders";

export interface FarmhandsScreenProps {
  /** Optional FrogVault v2 range-order adapter rendered only when NEXT_PUBLIC_FEATURE_RANGE_ORDERS is enabled. */
  rangeOrders?: {
    adapter: RangeOrderHookAdapter;
    marketSymbol?: string;
    marketPriceUsd: number;
    previewNotice?: string;
  };
}

/**
 * Simplified Farmhands hub centered on one strategy family (Weathervane + Trench Digger + Balancer + Bring your own).
 * Answers the four live questions at a glance for the selected vault: status, journal, result vs holding, and actions.
 */
export function FarmhandsScreen({ rangeOrders }: FarmhandsScreenProps = {}) {
  const { config } = useFarm();
  const { vault } = useSelectedVault();
  const stateQuery = useVaultState(config, vault);
  const activityQuery = useActivity(config, vault);
  const state = stateQuery.data;
  const activity = activityQuery.data?.items ?? [];

  const liveStatus = deriveFarmhandStatus({ config, state, activity });
  const perf = deriveChainPerformance({ config, state, activity });
  const journal = latestJournalEntry({ config, state, activity });

  const hireHref = vaultHref("/permissions", vault);
  const withdrawHref = vaultHref("/withdraw", vault);
  const revokeHref = vaultHref("/revoke", vault);
  const activityHref = vaultHref("/activity", vault);
  const vaultPermissionsHref = vault ? `${vaultHref("/vault", vault)}&tab=permissions` : "/permissions";
  const hasPermits = Boolean(state && state.grants.length > 0);
  const statusArt = liveStatus.pose === "active" ? art.weathervane : art.weathervaneResting;

  return (
    <>
      <PageHeading
        eyebrow="Trading agents · The Crew"
        title="Farmhands"
        description="Automated agents that trade inside the limits your vault enforces on-chain. One strategy family, plus a path for your own agent."
        actions={
          config.factory ? (
            <Link className="game-btn game-btn-gold game-btn-sm" href={hireHref}>
              <Icon name="permit" /> {hasPermits ? "Set permissions" : "Hire Weathervane"}
            </Link>
          ) : (
            <Status label={`Not deployed on ${config.name} yet`} kind="warning" />
          )
        }
      />

      {/* Four questions at a glance, backed purely by live on-chain vault state */}
      <section className="fh-glance-card" aria-label="Farmhand status at a glance">
        <div className="fh-glance-character">
          <SpotArt asset={statusArt} className="fh-glance-art" />
          <Status label={liveStatus.label} kind={liveStatus.kind} />
          <strong>Weathervane</strong>
          <small className="muted">{config.name}</small>
        </div>

        <div className="fh-glance-grid">
          <article className="fh-qa-tile">
            <span className="fh-qa-kicker">1. WHAT IS IT DOING RIGHT NOW?</span>
            <h3>{liveStatus.label}</h3>
            <p className="muted small">{liveStatus.sentence}</p>
          </article>

          <article className="fh-qa-tile">
            <span className="fh-qa-kicker">2. WHAT DID IT DO AND WHY?</span>
            <h3>{journal.title}</h3>
            <p className="muted small">{journal.summary}</p>
            {vault && (
              <Link className="text-link small" href={activityHref}>
                Open full journal <Icon name="arrow" />
              </Link>
            )}
          </article>

          <article className="fh-qa-tile">
            <span className="fh-qa-kicker">3. HOW IS IT DOING?</span>
            <h3>{perf.headline}</h3>
            <p className="muted small">{perf.detail}</p>
          </article>

          <article className="fh-qa-tile">
            <span className="fh-qa-kicker">4. WHAT CAN I DO?</span>
            <h3>Owner controls</h3>
            <p className="muted small">Change limits, revoke access permanently, or withdraw funds anytime.</p>
            <div className="fh-qa-actions">
              {config.factory && (
                <Link className="game-btn game-btn-wood game-btn-sm" href={hasPermits ? vaultPermissionsHref : hireHref}>
                  {hasPermits ? "Change limits" : "Hire now"}
                </Link>
              )}
              {vault && hasPermits && (
                <Link className="btn btn-danger btn-small" href={revokeHref}>
                  Revoke
                </Link>
              )}
              {vault && (
                <Link className="text-link small" href={withdrawHref}>
                  Withdraw
                </Link>
              )}
            </div>
          </article>
        </div>
      </section>

      {/* Feature-flagged FrogVault v2 Range Orders price fence ladder (off by default) */}
      {features.rangeOrders && rangeOrders && (
        <RangeOrderLadder
          adapter={rangeOrders.adapter}
          marketSymbol={rangeOrders.marketSymbol}
          marketPriceUsd={rangeOrders.marketPriceUsd}
          previewNotice={rangeOrders.previewNotice}
        />
      )}

      {/* One strategy family roster */}
      <section className="stack" aria-label="Farmhand roster">
        <div className="fh-section-head">
          <div>
            <h2>Strategy family</h2>
            <p className="muted">
              Weathervane is the main trading Farmhand. Trench Digger and Balancer cover dip buying and steady mixes, and you can also bring your own agent.
            </p>
          </div>
          <Link className="text-link" href={vaultHref("/configure", vault)}>
            How Weathervane decides <Icon name="arrow" />
          </Link>
        </div>

        <div className="fh-roster-grid">
          {STRATEGY_ROSTER.map((strategy) => {
            return (
              <article key={strategy.id} className="fh-roster-card">
                <div className="fh-roster-top">
                  <SpotArt asset={strategy.activeArt} className="fh-roster-art" />
                  <div>
                    <Status label={strategy.badge} kind={strategy.id === "weathervane" ? "success" : "neutral"} />
                    <h3>{strategy.name}</h3>
                    <p className="small">{strategy.tagline}</p>
                  </div>
                </div>
                <p className="muted small">{strategy.howItDecides}</p>
                <p className="small">
                  <strong>Markets:</strong> {strategy.markets}
                </p>
                <p className="muted small">{strategy.availability}</p>
                {config.factory && (
                  <div className="fh-roster-footer">
                    <Link
                      className="game-btn game-btn-wood game-btn-sm"
                      href={
                        strategy.isOutsideAgent
                          ? `${hireHref}${vault ? "&operator=custom" : "?operator=custom"}`
                          : `${hireHref}${vault ? `&farmhand=${strategy.id}` : `?farmhand=${strategy.id}`}`
                      }
                    >
                      <Icon name="permit" /> {strategy.isOutsideAgent ? "Grant outside agent" : `Hire ${strategy.name}`}
                    </Link>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      </section>

      {/* Compact 4-step how Weathervane decides strip */}
      <section className="card fh-rules-strip" aria-label="How Weathervane decides">
        <div className="fh-rules-head">
          <div>
            <span className="eyebrow">HOW IT DECIDES</span>
            <h2>Rules first, then signals, then a model double-check</h2>
          </div>
          <Status label="Enforced on-chain" kind="info" />
        </div>
        <ol className="fh-rules-grid">
          {WEATHERVANE_STEPS.map((item) => (
            <li key={item.step}>
              <span className="strategy-step-num" aria-hidden="true">{item.step}</span>
              <strong>{item.title}</strong>
              <p className="muted small">{item.body}</p>
            </li>
          ))}
        </ol>
        <p className="muted small fh-range-note">
          Coming next: Weathervane range orders will post fee-earning liquidity bands at price levels, like fence lines across the field.
        </p>
      </section>
    </>
  );
}
