"use client";

import Link from "next/link";
import { useState } from "react";
import { vaultHref } from "@/components/FarmContext";
import { grantStatusInfo } from "@/components/GrantCard";
import { Icon } from "@/components/icons";
import { useRevoke } from "@/components/ownerActions";
import { EmptyState, FieldPlaque, Kv, Notice, PageHeading, Status } from "@/components/ui";
import { FieldLoading, OwnerActionNote, ReadError, useVaultScope, VaultGate, type VaultScope } from "@/components/VaultGate";
import type { GrantView, VaultState } from "@/lib/chainReads";
import { formatDuration, formatUtc, shortAddress } from "@/lib/format";
import { errorMessage, useGrantLookup } from "@/lib/hooks";
import { grantAuthority, grantStatus, parseGrantId } from "@/lib/policy";
import { amountText, symbolOf, tokenMeta } from "@/lib/tokens";

export function RevokeScreen() {
  const scope = useVaultScope();
  return (
    <>
      <PageHeading
        eyebrow="Permissions · Stop-Work Gate"
        title="Revoke permissions"
        description="Permanently revoking a permission stops every later trade under it immediately on-chain. Your tokens stay safe in your vault, and you can hire again later."
      />
      <VaultGate scope={scope}>{(state) => <Revoke scope={scope} state={state} />}</VaultGate>
    </>
  );
}

function Revoke({ scope, state }: { scope: VaultScope; state: VaultState }) {
  const active = state.grants.filter((g) => grantStatus(g, state.nowSeconds) === "active");
  const [selected, setSelected] = useState<Map<string, GrantView>>(() => new Map(active.map((g) => [g.id.toString(), g])));
  const revoke = useRevoke(scope, state);
  const toggle = (g: GrantView, on: boolean) =>
    setSelected((prev) => {
      const next = new Map(prev);
      if (on) next.set(g.id.toString(), g);
      else next.delete(g.id.toString());
      return next;
    });
  const chosen = [...selected.values()].sort((a, b) => (a.id < b.id ? -1 : 1));

  return (
    <>
      <FieldPlaque name={scope.name} config={scope.config} />
      <OwnerActionNote scope={scope} />
      <div className="flow-two-columns">
        <section className="card flow-form-sheet">
          <div className="card-head">
            <h2>Revoke operator permissions</h2>
            <Status label="Owner only" kind="warning" />
          </div>
          <Kv
            rows={[
              ["Vault", <span key="v" className="mono break">{state.address}</span>],
              ["Chain", `${scope.config.name} · ${scope.config.id}`],
              ["Active grants loaded", String(active.length)],
              ["Selected", chosen.length ? chosen.map((g) => `#${g.id}`).join(", ") : "None"],
            ]}
          />
          {state.grants.length === 0 ? (
            <EmptyState
              eyebrow="Nothing to call in"
              title="No permissions to revoke."
              description="This vault has no operator grants. The owner keeps full control."
              art="permission-gate"
            />
          ) : (
            <div className="flow-revoke-list">
              {state.grants.map((g) => {
                const status = grantStatus(g, state.nowSeconds);
                return (
                  <label key={g.id.toString()} className="flow-check">
                    <input
                      type="checkbox"
                      checked={selected.has(g.id.toString())}
                      disabled={status === "revoked"}
                      onChange={(e) => toggle(g, e.target.checked)}
                    />
                    <span>
                      <strong>
                        #{g.id.toString()} {symbolOf(state, g.tokenIn, scope.config)} to {symbolOf(state, g.tokenOut, scope.config)}
                      </strong>{" "}
                      <Status {...grantStatusInfo(g, state.nowSeconds)} />
                      <small className="mono">
                        operator {shortAddress(g.operator)} · {g.maxExecutionsPerWindow} per {formatDuration(g.windowSeconds)} · expires {formatUtc(g.expiry)}
                      </small>
                    </span>
                  </label>
                );
              })}
            </div>
          )}
          {state.omittedGrants > 0n && (
            <Notice kind="info">{state.omittedGrants.toString()} older {state.omittedGrants === 1n ? "grant is" : "grants are"} not listed. Look them up by ID below.</Notice>
          )}
          <LookupById scope={scope} state={state} onAdd={(g) => toggle(g, true)} />
          <div className="actions flow-form-actions">
            <button type="button" className="btn btn-danger" disabled={chosen.length === 0} onClick={() => revoke.open(chosen)}>
              Review revocation · {chosen.length}
            </button>
            <Link className="btn btn-secondary" href={vaultHref("/vault", scope.vault)}>
              Back to the vault
            </Link>
          </div>
          {revoke.dialog}
        </section>
        <aside className="stack">
          <section className="flow-gate-note">
            {/* eslint-disable-next-line @next/next/no-img-element -- transparent spot art */}
            <img src="/art/permission-gate.webp" loading="lazy" decoding="async" alt="A closed wooden farm gate" />
            <div>
              <span className="eyebrow">THE FENCE CLOSES ON-CHAIN</span>
              <h3>Once confirmed, the gate stays shut.</h3>
              <p>The operator cannot execute with a revoked grant. Revocation does not undo trades that already executed.</p>
            </div>
          </section>
          <Notice kind="warning">
            Pending actions are checked against on-chain state when they execute. An earlier decision, policy check or simulation does not override a
            confirmed revocation.
          </Notice>
        </aside>
      </div>
    </>
  );
}

/** Finds any grant by id, including grants older than the newest ones loaded on the vault page. */
function LookupById({ scope, state, onAdd }: { scope: VaultScope; state: VaultState; onAdd: (g: GrantView) => void }) {
  const [text, setText] = useState("");
  const [query, setQuery] = useState<bigint>();
  const [error, setError] = useState<string>();
  const lookup = useGrantLookup(scope.config, state.address, query);
  const g = lookup.data ?? undefined;
  const authority = g && grantAuthority(g);
  return (
    <fieldset className="flow-param-group">
      <legend>
        <span>REVOKE BY ID</span>
        <strong>Any grant this vault issued.</strong>
      </legend>
      <form
        className="ff-inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          const parsed = parseGrantId(text, state.nextGrantId);
          setError(parsed.error);
          setQuery(parsed.id);
        }}
      >
        <label className="field">
          <span>Grant id</span>
          <input inputMode="numeric" placeholder="e.g. 7" value={text} onChange={(e) => setText(e.target.value)} />
        </label>
        <button type="submit" className="btn btn-secondary">
          <Icon name="search" /> Look up
        </button>
      </form>
      {error && <p className="flow-inline-error">{error}</p>}
      {query !== undefined && lookup.isLoading && <FieldLoading label="Looking up the grant" />}
      {lookup.error && <ReadError title="Grant lookup failed" retrying={lookup.isFetching} onRetry={() => void lookup.refetch()}>{errorMessage(lookup.error)}</ReadError>}
      {query !== undefined && lookup.data === null && <Notice kind="warning">Grant #{query.toString()} does not exist on this vault.</Notice>}
      {g && authority && (
        <div className="ff-lookup">
          <Kv
            rows={[
              ["Grant", `#${g.id} · ${grantStatusInfo(g, state.nowSeconds).label}`],
              ["Direction", `${tokenMeta(state, g.tokenIn, scope.config).symbol} → ${tokenMeta(state, g.tokenOut, scope.config).symbol}`],
              ["Operator", <span key="o" className="mono break">{g.operator}</span>],
              ["Spent / budget", `${amountText(g.spent, tokenMeta(state, g.tokenIn, scope.config))} / ${amountText(g.totalBudget, tokenMeta(state, g.tokenIn, scope.config))}`],
              ["Rate limit", authority.historical ? "Revoked · no executions allowed" : `${authority.remainingExecutions} of ${g.maxExecutionsPerWindow} executions left this window`],
              ["Expiry", formatUtc(g.expiry)],
            ]}
          />
          <button type="button" className="btn btn-secondary btn-small" disabled={g.revoked} onClick={() => onAdd(g)}>
            {g.revoked ? "Already revoked" : `Add #${g.id} to the revocation`}
          </button>
        </div>
      )}
    </fieldset>
  );
}
