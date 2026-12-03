"use client";

import Link from "next/link";
import { useState } from "react";
import type { Address } from "viem";
import { art, farmhands, type ArtAsset } from "@/art/manifest";
import { SpotArt } from "@/components/SpotArt";
import { useFarm, useFarmVaults, vaultHref, type FarmVault } from "@/components/FarmContext";
import { fieldHasUnprotectedPermit, GrantPermit, permitHref } from "@/components/GrantPermit";
import { Icon } from "@/components/icons";
import { Avatar, ChainLabel, EmptyState, Notice, OwnerNote, PageHeading, Status, TokenPair } from "@/components/ui";
import { Skeleton } from "@/components/VaultGate";
import type { ActivityItem, VaultState } from "@/lib/chainReads";
import { activeGrants, FIELD_STATUS, fieldSceneStatus, fieldStatus, formatUsd, totalUsd } from "@/lib/fieldStatus";
import { shortAddress } from "@/lib/format";
import { errorMessage, useActivity, useFieldName, useVaultOrigin, useVaultStates } from "@/lib/hooks";
import { symbolOf, tokenMeta } from "@/lib/tokens";
import { describeActivity } from "@/lib/activityText";

const MAP_SLOTS = 4;

export function FarmMapScreen() {
  const { config, account, demo } = useFarm();
  const { list, owned } = useFarmVaults();
  const states = useVaultStates(config, list.map((v) => v.vault));
  const [view, setView] = useState<"map" | "list">("map");
  const [selectedVault, setSelectedVault] = useState<Address>();
  const selectedIndex = Math.max(0, list.findIndex((entry) => entry.vault === selectedVault));
  const selected = list[selectedIndex];

  const loaded = states.map((s) => s.data).filter((s): s is VaultState => Boolean(s));
  const values = loaded.map(totalUsd);
  const total = values.reduce((sum, v) => sum + (v.value ?? 0), 0);
  const priced = values.some((v) => v.value !== undefined);
  const permitted = loaded.filter((s) => fieldStatus(s) === "active").length;
  // The map art has four field slots: beyond four, or without a connected wallet, use the list.
  const forceList = list.length > MAP_SLOTS || !account;
  const mode = forceList ? "list" : view;

  return (
    <>
      <PageHeading
        eyebrow="The homestead"
        title="Good morning, farmer."
        description="Your fields. Your Farmhands. Your rules."
        actions={
          <Link className="btn btn-primary" href="/deploy">
            Create a vault
          </Link>
        }
      />
      {!account ? (
        <EmptyState
          eyebrow="Your farm"
          title="Connect to see your fields."
          description={`Fields come from the factory's VaultCreated events for the connected owner on ${config.name}.`}
          actions={
            <Link className="btn btn-primary" href="/connect">
              Connect wallet
            </Link>
          }
        />
      ) : (
        <div className="ws-dashboard">
          <div className="ws-stats">
            <div className="ws-stat">
              <span>Total vault value</span>
              <strong>{priced ? formatUsd(total) : "—"}</strong>
              <small>{demo ? "Demo balances" : "Chainlink USD estimate"} · {config.name}</small>
            </div>
            <div className="ws-stat">
              <span>Your fields</span>
              <strong>
                {list.length}
                <small> vaults</small>
              </strong>
              <small>Owned by {shortAddress(account)}</small>
            </div>
            <div className="ws-stat">
              <span>Permission health</span>
              <strong>
                {permitted}
                <small> permitted</small>
              </strong>
              <small>Fields with an active grant and enabled adapter</small>
            </div>
          </div>
          <section className="ws-map-section" aria-label="Your vault fields">
            <div className="ws-section-line">
              <div>
                <h2>Around the farm</h2>
                <p className="muted small">
                  {owned.data
                    ? `VaultCreated events, blocks ${owned.data.fromBlock}–${owned.data.toBlock}.`
                    : owned.isFetching
                      ? "Scanning the factory's VaultCreated events…"
                      : "Select a field to inspect its vault."}
                </p>
              </div>
              <div className="ws-segment" role="group" aria-label="Farm view">
                {(["map", "list"] as const).map((v) => (
                  <button
                    key={v}
                    type="button"
                    className={`ws-segment-btn ${mode === v ? "is-active" : ""}`}
                    aria-pressed={mode === v}
                    disabled={forceList && v === "map"}
                    title={forceList && v === "map" ? "The map has four field slots" : undefined}
                    onClick={() => setView(v)}
                  >
                    {v === "map" ? "Map" : "List"}
                  </button>
                ))}
              </div>
            </div>
            {owned.error && <Notice kind="warning">Vault scan failed: {errorMessage(owned.error)}</Notice>}
            {!config.factory && !demo && <Notice kind="warning">No factory is configured for {config.name}. Set it in the environment (see .env.example).</Notice>}
            {list.length === 0 ? owned.isFetching ? (
              <Skeleton label="Scanning the farm for vaults" />
            ) : (
              <EmptyState
                eyebrow="A field of your own"
                title="Your first field starts here."
                description="A vault holds your funds. You choose which Farmhand can request which actions."
                actions={
                  <Link className="btn btn-primary" href="/deploy">
                    Create a vault
                  </Link>
                }
              />
            ) : mode === "list" ? (
              <div className="ws-board-list">
                {list.map((v, i) => (
                  <FieldCard key={v.vault} entry={v} state={states[i]?.data} error={states[i]?.error} compact />
                ))}
              </div>
            ) : selected && (
              <>
                <div className="farm-scene" role="group" aria-label="Farm map">
                  <SpotArt asset={art.farmMap} className="farm-scene-land" />
                  <div className="farm-plots">
                    {list.map((entry, i) => (
                      <FieldPlot
                        key={entry.vault}
                        entry={entry}
                        state={states[i]?.data}
                        error={states[i]?.error}
                        selected={i === selectedIndex}
                        onSelect={() => setSelectedVault(entry.vault)}
                      />
                    ))}
                  </div>
                </div>
                <div id="selected-field" className="farm-selected" role="region" aria-label="Selected field">
                  <FieldCard key={selected.vault} entry={selected} state={states[selectedIndex]?.data} error={states[selectedIndex]?.error} />
                </div>
              </>
            )}
          </section>
          <aside className="ws-dashboard-aside">
            <Noticeboard entries={list} states={loaded} />
            <Journal vault={list[0]?.vault} />
            <OwnerNote />
          </aside>
        </div>
      )}
    </>
  );
}

function useFieldDisplay(entry: FarmVault, state: VaultState | undefined, error: unknown) {
  const { config } = useFarm();
  const [name] = useFieldName(config.id, entry.vault);
  const origin = useVaultOrigin(config, entry.vault, entry.source === "factory");
  const unverified = origin.data?.status === "unverified";
  const status = state ? fieldSceneStatus(state) : undefined;
  const scene = unverified ? "unverified" : status ?? (error ? "unreadable" : "loading");
  const info = {
    ...FIELD_STATUS,
    "rate-limited": { label: "Rate-limited", kind: "warning" },
    unverified: { label: "Unverified", kind: "danger" },
    unreadable: { label: "Unreadable", kind: "danger" },
    loading: { label: "Loading", kind: "neutral" },
  } as const;
  return { config, name, unverified, verified: origin.data?.status === "verified", status, scene, info: info[scene] };
}

function FieldPlot({ entry, state, error, selected, onSelect }: {
  entry: FarmVault; state?: VaultState; error: unknown; selected: boolean; onSelect: () => void;
}) {
  const { config, name, scene, info, verified } = useFieldDisplay(entry, state, error);
  const worker = config.farmhand === "hash" ? art.hashAtWork : art.blueChipAtWork;
  const unprotected = verified && state && fieldHasUnprotectedPermit(state);
  const plotArt: Record<typeof scene, ArtAsset> = {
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
      className="farm-plot"
      data-scene={scene}
      aria-pressed={selected}
      aria-controls="selected-field"
      onClick={onSelect}
    >
      <SpotArt asset={plotArt[scene]} className="farm-plot-art" />
      {scene === "active" && <Icon name="sprout" className="farm-plot-sprout" />}
      {scene === "rate-limited" && <Icon name="clock" className="farm-plot-clock" />}
      <span className="farm-plot-sign">
        <strong>{name}</strong>
        <span className="farm-plot-status">{info.label}</span>
        {unprotected && <span className="field-plot-unprotected">Unprotected</span>}
      </span>
    </button>
  );
}

function FieldCard({ entry, state, error, compact }: { entry: FarmVault; state?: VaultState; error: unknown; compact?: boolean }) {
  const { config, name, unverified, verified, status, scene, info } = useFieldDisplay(entry, state, error);
  const usd = state ? totalUsd(state) : undefined;
  const active = state ? activeGrants(state) : [];
  const unprotected = verified && state && fieldHasUnprotectedPermit(state);
  const operators = state ? [...new Set(state.grants.map((g) => g.operator))] : [];
  const pair = active[0] ?? state?.grants[0];
  const note = unverified
    ? "Not created by the configured factory. Owner actions are off."
    : !state
      ? error
        ? `Unreadable vault: ${errorMessage(error)}`
        : "Reading the vault…"
      : status === "active" && pair
        ? `Tending the ${symbolOf(state, pair.tokenIn, config)} / ${symbolOf(state, pair.tokenOut, config)} rows`
        : status === "rate-limited"
          ? "The rate-limit windows for enabled grants are used up."
          : status === "unassigned"
          ? "No Farmhand assigned · no operator grants"
          : status === "paused"
            ? "Adapter disabled · owner approval required"
            : status === "revoked"
              ? "Operator access has been revoked"
              : "Grant expired · owner action needed";

  return (
    <article className={`ws-field ws-field-${scene}`}>
      <div className="ws-field-top">
        <ChainLabel name={config.name} testnet={config.testnet} />
        <div className="read-permit-badges">
          <Status {...info} />
          {unprotected && <Status label="Unprotected" kind="danger" />}
        </div>
      </div>
      <Link className="ws-field-name" href={vaultHref("/vault", entry.vault)}>
        {name}
      </Link>
      <div className="ws-field-balance">
        {usd?.value !== undefined ? formatUsd(usd.value) : state ? tokenSummary(state) : "—"}
        <span>{usd?.value !== undefined ? (usd.partial ? "Partial Chainlink USD estimate" : "Chainlink USD estimate") : "Vault balances"}</span>
      </div>
      <div className="ws-worker">
        {operators.length === 0 ? (
          <span className="ws-worker-empty">
            <Icon name="plus" />
          </span>
        ) : (
          <Avatar farmhand={config.farmhand} size="sm" status={info} />
        )}
        <div>
          <strong>{operators.length === 0 ? "No Farmhand yet" : farmhands[config.farmhand].name}</strong>
          <span>{operators.length === 0 ? "Choose a strategy template" : `Operator ${operators.map((o) => shortAddress(o)).join(", ")}`}</span>
        </div>
      </div>
      <p className="ws-field-note">{note}</p>
      {verified && state && active.length > 0 && (
        <details className="field-permits" aria-label="Active work permits" open={!compact}>
          <summary>Work permits ({active.length})</summary>
          <ul className="field-permit-list">
            {active.map((grant) => (
              <li key={grant.id.toString()}>
                <div className="field-permit-heading">
                  <Link className="read-permit-id text-link" href={permitHref(entry.vault, grant.id)}>
                    <Icon name="permit" /> Grant #{grant.id.toString()}
                  </Link>
                  <TokenPair from={symbolOf(state, grant.tokenIn, config)} to={symbolOf(state, grant.tokenOut, config)} size="sm" />
                </div>
                <GrantPermit grant={grant} state={state} config={config} />
                <div className="read-permit-actions">
                  <Link className="btn btn-secondary btn-small" href={permitHref(entry.vault, grant.id, "change")}>Change limits</Link>
                  <Link className="btn btn-danger btn-small" href={permitHref(entry.vault, grant.id, "pause")}>Pause</Link>
                  <Link className="text-link" href={permitHref(entry.vault, grant.id, "activity")}>See activity</Link>
                </div>
              </li>
            ))}
          </ul>
        </details>
      )}
      <div className="ws-field-links">
        <Link className="btn btn-small btn-primary" href={vaultHref("/vault", entry.vault)}>
          Inspect vault
        </Link>
        {verified && (
          <Link className="btn btn-small btn-secondary" href={vaultHref("/permissions", entry.vault)}>
            {status === "unassigned" ? "Hire a Farmhand" : "New work permit"}
          </Link>
        )}
      </div>
    </article>
  );
}

function tokenSummary(state: VaultState): string {
  const held = state.tokens.filter((t) => t.balance !== undefined && t.balance > 0n && t.decimals !== undefined);
  if (held.length === 0) return "Empty";
  return held
    .slice(0, 2)
    .map((t) => `${(Number(t.balance) / 10 ** t.decimals!).toLocaleString("en-US", { maximumFractionDigits: 4 })} ${t.symbol}`)
    .join(" · ");
}

function Noticeboard({ entries, states }: { entries: FarmVault[]; states: VaultState[] }) {
  const items = states
    .map((s) => ({ s, status: fieldStatus(s) }))
    .filter(({ status }) => status !== "active")
    .slice(0, 3);
  const local = entries.filter((e) => e.source === "local").length;
  return (
    <section className="card ws-bulletin">
      <div className="eyebrow">THE NOTICEBOARD</div>
      <h3>{items.length || local ? "A little attention here." : "Fences in good order."}</h3>
      {items.map(({ s, status }) => (
        <NoticeItem key={s.address} vault={s.address} status={status} />
      ))}
      {local > 0 && (
        <div className="ws-notice-item">
          <Status label="Added by address" kind="info" />
          <strong>{local} field(s) added in this browser.</strong>
          <p>Each one is checked against the factory&apos;s VaultCreated events before owner actions appear.</p>
        </div>
      )}
      {items.length === 0 && local === 0 && (
        <div className="ws-notice-item">
          <Status label="All set" kind="success" />
          <strong>Your fields are ready.</strong>
          <p>No revoked or expired grants need attention. Every execution still has to pass the vault&apos;s checks.</p>
          <Link className="text-link" href="/activity">
            Read the farm journal
          </Link>
        </div>
      )}
    </section>
  );
}

function NoticeItem({ vault, status }: { vault: Address; status: ReturnType<typeof fieldStatus> }) {
  const { config } = useFarm();
  const [name] = useFieldName(config.id, vault);
  const copy = {
    unassigned: [`${name} is ready for a Farmhand.`, "No operator grants have been issued for this vault.", "/configure", "Give a Farmhand a job"],
    revoked: [`${name} is in your hands.`, "Its funds remain in your vault. Every grant is revoked.", "/vault", "Inspect the field"],
    expired: [`${name} needs a new grant.`, "The Farmhand cannot execute with an expired grant.", "/permissions", "Review permissions"],
    paused: [`${name} has its tools put away.`, "Enable the adapter before these grants can execute.", "/adapters", "Review adapters"],
    active: ["", "", "/vault", ""],
  }[status];
  return (
    <div className="ws-notice-item">
      <Status {...FIELD_STATUS[status]} />
      <strong>{copy[0]}</strong>
      <p>{copy[1]}</p>
      <Link className="text-link" href={vaultHref(copy[2], vault)}>
        {copy[3]}
      </Link>
    </div>
  );
}

function Journal({ vault }: { vault?: Address }) {
  const { config } = useFarm();
  const activity = useActivity(config, vault);
  const latest: ActivityItem[] = activity.data?.items.slice(0, 2) ?? [];
  return (
    <section className="card ws-journal">
      <div className="eyebrow">FRESH FROM THE FIELD</div>
      <h3>The latest activity</h3>
      {latest.length === 0 && <p className="small muted">{activity.isFetching ? "Reading events…" : "No events in the scanned range yet."}</p>}
      {latest.map((a, i) => {
        const text = describeActivity(a, (t) => tokenMeta(undefined, t, config));
        return (
          <div key={i} className="ws-journal-item">
            <span className="ws-journal-icon">
              <Icon name={a.kind === "Executed" ? "check" : "shield"} />
            </span>
            <div>
              <strong>{text.title}</strong>
              <small>{text.summary}</small>
              <span>Block {a.blockNumber?.toString() ?? "pending"}</span>
            </div>
          </div>
        );
      })}
      <Link className="text-link" href={vaultHref("/activity", vault)}>
        Open the farm journal
      </Link>
    </section>
  );
}
