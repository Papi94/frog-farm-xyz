"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import type { Address } from "viem";
import { art } from "@/art/manifest";
import { CurrentSettingsNotice } from "@/components/CurrentSettingsNotice";
import { useFarm, useFarmVaults, useSelectedVault, vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";
import { FieldLoading, ReadError } from "@/components/VaultGate";
import { Notice, PageHeading, PoliteStatus, Status } from "@/components/ui";
import type { ChainConfig } from "@/config/chains";
import { getHireRegistry } from "@/config/hireRegistry";
import { useCurrentFarmhandSettings } from "@/farmhands/settings/hooks";
import type { ActivityItem, VaultState } from "@/lib/chainReads";
import { classifyEndedGrants, describeCurrentSettingsState, deriveVaultHostedFarmhand } from "@/lib/currentSettingsState";
import {
  describeLiveVaultPanel,
  farmhandAvailabilityStatus,
  routeUnavailableNotice,
  STRATEGY_ROSTER,
  WEATHERVANE_STEPS,
  type LiveVaultPanelState,
  type StrategyId,
  type StrategyProfile,
} from "@/lib/farmhandRoster";
import { shortAddress } from "@/lib/format";
import { errorMessage, useActivity, useCompleteHostedGrants, useFieldName, useVaultState } from "@/lib/hooks";
import { farmhandHireHref } from "@/lib/selectedVault";

/**
 * Polished Farmhands directory:
 * 1. Interactive Farmhand selector + spacious showcase card (big framed Pepe art, plain strategy, honest risk, clean hire CTA).
 * 2. Spacious 2x2 comparison grid so every Farmhand and its honest risk can be scanned at a glance.
 * 3. Separate live "Your vault" status strip so browsing Farmhands never implies an unhired agent is assigned.
 */
export function FarmhandsScreen() {
  const { config, selectVault } = useFarm();
  const { list } = useFarmVaults();
  const { vault } = useSelectedVault();
  const router = useRouter();
  const params = useSearchParams();
  const requested = params.get("farmhand");
  const [choice, setChoice] = useState<{ requested: string | null; id: StrategyId }>();
  const selectedId = choice?.requested === requested ? choice.id : requested;
  const selected = STRATEGY_ROSTER.find((entry) => entry.id === selectedId) ?? STRATEGY_ROSTER[0];

  const [vaultName] = useFieldName(config.id, vault);
  const stateQuery = useVaultState(config, vault);
  const activityQuery = useActivity(config, vault);

  const handleVaultChange = (nextVault: Address) => {
    selectVault(nextVault);
    const nextParams = new URLSearchParams(params.toString());
    nextParams.set("vault", nextVault);
    router.replace(`/farmhands?${nextParams.toString()}`);
  };

  const panel = describeLiveVaultPanel({
    config,
    vault,
    state: stateQuery.data,
    statePending: stateQuery.isPending,
    stateError: stateQuery.isError ? errorMessage(stateQuery.error) : undefined,
    activity: activityQuery.data?.items,
    activityPending: activityQuery.isPending,
    activityError: activityQuery.isError ? errorMessage(activityQuery.error) : undefined,
  });

  const registry = getHireRegistry(config);
  const availabilityOf = (profile: StrategyProfile) => {
    const regId = profile.id === "custom" ? "bring-your-own" : profile.id;
    return registry.roster.find((entry) => entry.id === regId)?.availability;
  };

  const hireBase = vaultHref("/permissions", vault);
  const hireHrefFor = (profile: StrategyProfile) => farmhandHireHref(profile, vault);

  const selectedStatus = farmhandAvailabilityStatus(selected, availabilityOf(selected), config.name);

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
          {list.length > 1 && vault && (
            <label className="fh-vault-picker">
              <span className="small muted">Hiring for vault</span>
              <select
                aria-label="Target vault for hiring"
                value={vault}
                onChange={(e) => handleVaultChange(e.target.value as Address)}
              >
                {list.map((entry, idx) => (
                  <option key={entry.vault} value={entry.vault}>
                    {`Vault #${idx + 1} · ${shortAddress(entry.vault)}`}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        <div className="fh-selector-rail" role="group" aria-label="Farmhand roster">
          {STRATEGY_ROSTER.map((entry) => {
            const active = entry.id === selected.id;
            const entryStatus = farmhandAvailabilityStatus(entry, availabilityOf(entry), config.name);
            return (
              <button
                key={entry.id}
                type="button"
                aria-pressed={active}
                className={`fh-selector-tab ${active ? "is-active" : ""} ${!entryStatus.hireable ? "is-planned" : ""}`}
                onClick={() => setChoice({ requested, id: entry.id })}
              >
                <span className="fh-selector-thumb">
                  <SpotArt asset={entry.activeArt} className="fh-selector-art" priority />
                </span>
                <span className="fh-selector-meta">
                  <strong>{entry.name}</strong>
                  <small>{entryStatus.badgeLabel}</small>
                </span>
              </button>
            );
          })}
        </div>

        <PoliteStatus>{`${selected.name}: ${selected.tagline}`}</PoliteStatus>

        <article className="fh-showcase-card" aria-labelledby="fh-showcase-title">
          <div className="fh-showcase-stage">
            <SpotArt asset={selected.activeArt} className="fh-showcase-art" priority />
            <Status label={selectedStatus.stageLabel} kind={selectedStatus.kind} />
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
              {selectedStatus.hireable ? (
                <Link className="game-btn game-btn-gold" href={hireHrefFor(selected)}>
                  <Icon name="permit" /> {`Hire ${selected.name}`}
                </Link>
              ) : (
                <Status label={selectedStatus.ctaLabel} kind="info" />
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
            const entryStatus = farmhandAvailabilityStatus(entry, availabilityOf(entry), config.name);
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
                      label={entryStatus.badgeLabel}
                      kind={entry.id === "weathervane" && entryStatus.hireable ? "success" : entry.comingLater ? "info" : "neutral"}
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
                  {entryStatus.hireable ? (
                    <Link className="game-btn game-btn-wood game-btn-sm" href={hireHrefFor(entry)}>
                      <Icon name="permit" /> {`Hire ${entry.name}`}
                    </Link>
                  ) : (
                    <span className="small muted">{entryStatus.shortLabel}</span>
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

        {panel.kind === "no-vault" ? (
          <div className="fh-glance-card fh-vault-glance">
            <div className="fh-glance-character">
              <SpotArt asset={art.weathervaneResting} className="fh-glance-art" />
              <Status label="No vault selected" kind="neutral" />
            </div>
            <div className="fh-glance-grid">
              <article className="fh-qa-tile">
                <span className="fh-qa-kicker">LIVE VAULT STATUS</span>
                <h3>Select or create a vault first</h3>
                <p className="muted small">
                  Live permissions, on-chain activity, and results vs holding appear here once you select a vault on {config.name}.
                </p>
                <div className="fh-qa-actions">
                  <Link className="game-btn game-btn-wood game-btn-sm" href="/">
                    Go to your vaults
                  </Link>
                  {config.factory && (
                    <Link className="text-link small" href="/deploy">
                      Create vault <Icon name="arrow" />
                    </Link>
                  )}
                </div>
              </article>
            </div>
          </div>
        ) : panel.kind === "loading" ? (
          <FieldLoading label={`Reading ${vaultName} on ${config.name}`} />
        ) : panel.kind === "error" ? (
          <ReadError
            title="Could not read your vault"
            retrying={stateQuery.isFetching || activityQuery.isFetching}
            onRetry={() => {
              void stateQuery.refetch();
              void activityQuery.refetch();
            }}
          >
            {panel.message}
          </ReadError>
        ) : (
          <LiveVaultGlance
            config={config}
            vault={vault!}
            state={stateQuery.data!}
            panel={panel}
            activity={activityQuery.data?.items}
            activityFetching={activityQuery.isFetching}
            onRetryActivity={() => void activityQuery.refetch()}
            hireBase={hireBase}
          />
        )}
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

function LiveVaultGlance({
  config,
  vault,
  state,
  panel,
  activity,
  activityFetching,
  onRetryActivity,
  hireBase,
}: {
  config: ChainConfig;
  vault: Address;
  state: VaultState;
  panel: Extract<LiveVaultPanelState, { kind: "ready" }>;
  activity?: readonly ActivityItem[];
  activityFetching: boolean;
  onRetryActivity: () => void;
  hireBase: string;
}) {
  const completeHosted = useCompleteHostedGrants(config, state);
  const currentSettingsQuery = useCurrentFarmhandSettings(config, vault, { activity });
  const currentSettingsState = describeCurrentSettingsState(config, currentSettingsQuery);
  const hostedFarmhand = deriveVaultHostedFarmhand({
    config,
    state: { grants: completeHosted.grants, nowSeconds: completeHosted.nowSeconds },
    settingsState: currentSettingsState,
    pose: panel.liveStatus.pose,
  });
  const hasActiveHosted = hostedFarmhand.status === "active";
  const endedAll = classifyEndedGrants(state.grants, state.nowSeconds);
  const noLive = !hasActiveHosted && panel.activeGrantCount === 0 && state.grants.length > 0;
  const isExpired = noLive && (hostedFarmhand.status === "expired" || endedAll.kind === "expired");
  const isStopped = noLive && !isExpired;
  const characterArt =
    state.grants.length === 0
      ? art.restingFarmhand
      : isExpired
        ? art.fieldRest
        : isStopped
          ? art.permissionGate
          : hasActiveHosted
            ? hostedFarmhand.identity.art
            : art.customAgentFarmhand;
  const characterName =
    state.grants.length === 0 || noLive
      ? undefined
      : hasActiveHosted
        ? hostedFarmhand.identity.name
        : "Outside agent";
  const unavailableNotice = routeUnavailableNotice(config);

  return (
    <>
      {unavailableNotice && <Notice kind="warning">{unavailableNotice}</Notice>}
      {hasActiveHosted && (
        <CurrentSettingsNotice
          state={currentSettingsState}
          retrying={currentSettingsQuery.isFetching}
          onRetry={() => void currentSettingsQuery.refetch()}
          context="status"
        />
      )}
      <div className="fh-glance-card fh-vault-glance">
        <div className="fh-glance-character">
          <SpotArt asset={characterArt} className="fh-glance-art" />
          <Status label={panel.liveStatus.label} kind={panel.liveStatus.kind} />
          {characterName && <strong>{characterName}</strong>}
          <small className="muted">
            {panel.activeGrantCount > 0
              ? `${panel.activeGrantCount} active ${panel.activeGrantCount === 1 ? "permission" : "permissions"}`
              : "No active permissions"}
          </small>
        </div>

        <div className="fh-glance-grid">
          <article className="fh-qa-tile">
            <span className="fh-qa-kicker">1. VAULT PERMISSIONS</span>
            <h3>{panel.liveStatus.label}</h3>
            <p className="muted small">{panel.liveStatus.sentence}</p>
          </article>

          <article className="fh-qa-tile">
            <span className="fh-qa-kicker">2. LATEST ACTIVITY</span>
            <h3>{panel.latestActivity.title}</h3>
            <p className="muted small">{panel.latestActivity.summary}</p>
            <div className="fh-qa-actions">
              {panel.latestActivity.error && (
                <button
                  type="button"
                  className="btn btn-secondary btn-small"
                  disabled={activityFetching}
                  onClick={onRetryActivity}
                >
                  {activityFetching ? "Retrying…" : "Retry"}
                </button>
              )}
              <Link className="text-link small" href={vaultHref("/activity", vault)}>
                Open full activity <Icon name="arrow" />
              </Link>
            </div>
          </article>

          <article className="fh-qa-tile">
            <span className="fh-qa-kicker">3. RESULT VS HOLDING</span>
            <h3>{panel.perf.headline}</h3>
            <p className="muted small">{panel.perf.detail}</p>
          </article>

          <article className="fh-qa-tile">
            <span className="fh-qa-kicker">4. OWNER CONTROLS</span>
            <h3>Always in your hands</h3>
            <p className="muted small">Change limits, revoke permissions permanently, or withdraw anytime.</p>
            <div className="fh-qa-actions">
              {config.factory && (
                <Link
                  className="game-btn game-btn-wood game-btn-sm"
                  href={panel.hasPermits ? `${vaultHref("/vault", vault)}&tab=permissions` : hireBase}
                >
                  {panel.hasPermits ? "Change limits" : "Set permissions"}
                </Link>
              )}
              {panel.hasPermits && (
                <Link className="btn btn-danger btn-small" href={vaultHref("/revoke", vault)}>
                  Revoke
                </Link>
              )}
              <Link className="text-link small" href={vaultHref("/withdraw", vault)}>
                Withdraw
              </Link>
            </div>
          </article>
        </div>
      </div>
    </>
  );
}
