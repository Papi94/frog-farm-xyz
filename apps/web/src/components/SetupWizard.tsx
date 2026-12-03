"use client";

import { useState } from "react";
import { getAddress, isAddress, type Address } from "viem";
import { useConfig, usePublicClient } from "wagmi";
import { writeContract } from "wagmi/actions";
import { erc20Abi, frogVaultAbi } from "@/abi";
import {
  DEFAULT_SPREAD_BPS,
  DEFAULT_MAX_FEED_AGE_SECONDS,
  MAX_TOKEN_SPREAD_BPS,
  findFeed,
  findToken,
  type ChainConfig,
} from "@/config/chains";
import type { VaultState } from "@/lib/chainReads";
import { errorMessage } from "@/lib/errors";
import { useTx } from "@/lib/hooks";
import { wasSubmitted } from "@/lib/tx";
import { buildSetupPreview, type SetupPreview } from "@/lib/preview";
import { describeRevert } from "@/lib/revert";
import { V3_FEE_TIERS } from "@/lib/route";
import {
  buildFloorSimulation,
  buildSetupCalls,
  decodeFloorSimulation,
  encodeMulticall,
  type FloorResult,
  type VaultCall,
} from "@/lib/vaultCalls";
import {
  buildWizardSetup,
  initialWizardForm,
  routesByHash,
  type WizardBuild,
  type WizardForm,
  type WizardSide,
  type WizardTokenRow,
} from "@/lib/wizard";
import { PreviewView } from "./PreviewView";
import { Callout, Section, TxStatus } from "./ui";

interface Review {
  formKey: string;
  build: WizardBuild;
  calls?: VaultCall[];
  preview?: SetupPreview;
  simulation?: { ok: true } | { ok: false; error: string };
}

export function SetupWizard({
  config,
  state,
  account,
  isOwner,
}: {
  config: ChainConfig;
  state: VaultState;
  account: Address;
  isOwner: boolean;
}) {
  const wagmiConfig = useConfig();
  const client = usePublicClient({ chainId: config.id });
  const tx = useTx();
  const [form, setForm] = useState<WizardForm>(() => initialWizardForm(config));
  const [review, setReview] = useState<Review | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [reviewError, setReviewError] = useState<string>();
  const [acknowledged, setAcknowledged] = useState(false);

  const formKey = JSON.stringify(form);
  const current = review?.formKey === formKey ? review : null;

  const update = (patch: (draft: WizardForm) => void) => {
    setForm((prev) => {
      const next = structuredClone(prev);
      patch(next);
      return next;
    });
    setAcknowledged(false);
  };

  const included = form.tokens.filter((t) => t.include);

  const runReview = async () => {
    if (!client) return;
    setReviewing(true);
    setReviewError(undefined);
    // A rebuilt preview can differ (expiry, grant ids, floors), so it needs a fresh acknowledgement.
    setAcknowledged(false);
    try {
      const [block, nextGrantId] = await Promise.all([
        client.getBlock(),
        client.readContract({ address: state.address, abi: frogVaultAbi, functionName: "nextGrantId" }),
      ]);
      const build = buildWizardSetup(form, {
        nowSeconds: block.timestamp,
        owner: account,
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

      // 1. The exact batch, simulated from the connected account against current state.
      let simulation: Review["simulation"];
      try {
        await client.call({ account, to: state.address, data: encodeMulticall(calls.map((c) => c.data)) });
        simulation = { ok: true };
      } catch (e) {
        simulation = { ok: false, error: describeRevert(e) };
      }

      // 2. For each new grant, the oracle floor for one max-size trade right after setup. Simulation only.
      const floors = await Promise.all(
        input.grants.map(async (g, i): Promise<FloorResult | { error: string }> => {
          try {
            const sim = buildFloorSimulation(calls, [g], nextGrantId + BigInt(i));
            const result = await client.call({ account, to: state.address, data: sim.data });
            if (!result.data) return { error: "empty simulation result" };
            return decodeFloorSimulation(result.data, sim.floorOffset)[0];
          } catch (e) {
            return { error: describeRevert(e) };
          }
        }),
      );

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
        nowSeconds: block.timestamp,
        tokenMeta,
        feedLabel: (f) => findFeed(config, f)?.description,
        adapterLabel: (a) => config.adapters.find((x) => x.address.toLowerCase() === a.toLowerCase())?.label,
        routesByHash: routesByHash(build.grants),
        existingTokenConfig: (t) =>
          state.tokens.find((v) => v.address.toLowerCase() === t.toLowerCase())?.config,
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
    if (!current?.calls || !current.simulation?.ok) return;
    const data = current.calls.map((c) => c.data);
    const outcome = await tx.run(config.id, () =>
      writeContract(wagmiConfig, {
        chainId: config.id,
        address: state.address,
        abi: frogVaultAbi,
        functionName: "multicall",
        args: [data],
      }),
    );
    if (wasSubmitted(outcome)) {
      // A submitted batch is spent, even when its receipt was not seen: re-signing it could create duplicate grants
      // with a second, independent budget. Require a fresh preview against the new chain state.
      setReview(null);
      setAcknowledged(false);
    }
  };

  const canSign =
    isOwner && !!current?.calls && current.simulation?.ok === true && acknowledged && !tx.busy && !reviewing;

  return (
    <>
      <Section title="1. Adapter">
        <p className="small muted">
          <code>setAdapter(adapter, true)</code>. Grants can only use enabled adapters.
        </p>
        <label className="field">
          Adapter address
          <input
            value={form.adapter}
            onChange={(e) => update((f) => void (f.adapter = e.target.value))}
            placeholder="0x…"
            list={`adapters-${config.id}`}
          />
          <datalist id={`adapters-${config.id}`}>
            {config.adapters.map((a) => (
              <option key={a.address} value={a.address}>
                {a.label}
              </option>
            ))}
          </datalist>
        </label>
        {config.adapters.length === 0 && (
          <Callout tone="warn">No adapter is configured for {config.name}. Set it in the environment or paste it.</Callout>
        )}
      </Section>

      <Section title="2. Token whitelist">
        <p className="small muted">
          <code>setTokens</code>. Per token: Chainlink USD feed, max spread below the oracle value (recommended{" "}
          {DEFAULT_SPREAD_BPS} bps, cap {MAX_TOKEN_SPREAD_BPS}), and max feed age (default {DEFAULT_MAX_FEED_AGE_SECONDS / 3600}
          h = heartbeat + 1h). Stock feeds stop updating outside market hours, so trades revert until a fresh update.
        </p>
        <datalist id={`feeds-${config.id}`}>
          {config.feeds.map((f) => (
            <option key={f.address} value={f.address}>
              {f.description}
            </option>
          ))}
        </datalist>
        {form.tokens.map((row, i) => (
          <TokenRowEditor
            key={row.address}
            config={config}
            row={row}
            onChange={(patch) => update((f) => patch(f.tokens[i]))}
          />
        ))}
        <CustomTokenAdder
          config={config}
          existing={form.tokens.map((t) => t.address.toLowerCase())}
          onAdd={(row) => update((f) => void f.tokens.push(row))}
        />
      </Section>

      <Section title="3. Stock Trader grants">
        <p className="small muted">
          <code>grant</code>. A buy grant (stable → stock) and a sell grant (stock → stable), each limited to the single
          Uniswap v3 route <code>tokenIn | fee | tokenOut</code>. Default Farmhands act only when both tokens are
          oracle-checked with spreads at or below {DEFAULT_SPREAD_BPS} bps.
        </p>
        <div className="grid2">
          <label className="field">
            Farmhand operator
            <input
              value={form.grant.operator}
              onChange={(e) => update((f) => void (f.grant.operator = e.target.value))}
              placeholder="0x… operator signer address"
            />
          </label>
          <label className="field">
            Expiry (days from now)
            <input
              inputMode="decimal"
              value={form.grant.expiryDays}
              onChange={(e) => update((f) => void (f.grant.expiryDays = e.target.value))}
            />
          </label>
          <label className="field">
            Stable token
            <select
              value={form.grant.stableToken}
              onChange={(e) => update((f) => void (f.grant.stableToken = e.target.value))}
            >
              <option value="">Choose…</option>
              {included.map((t) => (
                <option key={t.address} value={t.address}>
                  {t.symbol}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Stock token
            <select
              value={form.grant.stockToken}
              onChange={(e) => update((f) => void (f.grant.stockToken = e.target.value))}
            >
              <option value="">Choose…</option>
              {included.map((t) => (
                <option key={t.address} value={t.address}>
                  {t.symbol}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Uniswap v3 pool fee
            <select
              value={form.grant.fee}
              onChange={(e) => update((f) => void (f.grant.fee = Number(e.target.value)))}
            >
              {V3_FEE_TIERS.map((fee) => (
                <option key={fee} value={fee}>
                  {fee} ({(fee / 10_000).toFixed(2)}%)
                </option>
              ))}
            </select>
          </label>
        </div>
        <SideEditor
          title="Buy grant"
          unit={included.find((t) => t.address === form.grant.stableToken)?.symbol ?? "stable"}
          side={form.grant.buy}
          onChange={(patch) => update((f) => patch(f.grant.buy))}
        />
        <SideEditor
          title="Sell grant"
          unit={included.find((t) => t.address === form.grant.stockToken)?.symbol ?? "stock"}
          side={form.grant.sell}
          onChange={(patch) => update((f) => patch(f.grant.sell))}
        />
      </Section>

      <Section title="4. Review and sign">
        <p className="small muted">
          One owner transaction: <code>vault.multicall([setAdapter, setTokens, grant])</code>. Review builds the exact
          calldata, simulates it from your account, and computes the oracle floor for one max-size trade per grant.
          Editing any field above invalidates the review.
        </p>
        <button type="button" onClick={runReview} disabled={reviewing || !client}>
          {reviewing ? "Building preview…" : current ? "Rebuild preview" : "Build preview"}
        </button>
        {reviewError && <Callout tone="danger">Preview failed: {reviewError}</Callout>}
        {review && !current && <Callout tone="info">The form changed since the last preview. Build it again.</Callout>}
        {current && (
          <>
            {current.build.errors.length > 0 && (
              <Callout tone="danger">
                <strong>Fix these before signing:</strong>
                <ul>
                  {current.build.errors.map((e) => (
                    <li key={e}>{e}</li>
                  ))}
                </ul>
              </Callout>
            )}
            {current.build.warnings.length > 0 && (
              <Callout tone="warn">
                <ul>
                  {current.build.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              </Callout>
            )}
            {current.simulation && !current.simulation.ok && (
              <Callout tone="danger">Simulation reverted: {current.simulation.error}</Callout>
            )}
            {current.simulation?.ok && <Callout tone="info">Simulation of the exact batch succeeded.</Callout>}
            {current.preview && <PreviewView preview={current.preview} />}
            {current.preview && (
              <label className="check">
                <input type="checkbox" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} />I
                reviewed every call above and want to sign exactly this batch.
              </label>
            )}
            {!isOwner && <Callout tone="warn">Only the vault owner can sign this batch.</Callout>}
            <button type="button" onClick={sign} disabled={!canSign}>
              Sign setup transaction
            </button>
          </>
        )}
        <TxStatus config={config} state={tx.state} />
      </Section>
    </>
  );
}

function TokenRowEditor({
  config,
  row,
  onChange,
}: {
  config: ChainConfig;
  row: WizardTokenRow;
  onChange: (patch: (r: WizardTokenRow) => void) => void;
}) {
  const feed = findFeed(config, row.feed);
  return (
    <fieldset className={`token-row ${row.include ? "" : "excluded"}`}>
      <legend>
        <label className="check">
          <input
            type="checkbox"
            checked={row.include}
            onChange={(e) => onChange((r) => void (r.include = e.target.checked))}
          />
          <strong>{row.symbol}</strong> <span className="mono small">{row.address}</span>
          {row.decimals !== undefined && <span className="muted small"> · {row.decimals} decimals</span>}
        </label>
      </legend>
      {row.note && <p className="small muted">{row.note}</p>}
      {row.include && (
        <>
          <div className="grid3">
            <label className="field">
              Chainlink USD feed
              <input
                value={row.feed}
                onChange={(e) => onChange((r) => void (r.feed = e.target.value))}
                placeholder="0x… feed address"
                list={`feeds-${config.id}`}
                disabled={row.disableOracle}
              />
              <span className="small muted">{feed ? feed.description : row.feed ? "Not in config: verify" : ""}</span>
            </label>
            <label className="field">
              Max spread (bps)
              <input
                inputMode="numeric"
                value={row.spreadBps}
                onChange={(e) => onChange((r) => void (r.spreadBps = e.target.value))}
                disabled={row.disableOracle}
              />
            </label>
            <label className="field">
              Max feed age (hours)
              <input
                inputMode="decimal"
                value={row.maxAgeHours}
                onChange={(e) => onChange((r) => void (r.maxAgeHours = e.target.value))}
                disabled={row.disableOracle}
              />
              <span className="small muted">
                {Number.isFinite(Number(row.maxAgeHours)) ? `${Math.round(Number(row.maxAgeHours) * 3600)} s` : ""}
              </span>
            </label>
          </div>
          <details className="advanced">
            <summary>Advanced</summary>
            <label className="check">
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
              Disable the oracle check for {row.symbol} (unsafe)
            </label>
            {row.disableOracle && (
              <Callout tone="danger">
                <p>
                  With the oracle check disabled, swaps involving {row.symbol} have <strong>no price protection</strong>{" "}
                  from the vault. The only bound is the minimum output the operator chooses, and a pool owner or hook
                  can take almost all of the trade. Default Farmhands will refuse every grant that uses {row.symbol}.
                </p>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={row.confirmDisable}
                    onChange={(e) => onChange((r) => void (r.confirmDisable = e.target.checked))}
                  />
                  I understand that swaps with {row.symbol} will have no oracle price protection and that default
                  Farmhands will refuse this token.
                </label>
              </Callout>
            )}
          </details>
        </>
      )}
    </fieldset>
  );
}

function SideEditor({
  title,
  unit,
  side,
  onChange,
}: {
  title: string;
  unit: string;
  side: WizardSide;
  onChange: (patch: (s: WizardSide) => void) => void;
}) {
  return (
    <fieldset className="token-row">
      <legend>
        <label className="check">
          <input type="checkbox" checked={side.enabled} onChange={(e) => onChange((s) => void (s.enabled = e.target.checked))} />
          <strong>{title}</strong> <span className="muted small">(amounts in {unit})</span>
        </label>
      </legend>
      {side.enabled && (
        <div className="grid2">
          <label className="field">
            Per-trade cap ({unit})
            <input inputMode="decimal" value={side.perTrade} onChange={(e) => onChange((s) => void (s.perTrade = e.target.value))} />
          </label>
          <label className="field">
            Total budget ({unit})
            <input inputMode="decimal" value={side.budget} onChange={(e) => onChange((s) => void (s.budget = e.target.value))} />
          </label>
        </div>
      )}
    </fieldset>
  );
}

function CustomTokenAdder({
  config,
  existing,
  onAdd,
}: {
  config: ChainConfig;
  existing: string[];
  onAdd: (row: WizardTokenRow) => void;
}) {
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
    <div className="row">
      <input
        aria-label="Custom token address"
        placeholder="Add another ERC-20 by address (0x…)"
        value={address}
        onChange={(e) => setAddress(e.target.value)}
      />
      <button type="button" className="secondary" onClick={add} disabled={busy}>
        Add token
      </button>
      {error && <span className="error small">{error}</span>}
    </div>
  );
}
