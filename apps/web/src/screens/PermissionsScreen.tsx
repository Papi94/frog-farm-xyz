"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useId, useRef, useState } from "react";
import { getAddress, isAddress, type Address, type Hex } from "viem";
import { useConfig, usePublicClient } from "wagmi";
import { writeContract } from "wagmi/actions";
import { erc20Abi, frogVaultAbi } from "@/abi";
import { art, farmhands } from "@/art/manifest";
import { vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { PreviewView } from "@/components/PreviewView";
import { PermitSideEditor } from "@/components/PermitSideEditor";
import { FlowDoneScene, FlowInFlightCard, FlowRevertedCard, FlowUnconfirmedCard } from "@/components/SignedFlowState";
import { SpotArt } from "@/components/SpotArt";
import { PermitStamp } from "@/components/PermitStamp";
import {
  AddressText,
  FieldError,
  fieldErrorProps,
  Notice,
  PoliteStatus,
  Receipt,
  TxStatus,
} from "@/components/ui";
import { OwnerActionNote, useVaultScope, VaultGate, type VaultScope } from "@/components/VaultGate";
import { DEFAULT_MAX_FEED_AGE_SECONDS, DEFAULT_SPREAD_BPS, MAX_TOKEN_SPREAD_BPS, findFeed, findToken, type ChainConfig } from "@/config/chains";
import { adapterInfo, knownAdapters } from "@/lib/adapters";
import type { VaultState } from "@/lib/chainReads";
import { errorMessage } from "@/lib/errors";
import { formatDuration, formatUtc } from "@/lib/format";
import { useTx } from "@/lib/hooks";
import {
  extractConfirmedGrants,
  nextStepAfter,
  txFlowPhase,
  txHashOf,
  type ConfirmedGrantEvent,
} from "@/lib/journey";
import { applyPermitPreset, PERMIT_PRESETS, permitProtection, permitSentence, protectionText, readPermitLimits, storedPermitSentence, type PermitPreset } from "@/lib/permit";
import { buildSetupPreview, type SetupPreview } from "@/lib/preview";
import { describeRevert } from "@/lib/revert";
import { amountText, tokenMeta as reportTokenMeta } from "@/lib/tokens";
import { checkSetupRouteAvailability, routeAvailabilityText, type RouteAvailability } from "@/lib/routeAvailability";
import { hasHooks, isDynamicFee, V3_FEE_TIERS, type RouteEncoding } from "@/lib/route";
import { wasSubmitted } from "@/lib/tx";
import { buildFloorSimulation, buildSetupCalls, decodeFloorSimulation, encodeMulticall, type FloorResult, type VaultCall } from "@/lib/vaultCalls";
import {
  buildWizardSetup,
  initialWizardForm,
  routesByHash,
  wizardExpiry,
  type WizardBuild,
  type WizardForm,
  type WizardTokenRow,
} from "@/lib/wizard";

interface Review {
  formKey: string;
  build: WizardBuild;
  calls?: VaultCall[];
  preview?: SetupPreview;
  routeChecks?: RouteAvailability[];
  simulation?: { ok: true } | { ok: false; error: string } | { skipped: string };
}

const ENCODING_LABEL: Record<RouteEncoding, string> = {
  "uniswap-v3-path": "Uniswap v3 packed path (tokenIn | fee | tokenOut)",
  "uniswap-v4-poolkey": "Uniswap v4 exact PoolKey (abi.encode, 160 bytes)",
  "token-pair": "OracleSwapAdapter pair (abi.encodePacked(tokenIn, tokenOut))",
};

export function PermissionsScreen() {
  const scope = useVaultScope();
  const customOperator = useSearchParams().get("operator") === "custom";
  return (
    <>
      <header className="permit-page-heading permit-hero-banner">
        <div className="permit-hero-lead">
          <SpotArt asset={art.contractScrollSeal} className="permit-hero-scroll" />
          <div>
            <p className="eyebrow">PERMISSIONS · CONTRACT DESK</p>
            <h1>Set trading permissions</h1>
            {scope.vault && (
              <p>
                Hire a Farmhand with strict on-chain limits for vault <strong>{scope.name}</strong> <span aria-hidden="true">·</span> {scope.config.name}
              </p>
            )}
          </div>
        </div>
        {scope.vault && (
          <Link className="game-btn game-btn-wood game-btn-sm" href={vaultHref("/revoke", scope.vault)}>
            <Icon name="gate" /> Revoke permissions
          </Link>
        )}
      </header>
      <VaultGate scope={scope}>
        {(state) => <Wizard key={`${scope.config.id}:${state.address}:${customOperator}`} scope={scope} state={state} customOperator={customOperator} />}
      </VaultGate>
    </>
  );
}

function Wizard({ scope, state, customOperator }: { scope: VaultScope; state: VaultState; customOperator: boolean }) {
  const { config } = scope;
  const wagmiConfig = useConfig();
  const client = usePublicClient({ chainId: config.id });
  const tx = useTx();
  const farmhand = farmhands[config.farmhand];
  const operatorAddress = config.farmhandOperator;
  const knownOperator = operatorAddress?.toLowerCase() === scope.account?.toLowerCase() || operatorAddress?.toLowerCase() === state.address.toLowerCase()
    ? undefined : operatorAddress;
  const [operatorMode, setOperatorMode] = useState<"known" | "custom">(customOperator || !knownOperator ? "custom" : "known");
  const [form, setForm] = useState<WizardForm>(() => {
    const initial = initialWizardForm(config);
    applyPermitPreset(initial, "Standard");
    if (!customOperator && knownOperator) initial.grant.operator = knownOperator;
    return initial;
  });
  const [preset, setPreset] = useState<PermitPreset | "Custom">("Standard");
  const reviewPanel = useRef<HTMLElement>(null);
  const transactionStatus = useRef<HTMLDivElement>(null);
  const fieldId = useId();
  const adjust = useRef<HTMLDetailsElement>(null);
  const advanced = useRef<HTMLDetailsElement>(null);
  const exactReceipt = useRef<HTMLDetailsElement>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [reviewError, setReviewError] = useState<string>();
  const [acknowledged, setAcknowledged] = useState(false);
  const [completion, setCompletion] = useState<
    | { kind: "confirmed"; hash: Hex; grants: ConfirmedGrantEvent[]; operatorName: string; isKnownFarmhand: boolean }
    | { kind: "unconfirmed"; hash: Hex; expectedFirstId: bigint; operatorName: string; isKnownFarmhand: boolean; error: string }
    | { kind: "reverted"; hash?: Hex; error: string }
    | null
  >(null);
  const [checkingAgain, setCheckingAgain] = useState(false);

  const formKey = JSON.stringify(form);
  const current = review?.formKey === formKey ? review : null;
  const errors = current?.build.errors ?? [];
  const operatorError = errors.find((error) => error.startsWith("Grant: enter the Farmhand operator") || error.startsWith("Grant: the operator cannot"));
  const stableError = errors.find((error) => error.startsWith("Grant: choose a stable token"));
  const assetError = errors.find((error) => error.startsWith("Grant: choose a stock token"));
  const expiryError = errors.find((error) => error.startsWith("Grant: expiry"));
  const adapterError = errors.find((error) => error.startsWith("Adapter:") || error.startsWith("setAdapter:"));
  const included = form.tokens.filter((t) => t.include);
  const findIncluded = (address: string) => included.find((row) => row.address.toLowerCase() === address.toLowerCase());
  const stable = findIncluded(form.grant.stableToken);
  const asset = findIncluded(form.grant.stockToken);
  const activePair = [stable, stable === asset ? undefined : asset].filter((row): row is WizardTokenRow => row !== undefined);
  const name = operatorMode === "custom" ? "Your operator" : farmhand.name;
  const draftExpiry = wizardExpiry(form.grant.expiryDays, state.nowSeconds);
  const reviewed = current?.preview ? current.build.input : undefined;
  const protectionFor = (address: string) => reviewed?.tokens.find((row) => row.token.toLowerCase() === address.toLowerCase())?.config;
  const draftProtection = (row?: WizardTokenRow) => row && ({
    oracleCheckDisabled: row.disableOracle,
    maxSpreadBps: row.spreadBps.trim() && isAddress(row.feed.trim(), { strict: false }) ? Number(row.spreadBps) : Number.NaN,
  });
  const protection = reviewed && stable && asset
    ? permitProtection(protectionFor(stable.address), protectionFor(asset.address))
    : permitProtection(draftProtection(stable), draftProtection(asset));
  const summary = stable && asset && stable.address !== asset.address
    ? (["buy", "sell"] as const).flatMap((side) => {
        if (!form.grant[side].enabled) return [];
        const [input, output] = side === "buy" ? [stable, asset] : [asset, stable];
        const exact = reviewed?.grants.find((grant) => grant.tokenIn.toLowerCase() === input.address.toLowerCase());
        const limits = exact ?? readPermitLimits(form.grant[side], input.decimals);
        if (!limits || draftExpiry === undefined) {
          return [{ side, text: `Enter valid ${side} limits and expiry to finish this permit.` }];
        }
        return [{ side, text: permitSentence({ name, limits, input, output, side, expiry: { days: form.grant.expiryDays, at: exact?.expiry ?? draftExpiry } }) }];
      })
    : [];
  const otherUnprotected = included.filter((row) => row.disableOracle && (summary.length === 0 || !activePair.includes(row)));

  const update = (patch: (draft: WizardForm) => void, selectedPreset: PermitPreset | "Custom" = preset) => {
    setPreset(selectedPreset);
    setForm((prev) => {
      const next = structuredClone(prev);
      patch(next);
      return next;
    });
    setAcknowledged(false);
  };

  const openLayer = (layer: HTMLDetailsElement | null) => {
    if (!layer) return;
    layer.open = true;
    layer.querySelector("summary")?.focus();
  };

  const pickOperator = (mode: "known" | "custom") => {
    if (mode === operatorMode) return;
    setOperatorMode(mode);
    update((draft) => { draft.grant.operator = mode === "known" ? knownOperator ?? "" : ""; });
  };

  const pickPairToken = (key: "stableToken" | "stockToken", next: string) => update((draft) => {
    const previous = draft.grant[key];
    draft.grant[key] = next;
    const stillUsed = [draft.grant.stableToken, draft.grant.stockToken];
    for (const row of draft.tokens) {
      if (row.address === next) row.include = true;
      if (row.address === previous && !stillUsed.includes(previous)) row.include = false;
    }
  });

  const runReview = async () => {
    setReviewing(true);
    setReview(null);
    setReviewError(undefined);
    requestAnimationFrame(() => reviewPanel.current?.focus());
    // A rebuilt preview can differ (expiry, grant ids, floors), so it needs a fresh acknowledgement.
    setAcknowledged(false);
    try {
      if (!client) throw new Error("Could not connect to the chain RPC.");
      const [nowSeconds, nextGrantId] = await Promise.all([
        client.getBlock().then((b) => b.timestamp),
        client.readContract({ address: state.address, abi: frogVaultAbi, functionName: "nextGrantId" }),
      ]);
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
      let routeChecks: RouteAvailability[] | undefined;
      if (!scope.account) {
        simulation = { skipped: "Connect the owner wallet to simulate." };
      } else {
        // 1. The exact batch, simulated from the connected account against current state.
        try {
          await client.call({ account: scope.account, to: state.address, data: encodeMulticall(calls.map((c) => c.data)) });
          simulation = { ok: true };
        } catch (e) {
          simulation = { ok: false, error: describeRevert(e) };
        }
        const routeRead = simulation.ok ? checkSetupRouteAvailability({
          config, owner: scope.account, vault: state.address, firstGrantId: nextGrantId, setupCalls: calls, grants: build.grants,
        }) : undefined;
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
        routeChecks = await routeRead;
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
      setReview({ formKey, build, calls, preview, simulation, routeChecks });
    } catch (e) {
      setReviewError(errorMessage(e));
    } finally {
      setReviewing(false);
    }
  };

  const sign = async () => {
    if (!current?.calls || !current.simulation || !("ok" in current.simulation) || !current.simulation.ok) return;
    transactionStatus.current?.focus();
    const expectedFirstId = state.nextGrantId;
    const operatorName = name;
    const isKnownFarmhand = operatorMode === "known";
    const data = current.calls.map((c) => c.data);
    const outcome = await tx.run(config.id, () =>
      writeContract(wagmiConfig, { chainId: config.id, address: state.address, abi: frogVaultAbi, functionName: "multicall", args: [data] }),
    );
    if (wasSubmitted(outcome)) {
      // A submitted batch is spent, even when its receipt was not seen: re-signing it could create duplicate grants
      // with a second, independent budget. Require an explicit fresh draft instead of silently reopening the form.
      setReview(null);
      setAcknowledged(false);
      if (outcome.kind === "confirmed") {
        const grants = extractConfirmedGrants(outcome.receipt, state.address);
        setCompletion({ kind: "confirmed", hash: outcome.hash, grants, operatorName, isKnownFarmhand });
        void scope.state.refetch();
      } else if (outcome.kind === "unconfirmed") {
        setCompletion({
          kind: "unconfirmed",
          hash: outcome.hash,
          expectedFirstId,
          operatorName,
          isKnownFarmhand,
          error: outcome.error,
        });
      } else if (outcome.kind === "reverted") {
        setCompletion({ kind: "reverted", hash: outcome.hash, error: "Transaction reverted on-chain." });
      }
    }
  };

  const phase = txFlowPhase(tx.state);
  const inFlightHash = txHashOf(tx.state);
  const nextLinks = nextStepAfter("hire", state.address);
  const companionArt = config.testnet
    ? art.restingFarmhand
    : config.farmhand === "hash"
      ? art.hashAtWork
      : art.blueChipAtWork;

  const resetForAnother = () => {
    setCompletion(null);
    setReview(null);
    setAcknowledged(false);
    tx.reset();
  };

  const checkUnconfirmed = async () => {
    if (completion?.kind !== "unconfirmed") return;
    setCheckingAgain(true);
    try {
      const refreshed = await scope.state.refetch();
      const landed = (refreshed.data?.grants ?? []).filter((g) => g.id >= completion.expectedFirstId);
      if (landed.length > 0) {
        setCompletion({
          kind: "confirmed",
          hash: completion.hash,
          grants: landed.map((g) => ({
            grantId: g.id,
            operator: g.operator,
            tokenIn: g.tokenIn,
            tokenOut: g.tokenOut,
            maxAmountPerTrade: g.maxAmountPerTrade,
            totalBudget: g.totalBudget,
            expiry: g.expiry,
            windowSeconds: g.windowSeconds,
            maxExecutionsPerWindow: g.maxExecutionsPerWindow,
          })),
          operatorName: completion.operatorName,
          isKnownFarmhand: completion.isKnownFarmhand,
        });
      }
    } finally {
      setCheckingAgain(false);
    }
  };

  if (phase === "in-flight") {
    return (
      <div ref={transactionStatus} tabIndex={-1} role="group" aria-label="Transaction status">
        <FlowInFlightCard
          config={config}
          status={tx.state.status === "pending" ? "pending" : "signing"}
          hash={inFlightHash}
          artwork={art.contractScrollSeal}
        />
      </div>
    );
  }

  if (completion?.kind === "confirmed") {
    const readbackLines = completion.grants.map((ev) => {
      const onChain = state.grants.find((g) => g.id === ev.grantId);
      if (onChain) {
        return {
          id: ev.grantId.toString(),
          text: storedPermitSentence(completion.operatorName, onChain, state, config),
        };
      }
      const inMeta = reportTokenMeta(state, ev.tokenIn, config);
      const outMeta = reportTokenMeta(state, ev.tokenOut, config);
      const ratePart =
        ev.maxExecutionsPerWindow && ev.windowSeconds
          ? `, ${ev.maxExecutionsPerWindow} trades every ${formatDuration(ev.windowSeconds)}`
          : "";
      return {
        id: ev.grantId.toString(),
        text: `${completion.operatorName} may trade ${inMeta.symbol} → ${outMeta.symbol}: up to ${amountText(ev.maxAmountPerTrade, inMeta)} a trade, ${amountText(ev.totalBudget, inMeta)} total${ratePart}, until ${formatUtc(ev.expiry).replace("T", " ").replace(/Z$/, " UTC")}.`,
      };
    });

    return (
      <div ref={transactionStatus} tabIndex={-1} role="group" aria-label="Transaction status">
        <FlowDoneScene
          config={config}
          hash={completion.hash}
          eyebrow="Permissions sealed on-chain"
          title={`${completion.operatorName} is hired!`}
          artwork={art.contractScrollSeal}
          companionArt={companionArt}
          summary={
            readbackLines.length > 0 ? (
              <ul className="flow-done-list">
                {readbackLines.map((line) => (
                  <li key={line.id}>
                    <strong>Grant #{line.id}:</strong> {line.text}
                  </li>
                ))}
              </ul>
            ) : (
              <p>
                Your trading permissions for <strong>{completion.operatorName}</strong> are now enforced on-chain by vault{" "}
                <strong>{scope.name}</strong>.
              </p>
            )
          }
          details={
            config.testnet && completion.isKnownFarmhand ? (
              <p className="small muted">
                {completion.operatorName} is now on your plot (Not working yet until the hosted testnet runner starts). Your vault enforces every limit on-chain.
              </p>
            ) : undefined
          }
          primary={nextLinks.primary}
          secondary={nextLinks.secondary}
          onAgain={{ label: "Add another permit", onClick: resetForAnother }}
        />
      </div>
    );
  }

  if (completion?.kind === "unconfirmed") {
    return (
      <div ref={transactionStatus} tabIndex={-1} role="group" aria-label="Transaction status">
        <FlowUnconfirmedCard
          config={config}
          hash={completion.hash}
          detail={completion.error}
          checking={checkingAgain}
          onCheckAgain={() => void checkUnconfirmed()}
          fallback={nextLinks.secondary}
        />
      </div>
    );
  }

  if (completion?.kind === "reverted") {
    return (
      <div ref={transactionStatus} tabIndex={-1} role="group" aria-label="Transaction status">
        <FlowRevertedCard
          config={config}
          hash={completion.hash}
          error={completion.error}
          onReset={resetForAnother}
          resetLabel="Build a fresh contract"
        />
      </div>
    );
  }

  const simulationOk = current?.simulation !== undefined && "ok" in current.simulation && current.simulation.ok;
  const reviewMessage = reviewing ? "Building the exact transaction preview."
    : reviewError ? `Preview failed: ${reviewError}`
    : current?.simulation && "skipped" in current.simulation ? current.simulation.skipped
    : current?.simulation && "ok" in current.simulation && !current.simulation.ok ? `Simulation reverted: ${current.simulation.error}`
    : simulationOk ? "Simulation of the exact batch succeeded." : "";
  const canSign = scope.ownerActions && !!current?.calls && simulationOk && acknowledged && !tx.busy && !reviewing;
  const adapter = adapterInfo(config, form.adapter);
  const v4Pool = config.uniswapV4?.pools[form.grant.v4Pool];

  return (
    <>
      <OwnerActionNote scope={scope} />
      {config.routeUnavailable && (
        <aside className="scarecrow-caveat" aria-label="Price Guard heads-up">
          <SpotArt asset={art.priceScarecrow} className="scarecrow-caveat-art" />
          <div>
            <strong>Price Guard heads-up on {config.name}</strong>
            <p>
              &ldquo;This test pool&apos;s price is far from the real Chainlink price, so I&apos;d block buy trades here to keep your vault safe. You can still build, simulate, and sign permissions normally.&rdquo;
            </p>
            <small className="muted">{config.routeUnavailable}</small>
          </div>
        </aside>
      )}
      <section className="permit-slip" aria-labelledby="permit-title">
        <div className="permit-slip-head">
          <div>
            <h2 id="permit-title">Work contract for {operatorMode === "custom" ? "your operator" : name}{stable && asset && stable.address !== asset.address ? `: ${stable.symbol} ⇄ ${asset.symbol}` : ""}</h2>
            <p>Pick a Farmhand, a token pair, and how careful or busy they may be. Buy and sell caps stay separate.</p>
          </div>
          <PermitStamp draft>{current?.preview ? "Exact preview ready" : "Draft contract"}</PermitStamp>
        </div>
        <div className="permit-setup-fields">
          <fieldset className="permit-farmhand-picker">
            <legend>Farmhand</legend>
            <div className="permit-farmhand-choice">
              <label>
                <input type="radio" name="permit-farmhand" checked={operatorMode === "known"} disabled={!knownOperator} onChange={() => pickOperator("known")} />
                <SpotArt asset={config.testnet ? art.restingFarmhand : config.farmhand === "hash" ? art.hashAvatar : art.blueChipAvatar} />
                <span>
                  <strong>{farmhand.name}</strong>
                  <small>{farmhand.template}{config.testnet ? " · Not working yet" : ""}</small>
                </span>
              </label>
              <div className="permit-farmhand-operator">
                {knownOperator
                  ? <small>Operator <AddressText address={knownOperator} /></small>
                  : <small>Operator not configured for {config.name}.</small>}
              </div>
            </div>
            <label className="permit-custom-choice">
              <input type="radio" name="permit-farmhand" checked={operatorMode === "custom"} onChange={() => pickOperator("custom")} />
              Bring your own agent (custom operator)
            </label>
          </fieldset>
          <div className="form-grid permit-pair-fields">
            <label className="field">
              <span>Stable token</span>
              <select {...fieldErrorProps(`${fieldId}-stable`, stableError)} value={form.grant.stableToken} onChange={(e) => pickPairToken("stableToken", e.target.value)}>
                <option value="">Choose…</option>
                {form.tokens.filter((row) => row.include || row.feed).map((t) => (
                  <option key={t.address} value={t.address}>
                    {t.symbol}
                  </option>
                ))}
              </select>
              <FieldError id={`${fieldId}-stable`} message={stableError} />
            </label>
            <label className="field">
              <span>Traded asset</span>
              <select {...fieldErrorProps(`${fieldId}-asset`, assetError)} value={form.grant.stockToken} onChange={(e) => pickPairToken("stockToken", e.target.value)}>
                <option value="">Choose…</option>
                {form.tokens.filter((row) => row.include || row.feed).map((t) => (
                  <option key={t.address} value={t.address}>
                    {t.symbol}
                  </option>
                ))}
              </select>
              <FieldError id={`${fieldId}-asset`} message={assetError} />
            </label>
          </div>
        </div>
        <div className="permit-summary">
          {summary.length ? (
            <ul>
              {summary.map((line) => <li key={line.side}>{line.text}</li>)}
            </ul>
          ) : <p>{stable && asset && stable.address !== asset.address ? "No trading permissions selected." : "Choose two different tokens."}</p>}
          {summary.length > 0 && (
            <p className={protection.kind === "unprotected" ? "permit-unprotected" : "muted"}>{protectionText(protection)}</p>
          )}
          {summary.length > 0 && !reviewed && <p className="small muted">The draft expiry uses the vault snapshot. Review fixes the date for signing.</p>}
          {otherUnprotected.length > 0 && (
            <p className="permit-unprotected">Unprotected tokens in this batch: {otherUnprotected.map((row) => row.symbol).join(", ")}. Default Farmhands refuse them.</p>
          )}
        </div>
        <fieldset className="permit-presets">
          <legend>Limits</legend>
          <div className="ws-segment">
            {(Object.keys(PERMIT_PRESETS) as PermitPreset[]).map((option) => (
              <button key={option} type="button" className={`ws-segment-btn ${preset === option ? "is-active" : ""}`} aria-pressed={preset === option}
                onClick={() => update((form) => applyPermitPreset(form, option), option)}>
                {option}
              </button>
            ))}
          </div>
          {preset === "Custom" && <small className="muted">Custom settings</small>}
        </fieldset>
        <div className="permit-simple-controls">
          <button type="button" className="game-btn game-btn-gold" onClick={runReview} disabled={reviewing || tx.busy}>
            <Icon name="permit" /> {reviewing ? "Building exact preview…" : current ? "Rebuild preview" : "Read the fine print & sign"}
          </button>
          <div className="permit-layer-links">
            <button type="button" onClick={() => openLayer(adjust.current)}>Adjust</button>
            <button type="button" disabled={reviewing || tx.busy} onClick={() => current?.preview ? openLayer(exactReceipt.current) : void runReview()}>
              Show exactly what I&apos;m signing
            </button>
            <button type="button" onClick={() => openLayer(advanced.current)}>Advanced</button>
          </div>
        </div>
      </section>

      <details className="permit-layer" ref={adjust} open={customOperator || undefined}>
        <summary>Adjust limits</summary>
        <div className="permit-layer-body">
          {operatorMode === "custom" && (
            <label className="field permit-custom-operator">
              <span>Operator address</span>
              <input {...fieldErrorProps(`${fieldId}-operator`, operatorError)} value={form.grant.operator} placeholder="0x… operator signer address" onChange={(e) => update((f) => void (f.grant.operator = e.target.value))} />
              <FieldError id={`${fieldId}-operator`} message={operatorError} />
              <small>A separate signer the Farmhand uses. Never your owner wallet.</small>
            </label>
          )}
          <div className="form-grid">
            <label className="field">
              <span>Expiry (days from now)</span>
              <input {...fieldErrorProps(`${fieldId}-expiry`, expiryError)} inputMode="decimal" value={form.grant.expiryDays} onChange={(e) => update((f) => void (f.grant.expiryDays = e.target.value), "Custom")} />
              <FieldError id={`${fieldId}-expiry`} message={expiryError} />
              <small>After expiry, the operator can no longer trade. Standard: {PERMIT_PRESETS.Standard.expiryDays} days.</small>
            </label>
            {activePair.map((row) => (
              <label key={row.address} className="field">
                <span>{row.symbol} spread (bps)</span>
                <input inputMode="numeric" value={row.spreadBps}
                  onChange={(event) => update((f) => void (f.tokens.find((token) => token.address === row.address)!.spreadBps = event.target.value), "Custom")} />
                <small>Added to the other token&apos;s spread. Standard: {DEFAULT_SPREAD_BPS} bps per token.</small>
              </label>
            ))}
          </div>
          <div className="grid-2 permit-limit-grid">
            <PermitSideEditor sideKey="buy" validate={errors.some((error) => /^(Buy|grant\[)/.test(error))} decimals={stable?.decimals} from={stable?.symbol ?? "stable token"} side={form.grant.buy} onChange={(patch) => update((f) => patch(f.grant.buy), "Custom")} />
            <PermitSideEditor sideKey="sell" validate={errors.some((error) => /^(Sell|grant\[)/.test(error))} decimals={asset?.decimals} from={asset?.symbol ?? "asset"} side={form.grant.sell} onChange={(patch) => update((f) => patch(f.grant.sell), "Custom")} />
          </div>
        </div>
      </details>

      <details className="permit-layer" ref={advanced}>
        <summary>Advanced settings</summary>
        <div className="permit-layer-body">
          <section className="card flow-form-sheet">
            <div className="flow-form-kicker">
              <Icon name="tools" /> STEP 1 · ADAPTER
            </div>
            <h2>Adapter and route</h2>
            <p className="muted">
              <code>setAdapter(adapter, true)</code>. Grants can only use enabled adapters, and the vault checks the adapter again at execution.
            </p>
            <div className="form-grid">
              <label className="field">
                <span>Adapter address</span>
                <input
                  {...fieldErrorProps(`${fieldId}-adapter`, adapterError)}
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
                <FieldError id={`${fieldId}-adapter`} message={adapterError} />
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
            {adapter?.demoOnly && <Notice kind="warning">{adapter.label} is a testnet adapter that fills from its own inventory. Never enable it in a production vault.</Notice>}
            <div className="form-grid">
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
          </section>

          <section className="card flow-form-sheet">
            <div className="flow-form-kicker">
              <Icon name="leaf" /> STEP 2 · TOKEN WHITELIST
            </div>
            <h2>Token whitelist and price feeds</h2>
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
              <TokenRowEditor key={row.address} config={config} row={row} errors={errors} onChange={(patch) => update((f) => patch(f.tokens[i]), "Custom")} />
            ))}
            <CustomTokenAdder config={config} existing={form.tokens.map((t) => t.address.toLowerCase())} onAdd={(row) => update((f) => void f.tokens.push(row))} />
          </section>

        </div>
      </details>

      <PoliteStatus>{reviewMessage}</PoliteStatus>
      <section className="permit-review" ref={reviewPanel} tabIndex={-1} aria-label="Transaction review" hidden={!reviewing && !review && !reviewError && tx.state.status === "idle"}>
        {reviewing && <Notice>Building the exact transaction preview…</Notice>}
        {reviewError && <Notice kind="danger" announce={false}>Preview failed: {reviewError}</Notice>}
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
          <Notice kind="danger" announce={false}>Simulation reverted: {current.simulation.error}</Notice>
        )}
        {simulationOk && <Notice kind="success">Simulation of the exact batch succeeded.</Notice>}
        {current?.routeChecks?.map((check) => (
          <Notice key={check.side} kind={check.cap.kind === "passes" ? "info" : "warning"}>
            {routeAvailabilityText(check,
              reportTokenMeta(state, check.tokenIn, config), reportTokenMeta(state, check.tokenOut, config))}
          </Notice>
        ))}
        {current?.preview?.warnings.map((warning) => <Notice key={warning} kind="danger">{warning}</Notice>)}
        {current?.preview && (
          <>
            <details className="permit-layer" ref={exactReceipt} open>
              <summary>Exact transaction receipt</summary>
              <div className="permit-layer-body">
                <Receipt
                  eyebrow={`Owner transaction · ${config.name}`}
                  title="Setup transaction"
                  rows={[
                    ["Signer", scope.account ? <AddressText key="s" address={scope.account} full /> : "Not connected"],
                    ["Vault", <AddressText key="v" config={config} address={state.address} full />],
                    ["Owner functions granted", "None"],
                  ]}
                  footer="Review builds the exact calldata, simulates it from your account, and computes the oracle floor for one max-size trade per grant."
                />
                <PreviewView preview={current.preview} showWarnings={false} />
              </div>
            </details>
            <div className="permit-sign">
              <label className="flow-check">
                <input type="checkbox" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} />
                <span>I reviewed every call, token setting, grant limit, rate limit and route hash, and want to sign exactly this batch.</span>
              </label>
              <button type="button" className="game-btn game-btn-gold" onClick={sign} disabled={!canSign}>
                <Icon name="permit" /> Seal &amp; sign permit
              </button>
            </div>
          </>
        )}
        <div ref={transactionStatus} tabIndex={-1} role="group" aria-label="Transaction status">
          <TxStatus config={config} state={tx.state} seal="granted" />
        </div>
      </section>
    </>
  );
}

function TokenRowEditor({ config, row, errors, onChange }: {
  config: ChainConfig; row: WizardTokenRow; errors: readonly string[]; onChange: (patch: (r: WizardTokenRow) => void) => void;
}) {
  const id = useId();
  const rowErrors = errors.filter((error) => error.startsWith(`${row.symbol || row.address}:`));
  const feedError = rowErrors.find((error) => /feed (?:is not an address|for this token)/.test(error));
  const spreadError = rowErrors.find((error) => error.includes("max spread"));
  const ageError = rowErrors.find((error) => error.includes("max feed age"));
  const confirmationError = rowErrors.find((error) => error.includes("tick the confirmation"));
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
                {...fieldErrorProps(`${id}-feed`, feedError)}
                value={row.feed}
                placeholder="0x… feed address"
                list={`feeds-${config.id}`}
                disabled={row.disableOracle}
                onChange={(e) => onChange((r) => void (r.feed = e.target.value))}
              />
              <FieldError id={`${id}-feed`} message={feedError} />
              <small>{feed ? feed.description : row.feed ? "Not in config: verify it quotes this token in USD" : ""}</small>
            </label>
            <label className="field">
              <span>Max spread</span>
              <div className="flow-input-unit">
                <input {...fieldErrorProps(`${id}-spread`, spreadError)} inputMode="numeric" value={row.spreadBps} disabled={row.disableOracle} onChange={(e) => onChange((r) => void (r.spreadBps = e.target.value))} />
                <span>bps</span>
              </div>
              <FieldError id={`${id}-spread`} message={spreadError} />
            </label>
            <label className="field">
              <span>Max feed age</span>
              <div className="flow-input-unit">
                <input {...fieldErrorProps(`${id}-age`, ageError)} inputMode="decimal" value={row.maxAgeHours} disabled={row.disableOracle} onChange={(e) => onChange((r) => void (r.maxAgeHours = e.target.value))} />
                <span>hours</span>
              </div>
              <FieldError id={`${id}-age`} message={ageError} />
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
                    <input {...fieldErrorProps(`${id}-confirm`, confirmationError)} type="checkbox" checked={row.confirmDisable} onChange={(e) => onChange((r) => void (r.confirmDisable = e.target.checked))} />
                    <span>I understand that swaps with {row.symbol} will have no oracle price protection and that default Farmhands will refuse this token.</span>
                    <FieldError id={`${id}-confirm`} message={confirmationError} />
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

function CustomTokenAdder({ config, existing, onAdd }: { config: ChainConfig; existing: string[]; onAdd: (row: WizardTokenRow) => void }) {
  const errorId = useId();
  const client = usePublicClient({ chainId: config.id });
  const [address, setAddress] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const add = async () => {
    if (busy) return;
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
        <input {...fieldErrorProps(errorId, error)} aria-label="Custom token address" placeholder="0x… token address" value={address} readOnly={busy} onChange={(e) => {
          setAddress(e.target.value);
          setError(undefined);
        }} />
        <FieldError id={errorId} message={error} />
      </label>
      <button type="button" className="btn btn-secondary" onClick={add} aria-disabled={busy}>
        Add token
      </button>
      <PoliteStatus>{busy ? "Reading the token." : error ?? ""}</PoliteStatus>
    </div>
  );
}
