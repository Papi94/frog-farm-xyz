"use client";

import Link from "next/link";
import { useState } from "react";
import { getAddress, isAddress, type Address } from "viem";
import { useConfig, usePublicClient } from "wagmi";
import { writeContract } from "wagmi/actions";
import { erc20Abi, frogVaultAbi } from "@/abi";
import { vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { PreviewView } from "@/components/PreviewView";
import {
  AddressText,
  Authority,
  FieldPlaque,
  Notice,
  PageHeading,
  Receipt,
  Status,
  Stepper,
  TokenPair,
  TxStatus,
  durationLabel,
} from "@/components/ui";
import { OwnerActionNote, useVaultScope, VaultGate, type VaultScope } from "@/components/VaultGate";
import { DEFAULT_MAX_FEED_AGE_SECONDS, DEFAULT_SPREAD_BPS, MAX_TOKEN_SPREAD_BPS, findFeed, findToken, type ChainConfig } from "@/config/chains";
import { DEMO_OPERATOR } from "@/demo/fixture";
import { adapterInfo, knownAdapters } from "@/lib/adapters";
import type { VaultState } from "@/lib/chainReads";
import { errorMessage } from "@/lib/errors";
import { useTx } from "@/lib/hooks";
import { buildSetupPreview, type SetupPreview } from "@/lib/preview";
import { describeRevert } from "@/lib/revert";
import { hasHooks, isDynamicFee, V3_FEE_TIERS, type RouteEncoding } from "@/lib/route";
import { wasSubmitted } from "@/lib/tx";
import { buildFloorSimulation, buildSetupCalls, decodeFloorSimulation, encodeMulticall, type FloorResult, type VaultCall } from "@/lib/vaultCalls";
import {
  buildWizardSetup,
  initialWizardForm,
  routesByHash,
  WINDOW_PRESETS,
  windowSecondsOf,
  type WizardBuild,
  type WizardForm,
  type WizardSide,
  type WizardTokenRow,
} from "@/lib/wizard";

interface Review {
  formKey: string;
  build: WizardBuild;
  calls?: VaultCall[];
  preview?: SetupPreview;
  simulation?: { ok: true } | { ok: false; error: string } | { skipped: string };
}

const ENCODING_LABEL: Record<RouteEncoding, string> = {
  "uniswap-v3-path": "Uniswap v3 packed path (tokenIn | fee | tokenOut)",
  "uniswap-v4-poolkey": "Uniswap v4 exact PoolKey (abi.encode, 160 bytes)",
  "token-pair": "OracleSwapAdapter pair (abi.encodePacked(tokenIn, tokenOut))",
};

export function PermissionsScreen() {
  const scope = useVaultScope();
  return (
    <>
      <PageHeading
        eyebrow="Set the fences"
        title="Every permission. In plain sight."
        description="Enable the adapter, whitelist tokens with their oracle bounds, and grant exact limits, all in one owner transaction. Review every call before you sign."
        actions={
          scope.vault && (
            <Link className="btn btn-secondary" href={vaultHref("/revoke", scope.vault)}>
              Revoke existing grants
            </Link>
          )
        }
      />
      <VaultGate scope={scope}>{(state) => <Wizard scope={scope} state={state} />}</VaultGate>
    </>
  );
}

function Wizard({ scope, state }: { scope: VaultScope; state: VaultState }) {
  const { config } = scope;
  const wagmiConfig = useConfig();
  const client = usePublicClient({ chainId: config.id });
  const tx = useTx();
  const [form, setForm] = useState<WizardForm>(() => {
    const initial = initialWizardForm(config);
    if (scope.demo) {
      // Demo data: prefill the demo adapter and operator so the exact preview can be built without a chain.
      const adapter = knownAdapters(config)[0];
      if (adapter && !initial.adapter) {
        initial.adapter = adapter.address;
        initial.grant.routeEncoding = adapter.routeEncoding;
      }
      initial.grant.operator = DEMO_OPERATOR;
    }
    return initial;
  });
  const [review, setReview] = useState<Review | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [reviewError, setReviewError] = useState<string>();
  const [acknowledged, setAcknowledged] = useState(false);

  const formKey = JSON.stringify(form);
  const current = review?.formKey === formKey ? review : null;
  const included = form.tokens.filter((t) => t.include);
  const symbolFor = (a: string) => included.find((t) => t.address.toLowerCase() === a.toLowerCase())?.symbol;

  const update = (patch: (draft: WizardForm) => void) => {
    setForm((prev) => {
      const next = structuredClone(prev);
      patch(next);
      return next;
    });
    setAcknowledged(false);
  };

  const runReview = async () => {
    setReviewing(true);
    setReviewError(undefined);
    // A rebuilt preview can differ (expiry, grant ids, floors), so it needs a fresh acknowledgement.
    setAcknowledged(false);
    try {
      const live = !scope.demo && client;
      const [nowSeconds, nextGrantId] = live
        ? await Promise.all([
            client.getBlock().then((b) => b.timestamp),
            client.readContract({ address: state.address, abi: frogVaultAbi, functionName: "nextGrantId" }),
          ])
        : [state.nowSeconds, state.nextGrantId];
      const build = buildWizardSetup(form, {
        nowSeconds,
        config,
        owner: scope.account,
        vault: state.address,
        existingAllowedTokens: new Set(state.tokens.filter((t) => t.config.allowed).map((t) => t.address.toLowerCase())),
        existingEnabledAdapters: new Set(state.adapters.filter((a) => a.enabled).map((a) => a.address.toLowerCase())),
      });
      if (!build.input) {
        setReview({ formKey, build });
        return;
      }
      const input = build.input;
      const calls = buildSetupCalls(input);

      let simulation: Review["simulation"];
      let floors: (FloorResult | { error: string })[] | undefined;
      if (!live || !scope.account) {
        simulation = { skipped: scope.demo ? "Demo data: the batch is not simulated." : "Connect the owner wallet to simulate." };
      } else {
        // 1. The exact batch, simulated from the connected account against current state.
        try {
          await client.call({ account: scope.account, to: state.address, data: encodeMulticall(calls.map((c) => c.data)) });
          simulation = { ok: true };
        } catch (e) {
          simulation = { ok: false, error: describeRevert(e) };
        }
        // 2. For each new grant, the oracle floor for one max-size trade right after setup. Simulation only.
        floors = await Promise.all(
          input.grants.map(async (g, i): Promise<FloorResult | { error: string }> => {
            try {
              const sim = buildFloorSimulation(calls, [g], nextGrantId + BigInt(i));
              const result = await client.call({ account: scope.account, to: state.address, data: sim.data });
              if (!result.data) return { error: "empty simulation result" };
              return decodeFloorSimulation(result.data, sim.floorOffset)[0];
            } catch (e) {
              return { error: describeRevert(e) };
            }
          }),
        );
      }

      const tokenMeta = (t: Address) => {
        const row = form.tokens.find((r) => r.address.toLowerCase() === t.toLowerCase());
        const onChain = state.tokens.find((v) => v.address.toLowerCase() === t.toLowerCase());
        const symbol = row?.symbol ?? onChain?.symbol;
        return symbol ? { symbol, decimals: row?.decimals ?? onChain?.decimals } : undefined;
      };
      const preview = buildSetupPreview(input, {
        chainId: config.id,
        chainName: config.name,
        vault: state.address,
        nowSeconds,
        tokenMeta,
        feedLabel: (f) => findFeed(config, f)?.description,
        adapterLabel: (a) => adapterInfo(config, a)?.label,
        routesByHash: routesByHash(build.grants),
        existingTokenConfig: (t) => state.tokens.find((v) => v.address.toLowerCase() === t.toLowerCase())?.config,
        floors,
        firstGrantId: nextGrantId,
        existingGrants: state.grants,
      });
      setReview({ formKey, build, calls, preview, simulation });
    } catch (e) {
      setReviewError(errorMessage(e));
    } finally {
      setReviewing(false);
    }
  };

  const sign = async () => {
    if (!current?.calls || !current.simulation || !("ok" in current.simulation) || !current.simulation.ok) return;
    const data = current.calls.map((c) => c.data);
    const outcome = await tx.run(config.id, () =>
      writeContract(wagmiConfig, { chainId: config.id, address: state.address, abi: frogVaultAbi, functionName: "multicall", args: [data] }),
    );
    if (wasSubmitted(outcome)) {
      // A submitted batch is spent, even when its receipt was not seen: re-signing it could create duplicate grants
      // with a second, independent budget. Require a fresh preview against the new chain state.
      setReview(null);
      setAcknowledged(false);
    }
  };

  const simulationOk = current?.simulation !== undefined && "ok" in current.simulation && current.simulation.ok;
  const canSign = scope.ownerActions && !!current?.calls && simulationOk && acknowledged && !tx.busy && !reviewing;
  const adapter = adapterInfo(config, form.adapter);
  const v4Pool = config.uniswapV4?.pools[form.grant.v4Pool];

  return (
    <>
      <Stepper current={current?.preview ? 2 : 1} labels={["Parameters", "Permissions", "Review & sign"]} />
      <FieldPlaque name={scope.name} config={config} />
      <OwnerActionNote scope={scope} />

      <section className="card flow-form-sheet">
        <div className="flow-form-kicker">
          <Icon name="tools" /> STEP 1 · ADAPTER
        </div>
        <h2>The approved tool.</h2>
        <p className="muted">
          <code>setAdapter(adapter, true)</code>. Grants can only use enabled adapters, and the vault checks the adapter again at execution.
        </p>
        <div className="form-grid">
          <label className="field">
            <span>Adapter address</span>
            <input
              value={form.adapter}
              list={`adapters-${config.id}`}
              placeholder="0x…"
              onChange={(e) =>
                update((f) => {
                  f.adapter = e.target.value;
                  const known = adapterInfo(config, e.target.value.trim());
                  if (known) f.grant.routeEncoding = known.routeEncoding;
                })
              }
            />
            <datalist id={`adapters-${config.id}`}>
              {knownAdapters(config).map((a) => (
                <option key={a.address} value={a.address}>
                  {a.label}
                </option>
              ))}
            </datalist>
            <small>{adapter ? `${adapter.label} · ${ENCODING_LABEL[adapter.routeEncoding]}` : form.adapter ? "Not in this chain's configuration: verify the deployment." : ""}</small>
          </label>
          <label className="field">
            <span>Route format</span>
            <select
              value={form.grant.routeEncoding}
              disabled={Boolean(adapter)}
              onChange={(e) => update((f) => void (f.grant.routeEncoding = e.target.value as RouteEncoding))}
            >
              {(Object.keys(ENCODING_LABEL) as RouteEncoding[]).map((k) => (
                <option key={k} value={k}>
                  {ENCODING_LABEL[k]}
                </option>
              ))}
            </select>
            <small>{adapter ? "Follows the configured adapter." : "Choose the format the adapter at this address expects."}</small>
          </label>
        </div>
        {knownAdapters(config).length === 0 && <Notice kind="warning">No adapter is configured for {config.name}. Set it in the environment or paste it.</Notice>}
        {adapter?.demoOnly && <Notice kind="warning">{adapter.label} is a testnet demo adapter that fills from its own inventory. Never enable it in a production vault.</Notice>}
      </section>

      <section className="card flow-form-sheet">
        <div className="flow-form-kicker">
          <Icon name="leaf" /> STEP 2 · TOKEN WHITELIST
        </div>
        <h2>The rows you allow.</h2>
        <p className="muted">
          <code>setTokens</code>. Per token: the Chainlink USD feed, the maximum spread below the oracle value (recommended {DEFAULT_SPREAD_BPS} bps,
          cap {MAX_TOKEN_SPREAD_BPS}), and the maximum feed age (default {DEFAULT_MAX_FEED_AGE_SECONDS / 3600} h: the 24 h heartbeat plus 1 h). Stock
          feeds pause outside market hours, so trades revert until a fresh update.
        </p>
        <datalist id={`feeds-${config.id}`}>
          {config.feeds.map((f) => (
            <option key={f.address} value={f.address}>
              {f.description}
            </option>
          ))}
        </datalist>
        {form.tokens.map((row, i) => (
          <TokenRowEditor key={row.address} config={config} row={row} onChange={(patch) => update((f) => patch(f.tokens[i]))} />
        ))}
        <CustomTokenAdder config={config} existing={form.tokens.map((t) => t.address.toLowerCase())} onAdd={(row) => update((f) => void f.tokens.push(row))} />
      </section>

      <section className="card flow-form-sheet">
        <div className="flow-form-kicker">
          <Icon name="permit" /> STEP 3 · GRANTS
        </div>
        <h2>Field permits for the operator.</h2>
        <p className="muted">
          <code>grant</code>. A buy grant (stable → asset) and a sell grant (asset → stable), each pinned to one route, a per-trade cap, a total budget,
          a rate limit and an expiry. Default Farmhands act only when both tokens are oracle-checked at or below {DEFAULT_SPREAD_BPS} bps.
        </p>
        <div className="form-grid">
          <label className="field">
            <span>Farmhand operator</span>
            <input value={form.grant.operator} placeholder="0x… operator signer address" onChange={(e) => update((f) => void (f.grant.operator = e.target.value))} />
            <small>A separate signer the Farmhand uses. Never your owner wallet.</small>
          </label>
          <label className="field">
            <span>Expiry (days from now)</span>
            <input inputMode="decimal" value={form.grant.expiryDays} onChange={(e) => update((f) => void (f.grant.expiryDays = e.target.value))} />
          </label>
          <label className="field">
            <span>Stable token</span>
            <select value={form.grant.stableToken} onChange={(e) => update((f) => void (f.grant.stableToken = e.target.value))}>
              <option value="">Choose…</option>
              {included.map((t) => (
                <option key={t.address} value={t.address}>
                  {t.symbol}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Traded asset</span>
            <select value={form.grant.stockToken} onChange={(e) => update((f) => void (f.grant.stockToken = e.target.value))}>
              <option value="">Choose…</option>
              {included.map((t) => (
                <option key={t.address} value={t.address}>
                  {t.symbol}
                </option>
              ))}
            </select>
          </label>
          {form.grant.routeEncoding === "uniswap-v3-path" && (
            <label className="field">
              <span>Uniswap v3 pool fee</span>
              <select value={form.grant.fee} onChange={(e) => update((f) => void (f.grant.fee = Number(e.target.value)))}>
                {V3_FEE_TIERS.map((fee) => (
                  <option key={fee} value={fee}>
                    {fee} ({(fee / 10_000).toFixed(2)}%)
                  </option>
                ))}
              </select>
            </label>
          )}
          {form.grant.routeEncoding === "uniswap-v4-poolkey" && (
            <label className="field">
              <span>Uniswap v4 pool (exact PoolKey)</span>
              <select value={form.grant.v4Pool} onChange={(e) => update((f) => void (f.grant.v4Pool = Number(e.target.value)))}>
                {(config.uniswapV4?.pools ?? []).map((p, i) => (
                  <option key={p.label} value={i}>
                    {p.label}
                  </option>
                ))}
              </select>
              {v4Pool && (
                <small>
                  hooks <span className="mono break">{v4Pool.key.hooks}</span>, fee {isDynamicFee(v4Pool.key) ? "dynamic" : v4Pool.key.fee}, tickSpacing{" "}
                  {v4Pool.key.tickSpacing}
                </small>
              )}
            </label>
          )}
        </div>
        {form.grant.routeEncoding === "uniswap-v4-poolkey" && v4Pool && (isDynamicFee(v4Pool.key) || hasHooks(v4Pool.key)) && (
          <Notice kind="warning">
            This pool uses hooks{isDynamicFee(v4Pool.key) ? " with a dynamic, hook-set fee" : ""}. Its hook owner can raise fees close to 100%, so only
            the vault&apos;s oracle floor protects output. Grant it only for tokens with the oracle check enabled.
          </Notice>
        )}
        <div className="grid-2 flow-grants-grid">
          <SideEditor
            title="Buy permit"
            from={symbolFor(form.grant.stableToken) ?? "stable"}
            to={symbolFor(form.grant.stockToken) ?? "asset"}
            side={form.grant.buy}
            onChange={(patch) => update((f) => patch(f.grant.buy))}
          />
          <SideEditor
            title="Sell permit"
            from={symbolFor(form.grant.stockToken) ?? "asset"}
            to={symbolFor(form.grant.stableToken) ?? "stable"}
            side={form.grant.sell}
            onChange={(patch) => update((f) => patch(f.grant.sell))}
          />
        </div>
      </section>

      <div className="flow-two-columns ff-review">
        <section className="flow-batch-review">
          <Receipt
            eyebrow="Step 4 · review & sign"
            title="One owner transaction."
            rows={[
              ["Signer", scope.account ? <AddressText key="s" address={scope.account} /> : "Not connected"],
              ["Vault", <AddressText key="v" config={scope.demo ? undefined : config} address={state.address} />],
              ["Chain", `${config.name} · chain ID ${config.id}`],
              ["Batch", "multicall([setAdapter, setTokens, grant])"],
              ["Next grant id", `#${state.nextGrantId.toString()}`],
              ["Owner functions granted", "None"],
            ]}
            footer="Review builds the exact calldata, simulates it from your account, and computes the oracle floor for one max-size trade per grant."
          />
          {reviewError && <Notice kind="danger">Preview failed: {reviewError}</Notice>}
          {review && !current && <Notice kind="info">The form changed since the last preview. Build it again.</Notice>}
          {current && current.build.errors.length > 0 && (
            <Notice kind="danger">
              <strong>Fix these before signing:</strong>
              <ul>
                {current.build.errors.map((e) => (
                  <li key={e}>{e}</li>
                ))}
              </ul>
            </Notice>
          )}
          {current && current.build.warnings.length > 0 && (
            <Notice kind="warning">
              <ul>
                {current.build.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </Notice>
          )}
          {current?.simulation && "skipped" in current.simulation && <Notice kind="info">{current.simulation.skipped}</Notice>}
          {current?.simulation && "ok" in current.simulation && !current.simulation.ok && (
            <Notice kind="danger">Simulation reverted: {current.simulation.error}</Notice>
          )}
          {simulationOk && <Notice kind="success">Simulation of the exact batch succeeded.</Notice>}
          {current?.preview && <PreviewView preview={current.preview} />}
        </section>
        <aside className="stack">
          <Authority title="You keep owner control." description="The operator can request only these granted actions. It cannot withdraw, approve adapters, create grants, or change the owner." />
          <section className="card flow-authority-card">
            <h3>Review, then sign.</h3>
            <button type="button" className="btn btn-secondary" onClick={runReview} disabled={reviewing}>
              {reviewing ? "Building preview…" : current ? "Rebuild preview" : "Build exact preview"}
            </button>
            {current?.preview && (
              <label className="flow-check">
                <input type="checkbox" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} />
                <span>I reviewed every call, token setting, grant limit, rate limit and route hash, and want to sign exactly this batch.</span>
              </label>
            )}
            <div className="actions flow-form-actions">
              <button type="button" className="btn btn-primary" onClick={sign} disabled={!canSign}>
                Sign setup transaction
              </button>
            </div>
            <TxStatus config={config} state={tx.state} seal="granted" />
            <p className="small muted">Editing any field invalidates the preview. A submitted batch needs a fresh preview before it can be signed again.</p>
          </section>
        </aside>
      </div>
    </>
  );
}

function TokenRowEditor({ config, row, onChange }: { config: ChainConfig; row: WizardTokenRow; onChange: (patch: (r: WizardTokenRow) => void) => void }) {
  const feed = findFeed(config, row.feed);
  return (
    <fieldset className={`flow-param-group ff-token-row ${row.include ? "" : "ff-excluded"}`}>
      <legend>
        <label className="flow-check">
          <input type="checkbox" checked={row.include} onChange={(e) => onChange((r) => void (r.include = e.target.checked))} />
          <span>
            <strong>{row.symbol}</strong> <span className="mono small break">{row.address}</span>
            {row.decimals !== undefined && <small>{row.decimals} decimals</small>}
          </span>
        </label>
      </legend>
      {row.note && <p className="small muted">{row.note}</p>}
      {row.include && (
        <>
          <div className="grid-3">
            <label className="field">
              <span>Chainlink USD feed</span>
              <input
                value={row.feed}
                placeholder="0x… feed address"
                list={`feeds-${config.id}`}
                disabled={row.disableOracle}
                onChange={(e) => onChange((r) => void (r.feed = e.target.value))}
              />
              <small>{feed ? feed.description : row.feed ? "Not in config: verify it quotes this token in USD" : ""}</small>
            </label>
            <label className="field">
              <span>Max spread</span>
              <div className="flow-input-unit">
                <input inputMode="numeric" value={row.spreadBps} disabled={row.disableOracle} onChange={(e) => onChange((r) => void (r.spreadBps = e.target.value))} />
                <span>bps</span>
              </div>
            </label>
            <label className="field">
              <span>Max feed age</span>
              <div className="flow-input-unit">
                <input inputMode="decimal" value={row.maxAgeHours} disabled={row.disableOracle} onChange={(e) => onChange((r) => void (r.maxAgeHours = e.target.value))} />
                <span>hours</span>
              </div>
              <small>{Number.isFinite(Number(row.maxAgeHours)) ? `${Math.round(Number(row.maxAgeHours) * 3600)} s` : ""}</small>
            </label>
          </div>
          <details className="flow-envelope">
            <summary>Advanced</summary>
            <div className="ff-advanced">
              <label className="flow-check">
                <input
                  type="checkbox"
                  checked={row.disableOracle}
                  onChange={(e) =>
                    onChange((r) => {
                      r.disableOracle = e.target.checked;
                      r.confirmDisable = false;
                    })
                  }
                />
                <span>Disable the oracle check for {row.symbol} (unsafe)</span>
              </label>
              {row.disableOracle && (
                <Notice kind="danger">
                  <p>
                    With the oracle check disabled, swaps involving {row.symbol} have <strong>no price protection</strong> from the vault. The only bound is
                    the minimum output the operator chooses, and a pool owner or hook can take almost all of the trade. Default Farmhands will refuse every
                    grant that uses {row.symbol}.
                  </p>
                  <label className="flow-check">
                    <input type="checkbox" checked={row.confirmDisable} onChange={(e) => onChange((r) => void (r.confirmDisable = e.target.checked))} />
                    <span>I understand that swaps with {row.symbol} will have no oracle price protection and that default Farmhands will refuse this token.</span>
                  </label>
                </Notice>
              )}
            </div>
          </details>
        </>
      )}
    </fieldset>
  );
}

function SideEditor({
  title,
  from,
  to,
  side,
  onChange,
}: {
  title: string;
  from: string;
  to: string;
  side: WizardSide;
  onChange: (patch: (s: WizardSide) => void) => void;
}) {
  const seconds = windowSecondsOf(side);
  return (
    <article className="flow-permit flow-grant-card">
      <div className="flow-permit-header">
        <span>
          <Icon name="shield" /> FIELD PERMIT
        </span>
        <span className="flow-permit-stamp">{side.enabled ? "Proposed" : "Off"}</span>
      </div>
      <div className="flow-permit-body">
        <label className="flow-check">
          <input type="checkbox" checked={side.enabled} onChange={(e) => onChange((s) => void (s.enabled = e.target.checked))} />
          <span>
            <strong>{title}</strong>
            <small>One specific direction. One approved route.</small>
          </span>
        </label>
        <div className="flow-permit-pair">
          <TokenPair from={from} to={to} />
        </div>
        {side.enabled && (
          <>
            <div className="form-grid">
              <label className="field">
                <span>Per-trade cap</span>
                <div className="flow-input-unit">
                  <input inputMode="decimal" value={side.perTrade} onChange={(e) => onChange((s) => void (s.perTrade = e.target.value))} />
                  <span>{from}</span>
                </div>
              </label>
              <label className="field">
                <span>Total budget</span>
                <div className="flow-input-unit">
                  <input inputMode="decimal" value={side.budget} onChange={(e) => onChange((s) => void (s.budget = e.target.value))} />
                  <span>{from}</span>
                </div>
              </label>
            </div>
            <fieldset className="ff-rate">
              <legend>Rate limit</legend>
              <div className="form-grid">
                <label className="field">
                  <span>Max executions</span>
                  <div className="flow-input-unit">
                    <input inputMode="numeric" value={side.maxExecutions} onChange={(e) => onChange((s) => void (s.maxExecutions = e.target.value))} />
                    <span>per window</span>
                  </div>
                </label>
                <div className="field">
                  <span id={`${title}-window`}>Window</span>
                  <div className="ws-segment ff-window" role="radiogroup" aria-labelledby={`${title}-window`}>
                    {[...WINDOW_PRESETS.map((w) => ({ id: w.id, label: w.id })), { id: "custom" as const, label: "Custom" }].map((w) => (
                      <button
                        key={w.id}
                        type="button"
                        role="radio"
                        aria-checked={side.window === w.id}
                        className={`ws-segment-btn ${side.window === w.id ? "is-active" : ""}`}
                        onClick={() => onChange((s) => void (s.window = w.id))}
                      >
                        {w.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
              {side.window === "custom" && (
                <label className="field">
                  <span>Custom window</span>
                  <div className="flow-input-unit">
                    <input inputMode="decimal" value={side.customWindowHours} onChange={(e) => onChange((s) => void (s.customWindowHours = e.target.value))} />
                    <span>hours</span>
                  </div>
                </label>
              )}
              <p className="small muted">
                {seconds
                  ? `At most ${side.maxExecutions || "?"} successful executions per ${durationLabel(seconds)}. A window opens at the first execution after the last one ends; reverted executions do not count. Recommended: 4 per 6 hours.`
                  : "Enter a valid window."}
              </p>
            </fieldset>
          </>
        )}
      </div>
      <footer className="flow-permit-footer">
        <span>
          <Icon name="clock" /> Status
        </span>
        <strong>
          <Status label={side.enabled ? "In this batch" : "Not granted"} kind={side.enabled ? "info" : "neutral"} />
        </strong>
        <p>No owner functions. Specific actions only.</p>
      </footer>
    </article>
  );
}

function CustomTokenAdder({ config, existing, onAdd }: { config: ChainConfig; existing: string[]; onAdd: (row: WizardTokenRow) => void }) {
  const client = usePublicClient({ chainId: config.id });
  const [address, setAddress] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const add = async () => {
    setError(undefined);
    const trimmed = address.trim();
    if (!isAddress(trimmed, { strict: false })) return setError("Not an address.");
    const token = getAddress(trimmed);
    if (existing.includes(token.toLowerCase())) return setError("Already listed.");
    if (!client) return;
    setBusy(true);
    try {
      const known = findToken(config, token);
      const [symbol, decimals] = await Promise.all([
        client.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }),
        client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }),
      ]);
      onAdd({
        address: token,
        symbol: known?.symbol ?? symbol,
        decimals,
        include: true,
        feed: "",
        spreadBps: String(DEFAULT_SPREAD_BPS),
        maxAgeHours: String(DEFAULT_MAX_FEED_AGE_SECONDS / 3600),
        disableOracle: false,
        confirmDisable: false,
        note: "Custom token: symbol and decimals read from the token contract. Verify the address.",
      });
      setAddress("");
    } catch (e) {
      setError(`Could not read the token: ${errorMessage(e)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ff-inline-form">
      <label className="field">
        <span>Add another ERC-20</span>
        <input aria-label="Custom token address" placeholder="0x… token address" value={address} onChange={(e) => setAddress(e.target.value)} />
      </label>
      <button type="button" className="btn btn-secondary" onClick={add} disabled={busy}>
        Add token
      </button>
      {error && <p className="flow-inline-error">{error}</p>}
    </div>
  );
}
