"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { useConfig, usePublicClient, useSwitchChain } from "wagmi";
import { getConnection, sendTransaction } from "wagmi/actions";
import { erc20Abi } from "@/abi";
import { art } from "@/art/manifest";
import { useFarm } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";
import { TURNSTILE_DRIP_ACTION, TurnstileWidget } from "@/components/TurnstileWidget";
import { explorerUrl, FieldError, fieldErrorProps, Notice, Status } from "@/components/ui";
import type { ChainConfig } from "@/config/chains";
import type { SupportedChainId } from "@/config/wagmi";
import {
  BASE_SEPOLIA_GAS_FAUCET_URL,
  dripConfig,
  dripErrorMessage,
  fetchDripStatus,
  formatDripAmountLabel,
  formatDripOffer,
  formatDripTime,
  formatNativeBalance,
  generateIdempotencyKey,
  isCooldownReason,
  isDripServiceOff,
  isRetryableDripError,
  needsVaultCreationFunds,
  parseRecipientAddress,
  requestDrip,
  type DripConfig,
  type DripPostResult,
  type DripRecord,
  type DripStatus,
  type DripTransfer,
} from "@/lib/drip";
import { errorMessage } from "@/lib/errors";
import {
  buildFaucetClaim,
  faucetAddress,
  faucetErrorMessage,
  formatPayout,
  readFaucetStatus,
  type FaucetPayout,
  type FaucetStatus,
} from "@/lib/faucet";
import { formatDuration, formatTokenAmount, shortAddress } from "@/lib/format";
import { useNativeGasBalance, useTx, useWalletTokenBalances } from "@/lib/hooks";
import { renderPlanCatalogLine } from "@/lib/reports/catalog";
import type { TxOutcome, TxState } from "@/lib/tx";
import { hasNativeGas } from "@/lib/walletFunds";

const BASE_SEPOLIA_CHAIN_ID = 84532;
const PENDING_POLL_INTERVAL_MS = 5_000;
const UNKNOWN_POLL_INTERVAL_MS = 15_000;
const UNCONFIRMED_POLL_INTERVAL_MS = 10_000;
const ZERO_GAS_POLL_INTERVAL_MS = 15_000;
export const MAX_DRIP_POLL_DURATION_MS = 10 * 60 * 1_000;
export const MAX_PENDING_POLL_ATTEMPTS = 120;
export const MAX_UNKNOWN_POLL_ATTEMPTS = 40;
const MAX_COOLDOWN_POLL_MS = 60_000;
const MIN_COOLDOWN_POLL_MS = 1_000;
const TOKEN_SYMBOL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,15}$/;
const DISALLOWED_ERC20_FAUCET_SYMBOLS = new Set(["ETH", "HBAR"]);

/**
 * Validates an enriched on-chain ERC-20 `symbol()` against a strict copy-safe token pattern
 * and rejects native gas symbols so untrusted token metadata cannot bypass copy or no-gas rules.
 */
export function sanitizeTokenSymbol(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!TOKEN_SYMBOL_RE.test(trimmed)) return undefined;
  if (DISALLOWED_ERC20_FAUCET_SYMBOLS.has(trimmed.toUpperCase())) return undefined;
  return trimmed;
}

const COOLDOWN_PAST_GRACE_MS = 5_000;

/**
 * Computes the next query refetch interval while on cooldown: wakes promptly right after `nextAtSeconds`,
 * bounded to at most 60 s so open tabs unlock on cooldown expiry without 32-bit timer overflow, and backs off
 * up to 60 s if the server still reports cooldown well past `nextAtSeconds` instead of polling at 1 s forever.
 */
export function cooldownRefetchIntervalMs(nextAtSeconds: bigint | undefined, nowMs = Date.now()): number | false {
  if (nextAtSeconds === undefined || nextAtSeconds <= 0n) return false;
  const targetMs = Number(nextAtSeconds) * 1000;
  if (!Number.isFinite(targetMs)) return false;
  const remainingMs = targetMs - nowMs;
  if (remainingMs <= 0) {
    const pastMs = -remainingMs;
    if (pastMs <= COOLDOWN_PAST_GRACE_MS) return MIN_COOLDOWN_POLL_MS;
    return Math.min(pastMs, MAX_COOLDOWN_POLL_MS);
  }
  return Math.min(Math.max(remainingMs + 1_000, MIN_COOLDOWN_POLL_MS), MAX_COOLDOWN_POLL_MS);
}

function isWalletRejection(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  return (
    message.includes("user rejected") ||
    message.includes("user denied") ||
    message.includes("rejected the request") ||
    message.includes("cancelled") ||
    message.includes("canceled")
  );
}

/**
 * True when bounded polling for a `pending` (202) or `unknown` drip has reached its
 * 10-minute duration cap or maximum attempt count.
 */
export function isDripPollExhausted(opts: {
  pollStartedAtMs?: number;
  pollAttempts?: number;
  maxAttempts: number;
  nowMs?: number;
}): boolean {
  const now = opts.nowMs ?? Date.now();
  if (opts.pollAttempts !== undefined && opts.pollAttempts >= opts.maxAttempts) return true;
  if (opts.pollStartedAtMs !== undefined && now - opts.pollStartedAtMs >= MAX_DRIP_POLL_DURATION_MS) return true;
  return false;
}

/** Classifies whether `GET /v1/drip/status?address=` currently needs active polling. */
export function dripPollKind(opts: {
  recipientAddress?: Address;
  statusData?: DripStatus;
  sessionPost?: DripPostResult;
}): "pending" | "unknown" | "cooldown" | undefined {
  const { recipientAddress, statusData, sessionPost } = opts;
  if (!recipientAddress) return undefined;
  const last = statusData?.lastDrip;

  const sessionPending = Boolean(sessionPost?.ok && sessionPost.drip.status === "pending");
  const sessionPendingId = sessionPost?.ok && sessionPost.drip.status === "pending" ? sessionPost.drip.id : undefined;
  const needsPendingPoll =
    last?.status === "pending" ||
    (sessionPending && (!last || (Boolean(sessionPendingId && last.id) && last.id !== sessionPendingId)));
  if (needsPendingPoll) return "pending";

  const sessionUnknown = Boolean(sessionPost && !sessionPost.ok && sessionPost.error === "drip-unknown");
  const sessionUnknownId = sessionUnknown && !sessionPost?.ok ? sessionPost?.drip?.id : undefined;
  const needsUnknownPoll =
    last?.status === "unknown" ||
    (last?.status === "partial" && last.transfers.some((t) => t.status === "unknown")) ||
    (sessionUnknown && (!last || (Boolean(sessionUnknownId && last.id) && last.id !== sessionUnknownId)));
  if (needsUnknownPoll) return "unknown";

  if (statusData?.eligible === false && isCooldownReason(statusData.eligibleReason)) {
    return "cooldown";
  }
  if (
    sessionPost &&
    !sessionPost.ok &&
    (isCooldownReason(sessionPost.error) || sessionPost.error === "drip-reverted") &&
    sessionPost.nextEligibleAt
  ) {
    return "cooldown";
  }
  return undefined;
}

/**
 * Computes the next poll interval for `GET /v1/drip/status?address=`:
 * - 5 s while a drip is `pending` (202 response or `lastDrip.status === "pending"`), capped at 10 min / 120 attempts,
 * - 15 s while a drip or transfer is `unknown` (matching backend reconciliation), capped at 10 min / 40 attempts,
 * - bounded cooldown-expiry interval when on cooldown,
 * - `false` once settled or once polling reaches its cap.
 */
export function dripStatusPollIntervalMs(opts: {
  recipientAddress?: Address;
  statusData?: DripStatus;
  sessionPost?: DripPostResult;
  pollStartedAtMs?: number;
  pollAttempts?: number;
  nowMs?: number;
}): number | false {
  const { statusData, sessionPost, pollStartedAtMs, pollAttempts, nowMs } = opts;
  const kind = dripPollKind(opts);
  if (kind === "pending") {
    if (isDripPollExhausted({ pollStartedAtMs, pollAttempts, maxAttempts: MAX_PENDING_POLL_ATTEMPTS, nowMs })) {
      return false;
    }
    return PENDING_POLL_INTERVAL_MS;
  }
  if (kind === "unknown") {
    if (isDripPollExhausted({ pollStartedAtMs, pollAttempts, maxAttempts: MAX_UNKNOWN_POLL_ATTEMPTS, nowMs })) {
      return false;
    }
    return UNKNOWN_POLL_INTERVAL_MS;
  }
  if (kind === "cooldown") {
    const nextAt = statusData?.nextEligibleAt ?? (sessionPost && !sessionPost.ok ? sessionPost.nextEligibleAt : undefined);
    return cooldownRefetchIntervalMs(nextAt, nowMs);
  }
  return false;
}

/**
 * Returns the active POST outcome for the current recipient address, automatically clearing stale
 * cooldown, reverted, unknown, or service-off POST errors once a fresher status response reports
 * the drip is enabled and eligible again.
 */
export function resolveActiveSessionPost(opts: {
  postState?: { recipient: Address; result: DripPostResult; startedAtMs: number };
  recipientAddress?: Address;
  statusData?: DripStatus;
  statusUpdatedAtMs?: number;
}): DripPostResult | undefined {
  const { postState, recipientAddress, statusData, statusUpdatedAtMs } = opts;
  if (!postState || !recipientAddress) return undefined;
  if (postState.recipient.toLowerCase() !== recipientAddress.toLowerCase()) return undefined;
  const post = postState.result;
  if (!post.ok && statusData && statusUpdatedAtMs !== undefined && statusUpdatedAtMs > postState.startedAtMs) {
    if (isDripServiceOff(post.error) && statusData.enabled) return undefined;
    if (
      (isCooldownReason(post.error) || post.error === "drip-reverted") &&
      statusData.enabled &&
      statusData.eligible === true
    ) {
      return undefined;
    }
    if (
      post.error === "drip-unknown" &&
      statusData.enabled &&
      statusData.eligible === true &&
      Boolean(statusData.lastDrip) &&
      statusData.lastDrip?.status !== "unknown" &&
      statusData.lastDrip?.status !== "pending"
    ) {
      return undefined;
    }
  }
  return post;
}

/**
 * True only when the Turnstile challenge should be mounted: service enabled, address eligible (or not yet entered),
 * and no active pending, unknown, reverted, or settled drip blocking submission.
 */
export function shouldShowDripTurnstile(opts: {
  siteKey?: string;
  statusData?: DripStatus;
  sessionPost?: DripPostResult;
  activeDrip?: DripRecord;
  recipientAddress?: Address;
}): boolean {
  const { siteKey, statusData, sessionPost, activeDrip, recipientAddress } = opts;
  if (!siteKey) return false;
  if (!statusData || !statusData.enabled) return false;
  if (sessionPost && !sessionPost.ok && isDripServiceOff(sessionPost.error)) return false;
  if (recipientAddress && statusData.eligible === false) return false;
  if (
    sessionPost &&
    !sessionPost.ok &&
    (isCooldownReason(sessionPost.error) ||
      sessionPost.error === "refused-address" ||
      sessionPost.error === "contract-address" ||
      sessionPost.error === "drip-reverted" ||
      sessionPost.error === "drip-unknown")
  ) {
    return false;
  }
  if (
    activeDrip &&
    (activeDrip.status === "pending" ||
      activeDrip.status === "unknown" ||
      activeDrip.status === "reverted" ||
      activeDrip.status === "confirmed" ||
      activeDrip.status === "partial")
  ) {
    return false;
  }
  return true;
}

/** Human-readable explorer name for tx links (HashScan on Hedera, BaseScan on Base). */
export function explorerLabel(config: ChainConfig): string {
  const raw = config.chain.blockExplorers?.default.name?.trim();
  if (!raw) return "explorer";
  const lower = raw.toLowerCase();
  if (lower === "hashscan") return "HashScan";
  if (lower === "basescan") return "BaseScan";
  return raw;
}

/** Formats one contract payout via `formatPayout` with thousands grouping and copy-safe fallback. */
export function formatPayoutLabel(payout: FaucetPayout): string {
  if (!payout.info) return `${payout.amount.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",")} ${shortAddress(payout.token)}`;
  const raw = formatPayout(payout);
  const space = raw.indexOf(" ");
  if (space === -1) return raw;
  const numeric = raw.slice(0, space);
  const suffix = raw.slice(space + 1);
  if (!/^\d+(?:\.\d+)?$/.test(numeric)) return raw;
  const [whole, frac] = numeric.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return frac ? `${grouped}.${frac} ${suffix}` : `${grouped} ${suffix}`;
}

/** Builds the plain offer copy purely from on-chain payout amounts and cooldown duration. */
export function formatFaucetOffer(payouts: readonly FaucetPayout[], cooldownSeconds: bigint): string {
  const active = payouts.filter((p) => p.amount > 0n).map(formatPayoutLabel);
  const amountList =
    active.length === 0
      ? "test tokens"
      : active.length === 1
        ? active[0]
        : active.length === 2
          ? `${active[0]} and ${active[1]}`
          : `${active.slice(0, -1).join(", ")}, and ${active[active.length - 1]}`;
  const cadence =
    cooldownSeconds === 86_400n
      ? "Once a day."
      : `Once every ${formatDuration(cooldownSeconds)}.`;
  return `Get ${amountList} to try Frog Farm. ${cadence}`;
}

/** Formats unix seconds into a plain UTC time string without parentheses or dashes. */
export function formatCooldownTime(unixSeconds: bigint): string {
  return formatDripTime(unixSeconds);
}

/**
 * Reads faucet status from the contract and fills in on-chain ERC-20 symbol and decimals for any payout
 * token not yet listed in chain config, so newly deployed testnet faucets work without copy changes.
 */
export async function readEnrichedFaucetStatus(
  client: Pick<PublicClient, "readContract">,
  config: ChainConfig,
  account: Address | undefined,
): Promise<FaucetStatus> {
  const base = await readFaucetStatus(client, config, account ?? zeroAddress);
  const enriched = await Promise.all(
    base.payouts.map(async (payout): Promise<FaucetPayout> => {
      if (payout.info || payout.amount === 0n) return payout;
      try {
        const [symbol, decimals] = await Promise.all([
          client.readContract({ abi: erc20Abi, address: payout.token, functionName: "symbol" }),
          client.readContract({ abi: erc20Abi, address: payout.token, functionName: "decimals" }),
        ]);
        const cleanSymbol = sanitizeTokenSymbol(symbol) ?? shortAddress(payout.token);
        return {
          ...payout,
          info: {
            address: payout.token,
            symbol: cleanSymbol,
            name: cleanSymbol,
            decimals,
            kind: "test",
          },
        };
      } catch {
        return payout;
      }
    }),
  );
  const payouts: readonly [FaucetPayout, FaucetPayout] = [enriched[0], enriched[1]];
  if (base.state.status === "empty") {
    const emptyToken = base.state.payout.token.toLowerCase();
    const emptyPayout = payouts.find((p) => p.token.toLowerCase() === emptyToken) ?? base.state.payout;
    return { ...base, payouts, state: { status: "empty", payout: emptyPayout } };
  }
  return { ...base, payouts };
}

function formatWalletSummary(
  config: ChainConfig,
  nativeBalance: bigint | undefined,
  tokenBalances: Readonly<Record<string, bigint | undefined>> | undefined,
): string | undefined {
  const parts: string[] = [];
  if (nativeBalance !== undefined) {
    parts.push(formatNativeBalance(nativeBalance, config));
  }
  if (tokenBalances) {
    for (const token of config.tokens) {
      const bal = tokenBalances[token.address.toLowerCase()];
      if (bal !== undefined) {
        parts.push(formatTokenAmount(bal, token.decimals, token.symbol));
      }
    }
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function transferStatusText(transfer: DripTransfer): string {
  switch (transfer.status) {
    case "confirmed":
      return "arrived";
    case "sent":
      return "sent, confirming";
    case "planned":
      return "queued";
    case "reverted":
      return "reverted";
    case "unknown":
      return "still confirming, check the explorer";
    case "failed":
      return "did not arrive";
  }
}

export interface TransferExplorerLink {
  txHash?: Hex;
  url?: string;
}

/**
 * Resolves every explorer link for a drip transfer.
 * When the API supplies `signed` (multiple signatures or `unknown` status), every distinct signed tx is linked
 * in oldest-first order because any of them may be the one that paid.
 */
export function transferExplorerLinks(config: ChainConfig, transfer: DripTransfer): readonly TransferExplorerLink[] {
  const links: TransferExplorerLink[] = [];
  const seen = new Set<string>();

  if (transfer.signed && transfer.signed.length > 0) {
    for (const entry of transfer.signed) {
      const key = entry.txHash.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      links.push({
        txHash: entry.txHash,
        url: entry.hashscanUrl ?? explorerUrl(config, "tx", entry.txHash),
      });
    }
  }

  if (transfer.txHash) {
    const key = transfer.txHash.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      links.push({
        txHash: transfer.txHash,
        url: transfer.hashscanUrl ?? explorerUrl(config, "tx", transfer.txHash),
      });
    }
  } else if (links.length === 0 && transfer.hashscanUrl) {
    links.push({ url: transfer.hashscanUrl });
  }

  return links;
}

function DripTransferLinks({
  config,
  transfer,
  explorerName,
}: {
  config: ChainConfig;
  transfer: DripTransfer;
  explorerName: string;
}) {
  const links = transferExplorerLinks(config, transfer);
  if (links.length === 0) return null;
  if (links.length === 1) {
    const [only] = links;
    return only.url ? (
      <a className="text-link" href={only.url} target="_blank" rel="noopener noreferrer">
        View on {explorerName} <Icon name="external" />
      </a>
    ) : only.txHash ? (
      <span className="mono">{shortAddress(only.txHash)}</span>
    ) : null;
  }
  return (
    <span className="faucet-transfer-links">
      {links.map((entry, idx) =>
        entry.url ? (
          <a
            key={entry.txHash ?? `${entry.url}-${idx}`}
            className="text-link"
            href={entry.url}
            target="_blank"
            rel="noopener noreferrer"
            title={entry.txHash}
          >
            Tx {idx + 1} on {explorerName} <Icon name="external" />
          </a>
        ) : entry.txHash ? (
          <span key={entry.txHash} className="mono">
            {shortAddress(entry.txHash)}
          </span>
        ) : null,
      )}
    </span>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Primary Drip API mode (address input, no wallet connection or signature required, Cloudflare Turnstile)
// ---------------------------------------------------------------------------------------------------------------------

export interface DripCardViewProps {
  /** Renders the send button in wood when another button on the screen is the one gold action. */
  secondary?: boolean;
  config: ChainConfig;
  /** Current text in the recipient address field. Connected wallet only prefills this; wallet connection is not required. */
  addressInput: string;
  onAddressChange: (value: string) => void;
  /** Optional connected wallet address, used only to offer a quick "Use connected wallet" fill button. */
  connectedAccount?: Address;
  onUseConnectedWallet?: () => void;
  status?: DripStatus;
  loading?: boolean;
  readError?: string;
  submitting?: boolean;
  /** Latest POST /v1/drip outcome for the current recipient address, if submitted in this session. */
  postResult?: DripPostResult;
  /** Active drip record (from POST 200/202 or polled status.lastDrip when pending/settled). */
  activeDrip?: DripRecord;
  /** True once automatic 202 / unknown status polling hits its 10-minute / attempt cap. */
  pollTimedOut?: boolean;
  /** True while a manual status re-check is currently fetching. */
  checkingStatus?: boolean;
  /** Network-level submit error when POST could not reach the drip service. */
  submitError?: string;
  /** True when Turnstile is active and the user must complete the widget before submitting. */
  requiresTurnstile?: boolean;
  turnstileReady?: boolean;
  turnstileSlot?: ReactNode;
  /** Live recipient wallet balances summary shown after funds arrive. */
  walletBalanceSummary?: string;
  /** Optional contextual lead, e.g. low HBAR notice in the create-vault or deposit flow. */
  contextNote?: string;
  onRequestDrip: () => void;
  onRetry?: () => void;
  variant?: "card" | "inline";
}

/**
 * Primary testnet funding card for chains with a configured drip API (`backend/cmd/drip`, PR #70).
 * Type or paste any 0x wallet address (no wallet connection or signature needed) and press "Send test funds".
 * Client-side validation is checksum-tolerant; the drip server is the authority.
 * Renders nothing unless `dripConfig(config)` is active (never on mainnets).
 */
export function DripCardView({
  config,
  addressInput,
  onAddressChange,
  connectedAccount,
  onUseConnectedWallet,
  status,
  loading = false,
  readError,
  submitting = false,
  postResult,
  activeDrip,
  pollTimedOut = false,
  checkingStatus = false,
  submitError,
  requiresTurnstile = false,
  turnstileReady = false,
  turnstileSlot,
  walletBalanceSummary,
  contextNote,
  onRequestDrip,
  onRetry,
  variant = "card",
  secondary = false,
}: DripCardViewProps) {
  const inputId = useId();
  const errorId = useId();

  if (!dripConfig(config)) return null;

  const parsed = parseRecipientAddress(addressInput);
  const explorerName = explorerLabel(config);

  const postError = postResult && !postResult.ok ? postResult : undefined;
  const dripRecord = activeDrip ?? (postResult?.ok ? postResult.drip : postError?.drip);

  const serviceOffCode =
    status && !status.enabled
      ? status.reason ?? "disabled"
      : postError && isDripServiceOff(postError.error)
        ? postError.error
        : undefined;

  const isPendingDrip = dripRecord?.status === "pending";
  const isConfirmedDrip = dripRecord?.status === "confirmed";
  const isPartialDrip = dripRecord?.status === "partial";
  const isUnknownDrip =
    dripRecord?.status === "unknown" || (!dripRecord && postError?.error === "drip-unknown");
  const isRevertedDrip =
    dripRecord?.status === "reverted" || (!dripRecord && postError?.error === "drip-reverted");
  const isSettledDrip = isConfirmedDrip || isPartialDrip;

  const ineligibilityCode =
    parsed.valid && status?.eligible === false
      ? status.eligibleReason
      : postError &&
          (isCooldownReason(postError.error) ||
            postError.error === "refused-address" ||
            postError.error === "contract-address")
        ? postError.error
        : undefined;

  const isOnCooldown = Boolean(
    !serviceOffCode &&
      !isPendingDrip &&
      !isSettledDrip &&
      !isUnknownDrip &&
      !isRevertedDrip &&
      isCooldownReason(ineligibilityCode),
  );
  const isAddressRefused = Boolean(
    !serviceOffCode &&
      !isPendingDrip &&
      !isSettledDrip &&
      !isUnknownDrip &&
      !isRevertedDrip &&
      (ineligibilityCode === "refused-address" || ineligibilityCode === "contract-address"),
  );

  const nextEligibleAt = postError?.nextEligibleAt ?? status?.nextEligibleAt ?? dripRecord?.nextEligibleAt;
  const dailyCooldown = (status?.cooldownSeconds ?? 86_400n) === 86_400n;
  const cooldownLabel =
    ineligibilityCode === "cap-reached"
      ? "Limit reached"
      : dailyCooldown
        ? "Claimed today"
        : "Limit reached";

  const badge: { label: string; kind: "success" | "info" | "warning" | "neutral" } = submitting
    ? { label: "Sending", kind: "info" }
    : isPendingDrip
      ? pollTimedOut
        ? { label: "Still confirming", kind: "warning" }
        : { label: "Pending", kind: "info" }
      : isConfirmedDrip
        ? { label: "Sent", kind: "success" }
        : isPartialDrip
          ? { label: "Partially sent", kind: "warning" }
          : isUnknownDrip
            ? pollTimedOut
              ? { label: "Still confirming", kind: "warning" }
              : { label: "Checking status", kind: "warning" }
            : isRevertedDrip
              ? { label: "In cooldown", kind: "warning" }
              : serviceOffCode
            ? serviceOffCode === "paused" || serviceOffCode === "disabled"
              ? { label: "Paused", kind: "neutral" }
              : { label: "Unavailable", kind: "warning" }
            : isOnCooldown
              ? { label: cooldownLabel, kind: "info" }
              : isAddressRefused
                ? { label: "Not eligible", kind: "warning" }
                : loading && !status
                  ? { label: "Checking…", kind: "neutral" }
                  : !status || readError
                    ? { label: "Unavailable", kind: "warning" }
                    : parsed.valid && status.eligible !== true
                      ? { label: "Unavailable", kind: "warning" }
                      : { label: "Ready", kind: "success" };

  const offerLine =
    status && status.amounts.length > 0
      ? formatDripOffer(status.amounts, status.cooldownSeconds)
      : `Send test funds to any ${config.name} wallet address. No wallet connection or signature needed.`;

  const statusReasonLine = serviceOffCode
    ? dripErrorMessage(serviceOffCode)
    : isOnCooldown
      ? dripErrorMessage(ineligibilityCode, {
          nextEligibleAt,
          retryAfterSeconds: postError?.retryAfterSeconds,
        })
      : isAddressRefused
        ? dripErrorMessage(ineligibilityCode)
        : undefined;

  const canSubmit = Boolean(
    parsed.valid &&
      status &&
      status.enabled &&
      status.eligible === true &&
      !readError &&
      !loading &&
      !serviceOffCode &&
      !isOnCooldown &&
      !isAddressRefused &&
      !isUnknownDrip &&
      !isRevertedDrip &&
      !submitting &&
      !isPendingDrip &&
      !isSettledDrip &&
      (!requiresTurnstile || turnstileReady),
  );

  const buttonLabel = submitting
    ? "Sending test funds…"
    : isPendingDrip
      ? pollTimedOut
        ? "Still confirming"
        : "Checking transfers…"
      : isConfirmedDrip
        ? "Test funds sent"
        : isPartialDrip
          ? "Partially sent"
          : isUnknownDrip || isRevertedDrip
            ? "In cooldown"
            : serviceOffCode
            ? serviceOffCode === "paused" || serviceOffCode === "disabled"
              ? "Drip paused"
              : "Unavailable"
            : isOnCooldown
              ? cooldownLabel
              : "Send test funds";

  const addressError = !parsed.valid && !parsed.empty ? parsed.error : undefined;

  const disabledReason =
    serviceOffCode || isOnCooldown || isUnknownDrip || isRevertedDrip || isPendingDrip || isSettledDrip
      ? undefined
      : isAddressRefused
        ? "Enter a different personal wallet address."
        : !parsed.valid
          ? parsed.empty
            ? "Enter a 0x wallet address to receive test funds."
            : undefined
          : loading && !status
            ? "Checking eligibility for this address…"
            : requiresTurnstile && !turnstileReady
              ? "Complete the quick check below to send test funds."
              : undefined;

  const showPrefillButton = Boolean(
    connectedAccount &&
      onUseConnectedWallet &&
      addressInput.trim().toLowerCase() !== connectedAccount.toLowerCase(),
  );

  const dataState = submitting
    ? "submitting"
    : isPendingDrip
      ? "pending"
      : isConfirmedDrip
        ? "confirmed"
        : isPartialDrip
          ? "partial"
          : isUnknownDrip
            ? "unknown"
            : isRevertedDrip
              ? "reverted"
              : serviceOffCode
            ? "paused"
            : isOnCooldown
              ? "cooldown"
              : isAddressRefused
                ? "refused"
                : !parsed.valid
                  ? parsed.empty
                    ? "needs-address"
                    : "invalid-address"
                  : loading && !status
                    ? "loading"
                    : readError && !status
                      ? "error"
                      : "eligible";

  const rootClass = variant === "inline" ? "barn-allow-step faucet-card faucet-card--inline" : "barn-hero-card faucet-card";

  // Show error notice for failures not already displayed as the primary status card state
  const failureMessage =
    submitError ??
    (isRevertedDrip
      ? postError?.error === "drip-reverted"
        ? postError.message
        : dripErrorMessage("drip-reverted", { nextEligibleAt, retryAfterSeconds: postError?.retryAfterSeconds })
      : postError && !serviceOffCode && !isOnCooldown && !isAddressRefused && !isUnknownDrip
        ? postError.message
        : dripRecord?.status === "failed"
          ? dripErrorMessage("drip-failed")
          : undefined);
  const unknownMessage = isUnknownDrip
    ? postError?.error === "drip-unknown"
      ? postError.message
      : dripErrorMessage("drip-unknown", { nextEligibleAt, retryAfterSeconds: postError?.retryAfterSeconds })
    : undefined;
  const failedTransfers = isRevertedDrip && dripRecord ? dripRecord.transfers : [];
  const hasUnknownTransfers = Boolean(dripRecord?.transfers.some((t) => t.status === "unknown"));
  const hasUnknownOnlyIssue =
    isPartialDrip &&
    hasUnknownTransfers &&
    !dripRecord?.transfers.some((t) => t.status === "failed" || t.status === "reverted");

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (canSubmit) onRequestDrip();
  };

  return (
    <section className={rootClass} data-faucet-mode="drip" data-faucet-state={dataState} aria-label="Get test funds">
      <div className="faucet-card-main">
        <SpotArt asset={art.seedSatchel} className="faucet-card-art" />
        <div className="faucet-card-copy">
          <div className="faucet-card-head">
            <h3>Get test funds</h3>
            <Status label={badge.label} kind={badge.kind} />
          </div>

          {contextNote && (
            <p className="small">
              <strong>{contextNote}</strong>
            </p>
          )}

          {loading && !status ? (
            <p className="small muted">Checking test funds drip on {config.name}…</p>
          ) : readError && !status ? (
            <p className="small muted">Could not reach the test funds drip right now.</p>
          ) : serviceOffCode ? (
            <p className="small">{statusReasonLine}</p>
          ) : isOnCooldown || isAddressRefused ? (
            <>
              <p className="small">
                <strong>{statusReasonLine}</strong>
              </p>
              <p className="small muted">{offerLine}</p>
            </>
          ) : (
            <p className="small">{offerLine}</p>
          )}
        </div>
      </div>

      <form className="faucet-address-form" onSubmit={handleSubmit} noValidate>
        <div className="faucet-address-label-row">
          <label htmlFor={inputId} className="small">
            <strong>Wallet address</strong>
          </label>
          {showPrefillButton && (
            <button
              type="button"
              className="text-link small faucet-prefill-btn"
              onClick={onUseConnectedWallet}
            >
              Use connected wallet
            </button>
          )}
        </div>
        <div className="faucet-address-row">
          <input
            id={inputId}
            type="text"
            className="mono faucet-address-input"
            placeholder="0x…"
            autoComplete="off"
            spellCheck={false}
            value={addressInput}
            onChange={(event) => onAddressChange(event.target.value)}
            disabled={submitting}
            {...fieldErrorProps(errorId, addressError)}
          />
          {readError && !status && onRetry ? (
            <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={onRetry}>
              Try again
            </button>
          ) : (
            <button
              type="submit"
              className={secondary ? "game-btn game-btn-wood game-btn-sm" : "game-btn game-btn-gold game-btn-sm"}
              disabled={!canSubmit}
            >
              <Icon name="sprout" /> {buttonLabel}
            </button>
          )}
        </div>
        {addressError && <FieldError id={errorId} message={addressError} />}
        {!addressError && !submitting && !canSubmit && disabledReason && (
          <small className="barn-disabled-reason">{disabledReason}</small>
        )}
      </form>

      {turnstileSlot}

      {(isPendingDrip || isConfirmedDrip || isPartialDrip || isUnknownDrip) && (
        <Notice kind={isConfirmedDrip ? "success" : isPartialDrip || isUnknownDrip || (isPendingDrip && pollTimedOut) ? "warning" : "info"}>
          <div className="faucet-result-body">
            <strong>
              {isConfirmedDrip
                ? "Test funds sent."
                : isUnknownDrip
                  ? unknownMessage
                  : isPartialDrip
                    ? hasUnknownOnlyIssue
                      ? "Some transfers are still confirming. Check the explorer links below."
                      : "Some test funds arrived, and one or more transfers did not finish."
                    : pollTimedOut
                      ? "Transfers are still confirming, check the explorer."
                      : `Transfers are settling on ${config.name}. Checking status…`}
            </strong>
            {dripRecord && dripRecord.transfers.length > 0 && (
              <ul className="faucet-transfer-list">
                {dripRecord.transfers.map((transfer, index) => {
                  const statusLabel =
                    pollTimedOut && (transfer.status === "sent" || transfer.status === "planned")
                      ? "still confirming, check the explorer"
                      : transferStatusText(transfer);
                  return (
                    <li key={`${transfer.asset}-${index}`} className="faucet-transfer-item">
                      <span>
                        <strong>{formatDripAmountLabel(transfer)}</strong> {statusLabel}
                        {(transfer.status === "failed" || transfer.status === "reverted") && transfer.error
                          ? ` · ${transfer.error}`
                          : ""}
                      </span>
                      <DripTransferLinks config={config} transfer={transfer} explorerName={explorerName} />
                    </li>
                  );
                })}
              </ul>
            )}
            {isUnknownDrip && !pollTimedOut && (
              <p className="small muted faucet-balance-line">Checking status automatically for updates…</p>
            )}
            {(isPendingDrip || isUnknownDrip || (isPartialDrip && hasUnknownTransfers)) && pollTimedOut && onRetry && (
              <div>
                <button
                  type="button"
                  className="game-btn game-btn-wood game-btn-sm"
                  disabled={checkingStatus}
                  onClick={onRetry}
                >
                  {checkingStatus ? "Checking…" : "Check status"}
                </button>
              </div>
            )}
            {walletBalanceSummary && !isPendingDrip && !isUnknownDrip && (
              <p className="small muted faucet-balance-line">Wallet balance now: {walletBalanceSummary}</p>
            )}
          </div>
        </Notice>
      )}

      {failureMessage && (
        <Notice kind="danger">
          <div className="faucet-result-body">
            <span>{failureMessage}</span>
            {failedTransfers.length > 0 && (
              <ul className="faucet-transfer-list">
                {failedTransfers.map((transfer, index) => (
                  <li key={`${transfer.asset}-${index}`} className="faucet-transfer-item">
                    <span>
                      <strong>{formatDripAmountLabel(transfer)}</strong> {transferStatusText(transfer)}
                    </span>
                    <DripTransferLinks config={config} transfer={transfer} explorerName={explorerName} />
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Notice>
      )}
    </section>
  );
}

function DripCardSession({
  config,
  drip,
  account,
  variant,
  contextNote,
  onClaimed,
  secondary = false,
}: {
  config: ChainConfig;
  drip: DripConfig;
  account?: Address;
  variant: "card" | "inline";
  secondary?: boolean;
  contextNote?: string;
  onClaimed?: () => void;
}) {
  const client = usePublicClient({ chainId: config.id });
  const queryClient = useQueryClient();
  const [customAddress, setCustomAddress] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [postState, setPostState] = useState<{ recipient: Address; result: DripPostResult; startedAtMs: number }>();
  const [pollTimedOutKey, setPollTimedOutKey] = useState<string>();
  const [submitError, setSubmitError] = useState<string>();
  const [turnstileToken, setTurnstileToken] = useState<string>();
  const [turnstileResetNonce, setTurnstileResetNonce] = useState(0);
  const retryKeyRef = useRef<{ address: Address; key: string } | null>(null);
  const pollTrackerRef = useRef<{ key: string; startedAtMs: number; attempts: number } | null>(null);
  const notifiedSettleRef = useRef<string | undefined>(undefined);

  const addressInput = customAddress ?? account ?? "";
  const parsed = parseRecipientAddress(addressInput);
  const recipientAddress = parsed.valid ? parsed.address : undefined;

  const rawSessionPost =
    postState && recipientAddress && postState.recipient.toLowerCase() === recipientAddress.toLowerCase()
      ? postState.result
      : undefined;
  const sessionStartedAtMs =
    postState && recipientAddress && postState.recipient.toLowerCase() === recipientAddress.toLowerCase()
      ? postState.startedAtMs
      : undefined;

  const pollScopeKey = recipientAddress
    ? `${recipientAddress.toLowerCase()}:${rawSessionPost?.ok ? (rawSessionPost.drip.id ?? rawSessionPost.drip.status) : rawSessionPost ? `${rawSessionPost.error}:${rawSessionPost.drip?.id ?? ""}` : "status"}`
    : undefined;

  const dripStatusQueryKey = useMemo(
    () => ["dripStatus", config.id, drip.url, recipientAddress?.toLowerCase() ?? "anonymous"] as const,
    [config.id, drip.url, recipientAddress],
  );

  const statusQuery = useQuery<DripStatus>({
    queryKey: dripStatusQueryKey,
    queryFn: async ({ signal }) => {
      const recordPollAttempt = (kind: "pending" | "unknown") => {
        if (!pollScopeKey) return;
        const prev = pollTrackerRef.current;
        const startedAtMs =
          prev && prev.key === pollScopeKey ? prev.startedAtMs : (sessionStartedAtMs ?? Date.now());
        const attempts = prev && prev.key === pollScopeKey ? prev.attempts + 1 : 1;
        pollTrackerRef.current = { key: pollScopeKey, startedAtMs, attempts };
        const maxAttempts = kind === "pending" ? MAX_PENDING_POLL_ATTEMPTS : MAX_UNKNOWN_POLL_ATTEMPTS;
        if (isDripPollExhausted({ pollStartedAtMs: startedAtMs, pollAttempts: attempts, maxAttempts })) {
          setPollTimedOutKey(pollScopeKey);
        }
      };

      const priorKind = dripPollKind({
        recipientAddress,
        statusData: queryClient.getQueryData<DripStatus>(dripStatusQueryKey),
        sessionPost: rawSessionPost,
      });

      try {
        const data = await fetchDripStatus(config, recipientAddress, { signal });
        const effectivePost = resolveActiveSessionPost({
          postState,
          recipientAddress,
          statusData: data,
          statusUpdatedAtMs: Date.now(),
        });
        if (rawSessionPost && !effectivePost) {
          setPostState(undefined);
        }
        if (recipientAddress && pollScopeKey) {
          const nextKind = dripPollKind({ recipientAddress, statusData: data, sessionPost: effectivePost });
          if (nextKind === "pending" || nextKind === "unknown") {
            recordPollAttempt(nextKind);
          } else {
            pollTrackerRef.current = null;
            setPollTimedOutKey((cur) => (cur === pollScopeKey ? undefined : cur));
          }
        }
        return data;
      } catch (err) {
        if (!signal?.aborted && recipientAddress && (priorKind === "pending" || priorKind === "unknown")) {
          recordPollAttempt(priorKind);
        }
        throw err;
      }
    },
    refetchInterval: (query) => {
      const tracker = pollScopeKey && pollTrackerRef.current?.key === pollScopeKey ? pollTrackerRef.current : undefined;
      const effectivePost = resolveActiveSessionPost({
        postState,
        recipientAddress,
        statusData: query.state.data,
        statusUpdatedAtMs: query.state.dataUpdatedAt,
      });
      return dripStatusPollIntervalMs({
        recipientAddress,
        statusData: query.state.data,
        sessionPost: effectivePost,
        pollStartedAtMs: tracker?.startedAtMs ?? sessionStartedAtMs,
        pollAttempts: tracker?.attempts ?? 0,
      });
    },
  });

  const sessionPost = resolveActiveSessionPost({
    postState,
    recipientAddress,
    statusData: statusQuery.data,
    statusUpdatedAtMs: statusQuery.dataUpdatedAt,
  });

  // Resolve the active drip record: prefer polled status.lastDrip once it catches up to a 202 pending or 502 drip-unknown drip.
  const activeDrip: DripRecord | undefined = useMemo(() => {
    const polledLast = statusQuery.data?.lastDrip;
    if (sessionPost?.ok) {
      if (sessionPost.drip.status !== "pending") return sessionPost.drip;
      if (polledLast && (!sessionPost.drip.id || !polledLast.id || polledLast.id === sessionPost.drip.id)) {
        return polledLast;
      }
      return sessionPost.drip;
    }
    if (sessionPost && !sessionPost.ok && sessionPost.error === "drip-unknown") {
      if (polledLast && (!sessionPost.drip?.id || !polledLast.id || polledLast.id === sessionPost.drip.id)) {
        return polledLast;
      }
      return sessionPost.drip;
    }
    if (recipientAddress && (polledLast?.status === "pending" || polledLast?.status === "unknown")) {
      return polledLast;
    }
    return undefined;
  }, [sessionPost, statusQuery.data?.lastDrip, recipientAddress]);

  const settledDrip = activeDrip && (activeDrip.status === "confirmed" || activeDrip.status === "partial") ? activeDrip : undefined;

  const tokenAddresses = useMemo(() => {
    const seen = new Set<string>();
    const addrs: Address[] = [];
    for (const t of config.tokens) {
      const k = t.address.toLowerCase();
      if (!seen.has(k)) {
        seen.add(k);
        addrs.push(t.address);
      }
    }
    for (const a of statusQuery.data?.amounts ?? []) {
      if (a.contract) {
        const k = a.contract.toLowerCase();
        if (!seen.has(k)) {
          seen.add(k);
          addrs.push(a.contract);
        }
      }
    }
    return addrs;
  }, [config.tokens, statusQuery.data?.amounts]);

  const walletBalances = useWalletTokenBalances(config, settledDrip ? recipientAddress : undefined, tokenAddresses);
  const nativeBalanceQuery = useQuery<bigint>({
    queryKey: ["dripNativeBalance", config.id, recipientAddress?.toLowerCase()],
    enabled: Boolean(client && recipientAddress && settledDrip),
    queryFn: () => client!.getBalance({ address: recipientAddress! }),
  });

  // Refresh balances and notify parent once when a 202 pending drip finishes settling via polling.
  const settledKey = settledDrip ? `${recipientAddress?.toLowerCase()}:${settledDrip.id ?? settledDrip.status}` : undefined;
  useEffect(() => {
    if (!settledKey || notifiedSettleRef.current === settledKey) return;
    notifiedSettleRef.current = settledKey;
    void queryClient.invalidateQueries();
    onClaimed?.();
  }, [settledKey, queryClient, onClaimed]);

  const effectiveSiteKey = statusQuery.data?.turnstileSiteKey ?? drip.turnstileSiteKey;
  const showTurnstile = shouldShowDripTurnstile({
    siteKey: effectiveSiteKey,
    statusData: statusQuery.data,
    sessionPost,
    activeDrip,
    recipientAddress,
  });

  const handleAddressChange = useCallback((next: string) => {
    setCustomAddress(next);
    setSubmitError(undefined);
    setPollTimedOutKey(undefined);
    pollTrackerRef.current = null;
    retryKeyRef.current = null;
  }, []);

  const handleUseConnectedWallet = useCallback(() => {
    setCustomAddress(null);
    setSubmitError(undefined);
    setPollTimedOutKey(undefined);
    pollTrackerRef.current = null;
    retryKeyRef.current = null;
  }, []);

  const handleRequestDrip = useCallback(async () => {
    if (!recipientAddress || submitting) return;
    if (effectiveSiteKey && !turnstileToken) return;
    setSubmitting(true);
    setSubmitError(undefined);
    setPostState(undefined);
    setPollTimedOutKey(undefined);
    pollTrackerRef.current = null;

    const idempotencyKey =
      retryKeyRef.current && retryKeyRef.current.address.toLowerCase() === recipientAddress.toLowerCase()
        ? retryKeyRef.current.key
        : generateIdempotencyKey();
    retryKeyRef.current = { address: recipientAddress, key: idempotencyKey };

    try {
      const outcome = await requestDrip(config, {
        address: recipientAddress,
        turnstileToken: turnstileToken ?? "",
        idempotencyKey,
      });
      setPostState({ recipient: recipientAddress, result: outcome, startedAtMs: Date.now() });

      if (outcome.ok) {
        retryKeyRef.current = null;
        if (outcome.drip.status === "confirmed" || outcome.drip.status === "partial") {
          void queryClient.invalidateQueries();
          await Promise.all([
            statusQuery.refetch(),
            nativeBalanceQuery.refetch(),
            walletBalances.refetch(),
          ]);
        } else {
          // HTTP 202 pending: refetch status immediately and let refetchInterval poll until settled.
          await statusQuery.refetch();
        }
      } else {
        if (!isRetryableDripError(outcome.error)) {
          retryKeyRef.current = null;
        }
        if (
          isCooldownReason(outcome.error) ||
          isDripServiceOff(outcome.error) ||
          outcome.error === "drip-reverted" ||
          outcome.error === "drip-unknown"
        ) {
          await statusQuery.refetch();
        }
      }
    } catch (err) {
      // Preserve retryKeyRef on network failures so retrying reuses the exact idempotencyKey.
      setSubmitError(errorMessage(err));
    } finally {
      setSubmitting(false);
      setTurnstileToken(undefined);
      setTurnstileResetNonce((n) => n + 1);
    }
  }, [
    recipientAddress,
    submitting,
    effectiveSiteKey,
    turnstileToken,
    config,
    queryClient,
    statusQuery,
    nativeBalanceQuery,
    walletBalances,
  ]);

  const walletBalanceSummary = settledDrip
    ? formatWalletSummary(config, nativeBalanceQuery.data, walletBalances.data)
    : undefined;
  const pollTimedOut = Boolean(pollScopeKey && pollTimedOutKey === pollScopeKey);

  return (
    <DripCardView
      config={config}
      addressInput={addressInput}
      onAddressChange={handleAddressChange}
      connectedAccount={account}
      onUseConnectedWallet={handleUseConnectedWallet}
      status={statusQuery.data}
      loading={statusQuery.isLoading}
      readError={statusQuery.error ? errorMessage(statusQuery.error) : undefined}
      submitting={submitting}
      postResult={sessionPost}
      activeDrip={activeDrip}
      pollTimedOut={pollTimedOut}
      checkingStatus={statusQuery.isFetching}
      submitError={submitError}
      requiresTurnstile={Boolean(effectiveSiteKey)}
      turnstileReady={Boolean(turnstileToken)}
      turnstileSlot={
        showTurnstile && effectiveSiteKey ? (
          <TurnstileWidget
            siteKey={effectiveSiteKey}
            action={TURNSTILE_DRIP_ACTION}
            resetNonce={turnstileResetNonce}
            onToken={setTurnstileToken}
          />
        ) : undefined
      }
      walletBalanceSummary={walletBalanceSummary}
      contextNote={contextNote}
      onRequestDrip={() => void handleRequestDrip()}
      onRetry={() => {
        void statusQuery.refetch();
      }}
      secondary={secondary}
      variant={variant}
    />
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Secondary on-chain TestnetFaucet fallback (only on chains where no drip exists, e.g. Base Sepolia)
// ---------------------------------------------------------------------------------------------------------------------

export interface FaucetCardViewProps {
  config: ChainConfig;
  account?: Address;
  onChain: boolean;
  status?: FaucetStatus;
  loading?: boolean;
  readError?: string;
  txState: TxState;
  claimError?: string;
  cancelled?: boolean;
  /**
   * The connected wallet's native gas balance on `config.id`. Required so every caller decides: `undefined` means
   * unknown or still loading and `0n` means empty. Claim and the network switch stay off until it is known and above zero.
   */
  nativeBalance: bigint | undefined;
  onClaim: () => void;
  onSwitchChain?: () => void;
  onRetry?: () => void;
  /** "card" for Home and Vault deposit area; "inline" inside DepositForm or TestFundsModal. */
  variant?: "card" | "inline";
}

/**
 * Secondary contract-claim fallback card rendered only on testnet chains without a drip API.
 * Framed clearly as "Already have gas? Claim test tokens directly from the faucet contract."
 * Renders nothing on mainnets or chains without a configured faucet contract.
 */
export function FaucetCardView({
  config,
  account,
  onChain,
  status,
  loading = false,
  readError,
  txState,
  claimError,
  cancelled = false,
  nativeBalance,
  onClaim,
  onSwitchChain,
  onRetry,
  variant = "card",
}: FaucetCardViewProps) {
  if (!faucetAddress(config)) return null;

  const state = status?.state;
  const awaitingReceipt =
    txState.status === "signing" || txState.status === "pending" || txState.status === "unconfirmed";
  const pendingHash = txState.status === "pending" ? txState.hash : undefined;
  const confirmedHash = txState.status === "confirmed" ? txState.hash : undefined;
  const unconfirmedHash = txState.status === "unconfirmed" ? txState.hash : undefined;
  const failedHash = txState.status === "failed" ? txState.hash : undefined;

  const wrongChain = Boolean(account && !onChain);
  const gasUnknown = Boolean(account) && nativeBalance === undefined;
  const zeroGas = Boolean(account) && nativeBalance !== undefined && !hasNativeGas(nativeBalance);
  const gasReady = Boolean(account) && hasNativeGas(nativeBalance);
  const blockedByContract =
    state?.status === "paused" ||
    state?.status === "empty" ||
    Boolean(account && state?.status === "cooldown");
  const dailyCooldown = status ? status.cooldownSeconds === 86_400n : true;
  const cooldownLabel = dailyCooldown ? "Claimed today" : "Limit reached";

  const badge: { label: string; kind: "success" | "info" | "warning" | "neutral" } =
    txState.status === "signing"
      ? { label: "Confirm in wallet", kind: "info" }
      : txState.status === "pending"
        ? { label: "Pending", kind: "info" }
        : txState.status === "unconfirmed"
          ? { label: "Checking receipt", kind: "warning" }
          : state?.status === "paused"
            ? { label: "Paused", kind: "neutral" }
            : state?.status === "empty"
              ? { label: "Empty", kind: "warning" }
              : account && state?.status === "cooldown"
                ? { label: cooldownLabel, kind: "info" }
                : !account
                  ? { label: "Connect wallet", kind: "neutral" }
                  : zeroGas
                    ? { label: "Need test gas", kind: "warning" }
                    : wrongChain
                      ? { label: "Wrong network", kind: "warning" }
                      : (loading && !status) || gasUnknown
                        ? { label: "Checking…", kind: "neutral" }
                        : state?.status === "ready"
                          ? { label: "Ready", kind: "success" }
                          : { label: "Testnet", kind: "info" };

  const offerLine = status
    ? formatFaucetOffer(status.payouts, status.cooldownSeconds)
    : `Get test tokens to try Frog Farm on ${config.name}.`;

  const cooldownLine =
    account && state?.status === "cooldown"
      ? `Come back after ${formatCooldownTime(state.nextClaimAt)}.`
      : undefined;
  const emptyTokenSymbol =
    state?.status === "empty" ? state.payout.info?.symbol ?? shortAddress(state.payout.token) : undefined;

  const disabledReason =
    txState.status === "unconfirmed"
      ? "Your last claim is still waiting for confirmation."
      : !account
        ? "Connect your wallet to claim test tokens."
        : zeroGas && !blockedByContract
          ? renderPlanCatalogLine("plan-test-funds-zero-gas-blocked", [
              { key: "gas", kind: "symbol", value: config.nativeSymbol },
            ])
          : gasUnknown && !blockedByContract
            ? renderPlanCatalogLine("plan-test-funds-gas-checking", [
                { key: "gas", kind: "symbol", value: config.nativeSymbol },
                { key: "network", kind: "symbol", value: config.name },
              ])
            : wrongChain && !onSwitchChain
              ? `Use ${config.name} in your wallet to claim.`
              : undefined;

  const claimButtonLabel =
    txState.status === "signing"
      ? "Confirm in wallet…"
      : txState.status === "pending"
        ? "Claiming tokens…"
        : txState.status === "unconfirmed"
          ? "Waiting for receipt…"
          : state?.status === "paused"
            ? "Faucet paused"
            : state?.status === "empty"
              ? "Faucet empty"
              : account && state?.status === "cooldown"
                ? cooldownLabel
                : "Claim test tokens";

  const canClickClaim = Boolean(account && onChain && gasReady && state?.status === "ready" && !awaitingReceipt);
  const showSwitchButton = Boolean(wrongChain && gasReady && !blockedByContract && !awaitingReceipt && onSwitchChain);

  const explorerName = explorerLabel(config);
  const pendingUrl = pendingHash ? explorerUrl(config, "tx", pendingHash) : undefined;
  const confirmedUrl = confirmedHash ? explorerUrl(config, "tx", confirmedHash) : undefined;
  const unconfirmedUrl = unconfirmedHash ? explorerUrl(config, "tx", unconfirmedHash) : undefined;
  const failedUrl = failedHash ? explorerUrl(config, "tx", failedHash) : undefined;
  const showBaseSepoliaGasLink = config.testnet && config.id === BASE_SEPOLIA_CHAIN_ID;

  const dataState =
    txState.status === "unconfirmed"
      ? "unconfirmed"
      : !account
        ? "disconnected"
        : zeroGas && !blockedByContract
          ? "zero-gas"
          : gasUnknown && !blockedByContract
            ? "checking-gas"
            : wrongChain && !blockedByContract
              ? "wrong-chain"
              : state?.status ?? (loading ? "loading" : readError ? "error" : "idle");

  const rootClass = variant === "inline" ? "barn-allow-step faucet-card faucet-card--inline" : "barn-hero-card faucet-card";

  return (
    <section
      className={rootClass}
      data-faucet-mode="contract"
      data-faucet-state={dataState}
      aria-label="Claim test tokens yourself"
    >
      <div className="faucet-card-row">
        <div className="faucet-card-main">
          <SpotArt asset={art.seedSatchel} className="faucet-card-art" />
          <div className="faucet-card-copy">
            <div className="faucet-card-head">
              <h3>Claim test tokens yourself</h3>
              <Status label={badge.label} kind={badge.kind} />
            </div>

            <p className="small muted">Already have gas? Claim test tokens directly from the faucet contract.</p>

            {account && loading && !status ? (
              <p className="small muted">Checking test token faucet on {config.name}…</p>
            ) : readError && !status ? (
              <p className="small muted">Could not read the test token faucet right now.</p>
            ) : state?.status === "paused" ? (
              <p className="small">The test token faucet is paused right now. Try again later.</p>
            ) : state?.status === "empty" ? (
              <p className="small">
                The faucet is out of <strong>{emptyTokenSymbol}</strong> right now. Try again later.
              </p>
            ) : account && state?.status === "cooldown" ? (
              <>
                <p className="small">
                  <strong>{cooldownLine}</strong>
                </p>
                <p className="small muted">{offerLine}</p>
              </>
            ) : wrongChain ? (
              <>
                <p className="small">{offerLine}</p>
                <p className="small muted">Use {config.name} in your wallet to claim.</p>
              </>
            ) : (
              <p className="small">{offerLine}</p>
            )}

            {showBaseSepoliaGasLink && (
              <p className="small muted faucet-gas-line">
                Need test ETH for network fees?{" "}
                <a
                  className="text-link"
                  href={BASE_SEPOLIA_GAS_FAUCET_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Base Sepolia faucet <Icon name="external" />
                </a>
              </p>
            )}
          </div>
        </div>

        <div className="faucet-card-actions">
          {readError && !status && onRetry ? (
            <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={onRetry}>
              Try again
            </button>
          ) : showSwitchButton ? (
            <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={onSwitchChain}>
              Use {config.name}
            </button>
          ) : (
            <button
              type="button"
              className="game-btn game-btn-wood game-btn-sm"
              disabled={!canClickClaim}
              onClick={onClaim}
            >
              <Icon name="sprout" /> {claimButtonLabel}
            </button>
          )}
          {!(txState.status === "signing" || txState.status === "pending") && !showSwitchButton && !canClickClaim && disabledReason && (
            <small className="barn-disabled-reason">{disabledReason}</small>
          )}
        </div>
      </div>

      {pendingHash && (
        <Notice kind="info">
          <strong>Claim submitted.</strong> Waiting for confirmation.{" "}
          {pendingUrl ? (
            <a className="text-link" href={pendingUrl} target="_blank" rel="noopener noreferrer">
              View on {explorerName} <Icon name="external" />
            </a>
          ) : (
            <span className="mono">{shortAddress(pendingHash)}</span>
          )}
        </Notice>
      )}

      {confirmedHash && (
        <Notice kind="success">
          <strong>Test tokens claimed.</strong> Your balances are refreshing.{" "}
          {confirmedUrl ? (
            <a className="text-link" href={confirmedUrl} target="_blank" rel="noopener noreferrer">
              View on {explorerName} <Icon name="external" />
            </a>
          ) : (
            <span className="mono">{shortAddress(confirmedHash)}</span>
          )}
        </Notice>
      )}

      {unconfirmedHash && txState.status === "unconfirmed" && (
        <Notice kind="warning">
          <div className="faucet-result-body">
            <span>
              <strong>Claim submitted, still waiting for confirmation.</strong>{" "}
              {unconfirmedUrl ? (
                <a className="text-link" href={unconfirmedUrl} target="_blank" rel="noopener noreferrer">
                  Check on {explorerName} <Icon name="external" />
                </a>
              ) : (
                <span className="mono">{shortAddress(unconfirmedHash)}</span>
              )}
            </span>
            {onRetry && (
              <div>
                <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={onRetry}>
                  Check status
                </button>
              </div>
            )}
          </div>
        </Notice>
      )}

      {cancelled && (
        <p className="small muted" role="status">
          <strong>You cancelled in your wallet. Nothing was sent.</strong>
        </p>
      )}

      {claimError && !cancelled && (
        <Notice kind="danger">
          {claimError}
          {failedUrl && (
            <>
              {" "}
              <a className="text-link" href={failedUrl} target="_blank" rel="noopener noreferrer">
                View on {explorerName} <Icon name="external" />
              </a>
            </>
          )}
        </Notice>
      )}
    </section>
  );
}

export interface SubmitFaucetClaimDeps {
  config: ChainConfig;
  account?: Address;
  onChain: boolean;
  /** Native gas balance on `config.id`. Required: `undefined` or `0n` fails closed before any wallet request. */
  nativeBalance: bigint | undefined;
  txState: TxState;
  statusData?: FaucetStatus;
  runTx: (chainId: number, send: () => Promise<Hex>) => Promise<TxOutcome>;
  getWalletConnection: () => { chainId?: number; address?: Address };
  simulateCall: (req: { account: Address; to: Address; data: Hex; value: bigint }) => Promise<unknown>;
  sendTx: (req: { chainId: number; account: Address; to: Address; data: Hex; value?: bigint }) => Promise<Hex>;
  refetchStatus: () => Promise<unknown>;
  resetTx: () => void;
  onClaimed?: () => void;
  onCancelled: () => void;
  onError: (message: string | undefined) => void;
}

/**
 * Pure claim orchestration used by `FaucetCardSession.handleClaim`:
 * blocks duplicate submits while signing/pending/unconfirmed, blocks wallets whose native gas is zero or not yet known
 * before touching the wallet,
 * verifies chain + wallet match, simulates via `client.call` and decodes reverts with `faucetErrorMessage`,
 * sends using exact `call.chainId` and `call.to`, and refetches status after confirmed, reverted, unconfirmed, or failed simulation.
 */
export async function submitFaucetClaim(deps: SubmitFaucetClaimDeps): Promise<TxOutcome | "blocked"> {
  const { config, account, onChain, nativeBalance, txState, statusData } = deps;
  if (
    !account ||
    !onChain ||
    !hasNativeGas(nativeBalance) ||
    txState.status === "signing" ||
    txState.status === "pending" ||
    txState.status === "unconfirmed"
  ) {
    return "blocked";
  }

  deps.onError(undefined);

  const call = buildFaucetClaim(config);
  const enrichedConfig = statusData
    ? {
        ...config,
        tokens: [
          ...config.tokens,
          ...statusData.payouts.flatMap((p) => (p.info ? [p.info] : [])),
        ],
      }
    : config;
  let userRejected = false;

  const outcome = await deps.runTx(call.chainId, async () => {
    const connection = deps.getWalletConnection();
    if (
      connection.chainId !== call.chainId ||
      !connection.address ||
      connection.address.toLowerCase() !== account.toLowerCase()
    ) {
      throw new Error(`Use ${config.name} in your wallet to claim test tokens.`);
    }
    try {
      await deps.simulateCall({ account, to: call.to, data: call.data, value: call.value });
    } catch (simErr) {
      const friendly = faucetErrorMessage(simErr, enrichedConfig);
      throw new Error(friendly ?? errorMessage(simErr));
    }
    try {
      return await deps.sendTx({
        chainId: call.chainId,
        account,
        to: call.to,
        data: call.data,
        value: call.value || undefined,
      });
    } catch (sendErr) {
      if (isWalletRejection(sendErr)) {
        userRejected = true;
        throw sendErr;
      }
      const friendly = faucetErrorMessage(sendErr, enrichedConfig);
      throw friendly ? new Error(friendly) : sendErr;
    }
  });

  if (userRejected) {
    deps.onCancelled();
    deps.resetTx();
    return outcome;
  }

  if (outcome.kind === "confirmed") {
    await deps.refetchStatus();
    deps.onClaimed?.();
    return outcome;
  }

  if (outcome.kind === "reverted") {
    deps.onError("The faucet claim reverted on-chain. Check your cooldown and try again.");
    await deps.refetchStatus();
    return outcome;
  }

  // Refresh chain state after unconfirmed sends and failed simulations (e.g. cooldown/paused/empty) too.
  await deps.refetchStatus();
  return outcome;
}

function FaucetCardSession({
  config,
  faucet,
  account,
  onChain,
  variant,
  onClaimed,
}: {
  config: ChainConfig;
  faucet: Address;
  account?: Address;
  onChain: boolean;
  variant: "card" | "inline";
  onClaimed?: () => void;
}) {
  const client = usePublicClient({ chainId: config.id });
  const wagmi = useConfig();
  const { mutate: switchChain } = useSwitchChain();
  const tx = useTx();
  const [claimError, setClaimError] = useState<string>();
  const [cancelled, setCancelled] = useState(false);

  const txIsUnconfirmed = tx.state.status === "unconfirmed";

  const statusQuery = useQuery<FaucetStatus>({
    queryKey: ["faucetStatus", config.id, faucet.toLowerCase(), account?.toLowerCase() ?? "guest"],
    enabled: Boolean(client),
    queryFn: () => readEnrichedFaucetStatus(client!, config, account),
    refetchInterval: (query) => {
      if (txIsUnconfirmed) return UNCONFIRMED_POLL_INTERVAL_MS;
      const current = query.state.data?.state;
      if (current?.status === "cooldown") return cooldownRefetchIntervalMs(current.nextClaimAt);
      return false;
    },
  });

  // The guard reads the wallet's native gas on this chain itself, so no caller can forget it. Shares the cache key with
  // useTestnetWalletFunds and useLowGasContext; polls only while the balance reads exactly zero.
  const nativeQuery = useNativeGasBalance(config, account, { pollWhileZero: ZERO_GAS_POLL_INTERVAL_MS });
  const nativeBalance = nativeQuery.data;
  const gasReady = hasNativeGas(nativeBalance);

  // If an unconfirmed claim subsequently lands on-chain (cooldown observed on poll), clear unconfirmed and refresh balances.
  const resetTx = tx.reset;
  useEffect(() => {
    if (!txIsUnconfirmed || statusQuery.data?.state.status !== "cooldown") return;
    resetTx();
    onClaimed?.();
  }, [txIsUnconfirmed, statusQuery.data?.state.status, resetTx, onClaimed]);

  const handleClaim = useCallback(async () => {
    if (!client) return;
    setCancelled(false);
    await submitFaucetClaim({
      config,
      account,
      onChain,
      nativeBalance,
      txState: tx.state,
      statusData: statusQuery.data,
      runTx: tx.run,
      getWalletConnection: () => getConnection(wagmi),
      simulateCall: (req) => client.call(req),
      sendTx: (req) => sendTransaction(wagmi, req),
      refetchStatus: () => statusQuery.refetch(),
      resetTx: tx.reset,
      onClaimed,
      onCancelled: () => setCancelled(true),
      onError: setClaimError,
    });
  }, [account, onChain, nativeBalance, client, config, tx, wagmi, statusQuery, onClaimed]);

  const handleRetry = useCallback(async () => {
    if (tx.state.status === "unconfirmed" && client) {
      try {
        const receipt = await client.getTransactionReceipt({ hash: tx.state.hash });
        if (receipt.status === "success") {
          tx.reset();
          await statusQuery.refetch();
          onClaimed?.();
          return;
        }
        if (receipt.status === "reverted") {
          tx.reset();
          setClaimError("The faucet claim reverted on-chain. Check your cooldown and try again.");
          await statusQuery.refetch();
          return;
        }
      } catch {
        // Receipt still unavailable; fall through to refresh status.
      }
    }
    await statusQuery.refetch();
  }, [tx, client, statusQuery, onClaimed]);

  const displayedError =
    claimError ?? (tx.state.status === "failed" && !cancelled ? tx.state.error : undefined);

  return (
    <FaucetCardView
      config={config}
      account={account}
      onChain={onChain}
      status={statusQuery.data}
      loading={statusQuery.isLoading}
      readError={statusQuery.error ? errorMessage(statusQuery.error) : undefined}
      txState={tx.state}
      claimError={displayedError}
      cancelled={cancelled}
      nativeBalance={nativeBalance}
      onClaim={() => void handleClaim()}
      onSwitchChain={() => {
        if (gasReady) switchChain({ chainId: config.id as SupportedChainId });
      }}
      onRetry={() => void handleRetry()}
      variant={variant}
    />
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Unified testnet funding entry point & create-vault low-HBAR helper
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Connected or pre-connect testnet funding card.
 * Uses the address-input drip API ("Send test funds", no wallet connection or signature required) when
 * a drip API is configured for the chain, and falls back to the secondary on-chain `TestnetFaucet.claim()`
 * path only on chains where no drip exists. Renders nothing on mainnets.
 */
export function FaucetCard({
  variant = "card",
  contextNote,
  onClaimed,
  secondary = false,
}: {
  variant?: "card" | "inline";
  contextNote?: string;
  onClaimed?: () => void;
  /** Renders "Send test funds" in wood, for screens where another button is the one gold action. */
  secondary?: boolean;
}) {
  const { config, account, walletChainId } = useFarm();

  const drip = dripConfig(config);
  if (drip) {
    return (
      <DripCardSession
        key={`drip:${config.id}:${account?.toLowerCase() ?? "guest"}`}
        config={config}
        drip={drip}
        account={account}
        variant={variant}
        contextNote={contextNote}
        onClaimed={onClaimed}
        secondary={secondary}
      />
    );
  }

  const faucet = faucetAddress(config);
  if (!faucet) return null;

  const onChain = Boolean(account && walletChainId === config.id);

  return (
    <FaucetCardSession
      key={`faucet:${config.id}:${account?.toLowerCase() ?? "none"}`}
      config={config}
      faucet={faucet}
      account={account}
      onChain={onChain}
      variant={variant}
      onClaimed={onClaimed}
    />
  );
}

/**
 * Shared low-HBAR check hook for create-vault and deposit flows on Hedera testnet.
 * Returns undefined unless the drip API is active, the chain uses HBAR, and the wallet holds under 6 HBAR.
 */
export function useLowGasContext(config: ChainConfig, account?: Address): {
  lowGas: boolean;
  balanceLabel?: string;
  refetch: () => void;
} {
  const drip = dripConfig(config);
  const enabled = Boolean(drip && account && config.nativeSymbol === "HBAR");
  const balanceQuery = useNativeGasBalance(config, account, { enabled });

  const lowGas = enabled && needsVaultCreationFunds(config, balanceQuery.data);
  const balanceLabel = lowGas && balanceQuery.data !== undefined ? formatNativeBalance(balanceQuery.data, config) : undefined;
  const refetch = useCallback(() => {
    void balanceQuery.refetch();
  }, [balanceQuery]);

  return { lowGas, balanceLabel, refetch };
}

/**
 * Create-vault helper: when Hedera testnet's drip API is enabled and the connected wallet holds
 * under 6 HBAR (vault creation costs about 5 HBAR), shows the inline "Send test funds" drip card.
 */
export function VaultCreationDripCard({ onFunded }: { onFunded?: () => void }) {
  const { config, account } = useFarm();
  const { lowGas, balanceLabel, refetch } = useLowGasContext(config, account);
  if (!lowGas || !balanceLabel) return null;

  const contextNote = `Creating a vault uses about 5 HBAR. Your wallet has ${balanceLabel}.`;

  return (
    <FaucetCard
      variant="inline"
      contextNote={contextNote}
      onClaimed={() => {
        refetch();
        onFunded?.();
      }}
    />
  );
}
