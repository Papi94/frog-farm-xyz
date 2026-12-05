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
import { vaultHref } from "@/components/FarmContext";
import {
  describeSummaryStatus,
  formatAgeRelative,
  formatBpsPct,
  formatChainNote,
  formatDirectionUsdE6,
  formatExplorerAddressUrl,
  formatFarmhandName,
  formatPartialPricingReason,
  formatPriceE8,
  formatTokenRaw,
  formatUsdE6,
  formatUtcTime,
} from "./format";
import { AddressText } from "@/components/ui";
import { describeOtherLiveLimits, describePlanLimits, formatVsHoldingUsdE6 } from "./planLimits";
import type { VaultSummaryV1 } from "./types";

/** One configured Chainlink feed for a vault token. */
export interface PriceFeedRef {
  token: string;
  address: string;
  description: string;
  heartbeatSeconds: number;
}

/** "24 hours", "1 hour" or "90 minutes". */
function formatHeartbeat(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  if (minutes >= 60 && minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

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
  /** The chain's configured price feeds, so each price names its feed, links it, and states its heartbeat. */
  feeds?: readonly PriceFeedRef[];
  /** True only when the connected wallet is this vault's owner. Anyone else, or no wallet, sees the vault view only. */
  viewerIsOwner?: boolean;
  /** Other live limits from chain reads. Undefined falls back to the summary's overlap list. */
  otherLimitsText?: string | null;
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
  feeds = [],
  viewerIsOwner = true,
  otherLimitsText,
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
  // The total uses every token's price. Name the token whose price is oldest, so it never reads as another's age.
  const oldestToken = oldestPriceAt
    ? money.byToken.find((token) => token.priceUpdatedAt === oldestPriceAt)
    : undefined;
  const worthSourceText = oldestPriceAt
    ? oldestToken
      ? `${oldestToken.symbol} price from ${formatUtcTime(oldestPriceAt)}`
      : `Oldest price from ${formatUtcTime(oldestPriceAt)}`
    : "Some prices unavailable";
  const isEmpty = money.byToken.every((token) => BigInt(token.balanceNowRaw) === 0n);
  // One gold action per tab: Deposit leads only on an empty vault.
  const depositClass = isEmpty ? "game-btn game-btn-gold game-btn-sm" : "game-btn game-btn-wood game-btn-sm";

  // One result for the whole vault: worth today against net deposited.
  const gainLabel = formatDirectionUsdE6(money.gainLossUsdE6);
  const gainInline =
    money.gainLossBps !== null
      ? `${gainLabel} vs net deposited · ${formatBpsPct(money.gainLossBps)}`
      : `${gainLabel} vs net deposited`;

  // Each price carries its own feed, feed time and heartbeat, so one price never shows two ages.
  const spotPrices = money.byToken
    .filter((token) => !/^t?usdc$/i.test(token.symbol) && token.priceE8 !== null && token.priceStatus === "fresh")
    .map((token) => {
      const feed = feeds.find((entry) => entry.token.toLowerCase() === token.token.toLowerCase());
      const parts = [`${token.symbol} ${formatPriceE8(token.priceE8!)}`];
      if (token.priceUpdatedAt) parts.push(`updated ${formatAgeRelative(token.priceUpdatedAt, referenceTime)}`);
      if (feed) parts.push(`updates at least every ${formatHeartbeat(feed.heartbeatSeconds)}`);
      return { key: token.token, feed, text: parts.join(" · ") };
    });
  const fallbackPriceLine = oldestPriceAt
    ? `Chainlink prices ${formatUtcTime(oldestPriceAt)} · ${formatAgeRelative(oldestPriceAt, referenceTime)}`
    : "Price time unavailable";
  const vaultUrl = formatExplorerAddressUrl(explorerBaseUrl, summary.vault);

  const agentName = summary.plan
    ? formatFarmhandName(summary.plan.farmhand, summary.plan.kind, summary.plan.settingsStatus)
    : null;
  const otherLimits = otherLimitsText !== undefined ? otherLimitsText : describeOtherLiveLimits(summary, formatFarmhandName);
  const limits = agentName
    ? describePlanLimits(summary, nowSeconds, agentName)
    : null;

  const depositedTokens = money.byToken.filter(
    (token) => BigInt(token.depositedRaw) > 0n || BigInt(token.withdrawnRaw) > 0n,
  );
  const netTokenSummary = depositedTokens
    .map((token) => {
      const net = BigInt(token.depositedRaw) - BigInt(token.withdrawnRaw);
      return `${formatTokenRaw(net.toString(), token.decimals, token.symbol)}`;
    })
    .join(" · ");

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
    <MetricTileGrid columns={hasComparison ? 2 : 1} ariaLabel="Vault money summary">
      <MetricTile
        label="NET DEPOSITED"
        badge={<span className="small muted">On-chain</span>}
        value={formatUsdE6(money.netDepositedUsdE6)}
      >
        <p className="muted small">
          Put in {formatUsdE6(money.totalDepositedUsdE6)} · Taken out {formatUsdE6(money.totalWithdrawnUsdE6)}
        </p>
        <p className="muted small">
          {netTokenSummary ? `Net ${netTokenSummary} at deposit Chainlink prices` : `Measured on-chain at block ${summary.asOf.block}`}
        </p>
      </MetricTile>

      {hasComparison && (
        <MetricTile
          label="COMPARED WITH JUST HOLDING"
          badge={<span className="small muted">On-chain · Chainlink</span>}
          value={
            money.planTradesEffectUsdE6 !== null
              ? formatVsHoldingUsdE6(money.planTradesEffectUsdE6, formatUsdE6)
              : "Unavailable"
          }
        >
          <dl className="money-tile-split">
            {money.holdDepositsNowUsdE6 !== null && (
              <div className="money-tile-split-row">
                <dt className="muted small">If you had just held</dt>
                <dd className="small">{formatUsdE6(money.holdDepositsNowUsdE6)}</dd>
              </div>
            )}
            <div className="money-tile-split-row">
              <dt className="muted small">Worth today</dt>
              <dd className="small">{formatUsdE6(money.worthTodayUsdE6)}</dd>
            </div>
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
              <Icon name="barn" /> {viewerIsOwner ? "YOUR VAULT" : "VAULT · VIEW ONLY"}
            </span>
            <h1>
              {vaultUrl ? (
                <a href={vaultUrl} target="_blank" rel="noreferrer" title={summary.vault}>
                  {heading}
                </a>
              ) : (
                heading
              )}
            </h1>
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
                <span className="small muted">{worthSourceText}</span>
              </div>
              <div className="money-hero-value-row">
                <strong className="barn-hero-value">{formatUsdE6(money.worthTodayUsdE6)}</strong>
                <Status label={gainInline} kind="neutral" />
              </div>
              {money.byToken.length > 0 && (
                <p className="barn-hero-caption">
                  {money.byToken
                    .map(
                      (token) =>
                        `${formatTokenRaw(token.balanceNowRaw, token.decimals, token.symbol)} · ${
                          token.priceStatus === "fresh" && token.worthTodayUsdE6 !== null
                            ? formatUsdE6(token.worthTodayUsdE6)
                            : token.priceStatus === "stale"
                              ? "price unavailable right now"
                              : "no price feed"
                        }`,
                    )
                    .join("  ·  ")}
                  {hasNativeBalance ? ` · Native ${money.nativeExcluded.symbol} not counted` : ""}
                </p>
              )}
              <p className="barn-hero-caption">
                {"Block "}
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

          {viewerIsOwner && (onDeposit || depositHref || onWithdraw || withdrawHref) ? (
            <div className="barn-owner-actions" aria-label="Owner vault actions">
              <span className="vault-owner-label">
                <Icon name="lock" /> Only you can withdraw
              </span>
              <div className="actions">
                {onDeposit ? (
                  <button type="button" className={depositClass} onClick={onDeposit}>
                    <Icon name="sprout" /> Deposit
                  </button>
                ) : depositHref ? (
                  <Link className={depositClass} href={depositHref}>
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
          ) : !viewerIsOwner ? (
            <div className="barn-owner-actions" aria-label="Vault owner">
              <span className="vault-owner-label">
                <Icon name="lock" /> Only its owner can withdraw
              </span>
            </div>
          ) : null}
        </div>

        <div className="stack" style={{ padding: "0 20px 16px" }}>
          <p className="barn-hero-caption">
            {spotPrices.length === 0
              ? fallbackPriceLine
              : spotPrices.map((price, index) => {
                  const feedUrl = price.feed ? formatExplorerAddressUrl(explorerBaseUrl, price.feed.address) : undefined;
                  const label = price.feed
                    ? `${price.feed.description.replace(/ · testnet$/, "")}${summary.testnet ? " testnet feed" : " feed"}`
                    : summary.testnet
                      ? "Test price feed"
                      : "Chainlink";
                  return (
                    <span key={price.key}>
                      {index > 0 ? " · " : ""}
                      {feedUrl ? (
                        <a className="text-link" href={feedUrl} target="_blank" rel="noreferrer" title={price.feed!.address}>
                          {label}
                        </a>
                      ) : (
                        label
                      )}
                      {` · ${price.text}`}
                    </span>
                  );
                })}
            {summary.testnet ? ". Test prices can differ from real market prices." : ""}
          </p>

          {limits && agentName && (
            <div className="barn-stock-preview" aria-label={`What ${agentName} can do`}>
              <p className="small">
                <strong>{limits.headline}</strong>
              </p>
              <p className="small">
                {limits.detail}
              </p>
              {otherLimits && (
                <p className="small">
                  {otherLimits}{" "}
                  <Link className="text-link" href={`${vaultHref("/vault", summary.vault as `0x${string}`)}&tab=permissions`}>
                    See all limits
                  </Link>
                </p>
              )}
              <p className="small muted">
                Used so far: {limits.used} ·{" "}
                <Link className="text-link" href={`${vaultHref("/vault", summary.vault as `0x${string}`)}&tab=permissions`}>
                  See limits
                </Link>
              </p>
              {summary.plan && (
                <details className="game-fine-print">
                  <summary>Contract details</summary>
                  <div className="game-fine-print-body">
                    <p className="small">
                      Operator <AddressText address={summary.plan.operator} />
                    </p>
                    {limits.grants.map((line) => (
                      <p key={line} className="small mono">
                        {line}
                      </p>
                    ))}
                    {summary.plan.settings && (
                      <p className="small">
                        Settings hash <AddressText address={summary.plan.settings.hash} />
                      </p>
                    )}
                    {summary.plan.latest && (
                      <p className="small">
                        Latest signed report #{summary.plan.latest.sequence} · grant #{summary.plan.latest.grantId}
                      </p>
                    )}
                  </div>
                </details>
              )}
            </div>
          )}

        </div>

        {tiles}

        {basketSection}

        <footer className="money-honesty-foot">
          <span className="small muted">
            Token amounts are measured on-chain at block {summary.asOf.block}. USD figures are estimates from Chainlink feeds.
          </span>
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
