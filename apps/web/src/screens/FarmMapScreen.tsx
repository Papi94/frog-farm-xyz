"use client";

import Link from "next/link";
import { useState } from "react";
import type { Address } from "viem";
import { useFarm, useFarmVaults, vaultHref, type FarmVault } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { Avatar, ChainLabel, EmptyState, Notice, OwnerNote, PageHeading, Status, formatUtcShort, relative } from "@/components/ui";
import type { ActivityItem, VaultState } from "@/lib/chainReads";
import { activeGrants, FIELD_STATUS, fieldStatus, formatUsd, totalUsd } from "@/lib/fieldStatus";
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
        <>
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
          <div className="ws-dashboard">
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
              {list.length === 0 && !owned.isFetching ? (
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
              ) : (
                <div className={`ws-farm-board ${mode === "list" ? "ws-board-list" : ""}`}>
                  <div className="ws-field-grid">
                    {list.map((v, i) => (
                      <FieldCard key={v.vault} entry={v} state={states[i]?.data} error={states[i]?.error} />
                    ))}
                  </div>
                  <div className="ws-map-caption">
                    FARM MAP / {config.name.toUpperCase()} · {demo ? "DEMO SNAPSHOT" : "LIVE"}
                  </div>
                </div>
              )}
            </section>
            <aside className="ws-dashboard-aside">
              <Noticeboard entries={list} states={loaded} />
              <Journal vault={list[0]?.vault} />
              <OwnerNote />
            </aside>
          </div>
        </>
      )}
    </>
  );
}

function FieldCard({ entry, state, error }: { entry: FarmVault; state?: VaultState; error: unknown }) {
  const { config } = useFarm();
  const [name] = useFieldName(config.id, entry.vault);
  const origin = useVaultOrigin(config, entry.vault, entry.source === "factory");
  const unverified = origin.data?.status === "unverified";
  const status = state ? fieldStatus(state) : undefined;
  const info = unverified ? { label: "Unverified", kind: "danger" as const } : status ? FIELD_STATUS[status] : { label: "Loading", kind: "neutral" as const };
  const usd = state ? totalUsd(state) : undefined;
  const active = state ? activeGrants(state) : [];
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
        : status === "unassigned"
          ? "No Farmhand assigned · no operator grants"
          : status === "paused"
            ? "Adapter disabled · owner approval required"
            : status === "revoked"
              ? "Operator access has been revoked"
              : "Grant expired · owner action needed";

  return (
    <article className={`ws-field ws-field-${status === "revoked" || unverified ? "revoked" : status === "expired" ? "expired" : "active"}`}>
      <div className="ws-field-top">
        <ChainLabel name={config.name} testnet={config.testnet} />
        <Status {...info} />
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
          <strong>{operators.length === 0 ? "No Farmhand yet" : config.farmhand === "hash" ? "Hash" : "Blue Chip"}</strong>
          <span>{operators.length === 0 ? "Choose a strategy template" : `Operator ${operators.map((o) => shortAddress(o)).join(", ")}`}</span>
        </div>
      </div>
      {state && active.length > 0 && (
        <ul className="ff-field-exec" aria-label="Executions remaining per active grant">
          {active.map((g) => (
            <li key={g.id.toString()}>
              <span className="mono">
                #{g.id.toString()} {symbolOf(state, g.tokenIn, config)}→{symbolOf(state, g.tokenOut, config)}
              </span>
              <strong>
                {g.remaining.toString()} of {g.maxExecutionsPerWindow} left
              </strong>
              <span>{g.windowResetsAt > 0n ? `resets ${formatUtcShort(g.windowResetsAt).slice(11)} (${relative(g.windowResetsAt, state.nowSeconds)})` : "no window open"}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="ws-field-note">{note}</p>
      <div className="ws-field-links">
        <Link className="btn btn-small btn-primary" href={vaultHref("/vault", entry.vault)}>
          Inspect vault
        </Link>
        <Link className="btn btn-small btn-secondary" href={vaultHref("/permissions", entry.vault)}>
          Permissions
        </Link>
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
