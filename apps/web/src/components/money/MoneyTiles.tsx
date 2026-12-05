"use client";

import Link from "next/link";
import { useId, useState, type ReactNode } from "react";
import type { Address } from "viem";
import { art } from "@/art/manifest";
import { Icon } from "@/components/icons";
import type { ReportPayloadV2 } from "@/components/plan/types";
import { SpotArt } from "@/components/SpotArt";
import { Notice, Status } from "@/components/ui";
import { MetricTile, MetricTileGrid } from "@/components/ui/MetricTile";
import { sessionMatchesPayload, type WalletSessionState } from "@/lib/auth/session";
import { shortAddress } from "@/lib/format";
import {
  describeSummaryStatus,
  formatAgeRelative,
  formatAheadTrailingUsdE6,
  formatBpsPct,
  formatChainNote,
  formatDirectionUsdE6,
  formatExplorerAddressUrl,
  formatPartialPricingReason,
  formatPriceE8,
  formatSignedUsdE6,
  formatTokenRaw,
  formatUsdE6,
  formatUtcTime,
} from "./format";
import type { VaultSummaryV1 } from "./types";

export interface MoneyTilesProps {
  summary: VaultSummaryV1;
  vaultName?: string;
  /** Reference unix seconds for relative price age; defaults to summary.asOf.time. */
  nowSeconds?: string;
  /** Owner Deposit action (handler or href). Only Deposit and Withdraw appear in the hero. */
  onDeposit?: () => void;
  depositHref?: string;
  /** Owner Withdraw action (handler or href). Only Deposit and Withdraw appear in the hero. */
  onWithdraw?: () => void;
  withdrawHref?: string;
  /** When false, renders only the 4-tile money summary strip without the outer Barn hero card. */
  showHero?: boolean;
  /** Optional block explorer base URL for linking the owner address. */
  explorerBaseUrl?: string;
  /** Optional factory-origin verification chip rendered in the vault header. */
  originBadge?: ReactNode;
  /** Optional initial selected asset tab ("all" or lowercase token address) when the vault holds several assets. */
  initialSelectedToken?: string;
  /** Optional browser-verified latest v2 report payload for surfacing cooldown next-buy time in the header. */
  latestReport?: ReportPayloadV2 | null;
  /** Grant ID from latestReport's verified signed envelope; the detail needs it to equal plan.latest.grantId. */
  latestReportGrantId?: string | null;
  /** Vault from latestReport's verified signed envelope; the detail needs it to equal summary.vault. */
  latestReportVault?: string | null;
  /** Owner wallet address when latestReport came from an authenticated include-mode read. */
  payloadSessionAddress?: Address | null;
  /** Current wallet sign-in session; authenticated owner payloads stay hidden unless matching payloadSessionAddress. */
  walletSession?: WalletSessionState;
}

/**
 * Money-first vault summary card and metric tiles driven strictly by GET /v1/vaults/{vault}/summary.
 * Built on the shared MetricTile and MetricTileGrid primitives with explicit Chainlink or on-chain provenance.
 */
export function MoneyTiles({
  summary,
  vaultName,
  nowSeconds,
  onDeposit,
  depositHref,
  onWithdraw,
  withdrawHref,
  showHero = true,
  explorerBaseUrl,
  originBadge,
  initialSelectedToken = "all",
  latestReport = null,
  latestReportGrantId = null,
  latestReportVault = null,
  payloadSessionAddress = null,
  walletSession,
}: MoneyTilesProps) {
  const basketTabsId = useId();
  const [selectedTokenKey, setSelectedTokenKey] = useState<string>(initialSelectedToken.toLowerCase());
  const { money } = summary;
  const referenceTime = nowSeconds ?? summary.asOf.time;
  const heading = vaultName ?? `Vault ${shortAddress(summary.vault)}`;
  const safeLatestReport = sessionMatchesPayload(payloadSessionAddress, walletSession) ? latestReport : null;
  const statusBadge = describeSummaryStatus(summary, {
    latest: { report: safeLatestReport, grantId: latestReportGrantId, vault: latestReportVault },
    nowSeconds,
  });
  const chainNoteText = formatChainNote(summary.chainNote);
  const hasComparison = money.marketMoveUsdE6 !== null;
  const ownerUrl = formatExplorerAddressUrl(explorerBaseUrl, summary.owner);

  const oldestPriceAt = money.pricing.oldestPriceAt;
  const priceTimeText = oldestPriceAt
    ? `${formatUtcTime(oldestPriceAt)} · ${formatAgeRelative(oldestPriceAt, referenceTime)}`
    : "Price time unavailable";
  const worthSourceBadge = oldestPriceAt
    ? `Chainlink · ${formatUtcTime(oldestPriceAt)}`
    : "Chainlink · partial";

  const gainLabel = formatDirectionUsdE6(money.gainLossUsdE6);
  const gainInline =
    money.gainLossBps !== null
      ? `${gainLabel} · ${formatBpsPct(money.gainLossBps)}`
      : gainLabel;

  const nonStableSpotPrices = money.byToken
    .filter((token) => !/^t?usdc$/i.test(token.symbol) && token.priceE8 !== null && token.priceStatus === "fresh")
    .map((token) => `${token.symbol} ${formatPriceE8(token.priceE8!)}`);

  const depositedTokens = money.byToken.filter(
    (token) => BigInt(token.depositedRaw) > 0n || BigInt(token.withdrawnRaw) > 0n,
  );
  const netTokenSummary = depositedTokens
    .map((token) => {
      const net = BigInt(token.depositedRaw) - BigInt(token.withdrawnRaw);
      return `${formatTokenRaw(net.toString(), token.decimals, token.symbol)}`;
    })
    .join(" · ");

  const hasWithdrawn = BigInt(money.totalWithdrawnUsdE6) > 0n;
  const hasNativeBalance = BigInt(money.nativeExcluded.balanceRaw) > 0n;
  const showVaultBasketTabs = money.byToken.length >= 3;
  const basketChoices = showVaultBasketTabs
    ? [
        { key: "all", label: "All assets" },
        ...money.byToken.map((token) => ({
          key: token.token.toLowerCase(),
          label: token.symbol,
        })),
      ]
    : [];
  const activeBasketKey =
    showVaultBasketTabs && basketChoices.some((choice) => choice.key === selectedTokenKey)
      ? selectedTokenKey
      : "all";
  const selectedToken =
    activeBasketKey === "all"
      ? null
      : money.byToken.find((token) => token.token.toLowerCase() === activeBasketKey) ?? null;

  const activeBasketIdx = Math.max(
    0,
    basketChoices.findIndex((choice) => choice.key === activeBasketKey),
  );

  const basketSection = showVaultBasketTabs ? (
    <div className="money-basket-panel" aria-label="Vault assets breakdown">
      <div className="money-basket-bar">
        <span className="fh-qa-kicker">VAULT ASSETS · {money.byToken.length}</span>
        <div className="game-segment" role="tablist" aria-label="Vault asset breakdown">
          {basketChoices.map((choice, idx) => {
            const active = choice.key === activeBasketKey;
            return (
              <button
                key={choice.key}
                id={`${basketTabsId}-tab-${idx}`}
                type="button"
                role="tab"
                aria-selected={active}
                aria-controls={`${basketTabsId}-panel`}
                tabIndex={active ? 0 : -1}
                className={`game-segment-btn ${active ? "is-active" : ""}`}
                onClick={() => setSelectedTokenKey(choice.key)}
                onKeyDown={(event) => {
                  const nextIdx =
                    event.key === "ArrowRight"
                      ? (idx + 1) % basketChoices.length
                      : event.key === "ArrowLeft"
                        ? (idx - 1 + basketChoices.length) % basketChoices.length
                        : event.key === "Home"
                          ? 0
                          : event.key === "End"
                            ? basketChoices.length - 1
                            : null;
                  if (nextIdx === null) return;
                  event.preventDefault();
                  setSelectedTokenKey(basketChoices[nextIdx].key);
                  document.getElementById(`${basketTabsId}-tab-${nextIdx}`)?.focus();
                }}
              >
                {choice.label}
              </button>
            );
          })}
        </div>
      </div>

      <div
        id={`${basketTabsId}-panel`}
        role="tabpanel"
        aria-labelledby={`${basketTabsId}-tab-${activeBasketIdx}`}
        className="money-basket-detail"
      >
        {selectedToken ? (
          <>
            <div className="money-tile-head">
              <strong>
                {selectedToken.symbol} · {formatTokenRaw(selectedToken.balanceNowRaw, selectedToken.decimals, selectedToken.symbol)}
              </strong>
              <span className="badge badge-info">
                {selectedToken.priceStatus === "fresh" && selectedToken.worthTodayUsdE6 !== null
                  ? formatUsdE6(selectedToken.worthTodayUsdE6)
                  : selectedToken.priceStatus === "stale"
                    ? "Price unavailable right now"
                    : "No price feed"}
              </span>
            </div>
            <p className="small muted">
              Deposited {formatTokenRaw(selectedToken.depositedRaw, selectedToken.decimals, selectedToken.symbol)} · Withdrawn{" "}
              {formatTokenRaw(selectedToken.withdrawnRaw, selectedToken.decimals, selectedToken.symbol)}
              {selectedToken.priceStatus === "fresh" && selectedToken.priceE8 !== null
                ? ` · Chainlink ${formatPriceE8(selectedToken.priceE8)}`
                : ""}
            </p>
          </>
        ) : (
          <>
            <div className="money-tile-head">
              <strong>All {money.byToken.length} vault assets</strong>
              <span className="badge badge-info">{formatUsdE6(money.worthTodayUsdE6)}</span>
            </div>
            <p className="small muted">
              {money.byToken
                .map((token) => formatTokenRaw(token.balanceNowRaw, token.decimals, token.symbol))
                .join(" · ")}
            </p>
          </>
        )}
      </div>
    </div>
  ) : null;

  const tiles = (
    <MetricTileGrid columns={hasComparison ? 4 : 3} ariaLabel="Vault money summary">
      <MetricTile
        label="NET DEPOSITED"
        badge={<span className="badge">On-chain</span>}
        value={formatUsdE6(money.netDepositedUsdE6)}
      >
        <p className="muted small">
          Put in {formatUsdE6(money.totalDepositedUsdE6)} · Taken out {formatUsdE6(money.totalWithdrawnUsdE6)}
        </p>
        <p className="muted small">
          {netTokenSummary ? `Net ${netTokenSummary} at deposit Chainlink prices` : `Measured on-chain at block ${summary.asOf.block}`}
        </p>
      </MetricTile>

      <MetricTile
        label="WORTH TODAY"
        badge={<span className="badge badge-info">{worthSourceBadge}</span>}
        value={formatUsdE6(money.worthTodayUsdE6)}
      >
        {money.byToken.length > 0 ? (
          <div className="money-tile-lines">
            {money.byToken.map((token) => (
              <p key={token.token} className="muted small">
                {formatTokenRaw(token.balanceNowRaw, token.decimals, token.symbol)} ·{" "}
                {token.priceStatus === "fresh" && token.worthTodayUsdE6 !== null
                  ? formatUsdE6(token.worthTodayUsdE6)
                  : token.priceStatus === "stale"
                    ? "Price unavailable right now"
                    : "No price feed"}
              </p>
            ))}
          </div>
        ) : (
          <p className="muted small">No tracked tokens in this vault yet.</p>
        )}
        {hasNativeBalance && (
          <p className="muted small">Native {money.nativeExcluded.symbol} excluded from USD totals</p>
        )}
      </MetricTile>

      <MetricTile
        label="TOTAL GAIN OR LOSS"
        badge={<span className="badge badge-info">Chainlink estimate</span>}
        value={gainLabel}
      >
        <p className="muted small">
          {money.gainLossBps !== null
            ? hasWithdrawn
              ? `${formatBpsPct(money.gainLossBps)} · Total put in ${formatUsdE6(money.totalDepositedUsdE6)}`
              : `${formatBpsPct(money.gainLossBps)} on ${formatUsdE6(money.totalDepositedUsdE6)} put in`
            : "Percentage return needs a positive net deposit"}
        </p>
        <p className="muted small">Worth today minus net deposited</p>
      </MetricTile>

      {hasComparison && (
        <MetricTile
          label="VS HOLDING DEPOSITS"
          badge={<span className="badge">On-chain · Chainlink</span>}
          value={
            money.planTradesEffectUsdE6 !== null
              ? formatAheadTrailingUsdE6(money.planTradesEffectUsdE6)
              : "Unavailable"
          }
        >
          <dl className="money-tile-split">
            <div className="money-tile-split-row">
              <dt className="muted small">Market move on deposits</dt>
              <dd className="small">{formatSignedUsdE6(money.marketMoveUsdE6!)}</dd>
            </div>
            <div className="money-tile-split-row">
              <dt className="muted small">Effect of plan trades</dt>
              <dd className="small">
                {money.planTradesEffectUsdE6 !== null ? formatSignedUsdE6(money.planTradesEffectUsdE6) : "Unavailable"}
              </dd>
            </div>
            {money.holdDepositsNowUsdE6 !== null && (
              <div className="money-tile-split-row">
                <dt className="muted small">If deposits were held</dt>
                <dd className="small">{formatUsdE6(money.holdDepositsNowUsdE6)}</dd>
              </div>
            )}
          </dl>
        </MetricTile>
      )}
    </MetricTileGrid>
  );

  if (!showHero) {
    return (
      <section className="stack" aria-label="Vault money tiles">
        {chainNoteText && <Notice kind="warning">{chainNoteText}</Notice>}
        {tiles}
        {basketSection}
        {money.pricing.partial && (
          <Notice kind="warning">
            <p>
              <strong>Partial USD total.</strong>{" "}
              {money.pricing.partialReasons.length > 0
                ? money.pricing.partialReasons.map(formatPartialPricingReason).join(" ")
                : "Some token values could not be priced from Chainlink feeds. On-chain token amounts remain exact."}
            </p>
          </Notice>
        )}
      </section>
    );
  }

  return (
    <div className="stack">
      <section className="barn-hero-card" aria-label="Vault money summary">
        <div className="barn-hero-rail">
          <div className="barn-hero-id">
            <span className="barn-kicker">
              <Icon name="barn" /> YOUR VAULT
            </span>
            <h1>{heading}</h1>
          </div>
          <div className="read-permit-badges">
            {originBadge}
            {summary.testnet && <Status label="Testnet USD · no real value" kind="warning" />}
            <Status label={statusBadge.label} kind={statusBadge.kind} />
            {statusBadge.detail && <span className="small muted">{statusBadge.detail}</span>}
            {money.pricing.partial && <Status label="Partial USD total" kind="warning" />}
          </div>
        </div>

        <div className="barn-hero-body">
          <div className="barn-hero-chest">
            <SpotArt asset={art.vaultBarnChest} className="barn-chest-art" />
            <div>
              <div className="money-hero-label-row">
                <small className="barn-balance-label">Worth today</small>
                <span className="badge badge-info">{worthSourceBadge}</span>
              </div>
              <div className="money-hero-value-row">
                <strong className="barn-hero-value">{formatUsdE6(money.worthTodayUsdE6)}</strong>
                <Status label={gainInline} kind="neutral" />
              </div>
              <p className="barn-hero-caption">
                Chainlink prices {priceTimeText}
                {nonStableSpotPrices.length > 0 ? ` · ${nonStableSpotPrices.join(" · ")}` : ""}
                {" · Block "}
                <span className="mono">{summary.asOf.block}</span>
                {" · Owner "}
                {ownerUrl ? (
                  <a className="mono text-link" href={ownerUrl} target="_blank" rel="noreferrer">
                    {shortAddress(summary.owner)}
                  </a>
                ) : (
                  <span className="mono">{shortAddress(summary.owner)}</span>
                )}
              </p>
            </div>
          </div>

          {(onDeposit || depositHref || onWithdraw || withdrawHref) && (
            <div className="barn-owner-actions" aria-label="Owner vault actions">
              <span className="vault-owner-label">
                <Icon name="lock" /> Owner keys only
              </span>
              <div className="actions">
                {onDeposit ? (
                  <button type="button" className="game-btn game-btn-gold game-btn-sm" onClick={onDeposit}>
                    <Icon name="sprout" /> Deposit
                  </button>
                ) : depositHref ? (
                  <Link className="game-btn game-btn-gold game-btn-sm" href={depositHref}>
                    <Icon name="sprout" /> Deposit
                  </Link>
                ) : null}

                {onWithdraw ? (
                  <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={onWithdraw}>
                    <Icon name="crate" /> Withdraw
                  </button>
                ) : withdrawHref ? (
                  <Link className="game-btn game-btn-wood game-btn-sm" href={withdrawHref}>
                    <Icon name="crate" /> Withdraw
                  </Link>
                ) : null}
              </div>
            </div>
          )}
        </div>

        {tiles}

        {basketSection}

        <footer className="money-honesty-foot">
          <span className="small muted">
            Token amounts are measured on-chain at block {summary.asOf.block}. USD figures are estimates from Chainlink feeds.
          </span>
          {summary.testnet && (
            <strong className="small">Testnet values have no real dollar value.</strong>
          )}
        </footer>
      </section>

      {chainNoteText && <Notice kind="warning">{chainNoteText}</Notice>}

      {money.pricing.partial && (
        <Notice kind="warning">
          <p>
            <strong>Partial USD total.</strong>{" "}
            {money.pricing.partialReasons.length > 0
              ? money.pricing.partialReasons.map(formatPartialPricingReason).join(" ")
              : "Some token values could not be priced from Chainlink feeds. On-chain token amounts remain exact."}
          </p>
        </Notice>
      )}
    </div>
  );
}
