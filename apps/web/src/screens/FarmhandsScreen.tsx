"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState, type ReactNode } from "react";
import type { Address } from "viem";
import { art } from "@/art/manifest";
import { AgentsSubnav } from "@/components/AgentsSubnav";
import { ByoPanel } from "@/components/byo/ByoPanel";
import { CurrentSettingsNotice } from "@/components/CurrentSettingsNotice";
import { useFarm, useFarmVaults, useSelectedVault, vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";
import { TrustStrip } from "@/components/TrustStrip";
import { FieldLoading, ReadError } from "@/components/VaultGate";
import { Notice, PageHeading, PoliteStatus, Status } from "@/components/ui";
import type { ChainConfig } from "@/config/chains";
import { getHireRegistry } from "@/config/hireRegistry";
import { useCurrentFarmhandSettings } from "@/farmhands/settings/hooks";
import type { ActivityItem, VaultState } from "@/lib/chainReads";
import { classifyEndedGrants, describeCurrentSettingsState, deriveVaultHostedFarmhand } from "@/lib/currentSettingsState";
import {
  byoChainAvailability,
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
import { isLivePermit } from "@/lib/policy";
import { useVaultSummary } from "@/lib/indexer/summary";
import { farmhandHireHref } from "@/lib/selectedVault";

const FARMHAND_GOAL_TAGLINE: Partial<Record<StrategyId, string>> = {
  "trench-digger": "Buys dips in chunks. Hold, or take profit on your target.",
};

const HOW_IT_ENDS_COPY: Record<StrategyId, { short: string; detail: string }> = {
  weathervane: {
    short: "Runs for 14, 30, or 60 days, or parks on your loss stop. Stop anytime.",
    detail:
      "Runs for your chosen term of 14, 30, or 60 days, or parks if the loss stop hits. By default it holds what is in your vault when parked, or you can pick sell to cash. You can stop anytime.",
  },
  "trench-digger": {
    short: "Default is Hold through your term, or choose Take profit to sell a share on a gain target.",
    detail:
      "Default is Hold: buys dips during your term and holds what it bought in your vault. Or choose Take profit to sell a chosen share once a gain target hits, then stop or repeat. You can stop anytime.",
  },
  "blue-chip": {
    short: "Read-only preview for Base mainnet stocks later.",
    detail:
      "Read-only preview for Base mainnet stocks later. Every plan carries an end date and a one-click stop switch.",
  },
  custom: {
    short: "Runs until your signed end date or until you stop permissions.",
    detail:
      "Runs only inside the per-trade caps, total budget, and end date you sign. You can stop permissions anytime with one click.",
  },
};

function howItWorksHref(id: StrategyId, vault?: Address): string {
  if (id === "weathervane") return vaultHref("/configure", vault);
  if (id === "custom") return vaultHref("/agents/templates", vault);
  return "/docs/the-agents";
}

function templateExampleLink(
  id: StrategyId,
  vault?: Address,
): { href: string; label: string } | undefined {
  const base = vaultHref("/agents/templates", vault);
  if (id === "weathervane") {
    return { href: `${base}#trend-follower`, label: "Simplified starter, not Weathervane" };
  }
  if (id === "trench-digger") {
    return { href: `${base}#news-dip-buyer`, label: "Example news-dip starter" };
  }
  return undefined;
}

/** Resolves the selected Farmhand from `?farmhand=...`, defaulting to Weathervane when absent or unknown. */
export function resolveSelectedFarmhand(requested: string | null): StrategyProfile {
  return STRATEGY_ROSTER.find((entry) => entry.id === requested) ?? STRATEGY_ROSTER[0];
}

function hireActionLabel(
  entry: StrategyProfile,
  activeHosted?: { farmhand?: string; name: string },
): string {
  if (activeHosted && (entry.id === "weathervane" || entry.id === "trench-digger")) {
    return activeHosted.farmhand === entry.id
      ? `Update ${entry.name}`
      : `Replace ${activeHosted.name} with ${entry.name}`;
  }
  return `Hire ${entry.name}`;
}

/**
 * Goal-first Farmhands directory:
 * 1. Interactive Farmhand selector + spacious showcase card (framed Pepe art, what happens to your money, how it ends, honest risk, replace-aware hire CTA).
 * 2. Spacious 2x2 comparison grid so every Farmhand, its ending, and its honest risk can be scanned at a glance.
 * 3. Dedicated BYO entry card slot ready for U5's ByoPanel.
 * 4. Separate live "Your vault" status strip so browsing Farmhands never implies an unhired agent is assigned.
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
  const selected = resolveSelectedFarmhand(selectedId);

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

  if (vault && stateQuery.data) {
    return (
      <VaultAwareFarmhandsBody
        config={config}
        list={list}
        vault={vault}
        vaultName={vaultName}
        state={stateQuery.data}
        panel={panel}
        selected={selected}
        requested={requested}
        onSelect={(id) => setChoice({ requested, id })}
        onVaultChange={handleVaultChange}
        activity={activityQuery.data?.items}
        activityFetching={activityQuery.isFetching}
        onRetryActivity={() => void activityQuery.refetch()}
        stateFetching={stateQuery.isFetching}
        onRetryState={() => void stateQuery.refetch()}
      />
    );
  }

  return (
    <FarmhandsBody
      config={config}
      list={list}
      vault={vault}
      vaultName={vaultName}
      panel={panel}
      selected={selected}
      onSelect={(id) => setChoice({ requested, id })}
      onVaultChange={handleVaultChange}
      stateFetching={stateQuery.isFetching}
      activityFetching={activityQuery.isFetching}
      onRetryState={() => void stateQuery.refetch()}
      onRetryActivity={() => void activityQuery.refetch()}
    />
  );
}

function VaultAwareFarmhandsBody(props: {
  config: ChainConfig;
  list: ReadonlyArray<{ vault: Address }>;
  vault: Address;
  vaultName: string;
  state: VaultState;
  panel: LiveVaultPanelState;
  selected: StrategyProfile;
  requested: string | null;
  onSelect: (id: StrategyId) => void;
  onVaultChange: (nextVault: Address) => void;
  activity?: readonly ActivityItem[];
  activityFetching: boolean;
  onRetryActivity: () => void;
  stateFetching: boolean;
  onRetryState: () => void;
}) {
  const { config, vault, state, activity, panel } = props;
  const completeHosted = useCompleteHostedGrants(config, state);
  const summaryQuery = useVaultSummary(config, vault);
  const hosted = config.farmhandOperator?.toLowerCase();
  const liveHostedGrantIds = completeHosted.grants
    .filter((g) => hosted && g.operator.toLowerCase() === hosted && isLivePermit(g, completeHosted.nowSeconds))
    .map((g) => g.id);
  const activeHostedPlanId =
    summaryQuery.data?.plan?.kind === "hosted" ? summaryQuery.data.plan.planId : undefined;
  const currentSettingsQuery = useCurrentFarmhandSettings(config, vault, {
    transactionHash: activeHostedPlanId,
    activity,
    liveGrantIds: liveHostedGrantIds,
    enabled: liveHostedGrantIds.length > 0 || !completeHosted.complete,
  });
  const currentSettingsState = describeCurrentSettingsState(config, currentSettingsQuery);
  const pose = panel.kind === "ready" ? panel.liveStatus.pose : "resting";
  const hostedFarmhand = deriveVaultHostedFarmhand({
    config,
    state: { grants: completeHosted.grants, nowSeconds: completeHosted.nowSeconds },
    settingsState: currentSettingsState,
    summaryPlan: summaryQuery.data?.plan ?? null,
    pose,
  });
  const activeHosted =
    completeHosted.complete && hostedFarmhand.status === "active"
      ? { farmhand: hostedFarmhand.identity.farmhand, name: hostedFarmhand.identity.name }
      : undefined;

  return (
    <FarmhandsBody
      {...props}
      activeHosted={activeHosted}
      liveVaultNode={
        panel.kind === "ready" ? (
          <LiveVaultGlance
            config={config}
            vault={vault}
            state={state}
            panel={panel}
            hostedFarmhand={hostedFarmhand}
            currentSettingsState={currentSettingsState}
            retryingCurrentSettings={currentSettingsQuery.isFetching}
            onRetryCurrentSettings={() => void currentSettingsQuery.refetch()}
            activityFetching={props.activityFetching}
            onRetryActivity={props.onRetryActivity}
            hireBase={vaultHref("/permissions", vault)}
          />
        ) : undefined
      }
    />
  );
}

export function FarmhandsBody({
  config,
  list,
  vault,
  vaultName,
  panel,
  selected,
  onSelect,
  onVaultChange,
  activeHosted,
  liveVaultNode,
  stateFetching,
  activityFetching,
  onRetryState,
  onRetryActivity,
}: {
  config: ChainConfig;
  list: ReadonlyArray<{ vault: Address }>;
  vault?: Address;
  vaultName: string;
  panel: LiveVaultPanelState;
  selected: StrategyProfile;
  onSelect: (id: StrategyId) => void;
  onVaultChange: (nextVault: Address) => void;
  activeHosted?: { farmhand?: string; name: string };
  liveVaultNode?: ReactNode;
  stateFetching: boolean;
  activityFetching: boolean;
  onRetryState: () => void;
  onRetryActivity: () => void;
}) {
  const registry = getHireRegistry(config);
  const availabilityOf = (profile: StrategyProfile) => {
    const regId = profile.id === "custom" ? "bring-your-own" : profile.id;
    return registry.roster.find((entry) => entry.id === regId)?.availability;
  };

  const hireHrefFor = (profile: StrategyProfile) => farmhandHireHref(profile, vault);
  const byo = byoChainAvailability(config.id, config.name);
  const selectedStatus = farmhandAvailabilityStatus(selected, availabilityOf(selected), config.name, config.id);
  const pairHref = vault ? `/agents/pair?vault=${vault}` : "/agents/pair";
  const templatesHref = vaultHref("/agents/templates", vault);
  const selectedTemplateLink = templateExampleLink(selected.id, vault);
  const readyMadeRoster = STRATEGY_ROSTER.filter((entry) => !entry.isOutsideAgent);
  const firstLiveProfile =
    readyMadeRoster.find((entry) => farmhandAvailabilityStatus(entry, availabilityOf(entry), config.name, config.id).hireable) ??
    readyMadeRoster[0];

  return (
    <div className="fh-page-stack">
      <AgentsSubnav active="ready-made" vault={vault} chainId={config.id} chainName={config.name} />

      <PageHeading
        eyebrow="Ready-made agents"
        title="Ready-made agents"
        description="Built-in Farmhands you can hire directly on your vault, alongside simplified starter templates for your own agent. Every plan shows what happens to your money and how it ends before you sign."
        actions={
          <div className="actions">
            {byo.canPair ? (
              <Link className="game-btn game-btn-gold game-btn-sm" href={pairHref}>
                <Icon name="permit" /> {byo.status === "live" ? "Connect your own agent" : byo.ctaLabel}
              </Link>
            ) : (
              <Status label={`BYO · ${byo.badgeLabel}`} kind={byo.badgeKind} />
            )}
            <Link className="game-btn game-btn-parchment game-btn-sm" href={templatesHref}>
              <Icon name="book" /> Set up your agent
            </Link>
          </div>
        }
      />

      {/* 1. CHOOSE A READY-MADE AGENT — SELECTOR RAIL + FEATURED SHOWCASE */}
      <section className="fh-directory-section" aria-labelledby="fh-choose-heading">
        <div className="fh-section-head">
          <div>
            <h2 id="fh-choose-heading">Choose a ready-made agent</h2>
            <p className="muted">
              Pick a ready-made agent to inspect its rules, what happens to your money, how it ends, and its honest risk before you sign.
            </p>
          </div>
          {list.length > 1 && vault && (
            <label className="fh-vault-picker">
              <span className="small muted">Hiring for vault</span>
              <select
                aria-label="Target vault for hiring"
                value={vault}
                onChange={(e) => onVaultChange(e.target.value as Address)}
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
          {readyMadeRoster.map((entry) => {
            const active = entry.id === selected.id;
            const entryStatus = farmhandAvailabilityStatus(entry, availabilityOf(entry), config.name, config.id);
            return (
              <button
                key={entry.id}
                type="button"
                aria-pressed={active}
                className={`fh-selector-tab ${active ? "is-active" : ""} ${!entryStatus.hireable ? "is-planned" : ""}`}
                onClick={() => onSelect(entry.id)}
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

        {selected.id === "custom" ? (
          <ByoPanel vault={vault} chainId={config.id} chainName={config.name} />
        ) : (
          <article className="fh-showcase-card" aria-labelledby="fh-showcase-title">
            <div className="fh-showcase-stage">
              <SpotArt asset={selected.activeArt} className="fh-showcase-art" priority />
              <Status label={selectedStatus.stageLabel} kind={selectedStatus.kind} />
            </div>

            <div className="fh-showcase-body">
              <div className="fh-showcase-head">
                <span className="barn-kicker">{selected.badge.toUpperCase()}</span>
                <h3 id="fh-showcase-title">{selected.name}</h3>
                <p className="fh-showcase-lead">{FARMHAND_GOAL_TAGLINE[selected.id] ?? selected.tagline}</p>
              </div>

              <div className="fh-showcase-details">
                <div className="fh-detail-block">
                  <span className="fh-qa-kicker">WHAT HAPPENS TO YOUR MONEY</span>
                  <p>{selected.howItDecides}</p>
                </div>

                <div className="fh-detail-block">
                  <span className="fh-qa-kicker">HOW IT ENDS</span>
                  <p>{HOW_IT_ENDS_COPY[selected.id].detail}</p>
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
                {selected.id === "blue-chip" ? (
                  <>
                    <Status label={selectedStatus.ctaLabel} kind="info" />
                    <button
                      type="button"
                      className="game-btn game-btn-wood game-btn-sm"
                      onClick={() => onSelect(firstLiveProfile.id)}
                    >
                      Back to plans on {config.name}
                    </button>
                  </>
                ) : selectedStatus.hireable ? (
                  <Link className="game-btn game-btn-gold" href={hireHrefFor(selected)}>
                    <Icon name="permit" /> {hireActionLabel(selected, activeHosted)}
                  </Link>
                ) : (
                  <Status label={selectedStatus.ctaLabel} kind="info" />
                )}
                <Link className="text-link" href={howItWorksHref(selected.id, vault)}>
                  How it works <Icon name="arrow" />
                </Link>
                {selectedTemplateLink && (
                  <Link className="text-link small" href={selectedTemplateLink.href}>
                    {selectedTemplateLink.label} <Icon name="arrow" />
                  </Link>
                )}
              </div>
            </div>
          </article>
        )}
      </section>

      {/* 2. READY-MADE AGENTS SIDE-BY-SIDE */}
      <section className="fh-compare-section" aria-labelledby="fh-compare-heading">
        <div className="fh-section-head">
          <div>
            <h2 id="fh-compare-heading">Compare ready-made agents</h2>
            <p className="muted">Every ready-made agent side by side, with links to how each one works, how it ends, and its honest risk.</p>
          </div>
        </div>

        <div className="fh-compare-grid">
          {readyMadeRoster.map((entry) => {
            const entryStatus = farmhandAvailabilityStatus(entry, availabilityOf(entry), config.name, config.id);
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
                    <p>{FARMHAND_GOAL_TAGLINE[entry.id] ?? entry.tagline}</p>
                  </div>
                </div>

                <p className="small muted">
                  <strong>How it ends:</strong> {HOW_IT_ENDS_COPY[entry.id].short}
                </p>

                <p className="fh-compare-risk">
                  <strong>Risk:</strong> {entry.riskLine}
                </p>

                <div className="fh-compare-footer">
                  <div className="actions">
                    <button
                      type="button"
                      className="text-link small"
                      onClick={() => onSelect(entry.id)}
                    >
                      Inspect details
                    </button>
                    <Link className="text-link small" href={howItWorksHref(entry.id, vault)}>
                      How it works
                    </Link>
                  </div>
                  {entryStatus.hireable ? (
                    <Link className="game-btn game-btn-wood game-btn-sm" href={hireHrefFor(entry)}>
                      <Icon name="permit" /> {hireActionLabel(entry, activeHosted)}
                    </Link>
                  ) : entry.id === "custom" ? (
                    <Link className="game-btn game-btn-wood game-btn-sm" href={pairHref}>
                      Pair your agent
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

      {/* 3. BRING YOUR OWN AGENT ENTRY CARD (FROM U5 ByoPanel) */}
      {selected.id !== "custom" && (
        <section className="fh-directory-section" aria-label="Bring your own agent">
          <ByoPanel vault={vault} chainId={config.id} chainName={config.name} />
        </section>
      )}

      {/* 4. SEPARATE LIVE "YOUR VAULT" STATUS STRIP */}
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
            retrying={stateFetching || activityFetching}
            onRetry={() => {
              onRetryState();
              onRetryActivity();
            }}
          >
            {panel.message}
          </ReadError>
        ) : (
          liveVaultNode
        )}
      </section>

      {/* 5. HOW WEATHERVANE DECIDES */}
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

      <TrustStrip vault={vault} />
    </div>
  );
}

function LiveVaultGlance({
  config,
  vault,
  state,
  panel,
  hostedFarmhand,
  currentSettingsState,
  retryingCurrentSettings,
  onRetryCurrentSettings,
  activityFetching,
  onRetryActivity,
  hireBase,
}: {
  config: ChainConfig;
  vault: Address;
  state: VaultState;
  panel: Extract<LiveVaultPanelState, { kind: "ready" }>;
  hostedFarmhand: ReturnType<typeof deriveVaultHostedFarmhand>;
  currentSettingsState: ReturnType<typeof describeCurrentSettingsState>;
  retryingCurrentSettings: boolean;
  onRetryCurrentSettings: () => void;
  activityFetching: boolean;
  onRetryActivity: () => void;
  hireBase: string;
}) {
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
          retrying={retryingCurrentSettings}
          onRetry={onRetryCurrentSettings}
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
            <p className="muted small">Replace your plan, stop permissions permanently, or withdraw anytime.</p>
            <div className="fh-qa-actions">
              {config.factory && (
                <Link
                  className="game-btn game-btn-wood game-btn-sm"
                  href={panel.hasPermits ? `${vaultHref("/vault", vault)}&tab=permissions` : hireBase}
                >
                  {panel.hasPermits ? "Manage permissions" : "Set up a plan"}
                </Link>
              )}
              {panel.hasPermits && (
                <Link className="btn btn-danger btn-small" href={vaultHref("/revoke", vault)}>
                  Stop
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
