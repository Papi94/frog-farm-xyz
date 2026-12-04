"use client";

import { art, type ArtAsset } from "@/art/manifest";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";
import { BudgetMeter, Notice, Status, durationLabel } from "@/components/ui";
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
  /** Optional on-chain fills from /v1/vaults/{vault}/fills backing the cost-basis numbers. */
  fills?: readonly PlanFill[];
  /** Reference unix seconds for relative Chainlink age; defaults to summary.asOf.time. */
  nowSeconds?: string;
  /** Optional explorer base URL for transaction links in the fills table. */
  explorerBaseUrl?: string;
  /** Optional callback when the owner clicks "Stop the older plan" on a legacy overlap vault. */
  onStopOverlap?: () => void;
}

function artworkForPlan(plan: SummaryPlan): ArtAsset {
  if (plan.kind === "byo") return art.customAgentFarmhand;
  if (plan.farmhand === "trench-digger") return art.trenchDigger;
  if (plan.farmhand === "weathervane") {
    return plan.state === "parked" ? art.weathervaneResting : art.weathervane;
  }
  if (plan.farmhand === "blue-chip") return art.blueChipPepe;
  return art.restingFarmhand;
}

function describeExitRule(plan: SummaryPlan, assetSymbol: string): string {
  const exit = plan.settings?.exit;
  if (plan.farmhand === "trench-digger") {
    if (exit?.mode === "takeProfit") {
      return `Sell ${exit.sellSharePct}% at +${exit.upPct}%, then ${exit.after}`;
    }
    return plan.endsAt
      ? `Stops at budget or ${formatUtcShortDate(plan.endsAt)} · Holds ${assetSymbol}`
      : `Stops when budget is spent · Holds ${assetSymbol}`;
  }
  if (plan.farmhand === "weathervane") {
    const onPark = plan.settings?.onPark === "exit-to-cash" ? "moves to cash on stop" : "holds tokens on stop";
    return plan.endsAt ? `${formatUtcShortDate(plan.endsAt)} or loss stop · ${onPark}` : `Loss stop · ${onPark}`;
  }
  return plan.endsAt ? `Ends ${formatUtcShortDate(plan.endsAt)}` : "Active until you stop it";
}

function computeStance(summary: VaultSummaryV1, planAsset: PlanAsset | undefined) {
  if (!planAsset) return null;
  const assetToken = summary.money.byToken.find(
    (t) => t.token.toLowerCase() === planAsset.asset.address.toLowerCase(),
  );
  const stableToken = summary.money.byToken.find(
    (t) => t.token.toLowerCase() === planAsset.stable.address.toLowerCase(),
  );
  const assetUnits = assetToken ? BigInt(assetToken.balanceNowRaw) : 0n;
  const inMarket = assetUnits > 0n;
  const assetUsd = assetToken?.worthTodayUsdE6 ? BigInt(assetToken.worthTodayUsdE6) : 0n;
  const stableUsd = stableToken?.worthTodayUsdE6 ? BigInt(stableToken.worthTodayUsdE6) : 0n;
  const totalUsd = assetUsd + stableUsd;
  const assetPct = totalUsd > 0n ? Number((assetUsd * 100n) / totalUsd) : inMarket ? 100 : 0;
  const stablePct = 100 - assetPct;
  return {
    inMarket,
    assetPct,
    stablePct,
    assetSymbol: planAsset.asset.symbol,
    stableSymbol: planAsset.stable.symbol,
    assetBalance: assetToken ? formatTokenRaw(assetToken.balanceNowRaw, assetToken.decimals, assetToken.symbol) : `0 ${planAsset.asset.symbol}`,
    stableBalance: stableToken ? formatTokenRaw(stableToken.balanceNowRaw, stableToken.decimals, stableToken.symbol) : `0.00 ${planAsset.stable.symbol}`,
  };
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
  const remainingExecs = Math.max(0, grant.window.max - grant.window.usedNow);
  return (
    <div className="money-grant-meter">
      <BudgetMeter
        used={BigInt(grant.spentRaw)}
        limit={BigInt(grant.totalBudgetRaw)}
        decimals={decimals}
        symbol={symbol}
        label={label}
      />
      <div className="money-meter-meta small muted">
        <span>
          {grant.revoked
            ? "Permission stopped on-chain"
            : `${remainingExecs} of ${grant.window.max} trades left per ${durationLabel(grant.window.seconds)}`}
        </span>
        {endsAt && <span>Ends {formatUtcDateTime(endsAt)}</span>}
      </div>
    </div>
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
 * Per-plan results card driven strictly by GET /v1/vaults/{vault}/summary (plus optional /fills).
 * Renders Trench Digger cost basis, take-profit progress, buy budget, and fills; or Weathervane market-vs-cash
 * stance and comparison against holding.
 */
export function PlanResults({
  summary,
  fills,
  nowSeconds,
  explorerBaseUrl,
  onStopOverlap,
}: PlanResultsProps) {
  const plan = summary.plan;
  const referenceTime = nowSeconds ?? summary.asOf.time;

  if (!plan) {
    return (
      <section className="card" aria-label="Plan results">
        <span className="eyebrow">YOUR PLAN</span>
        <h2>No active plan on this vault</h2>
        <p className="muted">
          Hire a Farmhand or connect your own agent when you are ready. Your tokens stay in your vault until you act.
        </p>
      </section>
    );
  }

  const farmhandName = formatFarmhandName(plan.farmhand, plan.kind);
  const statusBadge = describeSummaryStatus(summary);
  const planAsset = plan.assets[0];
  const book = planAsset?.book ?? null;
  const price = planAsset?.price ?? null;
  const assetSymbol = planAsset?.asset.symbol ?? "asset";
  const stableSymbol = planAsset?.stable.symbol ?? "cash";

  const isTrenchDigger = plan.farmhand === "trench-digger";
  const isWeathervane = plan.farmhand === "weathervane";
  const isByo = plan.kind === "byo";

  const buyGrant = plan.grants.find((grant) => grant.role === "buy");
  const sellGrant = plan.grants.find((grant) => grant.role === "sell");

  const priceBadgeText = price
    ? `Chainlink · ${formatUtcTime(price.updatedAt)}`
    : "Chainlink · unavailable";
  const priceAgeText = price ? formatAgeRelative(price.updatedAt, referenceTime) : "";

  const stance = isWeathervane ? computeStance(summary, planAsset) : null;

  const buyBudgetSummary =
    buyGrant && planAsset
      ? `${formatTokenRaw(buyGrant.totalBudgetRaw, planAsset.stable.decimals, stableSymbol)} budget`
      : buyGrant && sellGrant
        ? "Buy and sell limits"
        : "Scoped on-chain limits";

  const pathStepTwo = isTrenchDigger
    ? book && book.upBps !== null && planAsset?.takeProfit
      ? `${formatBpsPct(book.upBps)} toward +${planAsset.takeProfit.upPct}%`
      : buyGrant && planAsset
        ? `${formatTokenRaw(buyGrant.spentRaw, planAsset.stable.decimals, stableSymbol)} of ${formatTokenRaw(buyGrant.totalBudgetRaw, planAsset.stable.decimals, stableSymbol)} spent`
        : statusBadge.label
    : isWeathervane && stance
      ? stance.inMarket
        ? `In ${stance.assetSymbol} at ${stance.assetPct}%`
        : `In cash · 100% ${stance.stableSymbol}`
      : statusBadge.label;

  const tpProgressPct =
    book && book.upBps !== null && planAsset?.takeProfit
      ? Math.max(
          0,
          Math.min(100, (Number(BigInt(book.upBps)) / Math.max(1, Number(BigInt(planAsset.takeProfit.targetBps)))) * 100),
        )
      : 0;

  const hasWithdrawnAfterBuy = Boolean(
    book && planAsset && BigInt(book.vaultHoldsRaw) !== BigInt(book.units),
  );

  return (
    <div className="stack">
      {summary.overlap && (
        <Notice kind="warning">
          <div className="money-overlap-row">
            <span>
              <strong>More than one plan has live permissions on this vault.</strong>{" "}
              Active plans: {summary.overlap.plans.map((entry) => formatFarmhandName(entry.farmhand, entry.kind)).join(" and ")}.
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
                {isTrenchDigger
                  ? `Dip-buying plan · Rules only · ${describeExitRule(plan, assetSymbol)}`
                  : isWeathervane
                    ? `50-day trend plan · Moves between ${assetSymbol} and ${stableSymbol}`
                    : "Your own agent · Not run by Frog Farm"}
              </p>
            </div>
          </div>
          <div className="actions">
            {isByo && <Status label="Not run by Frog Farm" kind="info" />}
            <Status {...statusBadge} />
          </div>
        </header>

        <dl className="money-plan-path" aria-label="Plan path">
          <div>
            <dt className="fh-qa-kicker">1. STARTED</dt>
            <dd>
              <strong>
                {formatUtcShortDate(plan.hiredAt.time)} · {buyBudgetSummary}
              </strong>
            </dd>
          </div>
          <div>
            <dt className="fh-qa-kicker">2. ON YOUR PATH</dt>
            <dd>
              <strong>{pathStepTwo}</strong>
            </dd>
          </div>
          <div>
            <dt className="fh-qa-kicker">3. HOW IT ENDS</dt>
            <dd>
              <strong>{describeExitRule(plan, assetSymbol)}</strong>
            </dd>
          </div>
        </dl>

        <div className="money-plan-body">
          {/* TRENCH DIGGER VIEW */}
          {isTrenchDigger && planAsset && (
            <>
              <div className="hire-contract-box">
                <div className="money-tile-head">
                  <span className="fh-qa-kicker">YOUR COST BASIS · OWN BUYS ONLY</span>
                  <span className="badge">On-chain fills</span>
                </div>
                <p className="hire-contract-sentence">
                  {book && book.avgCostE8 !== null && BigInt(book.units) > 0n
                    ? `You've accumulated ${formatTokenRaw(book.units, planAsset.asset.decimals, assetSymbol)} at an average of ${formatPriceE8(book.avgCostE8)}`
                    : book?.oversell
                      ? `Cost basis is unavailable because more ${assetSymbol} was sold than bought by this plan.`
                      : `No ${assetSymbol} dip buys filled yet. Trench Digger is waiting for its next trigger.`}
                </p>
                {hasWithdrawnAfterBuy && book && (
                  <p className="small muted">
                    Vault holds {formatTokenRaw(book.vaultHoldsRaw, planAsset.asset.decimals, assetSymbol)} now after your withdrawal.
                  </p>
                )}
              </div>

              {planAsset.takeProfit && plan.settings?.exit?.mode === "takeProfit" && (
                <div className="barn-stock-preview" aria-label="Progress to take profit">
                  <div className="money-tile-head">
                    <strong>
                      Progress to take profit ·{" "}
                      {book?.upBps !== null && book?.upBps !== undefined
                        ? `${formatBpsPct(book.upBps)} of +${planAsset.takeProfit.upPct}%`
                        : `Waiting for first buy · target +${planAsset.takeProfit.upPct}%`}
                    </strong>
                    <div className="actions">
                      <span className="badge">
                        Sell {plan.settings.exit.sellSharePct}% · then {plan.settings.exit.after}
                      </span>
                      <span className="badge badge-info">{priceBadgeText}</span>
                    </div>
                  </div>

                  <div
                    className="pf-budget-track farm-crop-track"
                    role="meter"
                    aria-label="Progress to take profit target"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(tpProgressPct)}
                    aria-valuetext={
                      book?.upBps !== null && book?.upBps !== undefined
                        ? `${formatBpsPct(book.upBps)} of +${planAsset.takeProfit.upPct}% target`
                        : `0% of +${planAsset.takeProfit.upPct}% target`
                    }
                  >
                    <span style={{ ["--pf-budget" as string]: `${tpProgressPct.toFixed(2)}%` }} />
                  </div>

                  <div className="money-meter-meta small muted">
                    <span>
                      {book?.valueE8 && book?.basisE8
                        ? `Now ${formatUsdE8(book.valueE8)} · Cost basis ${formatUsdE8(book.basisE8)}`
                        : "Cost basis starts after the first buy fill"}
                    </span>
                    <span>
                      {BigInt(planAsset.takeProfit.sellAmountRaw) > 0n
                        ? `Planned sale ${formatTokenRaw(planAsset.takeProfit.sellAmountRaw, planAsset.asset.decimals, assetSymbol)}`
                        : planAsset.takeProfit.finished
                          ? "Take-profit sale completed"
                          : `Target +${planAsset.takeProfit.upPct}% above cost`}
                    </span>
                  </div>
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

              {book && (
                <div className="fh-glance-grid" role="group" aria-label="Trench Digger cost basis metrics">
                  <article className="fh-qa-tile">
                    <div className="money-tile-head">
                      <span className="fh-qa-kicker">AVERAGE BUY PRICE</span>
                      <span className="badge">On-chain</span>
                    </div>
                    <strong className="money-tile-value">
                      {book.avgCostE8 !== null ? formatPriceE8(book.avgCostE8) : "Unavailable"}
                    </strong>
                    <p className="small muted">Per {assetSymbol} across own fills</p>
                  </article>

                  <article className="fh-qa-tile">
                    <div className="money-tile-head">
                      <span className="fh-qa-kicker">AMOUNT BOUGHT</span>
                      <span className="badge">On-chain</span>
                    </div>
                    <strong className="money-tile-value">
                      {formatTokenRaw(book.bought, planAsset.asset.decimals, assetSymbol)}
                    </strong>
                    <p className="small muted">
                      Cost {formatTokenRaw(book.cost, planAsset.stable.decimals, stableSymbol)}
                      {BigInt(book.sold) > 0n
                        ? ` · Sold ${formatTokenRaw(book.sold, planAsset.asset.decimals, assetSymbol)}`
                        : ""}
                    </p>
                  </article>

                  <article className="fh-qa-tile">
                    <div className="money-tile-head">
                      <span className="fh-qa-kicker">CURRENT VALUE</span>
                      <span className="badge badge-info">{priceBadgeText}</span>
                    </div>
                    <strong className="money-tile-value">
                      {book.valueE8 !== null ? formatUsdE8(book.valueE8) : "Unavailable"}
                    </strong>
                    <p className="small muted">
                      {price
                        ? `Chainlink ${formatPriceE8(price.assetE8)}${priceAgeText ? ` · ${priceAgeText}` : ""}`
                        : "Waiting for fresh Chainlink price"}
                    </p>
                  </article>

                  <article className="fh-qa-tile">
                    <div className="money-tile-head">
                      <span className="fh-qa-kicker">RESULT SINCE HIRE</span>
                      <span className="badge badge-info">Chainlink estimate</span>
                    </div>
                    <strong className="money-tile-value">
                      {formatDirectionUsdE6(book.resultSinceHireUsdE6)}
                    </strong>
                    <p className="small muted">
                      {book.upBps !== null ? `${formatBpsPct(book.upBps)} · ` : ""}
                      {book.fills} on-chain {book.fills === 1 ? "fill" : "fills"}
                    </p>
                  </article>
                </div>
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
                fills={fills}
                planAsset={planAsset}
                bookFillCount={book?.fills ?? 0}
                fingerprint={book?.fingerprint}
                explorerBaseUrl={explorerBaseUrl}
              />
            </>
          )}

          {/* WEATHERVANE VIEW */}
          {isWeathervane && planAsset && (
            <>
              {stance && (
                <div className="barn-stock-preview" aria-label="Weathervane current stance">
                  <div className="money-tile-head">
                    <strong>
                      {stance.inMarket
                        ? `In the market · ${stance.assetPct}% ${stance.assetSymbol} · ${stance.stablePct}% ${stance.stableSymbol}`
                        : `In cash · 100% ${stance.stableSymbol}`}
                    </strong>
                    <span className="badge badge-info">{priceBadgeText}</span>
                  </div>

                  <div className="hire-mix-wrap">
                    <div
                      className="hire-mix-bar"
                      role="meter"
                      aria-label={`${stance.assetSymbol} share of vault`}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={stance.assetPct}
                      aria-valuetext={`${stance.assetPct}% ${stance.assetSymbol}, ${stance.stablePct}% ${stance.stableSymbol}`}
                    >
                      {stance.assetPct > 0 && (
                        <span
                          className="hire-mix-seg money-mix-asset"
                          style={{ width: `${stance.assetPct}%` }}
                        />
                      )}
                      {stance.stablePct > 0 && (
                        <span
                          className="hire-mix-seg hire-mix-cash"
                          style={{ width: `${stance.stablePct}%` }}
                        />
                      )}
                    </div>
                    <div className="hire-mix-legend">
                      <span>{stance.assetBalance}</span>
                      <span>{stance.stableBalance}</span>
                    </div>
                  </div>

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
                  {summary.money.planTradesEffectUsdE6 !== null
                    ? ` · ${formatAheadTrailingUsdE6(summary.money.planTradesEffectUsdE6)} compared with holding deposits`
                    : ""}
                </p>
              </div>

              {book && (
                <div className="fh-glance-grid" role="group" aria-label="Weathervane performance metrics">
                  <article className="fh-qa-tile">
                    <div className="money-tile-head">
                      <span className="fh-qa-kicker">RESULT SINCE HIRE</span>
                      <span className="badge badge-info">{priceBadgeText}</span>
                    </div>
                    <strong className="money-tile-value">
                      {formatDirectionUsdE6(book.resultSinceHireUsdE6)}
                    </strong>
                    <p className="small muted">
                      Realized {formatSignedTokenRaw(book.realized, planAsset.stable.decimals, stableSymbol)}
                    </p>
                  </article>

                  <article className="fh-qa-tile">
                    <div className="money-tile-head">
                      <span className="fh-qa-kicker">COMPARED WITH HOLDING</span>
                      <span className="badge">On-chain · Chainlink</span>
                    </div>
                    <strong className="money-tile-value">
                      {summary.money.planTradesEffectUsdE6 !== null
                        ? formatAheadTrailingUsdE6(summary.money.planTradesEffectUsdE6)
                        : "Unavailable"}
                    </strong>
                    <p className="small muted">
                      {summary.money.marketMoveUsdE6 !== null && summary.money.holdDepositsNowUsdE6 !== null
                        ? `Market move ${formatSignedUsdE6(summary.money.marketMoveUsdE6)} · If held ${formatUsdE6(summary.money.holdDepositsNowUsdE6)}`
                        : "Comparison requires complete Chainlink prices"}
                    </p>
                  </article>

                  <article className="fh-qa-tile">
                    <div className="money-tile-head">
                      <span className="fh-qa-kicker">AVG COST OF HELD {assetSymbol.toUpperCase()}</span>
                      <span className="badge">On-chain</span>
                    </div>
                    <strong className="money-tile-value">
                      {book.oversell
                        ? "Not applicable"
                        : book.avgCostE8 !== null
                          ? formatPriceE8(book.avgCostE8)
                          : "In cash"}
                    </strong>
                    <p className="small muted">
                      {book.oversell
                        ? `Sold ${assetSymbol} that was already in your vault before hire.`
                        : price
                          ? `Chainlink now ${formatPriceE8(price.assetE8)}${priceAgeText ? ` · ${priceAgeText}` : ""}`
                          : "Waiting for Chainlink price"}
                    </p>
                  </article>

                  <article className="fh-qa-tile">
                    <div className="money-tile-head">
                      <span className="fh-qa-kicker">POSITION IN VAULT</span>
                      <span className="badge">On-chain</span>
                    </div>
                    <strong className="money-tile-value">
                      {formatTokenRaw(book.vaultHoldsRaw, planAsset.asset.decimals, assetSymbol)}
                    </strong>
                    <p className="small muted">
                      Bought {formatTokenRaw(book.bought, planAsset.asset.decimals, assetSymbol)} · Sold{" "}
                      {formatTokenRaw(book.sold, planAsset.asset.decimals, assetSymbol)}
                    </p>
                  </article>
                </div>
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

              {fills && fills.length > 0 && (
                <FillsSection
                  fills={fills}
                  planAsset={planAsset}
                  bookFillCount={book?.fills ?? fills.length}
                  fingerprint={book?.fingerprint}
                  explorerBaseUrl={explorerBaseUrl}
                />
              )}
            </>
          )}

          {/* BYO / OTHER PLAN VIEW */}
          {!isTrenchDigger && !isWeathervane && (
            <>
              <div className="hire-contract-box">
                <div className="money-tile-head">
                  <span className="fh-qa-kicker">
                    {isByo ? "YOUR OWN AGENT · SCOPED ON-CHAIN LIMITS" : "PLAN STATUS"}
                  </span>
                  <span className="badge">On-chain block {summary.asOf.block}</span>
                </div>
                <p className="hire-contract-sentence">
                  {plan.state === "starting"
                    ? "Your permissions are live. Your money is in your vault. Waiting for the first signed check."
                    : book
                      ? `${formatDirectionUsdE6(book.resultSinceHireUsdE6)} across ${book.fills} on-chain ${book.fills === 1 ? "fill" : "fills"}`
                      : statusBadge.label}
                </p>
              </div>

              {buyGrant && planAsset && (
                <GrantBudgetBlock
                  grant={buyGrant}
                  symbol={stableSymbol}
                  decimals={planAsset.stable.decimals}
                  label="Buy budget"
                  endsAt={plan.endsAt}
                />
              )}

              {sellGrant && planAsset && (
                <GrantBudgetBlock
                  grant={sellGrant}
                  symbol={assetSymbol}
                  decimals={planAsset.asset.decimals}
                  label="Sell budget"
                  endsAt={plan.endsAt}
                />
              )}
            </>
          )}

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
                        <strong>{formatFarmhandName(prev.farmhand, prev.farmhand ? "hosted" : "byo")}</strong> ·{" "}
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
