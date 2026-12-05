"use client";

import { GRANT_INVALIDATED_TEXT } from "@/lib/vaultSafety";

import Link from "next/link";
import { useMemo } from "react";
import type { Address } from "viem";
import { Icon } from "@/components/icons";
import {
  formatExplorerTxUrl,
  formatTokenRaw,
  formatUtcCompact,
  formatUtcDateTime,
  formatUtcTime,
} from "@/components/money/format";
import {
  catalogDisplayName,
  isHostedSettingsUnverified,
  renderCatalogReason,
  renderHostedSettingsLine,
  renderPlanCatalogLine,
} from "@/components/plan/catalogAdapter";
import { ProofPill } from "@/components/plan/ProofPill";
import { EmptyState, Notice, Status, type StatusKind } from "@/components/ui";
import { ReadError, Skeleton } from "@/components/VaultGate";
import { WithheldDetailsNotice } from "@/components/WithheldDetailsNotice";
import type { ChainConfig } from "@/config/chains";
import { detailsAccess, isWithheld } from "@/lib/auth/gated";
import { sessionMatchesPayload, type WalletSessionState } from "@/lib/auth/session";
import { shortAddress } from "@/lib/format";
import type { GroupedActivityItem } from "@/lib/indexer/activity";
import type { HeartbeatReport } from "@/lib/indexer/heartbeat";
import {
  filterActivityByPermit,
  isVerifiedReasonedV2,
  reportRecordKey,
} from "./vaultAdapters";

export type ActivityFeedStatus =
  | "loading"
  | "ready"
  | "not-available"
  | "not-configured"
  | "unknown-vault"
  | "error";

export interface ActivityTokenMeta {
  address: string;
  symbol: string;
  decimals?: number;
}

export interface VaultActivityFeedProps {
  items: readonly GroupedActivityItem[];
  status: ActivityFeedStatus;
  unavailableMessage?: string;
  errorMessage?: string;
  retrying?: boolean;
  onRetry?: () => void;
  config: ChainConfig;
  tokens?: readonly ActivityTokenMeta[];
  /** Browser-verified proofs keyed by reportRecordKey. Unverified payloads are never decoded. */
  verifiedReports?: ReadonlyMap<string, HeartbeatReport>;
  expectedSettingsHash?: string | null;
  signerLabel?: string;
  /** Grant ids belonging to the vault's currently active plan, used to distinguish archived prior-plan checks. */
  activePlanGrantIds?: ReadonlySet<string>;
  /** Kind of the vault's currently active plan, used to explain transitions after switching plans. */
  currentPlanKind?: "hosted" | "byo" | null;
  permit?: bigint;
  clearPermitHref?: string;
  nextCursor?: string | null;
  loadingMore?: boolean;
  loadMoreError?: string;
  onLoadMore?: () => void;
  compact?: boolean;
  maxItems?: number;
  onOpenFullActivity?: () => void;
  fullActivityHref?: string;
  /** Wallet sign-in session state for rendering withheld private details placeholders. */
  walletSession?: WalletSessionState;
  /** Owner wallet address when activity reports came from an authenticated include-mode read. */
  payloadSessionAddress?: Address | null;
  /** Opens the Wallet Sign-In prompt when withheld details require owner sign-in. */
  onSignIn?: () => void;
}

function buildTokenLookup(
  config: ChainConfig,
  tokens?: readonly ActivityTokenMeta[],
): Map<string, ActivityTokenMeta> {
  const map = new Map<string, ActivityTokenMeta>();
  for (const token of config.tokens) {
    map.set(token.address.toLowerCase(), {
      address: token.address,
      symbol: token.symbol,
      decimals: token.decimals,
    });
  }
  if (tokens) {
    for (const token of tokens) {
      map.set(token.address.toLowerCase(), token);
    }
  }
  return map;
}

function formatActivityAmount(
  raw: string,
  tokenAddress: string,
  lookup: Map<string, ActivityTokenMeta>,
): string {
  const meta = lookup.get(tokenAddress.toLowerCase());
  if (meta?.decimals !== undefined) {
    return formatTokenRaw(raw, meta.decimals, meta.symbol);
  }
  if (meta?.symbol) {
    return `${raw} raw ${meta.symbol}`;
  }
  return `${raw} raw ${shortAddress(tokenAddress)}`;
}

function TxLink({
  config,
  txHash,
}: {
  config: ChainConfig;
  txHash: string;
}) {
  const href = formatExplorerTxUrl(config.chain.blockExplorers?.default.url, txHash);
  if (!href) return <span className="mono">{shortAddress(txHash)}</span>;
  return (
    <a className="text-link mono" href={href} target="_blank" rel="noreferrer">
      {shortAddress(txHash)} ↗
    </a>
  );
}

interface PriorPlanContext {
  isPriorPlan: boolean;
  switchedToKind: "hosted" | "byo" | null;
  switchedToLabel: string | null;
}

/**
 * Determines whether a checks or trade entry belongs to a superseded prior plan (for example,
 * house Farmhand checks recorded before the owner switched to their own agent) using the
 * chronological activity list and optional active-plan metadata. Never fabricates proof verification.
 */
function buildPriorPlanLookup(
  items: readonly GroupedActivityItem[],
  activePlanGrantIds?: ReadonlySet<string>,
  currentPlanKind?: "hosted" | "byo" | null,
): Map<string, PriorPlanContext> {
  const map = new Map<string, PriorPlanContext>();
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item.kind !== "checks" && item.kind !== "trade") continue;
    if (activePlanGrantIds && activePlanGrantIds.size > 0 && activePlanGrantIds.has(item.grantId)) {
      map.set(item.id, { isPriorPlan: false, switchedToKind: null, switchedToLabel: null });
      continue;
    }

    // Items are ordered newest-first, so the closest newer hire sits at the largest index < i.
    let nextHire: Extract<GroupedActivityItem, { kind: "hire" }> | null = null;
    for (let j = i - 1; j >= 0; j -= 1) {
      const candidate = items[j];
      if (candidate.kind === "hire" && !candidate.grants.includes(item.grantId)) {
        nextHire = candidate;
        break;
      }
    }

    if (nextHire) {
      map.set(item.id, {
        isPriorPlan: true,
        switchedToKind: nextHire.planKind,
        switchedToLabel:
          nextHire.planKind === "byo"
            ? "your own agent"
            : catalogDisplayName(nextHire.farmhand, nextHire.planKind, nextHire.settingsStatus),
      });
    } else if (activePlanGrantIds && activePlanGrantIds.size > 0 && !activePlanGrantIds.has(item.grantId)) {
      map.set(item.id, {
        isPriorPlan: true,
        switchedToKind: currentPlanKind ?? null,
        switchedToLabel: currentPlanKind === "byo" ? "your own agent" : null,
      });
    }
  }
  return map;
}

function formatPriorChecksHeadline(count: string, prior: PriorPlanContext): string {
  const times = count === "1" ? "1 time" : `${count} times`;
  if (prior.switchedToKind === "byo") {
    return `Checked ${times}, then you switched to your own agent.`;
  }
  if (prior.switchedToKind === "hosted" && prior.switchedToLabel) {
    return `Checked ${times}, then you switched to ${prior.switchedToLabel}.`;
  }
  return `Checked ${times} under a previous plan.`;
}

function ActivityRow({
  item,
  config,
  lookup,
  verifiedReports,
  expectedSettingsHash,
  signerLabel,
  priorPlan,
  walletSession,
  payloadSessionAddress,
  onSignIn,
}: {
  item: GroupedActivityItem;
  config: ChainConfig;
  lookup: Map<string, ActivityTokenMeta>;
  verifiedReports?: ReadonlyMap<string, HeartbeatReport>;
  expectedSettingsHash?: string | null;
  signerLabel: string;
  priorPlan?: PriorPlanContext;
  walletSession?: WalletSessionState;
  payloadSessionAddress?: Address | null;
  onSignIn?: () => void;
}) {
  const sessionAllowed = sessionMatchesPayload(payloadSessionAddress, walletSession);

  switch (item.kind) {
    case "checks": {
      const checked = sessionAllowed ? verifiedReports?.get(reportRecordKey(item.latest)) : undefined;
      const checkProof = checked?.result ?? null;
      const verifiedPayload =
        checked && isVerifiedReasonedV2(checked.result) ? checked.result.payload.value : null;
      // Present the signed withheld notice ONLY when the browser verifier confirmed the signature and returned "withheld".
      const checkWithheld =
        !verifiedPayload && checkProof?.status === "failed" && checkProof.failureCode === "withheld";
      const checkFailedVerification =
        !verifiedPayload && checkProof?.status === "failed" && checkProof.failureCode !== "withheld";
      const checkRawWithheldUnverified =
        !verifiedPayload && !checkWithheld && isWithheld(item.latest);
      const checkAccess = checkWithheld
        ? walletSession
          ? detailsAccess(true, walletSession)
          : "sign-in"
        : "visible";
      const verifiedReason =
        verifiedPayload && verifiedPayload.reasons.length > 0
          ? renderCatalogReason(verifiedPayload.reasons[0], verifiedPayload.strategy.name)
          : null;
      const verifiedNotes = verifiedPayload
        ? verifiedPayload.reasons.slice(1).map((reason) => renderCatalogReason(reason, verifiedPayload.strategy.name))
        : [];
      const countText = item.count === "1" ? "1 check" : `${item.count} checks`;
      const rangeText =
        item.from === item.to
          ? formatUtcDateTime(item.to)
          : `${formatUtcCompact(item.from)} to ${formatUtcTime(item.to)}`;
      const isPriorUnverified = Boolean(priorPlan?.isPriorPlan && !verifiedPayload);
      const fallbackHeadline =
        priorPlan?.isPriorPlan
          ? formatPriorChecksHeadline(item.count, priorPlan)
          : item.state
            ? `${countText} · ${item.state}`
            : `${countText} recorded`;

      return (
        <li className="vault-feed-item" data-activity-kind="checks">
          <div className="vault-feed-item-head">
            <div className="vault-feed-badges">
              <Status label="Checks" kind={isPriorUnverified ? "neutral" : "info"} />
              <span className="badge">{countText}</span>
            </div>
            <span className="small muted mono">{rangeText}</span>
          </div>
          <p className="vault-feed-headline">{verifiedReason ?? fallbackHeadline}</p>
          {checkWithheld && <WithheldDetailsNotice access={checkAccess} onSignIn={onSignIn} compact />}
          {checkRawWithheldUnverified && (
            <p className="small muted" data-withheld-state={checkFailedVerification ? "failed" : "checking"}>
              {checkFailedVerification
                ? "Details unavailable: report signature could not be verified."
                : "Details unavailable while signature check runs."}
            </p>
          )}
          {verifiedNotes.map((note, idx) => (
            <p key={`check-note-${idx}`} className="small muted">
              {note}
            </p>
          ))}
          <div className="vault-feed-meta">
            {priorPlan?.isPriorPlan && <span className="badge">Previous plan</span>}
            {!isPriorUnverified && (
              <ProofPill
                proof={checkProof}
                expectedSettingsHash={priorPlan?.isPriorPlan ? null : expectedSettingsHash ?? null}
                reportSettingsHash={verifiedPayload?.settingsHash ?? null}
                config={config}
                signerLabel={signerLabel}
                payloadSessionAddress={payloadSessionAddress}
                walletSession={walletSession}
              />
            )}
          </div>
        </li>
      );
    }

    case "trade": {
      const spent = formatActivityAmount(item.amountIn, item.tokenIn, lookup);
      const received = formatActivityAmount(item.amountOut, item.tokenOut, lookup);
      const floor = formatActivityAmount(item.minAmountOut, item.tokenOut, lookup);
      const isBuy = item.side === "buy";
      const headline = isBuy
        ? `Bought ${received} with ${spent}`
        : `Sold ${spent} for ${received}`;

      const checkedRecords = sessionAllowed
        ? item.reports
            .map((record) => verifiedReports?.get(reportRecordKey(record)))
            .filter((entry): entry is HeartbeatReport => entry !== undefined)
        : [];
      const verifiedDecision = checkedRecords.find(
        (entry) =>
          isVerifiedReasonedV2(entry.result) && entry.result.payload.kind === "decision",
      );
      const verifiedPayload =
        verifiedDecision && isVerifiedReasonedV2(verifiedDecision.result)
          ? verifiedDecision.result.payload.value
          : null;
      const decisionLine =
        verifiedPayload && verifiedPayload.reasons.length > 0
          ? renderCatalogReason(verifiedPayload.reasons[0], verifiedPayload.strategy.name)
          : null;
      const decisionNotes = verifiedPayload
        ? verifiedPayload.reasons.slice(1).map((reason) => renderCatalogReason(reason, verifiedPayload.strategy.name))
        : [];
      const nonWithheldFailure = checkedRecords.find(
        (entry) => entry.result.status === "failed" && entry.result.failureCode !== "withheld",
      );
      const verifiedWithheld = checkedRecords.find(
        (entry) => entry.result.status === "failed" && entry.result.failureCode === "withheld",
      );
      const fallbackProof =
        nonWithheldFailure?.result ?? verifiedWithheld?.result ?? checkedRecords[0]?.result ?? null;
      // Never show the signed withheld notice unless the browser verifier confirmed the signature as "withheld".
      const tradeWithheld = !verifiedPayload && !nonWithheldFailure && Boolean(verifiedWithheld);
      const tradeRawWithheldUnverified =
        !verifiedPayload && !tradeWithheld && item.reports.some((record) => isWithheld(record));
      const tradeAccess = tradeWithheld
        ? walletSession
          ? detailsAccess(true, walletSession)
          : "sign-in"
        : "visible";
      const isPriorUnverifiedTrade = Boolean(priorPlan?.isPriorPlan && !verifiedDecision);

      return (
        <li className="vault-feed-item" data-activity-kind="trade">
          <div className="vault-feed-item-head">
            <div className="vault-feed-badges">
              <Status label={isBuy ? "Buy" : "Sell"} kind={isBuy ? "success" : "info"} />
              <span className="badge">On-chain</span>
            </div>
            <span className="small muted mono">{formatUtcDateTime(item.time)}</span>
          </div>
          <p className="vault-feed-headline">{headline}</p>
          {decisionLine && <p className="small muted">{decisionLine}</p>}
          {tradeWithheld && <WithheldDetailsNotice access={tradeAccess} onSignIn={onSignIn} compact />}
          {tradeRawWithheldUnverified && (
            <p className="small muted" data-withheld-state={nonWithheldFailure ? "failed" : "checking"}>
              {nonWithheldFailure
                ? "Details unavailable: report signature could not be verified."
                : "Details unavailable while signature check runs."}
            </p>
          )}
          {decisionNotes.map((note, idx) => (
            <p key={`decision-note-${idx}`} className="small muted">
              {note}
            </p>
          ))}
          <p className="small muted mono">
            Floor {floor} · Block {item.block} · Tx{" "}
            <TxLink config={config} txHash={item.txHash} />
          </p>
          {item.reports.length > 0 && (
            <div className="vault-feed-meta">
              {priorPlan?.isPriorPlan && <span className="badge">Previous plan</span>}
              {!isPriorUnverifiedTrade && (
                <ProofPill
                  proof={verifiedDecision?.result ?? fallbackProof}
                  expectedSettingsHash={priorPlan?.isPriorPlan ? null : expectedSettingsHash ?? null}
                  reportSettingsHash={verifiedPayload?.settingsHash ?? null}
                  config={config}
                  signerLabel={signerLabel}
                  payloadSessionAddress={payloadSessionAddress}
                  walletSession={walletSession}
                />
              )}
            </div>
          )}
        </li>
      );
    }

    case "hire": {
      const unverifiedStatus = isHostedSettingsUnverified(item.planKind, item.settingsStatus)
        ? item.settingsStatus
        : null;
      const unverified = unverifiedStatus !== null;
      const badgeKind: StatusKind =
        item.planKind === "hosted" && item.settingsStatus === "invalid"
          ? "danger"
          : item.planKind === "hosted" && item.settingsStatus === "missing"
            ? "warning"
            : "success";
      const badgeLabel =
        item.planKind === "byo"
          ? "Own agent"
          : item.settingsStatus === "invalid"
            ? "Settings invalid"
            : item.settingsStatus === "missing"
              ? "Settings missing"
              : "Plan started";
      const displayName = catalogDisplayName(item.farmhand, item.planKind, item.settingsStatus);
      const headline =
        item.planKind === "byo"
          ? "Connected your own agent · Not run by Frog Farm"
          : unverified
            ? "Farmhand plan created on-chain"
            : `Started ${displayName} plan`;

      return (
        <li className="vault-feed-item" data-activity-kind="hire">
          <div className="vault-feed-item-head">
            <div className="vault-feed-badges">
              <Status label={badgeLabel} kind={badgeKind} />
              <span className="badge">
                On-chain · {item.grants.length} {item.grants.length === 1 ? "permission" : "permissions"}
              </span>
            </div>
            <span className="small muted mono">{formatUtcDateTime(item.time)}</span>
          </div>
          <p className="vault-feed-headline">{headline}</p>
          {unverifiedStatus && (
            <p className="small muted">{renderHostedSettingsLine(unverifiedStatus)}</p>
          )}
          {item.replacedPlanId && (
            <p className="small muted">Replaced previous plan in the same transaction.</p>
          )}
          <p className="small muted mono">
            Block {item.block} · Tx <TxLink config={config} txHash={item.txHash} />
            {item.settingsHash ? ` · Settings ${shortAddress(item.settingsHash)}` : ""}
          </p>
          {item.planKind === "hosted" &&
            item.settingsStatus === "invalid" &&
            item.settingsInvalidCode && (
              <details className="game-fine-print">
                <summary>Read the fine print · settings check</summary>
                <div className="game-fine-print-body">
                  <p className="small">{renderPlanCatalogLine(item.settingsInvalidCode)}</p>
                  <p className="small muted mono">Code: {item.settingsInvalidCode}</p>
                </div>
              </details>
            )}
          {item.raw.length > 0 && (
            <details className="game-fine-print">
              <summary>
                Read the fine print · {item.raw.length} on-chain{" "}
                {item.raw.length === 1 ? "event" : "events"}
              </summary>
              <div className="game-fine-print-body">
                <ul className="vault-feed-raw-list">
                  {item.raw.map((rawEvent) => (
                    <li key={`${item.id}-${rawEvent.logIndex}`} className="small mono">
                      {rawEvent.event} · log #{rawEvent.logIndex}
                    </li>
                  ))}
                </ul>
              </div>
            </details>
          )}
        </li>
      );
    }

    case "deposit": {
      const amount = formatActivityAmount(item.amountRaw, item.token, lookup);
      return (
        <li className="vault-feed-item" data-activity-kind="deposit">
          <div className="vault-feed-item-head">
            <div className="vault-feed-badges">
              <Status label="Deposit" kind="success" />
              <span className="badge">On-chain</span>
            </div>
            <span className="small muted mono">{formatUtcDateTime(item.time)}</span>
          </div>
          <p className="vault-feed-headline">Deposited {amount}</p>
          <p className="small muted mono">
            From {shortAddress(item.from)} · Block {item.block} · Tx{" "}
            <TxLink config={config} txHash={item.txHash} />
          </p>
        </li>
      );
    }

    case "withdraw": {
      const amount = formatActivityAmount(item.amountRaw, item.token, lookup);
      return (
        <li className="vault-feed-item" data-activity-kind="withdraw">
          <div className="vault-feed-item-head">
            <div className="vault-feed-badges">
              <Status label="Withdrawal" kind="neutral" />
              <span className="badge">On-chain</span>
            </div>
            <span className="small muted mono">{formatUtcDateTime(item.time)}</span>
          </div>
          <p className="vault-feed-headline">Withdrew {amount}</p>
          <p className="small muted mono">
            To {shortAddress(item.to)} · Block {item.block} · Tx{" "}
            <TxLink config={config} txHash={item.txHash} />
          </p>
        </li>
      );
    }

    case "permission-invalidated":
    case "stop": {
      const invalidated = item.kind === "permission-invalidated";
      const count = invalidated ? item.grantCount : item.grants.length;
      return (
        <li className="vault-feed-item" data-activity-kind={item.kind}>
          <div className="vault-feed-item-head">
            <div className="vault-feed-badges">
              <Status label={invalidated ? "Cancelled" : item.partial ? "Buying stopped" : "Plan stopped"} kind="danger" />
              <span className="badge">On-chain</span>
            </div>
            <span className="small muted mono">{formatUtcDateTime(item.time)}</span>
          </div>
          <p className="vault-feed-headline">
            {invalidated ? GRANT_INVALIDATED_TEXT : item.partial ? "Stopped part of plan on-chain" : "Stopped plan on-chain"}
          </p>
          <p className="small muted mono">
            {count} {count === 1 ? "permission" : "permissions"} {invalidated ? "cancelled" : "revoked"} ·
            Block {item.block} · Tx <TxLink config={config} txHash={item.txHash} />
          </p>
        </li>
      );
    }

    case "settings-update": {
      return (
        <li className="vault-feed-item" data-activity-kind="settings-update">
          <div className="vault-feed-item-head">
            <div className="vault-feed-badges">
              <Status label="Settings updated" kind="info" />
              <span className="badge">On-chain</span>
            </div>
            <span className="small muted mono">{formatUtcDateTime(item.time)}</span>
          </div>
          <p className="vault-feed-headline">Updated signed plan settings</p>
          <p className="small muted mono">
            Settings {shortAddress(item.settingsHash)} · Block {item.block} · Tx{" "}
            <TxLink config={config} txHash={item.txHash} />
          </p>
        </li>
      );
    }

    case "owner-call": {
      return (
        <li className="vault-feed-item" data-activity-kind="owner-call">
          <div className="vault-feed-item-head">
            <div className="vault-feed-badges">
              <Status label="Owner call" kind="neutral" />
              <span className="badge">On-chain</span>
            </div>
            <span className="small muted mono">{formatUtcDateTime(item.time)}</span>
          </div>
          <p className="vault-feed-headline">Executed direct owner call</p>
          <p className="small muted mono">
            Target {shortAddress(item.target)} · Selector {item.selector} · Block {item.block} · Tx{" "}
            <TxLink config={config} txHash={item.txHash} />
          </p>
        </li>
      );
    }
  }
}

/**
 * Grouped vault activity feed driven strictly by GET /v1/vaults/{vault}/activity (activity.v1).
 * Handles loading, not-available-yet, error, empty, permit-filtered, and paginated states honestly.
 */
export function VaultActivityFeed({
  items,
  status,
  unavailableMessage,
  errorMessage,
  retrying = false,
  onRetry,
  config,
  tokens,
  verifiedReports,
  expectedSettingsHash = null,
  signerLabel = "your Farmhand",
  activePlanGrantIds,
  currentPlanKind = null,
  permit,
  clearPermitHref,
  nextCursor = null,
  loadingMore = false,
  loadMoreError,
  onLoadMore,
  compact = false,
  maxItems,
  onOpenFullActivity,
  fullActivityHref,
  walletSession,
  payloadSessionAddress,
  onSignIn,
}: VaultActivityFeedProps) {
  const lookup = useMemo(() => buildTokenLookup(config, tokens), [config, tokens]);
  const priorPlanLookup = useMemo(
    () => buildPriorPlanLookup(items, activePlanGrantIds, currentPlanKind),
    [items, activePlanGrantIds, currentPlanKind],
  );
  const filtered = useMemo(() => filterActivityByPermit(items, permit), [items, permit]);
  const visible = maxItems !== undefined ? filtered.slice(0, maxItems) : filtered;

  return (
    <section
      className="vault-ledger"
      aria-label={compact ? "Recent vault activity" : "Vault activity"}
      data-activity-status={status}
    >
      <header className="vault-ledger-rail vault-feed-rail">
        <div>
          <h2>
            <Icon name="activity" />{" "}
            {permit !== undefined
              ? `Activity for permission #${permit.toString()}`
              : compact
                ? "Recent activity"
                : "Vault activity"}
          </h2>
          {!compact && (
            <p className="small muted">
              On-chain deposits, withdrawals, trades, plan changes, and signed reports.
            </p>
          )}
        </div>
        <div className="actions">
          {permit !== undefined && clearPermitHref && (
            <Link className="text-link small" href={clearPermitHref}>
              See full vault activity
            </Link>
          )}
          {compact && onOpenFullActivity ? (
            <button type="button" className="text-link small" onClick={onOpenFullActivity}>
              Open full activity <Icon name="arrow" />
            </button>
          ) : compact && fullActivityHref ? (
            <Link className="text-link small" href={fullActivityHref}>
              Open full activity <Icon name="arrow" />
            </Link>
          ) : null}
        </div>
      </header>

      <div className="vault-feed-body">
        {status === "loading" && <Skeleton label="Reading vault activity" />}

        {status === "error" && (
          <ReadError
            title="Vault activity read failed"
            retrying={retrying}
            onRetry={onRetry ?? (() => undefined)}
          >
            {errorMessage ?? "Could not load vault activity from the indexer."}
          </ReadError>
        )}

        {(status === "not-available" ||
          status === "not-configured" ||
          status === "unknown-vault") && (
          <Notice kind="info">
            <div className="vault-dash-notice-row">
              <p>
                <strong>Activity view is not available yet.</strong>{" "}
                {unavailableMessage ??
                  "Grouped vault activity will appear here once the indexer endpoint is live for this vault."}
              </p>
              {status !== "not-configured" && onRetry && (
                <button
                  type="button"
                  className="btn btn-secondary btn-small"
                  disabled={retrying}
                  onClick={onRetry}
                >
                  {retrying ? "Checking…" : "Check again"}
                </button>
              )}
            </div>
          </Notice>
        )}

        {status === "ready" && visible.length === 0 && (
          <EmptyState
            eyebrow="No activity yet"
            title={
              permit !== undefined
                ? `No activity recorded for permission #${permit.toString()} yet.`
                : "No vault activity recorded yet."
            }
            description="Deposits, withdrawals, plan changes, trades, and signed reports will appear here as they happen."
          />
        )}

        {status === "ready" && visible.length > 0 && (
          <>
            <ol className="vault-feed-list" aria-label="Vault activity entries">
              {visible.map((item) => (
                <ActivityRow
                  key={item.id}
                  item={item}
                  config={config}
                  lookup={lookup}
                  verifiedReports={verifiedReports}
                  expectedSettingsHash={expectedSettingsHash}
                  signerLabel={signerLabel}
                  priorPlan={priorPlanLookup.get(item.id)}
                  walletSession={walletSession}
                  payloadSessionAddress={payloadSessionAddress}
                  onSignIn={onSignIn}
                />
              ))}
            </ol>

            {loadMoreError && (
              <Notice kind="warning">
                <p>Could not load earlier activity: {loadMoreError}</p>
              </Notice>
            )}

            {!compact && nextCursor && onLoadMore && (
              <div className="vault-feed-more">
                <button
                  type="button"
                  className="game-btn game-btn-wood game-btn-sm"
                  disabled={loadingMore}
                  onClick={onLoadMore}
                >
                  {loadingMore ? "Loading earlier activity…" : "Load earlier activity"}
                </button>
              </div>
            )}

            {compact && filtered.length > visible.length && (
              <div className="vault-feed-more">
                {onOpenFullActivity ? (
                  <button
                    type="button"
                    className="game-btn game-btn-wood game-btn-sm"
                    onClick={onOpenFullActivity}
                  >
                    View all {filtered.length} entries <Icon name="arrow" />
                  </button>
                ) : fullActivityHref ? (
                  <Link className="game-btn game-btn-wood game-btn-sm" href={fullActivityHref}>
                    View all {filtered.length} entries <Icon name="arrow" />
                  </Link>
                ) : null}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
