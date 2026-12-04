"use client";

import Link from "next/link";
import { useRef, useState, type KeyboardEvent } from "react";
import type { Address } from "viem";
import { art, farmhands, type ArtAsset } from "@/art/manifest";
import { SpotArt } from "@/components/SpotArt";
import { useFarm, useFarmVaults, vaultHref, type FarmVault } from "@/components/FarmContext";
import { grantStatusInfo } from "@/components/GrantCard";
import { fieldHasUnprotectedPermit, GrantPermit, permitHref } from "@/components/GrantPermit";
import { Icon } from "@/components/icons";
import { PermitStamp } from "@/components/PermitStamp";
import { Avatar, ChainLabel, EmptyState, Notice, OwnerNote, Status, TokenPair } from "@/components/ui";
import { FieldLoading, ReadError, Skeleton } from "@/components/VaultGate";
import type { ActivityItem, GrantView, VaultState } from "@/lib/chainReads";
import type { ChainConfig } from "@/config/chains";
import { activeGrants, FIELD_STATUS, fieldSceneStatus, fieldStatus, formatUsd, inspectorPermits, mapPlotIndices, totalUsd } from "@/lib/fieldStatus";
import { shortAddress } from "@/lib/format";
import { errorMessage, useActivity, useFieldName, useVaultOrigin, useVaultStates } from "@/lib/hooks";
import { symbolOf, tokenMeta, vaultBalanceSummary } from "@/lib/tokens";
import { describeActivity } from "@/lib/activityText";

export function FarmMapScreen() {
  const { config, account } = useFarm();
  const { list, owned, checkingRemembered } = useFarmVaults();
  const states = useVaultStates(config, list.map((entry) => entry.vault));
  const [view, setView] = useState<"map" | "list">("map");
  const [selectedVault, setSelectedVault] = useState<Address>();
  const listButton = useRef<HTMLButtonElement>(null);
  const plotIndices = mapPlotIndices(states.map((result) => result.data));
  const selectedIndex = plotIndices.find((index) => list[index]?.vault === selectedVault) ?? plotIndices[0];
  const selected = selectedIndex === undefined ? undefined : list[selectedIndex];

  const loaded = states.flatMap(({ data }) => data ? [data] : []);
  const values = loaded.map(totalUsd);
  const total = values.reduce((sum, value) => sum + (value.value ?? 0), 0);
  const statusPending = owned.isFetching || checkingRemembered || states.some((result) => result.isPending);
  const complete = owned.isSuccess && !checkingRemembered && states.every((result) => result.isSuccess);
  const partial = owned.data?.partial === true;
  const priced = !partial && complete && values.length > 0 && values.every((value) => value.value !== undefined && !value.partial);
  const permitted = loaded.filter((state) => fieldStatus(state) === "active").length;

  const openList = () => {
    setView("list");
    listButton.current?.focus();
  };

  if (!account) {
    return (
      <>
        <h1>Farm map</h1>
        <EmptyState
          eyebrow="Your farm"
          title="Connect to see your fields."
          description={`Fields come from the factory's VaultCreated events for the connected owner on ${config.name}.`}
          actions={<Link className="btn btn-primary" href="/connect">Connect wallet</Link>}
        />
      </>
    );
  }

  return (
    <>
      <div className="farm-overview">
        <dl className="farm-overview-metrics">
          <div>
            <dt>Total vault value</dt>
            <dd>{priced ? formatUsd(total) : "—"}</dd>
          </div>
          <div>
            <dt>Vaults found</dt>
            <dd>{owned.isSuccess && !checkingRemembered ? list.length : "—"}</dd>
          </div>
          <div>
            <dt title="Fields with an active grant and enabled adapter">Permitted fields</dt>
            <dd>{complete && !partial ? permitted : "—"}</dd>
          </div>
        </dl>
        {list.length > 0 && <Link className="btn btn-secondary" href="/deploy">Create a vault</Link>}
      </div>
      {owned.error && <ReadError title="Vault scan failed" retrying={owned.isFetching} onRetry={() => void owned.refetch()}>{errorMessage(owned.error)}</ReadError>}
      {partial && owned.data && <Notice>Farm discovery covered blocks {owned.data.fromBlock.toString()} to {owned.data.toBlock.toString()}. Older farms may be missing.</Notice>}

      <div className="farm-workspace" data-view={view}>
        <section className="farm-map-pane" aria-labelledby="farm-map-title">
          <header className="farm-workspace-rail">
            <h1 id="farm-map-title">Farm map</h1>
            <div className="ws-segment" role="group" aria-label="Farm view">
              {(["map", "list"] as const).map((mode) => (
                <button
                  key={mode}
                  ref={mode === "list" ? listButton : undefined}
                  type="button"
                  className={`ws-segment-btn ${view === mode ? "is-active" : ""}`}
                  aria-pressed={view === mode}
                  onClick={() => setView(mode)}
                >
                  {mode === "map" ? "Map" : "List"}
                </button>
              ))}
            </div>
          </header>
          {list.length === 0 ? owned.isFetching || checkingRemembered ? (
            !owned.error && <Skeleton label="Scanning the farm for vaults" />
          ) : !owned.error && (
            <EmptyState
              title={partial ? "No farms found in the scanned blocks" : "Plant your first farm"}
              description="A vault holds your funds. You choose which Farmhand can request which actions."
              actions={<Link className="btn btn-primary" href="/deploy">{partial ? "Create a vault" : "Plant your first farm"}</Link>}
            />
          ) : view === "list" ? (
            <div className="ws-board-list">
              {list.map((entry, index) => (
                <FieldCard key={entry.vault} entry={entry} state={states[index]?.data} error={states[index]?.error} retrying={states[index]?.isFetching} onRetry={() => void states[index]?.refetch()} compact />
              ))}
            </div>
          ) : (
            <>
              <div className="farm-scene" role="group" aria-label="Farm map">
                <SpotArt asset={art.farmAtlas} className="farm-scene-land" />
                <div className="farm-plots" onKeyDown={focusAdjacentPlot}>
                  {plotIndices.map((index) => {
                    const entry = list[index];
                    return (
                      <FieldPlot
                        key={entry.vault}
                        entry={entry}
                        state={states[index]?.data}
                        error={states[index]?.error}
                        selected={index === selectedIndex}
                        onSelect={() => setSelectedVault(entry.vault)}
                      />
                    );
                  })}
                </div>
              </div>
              {list.length > plotIndices.length && (
                <div className="farm-map-more">
                  <button type="button" className="farm-more-fields" onClick={openList}>
                    +{list.length - plotIndices.length} more fields
                  </button>
                </div>
              )}
            </>
          )}
        </section>
        {view === "map" && selected && selectedIndex !== undefined && (
          <section id="selected-field" className="farm-selected" aria-label="Selected field">
            <FieldInspector entry={selected} state={states[selectedIndex]?.data} error={states[selectedIndex]?.error} retrying={states[selectedIndex]?.isFetching} onRetry={() => void states[selectedIndex]?.refetch()} />
          </section>
        )}
      </div>
      {list.length > 0 && (
        <aside className="farm-overview-notes" aria-label="Notices and activity">
          <Noticeboard entries={list} states={loaded} complete={complete && !partial} partial={partial} pending={statusPending} />
          <Journal vault={selected?.vault} />
          <OwnerNote />
        </aside>
      )}
    </>
  );
}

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
  const info = {
    ...FIELD_STATUS,
    "rate-limited": { label: "Rate-limited", kind: "warning" },
    unverified: { label: "Unverified", kind: "danger" },
    unreadable: { label: "Unreadable", kind: "danger" },
    loading: { label: "Loading", kind: "neutral" },
  } as const;
  return { config, name, origin, unverified, verified: origin.data?.status === "verified", status, scene, info: info[scene] };
}

function FieldPlot({ entry, state, error, selected, onSelect }: {
  entry: FarmVault; state?: VaultState; error: unknown; selected: boolean; onSelect: () => void;
}) {
  const { config, name, scene, info, verified } = useFieldDisplay(entry, state, error);
  const unprotected = verified && state && fieldHasUnprotectedPermit(state);
  const plotArt: Record<typeof scene, ArtAsset> = {
    active: art.seedSatchel,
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
      aria-label={`${name} on ${config.name}, ${info.label}`}
      aria-pressed={selected}
      aria-controls="selected-field"
      onClick={onSelect}
    >
      <SpotArt asset={plotArt[scene]} className="farm-plot-art" />
      {scene === "active" && <Icon name="sprout" className="farm-plot-sprout" />}
      {scene === "rate-limited" && <Icon name="clock" className="farm-plot-clock" />}
      <span className="farm-plot-sign">
        <strong>{selected && <Icon name="clover" />} {name}</strong>
        <span className="farm-plot-status">{info.label}</span>
        {unprotected && <span className="field-plot-unprotected">Unprotected</span>}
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

function FieldInspector({ entry, state, error, retrying, onRetry }: FieldReadProps) {
  const { config, name, origin, verified, unverified, info } = useFieldDisplay(entry, state, error);
  const usd = state ? totalUsd(state) : undefined;
  const permits = verified && state ? inspectorPermits(state) : [];
  const permitCount = BigInt(permits.length) + (verified ? state?.omittedGrants ?? 0n : 0n);
  const [featured, ...otherPermits] = permits;
  const operators = state ? [...new Set(state.grants.map((grant) => grant.operator))] : [];
  const knownFarmhand = operators.some((operator) => operator.toLowerCase() === config.farmhandOperator?.toLowerCase());
  const vault = vaultHref("/vault", entry.vault);

  return (
    <>
      <header className="farm-workspace-rail farm-inspector-rail">
        <Icon name="clover" />
        <div className="farm-inspector-title" aria-live="polite" aria-atomic="true">
          <small>Selected · {config.name}</small>
          <h2>{name}</h2>
        </div>
        <Status {...info} />
      </header>
      <div className="farm-inspector-body">
        <div className="farm-inspector-balance">
          <strong>{usd?.value !== undefined ? formatUsd(usd.value) : state ? vaultBalanceSummary(state, config.chain.nativeCurrency) : "—"}</strong>
          <small>{usd?.value !== undefined ? (usd.partial ? "Partial Chainlink USD estimate" : "Chainlink USD estimate") : "Vault balances"}</small>
        </div>
        {verified && state ? (
          <>
            <div className="farm-inspector-identity">
              {knownFarmhand && <Avatar farmhand={config.farmhand} size="sm" />}
              <div>
                <strong>{knownFarmhand ? farmhands[config.farmhand].name : operators.length ? "Custom operator" : "No Farmhand yet"}</strong>
                {operators.length > 0 && <small>{knownFarmhand && "Not working yet · "}{operators.length > 1 ? `${operators.length} operators` : `Operator ${shortAddress(operators[0])}`}</small>}
              </div>
              {fieldHasUnprotectedPermit(state) && <Status label="Unprotected" kind="danger" />}
            </div>
            <div className="farm-inspector-actions">
              <Link className="btn btn-primary" href={vault}>Inspect vault <Icon name="arrow" /></Link>
              {permitCount > 1n && <Link className="text-link" href={`${vault}&tab=permissions`}>See all permits</Link>}
              {permitCount === 0n && <Link className="text-link" href={vaultHref("/permissions", entry.vault)}>Hire a Farmhand</Link>}
            </div>
            {featured && (
              <section key={entry.vault} className="farm-inspector-permits" aria-label="Work permits">
                <InspectorPermit grant={featured} state={state} config={config} />
                {otherPermits.length > 0 && (
                  <details className="farm-other-permits">
                    <summary>Other permits ({otherPermits.length})</summary>
                    {otherPermits.map((grant) => <InspectorPermit key={grant.id.toString()} grant={grant} state={state} config={config} />)}
                  </details>
                )}
                {state.omittedGrants > 0n && <p className="small muted">{state.omittedGrants.toString()} older permits can be looked up by ID from the vault.</p>}
              </section>
            )}
          </>
        ) : (
          <>
            {origin.error ? <ReadError title="Could not check the vault’s origin" retrying={origin.isFetching} onRetry={() => void origin.refetch()}>{errorMessage(origin.error)}</ReadError>
              : unverified ? <p className="small muted">Factory origin could not be verified. Owner actions are unavailable.</p>
              : error ? <ReadError title="Could not read the vault" retrying={retrying} onRetry={onRetry}>{errorMessage(error)}</ReadError>
              : <FieldLoading label="Checking the vault and its permits" />}
            <Link className="btn btn-primary" href={vault}>Inspect vault <Icon name="arrow" /></Link>
          </>
        )}
      </div>
    </>
  );
}

function InspectorPermit({ grant, state, config }: { grant: GrantView; state: VaultState; config: ChainConfig }) {
  const status = grantStatusInfo(grant, state.nowSeconds);
  return (
    <article className="farm-inspector-permit" aria-label={`Grant #${grant.id}`}>
      <div className="field-permit-heading">
        <Link className="read-permit-id text-link" href={permitHref(state.address, grant.id)}>
          <PermitStamp>Grant #{grant.id.toString()}</PermitStamp>
        </Link>
        <TokenPair from={symbolOf(state, grant.tokenIn, config)} to={symbolOf(state, grant.tokenOut, config)} size="sm" />
        {status.label !== "Active" && <Status {...status} />}
      </div>
      <GrantPermit grant={grant} state={state} config={config} compact />
      <details className="farm-permit-menu">
        <summary>Permit actions</summary>
        <div className="read-permit-actions">
          {status.label === "Active" && (
            <>
              <Link className="btn btn-secondary btn-small" href={permitHref(state.address, grant.id, "change")}>Change limits</Link>
              <Link className="btn btn-danger btn-small" href={permitHref(state.address, grant.id, "pause")}>Pause</Link>
            </>
          )}
          <Link className="text-link" href={permitHref(state.address, grant.id, "activity")}>See activity</Link>
        </div>
      </details>
    </article>
  );
}

function FieldCard({ entry, state, error, retrying, onRetry, compact }: FieldReadProps & { compact?: boolean }) {
  const { config, name, origin, unverified, verified, status, scene, info } = useFieldDisplay(entry, state, error);
  const usd = state ? totalUsd(state) : undefined;
  const active = state ? activeGrants(state) : [];
  const unprotected = verified && state && fieldHasUnprotectedPermit(state);
  const operators = state ? [...new Set(state.grants.map((g) => g.operator))] : [];
  const knownFarmhand = operators.some((operator) => operator.toLowerCase() === config.farmhandOperator?.toLowerCase());
  const pair = active[0] ?? state?.grants[0];
  const partialOrigin = origin.data?.status === "unverified" && origin.data.partial ? origin.data.reason : undefined;
  const note = partialOrigin
    ? `Origin not confirmed yet. ${partialOrigin} Owner actions are off.`
    : unverified
    ? "Not created by the configured factory. Owner actions are off."
    : !state
      ? error
        ? `Unreadable vault: ${errorMessage(error)}`
        : "Reading the vault…"
      : status === "active" && pair
        ? `Permit for ${symbolOf(state, pair.tokenIn, config)} / ${symbolOf(state, pair.tokenOut, config)}`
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
        {usd?.value !== undefined ? formatUsd(usd.value) : state ? vaultBalanceSummary(state, config.chain.nativeCurrency) : "—"}
        <span>{usd?.value !== undefined ? (usd.partial ? "Partial Chainlink USD estimate" : "Chainlink USD estimate") : "Vault balances"}</span>
      </div>
      <div className="ws-worker">
        {!knownFarmhand ? (
          <span className="ws-worker-empty">
            <Icon name="plus" />
          </span>
        ) : (
          <Avatar farmhand={config.farmhand} size="sm" />
        )}
        <div>
          <strong>{knownFarmhand ? farmhands[config.farmhand].name : operators.length ? "Custom operator" : "No Farmhand yet"}</strong>
          <span>{operators.length === 0 ? "Choose a strategy template" : `${knownFarmhand ? "Not working yet · " : ""}Operator ${operators.map((o) => shortAddress(o)).join(", ")}`}</span>
        </div>
      </div>
      {!state && !unverified ? (
        error ? <ReadError title="Could not read the vault" retrying={retrying} onRetry={onRetry}>{errorMessage(error)}</ReadError>
          : <FieldLoading label="Reading the vault" />
      ) : <p className="ws-field-note">{note}</p>}
      {verified && state && active.length > 0 && (
        <details className="field-permits" aria-label="Active work permits" open={!compact}>
          <summary>Work permits ({active.length})</summary>
          <ul className="field-permit-list">
            {active.map((grant) => (
              <li key={grant.id.toString()}>
                <div className="field-permit-heading">
                  <Link className="read-permit-id text-link" href={permitHref(entry.vault, grant.id)}>
                    <PermitStamp>Grant #{grant.id.toString()}</PermitStamp>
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

function Noticeboard({ entries, states, complete, partial, pending }: {
  entries: FarmVault[]; states: VaultState[]; complete: boolean; partial: boolean; pending: boolean;
}) {
  const items = states
    .map((s) => ({ s, status: fieldStatus(s) }))
    .filter(({ status }) => status !== "active")
    .slice(0, 3);
  const local = entries.filter((e) => e.source === "local").length;
  return (
    <section className="card ws-bulletin">
      <div className="eyebrow">THE NOTICEBOARD</div>
      <h3>{items.length || local ? "A little attention here." : complete ? "Fences in good order." : "Farm status"}</h3>
      {!complete && (pending ? <FieldLoading label="Checking farm status" />
        : <p className="small muted">{partial ? "Older farms may be missing." : "Some farms could not be checked."}</p>)}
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
      {complete && items.length === 0 && local === 0 && (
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
      {activity.error && <ReadError title="Could not read recent events" retrying={activity.isFetching} onRetry={() => void activity.refetch()}>{errorMessage(activity.error)}</ReadError>}
      {!activity.data && !activity.error && vault && <FieldLoading label="Reading recent events" />}
      {activity.data && latest.length === 0 && <p className="small muted">No events in the scanned range yet.</p>}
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
