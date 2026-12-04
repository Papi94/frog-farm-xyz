"use client";

import Link from "next/link";
import { useState } from "react";
import type { Address } from "viem";
import { art, type ArtAsset } from "@/art/manifest";
import { findFeed, type ChainConfig } from "@/config/chains";
import type { VaultState } from "@/lib/chainReads";
import {
  deriveChainPerformance,
  deriveFarmhandStatus,
  latestJournalEntry,
  STRATEGY_ROSTER,
  type FarmhandLiveStatus,
  type FarmhandLiveStatusCode,
  type StrategyId,
  type StrategyProfile,
} from "@/lib/farmhandRoster";
import { formatUsd, totalUsd } from "@/lib/fieldStatus";
import { formatDuration, shortAddress } from "@/lib/format";
import { useActivity } from "@/lib/hooks";
import { groupedUnits, vaultBalanceSummary } from "@/lib/tokens";
import { vaultHref, type FarmVault } from "./FarmContext";
import { Icon } from "./icons";
import { SpotArt } from "./SpotArt";
import { Modal, Status, TokenChip } from "./ui";

export type ExploreVariant = "A" | "B" | "C";

type PosePreview = "live" | Exclude<FarmhandLiveStatusCode, "unhired">;

const POSE_OPTIONS: readonly { id: PosePreview; label: string }[] = [
  { id: "live", label: "Live status" },
  { id: "working", label: "Working" },
  { id: "resting", label: "Resting" },
  { id: "waiting-window", label: "Waiting window" },
  { id: "blocked-price", label: "Blocked by price" },
  { id: "parked", label: "Parked" },
];

const POSE_PREVIEW_COPY: Record<Exclude<FarmhandLiveStatusCode, "unhired">, { label: string; kind: FarmhandLiveStatus["kind"]; pose: "active" | "resting" }> = {
  working: { label: "Working", kind: "success", pose: "active" },
  resting: { label: "Resting", kind: "neutral", pose: "resting" },
  "waiting-window": { label: "Waiting for window", kind: "warning", pose: "resting" },
  "blocked-price": { label: "Blocked by price check", kind: "warning", pose: "active" },
  parked: { label: "Parked", kind: "danger", pose: "resting" },
  "not-running": { label: "Not working yet", kind: "neutral", pose: "resting" },
};

const WORLD_CALLOUTS = [
  {
    id: "vault",
    label: "Your vault",
    kicker: "ONLY YOU WITHDRAW",
    summary: "A smart contract only your wallet owns. Deposit tokens and withdraw anytime.",
    art: art.vaultBarnChest,
    positionClass: "explore-pin-vault",
  },
  {
    id: "weathervane",
    label: "Weathervane",
    kicker: "TRADING FARMHAND",
    summary: "Reads a published signal score and a decision model to trade within your limits. Some agents use AI, some follow simple rules.",
    art: art.weathervane,
    positionClass: "explore-pin-weathervane",
  },
  {
    id: "price-gate",
    label: "Fair-Price Gate",
    kicker: "ON-CHAIN CHAINLINK CHECK",
    summary: "Every swap clears your vault's Chainlink price floor and max spread before a single token moves.",
    art: art.priceGuardScale,
    positionClass: "explore-pin-gate",
  },
  {
    id: "crew",
    label: "Field-edge crew",
    kicker: "RULES OR YOUR OWN AGENT",
    summary: "Add Trench Digger, Balancer, or grant permissions to your own outside operator address.",
    art: art.trenchDigger,
    positionClass: "explore-pin-crew",
  },
] as const;

export interface FarmExploreMockProps {
  mode: ExploreVariant;
  config: ChainConfig;
  account?: Address;
  liveChains: readonly ChainConfig[];
  list: readonly FarmVault[];
  states: readonly (VaultState | undefined)[];
  selected?: FarmVault;
  selectedIndex?: number;
  onSelectVault: (vault: Address) => void;
  onConnect: () => void;
  onPlant: () => void;
  onSwitchLive: (chain: ChainConfig) => void;
}

function strategyArt(id: StrategyId, activePose: boolean): ArtAsset {
  switch (id) {
    case "weathervane":
      return activePose ? art.weathervane : art.weathervaneResting;
    case "trench-digger":
      return art.trenchDigger;
    case "balancer":
      return art.balancer;
    case "custom":
      return art.customAgentFarmhand;
  }
}

function priceGuardStats(state?: VaultState) {
  const allowed = state?.tokens.filter((t) => t.config.allowed) ?? [];
  const protectedTokens = allowed.filter((t) => !t.config.oracleCheckDisabled);
  const unprotected = allowed.filter((t) => t.config.oracleCheckDisabled);
  const maxSpread = protectedTokens.reduce((max, t) => Math.max(max, t.config.maxSpreadBps), 0);
  const maxAge = protectedTokens.reduce((max, t) => Math.max(max, t.config.maxStaleness), 0);
  return { allowed, protectedTokens, unprotected, maxSpread, maxAge };
}

/**
 * Mock-only Home exploration behind ?explore=A|B|C.
 * Uses 100% live vault, grant, Chainlink, and activity data from FarmMapScreen.
 * Never alters default "/" until a direction is chosen.
 */
export function FarmExploreMock({
  mode,
  config,
  account,
  liveChains,
  list,
  states,
  selected,
  selectedIndex,
  onSelectVault,
  onConnect,
  onPlant,
  onSwitchLive,
}: FarmExploreMockProps) {
  const [posePreview, setPosePreview] = useState<PosePreview>("live");
  const [inspectId, setInspectId] = useState<StrategyId | null>(null);
  const [guardOpen, setGuardOpen] = useState(false);
  const [activeCallout, setActiveCallout] = useState<string>("vault");

  const activeState = selectedIndex !== undefined ? states[selectedIndex] : undefined;
  const activityQuery = useActivity(config, selected?.vault);
  const activity = activityQuery.data?.items ?? [];

  const liveStatus = deriveFarmhandStatus({ config, state: activeState, activity });
  const perf = deriveChainPerformance({ config, state: activeState, activity });
  const journal = latestJournalEntry({ config, state: activeState, activity });
  const guard = priceGuardStats(activeState);

  const displayedStatusKind: FarmhandLiveStatusCode = posePreview === "live" ? liveStatus.code : posePreview;
  const displayedMeta = posePreview === "live"
    ? { label: liveStatus.label, kind: liveStatus.kind, pose: liveStatus.pose }
    : POSE_PREVIEW_COPY[posePreview];

  const isHired = Boolean(activeState && activeState.grants.length > 0);
  const hasVaults = Boolean(config.factory && account && list.length > 0);
  const operators = activeState ? [...new Set(activeState.grants.map((g) => g.operator))] : [];
  const usd = activeState ? totalUsd(activeState) : undefined;
  const heldTokens = activeState ? activeState.tokens.filter((t) => t.balance !== undefined && t.balance > 0n) : [];

  const inspectedStrategy = inspectId ? STRATEGY_ROSTER.find((s) => s.id === inspectId) : undefined;
  const vaultParam = selected?.vault ? `&vault=${selected.vault}` : "";

  return (
    <div className="explore-shell" data-explore-mode={mode}>
      <aside className="explore-sandbox-bar" aria-label="Design exploration switcher">
        <div className="explore-sandbox-top">
          <div className="explore-sandbox-id">
            <span className="explore-sandbox-pill">MOCK EXPLORATION · LIVE CHAIN DATA</span>
            <p className="small muted">
              Comparing Farmhand characters, calm animations, and Price Guard infrastructure without the scarecrow. Default home stays untouched.
            </p>
          </div>
          <div className="explore-mode-links" role="navigation" aria-label="Exploration directions">
            {(
              [
                ["A", "A · Barn Scale + Meadow"],
                ["B", "B · Callouts + Gate Seal"],
                ["C", "C · Crew Bench + Stamp"],
              ] as const
            ).map(([id, label]) => (
              <Link
                key={id}
                href={`/?explore=${id}${vaultParam}`}
                className={`game-btn game-btn-sm ${mode === id ? "game-btn-gold" : "game-btn-wood"}`}
                aria-current={mode === id ? "page" : undefined}
              >
                {label}
              </Link>
            ))}
            <Link href={selected ? `/?vault=${selected.vault}` : "/"} className="text-link small">
              Exit preview
            </Link>
          </div>
        </div>

        <div className="explore-pose-strip" role="group" aria-label="Animation pose preview">
          <span className="explore-pose-label">Character motion preview:</span>
          {POSE_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={`explore-pose-btn ${posePreview === opt.id ? "is-active" : ""}`}
              aria-pressed={posePreview === opt.id}
              onClick={() => setPosePreview(opt.id)}
            >
              {opt.label}
            </button>
          ))}
          {posePreview !== "live" && (
            <span className="explore-pose-honest">
              Previewing {displayedMeta.label} motion · Live status on {config.name} is still {liveStatus.label}
            </span>
          )}
        </div>
      </aside>

      {!hasVaults ? (
        <ExploreWelcome
          mode={mode}
          config={config}
          account={account}
          liveChains={liveChains}
          activeCallout={activeCallout}
          onSelectCallout={setActiveCallout}
          displayedStatusKind={displayedStatusKind}
          displayedMeta={displayedMeta}
          onInspect={setInspectId}
          onConnect={onConnect}
          onPlant={onPlant}
          onSwitchLive={onSwitchLive}
        />
      ) : (
        <section className="explore-farm-stage" aria-label={`Direction ${mode} farm scene`}>
          <header className="explore-farm-bar">
            <div>
              <span className="barn-kicker">
                <Icon name="barn" />{" "}
                {mode === "A"
                  ? "DIRECTION A · RECOMMENDED · LIVING MEADOW + BARN SCALE"
                  : mode === "B"
                    ? "DIRECTION B · OPEN MEADOW + BUILT-IN VAULT GATE"
                    : "DIRECTION C · CALM VAULT BAR + CREW BENCH"}
              </span>
              <h1>
                Your Farms <span className="meadow-bar-flavour">· {list.length} {list.length === 1 ? "vault" : "vaults"} on {config.name}</span>
              </h1>
            </div>

            <div className="explore-vault-tabs" role="group" aria-label="Choose vault">
              {list.map((entry) => {
                const active = entry.vault === selected?.vault;
                return (
                  <button
                    key={entry.vault}
                    type="button"
                    className={`explore-vault-pill ${active ? "is-active" : ""}`}
                    aria-pressed={active}
                    onClick={() => onSelectVault(entry.vault)}
                  >
                    {shortAddress(entry.vault)}
                  </button>
                );
              })}
              <button type="button" className="game-btn game-btn-gold game-btn-sm" onClick={onPlant}>
                <Icon name="plus" /> Create vault
              </button>
            </div>
          </header>

          {mode === "C" && (
            <ExplorePriceGuard
              mode="C"
              config={config}
              state={activeState}
              guard={guard}
              open={guardOpen}
              onToggle={() => setGuardOpen((prev) => !prev)}
            />
          )}

          <div className={`explore-scene-grid explore-scene-${mode.toLowerCase()}`}>
            <div className="explore-meadow-canvas">
              <div className="explore-vault-island">
                <div className="explore-vault-chest-col">
                  <SpotArt asset={art.vaultBarnChest} className="explore-barn-art" />
                  <div className="explore-vault-summary">
                    <small>Selected vault · only you can withdraw</small>
                    <strong>
                      {usd?.value !== undefined
                        ? formatUsd(usd.value)
                        : activeState
                          ? vaultBalanceSummary(activeState, config.chain.nativeCurrency)
                          : "Reading…"}
                    </strong>
                    {heldTokens.length > 0 && (
                      <div className="explore-token-pills">
                        {heldTokens.slice(0, 3).map((t) => (
                          <span key={t.address} className="seed-packet-pill">
                            <TokenChip symbol={t.symbol} size="sm" />
                            <strong className="mono">
                              {t.decimals !== undefined ? groupedUnits(t.balance ?? 0n, t.decimals) : (t.balance ?? 0n).toString()}
                            </strong>
                          </span>
                        ))}
                      </div>
                    )}
                    <div className="explore-vault-links">
                      {selected && (
                        <>
                          <Link className="game-btn game-btn-gold game-btn-sm" href={vaultHref("/vault", selected.vault)}>
                            Open vault
                          </Link>
                          <Link className="game-btn game-btn-wood game-btn-sm" href={`${vaultHref("/vault", selected.vault)}#deposit-funds`}>
                            Deposit
                          </Link>
                          <Link className="text-link small" href={vaultHref("/permissions", selected.vault)}>
                            Permissions
                          </Link>
                        </>
                      )}
                    </div>
                  </div>
                </div>

                {/* Hired Weathervane standing right on the active vault plot */}
                <button
                  type="button"
                  className={`explore-char-stage fh-anim-${displayedStatusKind}`}
                  onClick={() => setInspectId("weathervane")}
                  aria-label={`Inspect Weathervane Farmhand · ${displayedMeta.label}`}
                >
                  <CharacterMotionAura status={displayedStatusKind} />
                  <span className="explore-char-sprite-wrap">
                    <SpotArt
                      asset={strategyArt("weathervane", displayedMeta.pose === "active")}
                      className="explore-char-sprite explore-char-main"
                    />
                  </span>
                  <span className="explore-char-plate">
                    <strong>Weathervane</strong>
                    <Status label={isHired ? displayedMeta.label : "Ready to hire"} kind={isHired ? displayedMeta.kind : "neutral"} />
                    <small>Tap for status, journal, and P&amp;L</small>
                  </span>
                </button>
              </div>

              {mode !== "C" && (
                <ExplorePriceGuard
                  mode={mode}
                  config={config}
                  state={activeState}
                  guard={guard}
                  open={guardOpen}
                  onToggle={() => setGuardOpen((prev) => !prev)}
                />
              )}

              {/* Field-edge unhired crew */}
              <div className={`explore-fence-crew explore-fence-${mode.toLowerCase()}`}>
                <div className="explore-fence-head">
                  <strong>{mode === "C" ? "Crew bench · available Farmhands" : "At the field edge · available to hire"}</strong>
                  <span className="small muted">Tap any Farmhand to read what it does and hire it on this vault</span>
                </div>
                <div className="explore-fence-row">
                  {STRATEGY_ROSTER.filter((s) => s.id !== "weathervane").map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className="explore-edge-char fh-anim-unhired"
                      onClick={() => setInspectId(item.id)}
                    >
                      <span className="explore-edge-sprite-wrap">
                        <SpotArt asset={strategyArt(item.id, true)} className="explore-char-sprite explore-char-edge" />
                      </span>
                      <span className="explore-edge-meta">
                        <strong>{item.name}</strong>
                        <small>{item.tagline}</small>
                        <span className="explore-edge-tag">{item.badge}</span>
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Right quick summary card for the selected Farmhand */}
            <aside className="explore-live-card" aria-label="Weathervane at a glance">
              <div className="explore-live-card-head">
                <div>
                  <span className="eyebrow">ON THIS VAULT</span>
                  <h2>Weathervane</h2>
                </div>
                <Status label={isHired ? liveStatus.label : "Not hired yet"} kind={isHired ? liveStatus.kind : "neutral"} />
              </div>

              <dl className="explore-qa-mini">
                <div>
                  <dt>1. Doing right now</dt>
                  <dd>{liveStatus.sentence}</dd>
                </div>
                <div>
                  <dt>2. Latest journal entry</dt>
                  <dd>
                    <strong>{journal.title}:</strong> {journal.summary}
                  </dd>
                </div>
                <div>
                  <dt>3. Result vs holding</dt>
                  <dd>
                    <strong>{perf.headline}</strong> · {perf.detail}
                  </dd>
                </div>
                <div>
                  <dt>4. Owner controls</dt>
                  <dd className="explore-qa-mini-actions">
                    {selected && (
                      <>
                        <Link className="game-btn game-btn-wood game-btn-sm" href={`${vaultHref("/vault", selected.vault)}&tab=permissions`}>
                          Change limits
                        </Link>
                        <Link className="btn btn-danger btn-small" href={vaultHref("/revoke", selected.vault)}>
                          Revoke
                        </Link>
                        <Link className="text-link small" href={vaultHref("/withdraw", selected.vault)}>
                          Withdraw
                        </Link>
                      </>
                    )}
                  </dd>
                </div>
              </dl>

              <button
                type="button"
                className="game-btn game-btn-gold game-btn-sm"
                onClick={() => setInspectId("weathervane")}
              >
                Open full Farmhand card
              </button>
            </aside>
          </div>
        </section>
      )}

      {/* Interactive 4-question Farmhand Inspector modal opened by clicking any character */}
      {inspectedStrategy && (
        <Modal title={`${inspectedStrategy.name} · Farmhand card`} onClose={() => setInspectId(null)}>
          <div className="explore-modal-body">
            <div className="explore-modal-hero">
              <div className={`explore-modal-sprite-stage fh-anim-${inspectedStrategy.id === "weathervane" ? displayedStatusKind : "unhired"}`}>
                {inspectedStrategy.id === "weathervane" && <CharacterMotionAura status={displayedStatusKind} />}
                <SpotArt
                  asset={strategyArt(inspectedStrategy.id, inspectedStrategy.id === "weathervane" ? displayedMeta.pose === "active" : true)}
                  className="explore-modal-art"
                />
              </div>
              <div>
                <div className="read-permit-badges">
                  <Status
                    label={inspectedStrategy.id === "weathervane" && isHired ? liveStatus.label : inspectedStrategy.availability}
                    kind={inspectedStrategy.id === "weathervane" && isHired ? liveStatus.kind : "neutral"}
                  />
                  {inspectedStrategy.id === "weathervane" && posePreview !== "live" && (
                    <Status label={`Motion preview: ${displayedMeta.label}`} kind="info" />
                  )}
                </div>
                <h3>{inspectedStrategy.tagline}</h3>
                <p className="muted small">{inspectedStrategy.howItDecides}</p>
                {inspectedStrategy.id === "weathervane" && operators.length > 0 && (
                  <p className="small muted mono">Operator {operators.map((o) => shortAddress(o)).join(", ")}</p>
                )}
              </div>
            </div>

            <div className="fh-glance-grid">
              <article className="fh-qa-tile">
                <span className="fh-qa-kicker">1. WHAT IS IT DOING RIGHT NOW?</span>
                <h4>{inspectedStrategy.id === "weathervane" && isHired ? liveStatus.label : "Not hired on this vault yet"}</h4>
                <p className="small muted">
                  {inspectedStrategy.id === "weathervane" && isHired
                    ? liveStatus.sentence
                    : "Standing ready at the field edge. Nothing can trade until you sign a work permit."}
                </p>
              </article>

              <article className="fh-qa-tile">
                <span className="fh-qa-kicker">2. WHAT DID IT DO AND WHY?</span>
                <h4>{inspectedStrategy.id === "weathervane" && isHired ? journal.title : "No journal entries yet"}</h4>
                <p className="small muted">
                  {inspectedStrategy.id === "weathervane" && isHired
                    ? journal.summary
                    : "Every trade and hold decision writes a signed plain-language entry to your vault ledger."}
                </p>
              </article>

              <article className="fh-qa-tile">
                <span className="fh-qa-kicker">3. HOW IS IT DOING?</span>
                <h4>{inspectedStrategy.id === "weathervane" && isHired ? perf.headline : "Measured from on-chain fills"}</h4>
                <p className="small muted">
                  {inspectedStrategy.id === "weathervane" && isHired
                    ? perf.detail
                    : "Once hired, P&L is calculated directly from confirmed swaps compared against simply holding."}
                </p>
              </article>

              <article className="fh-qa-tile">
                <span className="fh-qa-kicker">4. WHAT CAN I DO?</span>
                <h4>Owner controls</h4>
                <div className="fh-qa-actions">
                  {inspectedStrategy.id === "weathervane" && selected && isHired ? (
                    <>
                      <Link className="game-btn game-btn-wood game-btn-sm" href={`${vaultHref("/vault", selected.vault)}&tab=permissions`} onClick={() => setInspectId(null)}>
                        Change limits
                      </Link>
                      <Link className="btn btn-danger btn-small" href={vaultHref("/revoke", selected.vault)} onClick={() => setInspectId(null)}>
                        Revoke
                      </Link>
                      <Link className="text-link small" href={vaultHref("/withdraw", selected.vault)} onClick={() => setInspectId(null)}>
                        Withdraw
                      </Link>
                    </>
                  ) : selected ? (
                    <Link
                      className="game-btn game-btn-gold game-btn-sm"
                      href={
                        inspectedStrategy.id === "custom"
                          ? `${vaultHref("/permissions", selected.vault)}&operator=custom`
                          : vaultHref("/permissions", selected.vault)
                      }
                      onClick={() => setInspectId(null)}
                    >
                      {inspectedStrategy.id === "custom" ? "Connect your own operator" : `Hire ${inspectedStrategy.name}`}
                    </Link>
                  ) : (
                    <button type="button" className="game-btn game-btn-gold game-btn-sm" onClick={() => { setInspectId(null); onConnect(); }}>
                      Connect wallet first
                    </button>
                  )}
                </div>
              </article>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

/** Pure CSS + SVG subtle animated cues per Farmhand state; freezes cleanly under reduced motion. */
function CharacterMotionAura({ status }: { status: FarmhandLiveStatusCode }) {
  if (status === "working") {
    return (
      <svg className="fh-aura fh-aura-breeze" viewBox="0 0 120 44" aria-hidden="true">
        <path className="fh-breeze-1" d="M16 28 C34 16, 56 16, 74 24" fill="none" stroke="#4f8c4d" strokeWidth="2.5" strokeLinecap="round" />
        <path className="fh-breeze-2" d="M44 14 C62 6, 84 8, 102 18" fill="none" stroke="#c89428" strokeWidth="2" strokeLinecap="round" />
        <circle className="fh-leaf-dot" cx="84" cy="14" r="3.2" fill="#5e9e4c" />
      </svg>
    );
  }
  if (status === "resting" || status === "not-running") {
    return (
      <svg className="fh-aura fh-aura-sleep" viewBox="0 0 80 56" aria-hidden="true">
        <text className="fh-sleep-z fh-sleep-z1" x="22" y="42" fill="#4f6d52" fontSize="13" fontWeight="700">z</text>
        <text className="fh-sleep-z fh-sleep-z2" x="40" y="29" fill="#5e7e61" fontSize="15" fontWeight="700">z</text>
        <text className="fh-sleep-z fh-sleep-z3" x="56" y="16" fill="#6f8d72" fontSize="17" fontWeight="700">z</text>
      </svg>
    );
  }
  if (status === "waiting-window") {
    return (
      <svg className="fh-aura fh-aura-clock" viewBox="0 0 44 44" aria-hidden="true">
        <circle cx="22" cy="22" r="16" fill="#fffaf0" stroke="#c28b22" strokeWidth="2.5" />
        <line x1="22" y1="22" x2="22" y2="12" stroke="#1f3b28" strokeWidth="2.5" strokeLinecap="round" />
        <line className="fh-clock-hand" x1="22" y1="22" x2="31" y2="22" stroke="#c28b22" strokeWidth="2.2" strokeLinecap="round" />
      </svg>
    );
  }
  if (status === "blocked-price") {
    return (
      <svg className="fh-aura fh-aura-shield" viewBox="0 0 60 60" aria-hidden="true">
        <circle className="fh-shield-ring" cx="30" cy="30" r="22" fill="none" stroke="#c8811c" strokeWidth="2.5" strokeDasharray="6 4" />
        <path d="M30 14 L42 20 V31 C42 39 36.5 45 30 48 C23.5 45 18 39 18 31 V20 Z" fill="#fef3d8" stroke="#9e5a10" strokeWidth="2.2" />
      </svg>
    );
  }
  if (status === "parked") {
    return (
      <svg className="fh-aura fh-aura-parked" viewBox="0 0 44 44" aria-hidden="true">
        <circle cx="22" cy="22" r="15" fill="#fdebe6" stroke="#a63c2c" strokeWidth="2.4" />
        <rect x="16" y="15" width="4" height="14" rx="1.5" fill="#a63c2c" />
        <rect x="24" y="15" width="4" height="14" rx="1.5" fill="#a63c2c" />
      </svg>
    );
  }
  return null;
}

/** Farm infrastructure Price Guard without the scarecrow; expands to show real live Chainlink token specs. */
function ExplorePriceGuard({
  mode,
  config,
  state,
  guard,
  open,
  onToggle,
}: {
  mode: ExploreVariant;
  config: ChainConfig;
  state?: VaultState;
  guard: ReturnType<typeof priceGuardStats>;
  open: boolean;
  onToggle: () => void;
}) {
  const hasUnprotected = guard.unprotected.length > 0;
  const spreadLabel = guard.maxSpread > 0 ? `${(guard.maxSpread / 100).toFixed(2)}%` : "2.00% default";
  const ageLabel = guard.maxAge > 0 ? formatDuration(guard.maxAge) : "25h default";

  return (
    <div className={`explore-pg explore-pg-${mode.toLowerCase()} ${hasUnprotected ? "is-warn" : ""}`}>
      {mode === "A" ? (
        <button type="button" className="explore-pg-scale-btn" onClick={onToggle} aria-expanded={open}>
          <span className="pg-scale-wrap">
            <SpotArt asset={art.priceGuardScale} className="pg-scale-art" />
          </span>
          <span className="explore-pg-copy">
            <span className="barn-kicker">BARN FAIR-PRICE SCALE · ON-CHAIN</span>
            <strong>
              {hasUnprotected
                ? `Price check off on ${guard.unprotected.length} ${guard.unprotected.length === 1 ? "token" : "tokens"}`
                : `Chainlink fair-price floor active · max spread ${spreadLabel}`}
            </strong>
            <small>
              Built into your vault contract. Every swap is weighed against Chainlink feeds, max feed age {ageLabel}.
            </small>
          </span>
          <span className="explore-pg-toggle">{open ? "Hide specs" : "Inspect feeds"}</span>
        </button>
      ) : mode === "B" ? (
        <button type="button" className="explore-pg-gate-btn" onClick={onToggle} aria-expanded={open}>
          <span className="explore-wax-seal" aria-hidden="true">
            <Icon name="shield" />
          </span>
          <span className="explore-pg-copy">
            <span className="barn-kicker">VAULT FAIR-PRICE GATE · WAX SEAL</span>
            <strong>{hasUnprotected ? "Oracle check disabled on a token" : `Fair price checked on-chain · ${spreadLabel} floor`}</strong>
            <small>Every trade passes through this gate before your vault releases tokens.</small>
          </span>
          <span className="explore-pg-toggle">{open ? "Close" : "Live numbers"}</span>
        </button>
      ) : (
        <button type="button" className="explore-pg-stamp-btn" onClick={onToggle} aria-expanded={open}>
          <Icon name="shield" />
          <strong>Fair-price stamp:</strong>
          <span>
            {hasUnprotected
              ? `Oracle off on ${guard.unprotected.map((t) => t.symbol).join(", ")}`
              : `Chainlink floor · ${spreadLabel} max spread · ${ageLabel} max age`}
          </span>
          <span className="explore-pg-toggle">{open ? "Hide" : "Feeds"}</span>
        </button>
      )}

      {open && (
        <div className="explore-pg-drawer">
          {!state || guard.allowed.length === 0 ? (
            <p className="small muted">
              No tokens are whitelisted on this vault yet. Default spread is 100 bps per token, or 2.00% combined across a pair.
            </p>
          ) : (
            <table className="explore-pg-table">
              <thead>
                <tr>
                  <th>Token</th>
                  <th>Check</th>
                  <th>Chainlink feed</th>
                  <th>Max spread</th>
                  <th>Max age</th>
                </tr>
              </thead>
              <tbody>
                {guard.allowed.map((t) => (
                  <tr key={t.address}>
                    <td><strong>{t.symbol}</strong></td>
                    <td>
                      <Status
                        label={t.config.oracleCheckDisabled ? "Off" : "Protected"}
                        kind={t.config.oracleCheckDisabled ? "danger" : "success"}
                      />
                    </td>
                    <td className="mono small">
                      {t.config.oracleCheckDisabled ? "-" : findFeed(config, t.config.feed)?.description ?? shortAddress(t.config.feed)}
                    </td>
                    <td>{(t.config.maxSpreadBps / 100).toFixed(2)}%</td>
                    <td>{formatDuration(t.config.maxStaleness)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
}

/** Disconnected / empty-vault welcome comparisons across Direction A, B, and C. */
function ExploreWelcome({
  mode,
  config,
  account,
  liveChains,
  activeCallout,
  onSelectCallout,
  displayedStatusKind,
  displayedMeta,
  onInspect,
  onConnect,
  onPlant,
  onSwitchLive,
}: {
  mode: ExploreVariant;
  config: ChainConfig;
  account?: Address;
  liveChains: readonly ChainConfig[];
  activeCallout: string;
  onSelectCallout: (id: string) => void;
  displayedStatusKind: FarmhandLiveStatusCode;
  displayedMeta: { label: string; kind: FarmhandLiveStatus["kind"]; pose: "active" | "resting" };
  onInspect: (id: StrategyProfile["id"]) => void;
  onConnect: () => void;
  onPlant: () => void;
  onSwitchLive: (chain: ChainConfig) => void;
}) {
  const hasFactory = Boolean(config.factory);
  const currentPin = WORLD_CALLOUTS.find((c) => c.id === activeCallout) ?? WORLD_CALLOUTS[0];

  const primaryCta = !hasFactory ? (
    liveChains.map((chain, idx) => (
      <button
        key={chain.id}
        type="button"
        className={`game-btn ${idx === 0 ? "game-btn-gold game-btn-hero" : "game-btn-wood"}`}
        onClick={() => onSwitchLive(chain)}
      >
        <Icon name="sprout" /> Switch to {chain.name}
      </button>
    ))
  ) : !account ? (
    <button type="button" className="game-btn game-btn-gold game-btn-hero" onClick={onConnect}>
      <Icon name="wallet" /> Connect wallet to start
    </button>
  ) : (
    <button type="button" className="game-btn game-btn-gold game-btn-hero" onClick={onPlant}>
      <Icon name="sprout" /> Create your first vault
    </button>
  );

  if (mode === "B") {
    return (
      <section className="explore-callouts-hero" aria-labelledby="explore-welcome-b">
        <div className="explore-callouts-head">
          <span className="barn-kicker">WELCOME COPY DIRECTION 2 · INTERACTIVE WORLD CALLOUTS</span>
          <h1 id="explore-welcome-b">Your vault. Your Farmhands. Your rules.</h1>
          <p className="muted">Tap any marker in the yard to see how each part works on-chain.</p>
        </div>

        <div className="explore-callout-board">
          <div className="explore-callout-scene">
            {WORLD_CALLOUTS.map((pin) => {
              const selected = pin.id === currentPin.id;
              return (
                <button
                  key={pin.id}
                  type="button"
                  className={`explore-callout-pin ${pin.positionClass} ${selected ? "is-selected" : ""}`}
                  aria-pressed={selected}
                  onMouseEnter={() => onSelectCallout(pin.id)}
                  onFocus={() => onSelectCallout(pin.id)}
                  onClick={() => onSelectCallout(pin.id)}
                >
                  <SpotArt asset={pin.art} className="explore-callout-pin-art" />
                  <span className="explore-callout-pin-tag">{pin.label}</span>
                </button>
              );
            })}
          </div>

          <div className="explore-callout-readout" role="region" aria-live="polite">
            <span className="barn-kicker">{currentPin.kicker}</span>
            <h2>{currentPin.label}</h2>
            <p>{currentPin.summary}</p>
            <div className="meadow-primary-actions">{primaryCta}</div>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="explore-welcome-a" aria-labelledby="explore-welcome-a">
      <div className="explore-welcome-stage">
        <button
          type="button"
          className={`explore-char-stage fh-anim-${displayedStatusKind}`}
          onClick={() => onInspect("weathervane")}
        >
          <CharacterMotionAura status={displayedStatusKind} />
          <span className="explore-char-sprite-wrap">
            <SpotArt asset={strategyArt("weathervane", displayedMeta.pose === "active")} className="explore-char-sprite explore-char-main" />
          </span>
          <span className="explore-char-plate">
            <strong>Weathervane</strong>
            <Status label={displayedMeta.label} kind={displayedMeta.kind} />
          </span>
        </button>

        <div className="meadow-signpost explore-welcome-signpost">
          <span className="barn-kicker">
            {mode === "A" ? "WELCOME COPY DIRECTION 1 · RECOMMENDED · THREE BEATS" : "DIRECTION C · COMPACT CARD + INLINE STAMP"}
          </span>
          <h1 id="explore-welcome-a">Start your frog farm.</h1>
          <p className="meadow-signpost-lead">Your own vault. Your Farmhands. Your limits.</p>

          <ol className="home-beats-strip" aria-label="How Frog Farm works">
            <li className="home-beat-card">
              <SpotArt asset={art.vaultBarnChest} className="home-beat-art" />
              <div className="home-beat-copy">
                <strong><span className="home-beat-num">1</span> Your vault</strong>
                <span>Only your wallet can withdraw.</span>
              </div>
            </li>
            <li className="home-beat-card">
              <SpotArt asset={art.weathervane} className="home-beat-art" />
              <div className="home-beat-copy">
                <strong><span className="home-beat-num">2</span> Your Farmhands</strong>
                <span>Automated agents trade for you. Some use AI, some follow rules, or bring your own.</span>
              </div>
            </li>
            <li className="home-beat-card">
              <SpotArt asset={art.contractScrollSeal} className="home-beat-art" />
              <div className="home-beat-copy">
                <strong><span className="home-beat-num">3</span> Your rules</strong>
                <span>Caps, trade rates, and fair prices hold on-chain.</span>
              </div>
            </li>
          </ol>

          <div className="meadow-primary-actions">{primaryCta}</div>
        </div>

        <div className="explore-welcome-scale">
          <span className="pg-scale-wrap">
            <SpotArt asset={art.priceGuardScale} className="pg-scale-art" />
          </span>
          <span className="meadow-scarecrow-tag">
            <strong>Fair-Price Scale</strong>
            <small>Chainlink floor on-chain</small>
          </span>
        </div>
      </div>
    </section>
  );
}
