"use client";

import Link from "next/link";
import { useState } from "react";
import { ActivityList } from "@/components/ActivityList";
import { vaultHref } from "@/components/FarmContext";
import { GrantCard } from "@/components/GrantCard";
import { Icon } from "@/components/icons";
import {
  AddressText,
  ChainLabel,
  EmptyState,
  Kv,
  Notice,
  OwnerNote,
  PageHeading,
  Passport,
  Status,
  TokenChip,
} from "@/components/ui";
import { useAdapterToggle, useRevoke } from "@/components/ownerActions";
import { OwnerActionNote, useVaultScope, VaultGate, type VaultScope } from "@/components/VaultGate";
import { findFeed, findToken } from "@/config/chains";
import { adapterLabel } from "@/lib/adapters";
import type { VaultState } from "@/lib/chainReads";
import { FIELD_STATUS, fieldStatus, formatUsd, totalUsd } from "@/lib/fieldStatus";
import { formatBps, formatDuration, shortAddress } from "@/lib/format";
import { errorMessage, useActivity, useLocalStorage } from "@/lib/hooks";
import { grantStatus } from "@/lib/policy";
import { amountText } from "@/lib/tokens";

const TABS = [
  ["balances", "Balances"],
  ["permissions", "Permissions"],
  ["farmhand", "Farmhand"],
  ["activity", "Activity"],
] as const;
type Tab = (typeof TABS)[number][0];

export function VaultScreen() {
  const scope = useVaultScope();
  const [tab, setTab] = useState<Tab>("balances");
  return (
    <>
      <Link className="ws-back text-link" href="/farm">
        Back to the farm
      </Link>
      <PageHeading
        eyebrow="User-owned vault"
        title={scope.vault ? scope.name : "Vault detail"}
        description="You hold the funds. Your Farmhand works within the permissions you grant."
        actions={
          scope.vault && (
            <>
              <Link className="btn btn-primary" href={vaultHref("/withdraw", scope.vault)}>
                Withdraw
              </Link>
              <Link className="btn btn-danger" href={vaultHref("/revoke", scope.vault)}>
                Revoke access
              </Link>
            </>
          )
        }
      />
      <VaultGate scope={scope}>
        {(state) => (
          <>
            <Summary scope={scope} state={state} />
            <OwnerActionNote scope={scope} />
            <div className="ws-tabs" role="tablist" aria-label="Vault sections">
              {TABS.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={tab === id}
                  className={`ws-tab ${tab === id ? "is-active" : ""}`}
                  onClick={() => setTab(id)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="ws-vault-body" role="tabpanel">
              {tab === "balances" && <Balances scope={scope} state={state} />}
              {tab === "permissions" && <Permissions scope={scope} state={state} />}
              {tab === "farmhand" && <FarmhandTab scope={scope} state={state} />}
              {tab === "activity" && <VaultActivity scope={scope} state={state} />}
            </div>
            <OwnerNote />
          </>
        )}
      </VaultGate>
    </>
  );
}

function Summary({ scope, state }: { scope: VaultScope; state: VaultState }) {
  const usd = totalUsd(state);
  const status = fieldStatus(state);
  return (
    <>
      <div className="ws-vault-summary">
        <div>
          <span className="small muted">{scope.demo ? "Demo vault value" : "Chainlink USD estimate"}</span>
          <strong>{usd.value !== undefined ? formatUsd(usd.value) : "—"}</strong>
        </div>
        <div className="ws-vault-badges">
          <ChainLabel name={scope.config.name} testnet={scope.config.testnet} />
          <Status {...FIELD_STATUS[status]} />
          <span className="mono small">
            Owner <AddressText config={scope.demo ? undefined : scope.config} address={state.owner} />
          </span>
        </div>
      </div>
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
      <section className="card ws-balance-card">
        <div className="card-head">
          <div>
            <span className="eyebrow">VAULT INVENTORY</span>
            <h2>What is growing here</h2>
          </div>
          <ChainLabel name={scope.config.name} testnet={scope.config.testnet} />
        </div>
        {state.tokens.map((t) => (
          <div key={t.address} className="ws-balance-row">
            <div className="ws-asset-identity">
              <TokenChip symbol={t.symbol} />
              <span className="ws-asset-name">{findToken(scope.config, t.address)?.name ?? shortAddress(t.address)}</span>
            </div>
            <div className="ws-token-amount">
              <strong>{t.balance === undefined ? "?" : amountText(t.balance, t)}</strong>
              <span>{t.usdValue !== undefined ? formatUsd(t.usdValue) : t.balance === 0n ? "$0.00" : "No fresh price"}</span>
            </div>
          </div>
        ))}
        <p className="ws-price-note">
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

function Permissions({ scope, state }: { scope: VaultScope; state: VaultState }) {
  const revoke = useRevoke(scope, state);
  if (state.grants.length === 0) {
    return (
      <EmptyState
        eyebrow="No delegated authority"
        title="No operator grants."
        description="This vault has no delegated permissions. Configure a Farmhand and review exact grants."
        art="permission-gate"
        actions={
          <Link className="btn btn-primary" href={vaultHref("/configure", scope.vault)}>
            Configure a Farmhand
          </Link>
        }
      />
    );
  }
  return (
    <>
      <div className="ws-grants-intro">
        <div>
          <h2>Every permission has a fence.</h2>
          <p className="muted">
            Each grant binds one operator to an approved adapter, token direction, route, per-trade cap, total budget, rate limit and
            expiry. Executions remaining come from the vault&apos;s <code>executionsRemaining</code>.
          </p>
        </div>
        <Link className="btn btn-primary" href={vaultHref("/permissions", scope.vault)}>
          Set new fences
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
      <div className="ws-grant-cards">
        {state.grants.map((g) => (
          <GrantCard
            key={g.id.toString()}
            grant={g}
            state={state}
            config={scope.config}
            footer={
              <>
                <span>
                  {scope.config.name} · grant #{g.id.toString()}
                </span>
                {grantStatus(g, state.nowSeconds) === "active" && (
                  <button type="button" className="btn btn-danger btn-small" onClick={() => revoke.open([g])}>
                    Revoke
                  </button>
                )}
              </>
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
          <Link className="btn btn-secondary" href={vaultHref("/permissions", scope.vault)}>
            Inspect exact grants
          </Link>
          <p className="ws-support-copy">Changing a portrait or a nickname never changes authority.</p>
        </section>
      </div>
    </>
  );
}

function VaultActivity({ scope, state }: { scope: VaultScope; state: VaultState }) {
  const activity = useActivity(scope.config, state.address);
  if (activity.error) return <Notice kind="warning">Activity scan failed: {errorMessage(activity.error)}</Notice>;
  if (!activity.data) return <p className="muted">Reading vault events…</p>;
  return (
    <>
      <p className="muted small">
        Vault events in blocks {activity.data.fromBlock.toString()}–{activity.data.toBlock.toString()}. Off-chain decision records arrive
        later, behind a feature flag.
      </p>
      <ActivityList items={activity.data.items} state={state} config={scope.config} demo={scope.demo} />
    </>
  );
}

