"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { Address } from "viem";
import { useConnection, useSwitchChain } from "wagmi";
import { art, type ArtAsset } from "@/art/manifest";
import { CurrentSettingsNotice } from "@/components/CurrentSettingsNotice";
import { FaucetCard } from "@/components/FaucetCard";
import { useFarm, useFarmVaults, vaultHref, type FarmVault } from "@/components/FarmContext";
import { ConnectWalletModal, PlantFarmModal } from "@/components/GameModals";
import { grantStatusInfo } from "@/components/GrantCard";
import { fieldHasUnprotectedPermit, GrantPermit, permitHref } from "@/components/GrantPermit";
import { Icon } from "@/components/icons";
import { PermitStamp } from "@/components/PermitStamp";
import { SpotArt } from "@/components/SpotArt";
import { TrustStrip } from "@/components/TrustStrip";
import { Avatar, ChainLabel, Notice, Status, TokenChip, TokenPair } from "@/components/ui";
import { FieldLoading, ReadError } from "@/components/VaultGate";
import { chainConfigs, type ChainConfig } from "@/config/chains";
import type { SupportedChainId } from "@/config/wagmi";
import { useCurrentFarmhandSettings } from "@/farmhands/settings/hooks";
import { describeActivity } from "@/lib/activityText";
import { BYO_HOME_STEPS, HOSTED_SKILL_PATH } from "@/lib/byoTemplates";
import type { ActivityItem, GrantView, VaultState } from "@/lib/chainReads";
import {
  classifyEndedGrants,
  describeCurrentSettingsState,
  formatPlanEnded,
  resolveHostedFarmhand,
  type CurrentSettingsViewState,
  type EndedGrantState,
} from "@/lib/currentSettingsState";
import { dripConfig } from "@/lib/drip";
import { byoChainAvailability, routeUnavailableNotice } from "@/lib/farmhandRoster";
import { activeGrants, FIELD_STATUS, fieldSceneStatus, fieldStatus, formatUsd, inspectorPermits, mapPlotIndices, totalUsd } from "@/lib/fieldStatus";
import { shortAddress } from "@/lib/format";
import { errorMessage, useActivity, useFieldName, useVaultOrigin, useVaultStates } from "@/lib/hooks";
import { useVaultSummary } from "@/lib/indexer/summary";
import { deriveJourney, type JourneySummary } from "@/lib/journey";
import { isLivePermit } from "@/lib/policy";
import { amountText, symbolOf, tokenMeta, vaultBalanceSummary } from "@/lib/tokens";

const FRIENDLY_SCENE_LABEL: Record<string, { label: string; kind: "success" | "warning" | "danger" | "neutral" | "info" }> = {
  active: { label: "Active", kind: "success" },
  "rate-limited": { label: "Trade limit reached", kind: "warning" },
  unassigned: { label: "No Farmhand", kind: "neutral" },
  paused: { label: "Adapter off", kind: "warning" },
  revoked: { label: "Stopped", kind: "danger" },
  expired: { label: "Permissions ended", kind: "warning" },
  unverified: { label: "Unverified", kind: "danger" },
  unreadable: { label: "Unreadable", kind: "danger" },
  loading: { label: "Checking…", kind: "neutral" },
};

export function farmUsd(state: VaultState): { value?: number; partial: boolean; empty: boolean } {
  const usd = totalUsd(state);
  const hasNative = state.nativeBalance !== undefined && state.nativeBalance > 0n;
  const empty = state.tokens.length > 0 && state.tokens.every((t) => t.balance === 0n) && !hasNative;
  return { value: usd.value, partial: usd.partial || hasNative, empty };
}

export function vaultHasFunds(state?: VaultState): boolean {
  if (!state) return false;
  return (
    state.tokens.some((t) => t.balance !== undefined && t.balance > 0n) ||
    (state.nativeBalance !== undefined && state.nativeBalance > 0n)
  );
}

export type HomeFaucetPlacement = "empty-inline" | "planted-card" | "none";

/**
 * Decides where, if anywhere, Home mounts a single faucet card.
 * Guarantees at most one Home faucet card and hides it while the create-vault modal
 * is open (the modal shows its own low-gas prompt when needed).
 */
export function homeFaucetPlacement(opts: {
  isEmptyState: boolean;
  isScanning: boolean;
  plantOpen: boolean;
  account?: Address;
  listLength: number;
  config: ChainConfig;
}): HomeFaucetPlacement {
  if (opts.plantOpen || opts.isScanning) return "none";
  if (opts.isEmptyState) {
    return opts.account || Boolean(dripConfig(opts.config)) ? "empty-inline" : "none";
  }
  return opts.account && opts.listLength > 0 ? "planted-card" : "none";
}

export function FarmMapScreen() {
  const { config, account, pickChain, selectedVault: rememberedVault, selectVault } = useFarm();
  const search = useSearchParams();
  const { isConnected } = useConnection();
  const { mutate: switchChain } = useSwitchChain();
  const { list, owned, checkingRemembered } = useFarmVaults();
  const states = useVaultStates(config, list.map((entry) => entry.vault));

  const [view, setView] = useState<"map" | "list">("map");
  const [selectedVault, setSelectedVault] = useState<Address>();
  const [connectOpen, setConnectOpen] = useState(false);
  const [plantOpen, setPlantOpen] = useState(false);
  const listButton = useRef<HTMLButtonElement>(null);

  const requestedVault = search.get("vault")?.toLowerCase();
  const rememberedLower = rememberedVault?.toLowerCase();
  const plotIndices = mapPlotIndices(states.map((result) => result.data));
  const selectedIndex =
    plotIndices.find((index) => list[index]?.vault === selectedVault) ??
    (requestedVault ? plotIndices.find((index) => list[index]?.vault.toLowerCase() === requestedVault) : undefined) ??
    (rememberedLower ? plotIndices.find((index) => list[index]?.vault.toLowerCase() === rememberedLower) : undefined) ??
    plotIndices[0];
  const selected = selectedIndex === undefined ? undefined : list[selectedIndex];

  const loaded = states.flatMap(({ data }) => (data ? [data] : []));
  const values = loaded.map(farmUsd);
  const total = values.reduce((sum, value) => sum + (value.value ?? 0), 0);
  const complete = owned.isSuccess && !checkingRemembered && states.every((result) => result.isSuccess);
  const partial = owned.data?.partial === true;
  const priced = !partial && complete && values.length > 0 && values.every((value) => value.value !== undefined && !value.partial);
  const permitted = loaded.filter((state) => fieldStatus(state) === "active").length;
  const liveChains = chainConfigs.filter((c) => Boolean(c.factory));

  const openList = () => {
    setView("list");
    listButton.current?.focus();
  };

  // Pure on-chain journey state: highlights the next real step and collapses to a badge when complete.
  const journey = deriveJourney({
    deployed: Boolean(config.factory),
    connected: Boolean(account),
    vaults: list.map((entry) => entry.vault),
    selectedVault: selected?.vault,
    states: states.map((result) => result.data),
  });

  const isScanning = Boolean(account && config.factory && list.length === 0 && (owned.isFetching || checkingRemembered) && !owned.error);
  const isEmptyState = !config.factory || !account || (list.length === 0 && !isScanning && !owned.error);
  const faucetPlacement = homeFaucetPlacement({
    isEmptyState,
    isScanning,
    plantOpen,
    account,
    listLength: list.length,
    config,
  });

  return (
    <div className="farm-home">
      {Boolean(config.factory) && (
        <FarmJourney
          config={config}
          journey={journey}
          onConnect={() => setConnectOpen(true)}
          onCreate={() => setPlantOpen(true)}
        />
      )}
      {partial && owned.data && (
        <div className="farm-home-error">
          <Notice>
            Vault discovery covered blocks {owned.data.fromBlock.toString()} to {owned.data.toBlock.toString()}. Older vaults may be missing.
          </Notice>
        </div>
      )}

      {owned.error && (
        <div className="farm-home-error">
          <ReadError title="Could not read your vaults" retrying={owned.isFetching} onRetry={() => void owned.refetch()}>
            {errorMessage(owned.error)}
          </ReadError>
        </div>
      )}

      {isScanning ? (
        <section className="meadow-clearing meadow-clearing-home" aria-label="Scanning for vaults">
          <figure className="meadow-farmer-figure">
            {/* eslint-disable-next-line @next/next/no-img-element -- pre-optimised transparent WebP hero */}
            <img
              src={art.farmerWelcome.src}
              alt={art.farmerWelcome.alt}
              width={art.farmerWelcome.width}
              height={art.farmerWelcome.height}
              loading="eager"
              decoding="sync"
              fetchPriority="high"
            />
          </figure>
          <div className="meadow-signpost">
            <FieldLoading label={`Checking vaults on ${config.name}`} />
          </div>
          <div className="meadow-vista-spacer" aria-hidden="true" />
        </section>
      ) : isEmptyState ? (
        <HomeHeroStage
          account={account}
          config={config}
          liveChains={liveChains}
          vault={selected?.vault ?? rememberedVault}
          showFaucet={faucetPlacement === "empty-inline"}
          onConnect={() => setConnectOpen(true)}
          onPlant={() => setPlantOpen(true)}
          onSwitchLive={(chain) => {
            pickChain(chain.id);
            if (isConnected) switchChain({ chainId: chain.id as SupportedChainId });
          }}
        />
      ) : (
        <section className="meadow-planted" aria-label="Your vaults">
          <header className="meadow-bar">
            <div className="meadow-bar-summary">
              <div>
                <h1 className="meadow-bar-title">Your vaults</h1>
                <p className="meadow-bar-sub">Each vault is a smart contract you own on-chain. Select one to connect your own agent, deposit, or adjust protections.</p>
              </div>
              <div className="meadow-bar-stats" aria-label="Vault totals">
                <span className="meadow-stat-chip" title="Total Chainlink USD estimate across your vaults">
                  <Icon name="barn" />
                  <strong>
                    {priced ? formatUsd(total) : `${list.length} ${list.length === 1 ? "vault" : "vaults"}`}
                  </strong>
                </span>
                <span className="meadow-stat-chip" title="Vaults with active agent permissions">
                  <Icon name="sprout" />
                  <strong>{complete && !partial ? `${permitted} active` : partial ? "Partial scan" : "Reading…"}</strong>
                </span>
              </div>
            </div>

            <div className="meadow-bar-controls">
              <div className="game-segment" role="group" aria-label="Vault view">
                {(["map", "list"] as const).map((mode) => (
                  <button
                    key={mode}
                    ref={mode === "list" ? listButton : undefined}
                    type="button"
                    className={`game-segment-btn ${view === mode ? "is-active" : ""}`}
                    aria-pressed={view === mode}
                    onClick={() => setView(mode)}
                  >
                    {mode === "map" ? "Map" : "List"}
                  </button>
                ))}
              </div>
              {byoChainAvailability(config.id, config.name).canPair ? (
                <Link
                  href={vaultHref("/agents/pair", selected?.vault ?? rememberedVault)}
                  className="game-btn game-btn-wood game-btn-sm"
                >
                  <Icon name="permit" /> {byoChainAvailability(config.id, config.name).ctaLabel}
                </Link>
              ) : (
                <Status label="Not deployed yet" kind="neutral" />
              )}
              <button
                type="button"
                className="game-btn game-btn-gold game-btn-sm"
                title="Deploy a new smart-contract vault on-chain"
                onClick={() => setPlantOpen(true)}
              >
                <Icon name="plus" /> Create vault
              </button>
            </div>
          </header>
          {faucetPlacement === "planted-card" && <FaucetCard variant="card" />}
          {view === "list" ? (
            <div className="meadow-list-grid">
              {list.map((entry, index) => (
                <FieldCard
                  key={entry.vault}
                  entry={entry}
                  state={states[index]?.data}
                  error={states[index]?.error}
                  retrying={states[index]?.isFetching}
                  onRetry={() => void states[index]?.refetch()}
                />
              ))}
            </div>
          ) : (
            <div className="meadow-grid-layout">
              <div className="meadow-plots-stage">
                <div className="meadow-plot-grid" role="group" aria-label="Your vaults" onKeyDown={focusAdjacentPlot}>
                  {plotIndices.map((index) => {
                    const entry = list[index];
                    return (
                      <FieldPlot
                        key={entry.vault}
                        entry={entry}
                        state={states[index]?.data}
                        error={states[index]?.error}
                        selected={index === selectedIndex}
                        onSelect={() => {
                          setSelectedVault(entry.vault);
                          selectVault(entry.vault);
                        }}
                      />
                    );
                  })}

                  {plotIndices.length < 4 && (
                    <button
                      type="button"
                      className="meadow-plot meadow-plot-empty"
                      title="Deploy a new FrogVault smart contract on-chain"
                      onClick={() => setPlantOpen(true)}
                    >
                      <SpotArt asset={art.seedSatchel} className="meadow-plot-sprite meadow-plot-sprite-satchel" />
                      <span className="meadow-plot-plaque">
                        <strong>+ Create another vault</strong>
                        <span>Deploy a new vault on {config.name}</span>
                      </span>
                    </button>
                  )}
                </div>

                {list.length > plotIndices.length && (
                  <div className="meadow-more-row">
                    <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={openList}>
                      View all {list.length} vaults
                    </button>
                  </div>
                )}

                <div className="meadow-guardian-bar">
                  <TrustStrip vault={selected?.vault} compact />
                </div>
              </div>

              {selected && selectedIndex !== undefined && (
                <section id="selected-field" className="meadow-inspector" aria-label="Selected vault">
                  <FieldInspector
                    entry={selected}
                    state={states[selectedIndex]?.data}
                    error={states[selectedIndex]?.error}
                    retrying={states[selectedIndex]?.isFetching}
                    onRetry={() => void states[selectedIndex]?.refetch()}
                  />
                </section>
              )}
            </div>
          )}

          {selected && (
            <div className="meadow-footer-strip">
              <RecentJournal vault={selected.vault} />
            </div>
          )}
        </section>
      )}

      {connectOpen && <ConnectWalletModal onClose={() => setConnectOpen(false)} />}
      {plantOpen && (
        <PlantFarmModal
          onClose={() => setPlantOpen(false)}
          onConnect={() => setConnectOpen(true)}
          onPlanted={(vault) => {
            setSelectedVault(vault);
            selectVault(vault);
          }}
        />
      )}
    </div>
  );
}

function FarmJourney({
  config,
  journey,
  onConnect,
  onCreate,
}: {
  config: ChainConfig;
  journey: JourneySummary;
  onConnect: () => void;
  onCreate: () => void;
}) {
  const [expanded, setExpanded] = useState(false);

  if (journey.complete && !expanded) {
    const completeDetail = config.routeUnavailable
      ? `Test prices on ${config.name} are off · Trades blocked`
      : config.hostedRunnerLive
        ? "Vault funded · Hosted runner live"
        : config.testnet
          ? "Vault funded · Waiting for runner to start"
          : "Vault funded & Farmhand active";
    return (
      <div className="quest-complete-bar">
        <button
          type="button"
          className="quest-complete-badge"
          onClick={() => setExpanded(true)}
          title="All 4 setup steps are complete on-chain. Click to review."
        >
          <span className="quest-peg" aria-hidden="true">
            <Icon name="check" />
          </span>
          <strong>Your vault is set up</strong>
          <small>{completeDetail}</small>
        </button>
      </div>
    );
  }

  return (
    <div className="quest-trail-wrap">
      <ol className="quest-trail" aria-label="Getting started steps">
        {journey.steps.map((item) => {
          const isDone = item.status === "done";
          const isCurrent = item.status === "current";
          const cls = `quest-step-btn ${isDone ? "is-done" : ""} ${isCurrent ? "is-current" : ""}`;
          const content = (
            <>
              <span className="quest-peg" aria-hidden="true">
                {isDone ? <Icon name="check" /> : item.number}
              </span>
              <span className="quest-label">{item.label}</span>
            </>
          );
          return (
            <li key={item.id} className="quest-step-item" aria-current={isCurrent ? "step" : undefined}>
              {item.action.kind === "href" ? (
                <Link href={item.action.href} className={cls} title={item.description}>
                  {content}
                </Link>
              ) : (
                <button
                  type="button"
                  className={cls}
                  title={item.description}
                  onClick={item.action.kind === "connect" ? onConnect : onCreate}
                >
                  {content}
                </button>
              )}
            </li>
          );
        })}
      </ol>
      {journey.complete && (
        <button type="button" className="text-link small quest-collapse-btn" onClick={() => setExpanded(false)}>
          Collapse
        </button>
      )}
    </div>
  );
}

export function HomeHeroStage({
  account,
  config,
  liveChains,
  vault,
  showFaucet,
  faucetSlot,
  onConnect,
  onPlant,
  onSwitchLive,
}: {
  account?: Address;
  config: ChainConfig;
  liveChains: ChainConfig[];
  vault?: Address;
  showFaucet?: boolean;
  faucetSlot?: ReactNode;
  onConnect: () => void;
  onPlant: () => void;
  onFence?: () => void;
  onSwitchLive: (chain: ChainConfig) => void;
}) {
  const hasFactory = Boolean(config.factory);
  const byo = byoChainAvailability(config.id, config.name);
  const pairHref = vaultHref("/agents/pair", vault);
  const readyMadeHref = vaultHref("/farmhands", vault);
  const templatesHref = vaultHref("/agents/templates", vault);
  const shouldShowFaucet = Boolean(showFaucet);

  const heading = "Bring your own agent";

  const lead = !hasFactory
    ? `Frog Farm is not live on ${config.name} yet. Switch to a live testnet below to pair your own trading agent or try a ready-made agent on your vault.`
    : "Run any AI or custom trading agent on your own on-chain vault. Your money stays in your vault, limits hold on-chain, and every move is signed and checked.";

  const stepArt = [art.customAgentFarmhand, art.contractScrollSeal, art.priceGuardScale] as const;
  const beats = BYO_HOME_STEPS.map((item, index) => ({
    ...item,
    asset: stepArt[index],
  }));

  return (
    <div className="ff-home-stack">
      <section className="meadow-clearing meadow-clearing-home" aria-labelledby="farm-home-title">
        {/* Left foreground: BYO Agent Pepe mechanic standing in the Frog Farm meadow */}
        <figure className="meadow-farmer-figure meadow-byo-figure">
          {/* eslint-disable-next-line @next/next/no-img-element -- pre-optimised transparent WebP hero */}
          <img
            src={art.customAgentFarmhand.src}
            alt={art.customAgentFarmhand.alt}
            width={art.customAgentFarmhand.width}
            height={art.customAgentFarmhand.height}
            loading="eager"
            decoding="sync"
            fetchPriority="high"
          />
        </figure>

        {/* Center: Stitched parchment signpost leading with Bring your own agent */}
        <div className="meadow-signpost ff-home-signpost">
          <div className="meadow-signpost-ribbon">
            <span className={`game-chain-dot ${hasFactory ? "is-live" : "is-pending"}`} aria-hidden="true" />
            <span>{config.name}</span>
            {!hasFactory ? (
              <span className="meadow-soon-tag">Not deployed yet</span>
            ) : config.testnet ? (
              <span className="meadow-live-tag">Live testnet</span>
            ) : null}
          </div>

          <h1 id="farm-home-title">{heading}</h1>
          <p className="meadow-signpost-lead">{lead}</p>

          <div className="meadow-primary-actions">
            {byo.canPair ? (
              <Link href={pairHref} className="game-btn game-btn-gold game-btn-hero">
                <Icon name="permit" /> {byo.ctaLabel}
              </Link>
            ) : liveChains[0] ? (
              <button
                type="button"
                className="game-btn game-btn-gold game-btn-hero"
                onClick={() => onSwitchLive(liveChains[0])}
              >
                <Icon name="permit" /> Use {liveChains[0].name}
              </button>
            ) : (
              <Status label={byo.badgeLabel} kind={byo.badgeKind} />
            )}
            <Link href={readyMadeHref} className="game-btn game-btn-wood">
              <Icon name="farmer" /> Try a ready-made agent
            </Link>
          </div>

          <div className="ff-home-subactions">
            {!hasFactory ? (
              liveChains.map((chain) => (
                <button
                  key={chain.id}
                  type="button"
                  className="text-link small"
                  onClick={() => onSwitchLive(chain)}
                >
                  Use {chain.name}
                </button>
              ))
            ) : !account ? (
              <button type="button" className="text-link small" onClick={onConnect}>
                Connect wallet
              </button>
            ) : (
              <button type="button" className="text-link small" onClick={onPlant}>
                Create your first vault
              </button>
            )}
            <span className="ff-home-dot" aria-hidden="true">·</span>
            <Link href={templatesHref} className="text-link small">
              Browse starter templates
            </Link>
          </div>

          <ol className="home-beats-strip" aria-label="How bring your own agent works">
            {beats.map((beat) => (
              <li key={beat.step} className="home-beat-card">
                <div className="home-beat-stage">
                  <SpotArt asset={beat.asset} className="home-beat-art" priority />
                </div>
                <div className="home-beat-copy">
                  <strong>
                    <span className="home-beat-num">{beat.step}</span> {beat.title}
                  </strong>
                  <span>{beat.text}</span>
                </div>
              </li>
            ))}
          </ol>

          {shouldShowFaucet && (faucetSlot ?? <FaucetCard variant="inline" />)}

          <TrustStrip vault={vault} compact />
        </div>

        {/* Right visual breathing window keeping Weathervane by the barn & Trench Digger unobstructed */}
        <div className="meadow-vista-spacer" aria-hidden="true" />
      </section>

      {/* Secondary showcase band: Starter templates & Ready-made agents */}
      <section className="ff-home-showcase" aria-labelledby="home-ready-made-heading">
        <div className="ff-home-showcase-head">
          <div>
            <span className="barn-kicker">TEMPLATES & READY-MADE AGENTS</span>
            <h2 id="home-ready-made-heading">Copy a starter template, or hire a ready-made agent</h2>
          </div>
          <Link href={templatesHref} className="game-btn game-btn-parchment game-btn-sm">
            <Icon name="book" /> All templates
          </Link>
        </div>

        <div className="ff-home-cards">
          <article className="ff-home-agent-card">
            <div className="ff-home-agent-top">
              <span className="ff-home-agent-stage">
                <SpotArt asset={art.customAgentFarmhand} className="ff-home-agent-art" priority />
              </span>
              <div className="ff-home-agent-id">
                <Status label="Starter templates" kind="info" />
                <h3>OpenCode & Claude Code</h3>
                <p>Practice-mode MCP setups with dip buyer, 50-day trend, and vol-sized DCA strategies.</p>
              </div>
            </div>
            <div className="ff-home-agent-actions">
              <Link href={templatesHref} className="game-btn game-btn-wood game-btn-sm">
                Open templates
              </Link>
              <a href={HOSTED_SKILL_PATH} className="text-link small" target="_blank" rel="noreferrer">
                Hosted skill <Icon name="external" />
              </a>
            </div>
          </article>

          <article className="ff-home-agent-card">
            <div className="ff-home-agent-top">
              <span className="ff-home-agent-stage">
                <SpotArt asset={art.weathervane} className="ff-home-agent-art" priority />
              </span>
              <div className="ff-home-agent-id">
                <Status label="Ready-made agent" kind="success" />
                <h3>Weathervane</h3>
                <p>Rides the 50-day trend in the asset when up and moves to cash when it breaks. Hire on testnet.</p>
              </div>
            </div>
            <div className="ff-home-agent-actions">
              <Link href={vaultHref("/farmhands", vault)} className="game-btn game-btn-wood game-btn-sm">
                Try Weathervane
              </Link>
              <Link href={vaultHref("/configure", vault)} className="text-link small">
                How it works <Icon name="arrow" />
              </Link>
            </div>
          </article>

          <article className="ff-home-agent-card">
            <div className="ff-home-agent-top">
              <span className="ff-home-agent-stage">
                <SpotArt asset={art.trenchDigger} className="ff-home-agent-art" priority />
              </span>
              <div className="ff-home-agent-id">
                <Status label="Ready-made agent" kind="success" />
                <h3>Trench Digger</h3>
                <p>Buys dips in chunks with optional take profit and pauses around major news. Hire on testnet.</p>
              </div>
            </div>
            <div className="ff-home-agent-actions">
              <Link
                href={vault ? `/farmhands?vault=${vault}&farmhand=trench-digger` : "/farmhands?farmhand=trench-digger"}
                className="game-btn game-btn-wood game-btn-sm"
              >
                Try Trench Digger
              </Link>
              <Link href="/docs/the-agents" className="text-link small">
                How it works <Icon name="arrow" />
              </Link>
            </div>
          </article>
        </div>
      </section>
    </div>
  );
}

/** Compatibility alias for tests and callers importing the pre-BYO home hero name. */
export const EmptyMeadowStage = HomeHeroStage;

function focusAdjacentPlot(event: KeyboardEvent<HTMLDivElement>) {
  if (!(event.target instanceof HTMLButtonElement)) return;
  const offset = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -2, ArrowDown: 2 }[event.key];
  if (offset === undefined) return;
  const plots = Array.from(event.currentTarget.querySelectorAll("button"));
  const index = plots.indexOf(event.target);
  const next = plots[index + offset];
  if (next && (Math.abs(offset) === 2 || Math.floor(index / 2) === Math.floor((index + offset) / 2))) {
    event.preventDefault();
    next.focus();
  }
}

function useFieldDisplay(entry: FarmVault, state: VaultState | undefined, error: unknown) {
  const { config } = useFarm();
  const [name] = useFieldName(config.id, entry.vault);
  const origin = useVaultOrigin(config, entry.vault, entry.source === "factory");
  const unverified = origin.data?.status === "unverified";
  const status = state ? fieldSceneStatus(state) : undefined;
  const scene = unverified ? "unverified" : status ?? (error ? "unreadable" : "loading");
  const ended = state ? classifyEndedGrants(state.grants, state.nowSeconds) : { kind: "none" as const };
  const info =
    scene === "active" && config.routeUnavailable
      ? ({ label: "Can't trade here", kind: "warning" as const })
      : ended.kind === "expired"
        ? ({ label: formatPlanEnded(ended.endedAt), kind: "warning" as const })
        : (FRIENDLY_SCENE_LABEL[scene] ?? { label: "Checking…", kind: "neutral" as const });
  return { config, name, origin, unverified, verified: origin.data?.status === "verified", status, scene, info };
}

function useFieldCurrentSettings(config: ChainConfig, vault: Address, state: VaultState | undefined) {
  const liveGrantIds = state
    ? state.grants.filter((g) => isLivePermit(g, state.nowSeconds)).map((g) => g.id)
    : undefined;
  const hasLiveGrants = Boolean(liveGrantIds && liveGrantIds.length > 0);
  const summaryQuery = useVaultSummary(config, hasLiveGrants ? vault : undefined);
  const summaryPlan = summaryQuery.data?.plan;
  const activeHostedPlanId = summaryPlan?.kind === "hosted" ? summaryPlan.planId : undefined;
  const expectedFarmhand =
    summaryPlan?.kind === "hosted" &&
    summaryPlan.settingsStatus === "verified" &&
    (summaryPlan.farmhand === "weathervane" || summaryPlan.farmhand === "trench-digger")
      ? summaryPlan.farmhand
      : undefined;
  return useCurrentFarmhandSettings(config, vault, {
    transactionHash: activeHostedPlanId,
    expectedFarmhand,
    liveGrantIds,
    enabled: hasLiveGrants && (!config.indexerUrl || !summaryQuery.isPending),
  });
}

function FieldPlot({
  entry,
  state,
  error,
  selected,
  onSelect,
}: {
  entry: FarmVault;
  state?: VaultState;
  error: unknown;
  selected: boolean;
  onSelect: () => void;
}) {
  const { config, name, scene, info, verified } = useFieldDisplay(entry, state, error);
  const currentSettingsQuery = useFieldCurrentSettings(config, entry.vault, state);
  const currentSettingsState = describeCurrentSettingsState(config, currentSettingsQuery);
  const operatorSummary = describeVaultOperators(
    config,
    state ? [...new Set(state.grants.filter((g) => isLivePermit(g, state.nowSeconds)).map((grant) => grant.operator))] : [],
    currentSettingsState,
    config.routeUnavailable ? "resting" : "active",
    state ? classifyEndedGrants(state.grants, state.nowSeconds) : undefined,
  );
  const worker = operatorSummary.art ?? art.customAgentFarmhand;
  const unprotected = verified && state && fieldHasUnprotectedPermit(state);
  const heldTokens = state ? state.tokens.filter((t) => t.balance !== undefined && t.balance > 0n) : [];
  const plotArt: Record<string, ArtAsset> = {
    active: worker,
    "rate-limited": art.restingFarmhand,
    unassigned: art.seedSatchel,
    paused: art.permissionGate,
    revoked: art.permissionGate,
    expired: art.fieldRest,
    unverified: art.permissionGate,
    unreadable: art.fieldRest,
    loading: art.seedSatchel,
  };
  return (
    <button
      type="button"
      className="meadow-plot"
      data-scene={scene}
      aria-pressed={selected}
      aria-controls="selected-field"
      onClick={onSelect}
    >
      <SpotArt asset={plotArt[scene] ?? art.seedSatchel} className="meadow-plot-sprite" />
      {heldTokens.length > 0 && (
        <span className="meadow-plot-packets" aria-label="Vault token balances">
          {heldTokens.slice(0, 2).map((t) => (
            <span key={t.address} className="seed-packet-mini">
              {amountText(t.balance ?? 0n, t)}
            </span>
          ))}
        </span>
      )}
      <span className="meadow-plot-plaque">
        <strong>
          {selected && <Icon name="clover" />} {name}
        </strong>
        <span className="meadow-plot-status">{info.label}</span>
        {unprotected && <span className="field-plot-unprotected">Price check off</span>}
      </span>
    </button>
  );
}

interface FieldReadProps {
  entry: FarmVault;
  state?: VaultState;
  error: unknown;
  retrying?: boolean;
  onRetry: () => void;
}

export function describeVaultOperators(
  config: ChainConfig,
  operators: readonly Address[],
  settingsState: CurrentSettingsViewState = { kind: "none" },
  pose: "active" | "resting" = "resting",
  endedGrants?: EndedGrantState,
): { label: string; detail?: string; isHosted: boolean; avatarSrc?: string; art?: ArtAsset } {
  if (operators.length === 0) {
    if (endedGrants?.kind === "stopped") {
      return {
        label: "Stopped",
        detail: "Permissions revoked · No Farmhand active",
        isHosted: false,
        art: art.permissionGate,
      };
    }
    if (endedGrants?.kind === "expired") {
      return {
        label: formatPlanEnded(endedGrants.endedAt),
        detail: "No Farmhand active",
        isHosted: false,
        art: art.fieldRest,
      };
    }
    return { label: "No Farmhand hired yet", isHosted: false };
  }
  const hosted = config.farmhandOperator?.toLowerCase();
  const allHosted = Boolean(hosted && operators.every((op) => op.toLowerCase() === hosted));
  const anyHosted = Boolean(hosted && operators.some((op) => op.toLowerCase() === hosted));
  if (allHosted || anyHosted) {
    const identity = resolveHostedFarmhand(settingsState, pose);
    if (allHosted) {
      const statusPrefix = config.routeUnavailable
        ? `Can't trade on ${config.name} · `
        : config.hostedRunnerLive
          ? "Runner live · "
          : config.testnet
            ? "Waiting for runner · "
            : "";
      return {
        label: identity.name,
        detail: `${statusPrefix}Operator ${shortAddress(operators[0])}`,
        isHosted: true,
        avatarSrc: identity.avatarSrc,
        art: identity.art,
      };
    }
    return {
      label: `${identity.name} & custom operator`,
      detail: `${operators.length} operators`,
      isHosted: true,
      avatarSrc: identity.avatarSrc,
      art: identity.art,
    };
  }
  return {
    label: operators.length > 1 ? "Custom operators" : "Custom operator",
    detail: operators.length > 1 ? `${operators.length} operators` : `Operator ${shortAddress(operators[0])}`,
    isHosted: false,
    art: art.customAgentFarmhand,
  };
}

function FieldInspector({ entry, state, error, retrying, onRetry }: FieldReadProps) {
  const { config, name, origin, verified, unverified, info } = useFieldDisplay(entry, state, error);
  const currentSettingsQuery = useFieldCurrentSettings(config, entry.vault, state);
  const currentSettingsState = describeCurrentSettingsState(config, currentSettingsQuery);
  const usd = state ? farmUsd(state) : undefined;
  const permits = verified && state ? inspectorPermits(state) : [];
  const permitCount = BigInt(permits.length) + (verified ? state?.omittedGrants ?? 0n : 0n);
  const [featured, ...otherPermits] = permits;
  const activeOps = state
    ? [...new Set(state.grants.filter((g) => isLivePermit(g, state.nowSeconds)).map((grant) => grant.operator))]
    : [];
  const operatorSummary = describeVaultOperators(
    config,
    activeOps,
    currentSettingsState,
    "resting",
    state ? classifyEndedGrants(state.grants, state.nowSeconds) : undefined,
  );
  const unavailableNotice = routeUnavailableNotice(config);
  const heldTokens = state ? state.tokens.filter((t) => t.balance !== undefined && t.balance > 0n) : [];
  const hasFunds = vaultHasFunds(state);
  const vault = vaultHref("/vault", entry.vault);

  const primaryAction = !verified
    ? { href: vault, label: "Open vault" }
    : !hasFunds
      ? { href: `${vault}#deposit-funds`, label: "Deposit funds" }
      : permitCount === 0n
        ? { href: vaultHref("/permissions", entry.vault), label: "Hire a Farmhand" }
        : { href: vault, label: "Open vault" };

  return (
    <>
      <header className="meadow-inspector-head">
        <div className="meadow-inspector-title" aria-live="polite" aria-atomic="true">
          <small>{config.name} · Your vault</small>
          <h2>{name}</h2>
        </div>
        <Status {...info} />
      </header>
      <div className="meadow-inspector-body">
        <div className="meadow-inspector-balance">
          <small>Vault balance</small>
          <strong>{usd?.value !== undefined ? formatUsd(usd.value) : state ? vaultBalanceSummary(state, config.chain.nativeCurrency) : "-"}</strong>
          {usd?.empty ? (
            <small>Empty vault · Deposit tokens to start trading</small>
          ) : (
            usd?.value !== undefined && <small>{usd.partial ? "Partial Chainlink USD estimate" : "Chainlink USD estimate · Only you can withdraw"}</small>
          )}
        </div>

        {heldTokens.length > 0 && (
          <div className="seed-packet-row" aria-label="Vault seed packets">
            {heldTokens.map((t) => (
              <div key={t.address} className="seed-packet-pill">
                <TokenChip symbol={t.symbol} size="sm" />
                <strong className="mono">{amountText(t.balance ?? 0n, t)}</strong>
              </div>
            ))}
          </div>
        )}

        {verified && state ? (
          <>
            <div className="farm-inspector-identity">
              {operatorSummary.isHosted && (
                <Avatar
                  farmhand={config.farmhand}
                  size="sm"
                  src={operatorSummary.avatarSrc}
                  alt={`${operatorSummary.label} portrait`}
                />
              )}
              <div>
                <strong>{operatorSummary.label}</strong>
                {operatorSummary.detail && <small>{operatorSummary.detail}</small>}
              </div>
              {fieldHasUnprotectedPermit(state) && <Status label="Price check off" kind="neutral" />}
            </div>

            {unavailableNotice && <Notice kind="warning">{unavailableNotice}</Notice>}

            {operatorSummary.isHosted && currentSettingsState.kind === "retry" && (
              <CurrentSettingsNotice
                state={currentSettingsState}
                retrying={currentSettingsQuery.isFetching}
                onRetry={() => void currentSettingsQuery.refetch()}
                context="status"
              />
            )}

            <div className="meadow-inspector-actions">
              <Link className="game-btn game-btn-gold" href={primaryAction.href}>
                {primaryAction.label} <Icon name="arrow" />
              </Link>
              {primaryAction.href !== vault && (
                <Link className="text-link" href={vault}>
                  Open vault
                </Link>
              )}
              {permitCount > 1n && (
                <Link className="text-link" href={`${vault}&tab=permissions`}>
                  All permissions
                </Link>
              )}
            </div>

            {featured && (
              <section key={entry.vault} className="farm-inspector-permits" aria-label="Trading permissions">
                <InspectorPermit grant={featured} state={state} config={config} />
                {otherPermits.length > 0 && (
                  <details className="farm-other-permits">
                    <summary>Other permissions · {otherPermits.length}</summary>
                    {otherPermits.map((grant) => (
                      <InspectorPermit key={grant.id.toString()} grant={grant} state={state} config={config} />
                    ))}
                  </details>
                )}
                {state.omittedGrants > 0n && (
                  <p className="small muted">{state.omittedGrants.toString()} older permissions can be looked up by ID from your vault.</p>
                )}
              </section>
            )}
          </>
        ) : (
          <>
            {origin.error ? (
              <ReadError title="Could not check the vault’s origin" retrying={origin.isFetching} onRetry={() => void origin.refetch()}>
                {errorMessage(origin.error)}
              </ReadError>
            ) : unverified ? (
              <Notice kind="danger">Factory origin could not be verified. Owner actions stay off.</Notice>
            ) : error ? (
              <ReadError title="Could not read the vault" retrying={retrying} onRetry={onRetry}>
                {errorMessage(error)}
              </ReadError>
            ) : (
              <FieldLoading label="Checking vault and permissions" />
            )}
            <Link className="game-btn game-btn-wood" href={vault}>
              Inspect vault <Icon name="arrow" />
            </Link>
          </>
        )}
      </div>
    </>
  );
}

function InspectorPermit({ grant, state, config }: { grant: GrantView; state: VaultState; config: ChainConfig }) {
  const status = grantStatusInfo(grant, state.nowSeconds);
  const retired = status.label !== "Active";
  return (
    <article className="farm-inspector-permit" data-retired={retired || undefined} aria-label={`Permission ${grant.id}`}>
      <div className="field-permit-heading">
        <Link className="read-permit-id text-link" href={permitHref(state.address, grant.id)}>
          <PermitStamp>Permission {grant.id.toString()}</PermitStamp>
        </Link>
        <TokenPair from={symbolOf(state, grant.tokenIn, config)} to={symbolOf(state, grant.tokenOut, config)} size="sm" />
        {retired && <Status {...status} />}
      </div>
      <GrantPermit grant={grant} state={state} config={config} compact />
      <details className="farm-permit-menu">
        <summary>Permission actions</summary>
        <div className="read-permit-actions">
          {!retired && (
            <>
              <Link className="btn btn-secondary btn-small" href={permitHref(state.address, grant.id, "change")}>
                Change limits
              </Link>
              <Link className="btn btn-danger btn-small" href={permitHref(state.address, grant.id, "pause")}>
                Revoke
              </Link>
            </>
          )}
          <Link className="text-link" href={permitHref(state.address, grant.id, "activity")}>
            See activity
          </Link>
        </div>
      </details>
    </article>
  );
}

function FieldCard({ entry, state, error, retrying, onRetry }: FieldReadProps) {
  const { config, name, origin, unverified, verified, status, scene, info } = useFieldDisplay(entry, state, error);
  const currentSettingsQuery = useFieldCurrentSettings(config, entry.vault, state);
  const currentSettingsState = describeCurrentSettingsState(config, currentSettingsQuery);
  const usd = state ? farmUsd(state) : undefined;
  const active = state ? activeGrants(state) : [];
  const unprotected = verified && state && fieldHasUnprotectedPermit(state);
  const operators = state
    ? [...new Set(state.grants.filter((g) => isLivePermit(g, state.nowSeconds)).map((g) => g.operator))]
    : [];
  const operatorSummary = describeVaultOperators(
    config,
    operators,
    currentSettingsState,
    "resting",
    state ? classifyEndedGrants(state.grants, state.nowSeconds) : undefined,
  );
  const partialOrigin = origin.data?.status === "unverified" && origin.data.partial ? origin.data.reason : undefined;

  return (
    <article className={`ws-field ws-field-${scene}`}>
      <div className="ws-field-top">
        <ChainLabel name={config.name} testnet={config.testnet} />
        <div className="read-permit-badges">
          <Status {...info} />
          {unprotected && <Status label="Price check off" kind="neutral" />}
        </div>
      </div>
      <Link className="ws-field-name" href={vaultHref("/vault", entry.vault)}>
        {name}
      </Link>
      <div className="ws-field-balance">
        {usd?.value !== undefined ? formatUsd(usd.value) : state ? vaultBalanceSummary(state, config.chain.nativeCurrency) : "-"}
        <span>{usd?.value !== undefined ? (usd.partial ? "Partial Chainlink USD estimate" : "Chainlink USD estimate") : "Vault balances"}</span>
      </div>
      <div className="ws-worker">
        {operators.length === 0 ? (
          <span className="ws-worker-empty">
            <Icon name="plus" />
          </span>
        ) : operatorSummary.isHosted ? (
          <Avatar
            farmhand={config.farmhand}
            size="sm"
            src={operatorSummary.avatarSrc}
            alt={`${operatorSummary.label} portrait`}
            status={FIELD_STATUS[status === "rate-limited" ? "active" : status ?? "unassigned"]}
          />
        ) : (
          <span className="ws-worker-empty" aria-hidden="true">
            <Icon name="wallet" />
          </span>
        )}
        <div>
          <strong>{operatorSummary.label}</strong>
          <span>{operatorSummary.detail ?? "Ready for permissions"}</span>
        </div>
      </div>
      {partialOrigin && <Notice kind="warning">Origin not confirmed yet. {partialOrigin} Owner actions are off.</Notice>}
      {!state && !unverified && (
        error ? (
          <ReadError title="Could not read the vault" retrying={retrying} onRetry={onRetry}>
            {errorMessage(error)}
          </ReadError>
        ) : (
          <FieldLoading label="Reading vault" />
        )
      )}
      {verified && state && active.length > 0 && (
        <details className="field-permits" aria-label="Active permissions">
          <summary>Active permissions · {active.length}</summary>
          <ul className="field-permit-list">
            {active.map((grant) => (
              <li key={grant.id.toString()}>
                <div className="field-permit-heading">
                  <Link className="read-permit-id text-link" href={permitHref(entry.vault, grant.id)}>
                    <PermitStamp>Permission {grant.id.toString()}</PermitStamp>
                  </Link>
                  <TokenPair from={symbolOf(state, grant.tokenIn, config)} to={symbolOf(state, grant.tokenOut, config)} size="sm" />
                </div>
                <GrantPermit grant={grant} state={state} config={config} />
              </li>
            ))}
          </ul>
        </details>
      )}
      <div className="ws-field-links">
        <Link className="game-btn game-btn-gold game-btn-sm" href={vaultHref("/vault", entry.vault)}>
          Open vault
        </Link>
        {verified && (
          <Link className="game-btn game-btn-wood game-btn-sm" href={vaultHref("/permissions", entry.vault)}>
            {status === "unassigned" ? "Hire a Farmhand" : "Set permissions"}
          </Link>
        )}
      </div>
    </article>
  );
}

function RecentJournal({ vault }: { vault: Address }) {
  const { config } = useFarm();
  const activity = useActivity(config, vault);
  const latest: ActivityItem[] = activity.data?.items.slice(0, 2) ?? [];

  return (
    <section className="meadow-journal-strip ws-journal" aria-label="Latest vault activity">
      <div className="meadow-journal-head">
        <strong>
          <Icon name="journal" /> Latest activity
        </strong>
        <Link className="text-link" href={vaultHref("/activity", vault)}>
          Open full activity <Icon name="arrow" />
        </Link>
      </div>
      {activity.error ? (
        <p className="small muted">Could not read recent activity: {errorMessage(activity.error)}</p>
      ) : !activity.data ? (
        <p className="small muted">Reading recent on-chain entries…</p>
      ) : latest.length === 0 ? (
        <p className="small muted">No trades or permit changes recorded on-chain yet.</p>
      ) : (
        <ul className="meadow-journal-list">
          {latest.map((a, i) => {
            const text = describeActivity(a, (t) => tokenMeta(undefined, t, config));
            return (
              <li key={i}>
                <strong>{text.title}</strong>
                <span>{text.summary}</span>
                <small>Block {a.blockNumber?.toString() ?? "pending"}</small>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
