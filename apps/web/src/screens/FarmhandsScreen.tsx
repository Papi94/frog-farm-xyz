"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useState } from "react";
import { art } from "@/art/manifest";
import { useFarm, useSelectedVault, vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";
import { PageHeading, PoliteStatus, Status } from "@/components/ui";
import { getHireRegistry } from "@/config/hireRegistry";
import {
  deriveChainPerformance,
  deriveFarmhandStatus,
  latestJournalEntry,
  STRATEGY_ROSTER,
  WEATHERVANE_STEPS,
  type StrategyId,
  type StrategyProfile,
} from "@/lib/farmhandRoster";
import { useActivity, useFieldName, useVaultState } from "@/lib/hooks";
import { grantStatus } from "@/lib/policy";

/**
 * Polished Farmhands directory:
 * 1. Interactive Farmhand selector + spacious showcase card (big framed Pepe art, plain strategy, honest risk, clean hire CTA).
 * 2. Spacious 2x2 comparison grid so every Farmhand and its honest risk can be scanned at a glance.
 * 3. Separate live "Your vault" status strip so browsing Farmhands never implies an unhired agent is assigned.
 */
export function FarmhandsScreen() {
  const { config } = useFarm();
  const { vault } = useSelectedVault();
  const requested = useSearchParams().get("farmhand");
  const [choice, setChoice] = useState<{ requested: string | null; id: StrategyId }>();
  const selectedId = choice?.requested === requested ? choice.id : requested;
  const selected = STRATEGY_ROSTER.find((entry) => entry.id === selectedId) ?? STRATEGY_ROSTER[0];

  const [vaultName] = useFieldName(config.id, vault);
  const stateQuery = useVaultState(config, vault);
  const activityQuery = useActivity(config, vault);
  const state = stateQuery.data;
  const activity = activityQuery.data?.items ?? [];

  const liveStatus = deriveFarmhandStatus({ config, state, activity });
  const perf = deriveChainPerformance({ config, state, activity });
  const latestActivity = latestJournalEntry({ config, state, activity });
  const activeGrantCount = state ? state.grants.filter((g) => grantStatus(g, state.nowSeconds) === "active").length : 0;
  const hasPermits = Boolean(state && state.grants.length > 0);

  const registry = getHireRegistry(config);
  const availabilityOf = (profile: StrategyProfile) => {
    const regId = profile.id === "custom" ? "bring-your-own" : profile.id;
    return registry.roster.find((entry) => entry.id === regId)?.availability;
  };

  const hireBase = vaultHref("/permissions", vault);
  const join = vault ? "&" : "?";
  const hireHrefFor = (profile: StrategyProfile) =>
    profile.isOutsideAgent ? `${hireBase}${join}operator=custom` : `${hireBase}${join}farmhand=${profile.id}`;

  const selectedAvailability = availabilityOf(selected);
  const canHireSelected = selectedAvailability === "available" && !selected.comingLater;
  const statusArt = liveStatus.pose === "active" ? art.weathervane : art.weathervaneResting;

  return (
    <div className="fh-page-stack">
      <PageHeading
        eyebrow="Trading agents"
        title="Farmhands"
        description="Automated trading agents that trade from your vault within the permissions you sign. Only your wallet can withdraw."
      />

      {/* 1. CHOOSE A FARMHAND — SELECTOR RAIL + FEATURED SHOWCASE */}
      <section className="fh-directory-section" aria-labelledby="fh-choose-heading">
        <div className="fh-section-head">
          <div>
            <h2 id="fh-choose-heading">Choose a Farmhand</h2>
            <p className="muted">Pick a strategy to inspect how it trades, what can go wrong, and where it is available.</p>
          </div>
        </div>

        <div className="fh-selector-rail" role="radiogroup" aria-label="Farmhand roster">
          {STRATEGY_ROSTER.map((entry) => {
            const active = entry.id === selected.id;
            const avail = availabilityOf(entry);
            return (
              <button
                key={entry.id}
                type="button"
                role="radio"
                aria-checked={active}
                className={`fh-selector-tab ${active ? "is-active" : ""} ${avail !== "available" ? "is-planned" : ""}`}
                onClick={() => setChoice({ requested, id: entry.id })}
              >
                <span className="fh-selector-thumb">
                  <SpotArt asset={entry.activeArt} className="fh-selector-art" priority />
                </span>
                <span className="fh-selector-meta">
                  <strong>{entry.name}</strong>
                  <small>{entry.badge}</small>
                </span>
              </button>
            );
          })}
        </div>

        <PoliteStatus>{`${selected.name}: ${selected.tagline}`}</PoliteStatus>

        <article className="fh-showcase-card" aria-labelledby="fh-showcase-title">
          <div className="fh-showcase-stage">
            <SpotArt asset={selected.activeArt} className="fh-showcase-art" priority />
            <Status
              label={
                selectedAvailability === "available"
                  ? `Ready on ${config.name}`
                  : selectedAvailability === "coming-soon"
                    ? "Coming soon on Base"
                    : selectedAvailability === "not-deployed"
                      ? `Not deployed on ${config.name}`
                      : "Base mainnet later"
              }
              kind={selectedAvailability === "available" ? "success" : "info"}
            />
          </div>

          <div className="fh-showcase-body">
            <div className="fh-showcase-head">
              <span className="barn-kicker">{selected.badge.toUpperCase()}</span>
              <h3 id="fh-showcase-title">{selected.name}</h3>
              <p className="fh-showcase-lead">{selected.tagline}</p>
            </div>

            <div className="fh-showcase-details">
              <div className="fh-detail-block">
                <span className="fh-qa-kicker">HOW IT TRADES</span>
                <p>{selected.howItDecides}</p>
              </div>

              <div className="fh-risk-box" role="note" aria-label="Strategy risk">
                <span className="fh-risk-kicker">
                  <Icon name="alert" /> HONEST RISK
                </span>
                <p>{selected.riskLine}</p>
              </div>

              <dl className="fh-facts-row">
                <div>
                  <dt>Markets</dt>
                  <dd>{selected.markets}</dd>
                </div>
                <div>
                  <dt>Availability</dt>
                  <dd>{selected.availability}</dd>
                </div>
              </dl>
            </div>

            <div className="fh-showcase-actions">
              {canHireSelected ? (
                <Link className="game-btn game-btn-gold" href={hireHrefFor(selected)}>
                  <Icon name="permit" /> {selected.isOutsideAgent ? "Set operator permissions" : `Hire ${selected.name}`}
                </Link>
              ) : (
                <Status
                  label={selected.comingLater ? "Coming later on Base mainnet" : `Unavailable on ${config.name}`}
                  kind="info"
                />
              )}
              {selected.id === "weathervane" && (
                <Link className="text-link" href={vaultHref("/configure", vault)}>
                  How Weathervane decides <Icon name="arrow" />
                </Link>
              )}
            </div>
          </div>
        </article>
      </section>

      {/* 2. ALL FARMHANDS SIDE-BY-SIDE (SPACIOUS 2x2 COMPARISON) */}
      <section className="fh-compare-section" aria-labelledby="fh-compare-heading">
        <div className="fh-section-head">
          <div>
            <h2 id="fh-compare-heading">Compare all Farmhands</h2>
            <p className="muted">Every strategy at a glance, including its honest risk before you set permissions.</p>
          </div>
        </div>

        <div className="fh-compare-grid">
          {STRATEGY_ROSTER.map((entry) => {
            const avail = availabilityOf(entry);
            const hireable = avail === "available" && !entry.comingLater;
            return (
              <article
                key={entry.id}
                className={`fh-compare-card ${entry.id === selected.id ? "is-selected" : ""}`}
              >
                <div className="fh-compare-head">
                  <span className="fh-compare-stage">
                    <SpotArt asset={entry.activeArt} className="fh-compare-art" />
                  </span>
                  <div className="fh-compare-id">
                    <Status
                      label={entry.badge}
                      kind={entry.id === "weathervane" ? "success" : entry.comingLater ? "info" : "neutral"}
                    />
                    <h3>{entry.name}</h3>
                    <p>{entry.tagline}</p>
                  </div>
                </div>

                <p className="fh-compare-risk">
                  <strong>Risk:</strong> {entry.riskLine}
                </p>

                <div className="fh-compare-footer">
                  <button
                    type="button"
                    className="text-link small"
                    onClick={() => setChoice({ requested, id: entry.id })}
                  >
                    Inspect details
                  </button>
                  {hireable ? (
                    <Link className="game-btn game-btn-wood game-btn-sm" href={hireHrefFor(entry)}>
                      <Icon name="permit" /> {entry.isOutsideAgent ? "Set permissions" : `Hire ${entry.name}`}
                    </Link>
                  ) : (
                    <span className="small muted">{entry.comingLater ? "Base mainnet later" : `Not on ${config.name}`}</span>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      </section>

      {/* 3. SEPARATE LIVE "YOUR VAULT" STATUS STRIP */}
      <section className="fh-vault-panel" aria-labelledby="fh-vault-status-heading">
        <div className="fh-vault-panel-head">
          <div>
            <span className="barn-kicker">
              <Icon name="barn" /> YOUR VAULT · LIVE ON-CHAIN
            </span>
            <h2 id="fh-vault-status-heading">
              {vault ? `${vaultName} · ${config.name}` : `No vault selected on ${config.name}`}
            </h2>
          </div>
          {vault ? (
            <Link className="text-link" href={vaultHref("/vault", vault)}>
              Open vault <Icon name="arrow" />
            </Link>
          ) : (
            <Link className="game-btn game-btn-wood game-btn-sm" href="/">
              Go to your vaults
            </Link>
          )}
        </div>

        <div className="fh-glance-card fh-vault-glance">
          <div className="fh-glance-character">
            <SpotArt asset={statusArt} className="fh-glance-art" />
            <Status label={liveStatus.label} kind={liveStatus.kind} />
            <strong>{activeGrantCount > 0 ? `${activeGrantCount} active ${activeGrantCount === 1 ? "permission" : "permissions"}` : "No active permissions"}</strong>
          </div>

          <div className="fh-glance-grid">
            <article className="fh-qa-tile">
              <span className="fh-qa-kicker">1. VAULT PERMISSIONS</span>
              <h3>{liveStatus.label}</h3>
              <p className="muted small">{liveStatus.sentence}</p>
            </article>

            <article className="fh-qa-tile">
              <span className="fh-qa-kicker">2. LATEST ACTIVITY</span>
              <h3>{latestActivity.title}</h3>
              <p className="muted small">{latestActivity.summary}</p>
              {vault && (
                <Link className="text-link small" href={vaultHref("/activity", vault)}>
                  Open full activity <Icon name="arrow" />
                </Link>
              )}
            </article>

            <article className="fh-qa-tile">
              <span className="fh-qa-kicker">3. RESULT VS HOLDING</span>
              <h3>{perf.headline}</h3>
              <p className="muted small">{perf.detail}</p>
            </article>

            <article className="fh-qa-tile">
              <span className="fh-qa-kicker">4. OWNER CONTROLS</span>
              <h3>Always in your hands</h3>
              <p className="muted small">Change limits, revoke permissions permanently, or withdraw anytime.</p>
              <div className="fh-qa-actions">
                {config.factory && (
                  <Link
                    className="game-btn game-btn-wood game-btn-sm"
                    href={hasPermits && vault ? `${vaultHref("/vault", vault)}&tab=permissions` : hireBase}
                  >
                    {hasPermits ? "Change limits" : "Set permissions"}
                  </Link>
                )}
                {vault && hasPermits && (
                  <Link className="btn btn-danger btn-small" href={vaultHref("/revoke", vault)}>
                    Revoke
                  </Link>
                )}
                {vault && (
                  <Link className="text-link small" href={vaultHref("/withdraw", vault)}>
                    Withdraw
                  </Link>
                )}
              </div>
            </article>
          </div>
        </div>
      </section>

      {/* 4. HOW WEATHERVANE DECIDES */}
      <section className="card fh-rules-strip" aria-label="How Weathervane decides">
        <div className="fh-rules-head">
          <div>
            <span className="eyebrow">HOW WEATHERVANE DECIDES</span>
            <h2>Rules first, then trend signals, then a model double-check</h2>
          </div>
          <Status label="Enforced on-chain" kind="info" />
        </div>
        <ol className="fh-rules-grid">
          {WEATHERVANE_STEPS.map((item) => (
            <li key={item.step} className="fh-rule-step">
              <span className="home-beat-num">{item.step}</span>
              <strong>{item.title}</strong>
              <p className="muted small">{item.body}</p>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}
