"use client";

import Link from "next/link";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { formatUnits, type Address, type Hex } from "viem";
import { art } from "@/art/manifest";
import {
  DEFAULT_MAX_FEED_AGE_SECONDS,
  DEFAULT_SPREAD_BPS,
  MAX_TOKEN_SPREAD_BPS,
  type ChainConfig,
  type TokenInfo,
} from "@/config/chains";
import { getHireRegistry, sameToken, type HireRegistry, type HireToken } from "@/config/hireRegistry";
import type { HirePreparationCheck } from "@/farmhands/settings/prepare";
import type { SettingsTransaction } from "@/farmhands/settings/transaction";
import { TRENCH_DIGGER_DEFAULT_EXIT, type TrenchDiggerExit } from "@/farmhands/settings/validation";
import type { VaultState } from "@/lib/chainReads";
import { validateCustomOperatorAddress } from "@/lib/customBasketSetup";
import { scrollAndFocusElement, type ScrollableFocusable } from "@/lib/dialogFocus";
import type { CurrentSettingsViewState } from "@/lib/currentSettingsState";
import {
  farmhandAvailabilityStatus,
  hostedAvailabilityForChain,
  routeUnavailableNotice,
  STRATEGY_ROSTER,
} from "@/lib/farmhandRoster";
import { formatDuration, formatTokenAmount, formatUtc, parseAmount, shortAddress } from "@/lib/format";
import {
  applyHirePreset,
  buildCanonicalSettings,
  buildHireContractHeadline,
  COMFORT_DEFAULTS,
  createInitialHireDraft,
  deriveBasketAssetChecks,
  describeTrigger,
  formatBpsPercent,
  normalizeDecimalAmount,
  splitHireBasketByTarget,
  summarizeHireTotals,
  TRENCH_DIGGER_TAKE_PROFIT_DEFAULTS,
  trenchDiggerBuyCap,
  validateHireSettings,
  type BasketAssetCheck,
  type ComfortTier,
  type HireBasketRow,
  type HireFarmhandId,
  type HireSettingsDraft,
  type SignedHirePlan,
  type TrenchDiggerTrigger,
} from "@/lib/hireSettings";
import { useHeartbeat } from "@/lib/indexer/heartbeat";
import type { ConfirmedGrantEvent, NextStepLink } from "@/lib/journey";
import type { SetupPreview } from "@/lib/preview";
import { describeHireTransaction } from "@/lib/hireCallSummary";
import { DecodedCalls } from "./DecodedCalls";
import { parsePercentToBps } from "@/lib/protections";
import type { RouteAvailability } from "@/lib/routeAvailability";
import { amountText, tokenMeta as reportTokenMeta } from "@/lib/tokens";
import type { TxState } from "@/lib/tx";
import { ByoBadge } from "./byo/ByoBadge";
import { ByoPanel } from "./byo/ByoPanel";
import { CurrentSettingsNotice } from "./CurrentSettingsNotice";
import { vaultHref } from "./FarmContext";
import { Icon } from "./icons";
import { PermitStamp } from "./PermitStamp";
import {
  formatUtcDay,
  renderPlanCatalogLine,
  renderPlanHowItEndsLine,
} from "./plan/catalogAdapter";
import type { PlanLiveness, ProofResult, ReportPayloadV2 } from "./plan/types";
import { PreviewView } from "./PreviewView";
import {
  FlowDoneScene,
  FlowInFlightCard,
  FlowRevertedCard,
  FlowUnconfirmedCard,
  HireWakeupScene,
  type WakeupExecutionSummary,
} from "./SignedFlowState";
import { SpotArt } from "./SpotArt";
import {
  AddressText,
  FieldError,
  fieldErrorProps,
  Kv,
  Notice,
  PoliteStatus,
  Receipt,
  Status,
  TokenChip,
  TxStatus,
} from "./ui";
import { Meter } from "./ui/Meter";
import { PlanPath } from "./ui/PlanPath";
import { WalletPreview } from "./ui/WalletPreview";

export interface HireReviewSnapshot {
  key: string;
  errors: readonly string[];
  warnings: readonly string[];
  preview?: SetupPreview;
  routeChecks?: readonly RouteAvailability[];
  checks?: readonly HirePreparationCheck[];
  limitsStatement?: string;
  plan?: SignedHirePlan;
  transaction?: SettingsTransaction;
  canSign?: boolean;
  estimatedFee?: string;
  simulation?: { ok: true } | { ok: false; error: string } | { skipped: string };
}

export type HireCompletionState =
  | {
      kind: "confirmed";
      hash: Hex;
      confirmedAtMs?: number;
      grants: ConfirmedGrantEvent[];
      operatorName: string;
      farmhandSlug?: "weathervane" | "trench-digger";
      isKnownFarmhand: boolean;
      replacedName?: string;
      settingsSchemaId?: string;
      settingsHash?: Hex;
      settingsBound?: boolean;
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
  /** Live SignedHirePlan built strictly via buildSignedHirePlan before or after review. */
  signedPlan?: SignedHirePlan | null;
  /** True while the initial live Chainlink snapshot for buildSignedHirePlan is loading. */
  planLoading?: boolean;
  /** Current on-chain Farmhand settings status (verified, retry, unavailable, or none). */
  currentSettingsState: CurrentSettingsViewState;
  retryingCurrentSettings?: boolean;
  onRetryCurrentSettings?: () => void;
  /** Present when this vault already has an active hosted Farmhand (atomic Replace per D5). */
  activeHostedFarmhand?: {
    farmhand?: "weathervane" | "trench-digger" | "balancer";
    name: string;
    grantCount: number;
    grantIds: readonly bigint[];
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
  /** True when the vault uses a GuardedUniswapV3Adapter that enforces its own per-vault slippage limit on-chain. */
  hasGuardedAdapter?: boolean;
  /** The guarded adapter's per-vault slippage limit in basis points, when active and known. */
  guardedAdapterSlippageBps?: number;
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
  /** True when the wallet rejected the latest sign prompt without submitting a transaction. */
  walletCancelled?: boolean;
  inFlightPhase: boolean;
  inFlightHash?: Hex;
  completion: HireCompletionState;
  /** Live post-hire heartbeat and browser verification state for HireWakeupScene. */
  wakeup?: {
    liveness?: PlanLiveness | null;
    latestReport?: ReportPayloadV2 | null;
    proof?: ProofResult | null;
    latestExecution?: WakeupExecutionSummary | null;
    elapsedSeconds: number;
    onCheckAgain: () => void;
    checking: boolean;
    unavailableMessage?: string;
    errorMessage?: string;
  };
  checkingAgain: boolean;
  onCheckAgain: () => void;
  onReset: () => void;
  nextLinks: { primary: NextStepLink; secondary: NextStepLink };
}

export interface SignedHirePlanAssetView {
  assetAddress: Address;
  assetSymbol: string;
  assetDecimals: number;
  buyCapFormatted: string;
  buyBudgetFormatted: string;
  sellCapFormatted: string | null;
  sellBudgetFormatted: string | null;
  sellCapDisplay: string | null;
  sellBudgetDisplay: string | null;
  estimatedMaxBuys: number | null;
  howItEndsLine: string;
  onParkOutcomeLine: string | null;
}

export interface SignedHireTokenSpread {
  address: Address;
  symbol: string;
  spreadBps: number;
  spreadPctLabel: string;
  /** The owner turned this token's Chainlink price check off. Its spread is then not used. */
  oracleCheckDisabled: boolean;
}

export interface SignedHirePairSpread {
  stableSymbol: string;
  assetSymbol: string;
  stableBps: number;
  assetBps: number;
  pairBps: number;
  /** True when either token's price check is off, so the vault sets no Chainlink floor for this pair. */
  checkOff: boolean;
}

/** Pairs the stable's spread with each traded asset's spread, as the vault's price check adds them. */
export function pairSpreadsFor(
  tokenSpreads: readonly SignedHireTokenSpread[],
  stable: Address,
  assets: readonly Address[],
): SignedHirePairSpread[] {
  const find = (address: Address) => tokenSpreads.find((entry) => sameToken(entry.address, address));
  const stableEntry = find(stable);
  if (!stableEntry) return [];
  return assets.flatMap((asset) => {
    const assetEntry = find(asset);
    if (!assetEntry) return [];
    return [{
      stableSymbol: stableEntry.symbol,
      assetSymbol: assetEntry.symbol,
      stableBps: stableEntry.spreadBps,
      assetBps: assetEntry.spreadBps,
      pairBps: stableEntry.spreadBps + assetEntry.spreadBps,
      checkOff: stableEntry.oracleCheckDisabled || assetEntry.oracleCheckDisabled,
    }];
  });
}

/** What bounds a trade when a pair's price check is off, as FrogVault and the Farmhands enforce it. */
export const PRICE_CHECK_OFF_DETAIL =
  "Each trade's minimum output is a fresh venue quote less your slippage limit, or a guarded adapter's on-chain TWAP floor. With no quote, the Farmhand holds.";

/**
 * The one price check sentence: the pair total first, then the per-token detail.
 * Example: "Price check: up to 2% below Chainlink for the pair. That is 1% per token."
 * A pair whose check is off never shows a Chainlink percentage.
 */
export function priceCheckSentence(pairs: readonly SignedHirePairSpread[]): string {
  if (pairs.length === 0) return "Price check: read each token's setting in Advanced before you sign.";
  const off = pairs.filter((pair) => pair.checkOff);
  if (off.length > 0) {
    const offText = `Price check: off for ${off.map((pair) => `${pair.stableSymbol} and ${pair.assetSymbol}`).join(", ")}. ${PRICE_CHECK_OFF_DETAIL}`;
    const on = pairs.filter((pair) => !pair.checkOff);
    return on.length === 0 ? offText : `${priceCheckSentence(on)} ${offText}`;
  }
  const perToken = (pair: SignedHirePairSpread) =>
    pair.stableBps === pair.assetBps
      ? `${formatBpsPercent(pair.stableBps)} per token`
      : `${formatBpsPercent(pair.stableBps)} for ${pair.stableSymbol} and ${formatBpsPercent(pair.assetBps)} for ${pair.assetSymbol}`;
  const same = pairs.every((pair) => pair.stableBps === pairs[0].stableBps && pair.assetBps === pairs[0].assetBps);
  if (same) {
    return `Price check: up to ${formatBpsPercent(pairs[0].pairBps)} below Chainlink for the pair. That is ${perToken(pairs[0])}.`;
  }
  return `Price check: up to ${pairs
    .map((pair) => `${formatBpsPercent(pair.pairBps)} below Chainlink for ${pair.stableSymbol} and ${pair.assetSymbol}`)
    .join(", ")}. Per token: ${pairs.map(perToken).join(", ")}.`;
}

/** "Your vault's hard limit: 4 buys in each 6-hour window." Every number comes from the signed grants. */
export function vaultTradeLimitSentence(opts: { buys: number; sells?: number; windowHours: number; perCoin: boolean }): string {
  const buys = `${opts.buys} ${opts.buys === 1 ? "buy" : "buys"}`;
  const sells = opts.sells === undefined ? "" : ` and ${opts.sells} ${opts.sells === 1 ? "sell" : "sells"}`;
  return `Your vault's hard limit: ${buys}${sells} in each ${opts.windowHours}-hour window${opts.perCoin ? " for each coin" : ""}.`;
}

/** "Trench Digger's rule: at most 2 buys a day, 12 hours apart." From the signed settings. */
export function trenchDiggerPaceSentence(maxBuysPerDay: number, cooldownHours: number, perCoin: boolean): string {
  const buys = `${maxBuysPerDay} ${maxBuysPerDay === 1 ? "buy" : "buys"}`;
  const apart = cooldownHours > 0 ? `, ${cooldownHours} ${cooldownHours === 1 ? "hour" : "hours"} apart` : "";
  return `Trench Digger's rule: at most ${buys} a day${perCoin ? " for each coin" : ""}${apart}.`;
}

export interface SignedHirePlanView {
  farmhand: "weathervane" | "trench-digger";
  stableSymbol: string;
  stableDecimals: number;
  assetSymbol: string;
  assetDecimals: number;
  assetListLabel: string;
  assets: readonly SignedHirePlanAssetView[];
  allBuyCapsEqual: boolean;
  assetCount: number;
  permitCount: number;
  buyGrantCount: number;
  sellGrantCount: number;
  buyCapFormatted: string;
  buyBudgetFormatted: string;
  totalBuyBudgetRaw: bigint;
  totalBuyBudgetFormatted: string;
  sellCapFormatted: string | null;
  sellBudgetFormatted: string | null;
  sellCapDisplay: string | null;
  sellBudgetDisplay: string | null;
  maxExecutionsPerWindow: number;
  windowHours: number;
  /** The vault's own rate limit, from the signed grants. It is separate from the Farmhand's own pace rule. */
  vaultLimitSentence: string;
  rollingWindowTrades: number;
  maxReviewTradeUsd: string;
  maxReviewTradeUsdCents: string;
  limitsStatement: string;
  expiryUnix: string;
  expiryDateLabel: string;
  spreadPctLabel: string;
  tokenSpreads: readonly SignedHireTokenSpread[];
  allSpreadsEqual: boolean;
  /** The price check per traded pair. The vault adds both tokens' spreads, so the pair total is what a trade can lose. */
  pairSpreads: readonly SignedHirePairSpread[];
  spreadAgreementSentence: string;
  settingsHash: Hex;
  revokedCount: number;
  howItEndsLine: string;
  endDateLine: string;
  onParkOutcomeLine: string | null;
  exitBeforeExpiry: boolean;
  finalDayExitLine: string | null;
  estimatedMaxBuys: number | null;
}

const WEATHERVANE_TIER_META: Record<
  ComfortTier,
  { label: string; tag: string; targetPct: number; lossStopPct: number; summary: string }
> = {
  careful: {
    label: "Careful",
    tag: "Lower exposure",
    targetPct: 40,
    lossStopPct: 8,
    summary: "Smaller target share and tighter loss stop.",
  },
  standard: {
    label: "Standard",
    tag: "Default",
    targetPct: 60,
    lossStopPct: 12,
    summary: "Balanced 60% target share during uptrends with a 12% loss stop.",
  },
  busy: {
    label: "Busy",
    tag: "Higher exposure",
    targetPct: 75,
    lossStopPct: 16,
    summary: "Larger target share during uptrends and wider room before the loss stop.",
  },
};

const TRENCH_TIER_META: Record<
  ComfortTier,
  { label: string; tag: string; summary: string }
> = {
  careful: {
    label: "Careful",
    tag: "Slower pace",
    summary: "Smaller dip chunks and a slower trade window.",
  },
  standard: {
    label: "Standard",
    tag: "Default",
    summary: "Balanced dip chunks for regular swings.",
  },
  busy: {
    label: "Busy",
    tag: "Faster pace",
    summary: "Larger dip chunks and a wider trade window.",
  },
};

const TERM_CHOICES = [14, 30, 60] as const;
const BUDGET_PRESETS = [100, 200, 500] as const;
const TP_GAIN_PRESETS = [10, 20, 50] as const;
const TP_SHARE_CHOICES = [25, 50, 100] as const;

const STATUS_KIND: Record<BasketAssetCheck["status"], "success" | "warning" | "neutral"> = {
  ready: "success",
  "blocked-price": "warning",
  "feed-stale": "warning",
  "not-deployed": "neutral",
};

export type HireBadgeDisplay = {
  label: string;
  kind: "success" | "warning" | "danger" | "neutral" | "info";
};

/** Resolves the basket token status badge using BasketAssetCheck.oracleCheckRequired, priceBound, and unboundedPrice. */
export function basketAssetBadge(check: BasketAssetCheck, testnet: boolean): HireBadgeDisplay {
  if (check.oracleCheckRequired) {
    return { label: "Price check required", kind: "danger" };
  }
  if (check.unboundedPrice === "error" || (check.priceBound === "unbounded" && !testnet)) {
    return { label: "No on-chain price bound", kind: "danger" };
  }
  if (check.unboundedPrice === "warning" || check.priceBound === "unbounded") {
    return { label: "No on-chain price bound", kind: "warning" };
  }
  if (check.priceCheck === "off" || check.priceBound === "guard-twap") {
    return { label: "Price check off", kind: "neutral" };
  }
  return { label: check.label, kind: STATUS_KIND[check.status] };
}

/** Resolves the overall badge on the Live chain checks card in the hire review list. */
export function hireReviewChecksBadge(checks: readonly HirePreparationCheck[]): HireBadgeDisplay {
  if (checks.some((c) => c.severity === "blocking")) {
    return { label: "Blocked", kind: "danger" };
  }
  if (checks.some((c) => c.severity === "warning")) {
    return { label: "Warning", kind: "warning" };
  }
  return { label: "Checks ready", kind: "success" };
}

/** Resolves the per-check badge in the hire review list, surfacing oracle-check-required and unbounded-price clearly. */
export function hireCheckStatusBadge(chk: HirePreparationCheck): HireBadgeDisplay {
  if (chk.code === "oracle-check-required") {
    return { label: "Price check required", kind: "danger" };
  }
  if (chk.code === "unbounded-price") {
    return chk.severity === "blocking"
      ? { label: "No on-chain price bound", kind: "danger" }
      : { label: "Warning", kind: "warning" };
  }
  if (chk.severity === "ok") return { label: "Pass", kind: "success" };
  if (chk.severity === "warning") return { label: "Warning", kind: "warning" };
  return { label: "Blocked", kind: "danger" };
}

/** Renders basket price-check, oracle-check-required, and unbounded-price guidance beneath the coin selector tray. */
export function BasketPriceGuidance({
  assetChecks,
  testnet,
}: {
  assetChecks: readonly BasketAssetCheck[];
  testnet: boolean;
}) {
  const oracleRequired = assetChecks.filter((check) => Boolean(check.oracleCheckRequired));
  const unbounded = assetChecks.filter(
    (check) => !check.oracleCheckRequired && (check.priceBound === "unbounded" || Boolean(check.unboundedPrice)),
  );
  const boundedOff = assetChecks.filter(
    (check) =>
      check.priceCheck === "off" &&
      !check.oracleCheckRequired &&
      check.priceBound !== "unbounded" &&
      !check.unboundedPrice,
  );
  if (oracleRequired.length === 0 && unbounded.length === 0 && boundedOff.length === 0) return null;

  return (
    <div className="hire-inline-guidance" role="note" aria-label="Price check status">
      {oracleRequired.map((check) => (
        <Notice key={`oracle-required-${check.address}`} kind="danger">
          <strong>Price check required for {check.symbol}.</strong> {check.detail}
        </Notice>
      ))}
      {unbounded.map((check) => {
        const isError = check.unboundedPrice === "error" || !testnet;
        return (
          <Notice key={`unbounded-${check.address}`} kind={isError ? "danger" : "warning"}>
            <strong>No on-chain price bound for {check.symbol}.</strong> {check.detail}
          </Notice>
        );
      })}
      {boundedOff.map((check) => (
        <div key={check.address} className="hire-issue-pill">
          <span>{check.detail}</span>
        </div>
      ))}
    </div>
  );
}

/** Renders the live chain checks list inside the hire review step, including blocking or warning unbounded-price checks. */
export function HireReviewChecksList({ checks }: { checks: readonly HirePreparationCheck[] }) {
  if (checks.length === 0) return null;
  const headerBadge = hireReviewChecksBadge(checks);

  return (
    <section className="card" aria-label="Live chain checks">
      <div className="card-head">
        <h3>Live chain checks</h3>
        <Status label={headerBadge.label} kind={headerBadge.kind} />
      </div>
      <ul className="flow-done-list">
        {checks.map((chk, idx) => {
          const itemBadge = hireCheckStatusBadge(chk);
          return (
            <li
              key={`${chk.code}-${"token" in chk && chk.token ? chk.token : idx}`}
              data-check-code={chk.code}
              data-check-severity={chk.severity}
            >
              <Status label={itemBadge.label} kind={itemBadge.kind} />{" "}
              <span>{chk.text}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function isStableToken(token: TokenInfo): boolean {
  return /USD/i.test(token.symbol);
}

/** Rounds a 6-decimal USD string half-up to cents for plain-language sentences. */
function formatUsdToCents(rawDecimal: string): string {
  const usdE6 = parseAmount(rawDecimal, 6);
  if (usdE6 === undefined) return `$${rawDecimal}`;
  const cents = (usdE6 + 5_000n) / 10_000n;
  const whole = cents / 100n;
  const frac = cents % 100n;
  return `$${whole.toLocaleString("en-US")}.${frac.toString().padStart(2, "0")}`;
}

/**
 * Formats high-precision token amounts cleanly for plain summary sentences ("about 0.0044 tWBTC"),
 * keeping whole and already-short amounts exact while exact raw precision stays in Read the fine print.
 */
export function formatDisplayTokenAmount(raw: bigint, decimals: number, symbol: string): string {
  const exact = formatTokenAmount(raw, decimals, symbol);
  if (raw <= 0n || decimals <= 2) return exact;
  const numericPart = normalizeDecimalAmount(formatUnits(raw, decimals));
  const [, frac = ""] = numericPart.split(".");
  if (frac.length <= 4) return exact;

  let keepDecimals = 4;
  const baseUnit = 10n ** BigInt(decimals);
  if (raw < baseUnit / 10_000n) {
    const firstNonZero = frac.search(/[1-9]/);
    if (firstNonZero >= 0) {
      keepDecimals = Math.min(decimals, firstNonZero + 2);
    }
  }
  const drop = decimals - keepDecimals;
  if (drop <= 0) return exact;
  const scale = 10n ** BigInt(drop);
  const rounded = (raw + scale / 2n) / scale;
  if (rounded * scale === raw) return exact;
  const denom = 10n ** BigInt(keepDecimals);
  const whole = rounded / denom;
  const remainder = (rounded % denom).toString().padStart(keepDecimals, "0");
  const fracOut = whole >= 1n ? remainder.replace(/0+$/, "") : remainder;
  return `about ${whole.toLocaleString("en-US")}${fracOut ? `.${fracOut}` : ""} ${symbol}`;
}

/** Detects a wallet-level user rejection so the cancel line renders once beside Sign. */
export function isMetaMaskCancelError(error: string | undefined): boolean {
  if (!error) return false;
  return /user rejected|user denied|rejected the request|action_rejected|cancelled|canceled/i.test(error);
}

function findRegistryToken(registry: HireRegistry, address: Address): HireToken | undefined {
  if (registry.settlement && sameToken(registry.settlement.address, address)) return registry.settlement;
  return registry.assets.find((token) => sameToken(token.address, address));
}

function joinAssetSymbols(symbols: readonly string[]): string {
  if (symbols.length === 0) return "tokens";
  if (symbols.length === 1) return symbols[0];
  if (symbols.length === 2) return `${symbols[0]} and ${symbols[1]}`;
  return `${symbols.slice(0, -1).join(", ")}, and ${symbols[symbols.length - 1]}`;
}

/**
 * Extracts every displayed number and catalog outcome sentence strictly from a `SignedHirePlan`
 * produced by `buildSignedHirePlan`. Every figure shown on the hire card matches the signed tx,
 * keeping sell caps and budgets strictly per asset so distinct token decimals are never summed.
 */
export function extractSignedPlanView(plan: SignedHirePlan, registry: HireRegistry): SignedHirePlanView | null {
  if (plan.settings.farmhand !== "weathervane" && plan.settings.farmhand !== "trench-digger") return null;
  const buyGrants = plan.grants.filter((grant) => grant.side === "buy");
  const sellGrants = plan.grants.filter((grant) => grant.side === "sell");
  const primaryBuy = buyGrants[0];
  if (!primaryBuy) return null;

  const stableToken = findRegistryToken(registry, primaryBuy.params.tokenIn) ?? registry.settlement;
  const firstAssetToken = findRegistryToken(registry, primaryBuy.params.tokenOut) ?? registry.assets[0];
  if (!stableToken || !firstAssetToken) return null;

  const expiryUnix = primaryBuy.params.expiry.toString();
  const expiryDateLabel = formatUtcDay(expiryUnix);
  const windowHours = Math.max(1, Math.round(primaryBuy.params.windowSeconds / 3_600));
  const primarySell = sellGrants[0];
  const uniformWindows =
    plan.grants.every((grant) => grant.params.windowSeconds === primaryBuy.params.windowSeconds) &&
    buyGrants.every((grant) => grant.params.maxExecutionsPerWindow === primaryBuy.params.maxExecutionsPerWindow) &&
    sellGrants.every((grant) => grant.params.maxExecutionsPerWindow === primarySell?.params.maxExecutionsPerWindow);
  const vaultLimitSentence = uniformWindows
    ? vaultTradeLimitSentence({
        buys: primaryBuy.params.maxExecutionsPerWindow,
        sells: primarySell?.params.maxExecutionsPerWindow,
        windowHours,
        perCoin: buyGrants.length > 1,
      })
    : "Your vault's hard limit for each coin is in Read the fine print.";
  const tokenSpreads: SignedHireTokenSpread[] = plan.tokenSettings.map((setting) => {
    const token = findRegistryToken(registry, setting.token);
    const bps = setting.config.maxSpreadBps;
    return {
      address: setting.token,
      symbol: token?.symbol ?? shortAddress(setting.token),
      spreadBps: bps,
      spreadPctLabel: `${(bps / 100).toFixed(2)}%`,
      oracleCheckDisabled: setting.config.oracleCheckDisabled,
    };
  });
  const allSpreadsEqual =
    tokenSpreads.length <= 1 ||
    tokenSpreads.every((entry) => entry.spreadBps === tokenSpreads[0].spreadBps);
  const maxSpreadBps = tokenSpreads.reduce(
    (max, entry) => Math.max(max, entry.spreadBps),
    tokenSpreads[0]?.spreadBps ?? DEFAULT_SPREAD_BPS,
  );
  const spreadPctLabel = `${(maxSpreadBps / 100).toFixed(2)}%`;
  const pairSpreads = pairSpreadsFor(tokenSpreads, stableToken.address, buyGrants.map((grant) => grant.params.tokenOut));
  const spreadAgreementSentence = priceCheckSentence(pairSpreads);

  const tdExit: TrenchDiggerExit =
    (plan.settings.farmhand === "trench-digger" && "exit" in plan.settings ? plan.settings.exit : undefined) ??
    TRENCH_DIGGER_DEFAULT_EXIT;
  const wvOnPark =
    plan.settings.farmhand === "weathervane" && "onPark" in plan.settings
      ? plan.settings.onPark
      : "hold";
  const wvExitBeforeExpiry =
    plan.settings.farmhand === "weathervane" &&
    plan.settings.schemaVersion === "3" &&
    plan.settings.exitBeforeExpiry === true;
  const finalDayExitLine = wvExitBeforeExpiry
    ? `Sells back to ${stableToken.symbol} 24 hours before the plan ends.`
    : null;
  const planSettingsForCatalog =
    plan.settings.farmhand === "trench-digger"
      ? { exit: tdExit }
      : { onPark: wvOnPark };
  const rawTdBuySize =
    plan.settings.farmhand === "trench-digger"
      ? parseAmount(plan.settings.buySize, stableToken.decimals)
      : undefined;

  const assets: SignedHirePlanAssetView[] = buyGrants.map((buyGrant) => {
    const assetTok = findRegistryToken(registry, buyGrant.params.tokenOut) ?? firstAssetToken;
    const matchedSell = sellGrants.find((sellGrant) => sameToken(sellGrant.params.tokenIn, buyGrant.params.tokenOut));
    const assetHowItEnds = renderPlanHowItEndsLine({
      kind: "hosted",
      farmhand: plan.settings.farmhand,
      settingsStatus: "verified",
      settings: planSettingsForCatalog,
      state: "running",
      endReason: null,
      endsAt: expiryUnix,
      assets: [{ asset: { symbol: assetTok.symbol }, stable: { symbol: stableToken.symbol } }],
    });
    const assetOnParkOutcome =
      plan.settings.farmhand === "weathervane"
        ? wvOnPark === "exit-to-cash"
          ? renderPlanCatalogLine("plan-exit-on-park-cash", [
              { key: "farmhand", kind: "name", value: "weathervane" },
              { key: "asset", kind: "symbol", value: assetTok.symbol },
              { key: "stable", kind: "symbol", value: stableToken.symbol },
            ])
          : renderPlanCatalogLine("plan-exit-on-park-hold", [
              { key: "farmhand", kind: "name", value: "weathervane" },
              { key: "asset", kind: "symbol", value: assetTok.symbol },
            ])
        : null;
    return {
      assetAddress: buyGrant.params.tokenOut,
      assetSymbol: assetTok.symbol,
      assetDecimals: assetTok.decimals,
      buyCapFormatted: formatTokenAmount(buyGrant.params.maxAmountPerTrade, stableToken.decimals, stableToken.symbol),
      buyBudgetFormatted: formatTokenAmount(buyGrant.params.totalBudget, stableToken.decimals, stableToken.symbol),
      sellCapFormatted: matchedSell
        ? formatTokenAmount(matchedSell.params.maxAmountPerTrade, assetTok.decimals, assetTok.symbol)
        : null,
      sellBudgetFormatted: matchedSell
        ? formatTokenAmount(matchedSell.params.totalBudget, assetTok.decimals, assetTok.symbol)
        : null,
      sellCapDisplay: matchedSell
        ? formatDisplayTokenAmount(matchedSell.params.maxAmountPerTrade, assetTok.decimals, assetTok.symbol)
        : null,
      sellBudgetDisplay: matchedSell
        ? formatDisplayTokenAmount(matchedSell.params.totalBudget, assetTok.decimals, assetTok.symbol)
        : null,
      estimatedMaxBuys:
        rawTdBuySize && rawTdBuySize > 0n ? Number(buyGrant.params.totalBudget / rawTdBuySize) : null,
      howItEndsLine: assetHowItEnds,
      onParkOutcomeLine: assetOnParkOutcome,
    };
  });

  const totalBuyBudgetRaw = buyGrants.reduce((sum, grant) => sum + grant.params.totalBudget, 0n);
  const allBuyCapsEqual = buyGrants.every(
    (grant) => grant.params.maxAmountPerTrade === primaryBuy.params.maxAmountPerTrade,
  );
  const singleAsset = assets.length === 1 ? assets[0] : null;
  const assetListLabel = joinAssetSymbols(assets.map((entry) => entry.assetSymbol));

  const buyCapFormatted = assets[0].buyCapFormatted;
  const buyBudgetFormatted = assets[0].buyBudgetFormatted;
  const totalBuyBudgetFormatted = formatTokenAmount(totalBuyBudgetRaw, stableToken.decimals, stableToken.symbol);

  // Only populate scalar sell cap/budget when there is a single asset; multi-asset plans read per-asset rows.
  const sellCapFormatted = singleAsset?.sellCapFormatted ?? null;
  const sellBudgetFormatted = singleAsset?.sellBudgetFormatted ?? null;
  const sellCapDisplay = singleAsset?.sellCapDisplay ?? null;
  const sellBudgetDisplay = singleAsset?.sellBudgetDisplay ?? null;

  const endDateLine = renderPlanCatalogLine("plan-exit-on-date", [
    { key: "endsAt", kind: "time", value: expiryUnix },
  ]);

  const howItEndsLine =
    singleAsset !== null
      ? singleAsset.howItEndsLine
      : plan.settings.farmhand === "weathervane" ||
          (plan.settings.farmhand === "trench-digger" && tdExit.mode === "takeProfit")
        ? assets.map((entry) => entry.howItEndsLine).join(" ")
        : endDateLine;

  const onParkOutcomeLine =
    plan.settings.farmhand === "weathervane"
      ? assets
          .map((entry) => entry.onParkOutcomeLine)
          .filter((line): line is string => Boolean(line))
          .join(" ")
      : null;

  const estimatedMaxBuys =
    plan.settings.farmhand === "trench-digger" && assets.every((entry) => entry.estimatedMaxBuys !== null)
      ? assets.reduce((sum, entry) => sum + (entry.estimatedMaxBuys ?? 0), 0)
      : null;

  return {
    farmhand: plan.settings.farmhand,
    stableSymbol: stableToken.symbol,
    stableDecimals: stableToken.decimals,
    assetSymbol: firstAssetToken.symbol,
    assetDecimals: firstAssetToken.decimals,
    assetListLabel,
    assets,
    allBuyCapsEqual,
    assetCount: buyGrants.length,
    permitCount: plan.grants.length,
    buyGrantCount: buyGrants.length,
    sellGrantCount: sellGrants.length,
    buyCapFormatted,
    buyBudgetFormatted,
    totalBuyBudgetRaw,
    totalBuyBudgetFormatted,
    sellCapFormatted,
    sellBudgetFormatted,
    sellCapDisplay,
    sellBudgetDisplay,
    maxExecutionsPerWindow: primaryBuy.params.maxExecutionsPerWindow,
    windowHours,
    vaultLimitSentence,
    rollingWindowTrades: plan.limits.rollingSixHourTradeCount,
    maxReviewTradeUsd: plan.limits.maxReviewTradeUsd,
    maxReviewTradeUsdCents: formatUsdToCents(plan.limits.maxReviewTradeUsd),
    limitsStatement: plan.limits.statement,
    expiryUnix,
    expiryDateLabel,
    spreadPctLabel,
    tokenSpreads,
    allSpreadsEqual,
    spreadAgreementSentence,
    pairSpreads,
    settingsHash: plan.transaction.settingsHash,
    revokedCount: plan.revokedGrantIds.length,
    howItEndsLine,
    endDateLine,
    onParkOutcomeLine,
    exitBeforeExpiry: wvExitBeforeExpiry,
    finalDayExitLine,
    estimatedMaxBuys,
  };
}

/**
 * Pure basket toggle used by the coin picker.
 * Weathervane v2/v3 rides strictly one market coin (schemas/farmhands/weathervane.v3.schema.json `asset`),
 * so clicking another coin replaces the current selection instead of appending a second row.
 */
export function applyBasketCoinToggle(
  prev: HireSettingsDraft,
  token: TokenInfo,
): HireSettingsDraft {
  const exists = prev.basket.some((row) => row.address.toLowerCase() === token.address.toLowerCase());
  let nextRows: HireBasketRow[];
  if (exists) {
    if (prev.farmhand === "weathervane") {
      if (prev.basket.length <= 1) return prev;
      nextRows = prev.basket.filter((row) => row.address.toLowerCase() === token.address.toLowerCase()).slice(0, 1);
    } else {
      nextRows = prev.basket.filter((row) => row.address.toLowerCase() !== token.address.toLowerCase());
    }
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
  return { ...prev, basket: split };
}

/** Parses the optional slippage % text without ever producing NaN in the hire draft. */
export function parseSlippagePercentInput(
  raw: string,
): { kind: "empty" } | { kind: "valid"; bps: number } | { kind: "invalid" } {
  const trimmed = raw.trim().replace(/%$/, "").trim();
  if (trimmed === "") return { kind: "empty" };
  const bps = parsePercentToBps(trimmed);
  if (bps === undefined) return { kind: "invalid" };
  return { kind: "valid", bps };
}

/**
 * Goal-first Hire Workspace:
 * Leads with "What happens to my money", plain questions ("How much should X manage?", "How careful?",
 * "How should it end?"), renders ONLY `buildSignedHirePlan` output for every hosted figure, previews
 * your wallet via WalletPreview, supports atomic Replace in one signature, and tucks Adjust/Fine Print/Advanced
 * behind progressive disclosure.
 */
/** Moves scroll and focus onto the Transaction review panel after a user-initiated review resolves. */
export function syncPendingReviewFocus(args: {
  pending: boolean;
  reviewing: boolean;
  hasReview: boolean;
  hasError: boolean;
  panel: ScrollableFocusable | null;
}): boolean {
  if (!args.pending) return false;
  if (!args.reviewing && !args.hasReview && !args.hasError) return true;
  scrollAndFocusElement(args.panel);
  return args.reviewing;
}

/** Pure keyboard navigation helper for the Weathervane single-select coin radiogroup (WAI-ARIA roving tabindex). */
export function nextRadioIndex(currentIndex: number, total: number, key: string): number | null {
  if (total <= 0) return null;
  if (key === "ArrowRight" || key === "ArrowDown") return (currentIndex + 1) % total;
  if (key === "ArrowLeft" || key === "ArrowUp") return (currentIndex - 1 + total) % total;
  if (key === "Home") return 0;
  if (key === "End") return total - 1;
  return null;
}

export function selectHireComfort(onDraftChange: HireWorkspaceProps["onDraftChange"], tier: ComfortTier) {
  onDraftChange((draft) => ({ ...applyHirePreset(draft, tier), expiryDays: draft.expiryDays }));
}

function ConfirmedFirstCheckStatus({
  config,
  vault,
  confirmedHire,
}: {
  config: ChainConfig;
  vault: Address;
  confirmedHire: Extract<HireCompletionState, { kind: "confirmed" }>;
}) {
  const firstHeartbeat = useHeartbeat(config, vault, {
    hireConfirmedAtMs: confirmedHire.hireConfirmedAtMs,
    verifiedSettingsHash: confirmedHire.settingsHash,
  });
  const signedFirstCheck =
    firstHeartbeat.data?.planId?.toLowerCase() === confirmedHire.hash.toLowerCase() &&
    firstHeartbeat.verifiedReports.some(
      ({ result }) => result.status === "verified" && result.settingsHash === confirmedHire.settingsHash,
    );
  return (
    <p className="small muted" role="status">
      {signedFirstCheck
        ? "First signed Farmhand check verified."
        : firstHeartbeat.unavailableMessage ??
          (firstHeartbeat.error ? "Couldn’t read the first Farmhand check." : "Waiting for the first signed Farmhand check.")}
    </p>
  );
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
  signedPlan = null,
  planLoading = false,
  currentSettingsState,
  retryingCurrentSettings,
  onRetryCurrentSettings,
  activeHostedFarmhand,
  hostedGrantsHold,
  hasOtherVault = false,
  hasGuardedAdapter = false,
  guardedAdapterSlippageBps,
  review,
  reviewing,
  reviewError,
  acknowledged,
  onAcknowledgedChange,
  onBuildReview,
  onSign,
  txState,
  txBusy,
  walletCancelled = false,
  inFlightPhase,
  inFlightHash,
  completion,
  wakeup,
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
  const pendingReviewScrollRef = useRef(false);
  const seedTrayRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    pendingReviewScrollRef.current = syncPendingReviewFocus({
      pending: pendingReviewScrollRef.current,
      reviewing,
      hasReview: Boolean(review),
      hasError: Boolean(reviewError),
      panel: reviewPanelRef.current,
    });
  }, [reviewing, review, reviewError]);

  const requestReviewAndScroll = () => {
    pendingReviewScrollRef.current = true;
    onBuildReview();
  };
  const [expandedAsset, setExpandedAsset] = useState<string | null>(null);
  const [copiedHash, setCopiedHash] = useState(false);
  const [copiedCalldata, setCopiedCalldata] = useState(false);
  const [slippageDraftInput, setSlippageDraftInput] = useState<{
    raw: string;
    bps: number | undefined;
    invalid: boolean;
  } | null>(null);
  const slippageInputInvalid = Boolean(
    slippageDraftInput &&
      slippageDraftInput.invalid &&
      Object.is(slippageDraftInput.bps, draft.maxSlippageBps),
  );
  const slippageInputValue =
    slippageDraftInput && Object.is(slippageDraftInput.bps, draft.maxSlippageBps)
      ? slippageDraftInput.raw
      : draft.maxSlippageBps === undefined || !Number.isFinite(draft.maxSlippageBps)
        ? ""
        : String(Number((draft.maxSlippageBps / 100).toFixed(2)));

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
    () => tokens.filter((token) => token.address.toLowerCase() !== draft.stableAddress.toLowerCase()),
    [tokens, draft.stableAddress],
  );

  const selectedStable = stableOptions.find((token) => token.address.toLowerCase() === draft.stableAddress.toLowerCase());
  const stableDecimals = selectedStable?.decimals ?? registry.settlement?.decimals ?? 6;
  const vaultStableToken = state.tokens.find(
    (token) => draft.stableAddress && token.address.toLowerCase() === draft.stableAddress.toLowerCase(),
  );
  const vaultStableBalance = vaultStableToken?.balance;
  const vaultStableFormatted =
    vaultStableBalance !== undefined && vaultStableToken?.decimals !== undefined
      ? formatTokenAmount(vaultStableBalance, vaultStableToken.decimals, vaultStableToken.symbol)
      : null;
  const vaultWholeStable =
    vaultStableBalance !== undefined && vaultStableToken?.decimals !== undefined
      ? Number(vaultStableBalance / 10n ** BigInt(vaultStableToken.decimals))
      : 0;

  const isHostedBasket = draft.farmhand === "weathervane" || draft.farmhand === "trench-digger";
  const activePlan = isHostedBasket ? (review?.plan ?? signedPlan ?? null) : null;
  const planView = useMemo(
    () => (activePlan ? extractSignedPlanView(activePlan, registry) : null),
    [activePlan, registry],
  );
  const tdPlan = activePlan && activePlan.settings.farmhand === "trench-digger" ? activePlan.settings : null;
  const wvPlan =
    activePlan &&
    activePlan.settings.farmhand === "weathervane" &&
    (activePlan.settings.schemaVersion === "2" || activePlan.settings.schemaVersion === "3")
      ? activePlan.settings
      : null;
  const tdPlanExit: TrenchDiggerExit =
    (tdPlan && "exit" in tdPlan ? tdPlan.exit : undefined) ?? TRENCH_DIGGER_DEFAULT_EXIT;
  const wvPlanOnPark = wvPlan?.onPark ?? "hold";
  const wvPlanExitBeforeExpiry = Boolean(
    wvPlan && wvPlan.schemaVersion === "3" && wvPlan.exitBeforeExpiry === true,
  );

  const validationIssues = useMemo(
    () => validateHireSettings(draft, { chainId: config.id, stableDecimals }),
    [draft, config.id, stableDecimals],
  );
  const blockingIssues = validationIssues.filter((issue) => issue.severity === "error");
  const issueByField = (field: string) => blockingIssues.find((issue) => issue.field === field)?.message;
  const settingsBundle = useMemo(() => buildCanonicalSettings(draft, config.id), [draft, config.id]);
  const confirmedHire = completion?.kind === "confirmed" && completion.hireConfirmedAtMs !== undefined ? completion : undefined;
  const customTotals = useMemo(() => summarizeHireTotals(draft, stableDecimals), [draft, stableDecimals]);
  const derivedBuyCap = draft.farmhand === "trench-digger" ? trenchDiggerBuyCap(draft, stableDecimals) : undefined;
  const customHeadline = useMemo(() => buildHireContractHeadline(draft), [draft]);

  const assetChecks = useMemo(
    () =>
      deriveBasketAssetChecks({
        config,
        state,
        basket: draft.basket,
        routeChecks: review?.routeChecks,
        maxSlippageBps: draft.maxSlippageBps,
      }),
    [config, state, draft.basket, review?.routeChecks, draft.maxSlippageBps],
  );
  const checkByAddr = useMemo(
    () => new Map(assetChecks.map((check) => [check.address.toLowerCase(), check])),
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

  const activeStrategy = STRATEGY_ROSTER.find((strategy) => strategy.id === draft.farmhand) ?? STRATEGY_ROSTER[0];
  const farmhandLabel = draft.farmhand === "custom" ? "Your own agent" : activeStrategy.name;
  const primaryAssetSymbol = planView?.assetSymbol ?? draft.basket[0]?.symbol ?? marketOptions[0]?.symbol ?? "tWBTC";
  const assetListLabel =
    planView?.assetListLabel ??
    (draft.basket.length > 0 ? joinAssetSymbols(draft.basket.map((row) => row.symbol)) : primaryAssetSymbol);
  const isMultiAsset = (planView?.assets.length ?? draft.basket.length) > 1;

  const isReplacingHosted = Boolean(isHostedBasket && activeHostedFarmhand && activeHostedFarmhand.grantIds.length > 0);
  const isUpdatingSameFarmhand = Boolean(
    isReplacingHosted && activeHostedFarmhand?.farmhand === draft.farmhand,
  );
  const replaceHeadline = isReplacingHosted
    ? isUpdatingSameFarmhand
      ? `Update ${farmhandLabel} on this vault`
      : `Replace ${activeHostedFarmhand!.name} with ${farmhandLabel}`
    : null;

  const openDisclosure = (el: HTMLDetailsElement | null) => {
    if (!el) return;
    el.open = true;
    el.querySelector("summary")?.focus();
  };

  const selectFarmhand = (nextId: HireFarmhandId) => {
    if (nextId === draft.farmhand) return;
    const stable =
      stableOptions.find((token) => token.address.toLowerCase() === draft.stableAddress.toLowerCase()) ??
      stableOptions[0];
    const currentAssets = draft.basket
      .map((row) => marketOptions.find((token) => token.address.toLowerCase() === row.address.toLowerCase()))
      .filter((token): token is TokenInfo => Boolean(token));
    const seedAssets = currentAssets.length > 0 ? currentAssets : marketOptions.slice(0, 1);
    onDraftChange(() =>
      createInitialHireDraft({ farmhand: nextId, stable, initialAssets: seedAssets, comfort: draft.comfort }),
    );
  };

  const toggleAssetInBasket = (token: TokenInfo) => {
    onDraftChange((prev) => applyBasketCoinToggle(prev, token));
  };

  const setTotalBudget = (wholeAmount: number) => {
    const clean = Math.max(1, Math.round(wholeAmount));
    onDraftChange((prev) => {
      const nextPerTrade =
        prev.farmhand === "weathervane"
          ? Math.min(prev.totalPerTradeUsd, clean)
          : prev.totalPerTradeUsd;
      const cleared = prev.basket.map((row) => ({ ...row, manualOverride: false }));
      const nextDraft = {
        ...prev,
        totalPerTradeUsd: nextPerTrade,
        totalBudgetUsd: clean,
        basket: cleared,
      };
      return {
        ...nextDraft,
        basket: splitHireBasketByTarget(nextDraft),
      };
    });
  };

  const setTrenchBuySize = (nextRaw: string) => {
    onDraftChange((prev) => ({ ...prev, buySize: nextRaw }));
  };

  const setTrenchExit = (nextExit: TrenchDiggerExit) => {
    onDraftChange((prev) => ({ ...prev, exit: nextExit }));
  };
  const updateRow = (address: Address, patch: Partial<HireBasketRow>) => {
    onDraftChange((prev) => {
      const updated = prev.basket.map((row) =>
        row.address.toLowerCase() === address.toLowerCase() ? { ...row, ...patch } : row,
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

  // Phase 2: Confirmed done screen (HireWakeupScene for hosted Farmhands, money-first FlowDoneScene for BYO)
  if (completion?.kind === "confirmed") {
    if (completion.isKnownFarmhand) {
      return (
        <div className="stack">
          {config.routeUnavailable && (
            <Notice kind="warning">{routeUnavailableNotice(config)}</Notice>
          )}
          <HireWakeupScene
            config={config}
            hash={completion.hash}
            farmhand={completion.farmhandSlug ?? draft.farmhand}
            kind="hosted"
            onChainConfirmed={true}
            settingsBound={Boolean(completion.settingsBound)}
            expectedSettingsHash={completion.settingsHash ?? null}
            liveness={wakeup?.liveness ?? null}
            latestReport={wakeup?.latestReport ?? null}
            proof={wakeup?.proof ?? null}
            latestExecution={wakeup?.latestExecution ?? null}
            elapsedSeconds={wakeup?.elapsedSeconds ?? 0}
            onCheckAgain={wakeup?.onCheckAgain}
            checking={wakeup?.checking ?? false}
            primary={nextLinks.primary}
            secondary={nextLinks.secondary}
          />
          {!wakeup?.latestReport && wakeup?.errorMessage && (
            <Notice kind="warning">
              <div className="vault-dash-notice-row">
                <p>
                  <strong>Could not read live wakeup check yet.</strong> {wakeup.errorMessage}
                </p>
                <button
                  type="button"
                  className="btn btn-secondary btn-small"
                  disabled={wakeup.checking}
                  onClick={wakeup.onCheckAgain}
                >
                  {wakeup.checking ? "Checking…" : "Check again"}
                </button>
              </div>
            </Notice>
          )}
          {!wakeup?.latestReport && !wakeup?.errorMessage && wakeup?.unavailableMessage && (
            <Notice kind="info">
              <p>
                <strong>Live check view is not available yet.</strong> {wakeup.unavailableMessage} Your
                permissions are already confirmed on-chain and you can open your vault now.
              </p>
            </Notice>
          )}
          {!wakeup && confirmedHire && (
            <ConfirmedFirstCheckStatus
              config={config}
              vault={state.address}
              confirmedHire={confirmedHire}
            />
          )}
        </div>
      );
    }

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
        title={`${completion.operatorName} is ready`}
        artwork={art.contractScrollSeal}
        companionArt={activeStrategy.restingArt}
        summary={
          readbackLines.length > 0 ? (
            <ul className="flow-done-list">
              {readbackLines.map((line) => (
                <li key={line.id}>{line.text}</li>
              ))}
            </ul>
          ) : (
            <p>
              Permissions for <strong>{completion.operatorName}</strong> across {completion.assetCount}{" "}
              {completion.assetCount === 1 ? "asset" : "assets"} are now live on vault{" "}
              <strong>{vaultName}</strong>. Only your wallet can withdraw.
            </p>
          )
        }
        details={
          (completion.settingsSchemaId && completion.settingsHash) || config.routeUnavailable ? (
            <div className="stack">
              {completion.settingsSchemaId && completion.settingsHash && (
                <p className="small muted">
                  Settings saved: <strong>{completion.settingsSchemaId}</strong> · hash{" "}
                  <span className="mono">{shortAddress(completion.settingsHash)}</span>
                </p>
              )}
              {config.routeUnavailable && (
                <Notice kind="warning">{routeUnavailableNotice(config)}</Notice>
              )}
            </div>
          ) : undefined
        }
        primary={nextLinks.primary}
        secondary={nextLinks.secondary}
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
        resetLabel="Review plan again"
      />
    );
  }

  const simulationOk = review?.simulation !== undefined && "ok" in review.simulation && review.simulation.ok;
  const hasBlockingReviewCheck = Boolean(review?.checks?.some((check) => check.severity === "blocking"));
  const reviewAllowsSign = (review?.canSign ?? simulationOk) && !hasBlockingReviewCheck;
  const activeRegistryEntry = rosterById.get(draft.farmhand);
  const farmhandUnavailable = activeRegistryEntry !== undefined && activeRegistryEntry.availability !== "available";
  const targetsHostedOperator = draft.farmhand !== "custom" || customTargetsHosted;
  const blockedByHostedHold = Boolean(hostedGrantsHold && targetsHostedOperator);
  const replaceUnavailable = Boolean(
    review?.checks?.some((check) => check.code === "replace-unavailable"),
  );
  const blockedByExistingHosted = Boolean(
    activeHostedFarmhand && targetsHostedOperator && (!isHostedBasket || replaceUnavailable),
  );
  const slippageInputError = slippageInputInvalid
    ? "The slippage limit must be a number from 0.01% to 5% with at most 2 decimal places."
    : issueByField("maxSlippageBps");
  const hasBlockingValidation =
    blockingIssues.length > 0 ||
    slippageInputInvalid ||
    !customAddrValid ||
    farmhandUnavailable ||
    blockedByHostedHold ||
    blockedByExistingHosted;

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
            ? slippageInputError ??
              blockingIssues[0]?.message ??
              (!customOpCheck.valid ? customOpCheck.error : "Enter a valid separate address for your agent.")
            : !knownOperator && draft.farmhand !== "custom"
              ? `Farmhand address not configured for ${config.name} yet.`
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
            ? "Tick the confirmation box after reviewing your exact limits."
            : undefined;
  const canSign = !signDisabledReason && !txBusy && !reviewing;

  const cancelledInWallet =
    walletCancelled ||
    (txState.status === "failed" && !txState.hash && isMetaMaskCancelError(txState.error));

  const currentWvTargetPct = wvPlan?.riskOnSharePct ?? draft.riskOnSharePct;
  const currentWvLossStopPct = wvPlan?.lossParkPct ?? draft.lossParkPct;
  const currentTdBuySize = tdPlan?.buySize ?? normalizeDecimalAmount(draft.buySize);
  const currentTdBudgetFormatted =
    planView?.totalBuyBudgetFormatted ?? `${draft.totalBudgetUsd} ${draft.stableSymbol}`;

  const currentTdExecsPerWindow = planView?.maxExecutionsPerWindow ?? draft.maxTradesPerWindow;
  const currentTdWindowHours = planView?.windowHours ?? draft.windowHours;

  const currentBudgetWhole = Math.max(1, Math.round(draft.totalBudgetUsd));
  const tierMatchesCurrent = (tier: ComfortTier): boolean => {
    const preset = COMFORT_DEFAULTS[tier];
    if (draft.farmhand === "weathervane") {
      const wvMeta = WEATHERVANE_TIER_META[tier];
      return currentWvTargetPct === wvMeta.targetPct && currentWvLossStopPct === wvMeta.lossStopPct;
    }
    if (draft.farmhand === "trench-digger") {
      const expectedBuySize = String(Math.max(1, Math.min(Number(preset.buySize), currentBudgetWhole)));
      return (
        currentTdBuySize === expectedBuySize &&
        currentTdExecsPerWindow === preset.maxTradesPerWindow &&
        currentTdWindowHours === preset.windowHours
      );
    }
    const expectedPerTrade = Math.min(preset.totalPerTradeUsd, currentBudgetWhole);
    return (
      draft.totalPerTradeUsd === expectedPerTrade &&
      draft.maxTradesPerWindow === preset.maxTradesPerWindow &&
      draft.windowHours === preset.windowHours
    );
  };
  const activeComfortTier: ComfortTier | null =
    (["careful", "standard", "busy"] as const).find(tierMatchesCurrent) ?? null;

  const plannedBudgetRaw =
    planView?.totalBuyBudgetRaw ?? parseAmount(String(draft.totalBudgetUsd), stableDecimals);
  const stableShortfallRaw =
    vaultStableBalance !== undefined &&
    plannedBudgetRaw !== undefined &&
    plannedBudgetRaw > vaultStableBalance
      ? plannedBudgetRaw - vaultStableBalance
      : 0n;
  const shortfallAmountText =
    stableShortfallRaw > 0n
      ? normalizeDecimalAmount(formatUnits(stableShortfallRaw, stableDecimals))
      : null;
  const depositShortfallHref =
    shortfallAmountText && draft.stableAddress
      ? `/vault?vault=${encodeURIComponent(state.address)}&tab=balances&deposit=${encodeURIComponent(shortfallAmountText)}&depositToken=${encodeURIComponent(draft.stableAddress)}`
      : null;

  const deskTitle = replaceHeadline
    ? replaceHeadline
    : draft.farmhand === "trench-digger"
      ? isMultiAsset
        ? `Build positions in ${assetListLabel} by buying dips`
        : `Build a ${primaryAssetSymbol} position by buying dips`
      : draft.farmhand === "weathervane"
        ? `Stay in ${assetListLabel} during uptrends, step to cash on downturns`
        : draft.farmhand === "blue-chip"
          ? "Blue Chip"
          : "Bring your own agent";

  const activeGrantPhrase = activeHostedFarmhand
    ? `${activeHostedFarmhand.grantCount} ${activeHostedFarmhand.grantCount === 1 ? "permission" : "permissions"}`
    : "current permissions";

  const deskSubtitle = isReplacingHosted
    ? isUpdatingSameFarmhand
      ? `${farmhandLabel} is already working for this vault. Signing replaces ${farmhandLabel}'s ${activeGrantPhrase} with your updated limits in one transaction.`
      : `One Farmhand works per vault. Signing replaces ${activeHostedFarmhand!.name}'s ${activeGrantPhrase} and starts ${farmhandLabel} in one transaction. Only your wallet can withdraw.`
    : draft.farmhand === "trench-digger"
      ? "Powered by Trench Digger. Buys dips in small steps using fixed rules, and ends the way you pick below."
      : draft.farmhand === "weathervane"
        ? "Powered by Weathervane. Pick how much to manage, how careful to be, and how this plan ends before you sign."
        : draft.farmhand === "blue-chip"
          ? "Tokenized stocks. Not built yet, planned for Base mainnet."
          : "Your own agent trades inside limits you sign. Your vault enforces them.";

  const vaultShortLabel = `Vault ${shortAddress(state.address)}`;
  const deskKicker = isReplacingHosted ? (
    <>
      REPLACE PLAN · <span className="hire-kicker-vault">{vaultShortLabel}</span>
    </>
  ) : draft.farmhand === "blue-chip" ? (
    "NOT BUILT YET · PLANNED FOR BASE MAINNET"
  ) : (
    <>
      START A PLAN · <span className="hire-kicker-vault">{vaultShortLabel}</span>
    </>
  );

  const currentExit: TrenchDiggerExit = draft.exit ?? TRENCH_DIGGER_DEFAULT_EXIT;
  const isTakeProfitSelected = currentExit.mode === "takeProfit";
  const takeProfitConfig =
    currentExit.mode === "takeProfit" ? currentExit : TRENCH_DIGGER_TAKE_PROFIT_DEFAULTS;

  const walletPreviewSummary = isReplacingHosted
    ? isUpdatingSameFarmhand
      ? `Updates ${farmhandLabel}'s permissions on Vault ${shortAddress(state.address)} in one signature.`
      : `Replaces ${activeHostedFarmhand!.name} with ${farmhandLabel} on Vault ${shortAddress(state.address)} in one signature.`
    : `Sets ${farmhandLabel}'s trading permissions and settings on Vault ${shortAddress(state.address)} in one signature.`;

  const signButtonLabel = isReplacingHosted
    ? isUpdatingSameFarmhand
      ? `Update ${farmhandLabel} in your wallet`
      : `Replace ${activeHostedFarmhand!.name} with ${farmhandLabel}`
    : `Approve ${farmhandLabel} plan in your wallet`;

  const backToPlansFarmhand: HireFarmhandId =
    rosterById.get("weathervane")?.availability === "available" ? "weathervane" : "trench-digger";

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
        <Notice kind={isHostedBasket && !replaceUnavailable ? "info" : "warning"}>
          <div className="stack">
            <p>
              <strong>
                {isHostedBasket && !replaceUnavailable
                  ? `${activeHostedFarmhand.name} is working on this vault now.`
                  : `This vault already has ${activeHostedFarmhand.name} working. Stop ${activeHostedFarmhand.name} first, or use another vault.`}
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
            <p>{routeUnavailableNotice(config)}</p>
          </div>
        </aside>
      )}

      {/* MAIN GOAL-FIRST CONTRACT DESK */}
      <section className="permit-slip hire-desk" aria-labelledby="hire-desk-title">
        <div className="permit-slip-head">
          <div>
            <span className="barn-kicker">{deskKicker}</span>
            <h2 id="hire-desk-title">{deskTitle}</h2>
            <p>{deskSubtitle}</p>
          </div>
          {draft.farmhand !== "blue-chip" && (
            <PermitStamp draft>
              {review?.preview ? "Exact preview ready" : isReplacingHosted ? "One-signature replace" : "Draft plan"}
            </PermitStamp>
          )}
        </div>

        {/* FARMHAND SELECTOR STRIP */}
        <div className="hire-farmhand-grid" role="group" aria-label="Choose a plan">
          {STRATEGY_ROSTER.map((item) => {
            const selected = draft.farmhand === item.id;
            const regEntry = rosterById.get(item.id);
            const availability = farmhandAvailabilityStatus(item, regEntry?.availability, config.name, config.id);
            const unavailable =
              (regEntry !== undefined && regEntry.availability !== "available") ||
              (item.id === "custom" && availability.badgeLabel === "Not deployed yet");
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
                  <small>{availability.badgeLabel}</small>
                  <span className="hire-fh-tag">{item.tagline}</span>
                </span>
              </button>
            );
          })}
        </div>

        {/* BLUE CHIP READ-ONLY PREVIEW */}
        {draft.farmhand === "blue-chip" && (
          <section className="hire-bluechip-preview" aria-label="Blue Chip preview">
            <div className="hire-story-stage">
              <SpotArt asset={art.blueChipPepe} className="hire-story-art" priority />
              <Status label="Not built yet" kind="info" />
            </div>
            <div className="hire-bluechip-body">
              <span className="barn-kicker">TOKENIZED STOCKS · BASE MAINNET</span>
              <h3>Planned for tokenized stocks with market-hours checks</h3>
              <p className="muted">
                Blue Chip is a read-only preview while tokenized stock markets come to Base mainnet. Every swap will check Chainlink stock feeds and market hours on-chain.
              </p>
              <div className="fh-risk-box" role="note" aria-label="Blue Chip risk">
                <span className="fh-risk-kicker">
                  <Icon name="alert" /> RISK
                </span>
                <p>
                  Stock prices can gap overnight when markets are closed, and tokenized stock liquidity can thin out during sharp moves.
                </p>
              </div>
              <div className="actions">
                <button
                  type="button"
                  className="game-btn game-btn-gold"
                  onClick={() => selectFarmhand(backToPlansFarmhand)}
                >
                  Back to plans on {config.name}
                </button>
              </div>
            </div>
          </section>
        )}

        {/* BYO / CUSTOM AGENT PANEL + MANUAL OPERATOR ENTRY */}
        {draft.farmhand === "custom" && (
          <div className="stack">
            <ByoPanel vault={state.address} chainId={config.id} />
            <section className="hire-byo-slot" aria-label="Your agent's limits">
              <div className="hire-byo-slot-head">
                <SpotArt asset={art.customAgentFarmhand} className="hire-byo-art" />
                <div>
                  <ByoBadge />
                  <h3>Set your agent&apos;s limits by hand</h3>
                  <p className="small muted">
                    Enter the separate address your agent signs from. Your vault enforces every cap, budget, rate window, end date and price check on-chain. Only your wallet can withdraw.
                  </p>
                </div>
              </div>
              <label className="field hire-custom-op">
                <span>Your agent&apos;s address</span>
                <input
                  {...fieldErrorProps(`${fieldId}-custom-op`, !customOpCheck.valid ? customOpCheck.error : undefined)}
                  value={customOperatorAddress}
                  placeholder="0x… your agent's separate signing address"
                  onChange={(e) => onCustomOperatorChange(e.target.value)}
                />
                {!customOpCheck.valid && (
                  <FieldError id={`${fieldId}-custom-op`} message={customOpCheck.error} />
                )}
              </label>
            </section>
          </div>
        )}

        {/* HOSTED FARMHAND: LEAD WITH "WHAT HAPPENS TO MY MONEY" DRIVEN STRICTLY BY SignedHirePlan */}
        {isHostedBasket && (
          <section className="hire-story-card" aria-labelledby="hire-story-heading">
            <div className="hire-story-stage">
              <SpotArt asset={activeStrategy.activeArt} className="hire-story-art" priority />
              <Status
                label={
                  planView
                    ? planView.sellGrantCount === 0
                      ? "Buy permission only"
                      : `${planView.permitCount} permissions`
                    : `Ready on ${config.name}`
                }
                kind="info"
              />
            </div>

            <div className="hire-story-main">
              <div className="hire-story-head">
                <h3 id="hire-story-heading">What happens to my money</h3>
                <span className="badge">
                  {draft.farmhand === "trench-digger"
                    ? "Rules only · No model"
                    : "50-day trend · Chainlink prices"}
                </span>
              </div>

              {planView && (tdPlan || wvPlan) ? (
                <>
                  <PlanPath
                    started={{
                      value:
                        planView.farmhand === "trench-digger"
                          ? planView.assets.length > 1
                            ? planView.allBuyCapsEqual
                              ? `Up to ${planView.buyCapFormatted} per dip · ${planView.totalBuyBudgetFormatted} total across ${planView.assetListLabel}`
                              : `${planView.totalBuyBudgetFormatted} total budget across ${planView.assetListLabel}`
                            : `Up to ${planView.buyCapFormatted} per dip · ${planView.totalBuyBudgetFormatted} budget`
                          : planView.assets.length > 1
                            ? planView.allBuyCapsEqual
                              ? `Up to ${planView.buyCapFormatted} per trade · ${planView.totalBuyBudgetFormatted} total across ${planView.assetListLabel}`
                              : `${planView.totalBuyBudgetFormatted} total budget across ${planView.assetListLabel}`
                            : `Up to ${planView.buyCapFormatted} per trade · ${planView.totalBuyBudgetFormatted} budget`,
                      detail: "Cash waits in your vault. Only your wallet can withdraw.",
                    }}
                    rightNow={{
                      value: tdPlan
                        ? planView.assets.length > 1
                          ? `Buys ${tdPlan.buySize} ${planView.stableSymbol} on dips across ${planView.assetListLabel}, up to ${tdPlan.maxBuysPerDay} buys per coin a day`
                          : `Buys ${tdPlan.buySize} ${planView.stableSymbol} on dips, up to ${tdPlan.maxBuysPerDay} buys a day`
                        : planView.assets.length > 1
                          ? `Holds up to ${wvPlan!.riskOnSharePct}% across ${planView.assetListLabel} when trend is up, cash when it breaks`
                          : `Holds ${wvPlan!.riskOnSharePct}% ${planView.assetSymbol} when trend is up, cash when it breaks`,
                      detail:
                        (tdPlan ? tdPlan.newsGate : wvPlan!.newsGate) === "on"
                          ? "Pauses new buys around major news."
                          : "Major-news pause is off.",
                    }}
                    howItEnds={{
                      value: planView.finalDayExitLine
                        ? `${planView.howItEndsLine} ${planView.finalDayExitLine}`
                        : planView.howItEndsLine,
                      detail:
                        planView.howItEndsLine === planView.endDateLine
                          ? undefined
                          : planView.endDateLine,
                    }}
                    activeBeat="how-it-ends"
                  />

                  {/* RULE STRIP FROM EXACT SIGNED SETTINGS */}
                  {tdPlan ? (
                    <div className="hire-rule-strip" role="list" aria-label="Trench Digger rules">
                      <div className="hire-rule-row" role="listitem">
                        <strong>Normal price movement</strong>
                        <span className="small muted">Stays in {planView.stableSymbol} cash and waits for a dip.</span>
                        <span className="badge">Waits</span>
                      </div>
                      {tdPlan.triggers.slice(0, 2).map((trigger, idx) => (
                        <div key={`${trigger.kind}-${idx}`} className="hire-rule-row" role="listitem">
                          <strong>{describeTrigger(trigger, planView.assetListLabel)}</strong>
                          <span className="small muted">
                            Only buys when Coinbase and Chainlink prices agree within {tdPlan.maxSourceGapPct}%.
                          </span>
                          <span className="badge badge-info">
                            Buys {tdPlan.buySize} {planView.stableSymbol}
                          </span>
                        </div>
                      ))}
                      <div className="hire-rule-row is-accent" role="listitem">
                        <strong>
                          {tdPlanExit.mode === "takeProfit"
                            ? `Take profit at +${tdPlanExit.upPct}%`
                            : "Ending: Hold until you withdraw"}
                        </strong>
                        <span className="small muted">{planView.howItEndsLine}</span>
                        <span className="badge">
                          {tdPlanExit.mode === "takeProfit"
                            ? `Sell ${tdPlanExit.sellSharePct}%`
                            : "Hold"}
                        </span>
                      </div>
                    </div>
                  ) : wvPlan ? (
                    <div className="hire-rule-strip" role="list" aria-label="Weathervane rules">
                      <div className="hire-rule-row" role="listitem">
                        <strong>
                          Close {wvPlan.hysteresisPct}% above {wvPlan.maDays}-day average
                        </strong>
                        <div className="hire-rule-meter">
                          <Meter
                            percent={wvPlan.riskOnSharePct}
                            role="meter"
                            tone="share"
                            ariaLabel={`${planView.assetListLabel} target share when trend is up`}
                            ariaValueText={`${wvPlan.riskOnSharePct}% ${planView.assetListLabel}`}
                          />
                        </div>
                        <span className="badge badge-info">
                          Holds {wvPlan.riskOnSharePct}% {planView.assetListLabel}
                        </span>
                      </div>
                      <div className="hire-rule-row" role="listitem">
                        <strong>Inside the {wvPlan.hysteresisPct}% middle band</strong>
                        <span className="small muted">Stays in its current position to avoid noisy flips.</span>
                        <span className="badge">Stays put</span>
                      </div>
                      <div className="hire-rule-row" role="listitem">
                        <strong>
                          Close {wvPlan.hysteresisPct}% below {wvPlan.maDays}-day average
                        </strong>
                        <span className="small muted">Moves into 100% {planView.stableSymbol} cash.</span>
                        <span className="badge">100% cash</span>
                      </div>
                      <div className="hire-rule-row is-accent" role="listitem">
                        <strong>{wvPlan.lossParkPct}% loss stop</strong>
                        <span className="small muted">{planView.onParkOutcomeLine}</span>
                        <span className="badge">
                          {wvPlanOnPark === "exit-to-cash" ? "Move to cash" : "Hold and pause"}
                        </span>
                      </div>
                      {wvPlanExitBeforeExpiry && planView.finalDayExitLine && (
                        <div className="hire-rule-row is-accent" role="listitem">
                          <strong>Final day rule</strong>
                          <span className="small muted">{planView.finalDayExitLine}</span>
                          <span className="badge badge-info">24h before end</span>
                        </div>
                      )}
                    </div>
                  ) : null}
                </>
              ) : (
                <p className="small muted">
                  {planLoading
                    ? "Reading live Chainlink prices to compute the exact signed plan…"
                    : "Fix the highlighted settings below to compute the exact signed plan."}
                </p>
              )}

              <div className="fh-risk-box" role="note" aria-label="Strategy risk">
                <span className="fh-risk-kicker">
                  <Icon name="alert" /> RISK
                </span>
                <p>
                  {draft.farmhand === "trench-digger"
                    ? "Keeps buying into deeper drops until your budget runs out. Losses can grow in a long decline, and take profit only runs if your bought position reaches your target above cost."
                    : "Most weeks it does nothing. It can lose money in choppy sideways markets and can trail simply holding during sharp rallies."}
                </p>
              </div>
            </div>
          </section>
        )}

        {/* PLAIN QUESTIONS (FOR HOSTED + CUSTOM; HIDDEN FOR BLUE CHIP) */}
        {draft.farmhand !== "blue-chip" && (
          <>
            {/* QUESTION 1: WHICH COIN */}
            <fieldset className="hire-step-block">
              <legend className="hire-step-legend">
                <span className="home-beat-num">1</span>{" "}
                {draft.farmhand === "weathervane"
                  ? "Which coin is this plan for?"
                  : draft.farmhand === "trench-digger"
                    ? "Which coin should Trench Digger buy on dips?"
                    : "Choose your market pair"}
                <span className="hire-step-count">
                  Cash token · {draft.stableSymbol}
                </span>
              </legend>

              {draft.farmhand === "custom" && stableOptions.length > 1 && (
                <div className="hire-stable-row">
                  <label className="field hire-stable-select">
                    <span>Cash token</span>
                    <select
                      value={draft.stableAddress}
                      onChange={(e) => {
                        const chosen = stableOptions.find(
                          (token) => token.address.toLowerCase() === e.target.value.toLowerCase(),
                        );
                        if (!chosen) return;
                        onDraftChange((prev) => ({
                          ...prev,
                          stableAddress: chosen.address,
                          stableSymbol: chosen.symbol,
                          basket: prev.basket.filter(
                            (row) => row.address.toLowerCase() !== chosen.address.toLowerCase(),
                          ),
                        }));
                      }}
                    >
                      {stableOptions.map((token) => (
                        <option key={token.address} value={token.address}>
                          {token.symbol} · {token.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              )}

              <div
                ref={seedTrayRef}
                className="hire-seed-tray"
                role={draft.farmhand === "weathervane" ? "radiogroup" : "group"}
                aria-label="Available market coins"
              >
                {(() => {
                  const isSingleSelect = draft.farmhand === "weathervane";
                  const selectedIdx = isSingleSelect
                    ? marketOptions.findIndex((option) =>
                        draft.basket.some((row) => row.address.toLowerCase() === option.address.toLowerCase()),
                      )
                    : -1;
                  const rovingTabIdx = selectedIdx >= 0 ? selectedIdx : 0;
                  return marketOptions.map((token, idx) => {
                    const inBasket = draft.basket.some(
                      (row) => row.address.toLowerCase() === token.address.toLowerCase(),
                    );
                    const check = checkByAddr.get(token.address.toLowerCase());
                    const badge = check ? basketAssetBadge(check, config.testnet) : undefined;
                    return (
                      <button
                        key={token.address}
                        type="button"
                        role={isSingleSelect ? "radio" : undefined}
                        tabIndex={isSingleSelect ? (idx === rovingTabIdx ? 0 : -1) : undefined}
                        className={`hire-seed-packet ${inBasket ? "is-planted" : ""}`}
                        aria-checked={isSingleSelect ? inBasket : undefined}
                        aria-pressed={isSingleSelect ? undefined : inBasket}
                        onClick={() => toggleAssetInBasket(token)}
                        onKeyDown={
                          isSingleSelect
                            ? (event) => {
                                const next = nextRadioIndex(idx, marketOptions.length, event.key);
                                if (next === null) return;
                                event.preventDefault();
                                toggleAssetInBasket(marketOptions[next]);
                                seedTrayRef.current
                                  ?.querySelectorAll<HTMLButtonElement>('[role="radio"]')
                                  [next]?.focus();
                              }
                            : undefined
                        }
                      >
                        <TokenChip symbol={token.symbol} size="sm" />
                        {badge && <Status label={badge.label} kind={badge.kind} />}
                        <span className="hire-seed-mark" aria-hidden="true">
                          {inBasket ? <Icon name="check" /> : isSingleSelect ? null : <Icon name="plus" />}
                        </span>
                      </button>
                    );
                  });
                })()}
              </div>

              <BasketPriceGuidance assetChecks={assetChecks} testnet={config.testnet} />

              {draft.basket.some((row) =>
                validationIssues.some((issue) => issue.assetAddress?.toLowerCase() === row.address.toLowerCase()),
              ) && (
                <div className="hire-inline-guidance">
                  {validationIssues
                    .filter((issue) => issue.assetAddress)
                    .map((issue) => (
                      <div key={issue.id} className="hire-issue-pill">
                        <span>{issue.message}</span>
                        {issue.fix && (
                          <button
                            type="button"
                            className="hire-fix-btn"
                            onClick={() => onDraftChange(issue.fix!.apply)}
                          >
                            {issue.fix.label}
                          </button>
                        )}
                      </div>
                    ))}
                </div>
              )}
            </fieldset>

            {/* QUESTION 2: HOW MUCH SHOULD IT MANAGE? */}
            <fieldset className="hire-step-block">
              <legend className="hire-step-legend">
                <span className="home-beat-num">2</span> How much should {farmhandLabel} manage?
                {vaultStableFormatted && (
                  <span className="hire-step-count">In your vault · {vaultStableFormatted}</span>
                )}
              </legend>

              <div className="hire-chip-row" role="group" aria-label="Quick total budget presets">
                {BUDGET_PRESETS.map((amount) => (
                  <button
                    key={amount}
                    type="button"
                    className={`hire-chip-btn ${draft.totalBudgetUsd === amount ? "is-active" : ""}`}
                    aria-pressed={draft.totalBudgetUsd === amount}
                    onClick={() => setTotalBudget(amount)}
                  >
                    {amount} {draft.stableSymbol}
                  </button>
                ))}
                {vaultWholeStable >= 1 && (
                  <button
                    type="button"
                    className={`hire-chip-btn ${draft.totalBudgetUsd === vaultWholeStable ? "is-active" : ""}`}
                    aria-pressed={draft.totalBudgetUsd === vaultWholeStable}
                    onClick={() => setTotalBudget(vaultWholeStable)}
                  >
                    All in vault · {vaultWholeStable} {draft.stableSymbol}
                  </button>
                )}
              </div>

              <div className="form-grid">
                <label className="field">
                  <span>Total budget · {draft.stableSymbol}</span>
                  <input
                    {...fieldErrorProps(`${fieldId}-total-budget`, issueByField("buyBudget"))}
                    type="number"
                    min={1}
                    step={1}
                    value={draft.totalBudgetUsd}
                    onChange={(e) => setTotalBudget(Number(e.target.value) || 1)}
                  />
                  <FieldError id={`${fieldId}-total-budget`} message={issueByField("buyBudget")} />
                </label>

                {draft.farmhand === "trench-digger" && (
                  <label className="field">
                    <span>Amount per dip · {draft.stableSymbol}</span>
                    <input
                      {...fieldErrorProps(`${fieldId}-per-dip`, issueByField("buySize"))}
                      inputMode="decimal"
                      value={draft.buySize}
                      onChange={(e) => setTrenchBuySize(e.target.value)}
                    />
                    <FieldError id={`${fieldId}-per-dip`} message={issueByField("buySize")} />
                  </label>
                )}
              </div>

              {stableShortfallRaw > 0n && shortfallAmountText && depositShortfallHref && (
                <div className="hire-inline-guidance" role="status">
                  <div className="hire-issue-pill">
                    <span>
                      Your vault has {vaultStableFormatted ?? `0 ${draft.stableSymbol}`}, below your{" "}
                      {planView?.totalBuyBudgetFormatted ?? `${draft.totalBudgetUsd} ${draft.stableSymbol}`} budget.
                    </span>
                    <Link className="game-btn game-btn-gold game-btn-sm" href={depositShortfallHref}>
                      <Icon name="sprout" /> Deposit {shortfallAmountText} {draft.stableSymbol} first
                    </Link>
                  </div>
                </div>
              )}

              {planView && activePlan && (
                <p className="small muted">
                  {activePlan.settings.farmhand === "trench-digger" && planView.estimatedMaxBuys !== null
                    ? planView.assets.length > 1
                      ? `At ${activePlan.settings.buySize} ${planView.stableSymbol} per dip, a ${planView.totalBuyBudgetFormatted} total budget across ${planView.assetListLabel} funds up to ${planView.estimatedMaxBuys} dip ${planView.estimatedMaxBuys === 1 ? "buy" : "buys"}. Only your wallet can withdraw.`
                      : `At ${activePlan.settings.buySize} ${planView.stableSymbol} per dip, a ${planView.buyBudgetFormatted} budget funds up to ${planView.estimatedMaxBuys} dip ${planView.estimatedMaxBuys === 1 ? "buy" : "buys"}. Only your wallet can withdraw.`
                    : planView.assets.length > 1
                      ? `Sets your ${planView.totalBuyBudgetFormatted} total buy budget across ${planView.assetListLabel} plus per-asset sell permissions on-chain. Only your wallet can withdraw.`
                      : `Sets both your ${planView.buyBudgetFormatted} buy budget and equivalent ${planView.sellBudgetDisplay ?? planView.sellBudgetFormatted ?? ""} sell permission on-chain. Only your wallet can withdraw.`}
                </p>
              )}
            </fieldset>

            {/* QUESTION 3: HOW CAREFUL? */}
            <fieldset className="hire-step-block">
              <legend className="hire-step-legend">
                <span className="home-beat-num">3</span> How careful?
                <span className="hire-step-count">
                  {isHostedBasket ? `Major-news pause · ${draft.newsGate === "on" ? "On" : "Off"}` : "On-chain caps"}
                </span>
              </legend>

              <div className="hire-preset-cards" role="group" aria-label="How careful should this plan be">
                {(["careful", "standard", "busy"] as const).map((tier) => {
                  const selected = activeComfortTier === tier;
                  const preset = COMFORT_DEFAULTS[tier];
                  const wvMeta = WEATHERVANE_TIER_META[tier];
                  const tdMeta = TRENCH_TIER_META[tier];
                  const stableLabel = planView?.stableSymbol ?? draft.stableSymbol;
                  const displayWvTargetPct = selected ? currentWvTargetPct : wvMeta.targetPct;
                  const displayWvLossStopPct = selected ? currentWvLossStopPct : wvMeta.lossStopPct;
                  const displayTdBuySize = selected ? currentTdBuySize : preset.buySize;
                  const displayCustomPerTrade = selected ? draft.totalPerTradeUsd : preset.totalPerTradeUsd;
                  const displayHostedBudget = selected
                    ? `Uses your ${currentTdBudgetFormatted}`
                    : `${preset.totalBudgetUsd} ${stableLabel} budget`;
                  const displayCustomBudget = selected
                    ? `Uses your ${draft.totalBudgetUsd} ${draft.stableSymbol}`
                    : `${preset.totalBudgetUsd} ${draft.stableSymbol} budget`;
                  return (
                    <button
                      key={tier}
                      type="button"
                      className={`hire-preset-card ${selected ? "is-selected" : ""}`}
                      aria-pressed={selected}
                      onClick={() => selectHireComfort(onDraftChange, tier)}
                    >
                      <div className="hire-preset-card-head">
                        <strong>{draft.farmhand === "weathervane" ? wvMeta.label : tdMeta.label}</strong>
                        <span className={`badge ${tier === "standard" ? "badge-info" : ""}`}>
                          {draft.farmhand === "weathervane" ? wvMeta.tag : tdMeta.tag}
                        </span>
                      </div>
                      <p className="small muted">
                        {draft.farmhand === "weathervane"
                          ? wvMeta.summary
                          : draft.farmhand === "trench-digger"
                            ? tdMeta.summary
                            : `Up to ${displayCustomPerTrade} ${draft.stableSymbol} per trade and ${preset.maxTradesPerWindow} trades per window.`}
                      </p>
                      <div className="hire-preset-tags">
                        {draft.farmhand === "weathervane" ? (
                          <>
                            <span className="badge">{displayWvTargetPct}% {assetListLabel} target</span>
                            <span className="badge">{displayWvLossStopPct}% loss stop</span>
                            <span className="badge">{displayHostedBudget}</span>
                          </>
                        ) : draft.farmhand === "trench-digger" ? (
                          <>
                            <span className="badge">{displayTdBuySize} {stableLabel} per dip</span>
                            <span className="badge">Vault limit {preset.maxTradesPerWindow} buys / {preset.windowHours}h</span>
                            <span className="badge">{displayHostedBudget}</span>
                          </>
                        ) : (
                          <>
                            <span className="badge">{displayCustomPerTrade} {draft.stableSymbol} per trade</span>
                            <span className="badge">{selected ? draft.maxTradesPerWindow : preset.maxTradesPerWindow} trades / {selected ? draft.windowHours : preset.windowHours}h</span>
                            <span className="badge">{displayCustomBudget}</span>
                          </>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>

              {activeComfortTier === null && (
                <p className="small muted" role="status">
                  {draft.farmhand === "weathervane"
                    ? `Custom settings active: ${currentWvTargetPct}% ${assetListLabel} target · ${currentWvLossStopPct}% loss stop. Pick a card above to reset.`
                    : draft.farmhand === "trench-digger"
                      ? `Custom settings active: ${currentTdBuySize} ${planView?.stableSymbol ?? draft.stableSymbol} per dip · ${currentTdExecsPerWindow} trades per ${currentTdWindowHours}h. Pick a card above to reset.`
                      : `Custom limits active: ${draft.totalPerTradeUsd} ${draft.stableSymbol} per trade · ${draft.maxTradesPerWindow} trades per ${draft.windowHours}h.`}
                </p>
              )}

              {isHostedBasket && (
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
                      Pauses new buys around Fed and US inflation announcements, during a USDC depeg, and for 72 hours after a large exchange hack. Never forces a trade.
                    </small>
                  </span>
                </label>
              )}
            </fieldset>

            {/* QUESTION 4: HOW SHOULD IT END? */}
            <fieldset className="hire-step-block">
              <legend className="hire-step-legend">
                <span className="home-beat-num">4</span> How should it end?
                <span className="hire-step-count">
                  {draft.farmhand === "trench-digger"
                    ? `${draft.expiryDays} days · ${isTakeProfitSelected ? "Adds a sell permission" : "Buy permission only"}`
                    : draft.farmhand === "weathervane"
                      ? `${draft.expiryDays} days · ${draft.lossParkPct}% loss stop${draft.exitBeforeExpiry ? " · Final-day exit" : ""}`
                      : `${draft.expiryDays} days`}
                </span>
              </legend>

              <div className="stack">
                <div className="hire-tp-row">
                  <span className="small">
                    <strong>How long?</strong>
                  </span>
                  <div className="hire-chip-row" role="group" aria-label="Plan length">
                    {TERM_CHOICES.map((days) => (
                      <button
                        key={days}
                        type="button"
                        className={`hire-chip-btn ${draft.expiryDays === days ? "is-active" : ""}`}
                        aria-pressed={draft.expiryDays === days}
                        onClick={() => onDraftChange((prev) => ({ ...prev, expiryDays: days }))}
                      >
                        {days} days
                      </button>
                    ))}
                  </div>
                </div>

                {draft.farmhand === "trench-digger" ? (
                  <div className="hire-ending-grid" role="group" aria-label="Trench Digger ending rule">
                    {/* HOLD OPTION — PRE-SELECTED, LABELLED "Default" */}
                    <div className={`hire-ending-card ${!isTakeProfitSelected ? "is-selected" : ""}`}>
                      <button
                        type="button"
                        className="hire-ending-select"
                        aria-pressed={!isTakeProfitSelected}
                        onClick={() => setTrenchExit({ mode: "hold" })}
                      >
                        <div className="hire-preset-card-head">
                          <strong>Hold until you withdraw</strong>
                          <span className="badge badge-info">Default</span>
                        </div>
                        <p className="small muted">
                          Buy dips until your budget is spent or the end date arrives. Your bought {assetListLabel} stays in your vault until you withdraw. No sell permission.
                        </p>
                      </button>
                    </div>

                    {/* TAKE PROFIT OPTION — SUB-DEFAULTS +10%, 50%, STOP */}
                    <div className={`hire-ending-card ${isTakeProfitSelected ? "is-selected" : ""}`}>
                      <button
                        type="button"
                        className="hire-ending-select"
                        aria-pressed={isTakeProfitSelected}
                        onClick={() =>
                          setTrenchExit(
                            isTakeProfitSelected ? currentExit : { ...TRENCH_DIGGER_TAKE_PROFIT_DEFAULTS },
                          )
                        }
                      >
                        <div className="hire-preset-card-head">
                          <strong>Take profit at +{takeProfitConfig.upPct}%</strong>
                          <span className="badge">Adds a sell permission</span>
                        </div>
                        <p className="small muted">
                          When Trench Digger&apos;s own buys are worth {takeProfitConfig.upPct}% more than cost, sell back to {draft.stableSymbol}. Never counts tokens you deposited yourself.
                        </p>
                      </button>

                      <div className="hire-tp-controls">
                        <div className="hire-tp-row">
                          <span className="small">Target</span>
                          <div className="hire-chip-row">
                            {TP_GAIN_PRESETS.map((pct) => (
                              <button
                                key={pct}
                                type="button"
                                className={`hire-chip-btn ${isTakeProfitSelected && takeProfitConfig.upPct === pct ? "is-active" : ""}`}
                                aria-pressed={isTakeProfitSelected && takeProfitConfig.upPct === pct}
                                onClick={() => setTrenchExit({ ...takeProfitConfig, upPct: pct })}
                              >
                                +{pct}%
                              </button>
                            ))}
                            <label className="hire-inline-num">
                              <span className="sr-only">Take profit target percent</span>
                              <input
                                type="number"
                                min={5}
                                max={500}
                                step={1}
                                aria-label="Take profit target percent"
                                value={takeProfitConfig.upPct}
                                onChange={(e) => {
                                  const nextPct = Math.round(Number(e.target.value));
                                  if (Number.isFinite(nextPct) && nextPct >= 5 && nextPct <= 500) {
                                    setTrenchExit({ ...takeProfitConfig, upPct: nextPct });
                                  }
                                }}
                              />
                              <span>%</span>
                            </label>
                          </div>
                        </div>

                        <div className="hire-tp-row">
                          <span className="small">Sell</span>
                          <div className="hire-chip-row" role="group" aria-label="Take profit sell share">
                            {TP_SHARE_CHOICES.map((share) => (
                              <button
                                key={share}
                                type="button"
                                className={`hire-chip-btn ${isTakeProfitSelected && takeProfitConfig.sellSharePct === share ? "is-active" : ""}`}
                                aria-pressed={isTakeProfitSelected && takeProfitConfig.sellSharePct === share}
                                onClick={() => setTrenchExit({ ...takeProfitConfig, sellSharePct: share })}
                              >
                                {share}%
                              </button>
                            ))}
                          </div>
                        </div>

                        <div className="hire-tp-row">
                          <span className="small">Then</span>
                          <div className="hire-chip-row" role="group" aria-label="After take profit">
                            {(["stop", "repeat"] as const).map((afterMode) => (
                              <button
                                key={afterMode}
                                type="button"
                                className={`hire-chip-btn ${isTakeProfitSelected && takeProfitConfig.after === afterMode ? "is-active" : ""}`}
                                aria-pressed={isTakeProfitSelected && takeProfitConfig.after === afterMode}
                                onClick={() => setTrenchExit({ ...takeProfitConfig, after: afterMode })}
                              >
                                {afterMode === "stop" ? "Stop" : "Repeat"}
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                ) : draft.farmhand === "weathervane" ? (
                  <>
                    <div className="hire-ending-grid" role="group" aria-label="Weathervane loss-stop outcome">
                      {(() => {
                        const wvEndingSymbols =
                          planView?.farmhand === "weathervane"
                            ? planView.assets.map((entry) => entry.assetSymbol)
                            : draft.basket.length > 0
                              ? draft.basket.map((row) => row.symbol)
                              : [primaryAssetSymbol];
                        return (
                          <>
                            <button
                              type="button"
                              className={`hire-ending-card hire-ending-select ${draft.onPark === "hold" ? "is-selected" : ""}`}
                              aria-pressed={draft.onPark === "hold"}
                              onClick={() => onDraftChange((prev) => ({ ...prev, onPark: "hold" }))}
                            >
                              <div className="hire-preset-card-head">
                                <strong>Hold your tokens and pause</strong>
                                <span className="badge badge-info">Default</span>
                              </div>
                              {wvEndingSymbols.map((symbol) => (
                                <p key={`hold-${symbol}`} className="small muted">
                                  {renderPlanCatalogLine("plan-exit-on-park-hold", [
                                    { key: "farmhand", kind: "name", value: "weathervane" },
                                    { key: "asset", kind: "symbol", value: symbol },
                                  ])}
                                </p>
                              ))}
                            </button>

                            <button
                              type="button"
                              className={`hire-ending-card hire-ending-select ${draft.onPark === "exit-to-cash" ? "is-selected" : ""}`}
                              aria-pressed={draft.onPark === "exit-to-cash"}
                              onClick={() => onDraftChange((prev) => ({ ...prev, onPark: "exit-to-cash" }))}
                            >
                              <div className="hire-preset-card-head">
                                <strong>Move back to cash, then stop</strong>
                                <span className="badge">Exit sale</span>
                              </div>
                              {wvEndingSymbols.map((symbol) => (
                                <p key={`cash-${symbol}`} className="small muted">
                                  {renderPlanCatalogLine("plan-exit-on-park-cash", [
                                    { key: "farmhand", kind: "name", value: "weathervane" },
                                    { key: "asset", kind: "symbol", value: symbol },
                                    { key: "stable", kind: "symbol", value: draft.stableSymbol },
                                  ])}
                                </p>
                              ))}
                            </button>
                          </>
                        );
                      })()}
                    </div>
                    <label className="flow-check hire-news-gate-toggle">
                      <input
                        type="checkbox"
                        checked={Boolean(draft.exitBeforeExpiry)}
                        onChange={(e) =>
                          onDraftChange((prev) => ({ ...prev, exitBeforeExpiry: e.target.checked }))
                        }
                      />
                      <span>
                        <strong>Sell back to cash before the plan ends</strong>
                        <small className="muted">
                          {" "}
                          Sells back to {draft.stableSymbol} in the final 24 hours before the plan ends, leaving time for execution. Off by default to keep ordinary trend trading.
                        </small>
                      </span>
                    </label>
                  </>
                ) : null}

                {planView && (
                  <p className="small muted">
                    {planView.finalDayExitLine
                      ? `${planView.finalDayExitLine} ${planView.endDateLine}`
                      : planView.endDateLine}
                  </p>
                )}
              </div>
            </fieldset>

            {/* GENERAL VALIDATION GUIDANCE WITH ONE-CLICK FIXES */}
            {validationIssues.filter((issue) => !issue.assetAddress).length > 0 && (
              <div className="hire-guidance-box" role="status" aria-live="polite">
                {validationIssues
                  .filter((issue) => !issue.assetAddress)
                  .map((issue) => (
                    <div key={issue.id} className="hire-issue-pill">
                      <span>
                        <Icon name="alert" /> {issue.message}
                      </span>
                      {issue.fix && (
                        <button
                          type="button"
                          className="hire-fix-btn"
                          onClick={() => onDraftChange(issue.fix!.apply)}
                        >
                          {issue.fix.label}
                        </button>
                      )}
                    </div>
                  ))}
              </div>
            )}

            {/* EXACT AGREEMENT BOX — EVERY NUMBER COMES STRICTLY FROM buildSignedHirePlan */}
            <div className="permit-summary hire-contract-box" aria-label="Exact agreement">
              <span className="barn-kicker">EXACT AGREEMENT · EVERY NUMBER BELOW IS WHAT YOU SIGN</span>

              {isHostedBasket ? (
                planView && (tdPlan || wvPlan) ? (
                  <>
                    <p className="hire-contract-sentence">
                      {tdPlan
                        ? planView.assets.length > 1
                          ? `Buy ${tdPlan.buySize} ${planView.stableSymbol} on dips across ${planView.assetListLabel}, up to ${tdPlan.maxBuysPerDay} buys per asset a day. ${planView.howItEndsLine}`
                          : `Spend ${tdPlan.buySize} ${planView.stableSymbol} on ${planView.assetSymbol} per dip, up to ${tdPlan.maxBuysPerDay} ${tdPlan.maxBuysPerDay === 1 ? "buy" : "buys"} a day. ${planView.howItEndsLine}`
                        : planView.assets.length > 1
                          ? `Hold up to ${wvPlan!.riskOnSharePct}% across ${planView.assetListLabel} when the ${wvPlan!.maDays}-day trend is up, and 100% ${planView.stableSymbol} cash when it breaks. ${planView.howItEndsLine}${planView.finalDayExitLine ? ` ${planView.finalDayExitLine}` : ""}`
                          : `Hold up to ${wvPlan!.riskOnSharePct}% ${planView.assetSymbol} when the ${wvPlan!.maDays}-day trend is up, and 100% ${planView.stableSymbol} cash when it breaks. ${planView.howItEndsLine}${planView.finalDayExitLine ? ` ${planView.finalDayExitLine}` : ""}`}
                    </p>
                    <p className="hire-contract-totals">
                      <Icon name="shield" />{" "}
                      <strong>
                        {planView.permitCount === 1
                          ? "1 buy-only permission"
                          : `${planView.permitCount} permissions`}
                        {planView.assets.length > 1 ? (
                          <>
                            {" across "}
                            {planView.assetListLabel}
                            {" · "}
                            {planView.totalBuyBudgetFormatted} total buy budget
                          </>
                        ) : (
                          <>
                            {" · "}Up to {planView.buyCapFormatted} per buy · {planView.totalBuyBudgetFormatted} total buy budget
                            {planView.sellCapDisplay && planView.sellBudgetDisplay
                              ? ` · Sell up to ${planView.sellCapDisplay} per trade, ${planView.sellBudgetDisplay} total`
                              : ""}
                          </>
                        )}
                        {" · "}Expires {planView.expiryDateLabel}.
                      </strong>
                    </p>
                    {planView.assets.length > 1 && (
                      <ul className="flow-done-list" aria-label="Signed limits per asset">
                        {planView.assets.map((entry) => (
                          <li key={entry.assetAddress}>
                            <strong>{entry.assetSymbol}:</strong> Buy up to {entry.buyCapFormatted} per trade,{" "}
                            {entry.buyBudgetFormatted} buy budget
                            {entry.sellCapDisplay && entry.sellBudgetDisplay
                              ? ` · Sell up to ${entry.sellCapDisplay} per trade, ${entry.sellBudgetDisplay} sell budget`
                              : " · Buy permission only"}
                            .
                          </li>
                        ))}
                      </ul>
                    )}
                    <ul className="flow-done-list small muted" aria-label="Pace and price check">
                      <li>
                        {tdPlan
                          ? trenchDiggerPaceSentence(tdPlan.maxBuysPerDay, tdPlan.cooldownHours, planView.assets.length > 1)
                          : `Weathervane's rule: only trades when the ${wvPlan!.maDays}-day trend crosses your ${wvPlan!.hysteresisPct}% band.`}
                      </li>
                      <li>{planView.vaultLimitSentence}</li>
                      <li>{planView.spreadAgreementSentence}</li>
                    </ul>
                    <p className="small muted">
                      {planView.revokedCount > 0
                        ? `Replaces ${activeHostedFarmhand ? `${activeHostedFarmhand.name}'s ` : ""}${planView.revokedCount} active ${planView.revokedCount === 1 ? "permission" : "permissions"} in the same transaction. `
                        : ""}
                      Only your wallet can withdraw.
                    </p>
                  </>
                ) : (
                  <p className="small muted">
                    {planLoading
                      ? "Reading live Chainlink prices to build your exact signed limits…"
                      : "Adjust the highlighted fields to build your exact signed limits."}
                  </p>
                )
              ) : (
                <>
                  <p className="hire-contract-sentence">{customHeadline}</p>
                  <p className="hire-contract-totals">
                    <Icon name="shield" /> <strong>{review?.limitsStatement ?? customTotals.sentence}</strong>
                  </p>
                  <p className="small muted">
                    Every trade clears your vault&apos;s Chainlink price check and expires in {draft.expiryDays} days. Only your wallet can withdraw.
                  </p>
                </>
              )}

              {/* BEFORE METAMASK OPENS STRIP */}
              <WalletPreview
                variant="strip"
                whatThisDoes={`${walletPreviewSummary} Funds leaving your vault right now: none.`}
                targetAddress={state.address}
                targetLabel="your vault"
                fundsMovedSummary="Funds leaving your vault right now: none"
                estimatedFeeLabel={review?.estimatedFee}
                chainName={config.name}
              />

              {hostedAvailabilityForChain(config) && isHostedBasket && (
                <p className="small muted">{hostedAvailabilityForChain(config)}</p>
              )}
            </div>

            <div className="permit-simple-controls">
              <div className="hire-cta-group">
                <button
                  type="button"
                  className="game-btn game-btn-gold"
                  disabled={reviewing || txBusy || Boolean(reviewDisabledReason)}
                  onClick={requestReviewAndScroll}
                >
                  <Icon name="permit" />{" "}
                  {reviewing
                    ? "Simulating exact batch…"
                    : review?.preview
                      ? "Refresh review"
                      : isReplacingHosted
                        ? replaceHeadline ?? "Review replacement"
                        : "Review permissions"}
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
                  onClick={() => (review?.preview || activePlan ? openDisclosure(finePrintRef.current) : requestReviewAndScroll())}
                >
                  Read the fine print
                </button>
                <button type="button" onClick={() => openDisclosure(advancedRef.current)}>
                  Advanced
                </button>
              </div>
            </div>
          </>
        )}
      </section>

      {/* PROGRESSIVE DISCLOSURE LAYERS (HIDDEN FOR BLUE CHIP) */}
      {draft.farmhand !== "blue-chip" && (
        <>
          {/* LAYER 1: ADJUST — STRATEGY SETTINGS, TRIGGERS, PER-ASSET LIMITS, WINDOW, EXPIRY */}
          <details className="permit-layer" ref={adjustRef}>
            <summary>Adjust settings and limits</summary>
            <div className="permit-layer-body stack">
              {draft.farmhand === "trench-digger" && (
                <section className="hire-adjust-group">
                  <h3>Dip triggers and pacing</h3>
                  <p className="small muted">
                    Any single trigger firing starts a buy. Prices read {draft.priceSource === "coinbase" ? "Coinbase" : "Chainlink"} and hold if Coinbase and Chainlink differ by more than {draft.maxSourceGapPct}%.
                  </p>
                  <div className="hire-trigger-list">
                    {draft.triggers.map((tr, idx) => (
                      <div key={idx} className="hire-trigger-row">
                        <span className="hire-trigger-preview">
                          {describeTrigger(tr, draft.basket[0]?.symbol ?? "tWBTC")}
                        </span>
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
                      <span>Cooldown between buys · 6-hour steps</span>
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
                      <span>Price source</span>
                      <select
                        value={draft.priceSource}
                        onChange={(e) =>
                          onDraftChange((prev) => ({ ...prev, priceSource: e.target.value as "coinbase" | "chainlink" }))
                        }
                      >
                        <option value="coinbase">Coinbase · cross-checked with Chainlink</option>
                        <option value="chainlink">Chainlink feed only</option>
                      </select>
                    </label>
                    <label className="flow-check">
                      <input
                        type="checkbox"
                        checked={draft.useDeeperDip}
                        onChange={(e) =>
                          onDraftChange((prev) => ({ ...prev, useDeeperDip: e.target.checked }))
                        }
                      />
                      <span>Scale up on deeper dips · {draft.deeperDipMultiplier}x</span>
                    </label>
                    {draft.useDeeperDip && (
                      <label className="field">
                        <span>Deeper-dip multiplier</span>
                        <input
                          {...fieldErrorProps(`${fieldId}-mult`, issueByField("deeperDipMultiplier"))}
                          type="number"
                          step="0.1"
                          min={1.1}
                          max={3}
                          value={draft.deeperDipMultiplier}
                          onChange={(e) =>
                            onDraftChange((prev) => ({ ...prev, deeperDipMultiplier: Number(e.target.value) }))
                          }
                        />
                        <FieldError id={`${fieldId}-mult`} message={issueByField("deeperDipMultiplier")} />
                      </label>
                    )}
                  </div>
                  {issueByField("triggers") && <FieldError id={`${fieldId}-triggers`} message={issueByField("triggers")} />}
                </section>
              )}

              {draft.farmhand === "weathervane" && (
                <section className="hire-adjust-group">
                  <h3>Weathervane trend rules and safeguards</h3>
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
                            basket: prev.basket.map((row) => ({ ...row, targetPct: nextShare })),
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
                      <span>Max loss stop · %</span>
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

              {/* PER-ASSET CAPS & WINDOW/EXPIRY */}
              <section className="hire-adjust-group">
                <h3>Trade caps, rate window, and term</h3>
                <div className="form-grid">
                  {draft.farmhand !== "trench-digger" && (
                    <label className="field">
                      <span>Per-trade cap · {draft.stableSymbol}</span>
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
                    </label>
                  )}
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
                    <span>Plan length · from How long?</span>
                    <input
                      type="text"
                      readOnly
                      aria-readonly="true"
                      value={`${draft.expiryDays} days`}
                    />
                    <small>Driven by How long? above · 14, 30, or 60 days.</small>
                  </label>
                  {(draft.farmhand === "trench-digger" || draft.farmhand === "weathervane") && (
                    <label className="field">
                      <span>Slippage limit · % optional</span>
                      <input
                        {...fieldErrorProps(`${fieldId}-max-slippage`, slippageInputError)}
                        inputMode="decimal"
                        placeholder="Default 0.5%"
                        value={slippageInputValue}
                        onChange={(e) => {
                          const raw = e.target.value;
                          const parsed = parseSlippagePercentInput(raw);
                          if (parsed.kind === "empty") {
                            setSlippageDraftInput(null);
                            onDraftChange((prev) => ({ ...prev, maxSlippageBps: undefined }));
                            return;
                          }
                          if (parsed.kind === "invalid") {
                            setSlippageDraftInput({ raw, bps: draft.maxSlippageBps, invalid: true });
                            return;
                          }
                          setSlippageDraftInput({ raw, bps: parsed.bps, invalid: false });
                          onDraftChange((prev) => ({ ...prev, maxSlippageBps: parsed.bps }));
                        }}
                      />
                      <small>Empty means 0.5%. Range 0.01% to 5%. Saved only when you set it.</small>
                      <FieldError id={`${fieldId}-max-slippage`} message={slippageInputError} />
                      {(slippageInputInvalid || blockingIssues.find((issue) => issue.id === "max-slippage-bounds")?.fix) && (
                        <button
                          type="button"
                          className="hire-fix-btn"
                          onClick={() => {
                            const fix = blockingIssues.find((issue) => issue.id === "max-slippage-bounds")?.fix;
                            setSlippageDraftInput(null);
                            if (fix) onDraftChange(fix.apply);
                            else onDraftChange((prev) => ({ ...prev, maxSlippageBps: undefined }));
                          }}
                        >
                          {blockingIssues.find((issue) => issue.id === "max-slippage-bounds")?.fix?.label ??
                            "Use the default of 0.5%"}
                        </button>
                      )}
                    </label>
                  )}
                </div>

                {draft.basket.length > 0 && (
                  <div className="hire-basket-list" role="list" aria-label="Per-asset overrides">
                    {draft.basket.map((row) => {
                      const key = row.address.toLowerCase();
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
                              <TokenChip symbol={row.symbol} size="sm" />
                              <span className="hire-row-summary">
                                Buy budget {row.buyBudget} {draft.stableSymbol}
                                {draft.farmhand === "trench-digger"
                                  ? derivedBuyCap === undefined
                                    ? ""
                                    : ` · Cap ${derivedBuyCap} ${draft.stableSymbol} per buy`
                                  : ` · Cap ${row.buyCap} ${draft.stableSymbol}`}
                              </span>
                              <span className="hire-chevron" aria-hidden="true">
                                {isOpen ? "▴" : "▾"}
                              </span>
                            </button>
                          </div>
                          {isOpen && (
                            <div className="hire-basket-row-detail">
                              <div className="hire-cap-grid">
                                {draft.farmhand === "trench-digger" ? (
                                  <div className="field">
                                    <span>Signed cap per buy · {draft.stableSymbol}</span>
                                    <output>{derivedBuyCap === undefined ? "Choose a valid buy size" : derivedBuyCap.toString()}</output>
                                  </div>
                                ) : (
                                  <label className="field">
                                    <span>Buy cap per trade · {draft.stableSymbol}</span>
                                    <input
                                      {...fieldErrorProps(`${fieldId}-buy-cap-${key}`, rowIssues.find((i) => i.field === "buyCap")?.message)}
                                      inputMode="decimal"
                                      value={row.buyCap}
                                      onChange={(e) => updateRow(row.address, { buyCap: e.target.value, manualOverride: true })}
                                    />
                                    <FieldError id={`${fieldId}-buy-cap-${key}`} message={rowIssues.find((i) => i.field === "buyCap")?.message} />
                                  </label>
                                )}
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
                                          ? `Sell cap per trade · USD in ${row.symbol}`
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
                                          ? `Total sell budget · USD in ${row.symbol}`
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
                            </div>
                          )}
                        </article>
                      );
                    })}
                  </div>
                )}
              </section>
            </div>
          </details>

          {/* LAYER 2: FINE PRINT — SETTINGS JSON + HASH + FFS1 SUFFIX + MULTICALL CALLDATA */}
          <details className="permit-layer" ref={finePrintRef}>
            <summary>Read the fine print · settings JSON, hash, and calldata</summary>
            <div className="permit-layer-body stack">
              <div className="actions">
                <Link className="text-link small" href={`${vaultHref("/vault", state.address)}&tab=protections`}>
                  View or edit vault protections →
                </Link>
              </div>
              <CurrentSettingsNotice
                state={currentSettingsState}
                retrying={retryingCurrentSettings}
                onRetry={onRetryCurrentSettings}
                context="fine-print"
              />
              {(review?.transaction || activePlan?.transaction || settingsBundle) && (
                <section className="card">
                  <div className="card-head">
                    <div>
                      <span className="eyebrow">
                        PUBLIC ON-CHAIN SETTINGS ·{" "}
                        {activePlan
                          ? `${activePlan.settings.farmhand}.v${activePlan.settings.schemaVersion}`
                          : settingsBundle?.schemaId ?? "FFS1"}
                      </span>
                      <h3>Canonical settings payload and FFS1 suffix</h3>
                    </div>
                    <div className="actions">
                      <button
                        type="button"
                        className="btn btn-secondary btn-small"
                        onClick={() => {
                          const hashVal =
                            review?.transaction?.settingsHash ??
                            activePlan?.transaction.settingsHash ??
                            settingsBundle?.hash ??
                            "";
                          void navigator.clipboard?.writeText(hashVal);
                          setCopiedHash(true);
                          setTimeout(() => setCopiedHash(false), 1500);
                        }}
                      >
                        <Icon name={copiedHash ? "check" : "copy"} /> {copiedHash ? "Hash copied" : "Copy hash"}
                      </button>
                      {(review?.transaction ?? activePlan?.transaction) && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-small"
                          onClick={() => {
                            const txData = (review?.transaction ?? activePlan?.transaction)!.data;
                            void navigator.clipboard?.writeText(txData);
                            setCopiedCalldata(true);
                            setTimeout(() => setCopiedCalldata(false), 1500);
                          }}
                        >
                          <Icon name={copiedCalldata ? "check" : "copy"} />{" "}
                          {copiedCalldata ? "Calldata copied" : "Copy calldata"}
                        </button>
                      )}
                    </div>
                  </div>
                  <Kv
                    rows={[
                      ["Rulebook", activePlan ? activePlan.settings.rulebook : settingsBundle ? settingsBundle.payload.rulebook : "-"],
                      [
                        "Settings hash",
                        <span key="h" className="mono break">
                          {review?.transaction?.settingsHash ?? activePlan?.transaction.settingsHash ?? settingsBundle?.hash}
                        </span>,
                      ],
                      ...(review?.transaction?.dataSuffix ?? activePlan?.transaction.dataSuffix ?? settingsBundle?.dataSuffix
                        ? ([
                            [
                              "FFS1 suffix",
                              <span key="sfx" className="mono break">
                                {((review?.transaction?.dataSuffix ?? activePlan?.transaction.dataSuffix ?? settingsBundle!.dataSuffix!).length - 2) / 2} bytes
                              </span>,
                            ],
                          ] as [string, ReactNode][])
                        : []),
                      ...(planView
                        ? ([
                            [
                              "Vault hard ceiling",
                              `At most ${planView.rollingWindowTrades} trades every ${planView.windowHours} ${planView.windowHours === 1 ? "hour" : "hours"}, about ${planView.maxReviewTradeUsdCents} per trade at today's prices.`,
                            ],
                            [
                              "Exact permission limits",
                              planView.assets
                                .map((entry) =>
                                  entry.sellCapFormatted && entry.sellBudgetFormatted
                                    ? `${entry.assetSymbol}: Buy up to ${entry.buyCapFormatted} per trade, ${entry.buyBudgetFormatted} total · Sell up to ${entry.sellCapFormatted} per trade, ${entry.sellBudgetFormatted} total`
                                    : `${entry.assetSymbol}: Buy up to ${entry.buyCapFormatted} per trade, ${entry.buyBudgetFormatted} total`,
                                )
                                .join(" · "),
                            ],
                          ] as [string, ReactNode][])
                        : []),
                      ["Combined limits", review?.limitsStatement ?? planView?.limitsStatement ?? customTotals.sentence],
                      ...(wvPlan || settingsBundle?.payload.farmhand === "weathervane"
                        ? ([
                            [
                              "Final day rule",
                              (wvPlan
                                ? wvPlanExitBeforeExpiry
                                : settingsBundle?.payload.farmhand === "weathervane" &&
                                  settingsBundle.payload.exitBeforeExpiry === true)
                                ? `Sell back to ${planView?.stableSymbol ?? draft.stableSymbol} 24 hours before the plan ends · exitBeforeExpiry: true`
                                : "Off · ordinary trend trading",
                            ],
                          ] as [string, ReactNode][])
                        : []),
                      [
                        "Slippage limit",
                        (() => {
                          const base =
                            draft.maxSlippageBps !== undefined && Number.isInteger(draft.maxSlippageBps)
                              ? `${formatBpsPercent(draft.maxSlippageBps)} · custom`
                              : "0.5% · default";
                          if (!hasGuardedAdapter) return base;
                          const adapterLimit =
                            guardedAdapterSlippageBps !== undefined
                              ? ` of ${formatBpsPercent(guardedAdapterSlippageBps)}`
                              : "";
                          return `${base} · swaps through the guarded adapter use its vault slippage limit${adapterLimit} on-chain instead`;
                        })(),
                      ],
                    ]}
                  />
                  <pre className="ff-raw" tabIndex={0} role="region" aria-label="Canonical settings JSON">
                    {review?.transaction
                      ? review.transaction.canonicalJson
                      : activePlan
                        ? activePlan.transaction.canonicalJson
                        : settingsBundle
                          ? JSON.stringify(settingsBundle.payload, null, 2)
                          : ""}
                  </pre>
                  {(review?.transaction ?? activePlan?.transaction) && (
                    <p className="small" data-hire-call-summary>
                      {(() => {
                        // The same request the signing path sends: the reviewed vault and calldata, with no value.
                        const tx = (review?.transaction ?? activePlan?.transaction)!;
                        return describeHireTransaction(
                          { to: tx.vault, data: tx.data },
                          { vault: state.address, settingsHash: tx.settingsHash },
                        );
                      })()}
                    </p>
                  )}
                  {(review?.transaction ?? activePlan?.transaction) && (
                    <DecodedCalls
                      config={config}
                      vault={state.address}
                      tokens={state.tokens}
                      to={(review?.transaction ?? activePlan?.transaction)!.vault}
                      data={(review?.transaction ?? activePlan?.transaction)!.data}
                      showRaw={false}
                    />
                  )}
                  {(review?.transaction ?? activePlan?.transaction) && (
                    <details className="flow-envelope">
                      <summary>
                        Exact multicall and FFS1 suffix calldata ·{" "}
                        {((review?.transaction ?? activePlan?.transaction)!.data.length - 2) / 2} bytes
                      </summary>
                      <pre className="ff-raw" tabIndex={0} role="region" aria-label="Exact multicall calldata with FFS1 suffix">
                        {(review?.transaction ?? activePlan?.transaction)!.data}
                      </pre>
                    </details>
                  )}
                </section>
              )}
            </div>
          </details>

          {/* LAYER 3: ADVANCED — ADAPTERS, FEEDS, SPREADS, STALENESS */}
          {advancedBody && (
            <details className="permit-layer" ref={advancedRef}>
              <summary>Advanced · spreads, feeds, and adapters</summary>
              <div className="permit-layer-body">
                <p className="small muted">
                  Default spread is {DEFAULT_SPREAD_BPS} bps per token, max {MAX_TOKEN_SPREAD_BPS} bps, default feed age {DEFAULT_MAX_FEED_AGE_SECONDS / 3600} hours.{" "}
                  <Link className="text-link small" href={`${vaultHref("/vault", state.address)}&tab=protections`}>
                    Edit vault protections →
                  </Link>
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
            hidden={!reviewing && !review && !reviewError && !cancelledInWallet && txState.status === "idle"}
          >
            {reviewing && <Notice>Building the exact transaction preview…</Notice>}
            {cancelledInWallet && !review?.preview && (
              <p className="hire-cancel-line" role="status">
                You cancelled in your wallet. Nothing was sent.
              </p>
            )}
            {reviewError && (
              <Notice kind="danger" announce={false}>
                Preview failed: {reviewError}
              </Notice>
            )}
            {review && review.errors.length > 0 && (
              <Notice kind="danger">
                <strong>Fix these before signing:</strong>
                <ul>
                  {review.errors.map((err) => (
                    <li key={err}>{err}</li>
                  ))}
                </ul>
              </Notice>
            )}
            {review && review.warnings.length > 0 && (
              <Notice kind="warning">
                <ul>
                  {review.warnings.map((warn) => (
                    <li key={warn}>{warn}</li>
                  ))}
                </ul>
              </Notice>
            )}
            {review?.simulation && "skipped" in review.simulation && (
              <Notice kind="info">{review.simulation.skipped}</Notice>
            )}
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
              <HireReviewChecksList checks={review.checks} />
            )}

            {review?.preview && (
              <>
                <WalletPreview
                  variant="card"
                  whatThisDoes={walletPreviewSummary}
                  targetAddress={state.address}
                  targetLabel="your vault"
                  fundsMovedSummary="Funds leaving your vault right now: none"
                  estimatedFeeLabel={review.estimatedFee}
                  chainName={config.name}
                />

                <Receipt
                  eyebrow={`Owner transaction · ${config.name}`}
                  title={isReplacingHosted ? replaceHeadline ?? "Replace plan" : "Trading permissions and strategy settings"}
                  rows={[
                    ["Signer", account ? <AddressText key="s" address={account} full /> : "Not connected"],
                    ["Vault", <AddressText key="v" config={config} address={state.address} full />],
                    ["Plan", farmhandLabel],
                    ...(wvPlanExitBeforeExpiry
                      ? ([
                          [
                            "Final day rule",
                            `Sell back to ${planView?.stableSymbol ?? draft.stableSymbol} 24 hours before the plan ends`,
                          ],
                        ] as [string, ReactNode][])
                      : []),
                    [
                      "Permissions",
                      planView
                        ? `${planView.assetCount} ${planView.assetCount === 1 ? "asset" : "assets"} · ${planView.permitCount} ${planView.permitCount === 1 ? "permission" : "permissions"}`
                        : `${draft.basket.length} ${draft.basket.length === 1 ? "asset" : "assets"} · ${customTotals.permitCount} permissions`,
                    ],
                    ...(planView && planView.revokedCount > 0
                      ? ([["Replaced permissions", `${planView.revokedCount} revoked in this transaction`]] as [string, ReactNode][])
                      : []),
                    ...(review.transaction ?? settingsBundle
                      ? ([
                          [
                            "Settings hash",
                            <span key="sh" className="mono break">
                              {review.transaction?.settingsHash ?? settingsBundle!.hash}
                            </span>,
                          ],
                        ] as [string, ReactNode][])
                      : []),
                    ...(review.estimatedFee
                      ? ([["Estimated network fee", `about ${review.estimatedFee}`]] as [string, ReactNode][])
                      : []),
                    ["Funds leaving your vault right now", "None"],
                    ["Owner functions granted", "None"],
                  ]}
                  footer="Every number matches the exact simulated transaction and signed settings."
                />

                <details className="permit-layer">
                  <summary>Exact decoded calls · {review.preview.calls.length} calls</summary>
                  <div className="permit-layer-body">
                    <PreviewView preview={review.preview} showWarnings={false} />
                  </div>
                </details>

                <div className="permit-sign">
                  <label className="flow-check">
                    <input
                      type="checkbox"
                      checked={acknowledged}
                      onChange={(e) => onAcknowledgedChange(e.target.checked)}
                    />
                    <span>I reviewed my exact limits and want to sign this transaction.</span>
                  </label>
                  <div className="hire-sign-row">
                    <div className="hire-cta-group">
                      <button type="button" className="game-btn game-btn-gold" onClick={onSign} disabled={!canSign}>
                        <Icon name="permit" /> {signButtonLabel}
                      </button>
                      {signDisabledReason && <small className="barn-disabled-reason">{signDisabledReason}</small>}
                    </div>
                    {cancelledInWallet && (
                      <p className="hire-cancel-line" role="status">
                        You cancelled in your wallet. Nothing was sent.
                      </p>
                    )}
                  </div>
                </div>
              </>
            )}

            {!cancelledInWallet && <TxStatus config={config} state={txState} seal="granted" />}
          </section>
        </>
      )}
    </div>
  );
}

/** Utility helper for external test/preview harnesses to confirm feeds exist cleanly. */
export function describeTokenFeed(config: ChainConfig, token: TokenInfo): string {
  const feed = token.feed ?? config.tokens.find((t) => t.address.toLowerCase() === token.address.toLowerCase())?.feed;
  return feed?.description ?? "Chainlink USD feed";
}
