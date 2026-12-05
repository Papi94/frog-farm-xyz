"use client";

import "@/styles/protections.css";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useCallback, useId, useMemo, useState } from "react";
import { BaseError, UserRejectedRequestError, type Address } from "viem";
import { useConfig, usePublicClient } from "wagmi";
import { sendTransaction } from "wagmi/actions";
import { vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import {
  AddressText,
  FieldError,
  Kv,
  MetricTile,
  MetricTileGrid,
  Notice,
  PoliteStatus,
  Status,
  TokenChip,
  TxStatus,
  WalletPreview,
} from "@/components/ui";
import { OwnerActionNote, type VaultScope } from "@/components/VaultGate";
import { MAX_TOKEN_SPREAD_BPS, type ChainConfig } from "@/config/chains";
import type { VaultState } from "@/lib/chainReads";
import { GUARD_BOUNDS } from "@/lib/guardSettings";
import { demoVenuePrice, useDemoVenueSpreads } from "@/lib/demoVenue";
import { useTx } from "@/lib/hooks";
import { estimateNetworkFee } from "@/lib/networkFee";
import {
  ALWAYS_ON_PROTECTIONS,
  PROTECTION_PRESETS,
  applyProtectionPreset,
  buildProtectionsPlan,
  chainlinkOffLine,
  createProtectionsDraft,
  decodeProtectionsTransaction,
  detectProtectionChoice,
  formatBpsPercent,
  parsePercentToBps,
  probeVaultGuardSettings,
  tokensExceedingHostedFarmhandLimits,
  type GuardProbeState,
  type ProtectionChoiceId,
  type ProtectionPresetId,
  type ProtectionsDraft,
  type ProtectionsTransactionPlan,
  type ProtectionsValidationIssue,
  type TokenProtectionDraft,
} from "@/lib/protections";
import { describeRevert } from "@/lib/revert";
import { canOfferOracleOptOut, protectionReviewAllowsSigning, reviewTokenProtection, TOKEN_PROTECTION_REVIEW_TEXT,
  type TokenProtectionReview } from "@/lib/vaultSafety";
import type { TxState } from "@/lib/tx";

function isWalletRejection(error: unknown): boolean {
  if (error instanceof BaseError) {
    if (error.walk((e) => e instanceof UserRejectedRequestError) !== null) return true;
    const withCode = error.walk((e) => typeof e === "object" && e !== null && (e as { code?: unknown }).code === 4001);
    if (withCode !== null) return true;
  }
  const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return msg.includes("user rejected") || msg.includes("user denied") || msg.includes("rejected the request");
}

const SLIPPAGE_QUICK_PICKS = ["0.25", "0.5", "1", "2", "5"] as const;

export type ProtectionsSimulationState =
  | { status: "idle" }
  | { status: "running" }
  | { status: "ok"; dataKey: string }
  | { status: "failed"; dataKey: string; error: string };

export interface VaultProtectionsViewProps {
  config: ChainConfig;
  state: VaultState;
  guardProbe: GuardProbeState;
  draft: ProtectionsDraft;
  choice: ProtectionChoiceId;
  customExpanded: boolean;
  hasChanges: boolean;
  issues: readonly ProtectionsValidationIssue[];
  plan?: ProtectionsTransactionPlan;
  decodedMatches: boolean;
  simulation: ProtectionsSimulationState;
  estimatedFee?: string;
  canSign: boolean;
  ownerActions: boolean;
  ownerBlockedReason?: string;
  txState: TxState;
  txBusy: boolean;
  walletCancelled: boolean;
  onSelectPreset: (preset: ProtectionPresetId) => void;
  onSelectCustom: () => void;
  onUpdateToken: (address: Address, patch: Partial<TokenProtectionDraft>) => void;
  onUpdateGuard: (patch: Partial<ProtectionsDraft["guard"]>) => void;
  onResetGuardToDefaults: () => void;
  onDiscardChanges: () => void;
  onRetryGuardProbe?: () => void;
  onSimulate: () => void;
  onSign: () => void;
  protectionReview?: TokenProtectionReview;
  invalidationAcknowledged?: boolean;
  onAcknowledgeInvalidation?: (checked: boolean) => void;
  ownerNoteSlot?: React.ReactNode;
  /** The demo swap adapter's live spread in bps, where the chain trades through it. */
  venueSpreadBps?: number;
}

/**
 * The price check for a pair adds both tokens' spreads. With several tokens, the widest pair is the two widest
 * spreads. Undefined until at least two tokens have the check on with a readable spread.
 */
export function widestPairSpreadBps(rows: readonly { chainlinkEnabled: boolean; maxSpreadPct: string }[]): number | undefined {
  const spreads = rows
    .filter((row) => row.chainlinkEnabled)
    .map((row) => parsePercentToBps(row.maxSpreadPct))
    .filter((bps): bps is number => bps !== undefined)
    .sort((a, b) => b - a);
  return spreads.length >= 2 ? spreads[0] + spreads[1] : undefined;
}

/** "25 hours" or "90 minutes": whole hours when they divide evenly. */
export function formatAgeWindow(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  if (minutes >= 60 && minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

/** The feed's promised update interval in words, from its configured heartbeat. */
export function feedCadenceLine(heartbeatSeconds: number): string {
  return heartbeatSeconds === 86_400
    ? "This feed updates at least once a day."
    : `This feed updates at least every ${formatAgeWindow(heartbeatSeconds)}.`;
}

/** True when the chain has a Uniswap route. Without one, the vault trades through the demo swap. */
export function chainHasUniswap(config: Pick<ChainConfig, "adapters">): boolean {
  return config.adapters.some((adapter) => adapter.kind === "uniswap-v3" || adapter.kind === "uniswap-v4");
}

/**
 * Pure presentational view for the vault's Protections panel.
 * Covers per-token Chainlink price checks, guarded Uniswap max slippage and pool safety
 * or an honest coming notice on plain adapters, the five always-on vault invariants,
 * and one-transaction review, simulation, and signing via WalletPreview.
 */
export function VaultProtectionsView({
  config,
  state,
  guardProbe,
  draft,
  choice,
  customExpanded,
  hasChanges,
  issues,
  plan,
  decodedMatches,
  simulation,
  estimatedFee,
  canSign,
  ownerActions,
  ownerBlockedReason,
  txState,
  txBusy,
  walletCancelled,
  onSelectPreset,
  onSelectCustom,
  onUpdateToken,
  onUpdateGuard,
  onResetGuardToDefaults,
  onDiscardChanges,
  onRetryGuardProbe,
  onSimulate,
  onSign,
  protectionReview,
  invalidationAcknowledged,
  onAcknowledgeInvalidation,
  ownerNoteSlot,
  venueSpreadBps,
}: VaultProtectionsViewProps) {
  const idPrefix = useId();
  const [copiedCalldata, setCopiedCalldata] = useState(false);

  const activeTokens = draft.tokens.filter((row) => row.onChainAllowed);
  const disallowedTokens = draft.tokens.filter((row) => !row.onChainAllowed);
  const enabledChainlinkCount = activeTokens.filter((row) => row.chainlinkEnabled).length;
  const guardActive = guardProbe.status === "active";
  const hasSequencerFeed = config.sequencerUptimeFeed !== null;
  const offLine = chainlinkOffLine({
    guardActive,
    testnet: config.testnet,
    oracleRequired: guardProbe.status === "active" && Boolean(guardProbe.profile?.oracleRequired),
  });
  const hostedLimitExceededSymbols = tokensExceedingHostedFarmhandLimits(config, draft);
  const hasUniswap = guardActive || chainHasUniswap(config);
  /** A guarded Uniswap adapter is deployed on this chain, whether or not this vault has turned it on. */
  const guardDeployed = config.guardedAdapters.length > 0;
  const pairSpreadBps = widestPairSpreadBps(activeTokens);

  const currentDataKey = plan ? `${plan.to.toLowerCase()}:${plan.data}` : "";
  const simulationFreshOk = simulation.status === "ok" && simulation.dataKey === currentDataKey;
  const simulationFreshFailed = simulation.status === "failed" && simulation.dataKey === currentDataKey;

  const issueFor = (scope: ProtectionsValidationIssue["scope"], field: string, tokenAddress?: Address) =>
    issues.find(
      (item) =>
        item.scope === scope &&
        item.field === field &&
        (!tokenAddress || item.tokenAddress?.toLowerCase() === tokenAddress.toLowerCase()),
    )?.message;

  const currentSlippageBps = parsePercentToBps(draft.guard.maxSlippagePct);
  const slippageSummaryLabel =
    currentSlippageBps !== undefined ? formatBpsPercent(currentSlippageBps) : `${draft.guard.maxSlippagePct}%`;
  const twapDevBps = parsePercentToBps(draft.guard.maxSpotTwapDeviationPct);
  const twapDevLabel =
    twapDevBps !== undefined ? formatBpsPercent(twapDevBps) : `${draft.guard.maxSpotTwapDeviationPct}%`;
  const oracleDevBps = parsePercentToBps(draft.guard.maxSpotOracleDeviationPct);
  const oracleDevLabel =
    oracleDevBps !== undefined ? formatBpsPercent(oracleDevBps) : `${draft.guard.maxSpotOracleDeviationPct}%`;

  const priceCheckSummaryValue =
    activeTokens.length === 0
      ? "Not set yet"
      : enabledChainlinkCount === activeTokens.length
        ? `On for all ${activeTokens.length}`
        : enabledChainlinkCount === 0
          ? "Off for all tokens"
          : `On for ${enabledChainlinkCount} of ${activeTokens.length}`;

  const slippageTileValue = guardActive
    ? slippageSummaryLabel
    : guardProbe.status === "loading"
      ? "Checking…"
      : guardProbe.status === "error"
        ? "Unavailable"
        : "Coming";

  return (
    <div className="ff-prot" data-testid="vault-protections-panel">
      {/* TOP SUMMARY TILES */}
      <MetricTileGrid columns={3} ariaLabel="Vault protection summary">
        <MetricTile
          label="Price check · Chainlink"
          value={priceCheckSummaryValue}
          badge={
            activeTokens.length > 0 && enabledChainlinkCount === activeTokens.length ? (
              <Status label="Active" kind="success" />
            ) : activeTokens.length > 0 && enabledChainlinkCount < activeTokens.length ? (
              <Status label="Custom" kind="info" />
            ) : undefined
          }
        >
          <p className="small muted">An extra layer against bad fills. Your limits apply either way.</p>
        </MetricTile>
        {hasUniswap ? (
          <MetricTile
            label="Pool safety · Uniswap"
            value={guardActive ? slippageTileValue : guardProbe.status === "coming" ? (guardDeployed ? "Not turned on" : "Not deployed yet") : slippageTileValue}
            badge={guardActive ? <Status label="Guarded pool" kind="success" /> : undefined}
          >
            <p className="small muted">
              {guardActive
                ? "Max slippage below the pool's recent average, Chainlink on or off."
                : guardDeployed
                  ? "Pool safety checks: not turned on for this vault."
                  : "Pool safety checks: not deployed yet."}
            </p>
          </MetricTile>
        ) : (
          <MetricTile label="Swap venue" value="Demo swap" badge={<Status label="Testnet" kind="neutral" />}>
            <p className="small muted">
              Fills from our inventory at {demoVenuePrice(venueSpreadBps)}. There are no Uniswap pools on {config.name}.
            </p>
          </MetricTile>
        )}
        <MetricTile
          label={hasSequencerFeed ? "Base sequencer check" : "Always on"}
          value={hasSequencerFeed ? "Always on" : `${ALWAYS_ON_PROTECTIONS.length} vault rules`}
          badge={<Status label="On-chain" kind="success" />}
        >
          <p className="small muted">
            {hasSequencerFeed
              ? "Pause if the Base sequencer is down."
              : "Your agent cannot widen limits, divert proceeds, or withdraw."}
          </p>
        </MetricTile>
      </MetricTileGrid>

      {/* PRESETS: STRICT / STANDARD / RELAXED / CUSTOM */}
      <section className="card" aria-labelledby={`${idPrefix}-presets-heading`}>
        <div className="card-head">
          <div>
            <span className="eyebrow">PROTECTION PRESETS</span>
            <h2 id={`${idPrefix}-presets-heading`}>Choose how strict your vault checks trades</h2>
          </div>
          <div className="actions">
            <Status
              label={
                choice === "custom"
                  ? "Custom"
                  : PROTECTION_PRESETS.find((p) => p.id === choice)?.label ?? "Standard"
              }
              kind={choice === "custom" ? "info" : "success"}
            />
            {hasChanges && (
              <button
                type="button"
                className="btn btn-secondary btn-small"
                disabled={txBusy}
                onClick={onDiscardChanges}
              >
                Discard edits
              </button>
            )}
          </div>
        </div>
        <p className="ff-prot-section-note">Presets set how strict the price check is. Pick Custom to tune each token or pool rule yourself.</p>

        <div className="ff-prot-presets" role="radiogroup" aria-label="Protection presets">
          {PROTECTION_PRESETS.map((preset) => {
            const selected = choice === preset.id && !customExpanded;
            return (
              <button
                key={preset.id}
                type="button"
                role="radio"
                aria-checked={selected}
                className={`ff-prot-preset ${selected ? "is-selected" : ""}`}
                disabled={txBusy}
                onClick={() => onSelectPreset(preset.id)}
              >
                <div className="ff-prot-preset-head">
                  <span className="ff-prot-preset-title">{preset.label}</span>
                  {preset.id === "standard" && <Status label="Default" kind="success" />}
                  {preset.id === "relaxed" && <Status label="Our Farmhands pause" kind="warning" />}
                </div>
                <p className="ff-prot-preset-tagline">{preset.tagline}</p>
                <ul className="ff-prot-preset-specs">
                  <li>
                    Price check: up to {formatBpsPercent(preset.maxSpreadBps * 2)} below Chainlink ·{" "}
                    {formatBpsPercent(preset.maxSpreadBps)} per token
                  </li>
                  {guardActive && <li>Max slippage: {formatBpsPercent(preset.guard.maxSlippageBps)}</li>}
                  <li>Chainlink check: on</li>
                  {preset.id === "relaxed" && <li>Our hosted Farmhands, Weathervane and Trench Digger, hold at this setting. Your own agent is not affected.</li>}
                </ul>
              </button>
            );
          })}

          <button
            type="button"
            role="radio"
            aria-checked={choice === "custom" || customExpanded}
            className={`ff-prot-preset ${choice === "custom" || customExpanded ? "is-selected" : ""}`}
            disabled={txBusy}
            onClick={onSelectCustom}
          >
            <div className="ff-prot-preset-head">
              <span className="ff-prot-preset-title">Custom</span>
              {choice === "custom" && <Status label="Active" kind="info" />}
            </div>
            <p className="ff-prot-preset-tagline">
              Toggle Chainlink per token, set your own spread or max price age, or tune pool checks.
            </p>
            <ul className="ff-prot-preset-specs">
              <li>Per-token Chainlink on or off</li>
              {guardActive ? <li>Slippage 0.01% to 5%</li> : (
                <li>
                  Price check: up to {formatBpsPercent(MAX_TOKEN_SPREAD_BPS * 2)} below Chainlink ·{" "}
                  {formatBpsPercent(MAX_TOKEN_SPREAD_BPS)} per token
                </li>
              )}
              <li>Signed in one owner transaction</li>
            </ul>
          </button>
        </div>
      </section>

      {/* SECTION 1: PRICE CHECK (CHAINLINK) PER TOKEN */}
      <section className="card" aria-labelledby={`${idPrefix}-price-check-heading`}>
        <div className="card-head">
          <div>
            <span className="eyebrow">PRICE CHECK · CHAINLINK</span>
            <h2 id={`${idPrefix}-price-check-heading`}>Price check per token</h2>
          </div>
          <Status
            label={
              activeTokens.length === 0
                ? "No active tokens"
                : enabledChainlinkCount === activeTokens.length
                  ? "Chainlink on"
                  : `${enabledChainlinkCount} of ${activeTokens.length} on`
            }
            kind={enabledChainlinkCount === activeTokens.length && activeTokens.length > 0 ? "success" : "info"}
          />
        </div>

        <p className="ff-prot-section-note">
          The price check refuses trades that fill too far below the Chainlink price. It is on by default for each
          token. It is not a guarantee: a price feed can be stale. Your limits apply either way. The spread allowed on a
          pair is the sum of both tokens
          {pairSpreadBps !== undefined ? `, here up to ${formatBpsPercent(pairSpreadBps)} below Chainlink.` : "."}
        </p>

        {hasSequencerFeed && config.sequencerUptimeFeed && (
          <div className="ff-prot-sequencer" role="note" aria-label="Base sequencer protection">
            <div className="ff-prot-sequencer-copy">
              <Icon name="shield" />
              <span>Pause if the Base sequencer is down</span>
            </div>
            <div className="actions">
              <Status label="On by default" kind="success" />
              <AddressText config={config} address={config.sequencerUptimeFeed} />
            </div>
          </div>
        )}

        {activeTokens.length === 0 ? (
          <Notice>
            No tokens are allowed in this vault yet. Allow a token in Balances and Deposit before editing its Chainlink price check here.
          </Notice>
        ) : (
          <div className="ff-prot-token-list">
            {activeTokens.map((row) => {
              const spreadBps = parsePercentToBps(row.maxSpreadPct);
              const spreadLabel =
                spreadBps !== undefined ? formatBpsPercent(spreadBps) : `${row.maxSpreadPct}%`;
              const ageMinutesNum = Number(row.maxAgeMinutes);
              const ageLabel =
                Number.isFinite(ageMinutesNum) && ageMinutesNum > 0
                  ? formatAgeWindow(ageMinutesNum * 60)
                  : `${row.maxAgeMinutes} minutes`;
              const heartbeatMinutes = row.feedHeartbeatSeconds
                ? Math.round(row.feedHeartbeatSeconds / 60)
                : undefined;
              const shorterThanHeartbeat =
                heartbeatMinutes !== undefined &&
                Number.isFinite(ageMinutesNum) &&
                ageMinutesNum > 0 &&
                ageMinutesNum < heartbeatMinutes;
              const spreadErr = issueFor("token", "maxSpreadPct", row.address);
              const ageErr = issueFor("token", "maxAgeMinutes", row.address);
              const feedErr = issueFor("token", "feed", row.address);
              const keySlug = row.address.toLowerCase();

              return (
                <article
                  key={row.address}
                  className={`ff-prot-token-row ${row.chainlinkEnabled ? "" : "is-off"}`}
                  data-token-symbol={row.symbol}
                >
                  <div className="ff-prot-token-head">
                    <div className="ff-prot-token-id">
                      <TokenChip symbol={row.symbol} />
                      <span className="ff-prot-token-name">{row.name}</span>
                    </div>
                    {canOfferOracleOptOut(state.requireOracle) && <button
                      type="button"
                      role="switch"
                      aria-checked={row.chainlinkEnabled}
                      aria-label={`Chainlink price check for ${row.symbol}`}
                      className="ff-prot-switch"
                      disabled={txBusy}
                      onClick={() =>
                        onUpdateToken(row.address, {
                          chainlinkEnabled: !row.chainlinkEnabled,
                        })
                      }
                    >
                      <span className="ff-prot-switch-track" aria-hidden="true">
                        <span className="ff-prot-switch-thumb" />
                      </span>
                      <span>
                        Chainlink price check: {row.chainlinkEnabled ? "On" : "Off"}
                      </span>
                    </button>}
                  </div>

                  {row.chainlinkEnabled ? (
                    <>
                      <div className="ff-prot-rules-summary">
                        <p className="ff-prot-rule-line">
                          <strong>{row.symbol} adds up to {spreadLabel} to the price check.</strong>
                        </p>
                        <p className="ff-prot-rule-sub">
                          Refuse prices older than {ageLabel}.
                          {row.feedHeartbeatSeconds ? ` ${feedCadenceLine(row.feedHeartbeatSeconds)}` : ""}
                        </p>
                        <div className="ff-prot-feed-row">
                          <span>{row.feedDescription ?? "Chainlink USD price feed"}</span>
                          {row.feed && /^0x[0-9a-fA-F]{40}$/.test(row.feed) ? (
                            <AddressText config={config} address={row.feed as Address} />
                          ) : (
                            <span className="muted">Enter a feed address below</span>
                          )}
                        </div>
                      </div>

                      <div className="ff-prot-token-fields">
                        <label className="field">
                          <span>Spread for {row.symbol}</span>
                          <div className="ff-prot-unit-input">
                            <input
                              id={`${idPrefix}-spread-${keySlug}`}
                              inputMode="decimal"
                              value={row.maxSpreadPct}
                              disabled={txBusy}
                              aria-invalid={Boolean(spreadErr)}
                              aria-describedby={spreadErr ? `${idPrefix}-spread-err-${keySlug}` : undefined}
                              onChange={(e) =>
                                onUpdateToken(row.address, {
                                  maxSpreadPct: e.target.value,
                                })
                              }
                            />
                            <span className="ff-prot-unit-suffix">%</span>
                          </div>
                          <small>
                            0% to {formatBpsPercent(MAX_TOKEN_SPREAD_BPS)} for this token. A trade adds both tokens.
                          </small>
                          <FieldError id={`${idPrefix}-spread-err-${keySlug}`} message={spreadErr} />
                        </label>

                        <label className="field">
                          <span>Refuse prices older than · minutes</span>
                          <div className="ff-prot-unit-input">
                            <input
                              id={`${idPrefix}-age-${keySlug}`}
                              inputMode="numeric"
                              value={row.maxAgeMinutes}
                              disabled={txBusy}
                              aria-invalid={Boolean(ageErr)}
                              aria-describedby={ageErr ? `${idPrefix}-age-err-${keySlug}` : undefined}
                              onChange={(e) =>
                                onUpdateToken(row.address, {
                                  maxAgeMinutes: e.target.value,
                                })
                              }
                            />
                            <span className="ff-prot-unit-suffix">min</span>
                          </div>
                          <small>
                            {shorterThanHeartbeat
                              ? `Shorter than this feed's ${heartbeatMinutes}-minute update interval may reject swaps.`
                              : row.feedHeartbeatSeconds
                                ? feedCadenceLine(row.feedHeartbeatSeconds)
                                : "Whole minutes, at least 1."}
                          </small>
                          <FieldError id={`${idPrefix}-age-err-${keySlug}`} message={ageErr} />
                        </label>
                      </div>

                      {(!row.feed || feedErr) && (
                        <label className="field">
                          <span>Chainlink feed address · {row.symbol}</span>
                          <input
                            id={`${idPrefix}-feed-${keySlug}`}
                            value={row.feed}
                            placeholder="0x… Chainlink USD feed"
                            disabled={txBusy}
                            aria-invalid={Boolean(feedErr)}
                            aria-describedby={feedErr ? `${idPrefix}-feed-err-${keySlug}` : undefined}
                            onChange={(e) =>
                              onUpdateToken(row.address, {
                                feed: e.target.value,
                              })
                            }
                          />
                          <FieldError id={`${idPrefix}-feed-err-${keySlug}`} message={feedErr} />
                        </label>
                      )}
                    </>
                  ) : (
                    <div className="ff-prot-off-line">
                      <p className="ff-prot-rule-line">{offLine}</p>
                      <div className="ff-prot-feed-row">
                        <span>
                          {row.feed && /^0x[0-9a-fA-F]{40}$/.test(row.feed)
                            ? `Valuation feed · ${row.feedDescription ?? "Chainlink USD price feed"}`
                            : "Not priced · no Chainlink feed configured"}
                        </span>
                        {row.feed && /^0x[0-9a-fA-F]{40}$/.test(row.feed) && (
                          <AddressText config={config} address={row.feed as Address} />
                        )}
                      </div>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}

        {disallowedTokens.length > 0 && (
          <div className="ff-prot-token-list" data-testid="protections-disallowed-tokens">
            <p className="ff-prot-section-note">
              Not allowed in this vault yet. Protections only edits price checks for allowed tokens; allow a token from Balances and Deposit first.
            </p>
            {disallowedTokens.map((row) => (
              <article
                key={row.address}
                className="ff-prot-token-row"
                data-token-symbol={row.symbol}
                data-token-allowed="false"
              >
                <div className="ff-prot-token-head">
                  <div className="ff-prot-token-id">
                    <TokenChip symbol={row.symbol} />
                    <span className="ff-prot-token-name">{row.name}</span>
                  </div>
                  <Status label="Not allowed" kind="neutral" />
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      {/* SECTION 2: SWAP VENUE where the chain has no Uniswap route */}
      {!hasUniswap && (
        <section className="card" aria-labelledby={`${idPrefix}-venue-heading`} data-testid="swap-venue">
          <div className="card-head">
            <div>
              <span className="eyebrow">SWAP VENUE</span>
              <h2 id={`${idPrefix}-venue-heading`}>Demo swap, not a DEX</h2>
            </div>
            <Status label="Testnet" kind="neutral" />
          </div>
          <p className="ff-prot-section-note">
            {config.name} has no Uniswap pools. Trades fill from our demo swap contract&apos;s own inventory at{" "}
            {demoVenuePrice(venueSpreadBps)}. Your vault still checks every limit and the price check.
          </p>
        </section>
      )}

      {/* SECTION 2: MAX SLIPPAGE & POOL SAFETY (UNISWAP) */}
      {hasUniswap && (
      <section className="card" aria-labelledby={`${idPrefix}-pool-safety-heading`}>
        <div className="card-head">
          <div>
            <span className="eyebrow">UNISWAP POOL SAFETY</span>
            <h2 id={`${idPrefix}-pool-safety-heading`}>Max slippage and pool safety</h2>
          </div>
          {guardProbe.status === "active" && <Status label="Guarded adapter active" kind="success" />}
          {guardProbe.status === "coming" && <Status label={guardDeployed ? "Not turned on" : "Not deployed yet"} kind="neutral" />}
          {guardProbe.status === "loading" && <Status label="Checking…" kind="neutral" />}
          {guardProbe.status === "error" && <Status label="Check failed" kind="warning" />}
        </div>

        {guardProbe.status === "loading" && (
          <Notice>Checking whether your vault uses a guarded Uniswap adapter…</Notice>
        )}

        {guardProbe.status === "error" && (
          <Notice kind="warning">
            <p>Could not read pool safety settings: {guardProbe.message}</p>
            {onRetryGuardProbe && (
              <button
                type="button"
                className="btn btn-secondary btn-small"
                onClick={onRetryGuardProbe}
              >
                Check again
              </button>
            )}
          </Notice>
        )}

        {guardProbe.status === "coming" && (
          <div className="ff-prot-coming-box" data-testid="pool-safety-coming">
            <p>
              <strong>{guardDeployed ? "Pool safety checks: not turned on for this vault." : "Pool safety checks: not deployed yet."}</strong>
            </p>
            <p className="ff-prot-rule-sub">
              {guardDeployed
                ? `${guardProbe.plainAdapterLabel ? `Your vault currently uses ${guardProbe.plainAdapterLabel}. ` : ""}The guarded Uniswap adapter is deployed on ${config.name}, but this vault has not turned it on. Until it does and its permissions use it, your Farmhand keeps each trade within its signed slippage limit below a fresh pool quote.`
                : "Until they are, your Farmhand keeps each trade within its signed slippage limit below a fresh pool quote."}
            </p>
            <p className="ff-prot-rule-sub">
              {guardDeployed
                ? "The guard applies only to trades through the guarded Uniswap adapter. It checks the pool's live price against its own recent average, and against Chainlink when that check is on, with max slippage from 0.01% to 5% and a 0.5% default. It works with the Chainlink check off."
                : "Once deployed, every swap also checks the pool's live price against its recent average and against Chainlink, with max slippage from 0.01% to 5%."}
            </p>
            <div className="actions">
              {config.guardedAdapters.length > 0 && (
                <Link className="text-link small" href={vaultHref("/adapters", state.address)}>
                  Turn on the guarded adapter in Adapters →
                </Link>
              )}
              <Link className="text-link small" href={vaultHref("/permissions", state.address)}>
                Set Farmhand slippage limit in Hire →
              </Link>
            </div>
          </div>
        )}

        {guardProbe.status === "active" && (
          <>
            <p className="ff-prot-section-note">
              Applies only to trades through the guarded Uniswap adapter, <AddressText config={config} address={guardProbe.adapter} />. Before each of those trades it checks the pool&apos;s live price against its recent average, and against Chainlink when that check is on, so a trade right after someone pushes the pool price is blocked on-chain. These are extra layers on top of your permission limits. They work with the Chainlink check off.
            </p>

            {/* MAX SLIPPAGE HERO CONTROL */}
            <div className="ff-prot-slippage-hero">
              <div className="ff-prot-slippage-copy">
                <h3>Max slippage</h3>
                <p className="ff-prot-rule-line">
                  Never receive more than <strong>{slippageSummaryLabel}</strong> below the pool&apos;s recent average price.
                </p>
                <p className="ff-prot-rule-sub">
                  Default is 0.5%, max is 5%. Enforced on-chain whether Chainlink is on or off.
                </p>
                <div className="ff-prot-chip-row" role="group" aria-label="Max slippage quick choices">
                  {SLIPPAGE_QUICK_PICKS.map((pct) => {
                    const active = draft.guard.maxSlippagePct.trim() === pct;
                    return (
                      <button
                        key={pct}
                        type="button"
                        className={`ff-prot-chip ${active ? "is-active" : ""}`}
                        disabled={txBusy}
                        onClick={() => onUpdateGuard({ maxSlippagePct: pct })}
                      >
                        {pct}%
                      </button>
                    );
                  })}
                </div>
              </div>

              <label className="field">
                <span>Max slippage · 0.01% to 5%</span>
                <div className="ff-prot-unit-input">
                  <input
                    id={`${idPrefix}-max-slippage`}
                    inputMode="decimal"
                    value={draft.guard.maxSlippagePct}
                    disabled={txBusy}
                    aria-invalid={Boolean(issueFor("guard", "maxSlippagePct"))}
                    aria-describedby={
                      issueFor("guard", "maxSlippagePct") ? `${idPrefix}-max-slippage-err` : undefined
                    }
                    onChange={(e) => onUpdateGuard({ maxSlippagePct: e.target.value })}
                  />
                  <span className="ff-prot-unit-suffix">%</span>
                </div>
                <small>Always enforced by the guarded adapter.</small>
                <FieldError
                  id={`${idPrefix}-max-slippage-err`}
                  message={issueFor("guard", "maxSlippagePct")}
                />
              </label>
            </div>

            {/* POOL MANIPULATION CHECKS */}
            <div className="ff-prot-guard-grid">
              <article className="ff-prot-guard-card">
                <div className="ff-prot-guard-card-head">
                  <div>
                    <h3>Pool manipulation guard</h3>
                    <p className="ff-prot-rule-sub">Checks the pool&apos;s price against its recent average</p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={draft.guard.twapCheckEnabled}
                    aria-label="Check pool live price against recent average"
                    className="ff-prot-switch"
                    disabled={txBusy}
                    onClick={() =>
                      onUpdateGuard({ twapCheckEnabled: !draft.guard.twapCheckEnabled })
                    }
                  >
                    <span className="ff-prot-switch-track" aria-hidden="true">
                      <span className="ff-prot-switch-thumb" />
                    </span>
                    <span>{draft.guard.twapCheckEnabled ? "On" : "Off"}</span>
                  </button>
                </div>
                <p className="ff-prot-rule-sub">
                  {draft.guard.twapCheckEnabled
                    ? `Blocks trades if the pool's live price moves more than ${twapDevLabel} away from its ${draft.guard.twapWindowMinutes}-minute average.`
                    : "Pool manipulation guard is off. Your max slippage limit still applies against the recent average."}
                </p>
                <div className="ff-prot-token-fields">
                  <label className="field">
                    <span>Max gap · 0.1% to 10%</span>
                    <div className="ff-prot-unit-input">
                      <input
                        id={`${idPrefix}-twap-dev`}
                        inputMode="decimal"
                        value={draft.guard.maxSpotTwapDeviationPct}
                        disabled={txBusy}
                        aria-invalid={Boolean(issueFor("guard", "maxSpotTwapDeviationPct"))}
                        onChange={(e) =>
                          onUpdateGuard({ maxSpotTwapDeviationPct: e.target.value })
                        }
                      />
                      <span className="ff-prot-unit-suffix">%</span>
                    </div>
                    <FieldError
                      id={`${idPrefix}-twap-dev-err`}
                      message={issueFor("guard", "maxSpotTwapDeviationPct")}
                    />
                  </label>
                  <label className="field">
                    <span>Window · 2 to 60 min</span>
                    <div className="ff-prot-unit-input">
                      <input
                        id={`${idPrefix}-twap-window`}
                        inputMode="numeric"
                        value={draft.guard.twapWindowMinutes}
                        disabled={txBusy}
                        aria-invalid={Boolean(issueFor("guard", "twapWindowMinutes"))}
                        onChange={(e) => onUpdateGuard({ twapWindowMinutes: e.target.value })}
                      />
                      <span className="ff-prot-unit-suffix">min</span>
                    </div>
                    <FieldError
                      id={`${idPrefix}-twap-window-err`}
                      message={issueFor("guard", "twapWindowMinutes")}
                    />
                  </label>
                </div>
              </article>

              <article className="ff-prot-guard-card">
                <div className="ff-prot-guard-card-head">
                  <h3>Pool live price vs Chainlink</h3>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={draft.guard.oracleCheckEnabled}
                    aria-label="Check pool live price against Chainlink"
                    className="ff-prot-switch"
                    disabled={txBusy}
                    onClick={() =>
                      onUpdateGuard({ oracleCheckEnabled: !draft.guard.oracleCheckEnabled })
                    }
                  >
                    <span className="ff-prot-switch-track" aria-hidden="true">
                      <span className="ff-prot-switch-thumb" />
                    </span>
                    <span>{draft.guard.oracleCheckEnabled ? "On" : "Off"}</span>
                  </button>
                </div>
                <p className="ff-prot-rule-sub">
                  {draft.guard.oracleCheckEnabled
                    ? `Blocks trades if the pool's live price moves more than ${oracleDevLabel} away from Chainlink. Skipped on tokens with Chainlink turned off.`
                    : "Pool vs Chainlink check is off. Your vault's own Chainlink check and slippage limit still run."}
                </p>
                <label className="field">
                  <span>Max gap · 0.1% to 20%</span>
                  <div className="ff-prot-unit-input">
                    <input
                      id={`${idPrefix}-oracle-dev`}
                      inputMode="decimal"
                      value={draft.guard.maxSpotOracleDeviationPct}
                      disabled={txBusy}
                      aria-invalid={Boolean(issueFor("guard", "maxSpotOracleDeviationPct"))}
                      onChange={(e) =>
                        onUpdateGuard({ maxSpotOracleDeviationPct: e.target.value })
                      }
                    />
                    <span className="ff-prot-unit-suffix">%</span>
                  </div>
                  <small>
                    Allowed range: {formatBpsPercent(GUARD_BOUNDS.maxSpotOracleDeviationBps.min)} to{" "}
                    {formatBpsPercent(GUARD_BOUNDS.maxSpotOracleDeviationBps.max)}.
                  </small>
                  <FieldError
                    id={`${idPrefix}-oracle-dev-err`}
                    message={issueFor("guard", "maxSpotOracleDeviationPct")}
                  />
                </label>

                {!guardProbe.settings.isDefault && (
                  <div className="actions">
                    <button
                      type="button"
                      className="btn btn-secondary btn-small"
                      disabled={txBusy}
                      onClick={onResetGuardToDefaults}
                    >
                      Reset pool checks to adapter defaults
                    </button>
                  </div>
                )}
              </article>
            </div>
          </>
        )}
      </section>
      )}

      {/* SECTION 3: ALWAYS ON, NOT EDITABLE */}
      <section className="card" aria-labelledby={`${idPrefix}-always-on-heading`}>
        <div className="card-head">
          <div>
            <span className="eyebrow">ALWAYS ON · VAULT CONTRACT RULES</span>
            <h2 id={`${idPrefix}-always-on-heading`}>Always on, not editable</h2>
          </div>
          <Status label="Enforced by contract" kind="success" />
        </div>
        <p className="ff-prot-section-note">
          These five rules live inside your vault contract. No agent, preset, or setting can turn them off.
        </p>
        <ul className="ff-prot-invariants">
          {ALWAYS_ON_PROTECTIONS.map((line) => (
            <li key={line}>
              <Icon name="shield" />
              <span>{line}</span>
            </li>
          ))}
        </ul>
      </section>

      {/* SECTION 4: REVIEW, SIMULATE, AND SIGN ONE OWNER TX */}
      <section className="card ff-prot-review" aria-labelledby={`${idPrefix}-review-heading`}>
        <div className="card-head">
          <div>
            <span className="eyebrow">SAVE ON-CHAIN · ONE OWNER TRANSACTION</span>
            <h2 id={`${idPrefix}-review-heading`}>Review and sign changes</h2>
          </div>
          <Status
            label={
              !hasChanges
                ? "Up to date"
                : issues.length > 0
                  ? "Fix inputs"
                  : simulationFreshOk
                    ? "Simulated"
                    : "Unsaved changes"
            }
            kind={
              !hasChanges
                ? "success"
                : issues.length > 0
                  ? "danger"
                  : simulationFreshOk
                    ? "success"
                    : "warning"
            }
          />
        </div>

        <PoliteStatus>
          {simulation.status === "running"
            ? "Simulating exact protection update on-chain."
            : simulationFreshOk
              ? "Simulation succeeded. Ready for your wallet signature."
              : simulationFreshFailed
                ? `Simulation reverted: ${simulation.error}`
                : ""}
        </PoliteStatus>

        {ownerNoteSlot}

        {issues.length > 0 && (
          <Notice kind="danger">
            <strong>Fix these before reviewing:</strong>
            <ul>
              {issues.map((issue, idx) => (
                <li key={`${issue.scope}-${issue.field}-${idx}`}>{issue.message}</li>
              ))}
            </ul>
          </Notice>
        )}

        {!hasChanges && issues.length === 0 && (
          <p className="ff-prot-section-note">
            Every protection setting above matches your vault on-chain. Pick a preset or edit any setting to prepare an update.
          </p>
        )}

        {hasChanges && plan && issues.length === 0 && (
          <>
            {hostedLimitExceededSymbols.length > 0 && (
              <Notice kind="warning">
                <strong>Hosted Farmhand limit warning:</strong>{" "}
                {hostedLimitExceededSymbols.join(", ")} has a Chainlink spread above 1% or max price age above the default. Default hosted Farmhands hold while Chainlink is on above those limits; lower to Standard{canOfferOracleOptOut(state.requireOracle) ? " or turn Chainlink off" : ""} if you want hosted Farmhands to trade.
              </Notice>
            )}

            <div className="ff-prot-review-actions">
              <button
                type="button"
                className="game-btn game-btn-wood"
                disabled={txBusy || simulation.status === "running" || !ownerActions}
                onClick={onSimulate}
              >
                <Icon name="shield" />{" "}
                {simulation.status === "running"
                  ? "Simulating on-chain…"
                  : simulationFreshOk
                    ? "Re-run simulation"
                    : "Review and simulate"}
              </button>
              {ownerBlockedReason && !ownerActions && (
                <small className="muted">{ownerBlockedReason}</small>
              )}
            </div>

            {simulationFreshOk && (
              <Notice kind="success">
                Simulation of the exact transaction succeeded on {config.name}.
              </Notice>
            )}

            {simulationFreshFailed && (
              <Notice kind="danger">Simulation reverted: {simulation.error}</Notice>
            )}

            {!decodedMatches && (
              <Notice kind="danger">
                The encoded transaction did not match the reviewed settings. Signing is blocked.
              </Notice>
            )}

            <WalletPreview
              variant="card"
              whatThisDoes={plan.whatThisDoes}
              targetAddress={plan.to}
              targetLabel={plan.targetLabel}
              fundsMovedSummary="None"
              estimatedFeeLabel={estimatedFee}
              chainName={config.name}
              cancelled={walletCancelled}
            />

            <details className="game-fine-print">
              <summary>Read the fine print · exact decoded call</summary>
              <div className="game-fine-print-body stack">
                <Kv
                  rows={[
                    ["Target contract", <AddressText key="to" config={config} address={plan.to} full />],
                    ["Vault", <AddressText key="vault" config={config} address={state.address} full />],
                    ...plan.decodedRows.map(([label, value], i): [string, React.ReactNode] => [
                      label,
                      <span key={`${label}-${i}`}>{value}</span>,
                    ]),
                  ]}
                />
                <div className="actions">
                  <button
                    type="button"
                    className="btn btn-secondary btn-small"
                    onClick={async () => {
                      if (!navigator.clipboard?.writeText) return;
                      try {
                        await navigator.clipboard.writeText(plan.data);
                        setCopiedCalldata(true);
                        setTimeout(() => setCopiedCalldata(false), 1500);
                      } catch {
                        // Clipboard permission denied or unavailable; do not claim copied.
                      }
                    }}
                  >
                    <Icon name={copiedCalldata ? "check" : "copy"} />{" "}
                    {copiedCalldata ? "Calldata copied" : "Copy calldata"}
                  </button>
                  <span className="mono small muted">{(plan.data.length - 2) / 2} bytes</span>
                </div>
                <pre className="ff-raw" tabIndex={0} role="region" aria-label="Exact protection calldata">
                  {plan.data}
                </pre>
              </div>
            </details>

            {protectionReview && protectionReview.code !== "no-impact" && (
              <Notice kind="warning">
                {TOKEN_PROTECTION_REVIEW_TEXT[protectionReview.code]}
                {protectionReview.code === "grants-will-be-invalidated" && (
                  <label>
                    <input type="checkbox" checked={invalidationAcknowledged ?? false}
                      onChange={(event) => onAcknowledgeInvalidation?.(event.target.checked)} />
                    I acknowledge cancellation of {protectionReview.grantIds.map((id) => `#${id}`).join(", ")}.
                  </label>
                )}
              </Notice>
            )}
            <div className="ff-prot-review-actions">
              <button
                type="button"
                className="game-btn game-btn-gold"
                disabled={!canSign || !simulationFreshOk || !decodedMatches || txBusy}
                onClick={onSign}
              >
                <Icon name="permit" /> Sign protection update
              </button>
              {!simulationFreshOk && ownerActions && (
                <small className="muted">Run simulation first so every field is checked on-chain.</small>
              )}
            </div>
          </>
        )}

        {!walletCancelled && <TxStatus config={config} state={txState} />}
      </section>
    </div>
  );
}

/**
 * Stateful live container for the vault's Protections tab.
 * Probes guarded Uniswap adapter settings on-chain, simulates the exact owner tx via client.call,
 * verifies decoded calldata equality, and submits one owner transaction.
 */
export function VaultProtectionsPanel({
  scope,
  state,
  guardProbeOverride,
}: {
  scope: VaultScope;
  state: VaultState;
  guardProbeOverride?: GuardProbeState;
}) {
  const client = usePublicClient({ chainId: scope.config.id });
  const venueSpread = useDemoVenueSpreads(scope.config);
  const oracleSwapAdapters = scope.config.adapters.filter((adapter) => adapter.kind === "oracle-swap");
  const venueAdapter =
    oracleSwapAdapters.find((adapter) =>
      state.adapters.some((entry) => entry.enabled && entry.address.toLowerCase() === adapter.address.toLowerCase()),
    ) ?? oracleSwapAdapters[0];
  const venueSpreadBps = venueAdapter ? venueSpread(venueAdapter.address) : undefined;
  const wagmi = useConfig();
  const queryClient = useQueryClient();
  const tx = useTx();

  const adapterSignature = state.adapters
    .map((a) => `${a.address.toLowerCase()}:${a.enabled ? "1" : "0"}`)
    .sort()
    .join(",");

  const guardQuery = useQuery({
    queryKey: ["vault-guard-settings", scope.config.id, state.address.toLowerCase(), adapterSignature],
    enabled: Boolean(client && !guardProbeOverride),
    staleTime: 30_000,
    retry: false,
    queryFn: async () => {
      if (!client) throw new Error("Network client is not ready.");
      return probeVaultGuardSettings(client, scope.config, state);
    },
  });

  const guardProbe: GuardProbeState = useMemo(() => {
    if (guardProbeOverride) return guardProbeOverride;
    if (guardQuery.isPending) return { status: "loading" };
    if (guardQuery.isError) {
      return {
        status: "error",
        message: guardQuery.error instanceof Error ? guardQuery.error.message : "Could not check pool safety.",
      };
    }
    return guardQuery.data ?? { status: "loading" };
  }, [guardProbeOverride, guardQuery.data, guardQuery.error, guardQuery.isError, guardQuery.isPending]);

  const baseDraft = useMemo(
    () => createProtectionsDraft(scope.config, state, guardProbe),
    [guardProbe, scope.config, state],
  );
  const [editedDraft, setEditedDraft] = useState<ProtectionsDraft | null>(null);
  const [customExpanded, setCustomExpanded] = useState(false);
  const [simulation, setSimulation] = useState<ProtectionsSimulationState>({ status: "idle" });
  const [feeEstimate, setFeeEstimate] = useState<{ key: string; label?: string }>();
  const [invalidationAck, setInvalidationAck] = useState<string>();
  const [cancelledPlanKey, setCancelledPlanKey] = useState<string | null>(null);

  const draft = editedDraft ?? baseDraft;
  const choice = useMemo(
    () => detectProtectionChoice(draft, guardProbe.status === "active"),
    [draft, guardProbe.status],
  );

  const built = useMemo(
    () =>
      buildProtectionsPlan({
        config: scope.config,
        state,
        guardProbe,
        draft,
      }),
    [draft, guardProbe, scope.config, state],
  );

  const decoded = useMemo(
    () => (built.plan ? decodeProtectionsTransaction(built.plan, state.address) : undefined),
    [built.plan, state.address],
  );
  const decodedMatches = Boolean(decoded?.matchesReview);
  const planKey = built.plan ? `${built.plan.to.toLowerCase()}:${built.plan.data}` : "";
  const needsProtectionReview = Boolean(built.plan?.changedTokens.length);
  const protection = useQuery({
    queryKey: ["token-protection-review", scope.config.id, state.address, planKey, state.nextGrantId.toString()],
    enabled: Boolean(client && built.plan && needsProtectionReview),
    retry: false,
    queryFn: () => reviewTokenProtection(client!, state.address, built.plan!.data),
  });
  const protectionReview = needsProtectionReview ? protection.data : { code: "no-impact" } as const;
  const protectionApproved = Boolean(protectionReview && protectionReviewAllowsSigning(protectionReview, invalidationAck));
  const estimatedFee = feeEstimate?.key === planKey ? feeEstimate.label : undefined;
  const walletCancelled = cancelledPlanKey !== null && cancelledPlanKey === planKey;

  const updateDraft = useCallback(
    (updater: (prev: ProtectionsDraft) => ProtectionsDraft) => {
      setEditedDraft((prev) => updater(prev ?? baseDraft));
      setSimulation({ status: "idle" });
      setCancelledPlanKey(null);
    },
    [baseDraft],
  );

  const handleSelectPreset = useCallback(
    (presetId: ProtectionPresetId) => {
      setCustomExpanded(false);
      updateDraft((prev) => applyProtectionPreset(prev, presetId));
    },
    [updateDraft],
  );

  const handleSelectCustom = useCallback(() => {
    setCustomExpanded(true);
    setEditedDraft((prev) => prev ?? baseDraft);
  }, [baseDraft]);

  const handleUpdateToken = useCallback(
    (address: Address, patch: Partial<TokenProtectionDraft>) => {
      updateDraft((prev) => ({
        ...prev,
        tokens: prev.tokens.map((row) =>
          row.address.toLowerCase() === address.toLowerCase() && row.onChainAllowed
            ? { ...row, ...patch, allowed: row.onChainAllowed }
            : row,
        ),
      }));
    },
    [updateDraft],
  );

  const handleUpdateGuard = useCallback(
    (patch: Partial<ProtectionsDraft["guard"]>) => {
      updateDraft((prev) => ({
        ...prev,
        resetGuardToDefaults: false,
        guard: { ...prev.guard, ...patch },
      }));
    },
    [updateDraft],
  );

  const handleResetGuardToDefaults = useCallback(() => {
    updateDraft((prev) => ({
      ...prev,
      resetGuardToDefaults: true,
    }));
  }, [updateDraft]);

  const handleDiscardChanges = useCallback(() => {
    setEditedDraft(null);
    setCustomExpanded(false);
    setSimulation({ status: "idle" });
    setCancelledPlanKey(null);
    tx.reset();
  }, [tx]);

  const handleSimulate = useCallback(async () => {
    if (!built.plan || !client || !scope.account) return;
    const key = `${built.plan.to.toLowerCase()}:${built.plan.data}`;
    setSimulation({ status: "running" });
    setCancelledPlanKey(null);
    try {
      await client.call({
        account: scope.account,
        to: built.plan.to,
        data: built.plan.data,
      });
      setSimulation({ status: "ok", dataKey: key });
      const fee = await estimateNetworkFee(
        client,
        { account: scope.account, to: built.plan.to, data: built.plan.data },
        scope.config.chain.nativeCurrency,
      );
      setFeeEstimate({ key, label: fee?.label });
    } catch (error) {
      setSimulation({
        status: "failed",
        dataKey: key,
        error: describeRevert(error),
      });
    }
  }, [built.plan, client, scope.account, scope.config.chain.nativeCurrency]);

  const handleSign = useCallback(async () => {
    if (
      !built.plan ||
      !client ||
      !protectionApproved ||
      !scope.ownerActions ||
      !scope.account ||
      !decodedMatches ||
      simulation.status !== "ok" ||
      simulation.dataKey !== planKey
    ) {
      return;
    }
    setCancelledPlanKey(null);
    const activePlan = built.plan;
    const outcome = await tx.run(scope.config.id, async () => {
      try {
        if (activePlan.changedTokens.length) {
          const latest = await reviewTokenProtection(client, state.address, activePlan.data);
          if (!protectionReviewAllowsSigning(latest, invalidationAck)) {
            await protection.refetch();
            throw new Error(latest.code === "no-impact" ? "Review the protection update again." : TOKEN_PROTECTION_REVIEW_TEXT[latest.code]);
          }
        }
        return await sendTransaction(wagmi, {
          account: scope.account,
          chainId: scope.config.id,
          to: activePlan.to,
          data: activePlan.data,
        });
      } catch (error) {
        if (isWalletRejection(error)) {
          setCancelledPlanKey(planKey);
        }
        throw error;
      }
    });
    if (outcome.kind === "confirmed") {
      setEditedDraft(null);
      setCustomExpanded(false);
      setSimulation({ status: "idle" });
      await queryClient.invalidateQueries({ queryKey: ["vault-state"] });
      await queryClient.invalidateQueries({ queryKey: ["vault-guard-settings"] });
    }
  }, [
    built.plan,
    client,
    invalidationAck,
    protection,
    protectionApproved,
    state.address,
    decodedMatches,
    planKey,
    queryClient,
    scope.account,
    scope.config.id,
    scope.ownerActions,
    simulation,
    tx,
    wagmi,
  ]);

  const ownerBlockedReason = !scope.ownerActions
    ? "Connect the vault owner wallet on this network to simulate and sign changes."
    : undefined;

  return (
    <VaultProtectionsView
      venueSpreadBps={venueSpreadBps}
      config={scope.config}
      state={state}
      guardProbe={guardProbe}
      draft={draft}
      choice={choice}
      customExpanded={customExpanded}
      hasChanges={built.hasChanges}
      issues={built.issues}
      plan={built.plan}
      decodedMatches={decodedMatches}
      simulation={simulation}
      estimatedFee={estimatedFee}
      canSign={scope.ownerActions && protectionApproved}
      protectionReview={protectionReview}
      invalidationAcknowledged={protectionReview?.code === "grants-will-be-invalidated" &&
        protectionReview.acknowledgment === invalidationAck}
      onAcknowledgeInvalidation={(checked) => setInvalidationAck(
        checked && protectionReview?.code === "grants-will-be-invalidated" ? protectionReview.acknowledgment : undefined,
      )}
      ownerActions={scope.ownerActions}
      ownerBlockedReason={ownerBlockedReason}
      txState={tx.state}
      txBusy={tx.busy}
      walletCancelled={walletCancelled}
      onSelectPreset={handleSelectPreset}
      onSelectCustom={handleSelectCustom}
      onUpdateToken={handleUpdateToken}
      onUpdateGuard={handleUpdateGuard}
      onResetGuardToDefaults={handleResetGuardToDefaults}
      onDiscardChanges={handleDiscardChanges}
      onRetryGuardProbe={() => void guardQuery.refetch()}
      onSimulate={() => void handleSimulate()}
      onSign={() => void handleSign()}
      ownerNoteSlot={<OwnerActionNote scope={scope} />}
    />
  );
}
