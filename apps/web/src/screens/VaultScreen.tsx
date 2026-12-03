"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityList } from "@/components/ActivityList";
import { vaultHref } from "@/components/FarmContext";
import { GrantCard } from "@/components/GrantCard";
import { fieldHasUnprotectedPermit, permitHref } from "@/components/GrantPermit";
import { GrantReplacement } from "@/components/GrantReplacement";
import { Icon } from "@/components/icons";
import {
  AddressText,
  ChainLabel,
  EmptyState,
  Kv,
  Notice,
  OwnerNote,
  Passport,
  Status,
  TokenChip,
} from "@/components/ui";
import { useAdapterToggle, useRevoke } from "@/components/ownerActions";
import { OwnerActionNote, ReadError, Skeleton, useVaultScope, VaultGate, type VaultScope } from "@/components/VaultGate";
import { findFeed, findToken } from "@/config/chains";
import { adapterLabel } from "@/lib/adapters";
import type { VaultState } from "@/lib/chainReads";
import { FIELD_STATUS, fieldStatus, formatUsd, totalUsd } from "@/lib/fieldStatus";
import { formatBps, formatDuration, shortAddress } from "@/lib/format";
import { errorMessage, useActivity, useLocalStorage } from "@/lib/hooks";
import { grantStatus, parseGrantId } from "@/lib/policy";
import { amountText } from "@/lib/tokens";

const TABS = [
  ["balances", "Balances"],
  ["permissions", "Permissions"],
  ["farmhand", "Farmhand"],
  ["activity", "Activity"],
] as const;
type Tab = (typeof TABS)[number][0];
type PermitAction = "pause" | "change";

export function VaultScreen() {
  const scope = useVaultScope();
  const search = useSearchParams();
  const requestedTab = TABS.find(([id]) => id === search.get("tab"))?.[0] ?? "balances";
  const requestedPermit = search.getAll("permit").length === 1 ? search.get("permit") : null;
  const requestedAction = search.get("action");
  const action = search.getAll("action").length === 1 && (requestedAction === "pause" || requestedAction === "change")
    ? requestedAction : undefined;

  return (
    <>
      <Link className="ws-back text-link" href="/farm">
        Back to the farm
      </Link>
      {!scope.vault && <h1>Vault detail</h1>}
      <VaultGate scope={scope}>
        {(state) => (
          <>
            <Summary scope={scope} state={state} />
            {!scope.demo && <OwnerActionNote scope={scope} />}
            <VaultSections
              key={`${scope.config.id}:${state.address}:${requestedTab}:${requestedPermit}:${action}`}
              scope={scope}
              state={state}
              initialTab={requestedTab}
              requestedPermit={requestedPermit}
              action={action}
            />
            <OwnerNote />
          </>
        )}
      </VaultGate>
    </>
  );
}

function VaultSections({ scope, state, initialTab, requestedPermit, action }: {
  scope: VaultScope;
  state: VaultState;
  initialTab: Tab;
  requestedPermit: string | null;
  action?: PermitAction;
}) {
  const [tab, setTab] = useState(initialTab);
  const [directLink, setDirectLink] = useState(true);
  const permit = directLink && requestedPermit !== null && /^\d{1,78}$/.test(requestedPermit)
    ? parseGrantId(requestedPermit, state.nextGrantId).id : undefined;
  const selectTab = (id: Tab) => {
    setDirectLink(false);
    setTab(id);
  };
  return (
    <>
      <div className="ws-tabs" role="tablist" aria-label="Vault sections">
        {TABS.map(([id, label], index) => (
          <button
            key={id}
            id={`vault-tab-${id}`}
            type="button"
            role="tab"
            aria-controls="vault-tab-panel"
            aria-selected={tab === id}
            tabIndex={tab === id ? 0 : -1}
            className={`ws-tab ${tab === id ? "is-active" : ""}`}
            onClick={() => selectTab(id)}
            onKeyDown={(event) => {
              const positions: Record<string, number> = {
                ArrowLeft: (index - 1 + TABS.length) % TABS.length,
                ArrowRight: (index + 1) % TABS.length,
                Home: 0,
                End: TABS.length - 1,
              };
              const next = TABS[positions[event.key]]?.[0];
              if (!next) return;
              event.preventDefault();
              selectTab(next);
              document.getElementById(`vault-tab-${next}`)?.focus();
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="ws-vault-body" id="vault-tab-panel" role="tabpanel" aria-labelledby={`vault-tab-${tab}`}>
        {tab === "balances" && <Balances scope={scope} state={state} />}
        {tab === "permissions" && <Permissions scope={scope} state={state} permit={permit} action={directLink ? action : undefined} />}
        {tab === "farmhand" && <FarmhandTab scope={scope} state={state} />}
        {tab === "activity" && <VaultActivity scope={scope} state={state} permit={permit} />}
      </div>
    </>
  );
}

function Summary({ scope, state }: { scope: VaultScope; state: VaultState }) {
  const usd = totalUsd(state);
  const status = fieldStatus(state);
  return (
    <>
      <header className="vault-ledger vault-detail-heading">
        <div className="vault-ledger-rail">
          <h1><Icon name="field" /> {scope.name}</h1>
          <div className="read-permit-badges">
            <ChainLabel name={scope.config.name} testnet={scope.config.testnet} />
            <Status {...FIELD_STATUS[status]} />
            {fieldHasUnprotectedPermit(state) && <Status label="Unprotected" kind="danger" />}
          </div>
        </div>
        <div className="vault-detail-summary">
          <div>
            <strong className="vault-detail-value">{usd.value !== undefined ? formatUsd(usd.value) : "—"}</strong>
            <small className="muted">{usd.partial ? "Partial Chainlink USD estimate" : "Chainlink USD estimate"}{scope.demo && " · Demo data"}</small>
            <div className="vault-detail-address">Owner <AddressText config={scope.demo ? undefined : scope.config} address={state.owner} /></div>
          </div>
          <div className="vault-owner-tools" aria-label="Owner-only actions">
            <span className="vault-owner-label"><Icon name="lock" /> Owner only</span>
            <div className="actions">
              <Link className="btn btn-primary btn-small" href={vaultHref("/withdraw", state.address)}>Withdraw</Link>
              <Link className="btn btn-secondary btn-small" href={`${vaultHref("/withdraw", state.address)}&ownerCall=1#owner-call`}>Advanced owner call</Link>
              <Link className="btn btn-danger btn-small" href={vaultHref("/revoke", state.address)}>Revoke access</Link>
            </div>
          </div>
        </div>
      </header>
      {status === "paused" && <Notice kind="warning">The adapter for the active grants is disabled. They cannot execute until the owner enables it.</Notice>}
      {status === "revoked" && (
        <Notice kind="danger">Operator access is revoked. Every later execution with these grants is blocked. You keep ownership and withdrawal control.</Notice>
      )}
      {status === "expired" && <Notice kind="warning">The grants have expired. The operator cannot execute with them. Review and sign new grants to continue.</Notice>}
    </>
  );
}

function Balances({ scope, state }: { scope: VaultScope; state: VaultState }) {
  const tx = useAdapterToggle(scope);
  const [nameDraft, setNameDraft] = useState("");
  return (
    <>
      <section className="vault-ledger" aria-label="Balances">
        <header className="vault-ledger-rail">
          <h2><Icon name="crate" /> Balances</h2>
          <ChainLabel name={scope.config.name} testnet={scope.config.testnet} />
        </header>
        <table className="vault-balance-table">
          <thead>
            <tr><th scope="col">Asset</th><th scope="col">Balance</th><th scope="col">USD estimate</th></tr>
          </thead>
          <tbody>
            {state.tokens.map((t) => (
              <tr key={t.address}>
                <th scope="row">
                  <TokenChip symbol={t.symbol} />
                  <small>{findToken(scope.config, t.address)?.name ?? shortAddress(t.address)}</small>
                </th>
                <td>{t.balance === undefined ? "Unavailable" : amountText(t.balance, t)}</td>
                <td>{t.usdValue !== undefined ? formatUsd(t.usdValue) : t.balance === 0n ? "$0.00" : "No fresh price"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {state.tokens.length === 0 && <p className="vault-ledger-note">No token balances available.</p>}
        <p className="vault-ledger-note">
          {scope.demo
            ? "Demo balances and prices. No live market data."
            : "USD values use each token's Chainlink feed when it is fresh. They are estimates for display; swaps are bounded by the vault's oracle floor."}
        </p>
      </section>
      <section className="card">
        <div className="card-head">
          <div>
            <span className="eyebrow">ORACLE SETTINGS</span>
            <h2>Token whitelist</h2>
          </div>
          <Link className="btn btn-secondary btn-small" href={vaultHref("/permissions", scope.vault)}>
            Change settings
          </Link>
        </div>
        <div className="table-wrap vault-whitelist-table" role="region" aria-label="Token whitelist" tabIndex={0}>
          <table>
            <thead>
              <tr>
                <th>Token</th>
                <th>Whitelist</th>
                <th>Chainlink feed</th>
                <th>Spread</th>
                <th>Max age</th>
              </tr>
            </thead>
            <tbody>
              {state.tokens.map((t) => {
                const c = t.config;
                return (
                  <tr key={t.address}>
                    <td>
                      <strong>{t.symbol}</strong> <AddressText config={scope.config} address={t.address} />
                    </td>
                    <td>
                      {!c.allowed ? (
                        <Status label="Not whitelisted" />
                      ) : c.oracleCheckDisabled ? (
                        <Status label="Oracle check DISABLED" kind="danger" />
                      ) : (
                        <Status label="Oracle checked" kind="success" />
                      )}
                    </td>
                    <td>{c.allowed && !c.oracleCheckDisabled ? (findFeed(scope.config, c.feed)?.description ?? shortAddress(c.feed)) : "—"}</td>
                    <td>{c.allowed ? formatBps(c.maxSpreadBps) : "—"}</td>
                    <td>{c.allowed ? formatDuration(c.maxStaleness) : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
      <section className="card ws-vault-details">
        <div className="card-head">
          <div>
            <span className="eyebrow">OWNERSHIP RECORD</span>
            <h2>Vault details</h2>
          </div>
          <span className="ws-record-seal">
            <Icon name="shield" />
          </span>
        </div>
        <Kv
          rows={[
            ["Vault", <AddressText key="v" config={scope.demo ? undefined : scope.config} address={state.address} />],
            ["Owner", <AddressText key="o" config={scope.demo ? undefined : scope.config} address={state.owner} />],
            ["Chain", `${scope.config.name} · ${scope.config.id}`],
            [
              "Factory origin",
              scope.origin.data?.status === "verified"
                ? `Verified: VaultCreated from ${shortAddress(scope.origin.data.factory)}${scope.origin.data.blockNumber ? ` in block ${scope.origin.data.blockNumber}` : ""}`
                : "Not verified",
            ],
            ["Native fee token", scope.config.nativeSymbol],
            ["Grants issued", `${(state.nextGrantId - 1n).toString()} (ids 1–${(state.nextGrantId - 1n).toString()})`],
          ]}
        />
        <h3>Adapters</h3>
        {state.adapters.length === 0 && <p className="muted small">No adapters configured or granted.</p>}
        {state.adapters.map((a) => (
          <div key={a.address} className="ff-adapter-row">
            <span>
              <strong>{adapterLabel(scope.config, a.address)}</strong> <AddressText config={scope.config} address={a.address} />
            </span>
            <Status label={a.enabled ? "Enabled" : "Disabled"} kind={a.enabled ? "success" : "neutral"} />
            {a.enabled && (
              <button type="button" className="btn btn-danger btn-small" onClick={() => tx.open(a.address, false)}>
                Disable adapter
              </button>
            )}
          </div>
        ))}
        {tx.dialog}
        <form
          className="ff-rename"
          onSubmit={(e) => {
            e.preventDefault();
            scope.setName(nameDraft);
            setNameDraft("");
          }}
        >
          <label className="field">
            <span>Field name (kept in this browser only)</span>
            <input value={nameDraft} maxLength={40} placeholder={scope.name} onChange={(e) => setNameDraft(e.target.value)} />
          </label>
          <button type="submit" className="btn btn-secondary btn-small">
            Rename field
          </button>
        </form>
      </section>
    </>
  );
}

function Permissions({ scope, state, permit, action }: { scope: VaultScope; state: VaultState; permit?: bigint; action?: PermitAction }) {
  const target = state.grants.find((grant) => grant.id === permit);
  const activeTarget = target && grantStatus(target, state.nowSeconds) === "active" ? target : undefined;
  const pauseTrigger = useRef<HTMLButtonElement | null>(null);
  const restorePauseFocus = useCallback(() => {
    if (pauseTrigger.current?.isConnected) pauseTrigger.current.focus();
    else document.getElementById("vault-tab-permissions")?.focus();
  }, []);
  const revoke = useRevoke(scope, state, { pause: true, initial: action === "pause" ? activeTarget : undefined, restoreFocus: restorePauseFocus });
  const [changing, setChanging] = useState(action === "change" ? activeTarget?.id : undefined);
  const changeGrant = state.grants.find((grant) => grant.id === changing);
  const replacement = useRef<HTMLDivElement>(null);
  const changeTrigger = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (changing !== undefined) replacement.current?.focus();
  }, [changing]);
  const closeReplacement = useCallback(() => {
    setChanging(undefined);
    if (changeTrigger.current?.isConnected) changeTrigger.current.focus();
    else document.getElementById("vault-tab-permissions")?.focus();
  }, []);
  if (state.grants.length === 0) {
    return (
      <EmptyState
        eyebrow="No delegated authority"
        title="Hire your first Farmhand"
        description="Start with the Standard permit and review the exact permission limits before you sign."
        art="permission-gate"
        actions={
          <Link className="btn btn-primary" href={vaultHref("/permissions", scope.vault)}>
            Hire a Farmhand
          </Link>
        }
      />
    );
  }
  return (
    <>
      <div className="ws-grants-intro">
        <div>
          <h2>Work permits</h2>
          <p className="muted">Review each grant’s limits and current usage. The vault reports spending and trades remaining.</p>
        </div>
        <Link className="btn btn-primary" href={vaultHref("/permissions", scope.vault)}>
          New work permit
        </Link>
      </div>
      {state.omittedGrants > 0n && (
        <Notice kind="warning">
          Showing the newest grants. {state.omittedGrants.toString()} older grant(s) are not loaded here.{" "}
          <Link className="text-link" href={vaultHref("/revoke", scope.vault)}>
            Look up and revoke an older grant by id
          </Link>
          .
        </Notice>
      )}
      {action && !activeTarget && (
        <Notice kind="warning">The requested grant is not active or is outside the grants loaded here.</Notice>
      )}
      {changeGrant && (
        <div ref={replacement} className="permit-replacement-focus" tabIndex={-1} role="region" aria-label="Change permit limits">
          <GrantReplacement key={changeGrant.id.toString()} scope={scope} state={state} grant={changeGrant} onClose={closeReplacement} />
        </div>
      )}
      <div className="ws-grant-cards">
        {(target ? [target, ...state.grants.filter((grant) => grant.id !== target.id)] : state.grants).map((g) => (
          <GrantCard
            key={g.id.toString()}
            grant={g}
            state={state}
            config={scope.config}
            selected={g.id === permit}
            footer={
              <div className="read-permit-actions">
                {grantStatus(g, state.nowSeconds) === "active" && (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary btn-small"
                      onClick={(event) => {
                        changeTrigger.current = event.currentTarget;
                        setChanging(g.id);
                      }}
                    >
                      Change limits
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger btn-small"
                      onClick={(event) => {
                        pauseTrigger.current = event.currentTarget;
                        revoke.open([g]);
                      }}
                    >
                      Pause
                    </button>
                  </>
                )}
                <Link className="text-link" href={permitHref(state.address, g.id, "activity")}>See activity</Link>
              </div>
            }
          />
        ))}
      </div>
      {revoke.dialog}
    </>
  );
}

function FarmhandTab({ scope, state }: { scope: VaultScope; state: VaultState }) {
  const [stored] = useLocalStorage(`frogfarm:params:${scope.config.id}:${state.address.toLowerCase()}:stock-trader:v1`);
  let params: Record<string, unknown> | undefined;
  try {
    params = stored ? (JSON.parse(stored) as Record<string, unknown>) : undefined;
  } catch {
    params = undefined;
  }
  if (state.grants.length === 0) {
    return (
      <EmptyState
        eyebrow="Your crew starts here"
        title="A new field needs a Farmhand."
        description="Choose a predefined strategy and set its operating parameters. Grants remain a separate owner decision."
        actions={
          <Link className="btn btn-primary" href={vaultHref("/farmhands", scope.vault)}>
            Meet the Farmhands
          </Link>
        }
      />
    );
  }
  const status = FIELD_STATUS[fieldStatus(state)];
  const operators = [...new Set(state.grants.map((g) => g.operator))];
  return (
    <>
      <section className="ws-assignment-passport">
        <Passport
          farmhand={scope.config.farmhand}
          status={status}
          actions={
            <Link className="btn btn-primary" href={vaultHref("/configure", scope.vault)}>
              Edit operating parameters
            </Link>
          }
        />
        <p className="ws-passport-note">
          The operator {operators.map((o) => shortAddress(o)).join(", ")} runs this predefined strategy template inside the permissions your
          vault enforces.
        </p>
      </section>
      <div className="grid-2">
        <section className="card">
          <span className="eyebrow">WORKING INSTRUCTIONS</span>
          <h3>Operating parameters</h3>
          {params ? (
            <Kv rows={Object.entries(params).map(([k, v]) => [k, String(v)])} />
          ) : (
            <p className="muted">No parameters saved in this browser yet.</p>
          )}
          <p className="ws-support-copy">These instructions guide the strategy. They do not grant permission.</p>
        </section>
        <section className="card ws-permission-note">
          <span className="ws-record-seal">
            <Icon name="lock" />
          </span>
          <span className="eyebrow">VAULT-ENFORCED LIMITS</span>
          <h3>Execution permissions</h3>
          <p>Owner-approved grants limit the operator independently of the Farmhand&apos;s settings, including how often it may execute.</p>
          <Link className="btn btn-secondary" href={`${vaultHref("/vault", state.address)}&tab=permissions`}>
            View work permits
          </Link>
          <p className="ws-support-copy">Changing a portrait or a nickname never changes authority.</p>
        </section>
      </div>
    </>
  );
}

function VaultActivity({ scope, state, permit }: { scope: VaultScope; state: VaultState; permit?: bigint }) {
  const activity = useActivity(scope.config, state.address);
  if (activity.error) return <ReadError title="Activity scan failed" retrying={activity.isFetching} onRetry={() => void activity.refetch()}>{errorMessage(activity.error)}</ReadError>;
  if (!activity.data) return <Skeleton label="Reading vault events" />;
  const items = permit === undefined ? activity.data.items : activity.data.items.filter((entry) => entry.args.grantId === permit);
  return (
    <>
      {permit !== undefined && (
        <div className="permit-activity-header">
          <h2>Activity for grant #{permit.toString()}</h2>
          <Link className="text-link" href={`${vaultHref("/vault", state.address)}&tab=activity`}>See all vault activity</Link>
        </div>
      )}
      <p className="muted small">
        Vault events in blocks {activity.data.fromBlock.toString()}–{activity.data.toBlock.toString()}.
      </p>
      <ActivityList key={`${state.address}:${permit ?? ""}`} items={items} chainItems={activity.data.items} state={state} permit={permit} config={scope.config} demo={scope.demo} />
    </>
  );
}

