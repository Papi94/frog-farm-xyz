"use client";

import Link from "next/link";
import { useId, useMemo, useRef, useState, type ReactNode } from "react";
import type { Address, Hex } from "viem";
import { art } from "@/art/manifest";
import { DEFAULT_MAX_FEED_AGE_SECONDS, DEFAULT_SPREAD_BPS, MAX_TOKEN_SPREAD_BPS, type ChainConfig, type TokenInfo } from "@/config/chains";
import { getHireRegistry } from "@/config/hireRegistry";
import type { HirePreparationCheck } from "@/farmhands/settings/prepare";
import type { SettingsTransaction } from "@/farmhands/settings/transaction";
import type { VaultState } from "@/lib/chainReads";
import { validateCustomOperatorAddress } from "@/lib/customBasketSetup";
import type { CurrentSettingsViewState } from "@/lib/currentSettingsState";
import {
  farmhandAvailabilityStatus,
  hostedAvailabilityForChain,
  routeUnavailableNotice,
  STRATEGY_ROSTER,
} from "@/lib/farmhandRoster";
import { formatDuration, formatUtc, shortAddress } from "@/lib/format";
import {
  applyHirePreset,
  buildCanonicalSettings,
  buildHireContractHeadline,
  COMFORT_DEFAULTS,
  createInitialHireDraft,
  deriveBasketAssetChecks,
  describeTrigger,
  splitHireBasketByTarget,
  summarizeHireTotals,
  trenchDiggerBuyCap,
  validateHireSettings,
  type BasketAssetCheck,
  type ComfortTier,
  type HireBasketRow,
  type HireFarmhandId,
  type HireSettingsDraft,
  type TrenchDiggerTrigger,
} from "@/lib/hireSettings";
import { useHeartbeat } from "@/lib/indexer/heartbeat";
import type { ConfirmedGrantEvent, NextStepLink } from "@/lib/journey";
import type { RouteAvailability } from "@/lib/routeAvailability";
import { amountText, tokenMeta as reportTokenMeta } from "@/lib/tokens";
import { CurrentSettingsNotice } from "./CurrentSettingsNotice";
import { Icon } from "./icons";
import { PermitStamp } from "./PermitStamp";
import { PreviewView } from "./PreviewView";
import { FlowDoneScene, FlowInFlightCard, FlowRevertedCard, FlowUnconfirmedCard } from "./SignedFlowState";
import { SpotArt } from "./SpotArt";
import { AddressText, FieldError, fieldErrorProps, Kv, Notice, PoliteStatus, Receipt, Status, TokenChip, TxStatus } from "./ui";
import type { SetupPreview } from "@/lib/preview";
import type { TxState } from "@/lib/tx";

export interface HireReviewSnapshot {
  key: string;
  errors: readonly string[];
  warnings: readonly string[];
  preview?: SetupPreview;
  routeChecks?: readonly RouteAvailability[];
  checks?: readonly HirePreparationCheck[];
  limitsStatement?: string;
  transaction?: SettingsTransaction;
  canSign?: boolean;
  estimatedFee?: string;
  simulation?: { ok: true } | { ok: false; error: string } | { skipped: string };
}

export type HireCompletionState =
  | {
      kind: "confirmed";
      hash: Hex;
      grants: ConfirmedGrantEvent[];
      operatorName: string;
      isKnownFarmhand: boolean;
      settingsSchemaId?: string;
      settingsHash?: Hex;
      hireConfirmedAtMs?: number;
      assetCount: number;
    }
  | {
      kind: "unconfirmed";
      hash: Hex;
      expectedFirstId: bigint;
      operatorName: string;
      isKnownFarmhand: boolean;
      error: string;
    }
  | { kind: "reverted"; hash?: Hex; error: string }
  | null;

export interface HireWorkspaceProps {
  config: ChainConfig;
  vaultName: string;
  state: VaultState;
  account?: Address;
  ownerActions: boolean;
  knownOperator?: Address;
  initialFarmhand?: HireFarmhandId;
  /** Renders existing owner-action note banner. */
  ownerNote?: ReactNode;
  /** Renders existing Advanced adapter/token-feed disclosure body wired to live state. */
  advancedBody?: ReactNode;
  /** Custom operator address + setter when farmhand === "custom". */
  customOperatorAddress: string;
  onCustomOperatorChange: (next: string) => void;
  /** Controlled draft synchronized with the parent transaction builder. */
  draft: HireSettingsDraft;
  onDraftChange: (updater: (prev: HireSettingsDraft) => HireSettingsDraft) => void;
  /** Current on-chain Farmhand settings status (verified, retry, unavailable, or none). */
  currentSettingsState: CurrentSettingsViewState;
  retryingCurrentSettings?: boolean;
  onRetryCurrentSettings?: () => void;
  /** Present when this vault already has an active hosted Farmhand (one hosted Farmhand per vault). */
  activeHostedFarmhand?: {
    name: string;
    grantCount: number;
    onStop: () => void;
  };
  /** Present when older omitted grants are still being paged or failed to read, holding hosted hire/Stop. */
  hostedGrantsHold?: {
    loading: boolean;
    error?: string;
    fetching: boolean;
    onRetry: () => void;
  };
  hasOtherVault?: boolean;
  /** Review, simulation, and signing callbacks wired to the live vault multicall. */
  review: HireReviewSnapshot | null;
  reviewing: boolean;
  reviewError?: string;
  acknowledged: boolean;
  onAcknowledgedChange: (checked: boolean) => void;
  onBuildReview: () => void;
  onSign: () => void;
  txState: TxState;
  txBusy: boolean;
  inFlightPhase: boolean;
  inFlightHash?: Hex;
  completion: HireCompletionState;
  checkingAgain: boolean;
  onCheckAgain: () => void;
  onReset: () => void;
  nextLinks: { primary: NextStepLink; secondary: NextStepLink };
}

function isStableToken(token: TokenInfo): boolean {
  return /USD/i.test(token.symbol);
}

const MIX_COLORS = ["#3a7d44", "#c89428", "#4e7fa8", "#a95c38", "#6d5f9c", "#3e8b7d", "#b5697a", "#7f8f3b", "#5c6c84", "#c77d3b", "#4e8a64", "#916b4a"];

const STATUS_KIND: Record<BasketAssetCheck["status"], "success" | "warning" | "neutral"> = {
  ready: "success",
  "blocked-price": "warning",
  "feed-stale": "warning",
  "not-deployed": "neutral",
};

/**
 * Redesigned Hire Workspace:
 * Simple first (pick Farmhand -> drop assets into basket -> pick comfort -> read one sentence & sign),
 * with progressive disclosure for Adjust, Read the fine print (canonical JSON + hash + multicall), and Advanced.
 */
export function selectHireComfort(onDraftChange: HireWorkspaceProps["onDraftChange"], tier: ComfortTier) {
  onDraftChange((draft) => applyHirePreset(draft, tier));
}

export function HireWorkspace({
  config,
  vaultName,
  state,
  account,
  ownerActions,
  knownOperator,
  ownerNote,
  advancedBody,
  customOperatorAddress,
  onCustomOperatorChange,
  draft,
  onDraftChange,
  currentSettingsState,
  retryingCurrentSettings,
  onRetryCurrentSettings,
  activeHostedFarmhand,
  hostedGrantsHold,
  hasOtherVault = false,
  review,
  reviewing,
  reviewError,
  acknowledged,
  onAcknowledgedChange,
  onBuildReview,
  onSign,
  txState,
  txBusy,
  inFlightPhase,
  inFlightHash,
  completion,
  checkingAgain,
  onCheckAgain,
  onReset,
  nextLinks,
}: HireWorkspaceProps) {
  const fieldId = useId();
  const adjustRef = useRef<HTMLDetailsElement>(null);
  const finePrintRef = useRef<HTMLDetailsElement>(null);
  const advancedRef = useRef<HTMLDetailsElement>(null);
  const reviewPanelRef = useRef<HTMLElement>(null);
  const [expandedAsset, setExpandedAsset] = useState<string | null>(null);
  const [copiedHash, setCopiedHash] = useState(false);
  const [copiedCalldata, setCopiedCalldata] = useState(false);

  const registry = useMemo(() => getHireRegistry(config), [config]);
  const rosterById = useMemo(
    () => new Map(registry.roster.map((entry) => [entry.id === "bring-your-own" ? "custom" : entry.id, entry])),
    [registry],
  );
  const tokens = useMemo(() => {
    if (draft.farmhand !== "custom" && registry.settlement) {
      return [registry.settlement, ...registry.assets];
    }
    return config.tokens;
  }, [draft.farmhand, registry, config.tokens]);
  const stableOptions = useMemo(() => {
    if (draft.farmhand !== "custom" && registry.settlement) {
      return [registry.settlement];
    }
    return tokens.filter(isStableToken);
  }, [draft.farmhand, registry, tokens]);
  const marketOptions = useMemo(
    () => tokens.filter((t) => t.address.toLowerCase() !== draft.stableAddress.toLowerCase()),
    [tokens, draft.stableAddress],
  );

  const selectedStable = stableOptions.find((t) => t.address.toLowerCase() === draft.stableAddress.toLowerCase());
  const validationIssues = useMemo(
    () => validateHireSettings(draft, { chainId: config.id, stableDecimals: selectedStable?.decimals }),
    [draft, config.id, selectedStable?.decimals],
  );
  const blockingIssues = validationIssues.filter((i) => i.severity === "error");
  const issueByField = (field: string) => blockingIssues.find((i) => i.field === field)?.message;
  const settingsBundle = useMemo(() => buildCanonicalSettings(draft, config.id), [draft, config.id]);
  const confirmedHire = completion?.kind === "confirmed" && completion.hireConfirmedAtMs !== undefined ? completion : undefined;
  const firstHeartbeat = useHeartbeat(config, confirmedHire ? state.address : undefined, {
    hireConfirmedAtMs: confirmedHire?.hireConfirmedAtMs, verifiedSettingsHash: confirmedHire?.settingsHash,
  });
  const signedFirstCheck = confirmedHire && firstHeartbeat.data?.planId?.toLowerCase() === confirmedHire.hash.toLowerCase() &&
    firstHeartbeat.verifiedReports.some(({ result }) => result.status === "verified" && result.settingsHash === confirmedHire.settingsHash);
  const totals = useMemo(() => summarizeHireTotals(draft, selectedStable?.decimals), [draft, selectedStable?.decimals]);
  const derivedBuyCap = draft.farmhand === "trench-digger" ? trenchDiggerBuyCap(draft, selectedStable?.decimals) : undefined;
  const headline = useMemo(() => buildHireContractHeadline(draft), [draft]);

  const assetChecks = useMemo(
    () =>
      deriveBasketAssetChecks({
        config,
        state,
        basket: draft.basket,
        routeChecks: review?.routeChecks,
      }),
    [config, state, draft.basket, review?.routeChecks],
  );

  const checkByAddr = useMemo(
    () => new Map(assetChecks.map((c) => [c.address.toLowerCase(), c])),
    [assetChecks],
  );

  const customOpCheck =
    draft.farmhand === "custom"
      ? validateCustomOperatorAddress({
          rawAddress: customOperatorAddress,
          vault: state.address,
          account,
          hostedOperator: config.farmhandOperator,
        })
      : ({ valid: true as const } as const);
  const customAddrValid = customOpCheck.valid;
  const customTargetsHosted = !customOpCheck.valid && Boolean(customOpCheck.isHostedOperator);

  const activeStrategy = STRATEGY_ROSTER.find((s) => s.id === draft.farmhand) ?? STRATEGY_ROSTER[0];
  const farmhandLabel = draft.farmhand === "custom" ? "Your operator" : activeStrategy.name;

  const openDisclosure = (el: HTMLDetailsElement | null) => {
    if (!el) return;
    el.open = true;
    el.querySelector("summary")?.focus();
  };

  const selectFarmhand = (nextId: HireFarmhandId) => {
    if (nextId === draft.farmhand) return;
    const stable = stableOptions.find((t) => t.address.toLowerCase() === draft.stableAddress.toLowerCase()) ?? stableOptions[0];
    const currentAssets = draft.basket
      .map((row) => marketOptions.find((t) => t.address.toLowerCase() === row.address.toLowerCase()))
      .filter((t): t is TokenInfo => Boolean(t));
    const seedAssets = currentAssets.length > 0 ? currentAssets : marketOptions.slice(0, 1);
    onDraftChange(() => createInitialHireDraft({ farmhand: nextId, stable, initialAssets: seedAssets, comfort: draft.comfort }));
  };

  const toggleAssetInBasket = (token: TokenInfo) => {
    onDraftChange((prev) => {
      const exists = prev.basket.some((r) => r.address.toLowerCase() === token.address.toLowerCase());
      let nextRows: HireBasketRow[];
      if (exists) {
        nextRows = prev.basket.filter((r) => r.address.toLowerCase() !== token.address.toLowerCase());
      } else if (prev.farmhand === "weathervane") {
        const cap = String(Math.max(1, Math.round(prev.totalPerTradeUsd)));
        const budget = String(Math.max(1, Math.round(prev.totalBudgetUsd)));
        nextRows = [
          {
            address: token.address,
            symbol: token.symbol,
            decimals: token.decimals,
            targetPct: prev.riskOnSharePct,
            trimAbovePct: Math.min(80, prev.riskOnSharePct + 15),
            buyCap: cap,
            buyBudget: budget,
            sellCap: cap,
            sellBudget: budget,
          },
        ];
      } else {
        if (prev.basket.length >= 12) return prev;
        const count = prev.basket.length + 1;
        const defaultTarget = Math.max(5, Math.min(35, Math.floor(80 / count)));
        nextRows = [
          ...prev.basket,
          {
            address: token.address,
            symbol: token.symbol,
            decimals: token.decimals,
            targetPct: defaultTarget,
            trimAbovePct: Math.min(80, defaultTarget + 15),
            buyCap: String(Math.max(1, Math.round(prev.totalPerTradeUsd / count))),
            buyBudget: String(Math.max(1, Math.round(prev.totalBudgetUsd / count))),
            sellCap: "1",
            sellBudget: "5",
          },
        ];
      }
      const split = splitHireBasketByTarget({ ...prev, basket: nextRows });
      return {
        ...prev,
        basket: split,
      };
    });
  };

  const updateRow = (address: Address, patch: Partial<HireBasketRow>) => {
    onDraftChange((prev) => {
      const updated = prev.basket.map((r) =>
        r.address.toLowerCase() === address.toLowerCase() ? { ...r, ...patch } : r,
      );
      const resplit =
        patch.targetPct !== undefined
          ? splitHireBasketByTarget({ ...prev, basket: updated })
          : updated;
      return { ...prev, basket: resplit };
    });
  };

  const addTrigger = (kind: TrenchDiggerTrigger["kind"]) => {
    onDraftChange((prev) => {
      if (prev.triggers.length >= 6) return prev;
      const nextTrigger: TrenchDiggerTrigger =
        kind === "drop24hPct"
          ? { kind: "drop24hPct", pct: 5 }
          : kind === "belowHighPct"
            ? { kind: "belowHighPct", days: 14, pct: 10 }
            : { kind: "belowAvgPct", days: 30, pct: 7 };
      return { ...prev, triggers: [...prev.triggers, nextTrigger] };
    });
  };

  // Phase 1: In-flight signing / confirmation screen
  if (inFlightPhase) {
    return (
      <FlowInFlightCard
        config={config}
        status={txState.status === "pending" ? "pending" : "signing"}
        hash={inFlightHash}
        artwork={art.contractScrollSeal}
      />
    );
  }

  // Phase 2: Confirmed done scene listing every permit created + settings saved
  if (completion?.kind === "confirmed") {
    const readbackLines = completion.grants.map((ev) => {
      const inMeta = reportTokenMeta(state, ev.tokenIn, config);
      const outMeta = reportTokenMeta(state, ev.tokenOut, config);
      const ratePart =
        ev.maxExecutionsPerWindow && ev.windowSeconds
          ? `, up to ${ev.maxExecutionsPerWindow} trades every ${formatDuration(ev.windowSeconds)}`
          : "";
      return {
        id: ev.grantId.toString(),
        text: `${completion.operatorName} may swap ${inMeta.symbol} to ${outMeta.symbol}: up to ${amountText(ev.maxAmountPerTrade, inMeta)} per trade, ${amountText(ev.totalBudget, inMeta)} total${ratePart}, until ${formatUtc(ev.expiry).replace("T", " ").replace(/Z$/, " UTC")}.`,
      };
    });

    return (
      <FlowDoneScene
        config={config}
        hash={completion.hash}
        eyebrow="Permissions sealed on-chain"
        title={`${completion.operatorName} is hired!`}
        artwork={art.contractScrollSeal}
        companionArt={activeStrategy.restingArt}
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
              Your permissions for <strong>{completion.operatorName}</strong> across {completion.assetCount}{" "}
              {completion.assetCount === 1 ? "asset" : "assets"} are now enforced on-chain by vault{" "}
              <strong>{vaultName}</strong>.
            </p>
          )
        }
        details={
          <div className="stack">
            {completion.settingsSchemaId && completion.settingsHash && (
              <p className="small muted">
                Settings saved: <strong>{completion.settingsSchemaId}</strong> · hash{" "}
                <span className="mono">{shortAddress(completion.settingsHash)}</span>
              </p>
            )}
            {confirmedHire && (
              <p className="small muted" role="status">
                {signedFirstCheck ? "First signed Farmhand check verified." : firstHeartbeat.unavailableMessage ??
                  (firstHeartbeat.error ? "Couldn’t read the first Farmhand check." : "Waiting for the first signed Farmhand check.")}
              </p>
            )}
            {config.routeUnavailable ? (
              <Notice kind="warning">{routeUnavailableNotice(config)}</Notice>
            ) : (
              config.testnet &&
              completion.isKnownFarmhand && !confirmedHire && (
                <p className="small muted">
                  {completion.operatorName} is set up on your vault. Waiting for the hosted testnet runner to start. Your vault enforces every limit on-chain.
                </p>
              )
            )}
          </div>
        }
        primary={nextLinks.primary}
        secondary={nextLinks.secondary}
        onAgain={completion.isKnownFarmhand ? undefined : { label: "Set another operator permission", onClick: onReset }}
      />
    );
  }

  if (completion?.kind === "unconfirmed") {
    return (
      <FlowUnconfirmedCard
        config={config}
        hash={completion.hash}
        detail={completion.error}
        checking={checkingAgain}
        onCheckAgain={onCheckAgain}
        fallback={nextLinks.secondary}
      />
    );
  }

  if (completion?.kind === "reverted") {
    return (
      <FlowRevertedCard
        config={config}
        hash={completion.hash}
        error={completion.error}
        onReset={onReset}
        resetLabel="Build a fresh contract"
      />
    );
  }

  const simulationOk = review?.simulation !== undefined && "ok" in review.simulation && review.simulation.ok;
  const reviewAllowsSign = review?.canSign ?? simulationOk;
  const activeRegistryEntry = rosterById.get(draft.farmhand);
  const farmhandUnavailable = activeRegistryEntry !== undefined && activeRegistryEntry.availability !== "available";
  const targetsHostedOperator = draft.farmhand !== "custom" || customTargetsHosted;
  const blockedByHostedHold = Boolean(hostedGrantsHold && targetsHostedOperator);
  const blockedByExistingHosted = Boolean(activeHostedFarmhand && targetsHostedOperator);
  const hasBlockingValidation =
    blockingIssues.length > 0 || !customAddrValid || farmhandUnavailable || blockedByHostedHold || blockedByExistingHosted;
  const reviewDisabledReason = customTargetsHosted
    ? customOpCheck.error
    : blockedByHostedHold
      ? hostedGrantsHold!.error
        ? `Could not check all permissions on this vault: ${hostedGrantsHold!.error}. Try again before hiring.`
        : "Checking older permissions on this vault before hiring…"
      : blockedByExistingHosted
        ? `This vault already has ${activeHostedFarmhand!.name} working. Stop ${activeHostedFarmhand!.name} first, or use another vault.`
        : farmhandUnavailable
          ? activeRegistryEntry?.availability === "coming-soon"
            ? `${activeStrategy.name} is coming soon on ${config.name}.`
            : `${activeStrategy.name} is unavailable for hire on ${config.name}.`
          : hasBlockingValidation
            ? blockingIssues[0]?.message ?? (!customOpCheck.valid ? customOpCheck.error : "Enter a valid separate operator address.")
            : !knownOperator && draft.farmhand !== "custom"
              ? `Operator not configured for ${config.name} yet.`
              : undefined;
  const signDisabledReason = !ownerActions
    ? `Connect the vault owner wallet on ${config.name} to sign.`
    : hasBlockingValidation
      ? reviewDisabledReason ?? "Fix the highlighted settings first."
      : !review?.preview
        ? "Review permissions and simulate first."
        : !simulationOk || !reviewAllowsSign
          ? "Simulation and all blocking chain checks must pass before signing."
          : !acknowledged
            ? "Tick the confirmation box after reviewing the fine print."
            : undefined;
  const canSign = !signDisabledReason && !txBusy && !reviewing;

  const riskOnSharePct = Math.max(0, Math.min(100, Math.round(draft.riskOnSharePct)));
  const cashSharePct = Math.max(0, 100 - riskOnSharePct);

  return (
    <div className="hire-workspace">
      {ownerNote}

      {hostedGrantsHold && targetsHostedOperator && (
        <Notice kind={hostedGrantsHold.error ? "danger" : "info"}>
          <div className="current-settings-retry">
            <span>
              {hostedGrantsHold.error
                ? `Couldn't read all permissions on this vault: ${hostedGrantsHold.error}. Retry before hiring or stopping.`
                : "Checking older permissions on this vault before hiring or stopping…"}
            </span>
            {hostedGrantsHold.error && (
              <button
                type="button"
                className="btn btn-secondary btn-small"
                disabled={hostedGrantsHold.fetching}
                onClick={hostedGrantsHold.onRetry}
              >
                {hostedGrantsHold.fetching ? "Checking…" : "Try again"}
              </button>
            )}
          </div>
        </Notice>
      )}

      {activeHostedFarmhand && targetsHostedOperator && (
        <Notice kind="warning">
          <div className="stack">
            <p>
              <strong>
                This vault already has {activeHostedFarmhand.name} working. Stop {activeHostedFarmhand.name} first, or use another vault.
              </strong>
            </p>
            <div className="actions">
              <button
                type="button"
                className="btn btn-danger btn-small"
                disabled={!ownerActions}
                onClick={activeHostedFarmhand.onStop}
              >
                <Icon name="gate" /> Stop {activeHostedFarmhand.name}
              </button>
              <Link className="game-btn game-btn-wood game-btn-sm" href={hasOtherVault ? "/" : "/deploy"}>
                Use another vault
              </Link>
              {hasOtherVault && (
                <Link className="text-link small" href="/deploy">
                  Create new vault <Icon name="arrow" />
                </Link>
              )}
            </div>
          </div>
        </Notice>
      )}

      <CurrentSettingsNotice
        state={currentSettingsState}
        retrying={retryingCurrentSettings}
        onRetry={onRetryCurrentSettings}
        context="hire"
      />

      {config.routeUnavailable && (
        <aside className="price-guard-caveat" aria-label="Price check heads-up">
          <SpotArt asset={art.priceGuardScale} className="price-guard-caveat-art" />
          <div>
            <strong>Price check heads-up on {config.name}</strong>
            <p>
              This test pool&apos;s price is far from the Chainlink price. The price check blocks buys on-chain. You can still build, simulate, and sign permissions.
            </p>
            <small className="muted">{config.routeUnavailable}</small>
          </div>
        </aside>
      )}

      {/* MAIN SIMPLE CONTRACT DESK */}
      <section className="permit-slip hire-desk" aria-labelledby="hire-desk-title">
        <div className="permit-slip-head">
          <div>
            <span className="barn-kicker">ONE SIGNATURE · PERMISSIONS + SETTINGS</span>
            <h2 id="hire-desk-title">Hire {farmhandLabel}</h2>
            <p>
              {draft.farmhand === "weathervane"
                ? "Pick a Farmhand, choose your market, set a comfort level, and review permissions."
                : "Pick a Farmhand, choose assets for your basket, set a comfort level, and review permissions."}
            </p>
          </div>
          <PermitStamp draft>{review?.preview ? "Exact preview ready" : "Draft permissions"}</PermitStamp>
        </div>

        {/* STEP 1: PICK A FARMHAND */}
        <fieldset className="hire-step-block">
          <legend className="hire-step-legend">
            <span className="home-beat-num">1</span> Pick a Farmhand
          </legend>
          <div className="hire-farmhand-grid" role="group" aria-label="Choose Farmhand">
            {STRATEGY_ROSTER.map((item) => {
              const selected = draft.farmhand === item.id;
              const regEntry = rosterById.get(item.id);
              const unavailable = regEntry !== undefined && regEntry.availability !== "available";
              const availabilityBadge = farmhandAvailabilityStatus(item, regEntry?.availability, config.name).badgeLabel;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={selected}
                  className={`hire-fh-option ${selected ? "is-selected" : ""} ${unavailable || item.comingLater ? "is-coming-later" : ""}`}
                  onClick={() => selectFarmhand(item.id)}
                >
                  <SpotArt asset={item.activeArt} className="hire-fh-art" />
                  <span className="hire-fh-copy">
                    <strong>{item.name}</strong>
                    <small>{availabilityBadge}</small>
                    <span className="hire-fh-tag">{item.tagline}</span>
                  </span>
                </button>
              );
            })}
          </div>

          {draft.farmhand === "custom" ? (
            <label className="field hire-custom-op">
              <span>Outside operator address</span>
              <input
                {...fieldErrorProps(`${fieldId}-custom-op`, !customOpCheck.valid ? customOpCheck.error : undefined)}
                value={customOperatorAddress}
                placeholder="0x… separate operator signer address"
                onChange={(e) => onCustomOperatorChange(e.target.value)}
              />
              {!customOpCheck.valid && (
                <FieldError id={`${fieldId}-custom-op`} message={customOpCheck.error} />
              )}
              <small className="muted">
                Bring your own agent tooling is coming soon. You can still set permissions for a separate operator address manually; your vault enforces every cap and price floor on-chain.
              </small>
            </label>
          ) : draft.farmhand === "blue-chip" ? (
            <p className="small muted hire-op-line">
              Blue Chip is our Base mainnet stocks specialist, coming later. Choose Weathervane or Trench Digger to set permissions today.
            </p>
          ) : (
            <p className="small muted hire-op-line">
              {knownOperator ? (
                <>
                  Scoped operator <AddressText address={knownOperator} /> · Schema{" "}
                  <span className="mono">{activeStrategy.schemaId}</span>
                  {hostedAvailabilityForChain(config) ? ` · ${hostedAvailabilityForChain(config)}` : ""}
                </>
              ) : (
                `Operator not deployed on ${config.name} yet.`
              )}
            </p>
          )}
        </fieldset>

        {/* STEP 2: PICK MARKET */}
        <fieldset className="hire-step-block">
          <legend className="hire-step-legend">
            <span className="home-beat-num">2</span>{" "}
            {draft.farmhand === "weathervane" ? "Pick your market" : "Build your basket"}
            <span className="hire-step-count">
              {draft.farmhand === "weathervane" ? "1 asset · trend rider" : `${draft.basket.length} of 12 assets`}
            </span>
          </legend>

          <div className="hire-stable-row">
            <label className="field hire-stable-select">
              <span>Cash token for buys &amp; trims</span>
              <select
                value={draft.stableAddress}
                onChange={(e) => {
                  const chosen = stableOptions.find((t) => t.address.toLowerCase() === e.target.value.toLowerCase());
                  if (!chosen) return;
                  onDraftChange((prev) => ({
                    ...prev,
                    stableAddress: chosen.address,
                    stableSymbol: chosen.symbol,
                    basket: prev.basket.filter((r) => r.address.toLowerCase() !== chosen.address.toLowerCase()),
                  }));
                }}
              >
                {stableOptions.map((t) => (
                  <option key={t.address} value={t.address}>
                    {t.symbol} · {t.name}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="hire-seed-tray" role="group" aria-label="Available market assets">
            {marketOptions.map((token) => {
              const inBasket = draft.basket.some((r) => r.address.toLowerCase() === token.address.toLowerCase());
              return (
                <button
                  key={token.address}
                  type="button"
                  className={`hire-seed-packet ${inBasket ? "is-planted" : ""}`}
                  aria-pressed={inBasket}
                  onClick={() => toggleAssetInBasket(token)}
                >
                  <TokenChip symbol={token.symbol} size="sm" />
                  <span className="hire-seed-mark" aria-hidden="true">
                    {inBasket ? <Icon name="check" /> : <Icon name="plus" />}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Live visual risk-on share bar for Weathervane */}
          {draft.basket.length > 0 && draft.farmhand === "weathervane" && (
            <div className="hire-mix-wrap" aria-label="Target mix when trend is up">
              <div className="hire-mix-bar">
                <span
                  className="hire-mix-seg"
                  style={{
                    width: `${Math.max(2, riskOnSharePct)}%`,
                    backgroundColor: MIX_COLORS[0],
                  }}
                  title={`${draft.basket[0].symbol} ${riskOnSharePct}% when trend is up`}
                />
                {cashSharePct > 0 && (
                  <span
                    className="hire-mix-seg hire-mix-cash"
                    style={{ width: `${Math.min(100, cashSharePct)}%` }}
                    title={`${draft.stableSymbol} cash ${cashSharePct}% when trend is up`}
                  />
                )}
              </div>
              <div className="hire-mix-legend">
                <span>
                  {draft.basket[0].symbol} when trend is up <strong>{riskOnSharePct}%</strong>
                </span>
                <span>
                  {draft.stableSymbol} cash <strong>{cashSharePct}%</strong> · 100% cash when trend breaks
                </span>
              </div>
            </div>
          )}

          {/* Compact expandable basket rows — scales smoothly from 1 to 12 assets */}
          {draft.basket.length > 0 && (
            <div className="hire-basket-list" role="list" aria-label="Selected basket assets">
              {draft.basket.map((row, idx) => {
                const key = row.address.toLowerCase();
                const check = checkByAddr.get(key);
                const isOpen = expandedAsset === key;
                const rowIssues = validationIssues.filter((i) => i.assetAddress?.toLowerCase() === key);
                return (
                  <article key={row.address} className={`hire-basket-row ${isOpen ? "is-open" : ""}`} role="listitem">
                    <div className="hire-basket-row-head">
                      <button
                        type="button"
                        className="hire-basket-expand"
                        aria-expanded={isOpen}
                        onClick={() => setExpandedAsset(isOpen ? null : key)}
                      >
                        <span className="hire-color-dot" style={{ backgroundColor: MIX_COLORS[idx % MIX_COLORS.length] }} aria-hidden="true" />
                        <TokenChip symbol={row.symbol} size="sm" />
                        <span className="hire-row-summary">
                          {draft.farmhand === "weathervane"
                            ? `${draft.maDays}-day trend · ±${draft.hysteresisPct}% band · ${draft.riskOnSharePct}% share · Cap ${row.buyCap} ${draft.stableSymbol}`
                            : draft.farmhand === "trench-digger"
                              ? `Buy dips${derivedBuyCap === undefined ? "" : ` · Cap ${derivedBuyCap} ${draft.stableSymbol} per buy`}`
                              : `Buy cap ${row.buyCap} ${draft.stableSymbol} · Sell cap ${row.sellCap} ${row.symbol}`}
                        </span>
                        <span className="hire-row-trail">
                          {check && <Status label={check.label} kind={STATUS_KIND[check.status]} />}
                          <span className="hire-chevron" aria-hidden="true">
                            {isOpen ? "▴" : "▾"}
                          </span>
                        </span>
                      </button>
                      <button
                        type="button"
                        className="hire-row-remove"
                        aria-label={`Remove ${row.symbol} from basket`}
                        onClick={() =>
                          toggleAssetInBasket({
                            address: row.address,
                            symbol: row.symbol,
                            name: row.symbol,
                            decimals: row.decimals,
                            kind: "crypto",
                          })
                        }
                      >
                        <Icon name="close" />
                      </button>
                    </div>

                    {rowIssues.length > 0 && (
                      <div className="hire-inline-guidance">
                        {rowIssues.map((iss) => (
                          <div key={iss.id} className="hire-issue-pill">
                            <span>{iss.message}</span>
                            {iss.fix && (
                              <button type="button" className="hire-fix-btn" onClick={() => onDraftChange(iss.fix!.apply)}>
                                {iss.fix.label}
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}

                    {isOpen && (
                      <div className="hire-basket-row-detail">
                        {check && <p className="small muted">{check.detail}</p>}
                        {draft.farmhand === "weathervane" && (
                          <div className="hire-slider-pair">
                            <label className="field">
                              <span>Asset share when trend is up: {draft.riskOnSharePct}%</span>
                              <input
                                type="range"
                                min={10}
                                max={80}
                                value={draft.riskOnSharePct}
                                onChange={(e) => {
                                  const nextShare = Number(e.target.value);
                                  onDraftChange((prev) => ({
                                    ...prev,
                                    riskOnSharePct: nextShare,
                                    basket: prev.basket.map((r) => ({ ...r, targetPct: nextShare })),
                                  }));
                                }}
                              />
                            </label>
                            <label className="field">
                              <span>Trend flip buffer: ±{draft.hysteresisPct}%</span>
                              <input
                                type="range"
                                min={0}
                                max={10}
                                step={0.5}
                                value={draft.hysteresisPct}
                                onChange={(e) =>
                                  onDraftChange((prev) => ({ ...prev, hysteresisPct: Number(e.target.value) }))
                                }
                              />
                            </label>
                          </div>
                        )}

                        <div className="hire-cap-grid">
                          {draft.farmhand === "trench-digger" ? (
                            <div className="field">
                              <span>Signed cap per buy · {draft.stableSymbol}</span>
                              <output>{derivedBuyCap === undefined ? "Choose a valid buy size" : derivedBuyCap.toString()}</output>
                            </div>
                          ) : <label className="field">
                            <span>Buy cap per trade · {draft.stableSymbol}</span>
                            <input
                              {...fieldErrorProps(`${fieldId}-buy-cap-${key}`, rowIssues.find((i) => i.field === "buyCap")?.message)}
                              inputMode="decimal"
                              value={row.buyCap}
                              onChange={(e) => updateRow(row.address, { buyCap: e.target.value, manualOverride: true })}
                            />
                            <FieldError id={`${fieldId}-buy-cap-${key}`} message={rowIssues.find((i) => i.field === "buyCap")?.message} />
                          </label>}
                          <label className="field">
                            <span>Total buy budget · {draft.stableSymbol}</span>
                            <input
                              {...fieldErrorProps(`${fieldId}-buy-budget-${key}`, rowIssues.find((i) => i.field === "buyBudget")?.message)}
                              inputMode="decimal"
                              value={row.buyBudget}
                              onChange={(e) => updateRow(row.address, { buyBudget: e.target.value, manualOverride: true })}
                            />
                            <FieldError id={`${fieldId}-buy-budget-${key}`} message={rowIssues.find((i) => i.field === "buyBudget")?.message} />
                          </label>
                          {draft.farmhand !== "trench-digger" && (
                            <>
                              <label className="field">
                                <span>
                                  {draft.farmhand === "weathervane"
                                    ? `Sell cap per trade · USD value in ${row.symbol}`
                                    : `Sell cap per trade · ${row.symbol}`}
                                </span>
                                <input
                                  {...fieldErrorProps(`${fieldId}-sell-cap-${key}`, rowIssues.find((i) => i.field === "sellCap")?.message)}
                                  inputMode="decimal"
                                  value={row.sellCap}
                                  onChange={(e) => updateRow(row.address, { sellCap: e.target.value, manualOverride: true })}
                                />
                                <FieldError id={`${fieldId}-sell-cap-${key}`} message={rowIssues.find((i) => i.field === "sellCap")?.message} />
                              </label>
                              <label className="field">
                                <span>
                                  {draft.farmhand === "weathervane"
                                    ? `Total sell budget · USD value in ${row.symbol}`
                                    : `Total sell budget · ${row.symbol}`}
                                </span>
                                <input
                                  {...fieldErrorProps(`${fieldId}-sell-budget-${key}`, rowIssues.find((i) => i.field === "sellBudget")?.message)}
                                  inputMode="decimal"
                                  value={row.sellBudget}
                                  onChange={(e) => updateRow(row.address, { sellBudget: e.target.value, manualOverride: true })}
                                />
                                <FieldError id={`${fieldId}-sell-budget-${key}`} message={rowIssues.find((i) => i.field === "sellBudget")?.message} />
                              </label>
                            </>
                          )}
                        </div>
                        {draft.farmhand === "weathervane" && (
                          <small className="muted">
                            Sell amounts in USD convert to exact raw {row.symbol} limits at the live Chainlink price when you review.
                          </small>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </fieldset>

        {/* STEP 3: COMFORT LEVEL (SWAP-ONLY HIRING) */}
        <fieldset className="permit-presets hire-step-block">
          <legend className="hire-step-legend">
            <span className="home-beat-num">3</span> Comfort level
          </legend>
          <div className="ws-segment">
            {(["careful", "standard", "busy"] as const).map((tier) => (
              <button
                key={tier}
                type="button"
                className={`ws-segment-btn ${draft.comfort === tier ? "is-active" : ""}`}
                aria-pressed={draft.comfort === tier}
                onClick={() => selectHireComfort(onDraftChange, tier)}
              >
                {COMFORT_DEFAULTS[tier].label}
              </button>
            ))}
          </div>
          <small className="muted">{COMFORT_DEFAULTS[draft.comfort].summary}</small>
        </fieldset>

        {draft.farmhand === "trench-digger" && (
          <div className="hire-step-block">
            <label className="flow-check hire-news-gate-toggle">
              <input
                type="checkbox"
                checked={draft.newsGate === "on"}
                onChange={(e) =>
                  onDraftChange((prev) => ({ ...prev, newsGate: e.target.checked ? "on" : "off" }))
                }
              />
              <span>
                <strong>Pause new buys around major news</strong>
                <small className="muted">
                  {" "}
                  Pauses new buys around Fed and CPI announcements, during a USDC depeg, and for 72 hours after major crypto shocks. Never forces a trade.
                </small>
              </span>
            </label>
          </div>
        )}

        {/* GENERAL VALIDATION GUIDANCE WITH ONE-CLICK FIXES */}
        {validationIssues.filter((i) => !i.assetAddress).length > 0 && (
          <div className="hire-guidance-box" role="status" aria-live="polite">
            {validationIssues
              .filter((i) => !i.assetAddress)
              .map((iss) => (
                <div key={iss.id} className="hire-issue-pill">
                  <span>
                    <Icon name="alert" /> {iss.message}
                  </span>
                  {iss.fix && (
                    <button type="button" className="hire-fix-btn" onClick={() => onDraftChange(iss.fix!.apply)}>
                      {iss.fix.label}
                    </button>
                  )}
                </div>
              ))}
          </div>
        )}

        {/* ONE-SENTENCE CONTRACT + COMBINED TOTALS */}
        <div className="permit-summary hire-contract-box">
          <span className="barn-kicker">STRATEGY SETTINGS &amp; TRADING PERMISSIONS</span>
          <p className="hire-contract-sentence">{headline}</p>
          <p className="hire-contract-totals">
            <Icon name="shield" /> <strong>{review?.limitsStatement ?? totals.sentence}</strong>
          </p>
          <p className="small muted">
            Every trade clears your vault&apos;s Chainlink price check and expires in {draft.expiryDays} days. Only your wallet can withdraw.
          </p>
        </div>

        <div className="permit-simple-controls">
          <div className="hire-cta-group">
            <button
              type="button"
              className="game-btn game-btn-gold"
              disabled={reviewing || txBusy || Boolean(reviewDisabledReason)}
              onClick={() => {
                onBuildReview();
                requestAnimationFrame(() => reviewPanelRef.current?.focus());
              }}
            >
              <Icon name="permit" />{" "}
              {reviewing ? "Simulating exact batch…" : review?.preview ? "Refresh review" : "Review permissions"}
            </button>
            {reviewDisabledReason && <small className="barn-disabled-reason">{reviewDisabledReason}</small>}
          </div>
          <div className="permit-layer-links">
            <button type="button" onClick={() => openDisclosure(adjustRef.current)}>
              Adjust
            </button>
            <button
              type="button"
              disabled={reviewing || txBusy || Boolean(reviewDisabledReason)}
              onClick={() => (review?.preview ? openDisclosure(finePrintRef.current) : onBuildReview())}
            >
              Read the fine print
            </button>
            <button type="button" onClick={() => openDisclosure(advancedRef.current)}>
              Advanced
            </button>
          </div>
        </div>
      </section>

      {/* LAYER 1: ADJUST — STRATEGY SETTINGS + TRIGGERS + CAPS + WINDOW + NOTES */}
      <details className="permit-layer" ref={adjustRef}>
        <summary>Adjust settings &amp; limits</summary>
        <div className="permit-layer-body stack">
          {draft.farmhand === "trench-digger" && (
            <section className="hire-adjust-group">
              <h3>Dip triggers · buy only, never sells</h3>
              <p className="small muted">
                Any single trigger firing starts a buy. Prices read {draft.priceSource === "coinbase" ? "Coinbase" : "Chainlink"} and hold if Coinbase and Chainlink differ by more than {draft.maxSourceGapPct}%.
              </p>
              <div className="hire-trigger-list">
                {draft.triggers.map((tr, idx) => (
                  <div key={idx} className="hire-trigger-row">
                    <span className="hire-trigger-preview">{describeTrigger(tr, draft.basket[0]?.symbol ?? "BTC")}</span>
                    <div className="hire-trigger-controls">
                      <label className="field">
                        <span>Drop %</span>
                        <input
                          type="number"
                          step="0.5"
                          min={tr.kind === "drop24hPct" ? 0.5 : 1}
                          max={tr.kind === "drop24hPct" ? 50 : 80}
                          value={tr.pct}
                          onChange={(e) => {
                            const pct = Number(e.target.value);
                            onDraftChange((prev) => ({
                              ...prev,
                              triggers: prev.triggers.map((x, j) => (j === idx ? { ...x, pct } : x)),
                            }));
                          }}
                        />
                      </label>
                      {tr.kind !== "drop24hPct" && (
                        <label className="field">
                          <span>Look-back days</span>
                          <input
                            type="number"
                            min={1}
                            max={90}
                            value={tr.days}
                            onChange={(e) => {
                              const days = Number(e.target.value);
                              onDraftChange((prev) => ({
                                ...prev,
                                triggers: prev.triggers.map((x, j) =>
                                  j === idx && x.kind !== "drop24hPct" ? { ...x, days } : x,
                                ),
                              }));
                            }}
                          />
                        </label>
                      )}
                      {draft.triggers.length > 1 && (
                        <button
                          type="button"
                          className="text-link small"
                          onClick={() =>
                            onDraftChange((prev) => ({
                              ...prev,
                              triggers: prev.triggers.filter((_, j) => j !== idx),
                            }))
                          }
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
              <div className="actions">
                <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={() => addTrigger("drop24hPct")}>
                  + 24h drop
                </button>
                <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={() => addTrigger("belowHighPct")}>
                  + Below recent high
                </button>
                <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={() => addTrigger("belowAvgPct")}>
                  + Below recent average
                </button>
              </div>
              <div className="form-grid">
                <label className="field">
                  <span>Buy amount per trigger · {draft.stableSymbol}</span>
                  <input
                    {...fieldErrorProps(`${fieldId}-buy-size`, issueByField("buySize"))}
                    inputMode="decimal"
                    value={draft.buySize}
                    onChange={(e) => onDraftChange((prev) => ({ ...prev, buySize: e.target.value }))}
                  />
                  <FieldError id={`${fieldId}-buy-size`} message={issueByField("buySize")} />
                </label>
                <label className="field">
                  <span>Cooldown between buys · hours in 6-hour windows</span>
                  <input
                    {...fieldErrorProps(`${fieldId}-cooldown`, issueByField("cooldownHours"))}
                    type="number"
                    min={6}
                    step={6}
                    max={168}
                    value={draft.cooldownHours}
                    onChange={(e) => onDraftChange((prev) => ({ ...prev, cooldownHours: Number(e.target.value) }))}
                  />
                  <FieldError id={`${fieldId}-cooldown`} message={issueByField("cooldownHours")} />
                </label>
                <label className="field">
                  <span>Max buys per asset per day</span>
                  <input
                    {...fieldErrorProps(`${fieldId}-max-buys`, issueByField("maxBuysPerDay"))}
                    type="number"
                    min={1}
                    max={24}
                    value={draft.maxBuysPerDay}
                    onChange={(e) => onDraftChange((prev) => ({ ...prev, maxBuysPerDay: Number(e.target.value) }))}
                  />
                  <FieldError id={`${fieldId}-max-buys`} message={issueByField("maxBuysPerDay")} />
                </label>
                <label className="field">
                  <span>Coinbase vs Chainlink hold gap %</span>
                  <input
                    {...fieldErrorProps(`${fieldId}-source-gap`, issueByField("maxSourceGapPct"))}
                    type="number"
                    step="0.5"
                    min={0.1}
                    max={10}
                    value={draft.maxSourceGapPct}
                    onChange={(e) => onDraftChange((prev) => ({ ...prev, maxSourceGapPct: Number(e.target.value) }))}
                  />
                  <FieldError id={`${fieldId}-source-gap`} message={issueByField("maxSourceGapPct")} />
                </label>
                <label className="field">
                  <span>Pause new buys around major news</span>
                  <select
                    value={draft.newsGate}
                    onChange={(e) =>
                      onDraftChange((prev) => ({ ...prev, newsGate: e.target.value as "on" | "off" }))
                    }
                  >
                    <option value="on">On · pause new buys around Fed, CPI, USDC depegs, or shocks</option>
                    <option value="off">Off · no news pause</option>
                  </select>
                </label>
              </div>
              {issueByField("triggers") && <FieldError id={`${fieldId}-triggers`} message={issueByField("triggers")} />}
            </section>
          )}

          {draft.farmhand === "weathervane" && (
            <section className="hire-adjust-group">
              <h3>Weathervane trend rules &amp; safeguards</h3>
              <p className="small muted">
                Holds {draft.riskOnSharePct}% in {draft.basket[0]?.symbol ?? "your asset"} when the daily close is more than {draft.hysteresisPct}% above its {draft.maDays}-day average, moves to {draft.stableSymbol} more than {draft.hysteresisPct}% below, and holds steady in between.
              </p>
              <div className="form-grid">
                <label className="field">
                  <span>Moving average · days</span>
                  <input
                    {...fieldErrorProps(`${fieldId}-ma-days`, issueByField("maDays"))}
                    type="number"
                    min={20}
                    max={200}
                    step={1}
                    value={draft.maDays}
                    onChange={(e) => onDraftChange((prev) => ({ ...prev, maDays: Number(e.target.value) }))}
                  />
                  <FieldError id={`${fieldId}-ma-days`} message={issueByField("maDays")} />
                </label>
                <label className="field">
                  <span>Trend flip buffer · ±%</span>
                  <input
                    {...fieldErrorProps(`${fieldId}-hysteresis`, issueByField("hysteresisPct"))}
                    type="number"
                    min={0}
                    max={10}
                    step={0.5}
                    value={draft.hysteresisPct}
                    onChange={(e) => onDraftChange((prev) => ({ ...prev, hysteresisPct: Number(e.target.value) }))}
                  />
                  <FieldError id={`${fieldId}-hysteresis`} message={issueByField("hysteresisPct")} />
                </label>
                <label className="field">
                  <span>Asset share when trend is up · %</span>
                  <input
                    {...fieldErrorProps(`${fieldId}-risk-on`, issueByField("riskOnSharePct"))}
                    type="number"
                    min={10}
                    max={80}
                    step={1}
                    value={draft.riskOnSharePct}
                    onChange={(e) => {
                      const nextShare = Number(e.target.value);
                      onDraftChange((prev) => ({
                        ...prev,
                        riskOnSharePct: nextShare,
                        basket: prev.basket.map((r) => ({ ...r, targetPct: nextShare })),
                      }));
                    }}
                  />
                  <FieldError id={`${fieldId}-risk-on`} message={issueByField("riskOnSharePct")} />
                </label>
                <label className="field">
                  <span>Drift band · %</span>
                  <input
                    {...fieldErrorProps(`${fieldId}-rebalance-band`, issueByField("rebalanceBandPct"))}
                    type="number"
                    min={5}
                    max={15}
                    step={1}
                    value={draft.rebalanceBandPct}
                    onChange={(e) => onDraftChange((prev) => ({ ...prev, rebalanceBandPct: Number(e.target.value) }))}
                  />
                  <FieldError id={`${fieldId}-rebalance-band`} message={issueByField("rebalanceBandPct")} />
                </label>
                <label className="field">
                  <span>Max loss park line · %</span>
                  <input
                    {...fieldErrorProps(`${fieldId}-loss-park`, issueByField("lossParkPct"))}
                    type="number"
                    min={8}
                    max={20}
                    step={1}
                    value={draft.lossParkPct}
                    onChange={(e) => onDraftChange((prev) => ({ ...prev, lossParkPct: Number(e.target.value) }))}
                  />
                  <FieldError id={`${fieldId}-loss-park`} message={issueByField("lossParkPct")} />
                </label>
                <label className="field">
                  <span>When parked</span>
                  <select
                    value={draft.onPark}
                    onChange={(e) =>
                      onDraftChange((prev) => ({ ...prev, onPark: e.target.value as "hold" | "exit-to-cash" }))
                    }
                  >
                    <option value="hold">Hold · stop all trading until you resume</option>
                    <option value="exit-to-cash">Exit to cash · sell to 0% then stop</option>
                  </select>
                </label>
                <label className="field">
                  <span>Pause new buys around major news</span>
                  <select
                    value={draft.newsGate}
                    onChange={(e) =>
                      onDraftChange((prev) => ({ ...prev, newsGate: e.target.value as "on" | "off" }))
                    }
                  >
                    <option value="on">On · pause new buys around Fed, CPI, USDC depegs, or shocks</option>
                    <option value="off">Off · no news pause</option>
                  </select>
                </label>
                <label className="field">
                  <span>Decision model</span>
                  <select
                    value={draft.decisionModel}
                    onChange={(e) =>
                      onDraftChange((prev) => ({ ...prev, decisionModel: e.target.value as "off" | "shadow" }))
                    }
                  >
                    <option value="off">Off · fixed rules only</option>
                    <option value="shadow">Shadow · records buy checks without blocking trades</option>
                  </select>
                </label>
                <label className="field">
                  <span>Fill cost alert · bps, optional</span>
                  <input
                    {...fieldErrorProps(`${fieldId}-fill-cost`, issueByField("fillCostAlertBps"))}
                    type="number"
                    min={10}
                    max={140}
                    step={1}
                    placeholder="Default: 40 Base, 90 Hedera"
                    value={draft.fillCostAlertBps ?? ""}
                    onChange={(e) => {
                      const raw = e.target.value.trim();
                      onDraftChange((prev) => ({
                        ...prev,
                        fillCostAlertBps: raw === "" ? undefined : Number(raw),
                      }));
                    }}
                  />
                  <FieldError id={`${fieldId}-fill-cost`} message={issueByField("fillCostAlertBps")} />
                </label>
                <label className="field">
                  <span>Resume counter</span>
                  <input
                    {...fieldErrorProps(`${fieldId}-resume-nonce`, issueByField("resumeNonce"))}
                    type="number"
                    min={0}
                    step={1}
                    value={draft.resumeNonce}
                    onChange={(e) => onDraftChange((prev) => ({ ...prev, resumeNonce: Number(e.target.value) }))}
                  />
                  <FieldError id={`${fieldId}-resume-nonce`} message={issueByField("resumeNonce")} />
                </label>
              </div>
            </section>
          )}

          {/* Shared basket budget, window, and expiry */}
          <section className="hire-adjust-group">
            <h3>Basket limits, window, and expiry</h3>
            <div className="form-grid">
              {draft.farmhand !== "trench-digger" && <label className="field">
                <span>Combined per-trade budget · {draft.stableSymbol}</span>
                <input
                  type="number"
                  min={1}
                  value={draft.totalPerTradeUsd}
                  onChange={(e) => {
                    const total = Math.max(1, Number(e.target.value) || 0);
                    onDraftChange((prev) => ({
                      ...prev,
                      totalPerTradeUsd: total,
                      basket: splitHireBasketByTarget({ ...prev, totalPerTradeUsd: total }),
                    }));
                  }}
                />
                <small className="muted">Splits automatically across assets by target share.</small>
              </label>}
              <label className="field">
                <span>Combined lifetime budget · {draft.stableSymbol}</span>
                <input
                  type="number"
                  min={1}
                  value={draft.totalBudgetUsd}
                  onChange={(e) => {
                    const total = Math.max(1, Number(e.target.value) || 0);
                    onDraftChange((prev) => ({
                      ...prev,
                      totalBudgetUsd: total,
                      basket: splitHireBasketByTarget({ ...prev, totalBudgetUsd: total }),
                    }));
                  }}
                />
              </label>
              <label className="field">
                <span>Max trades per asset per window</span>
                <input
                  {...fieldErrorProps(`${fieldId}-max-trades`, issueByField("maxTradesPerWindow"))}
                  type="number"
                  min={1}
                  max={24}
                  value={draft.maxTradesPerWindow}
                  onChange={(e) => onDraftChange((prev) => ({ ...prev, maxTradesPerWindow: Number(e.target.value) }))}
                />
                <FieldError id={`${fieldId}-max-trades`} message={issueByField("maxTradesPerWindow")} />
              </label>
              <label className="field">
                <span>Rate window · hours</span>
                <input
                  {...fieldErrorProps(`${fieldId}-window-hours`, issueByField("windowHours"))}
                  type="number"
                  min={1}
                  max={168}
                  value={draft.windowHours}
                  onChange={(e) => onDraftChange((prev) => ({ ...prev, windowHours: Number(e.target.value) }))}
                />
                <FieldError id={`${fieldId}-window-hours`} message={issueByField("windowHours")} />
              </label>
              <label className="field">
                <span>Expiry · days from now</span>
                <input
                  {...fieldErrorProps(`${fieldId}-expiry-days`, issueByField("expiryDays"))}
                  type="number"
                  min={1}
                  max={365}
                  value={draft.expiryDays}
                  onChange={(e) => onDraftChange((prev) => ({ ...prev, expiryDays: Number(e.target.value) }))}
                />
                <FieldError id={`${fieldId}-expiry-days`} message={issueByField("expiryDays")} />
              </label>
            </div>
          </section>
        </div>
      </details>

      {/* LAYER 2: FINE PRINT — SETTINGS JSON + HASH + FFS1 SUFFIX + MULTICALL CALLDATA */}
      <details className="permit-layer" ref={finePrintRef}>
        <summary>Read the fine print · settings JSON, hash, and calldata</summary>
        <div className="permit-layer-body stack">
          <CurrentSettingsNotice
            state={currentSettingsState}
            retrying={retryingCurrentSettings}
            onRetry={onRetryCurrentSettings}
            context="fine-print"
          />
          {(review?.transaction || settingsBundle) && (
            <section className="card">
              <div className="card-head">
                <div>
                  <span className="eyebrow">
                    PUBLIC ON-CHAIN SETTINGS · {settingsBundle?.schemaId ?? "FFS1"}
                  </span>
                  <h3>Canonical settings payload &amp; FFS1 suffix</h3>
                </div>
                <div className="actions">
                  <button
                    type="button"
                    className="btn btn-secondary btn-small"
                    onClick={() => {
                      const hashVal = review?.transaction?.settingsHash ?? settingsBundle?.hash ?? "";
                      void navigator.clipboard?.writeText(hashVal);
                      setCopiedHash(true);
                      setTimeout(() => setCopiedHash(false), 1500);
                    }}
                  >
                    <Icon name={copiedHash ? "check" : "copy"} /> {copiedHash ? "Hash copied" : "Copy hash"}
                  </button>
                  {review?.transaction && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-small"
                      onClick={() => {
                        void navigator.clipboard?.writeText(review.transaction!.data);
                        setCopiedCalldata(true);
                        setTimeout(() => setCopiedCalldata(false), 1500);
                      }}
                    >
                      <Icon name={copiedCalldata ? "check" : "copy"} /> {copiedCalldata ? "Calldata copied" : "Copy calldata"}
                    </button>
                  )}
                </div>
              </div>
              <Kv
                rows={[
                  ["Rulebook", settingsBundle ? settingsBundle.payload.rulebook : "-"],
                  ["Settings hash", <span key="h" className="mono break">{review?.transaction?.settingsHash ?? settingsBundle?.hash}</span>],
                  ...(review?.transaction?.dataSuffix ?? settingsBundle?.dataSuffix
                    ? ([
                        [
                          "FFS1 suffix",
                          <span key="sfx" className="mono break">
                            {((review?.transaction?.dataSuffix ?? settingsBundle!.dataSuffix!).length - 2) / 2} bytes
                          </span>,
                        ],
                      ] as [string, ReactNode][])
                    : []),
                  ["Combined totals", review?.limitsStatement ?? totals.sentence],
                ]}
              />
              <pre className="ff-raw" tabIndex={0} role="region" aria-label="Canonical settings JSON">
                {review?.transaction
                  ? review.transaction.canonicalJson
                  : settingsBundle
                    ? JSON.stringify(settingsBundle.payload, null, 2)
                    : ""}
              </pre>
              {review?.transaction && (
                <details className="flow-envelope">
                  <summary>Exact multicall + FFS1 suffix calldata · {(review.transaction.data.length - 2) / 2} bytes</summary>
                  <pre className="ff-raw" tabIndex={0} role="region" aria-label="Exact multicall calldata with FFS1 suffix">
                    {review.transaction.data}
                  </pre>
                </details>
              )}
            </section>
          )}
        </div>
      </details>

      {/* LAYER 3: ADVANCED — ADAPTERS, FEEDS, SPREADS, STALENESS, ORACLE OPT-OUT */}
      {advancedBody && (
        <details className="permit-layer" ref={advancedRef}>
          <summary>Advanced · spreads, feeds, adapters, and oracle opt-out</summary>
          <div className="permit-layer-body">
            <p className="small muted">
              Default spread is {DEFAULT_SPREAD_BPS} bps per token, max {MAX_TOKEN_SPREAD_BPS} bps, default feed age {DEFAULT_MAX_FEED_AGE_SECONDS / 3600} hours.
            </p>
            {advancedBody}
          </div>
        </details>
      )}

      {/* REVIEW & SIGN PANEL */}
      <PoliteStatus>
        {reviewing
          ? "Building the exact transaction preview."
          : reviewError
            ? `Preview failed: ${reviewError}`
            : simulationOk
              ? "Simulation of the exact batch succeeded."
              : ""}
      </PoliteStatus>

      <section
        className="permit-review"
        ref={reviewPanelRef}
        tabIndex={-1}
        aria-label="Transaction review"
        hidden={!reviewing && !review && !reviewError && txState.status === "idle"}
      >
        {reviewing && <Notice>Building the exact transaction preview…</Notice>}
        {reviewError && (
          <Notice kind="danger" announce={false}>
            Preview failed: {reviewError}
          </Notice>
        )}
        {review && review.errors.length > 0 && (
          <Notice kind="danger">
            <strong>Fix these before signing:</strong>
            <ul>
              {review.errors.map((e) => (
                <li key={e}>{e}</li>
              ))}
            </ul>
          </Notice>
        )}
        {review && review.warnings.length > 0 && (
          <Notice kind="warning">
            <ul>
              {review.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          </Notice>
        )}
        {review?.simulation && "skipped" in review.simulation && <Notice kind="info">{review.simulation.skipped}</Notice>}
        {review?.simulation && "ok" in review.simulation && !review.simulation.ok && (
          <Notice kind="danger" announce={false}>
            Simulation reverted: {review.simulation.error}
          </Notice>
        )}
        {simulationOk && <Notice kind="success">Simulation of the exact batch succeeded.</Notice>}
        {review?.preview?.warnings.map((warning) => (
          <Notice key={warning} kind="danger">
            {warning}
          </Notice>
        ))}

        {review?.checks && review.checks.length > 0 && (
          <section className="card" aria-label="Live chain checks">
            <div className="card-head">
              <h3>Live chain checks</h3>
              <Status
                label={review.checks.some((c) => c.severity === "blocking") ? "Blocked" : "Checks ready"}
                kind={review.checks.some((c) => c.severity === "blocking") ? "danger" : "success"}
              />
            </div>
            <ul className="flow-done-list">
              {review.checks.map((chk, idx) => (
                <li key={`${chk.code}-${"token" in chk && chk.token ? chk.token : idx}`}>
                  <Status
                    label={chk.severity === "ok" ? "Pass" : chk.severity === "warning" ? "Warning" : "Blocked"}
                    kind={chk.severity === "ok" ? "success" : chk.severity === "warning" ? "warning" : "danger"}
                  />{" "}
                  <span>{chk.text}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        {review?.preview && (
          <>
            <Receipt
              eyebrow={`Owner transaction · ${config.name}`}
              title="Trading permissions & strategy settings"
              rows={[
                ["Signer", account ? <AddressText key="s" address={account} full /> : "Not connected"],
                ["Vault", <AddressText key="v" config={config} address={state.address} full />],
                ["Farmhand", farmhandLabel],
                ["Basket", `${draft.basket.length} ${draft.basket.length === 1 ? "asset" : "assets"} · ${totals.permitCount} permissions`],
                ...(review.transaction ?? settingsBundle
                  ? ([["Settings hash", <span key="sh" className="mono break">{review.transaction?.settingsHash ?? settingsBundle!.hash}</span>]] as [string, ReactNode][])
                  : []),
                ...(review.estimatedFee
                  ? ([["Estimated network fee", `≈ ${review.estimatedFee}`]] as [string, ReactNode][])
                  : []),
                ["Owner functions granted", "None"],
              ]}
              footer="Review builds the exact multicall with the FFS1 settings suffix, simulates it from your wallet, and verifies every Chainlink price check."
            />
            <PreviewView preview={review.preview} showWarnings={false} />
            <div className="permit-sign">
              <label className="flow-check">
                <input type="checkbox" checked={acknowledged} onChange={(e) => onAcknowledgedChange(e.target.checked)} />
                <span>I reviewed every call, basket limit, settings hash, and route hash, and want to sign exactly this batch.</span>
              </label>
              <div className="hire-cta-group">
                <button type="button" className="game-btn game-btn-gold" onClick={onSign} disabled={!canSign}>
                  <Icon name="permit" /> Sign with owner wallet
                </button>
                {signDisabledReason && <small className="barn-disabled-reason">{signDisabledReason}</small>}
              </div>
            </div>
          </>
        )}

        <TxStatus config={config} state={txState} seal="granted" />
      </section>
    </div>
  );
}

/** Utility helper for external test/preview harnesses to confirm feeds exist cleanly. */
export function describeTokenFeed(config: ChainConfig, token: TokenInfo): string {
  const feed = token.feed ?? config.tokens.find((t) => t.address.toLowerCase() === token.address.toLowerCase())?.feed;
  return feed?.description ?? "Chainlink USD feed";
}
