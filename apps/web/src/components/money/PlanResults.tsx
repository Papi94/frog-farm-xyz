"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { formatUnits } from "viem";
import { type ArtAsset } from "@/art/manifest";
import { Icon } from "@/components/icons";
import {
  isHostedSettingsUnverified,
  renderHostedSettingsLine,
  renderPlanCatalogLine,
  renderPlanHowItEndsLine,
  renderPlanParkedLine,
} from "@/components/plan/catalogAdapter";
import { deriveSpriteState, resolveFarmhandArt } from "@/components/plan/FarmhandSprite";
import { SpotArt } from "@/components/SpotArt";
import { Notice, Status, durationLabel } from "@/components/ui";
import { Meter } from "@/components/ui/Meter";
import { MetricTile, MetricTileGrid } from "@/components/ui/MetricTile";
import { PlanPath } from "@/components/ui/PlanPath";
import { shortAddress } from "@/lib/format";
import {
  computeEffectivePriceE8,
  describeSummaryStatus,
  formatAgeRelative,
  formatAheadTrailingUsdE6,
  formatBpsPct,
  formatDirectionUsdE6,
  formatEndReasonLabel,
  formatExplorerTxUrl,
  formatFarmhandName,
  formatPartialPricingReason,
  formatPriceE8,
  formatSignedTokenRaw,
  formatSignedUsdE6,
  formatTokenRaw,
  formatUsdE6,
  formatUsdE8,
  formatUtcCompact,
  formatUtcDate,
  formatUtcDateTime,
  formatUtcShortDate,
  formatUtcTime,
} from "./format";
import type {
  PlanAsset,
  PlanFill,
  PlanGrant,
  SummaryPlan,
  VaultSummaryV1,
} from "./types";

export interface PlanResultsProps {
  summary: VaultSummaryV1;
  /** Optional on-chain fills from /v1/vaults/{vault}/fills; filtered to summary.plan.grants before display. */
  fills?: readonly PlanFill[];
  /** Reference unix seconds for relative Chainlink age; defaults to summary.asOf.time. */
  nowSeconds?: string;
  /** Optional explorer base URL for transaction links in the fills table. */
  explorerBaseUrl?: string;
  /** Optional callback when the owner clicks "Stop the older plan" on a legacy overlap vault. */
  onStopOverlap?: () => void;
  /** Set to false when PlanStory already renders TakeProfitBar on the same page so take-profit progress appears once. */
  showTakeProfit?: boolean;
  /** Set to false when PlanStory already renders PlanPath on the same page. */
  showPlanPath?: boolean;
  /** Set to false when MoneyTiles already renders the partial pricing notice on the same page. */
  showPartialPricingNotice?: boolean;
  /** Set to false when MoneyTiles already renders the plan status badge in the vault header on the same page. */
  showStatusBadge?: boolean;
  /** Optional controlled asset address for multi-asset basket plans. */
  selectedAssetAddress?: string;
  /** Callback when the owner switches basket asset tabs on a multi-asset plan. */
  onSelectAsset?: (assetAddress: string) => void;
}

/** Resolves the active basket asset from a plan's asset list, defaulting to the first asset. */
export function resolveSelectedPlanAsset(
  assets: readonly PlanAsset[],
  selectedAssetAddress?: string | null,
): PlanAsset | undefined {
  if (assets.length === 0) return undefined;
  if (!selectedAssetAddress) return assets[0];
  const wanted = selectedAssetAddress.toLowerCase();
  return assets.find((entry) => entry.asset.address.toLowerCase() === wanted) ?? assets[0];
}

/** Matches buy and sell grants to the selected basket asset on multi-asset plans. */
export function grantsForPlanAsset(
  plan: Pick<SummaryPlan, "grants" | "assets">,
  planAsset: PlanAsset | undefined,
): { buyGrant: PlanGrant | undefined; sellGrant: PlanGrant | undefined } {
  if (!planAsset || plan.assets.length <= 1) {
    return {
      buyGrant: plan.grants.find((grant) => grant.role === "buy"),
      sellGrant: plan.grants.find((grant) => grant.role === "sell"),
    };
  }
  const assetAddr = planAsset.asset.address.toLowerCase();
  const buyGrant =
    plan.grants.find((grant) => grant.role === "buy" && grant.tokenOut.toLowerCase() === assetAddr) ??
    plan.grants.find((grant) => grant.role === "buy");
  const sellGrant =
    plan.grants.find((grant) => grant.role === "sell" && grant.tokenIn.toLowerCase() === assetAddr) ??
    plan.grants.find((grant) => grant.role === "sell");
  return { buyGrant, sellGrant };
}

/** Filters plan fills to the active basket asset when a plan holds multiple assets. */
export function fillsForPlanAsset(
  fills: readonly PlanFill[] | undefined,
  plan: Pick<SummaryPlan, "grants" | "assets">,
  planAsset: PlanAsset | undefined,
): PlanFill[] | undefined {
  if (!fills) return undefined;
  const planGrantIds = new Set(plan.grants.map((grant) => grant.grantId));
  const scoped = fills.filter((fill) => planGrantIds.has(fill.grantId));
  if (!planAsset || plan.assets.length <= 1) return scoped;
  const assetAddr = planAsset.asset.address.toLowerCase();
  const assetGrantIds = new Set(
    plan.grants
      .filter(
        (grant) =>
          (grant.role === "buy" && grant.tokenOut.toLowerCase() === assetAddr) ||
          (grant.role === "sell" && grant.tokenIn.toLowerCase() === assetAddr),
      )
      .map((grant) => grant.grantId),
  );
  return scoped.filter(
    (fill) =>
      assetGrantIds.has(fill.grantId) ||
      fill.tokenIn.toLowerCase() === assetAddr ||
      fill.tokenOut.toLowerCase() === assetAddr,
  );
}

function artworkForPlan(plan: SummaryPlan): ArtAsset {
  const unverifiedHosted = isHostedSettingsUnverified(plan.kind, plan.settingsStatus);
  const spriteState = deriveSpriteState({
    planState: plan.state,
    activity: plan.activity,
    endReason: plan.endReason,
    liveness: plan.liveness.status,
    unverifiedHosted,
  });
  return resolveFarmhandArt(
    unverifiedHosted ? null : plan.farmhand,
    plan.kind,
    spriteState,
    unverifiedHosted || plan.state === "parked" || plan.state === "finished",
  );
}

export type WeathervaneStance =
  | {
      status: "ready";
      inMarket: boolean;
      assetPct: number;
      stablePct: number;
      assetSymbol: string;
      stableSymbol: string;
      assetBalance: string;
      stableBalance: string;
    }
  | {
      status: "empty";
      inMarket: false;
      assetSymbol: string;
      stableSymbol: string;
      assetBalance: string;
      stableBalance: string;
    }
  | {
      status: "unavailable";
      reason: "stale" | "missing";
      inMarket: boolean | null;
      assetSymbol: string;
      stableSymbol: string;
      assetBalance: string;
      stableBalance: string;
    };

export function computeStance(
  summary: VaultSummaryV1,
  planAsset: PlanAsset | undefined,
): WeathervaneStance | null {
  if (!planAsset) return null;
  const assetToken = summary.money.byToken.find(
    (t) => t.token.toLowerCase() === planAsset.asset.address.toLowerCase(),
  );
  const stableToken = summary.money.byToken.find(
    (t) => t.token.toLowerCase() === planAsset.stable.address.toLowerCase(),
  );
  const assetBalance = assetToken
    ? formatTokenRaw(assetToken.balanceNowRaw, assetToken.decimals, assetToken.symbol)
    : `${planAsset.asset.symbol} balance unavailable`;
  const stableBalance = stableToken
    ? formatTokenRaw(stableToken.balanceNowRaw, stableToken.decimals, stableToken.symbol)
    : `${planAsset.stable.symbol} balance unavailable`;

  const assetStale = assetToken?.priceStatus === "stale";
  const stableStale = stableToken?.priceStatus === "stale";

  if (
    !assetToken ||
    !stableToken ||
    !planAsset.price ||
    assetToken.priceStatus !== "fresh" ||
    stableToken.priceStatus !== "fresh" ||
    assetToken.worthTodayUsdE6 === null ||
    stableToken.worthTodayUsdE6 === null
  ) {
    return {
      status: "unavailable",
      reason: assetStale || stableStale ? "stale" : "missing",
      inMarket: assetToken ? BigInt(assetToken.balanceNowRaw) > 0n : null,
      assetSymbol: planAsset.asset.symbol,
      stableSymbol: planAsset.stable.symbol,
      assetBalance,
      stableBalance,
    };
  }

  const assetUnits = BigInt(assetToken.balanceNowRaw);
  const stableUnits = BigInt(stableToken.balanceNowRaw);
  const inMarket = assetUnits > 0n;
  const assetUsd = BigInt(assetToken.worthTodayUsdE6);
  const stableUsd = BigInt(stableToken.worthTodayUsdE6);
  const totalUsd = assetUsd + stableUsd;

  if (totalUsd <= 0n) {
    if (assetUnits === 0n && stableUnits === 0n) {
      return {
        status: "empty",
        inMarket: false,
        assetSymbol: planAsset.asset.symbol,
        stableSymbol: planAsset.stable.symbol,
        assetBalance,
        stableBalance,
      };
    }
    return {
      status: "unavailable",
      reason: "missing",
      inMarket,
      assetSymbol: planAsset.asset.symbol,
      stableSymbol: planAsset.stable.symbol,
      assetBalance,
      stableBalance,
    };
  }

  const assetPct = Number((assetUsd * 100n) / totalUsd);
  const stablePct = 100 - assetPct;
  return {
    status: "ready",
    inMarket,
    assetPct,
    stablePct,
    assetSymbol: planAsset.asset.symbol,
    stableSymbol: planAsset.stable.symbol,
    assetBalance,
    stableBalance,
  };
}

/**
 * Collapses secondary plan details behind "More details" on narrow viewports while showing them inline on desktop.
 * Uses CSS ::details-content for static parity and syncs details.open from viewport width without React state churn.
 */
function ResponsiveMoreDetails({
  summaryLabel = "More details",
  children,
}: {
  summaryLabel?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof window === "undefined") return;
    const sync = () => {
      if (window.innerWidth >= 641) el.open = true;
    };
    sync();
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, []);

  return (
    <details ref={ref} className="ff-more-details">
      <summary>{summaryLabel}</summary>
      <div className="ff-more-details-body">{children}</div>
    </details>
  );
}

function GrantBudgetBlock({
  grant,
  symbol,
  decimals,
  label,
  endsAt,
}: {
  grant: PlanGrant;
  symbol: string;
  decimals: number;
  label: string;
  endsAt: string | null;
}) {
  const used = BigInt(grant.spentRaw);
  const limit = BigInt(grant.totalBudgetRaw);
  const over = used > limit;
  const pct = limit > 0n ? Math.min(100, Number((used * 10_000n) / limit) / 100) : 0;
  const remaining = limit > used ? limit - used : 0n;
  const usedStr = formatUnits(used, decimals);
  const limitStr = formatUnits(limit, decimals);
  const remainingStr = formatUnits(remaining, decimals);
  const remainingExecs = Math.max(0, grant.window.max - grant.window.usedNow);

  return (
    <Meter
      percent={pct}
      role="meter"
      tone={over ? "over" : "budget"}
      label={label}
      rightHeader={
        <>
          {usedStr}{" "}
          <span className="ff-meter-value-muted">
            / {limitStr} {symbol}
          </span>
        </>
      }
      ariaLabel={label}
      ariaValueText={`${usedStr} of ${limitStr} ${symbol} spent${over ? ", over limit" : ""}`}
      leftCaption={
        over
          ? "Over the configured cap"
          : `${remainingStr} ${symbol} remaining · ${
              grant.revoked
                ? "Permission stopped on-chain"
                : `${remainingExecs} of ${grant.window.max} trades left per ${durationLabel(grant.window.seconds)}`
            }`
      }
      rightCaption={endsAt ? `Ends ${formatUtcDateTime(endsAt)}` : "Input-token spend"}
    />
  );
}

function FillsSection({
  fills,
  planAsset,
  bookFillCount,
  fingerprint,
  explorerBaseUrl,
}: {
  fills?: readonly PlanFill[];
  planAsset: PlanAsset;
  bookFillCount: number;
  fingerprint?: string;
  explorerBaseUrl?: string;
}) {
  const assetAddr = planAsset.asset.address.toLowerCase();
  const stableAddr = planAsset.stable.address.toLowerCase();

  return (
    <section className="money-fills-section" aria-label="Trades behind the cost basis">
      <div className="money-tile-head">
        <span className="fh-qa-kicker">TRADES BEHIND THE NUMBER</span>
        <span className="badge">
          On-chain · {bookFillCount} {bookFillCount === 1 ? "fill" : "fills"}
        </span>
      </div>

      {fills && fills.length > 0 ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Date UTC</th>
                <th scope="col">Side</th>
                <th scope="col">Spent</th>
                <th scope="col">Received</th>
                <th scope="col">Effective price</th>
                <th scope="col">On-chain tx</th>
              </tr>
            </thead>
            <tbody>
              {fills.map((fill, index) => {
                const isBuy =
                  fill.side === "buy" ||
                  (fill.side !== "sell" &&
                    fill.tokenIn.toLowerCase() === stableAddr &&
                    fill.tokenOut.toLowerCase() === assetAddr);
                const spentText = isBuy
                  ? formatTokenRaw(fill.amountIn, planAsset.stable.decimals, planAsset.stable.symbol)
                  : formatTokenRaw(fill.amountIn, planAsset.asset.decimals, planAsset.asset.symbol);
                const receivedText = isBuy
                  ? formatTokenRaw(fill.amountOut, planAsset.asset.decimals, planAsset.asset.symbol)
                  : formatTokenRaw(fill.amountOut, planAsset.stable.decimals, planAsset.stable.symbol);
                const effPriceE8 = isBuy
                  ? computeEffectivePriceE8(fill.amountIn, planAsset.stable.decimals, fill.amountOut, planAsset.asset.decimals)
                  : computeEffectivePriceE8(fill.amountOut, planAsset.stable.decimals, fill.amountIn, planAsset.asset.decimals);
                const stamp = fill.blockTime ?? fill.time;
                const txUrl = formatExplorerTxUrl(explorerBaseUrl, fill.txHash);

                return (
                  <tr key={`${fill.txHash}-${fill.logIndex ?? index}`}>
                    <td className="mono">{stamp !== undefined ? formatUtcCompact(stamp) : `Block ${fill.block}`}</td>
                    <td>{isBuy ? "Buy" : "Sell"}</td>
                    <td className="mono">{spentText}</td>
                    <td className="mono">{receivedText}</td>
                    <td className="mono">{effPriceE8 ? formatPriceE8(effPriceE8) : "Unavailable"}</td>
                    <td className="mono">
                      {txUrl ? (
                        <a className="text-link" href={txUrl} target="_blank" rel="noreferrer">
                          {shortAddress(fill.txHash)}
                        </a>
                      ) : (
                        shortAddress(fill.txHash)
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="small muted">
          {bookFillCount > 0
            ? `${bookFillCount} on-chain ${bookFillCount === 1 ? "trade backs" : "trades back"} this cost basis. Individual fills load when opened from the indexer.`
            : "No on-chain trades have executed under this plan yet."}
        </p>
      )}

      {fingerprint && (
        <details className="game-fine-print">
          <summary>Read the fine print · fill verification hash</summary>
          <div className="game-fine-print-body">
            <p className="small mono">Fingerprint: {fingerprint}</p>
          </div>
        </details>
      )}
    </section>
  );
}

/**
 * Per-plan results card driven strictly by GET /v1/vaults/{vault}/summary plus optional /fills.
 * Built on the shared PlanPath, Meter, and MetricTile primitives so U2 and U3 speak one visual language.
 */
export function PlanResults({
  summary,
  fills,
  nowSeconds,
  explorerBaseUrl,
  onStopOverlap,
  showTakeProfit = true,
  showPlanPath = true,
  showPartialPricingNotice = true,
  showStatusBadge = true,
  selectedAssetAddress,
  onSelectAsset,
}: PlanResultsProps) {
  const basketTabsId = useId();
  const [internalAssetAddress, setInternalAssetAddress] = useState<string | null>(null);
  const plan = summary.plan;
  const referenceTime = nowSeconds ?? summary.asOf.time;
  const partialPricingNotice =
    showPartialPricingNotice && summary.money.pricing.partial ? (
    <Notice kind="warning">
      <p>
        <strong>Partial USD total.</strong>{" "}
        {summary.money.pricing.partialReasons.length > 0
          ? summary.money.pricing.partialReasons.map(formatPartialPricingReason).join(" ")
          : "Some token values could not be priced from Chainlink feeds. On-chain token amounts remain exact."}
      </p>
    </Notice>
  ) : null;

  if (!plan) {
    return (
      <div className="stack">
        {partialPricingNotice}
        <section className="card" aria-label="Plan results">
          <span className="eyebrow">YOUR PLAN</span>
          <h2>No active plan on this vault</h2>
          <p className="muted">
            Hire a Farmhand or connect your own agent when you are ready. Your tokens stay in your vault until you act.
          </p>
        </section>
      </div>
    );
  }

  const unverifiedSettingsStatus = isHostedSettingsUnverified(plan.kind, plan.settingsStatus)
    ? plan.settingsStatus
    : null;
  const hostedUnverified = unverifiedSettingsStatus !== null;
  const farmhandName = formatFarmhandName(plan.farmhand, plan.kind, plan.settingsStatus);
  const statusBadge = describeSummaryStatus(summary);
  const hasBasketTabs = plan.assets.length > 1;
  const planAsset = resolveSelectedPlanAsset(
    plan.assets,
    selectedAssetAddress ?? internalAssetAddress,
  );
  const activeAssetAddress = planAsset?.asset.address.toLowerCase() ?? "";
  const selectAsset = (address: string) => {
    setInternalAssetAddress(address);
    onSelectAsset?.(address);
  };
  const book = planAsset?.book ?? null;
  const price = planAsset?.price ?? null;
  const assetSymbol = planAsset?.asset.symbol ?? "asset";
  const stableSymbol = planAsset?.stable.symbol ?? "cash";

  const isTrenchDigger = !hostedUnverified && plan.farmhand === "trench-digger";
  const isWeathervane = !hostedUnverified && plan.farmhand === "weathervane";
  const isByo = plan.kind === "byo";
  const howItEndsLine = renderPlanHowItEndsLine(plan);

  const { buyGrant, sellGrant } = grantsForPlanAsset(plan, planAsset);
  const planFills = fillsForPlanAsset(fills, plan, planAsset);

  const oldestVaultPriceAt = summary.money.pricing.oldestPriceAt;
  const vaultPriceBadgeText = oldestVaultPriceAt
    ? `Chainlink · ${formatUtcTime(oldestVaultPriceAt)}`
    : price
      ? `${assetSymbol} Chainlink · ${formatUtcTime(price.updatedAt)}`
      : "Chainlink · unavailable";
  const assetPriceBadgeText = price
    ? `${assetSymbol} Chainlink · ${formatUtcTime(price.updatedAt)}`
    : "Chainlink · unavailable";
  const priceAgeText = price ? formatAgeRelative(price.updatedAt, referenceTime) : "";

  const stance = isWeathervane ? computeStance(summary, planAsset) : null;
  const stancePriceBadgeText =
    stance?.status === "unavailable"
      ? stance.reason === "stale"
        ? "Chainlink · stale"
        : "Chainlink · unavailable"
      : vaultPriceBadgeText;

  const hasHoldingComparison =
    summary.money.planTradesEffectUsdE6 !== null &&
    summary.money.marketMoveUsdE6 !== null &&
    summary.money.holdDepositsNowUsdE6 !== null;

  const buyBudgetSummary =
    buyGrant && planAsset
      ? `${formatTokenRaw(buyGrant.totalBudgetRaw, planAsset.stable.decimals, stableSymbol)} budget`
      : buyGrant && sellGrant
        ? "Buy and sell limits"
        : "Scoped on-chain limits";

  const rightNowValue = hostedUnverified
    ? plan.settingsStatus === "missing"
      ? "Settings missing"
      : "Settings invalid"
    : plan.state === "parked"
      ? renderPlanParkedLine(plan.farmhand, plan.kind, plan.settingsStatus)
      : plan.state === "finished"
        ? statusBadge.label
        : isTrenchDigger
          ? book && book.upBps !== null && planAsset?.takeProfit
            ? `${formatBpsPct(book.upBps)} toward +${planAsset.takeProfit.upPct}%`
            : buyGrant && planAsset
              ? `${formatTokenRaw(buyGrant.spentRaw, planAsset.stable.decimals, stableSymbol)} of ${formatTokenRaw(buyGrant.totalBudgetRaw, planAsset.stable.decimals, stableSymbol)} spent`
              : statusBadge.label
          : isWeathervane && stance
            ? stance.status === "unavailable"
              ? "Price unavailable right now"
              : stance.status === "empty"
                ? "No vault balance yet"
                : stance.inMarket
                  ? `In ${stance.assetSymbol} at ${stance.assetPct}%`
                  : `In cash · 100% ${stance.stableSymbol}`
            : statusBadge.label;

  const rightNowDetail = hostedUnverified
    ? undefined
    : plan.activity === "sell-only"
      ? "Buying is stopped."
      : plan.liveness.lastCheckAt
        ? `Last signed check at ${formatUtcTime(plan.liveness.lastCheckAt)}`
        : plan.state === "starting"
          ? "Waiting for the first signed check."
          : undefined;

  const bookUnits = book ? BigInt(book.units) : 0n;
  const bookVaultHolds = book ? BigInt(book.vaultHoldsRaw) : 0n;
  const hasBookFills = Boolean(book && book.fills > 0);

  const tpProgressPct = planAsset?.takeProfit?.finished
    ? 100
    : book && book.upBps !== null && planAsset?.takeProfit
      ? Math.max(
          0,
          Math.min(100, (Number(BigInt(book.upBps)) / Math.max(1, Number(BigInt(planAsset.takeProfit.targetBps)))) * 100),
        )
      : 0;

  const hasWithdrawnAfterBuy = Boolean(book && planAsset && bookVaultHolds < bookUnits);
  const hasDirectDepositInVault = Boolean(book && planAsset && bookVaultHolds > bookUnits);
  const directDepositDiffRaw = hasDirectDepositInVault ? (bookVaultHolds - bookUnits).toString() : "0";

  const costBasisSentence = !planAsset
    ? ""
    : book?.oversell
      ? `Cost basis is unavailable because more ${assetSymbol} was sold than bought by this plan.`
      : !hasBookFills || !book
        ? `No ${assetSymbol} dip buys filled yet. Trench Digger is waiting for its next trigger.`
        : bookUnits === 0n
          ? planAsset.takeProfit?.finished
            ? `All ${assetSymbol} bought under this plan was sold at take profit.`
            : `All ${assetSymbol} bought under this plan has been sold.`
          : book.avgCostE8 !== null
            ? `You've accumulated ${formatTokenRaw(book.units, planAsset.asset.decimals, assetSymbol)} at an average of ${formatPriceE8(book.avgCostE8)}`
            : `You've accumulated ${formatTokenRaw(book.units, planAsset.asset.decimals, assetSymbol)}. Average cost is not available yet.`;

  const tpHeaderSuffix = !planAsset?.takeProfit
    ? ""
    : planAsset.takeProfit.finished
      ? `Take profit completed · target +${planAsset.takeProfit.upPct}%`
      : book?.upBps !== null && book?.upBps !== undefined
        ? `${formatBpsPct(book.upBps)} of +${planAsset.takeProfit.upPct}%`
        : !hasBookFills
          ? `Waiting for first buy · target +${planAsset.takeProfit.upPct}%`
          : bookUnits === 0n
            ? `Position sold · target +${planAsset.takeProfit.upPct}%`
            : `Price unavailable right now · target +${planAsset.takeProfit.upPct}%`;

  const tpAriaValueText = !planAsset?.takeProfit
    ? ""
    : planAsset.takeProfit.finished
      ? `Take profit target +${planAsset.takeProfit.upPct}% reached`
      : book?.upBps !== null && book?.upBps !== undefined
        ? `${formatBpsPct(book.upBps)} of +${planAsset.takeProfit.upPct}% target`
        : !hasBookFills
          ? `Waiting for first buy toward +${planAsset.takeProfit.upPct}% target`
          : bookUnits === 0n
            ? "Position sold"
            : `Price unavailable right now toward +${planAsset.takeProfit.upPct}% target`;

  const tpLeftCaption = !hasBookFills || !book
    ? "Cost basis starts after the first buy fill"
    : bookUnits === 0n
      ? planAsset?.takeProfit?.finished
        ? `All bought ${assetSymbol} sold at take profit`
        : `All bought ${assetSymbol} sold`
      : book.valueE8 !== null && book.basisE8 !== null
        ? `Now ${formatUsdE8(book.valueE8)} · Cost basis ${formatUsdE8(book.basisE8)}`
        : book.basisE8 !== null
          ? `Price unavailable right now · Cost basis ${formatUsdE8(book.basisE8)}`
          : "Not available yet";

  const tpRightCaption = !planAsset?.takeProfit
    ? ""
    : planAsset.takeProfit.finished
      ? "Take-profit sale completed"
      : BigInt(planAsset.takeProfit.sellAmountRaw) > 0n
        ? `Planned sale ${formatTokenRaw(planAsset.takeProfit.sellAmountRaw, planAsset.asset.decimals, assetSymbol)}`
        : !hasBookFills
          ? `Target +${planAsset.takeProfit.upPct}% above cost`
          : bookUnits === 0n
            ? "No remaining position"
            : `Target +${planAsset.takeProfit.upPct}% above cost`;

  // Build visible non-N/A secondary tiles so tiles that would say "Not applicable" or "Unavailable" never render.
  const tdPrimaryTiles: ReactNode[] = [];
  const tdSecondaryTiles: ReactNode[] = [];
  if (isTrenchDigger && planAsset && book) {
    if (book.valueE8 !== null) {
      tdPrimaryTiles.push(
        <MetricTile
          key="td-value"
          label="CURRENT VALUE"
          badge={<span className="badge badge-info">{assetPriceBadgeText}</span>}
          value={formatUsdE8(book.valueE8)}
        >
          <p className="small muted">
            {price
              ? `Chainlink ${formatPriceE8(price.assetE8)}${priceAgeText ? ` · ${priceAgeText}` : ""}`
              : "Waiting for fresh Chainlink price"}
          </p>
        </MetricTile>,
      );
    }
    tdPrimaryTiles.push(
      <MetricTile
        key="td-result"
        label="RESULT SINCE HIRE"
        badge={<span className="badge badge-info">Chainlink estimate</span>}
        value={formatDirectionUsdE6(book.resultSinceHireUsdE6)}
      >
        <p className="small muted">
          {book.upBps !== null ? `${formatBpsPct(book.upBps)} · ` : ""}
          {book.fills} on-chain {book.fills === 1 ? "fill" : "fills"}
        </p>
      </MetricTile>,
    );

    if (book.avgCostE8 !== null) {
      tdSecondaryTiles.push(
        <MetricTile
          key="td-avg"
          label="AVERAGE BUY PRICE"
          badge={<span className="badge">On-chain</span>}
          value={formatPriceE8(book.avgCostE8)}
        >
          <p className="small muted">Per {assetSymbol} across own fills</p>
        </MetricTile>,
      );
    }
    tdSecondaryTiles.push(
      <MetricTile
        key="td-bought"
        label="AMOUNT BOUGHT"
        badge={<span className="badge">On-chain</span>}
        value={formatTokenRaw(book.bought, planAsset.asset.decimals, assetSymbol)}
      >
        <p className="small muted">
          Cost {formatTokenRaw(book.cost, planAsset.stable.decimals, stableSymbol)}
          {BigInt(book.sold) > 0n
            ? ` · Sold ${formatTokenRaw(book.sold, planAsset.asset.decimals, assetSymbol)}`
            : ""}
        </p>
      </MetricTile>,
    );
  }

  const wvPrimaryTiles: ReactNode[] = [];
  const wvSecondaryTiles: ReactNode[] = [];
  if (isWeathervane && planAsset && book) {
    wvPrimaryTiles.push(
      <MetricTile
        key="wv-result"
        label="RESULT SINCE HIRE"
        badge={<span className="badge badge-info">{vaultPriceBadgeText}</span>}
        value={formatDirectionUsdE6(book.resultSinceHireUsdE6)}
      >
        <p className="small muted">
          Realized {formatSignedTokenRaw(book.realized, planAsset.stable.decimals, stableSymbol)}
        </p>
      </MetricTile>,
    );
    if (hasHoldingComparison) {
      wvPrimaryTiles.push(
        <MetricTile
          key="wv-holding"
          label="COMPARED WITH HOLDING"
          badge={<span className="badge">On-chain · Chainlink</span>}
          value={formatAheadTrailingUsdE6(summary.money.planTradesEffectUsdE6!)}
        >
          <p className="small muted">
            Market move {formatSignedUsdE6(summary.money.marketMoveUsdE6!)} · If held{" "}
            {formatUsdE6(summary.money.holdDepositsNowUsdE6!)}
          </p>
        </MetricTile>,
      );
    }

    // Hide the average-cost tile entirely when oversell is true (never show a "Not applicable" tile).
    if (!book.oversell && book.avgCostE8 !== null) {
      wvSecondaryTiles.push(
        <MetricTile
          key="wv-avg"
          label={`AVG COST OF HELD ${assetSymbol.toUpperCase()}`}
          badge={<span className="badge">On-chain</span>}
          value={formatPriceE8(book.avgCostE8)}
        >
          <p className="small muted">
            {price
              ? `Chainlink now ${formatPriceE8(price.assetE8)}${priceAgeText ? ` · ${priceAgeText}` : ""}`
              : "Waiting for Chainlink price"}
          </p>
        </MetricTile>,
      );
    }

    wvSecondaryTiles.push(
      <MetricTile
        key="wv-position"
        label="POSITION IN VAULT"
        badge={<span className="badge">On-chain</span>}
        value={formatTokenRaw(book.vaultHoldsRaw, planAsset.asset.decimals, assetSymbol)}
      >
        <p className="small muted">
          Bought {formatTokenRaw(book.bought, planAsset.asset.decimals, assetSymbol)} · Sold{" "}
          {formatTokenRaw(book.sold, planAsset.asset.decimals, assetSymbol)}
        </p>
        {book.oversell && (
          <p className="small muted">Sold {assetSymbol} that was already in your vault before hire.</p>
        )}
      </MetricTile>,
    );
  }

  return (
    <div className="stack">
      {partialPricingNotice}

      {summary.overlap && (
        <Notice kind="warning">
          <div className="money-overlap-row">
            <span>
              <strong>More than one plan has live permissions on this vault.</strong>{" "}
              Active plans:{" "}
              {summary.overlap.plans
                .map((entry) => formatFarmhandName(entry.farmhand, entry.kind, entry.settingsStatus))
                .join(" and ")}.
            </span>
            {onStopOverlap && (
              <button type="button" className="btn btn-danger btn-small" onClick={onStopOverlap}>
                Stop the older plan
              </button>
            )}
          </div>
        </Notice>
      )}

      <section className="vault-ledger" aria-label={`${farmhandName} plan results`}>
        <header className="vault-ledger-rail money-plan-head">
          <div className="money-plan-identity">
            <span className="fh-selector-thumb">
              <SpotArt asset={artworkForPlan(plan)} className="fh-selector-art" priority />
            </span>
            <div>
              <h2>{farmhandName}</h2>
              <p className="small muted">
                {hostedUnverified
                  ? "Hosted plan · Scoped on-chain limits"
                  : isTrenchDigger
                    ? "Dip-buying plan · Rules only"
                    : isWeathervane
                      ? `50-day trend plan · Moves between ${assetSymbol} and ${stableSymbol}`
                      : "Your own agent · Not run by Frog Farm"}
              </p>
            </div>
          </div>
          {(isByo || showStatusBadge) && (
            <div className="actions">
              {isByo && <Status label="Not run by Frog Farm" kind="info" />}
              {showStatusBadge && <Status {...statusBadge} />}
            </div>
          )}
        </header>

        <div className="money-plan-body">
          {showPlanPath && (
            <PlanPath
              started={{
                value: `${formatUtcShortDate(plan.hiredAt.time)} · ${buyBudgetSummary}`,
              }}
              rightNow={{
                value: rightNowValue,
                detail: rightNowDetail,
              }}
              howItEnds={{
                value: howItEndsLine,
              }}
              activeBeat={plan.state === "finished" ? "how-it-ends" : "right-now"}
            />
          )}

          {hasBasketTabs && (
            <div className="money-basket-bar">
              <span className="fh-qa-kicker">BASKET ASSETS · {plan.assets.length}</span>
              <div className="game-segment" role="tablist" aria-label="Plan basket assets">
                {plan.assets.map((entry, idx) => {
                  const addr = entry.asset.address.toLowerCase();
                  const active = addr === activeAssetAddress;
                  const tabId = `${basketTabsId}-tab-${idx}`;
                  return (
                    <button
                      key={entry.asset.address}
                      id={tabId}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      aria-controls={`${basketTabsId}-panel`}
                      tabIndex={active ? 0 : -1}
                      className={`game-segment-btn ${active ? "is-active" : ""}`}
                      onClick={() => selectAsset(entry.asset.address)}
                      onKeyDown={(event) => {
                        const nextIdx =
                          event.key === "ArrowRight"
                            ? (idx + 1) % plan.assets.length
                            : event.key === "ArrowLeft"
                              ? (idx - 1 + plan.assets.length) % plan.assets.length
                              : event.key === "Home"
                                ? 0
                                : event.key === "End"
                                  ? plan.assets.length - 1
                                  : null;
                        if (nextIdx === null) return;
                        event.preventDefault();
                        selectAsset(plan.assets[nextIdx].asset.address);
                        document.getElementById(`${basketTabsId}-tab-${nextIdx}`)?.focus();
                      }}
                    >
                      {entry.asset.symbol}
                      {entry.book && entry.book.fills > 0 ? ` · ${entry.book.fills}` : ""}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div
            className="stack"
            id={hasBasketTabs ? `${basketTabsId}-panel` : undefined}
            role={hasBasketTabs ? "tabpanel" : undefined}
            aria-labelledby={
              hasBasketTabs
                ? `${basketTabsId}-tab-${Math.max(
                    0,
                    plan.assets.findIndex((entry) => entry.asset.address.toLowerCase() === activeAssetAddress),
                  )}`
                : undefined
            }
          >
          {/* TRENCH DIGGER VIEW */}
          {isTrenchDigger && planAsset && (
            <>
              <div className="hire-contract-box">
                <div className="money-tile-head">
                  <span className="fh-qa-kicker">YOUR COST BASIS · OWN BUYS ONLY</span>
                  <span className="badge">On-chain fills</span>
                </div>
                <p className="hire-contract-sentence">{costBasisSentence}</p>
                {hasWithdrawnAfterBuy && book && (
                  <p className="small muted">
                    Vault holds {formatTokenRaw(book.vaultHoldsRaw, planAsset.asset.decimals, assetSymbol)} now after your withdrawal.
                  </p>
                )}
                {hasDirectDepositInVault && book && (
                  <p className="small muted">
                    {bookUnits > 0n
                      ? `Vault holds ${formatTokenRaw(book.vaultHoldsRaw, planAsset.asset.decimals, assetSymbol)} in total, including ${formatTokenRaw(directDepositDiffRaw, planAsset.asset.decimals, assetSymbol)} not bought by this plan.`
                      : `Vault holds ${formatTokenRaw(book.vaultHoldsRaw, planAsset.asset.decimals, assetSymbol)} deposited outside this plan.`}
                  </p>
                )}
              </div>

              {showTakeProfit && planAsset.takeProfit && plan.settings?.exit?.mode === "takeProfit" && (
                <div className="barn-stock-preview" aria-label="Progress to take profit">
                  <div className="money-tile-head">
                    <strong>Progress to take profit · {tpHeaderSuffix}</strong>
                    <div className="actions">
                      <span className="badge">
                        Sell {plan.settings.exit.sellSharePct}% · then {plan.settings.exit.after}
                      </span>
                      <span className="badge badge-info">{assetPriceBadgeText}</span>
                    </div>
                  </div>

                  <Meter
                    percent={tpProgressPct}
                    role="progressbar"
                    tone={planAsset.takeProfit.finished || planAsset.takeProfit.reached ? "complete" : "progress"}
                    targetPct={100}
                    targetLabel={`Target +${planAsset.takeProfit.upPct}%`}
                    ariaLabel="Progress to take profit target"
                    ariaValueText={tpAriaValueText}
                    leftCaption={tpLeftCaption}
                    rightCaption={tpRightCaption}
                  />

                  <p className="small muted">
                    Counts only Trench Digger&apos;s own buys. Tokens you deposited directly are not counted.
                  </p>
                </div>
              )}

              {plan.settings?.exit?.mode === "hold" && (
                <p className="small muted barn-whitelist-note">
                  Ending rule: Hold bought {assetSymbol} in your vault until your buy budget is spent or the end date arrives. No sell permission is active.
                </p>
              )}

              {tdPrimaryTiles.length > 0 && (
                <MetricTileGrid
                  columns={tdPrimaryTiles.length === 1 ? 1 : 2}
                  ariaLabel="Trench Digger primary metrics"
                >
                  {tdPrimaryTiles}
                </MetricTileGrid>
              )}

              <ResponsiveMoreDetails summaryLabel="More details">
                {tdSecondaryTiles.length > 0 && (
                  <MetricTileGrid
                    columns={tdSecondaryTiles.length === 1 ? 1 : 2}
                    ariaLabel="Trench Digger cost basis details"
                  >
                    {tdSecondaryTiles}
                  </MetricTileGrid>
                )}

                {buyGrant && (
                  <GrantBudgetBlock
                    grant={buyGrant}
                    symbol={stableSymbol}
                    decimals={planAsset.stable.decimals}
                    label="Buy budget used"
                    endsAt={plan.endsAt}
                  />
                )}

                <FillsSection
                  fills={planFills}
                  planAsset={planAsset}
                  bookFillCount={book?.fills ?? 0}
                  fingerprint={book?.fingerprint}
                  explorerBaseUrl={explorerBaseUrl}
                />
              </ResponsiveMoreDetails>
            </>
          )}

          {/* WEATHERVANE VIEW */}
          {isWeathervane && planAsset && (
            <>
              {stance && (
                <div className="barn-stock-preview" aria-label="Weathervane current stance">
                  <div className="money-tile-head">
                    <strong>
                      {stance.status === "unavailable"
                        ? "Price unavailable right now"
                        : stance.status === "empty"
                          ? "No vault balance yet"
                          : stance.inMarket
                            ? `In the market · ${stance.assetPct}% ${stance.assetSymbol} · ${stance.stablePct}% ${stance.stableSymbol}`
                            : `In cash · 100% ${stance.stableSymbol}`}
                    </strong>
                    <span className="badge badge-info">{stancePriceBadgeText}</span>
                  </div>

                  {stance.status === "ready" ? (
                    <Meter
                      percent={stance.assetPct}
                      role="meter"
                      tone="share"
                      ariaLabel={`${stance.assetSymbol} share of vault`}
                      ariaValueText={`${stance.assetPct}% ${stance.assetSymbol}, ${stance.stablePct}% ${stance.stableSymbol}`}
                      leftCaption={stance.assetBalance}
                      rightCaption={stance.stableBalance}
                    />
                  ) : (
                    <p className="small muted">
                      {stance.assetBalance} · {stance.stableBalance}
                    </p>
                  )}

                  {plan.activity === "sell-only" && (
                    <p className="small muted">
                      Buying is stopped. Weathervane can still move your {assetSymbol} to cash.
                    </p>
                  )}
                </div>
              )}

              <div className="hire-contract-box">
                <div className="money-tile-head">
                  <span className="fh-qa-kicker">
                    RESULT SINCE HIRE · {book ? `${book.fills} ${book.fills === 1 ? "TRADE" : "TRADES"}` : "NO TRADES YET"}
                  </span>
                  {book && book.fills < 5 && (
                    <span className="badge">Too few trades to judge yet</span>
                  )}
                </div>
                <p className="hire-contract-sentence">
                  {book
                    ? `${formatDirectionUsdE6(book.resultSinceHireUsdE6)} since hire`
                    : "Waiting for Weathervane's first trade on this plan"}
                  {hasHoldingComparison
                    ? ` · ${formatAheadTrailingUsdE6(summary.money.planTradesEffectUsdE6!)} compared with holding deposits`
                    : ""}
                </p>
              </div>

              {wvPrimaryTiles.length > 0 && (
                <MetricTileGrid
                  columns={wvPrimaryTiles.length === 1 ? 1 : 2}
                  ariaLabel="Weathervane primary metrics"
                >
                  {wvPrimaryTiles}
                </MetricTileGrid>
              )}

              <ResponsiveMoreDetails summaryLabel="More details">
                {wvSecondaryTiles.length > 0 && (
                  <MetricTileGrid
                    columns={wvSecondaryTiles.length === 1 ? 1 : 2}
                    ariaLabel="Weathervane position details"
                  >
                    {wvSecondaryTiles}
                  </MetricTileGrid>
                )}

                {plan.settings?.onPark && (
                  <div className="barn-stock-preview money-park-rule">
                    <span className="small">
                      <strong>Loss stop rule:</strong>{" "}
                      {plan.settings.onPark === "exit-to-cash"
                        ? `Moves back to ${stableSymbol} and pauses if the loss stop trips.`
                        : "Pauses trading and holds your current tokens if the loss stop trips."}
                    </span>
                    <span className="badge">Plan rule</span>
                  </div>
                )}

                {plan.settings?.exitBeforeExpiry === true && (
                  <div className="barn-stock-preview money-park-rule">
                    <span className="small">
                      <strong>Final day rule:</strong> Sells back to cash 24 hours before the plan ends.
                    </span>
                    <span className="badge">Plan rule</span>
                  </div>
                )}

                {buyGrant && (
                  <GrantBudgetBlock
                    grant={buyGrant}
                    symbol={stableSymbol}
                    decimals={planAsset.stable.decimals}
                    label="Buy budget"
                    endsAt={plan.endsAt}
                  />
                )}

                {sellGrant && (
                  <GrantBudgetBlock
                    grant={sellGrant}
                    symbol={assetSymbol}
                    decimals={planAsset.asset.decimals}
                    label="Sell budget"
                    endsAt={plan.endsAt}
                  />
                )}

                {planFills && planFills.length > 0 && (
                  <FillsSection
                    fills={planFills}
                    planAsset={planAsset}
                    bookFillCount={book?.fills ?? planFills.length}
                    fingerprint={book?.fingerprint}
                    explorerBaseUrl={explorerBaseUrl}
                  />
                )}
              </ResponsiveMoreDetails>
            </>
          )}

          {/* BYO / UNVERIFIED HOSTED / OTHER PLAN VIEW */}
          {!isTrenchDigger && !isWeathervane && (
            <>
              <div className="hire-contract-box">
                <div className="money-tile-head">
                  <span className="fh-qa-kicker">
                    {hostedUnverified
                      ? plan.settingsStatus === "invalid"
                        ? "HOSTED PLAN · SETTINGS CHECK"
                        : "HOSTED PLAN · SETTINGS PENDING"
                      : isByo
                        ? "YOUR OWN AGENT · SCOPED ON-CHAIN LIMITS"
                        : "PLAN STATUS"}
                  </span>
                  <span className="badge">On-chain block {summary.asOf.block}</span>
                </div>
                <p className="hire-contract-sentence">
                  {unverifiedSettingsStatus
                    ? renderHostedSettingsLine(unverifiedSettingsStatus)
                    : plan.state === "starting"
                      ? renderPlanCatalogLine("plan-starting")
                      : plan.state === "parked"
                        ? renderPlanParkedLine(plan.farmhand, plan.kind, plan.settingsStatus)
                        : book
                          ? `${formatDirectionUsdE6(book.resultSinceHireUsdE6)} across ${book.fills} on-chain ${book.fills === 1 ? "fill" : "fills"}`
                          : statusBadge.label}
                </p>
                {plan.kind === "hosted" && plan.settingsStatus === "invalid" && plan.settingsInvalidCode && (
                  <details className="game-fine-print">
                    <summary>Read the fine print</summary>
                    <div className="game-fine-print-body">
                      <p className="small">{renderPlanCatalogLine(plan.settingsInvalidCode)}</p>
                      <p className="small muted mono">Code: {plan.settingsInvalidCode}</p>
                    </div>
                  </details>
                )}
              </div>

              {(buyGrant || sellGrant) && planAsset && (
                <ResponsiveMoreDetails summaryLabel="More details">
                  {buyGrant && (
                    <GrantBudgetBlock
                      grant={buyGrant}
                      symbol={stableSymbol}
                      decimals={planAsset.stable.decimals}
                      label="Buy budget"
                      endsAt={plan.endsAt}
                    />
                  )}
                  {sellGrant && (
                    <GrantBudgetBlock
                      grant={sellGrant}
                      symbol={assetSymbol}
                      decimals={planAsset.asset.decimals}
                      label="Sell budget"
                      endsAt={plan.endsAt}
                    />
                  )}
                </ResponsiveMoreDetails>
              )}
            </>
          )}
          </div>

          {summary.previousPlans.length > 0 && (
            <details className="game-fine-print">
              <summary>
                <Icon name="journal" /> Previous plans · {summary.previousPlans.length}
              </summary>
              <div className="game-fine-print-body">
                <ul className="meadow-journal-list">
                  {summary.previousPlans.map((prev) => (
                    <li key={prev.planId}>
                      <span>
                        <strong>{formatFarmhandName(prev.farmhand, prev.kind, prev.settingsStatus)}</strong> ·{" "}
                        {formatEndReasonLabel(prev.endReason)} · {formatUtcDate(prev.hiredAt.time)} to{" "}
                        {formatUtcDate(prev.endedAt.time)}
                      </span>
                      <small>
                        {prev.resultSinceHireUsdE6 !== null
                          ? formatDirectionUsdE6(prev.resultSinceHireUsdE6)
                          : "Result unavailable"}
                      </small>
                    </li>
                  ))}
                </ul>
              </div>
            </details>
          )}

          <p className="small muted">
            On-chain amounts at block {summary.asOf.block}.
            {summary.testnet ? " Testnet values use Chainlink test feeds and have no real dollar value." : ""}
          </p>
        </div>
      </section>
    </div>
  );
}
