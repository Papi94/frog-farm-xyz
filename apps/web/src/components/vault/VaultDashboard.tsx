"use client";

import Link from "next/link";
import { useMemo, useState, type ReactNode } from "react";
import type { Address } from "viem";
import { Icon } from "@/components/icons";
import { EndStateCard } from "@/components/money/EndStateCard";
import { deriveEndStateKind, formatUtcDateTime } from "@/components/money/format";
import { MoneyActions } from "@/components/money/MoneyActions";
import { MoneyTiles } from "@/components/money/MoneyTiles";
import { PlanResults } from "@/components/money/PlanResults";
import type { HistoryRange, MoneyActionKind, PlanFill } from "@/components/money/types";
import { DEFAULT_CHART_RANGES, ValueChart } from "@/components/money/ValueChart";
import { PlanStory } from "@/components/plan/PlanStory";
import { proofSignerLabel } from "@/components/plan/catalogAdapter";
import type { ReportPayloadV2 } from "@/components/plan/types";
import { EmptyState, explorerUrl, Notice, Status } from "@/components/ui";
import { ReadError, Skeleton } from "@/components/VaultGate";
import type { ChainConfig } from "@/config/chains";
import { detailsAccess } from "@/lib/auth/gated";
import type { WalletSessionState } from "@/lib/auth/session";
import type { TokenPricing } from "@/lib/chainReads";
import { formatTokenAmount, shortAddress } from "@/lib/format";
import type { GroupedActivityItem } from "@/lib/indexer/activity";
import type { Heartbeat, VaultHistory, VaultSummary } from "@/lib/indexer/generated";
import type { HeartbeatReport } from "@/lib/indexer/heartbeat";
import type { PlanLiveness } from "@/lib/indexer/liveness";
import { planActions } from "@/lib/money/actions";
import type { TakeProfitValuationState } from "@/components/plan/TakeProfitBar";
import {
  deriveTakeProfitValuation,
  detectStaleSummary,
  indexVerifiedReports,
  matchingSettingsHashForPlan,
  resolveTradeSide,
  selectLatestVerifiedReport,
  toPlanSummary,
  toSummaryV1,
} from "./vaultAdapters";
import {
  VaultActivityFeed,
  type ActivityFeedStatus,
  type ActivityTokenMeta,
} from "./VaultActivityFeed";

export type ViewStatus =
  | "loading"
  | "ready"
  | "not-available"
  | "not-configured"
  | "unknown-vault"
  | "error";

export interface SummaryViewProps {
  status: ViewStatus;
  data?: VaultSummary;
  indexedBlock?: number;
  unavailableMessage?: string;
  errorMessage?: string;
  refetchError?: string;
  retrying?: boolean;
  onRetry?: () => void;
}

export interface HeartbeatViewProps {
  status: ViewStatus;
  data?: Heartbeat;
  verifiedReports: readonly HeartbeatReport[];
  verifiedLiveness: PlanLiveness | null;
  proofsPending?: boolean;
  proofError?: string;
  sessionAddress?: Address;
  unavailableMessage?: string;
  errorMessage?: string;
  retrying?: boolean;
  onRetry?: () => void;
}

export interface HistoryViewProps {
  status: ViewStatus;
  data?: VaultHistory;
  range: HistoryRange;
  onRangeChange?: (range: HistoryRange) => void;
  unavailableMessage?: string;
  errorMessage?: string;
  retrying?: boolean;
  onRetry?: () => void;
}

export interface FillsViewProps {
  status: ViewStatus | "idle";
  fills?: readonly PlanFill[];
  unavailableMessage?: string;
  errorMessage?: string;
  retrying?: boolean;
  onRetry?: () => void;
}

export interface ActivityViewProps {
  status: ActivityFeedStatus;
  items: readonly GroupedActivityItem[];
  sessionAddress?: Address;
  unavailableMessage?: string;
  errorMessage?: string;
  retrying?: boolean;
  onRetry?: () => void;
}

export type OriginStatusView =
  | { status: "checking" }
  | { status: "verified" }
  | { status: "error"; message: string; retrying?: boolean; onRetry?: () => void }
  | {
      status: "unverified";
      partial?: boolean;
      reason: string;
      vault: string;
      remembered?: boolean;
      onForget?: () => void;
    };

export interface VaultMoneyHeaderProps {
  config: ChainConfig;
  vaultName: string;
  nowSeconds: bigint;
  summary: SummaryViewProps;
  origin?: OriginStatusView;
  onDeposit?: () => void;
  depositHref?: string;
  withdrawHref?: string;
  onRefreshAll?: () => void;
  /** Live on-chain vault hero shown while /summary is loading, unavailable, or errored. */
  fallbackHero?: ReactNode;
  /** Optional browser-verified latest v2 report payload for header cooldown detail. */
  latestReport?: ReportPayloadV2 | null;
  /** Grant ID from latestReport's verified signed envelope; the detail needs it to equal plan.latest.grantId. */
  latestReportGrantId?: string | null;
  /** Vault from latestReport's verified signed envelope; the detail needs it to equal the summary vault. */
  latestReportVault?: string | null;
  /** Owner wallet address when latestReport came from an authenticated include-mode read. */
  payloadSessionAddress?: Address | null;
  /** Current wallet sign-in session for gating authenticated owner payloads. */
  walletSession?: WalletSessionState;
  /** True only when the connected wallet owns this vault; otherwise the header shows the vault view only. */
  viewerIsOwner?: boolean;
  /** Other live limits on the vault from chain reads; undefined while unknown. */
  otherLimitsText?: string | null;
}

export interface VaultOverviewContentProps {
  /** True only when the connected wallet owns this vault; otherwise owner money actions are hidden. */
  viewerIsOwner?: boolean;
  config: ChainConfig;
  vaultName: string;
  nowSeconds: bigint;
  summary: SummaryViewProps;
  heartbeat: HeartbeatViewProps;
  history: HistoryViewProps;
  fills: FillsViewProps;
  activity: ActivityViewProps;
  originStatus?: OriginStatusView["status"];
  tokens?: readonly ActivityTokenMeta[];
  /** Live on-chain per-token pricing keyed by lowercase address (used to surface Not priced in TakeProfitBar). */
  tokenPricing?: ReadonlyMap<string, TokenPricing>;
  verifiedActivityReports?: ReadonlyMap<string, HeartbeatReport>;
  onMoneyAction?: (action: MoneyActionKind) => void;
  actionHrefs?: Partial<Record<MoneyActionKind, string>>;
  onStopOverlap?: () => void;
  hireHref: string;
  pairAgentHref?: string;
  balancesHref?: string;
  onOpenFullActivity?: () => void;
  fullActivityHref?: string;
  onOpenBalances?: () => void;
  walletCancelled?: boolean;
  /** Wallet sign-in session state for rendering withheld private details placeholders. */
  walletSession?: WalletSessionState;
  /** Opens the Wallet Sign-In prompt when withheld details require owner sign-in. */
  onSignIn?: () => void;
}

export interface VaultDashboardProps extends VaultOverviewContentProps {
  origin?: OriginStatusView;
  onDeposit?: () => void;
  depositHref?: string;
  withdrawHref?: string;
  onRefreshAll?: () => void;
  fallbackHero?: ReactNode;
}

const CHART_RANGES: readonly HistoryRange[] = DEFAULT_CHART_RANGES;
const CHART_RANGE_LABELS: Record<HistoryRange, string> = {
  "24h": "24H",
  "7d": "7D",
  "30d": "30D",
  all: "All",
};

function renderOriginBadge(origin?: OriginStatusView): ReactNode {
  if (!origin) return null;
  switch (origin.status) {
    case "checking":
      return <Status label="Checking origin…" kind="info" />;
    case "verified":
      return <Status label="Origin verified" kind="success" />;
    case "error":
      return <Status label="Origin check failed" kind="warning" />;
    case "unverified":
      return <Status label="Unverified vault" kind="danger" />;
  }
}

function renderOriginAlert(origin?: OriginStatusView): ReactNode {
  if (!origin) return null;
  if (origin.status === "error") {
    return (
      <Notice kind="warning">
        <div className="vault-dash-notice-row">
          <p>
            <strong>Could not check the vault&apos;s factory origin.</strong> {origin.message}{" "}
            Owner actions stay off until origin verification succeeds.
          </p>
          {origin.onRetry && (
            <button
              type="button"
              className="btn btn-secondary btn-small"
              disabled={origin.retrying}
              onClick={origin.onRetry}
            >
              {origin.retrying ? "Retrying…" : "Retry"}
            </button>
          )}
        </div>
      </Notice>
    );
  }
  if (origin.status === "unverified") {
    return (
      <Notice kind={origin.partial ? "warning" : "danger"}>
        <div className="stack">
          <p>
            <strong>
              {origin.partial
                ? "Could not verify the vault's factory origin."
                : "Not a Frog Farm vault from the configured factory."}
            </strong>{" "}
            <span className="mono break">{origin.vault}</span>
          </p>
          <p>{origin.reason}</p>
          <p>Owner actions stay off until a VaultCreated event from the configured factory is found.</p>
          <div className="actions">
            {origin.remembered && origin.onForget && (
              <button type="button" className="game-btn game-btn-danger game-btn-sm" onClick={origin.onForget}>
                Forget this address
              </button>
            )}
            <Link className="btn btn-secondary btn-small" href="/">
              Back to your vaults
            </Link>
          </div>
        </div>
      </Notice>
    );
  }
  return null;
}

/**
 * Money-first top summary for a vault: renders MoneyTiles when /summary is available,
 * with explicit stale-data and refresh-error banners, or falls back honestly to live RPC state.
 */
export function VaultMoneyHeader({
  config,
  vaultName,
  nowSeconds,
  summary,
  origin,
  onDeposit,
  depositHref,
  withdrawHref,
  onRefreshAll,
  fallbackHero,
  latestReport = null,
  latestReportGrantId = null,
  latestReportVault = null,
  payloadSessionAddress = null,
  walletSession,
  viewerIsOwner = true,
  otherLimitsText,
}: VaultMoneyHeaderProps) {
  const summaryV1 = useMemo(
    () => (summary.data ? toSummaryV1(summary.data) : null),
    [summary.data],
  );
  const stale = useMemo(
    () =>
      summary.data
        ? detectStaleSummary(summary.data, nowSeconds, summary.indexedBlock)
        : null,
    [summary.data, nowSeconds, summary.indexedBlock],
  );
  const originBadge = renderOriginBadge(origin);
  const originAlert = renderOriginAlert(origin);
  const actionsDisabledByOrigin = origin?.status !== "verified";

  if (summary.status === "ready" && summaryV1 && summary.data) {
    return (
      <div
        className="stack vault-dash-header"
        data-summary-status="ready"
        data-origin-status={origin?.status ?? "unspecified"}
      >
        <MoneyTiles
          summary={summaryV1}
          vaultName={vaultName}
          nowSeconds={nowSeconds > 0n ? nowSeconds.toString() : summary.data.asOf.time}
          onDeposit={actionsDisabledByOrigin ? undefined : onDeposit}
          depositHref={actionsDisabledByOrigin ? undefined : depositHref}
          withdrawHref={actionsDisabledByOrigin ? undefined : withdrawHref}
          explorerBaseUrl={config.chain.blockExplorers?.default.url}
          viewerIsOwner={viewerIsOwner}
          otherLimitsText={otherLimitsText}
          feeds={config.tokens.flatMap((token) =>
            token.feed
              ? [
                  {
                    token: token.address,
                    address: token.feed.address,
                    description: token.feed.description,
                    heartbeatSeconds: token.feed.heartbeatSeconds,
                  },
                ]
              : [],
          )}
          originBadge={originBadge}
          latestReport={latestReport}
          latestReportGrantId={latestReportGrantId}
          latestReportVault={latestReportVault}
          payloadSessionAddress={payloadSessionAddress}
          walletSession={walletSession}
        />

        {originAlert}

        {stale?.isIndexerStale && stale.detail && (
          <Notice kind="warning">
            <div className="vault-dash-notice-row">
              <p>
                <strong>Vault summary is behind the latest chain block.</strong> {stale.detail}
              </p>
              {(onRefreshAll || summary.onRetry) && (
                <button
                  type="button"
                  className="btn btn-secondary btn-small"
                  disabled={summary.retrying}
                  onClick={onRefreshAll ?? summary.onRetry}
                >
                  {summary.retrying ? "Refreshing…" : "Refresh"}
                </button>
              )}
            </div>
          </Notice>
        )}

        {summary.refetchError && (
          <Notice kind="warning">
            <div className="vault-dash-notice-row">
              <p>
                <strong>Latest refresh failed.</strong> Showing indexed block {summary.data.asOf.block} at{" "}
                {formatUtcDateTime(summary.data.asOf.time)}. {summary.refetchError}
              </p>
              {summary.onRetry && (
                <button
                  type="button"
                  className="btn btn-secondary btn-small"
                  disabled={summary.retrying}
                  onClick={summary.onRetry}
                >
                  {summary.retrying ? "Retrying…" : "Try again"}
                </button>
              )}
            </div>
          </Notice>
        )}
      </div>
    );
  }

  return (
    <div
      className="stack vault-dash-header"
      data-summary-status={summary.status}
      data-origin-status={origin?.status ?? "unspecified"}
    >
      {fallbackHero ? (
        <>
          {fallbackHero}
          {originBadge && (
            <div className="vault-dash-origin-bar" aria-label="Factory origin verification status">
              {originBadge}
            </div>
          )}
        </>
      ) : (
        <div className="vault-dash-origin-bar" aria-label="Vault header">
          <h1>{vaultName}</h1>
          {originBadge}
        </div>
      )}

      {originAlert}

      {summary.status === "loading" && (
        <Skeleton label="Loading vault summary and money totals" />
      )}

      {summary.status === "error" && (
        <ReadError
          title="Vault summary read failed"
          retrying={Boolean(summary.retrying)}
          onRetry={summary.onRetry ?? (() => undefined)}
        >
          {summary.errorMessage ?? "Could not read vault summary from the indexer."}
        </ReadError>
      )}

      {(summary.status === "not-available" ||
        summary.status === "not-configured" ||
        summary.status === "unknown-vault") && (
        <Notice kind="info">
          <div className="vault-dash-notice-row">
            <p>
              <strong>Vault summary is not available yet.</strong>{" "}
              {summary.unavailableMessage ??
                "This indexer view is not available yet."}{" "}
              Live on-chain token balances, permissions, and owner controls remain ready below.
            </p>
            {summary.status !== "not-configured" && summary.onRetry && (
              <button
                type="button"
                className="btn btn-secondary btn-small"
                disabled={summary.retrying}
                onClick={summary.onRetry}
              >
                {summary.retrying ? "Checking…" : "Check again"}
              </button>
            )}
          </div>
        </Notice>
      )}
    </div>
  );
}

/**
 * Money-first Overview tab body: EndStateCard when applicable, PlanStory with single TakeProfitBar,
 * ValueChart, PlanResults, MoneyActions gated by C3 planActions, and compact VaultActivityFeed preview.
 */
export function VaultOverviewContent({
  config,
  nowSeconds,
  summary,
  heartbeat,
  history,
  fills,
  activity,
  originStatus,
  tokens,
  tokenPricing,
  verifiedActivityReports,
  onMoneyAction,
  actionHrefs,
  onStopOverlap,
  hireHref,
  pairAgentHref,
  onOpenFullActivity,
  fullActivityHref,
  onOpenBalances,
  walletCancelled = false,
  walletSession,
  onSignIn,
  viewerIsOwner = true,
}: VaultOverviewContentProps) {
  const [dismissedEndStateKey, setDismissedEndStateKey] = useState<string | null>(null);
  const [holdingNote, setHoldingNote] = useState(false);

  const summaryData = summary.data;
  const originVerified = originStatus === "verified";
  const summaryV1 = useMemo(
    () => (summaryData ? toSummaryV1(summaryData) : null),
    [summaryData],
  );
  const allowedActions = useMemo(
    () => (summaryData ? planActions(summaryData) : undefined),
    [summaryData],
  );

  const plan = summaryData?.plan ?? null;
  const sameHeartbeatPlan = Boolean(
    plan &&
      heartbeat.data?.planId &&
      heartbeat.data.planId.toLowerCase() === plan.planId.toLowerCase(),
  );

  const activePlanGrantIds = useMemo(
    () => (plan ? plan.grants.map((grant) => grant.grantId) : []),
    [plan],
  );
  const activePlanGrantIdSet = useMemo(() => new Set(activePlanGrantIds), [activePlanGrantIds]);

  const verifiedSelection = useMemo(() => {
    const fromHeartbeat = selectLatestVerifiedReport(heartbeat.verifiedReports, {
      grantIds: activePlanGrantIds,
      preferredGrantId: plan?.latest?.grantId ?? null,
      proofsPending: heartbeat.proofsPending,
    });
    if (fromHeartbeat.report || !verifiedActivityReports || verifiedActivityReports.size === 0) {
      return { ...fromHeartbeat, sessionAddress: heartbeat.sessionAddress ?? null };
    }
    const fromActivity = selectLatestVerifiedReport([...verifiedActivityReports.values()], {
      grantIds: activePlanGrantIds,
      preferredGrantId: plan?.latest?.grantId ?? null,
    });
    if (fromActivity.report) {
      return { ...fromActivity, sessionAddress: activity.sessionAddress ?? null };
    }
    return { ...fromHeartbeat, sessionAddress: heartbeat.sessionAddress ?? null };
  }, [
    heartbeat.verifiedReports,
    heartbeat.proofsPending,
    heartbeat.sessionAddress,
    verifiedActivityReports,
    activity.sessionAddress,
    activePlanGrantIds,
    plan?.latest?.grantId,
  ]);

  const effectiveLiveness = useMemo<PlanLiveness | null>(() => {
    if (!plan) return null;
    if (
      sameHeartbeatPlan &&
      heartbeat.status === "ready" &&
      !heartbeat.proofsPending &&
      heartbeat.verifiedLiveness &&
      (plan.state === "running" || plan.state === "starting")
    ) {
      return heartbeat.verifiedLiveness;
    }
    return plan.liveness;
  }, [
    plan,
    sameHeartbeatPlan,
    heartbeat.status,
    heartbeat.proofsPending,
    heartbeat.verifiedLiveness,
  ]);

  const planStoryInput = useMemo(
    () => (plan ? toPlanSummary(plan, effectiveLiveness) : null),
    [plan, effectiveLiveness],
  );

  const takeProfitValuations = useMemo(() => {
    if (!planStoryInput) return undefined;
    const map = new Map<string, TakeProfitValuationState>();
    for (const asset of planStoryInput.assets) {
      if (!asset.takeProfit) continue;
      const addrKey = asset.asset.address.toLowerCase();
      const valuation = deriveTakeProfitValuation(
        asset,
        tokenPricing?.get(addrKey),
        summaryData?.money.byToken,
        config,
      );
      if (valuation) map.set(addrKey, valuation);
    }
    return map.size > 0 ? map : undefined;
  }, [planStoryInput, tokenPricing, summaryData?.money.byToken, config]);

  const mergedVerifiedReports = useMemo(() => {
    const map = new Map(indexVerifiedReports(heartbeat.verifiedReports));
    if (verifiedActivityReports) {
      for (const [key, value] of verifiedActivityReports) {
        if (!map.has(key) || value.result.status === "verified") {
          map.set(key, value);
        }
      }
    }
    return map;
  }, [heartbeat.verifiedReports, verifiedActivityReports]);

  const expectedSettingsHash = useMemo(
    () =>
      matchingSettingsHashForPlan(
        plan,
        heartbeat.data?.settingsHash,
        heartbeat.data?.planId,
      ),
    [plan, heartbeat.data?.settingsHash, heartbeat.data?.planId],
  );

  const signerLabel = plan
    ? proofSignerLabel(plan.farmhand, plan.kind, plan.settingsStatus)
    : "your Farmhand";

  const endStateKind = summaryV1 ? deriveEndStateKind(summaryV1.plan) : null;
  const endStateKey =
    summaryData?.plan && endStateKind
      ? `${summaryData.plan.planId}:${endStateKind}`
      : null;
  const showEndState = Boolean(
    summaryV1 && endStateKind && endStateKey !== dismissedEndStateKey,
  );

  const handleAction = (action: MoneyActionKind) => {
    if (action === "keep-holding") {
      if (endStateKey) setDismissedEndStateKey(endStateKey);
      setHoldingNote(true);
      onMoneyAction?.(action);
      return;
    }
    setHoldingNote(false);
    onMoneyAction?.(action);
  };

  const mergedTokens = useMemo<ActivityTokenMeta[]>(() => {
    const byAddr = new Map<string, ActivityTokenMeta>();
    for (const token of config.tokens) {
      byAddr.set(token.address.toLowerCase(), {
        address: token.address,
        symbol: token.symbol,
        decimals: token.decimals,
      });
    }
    if (tokens) {
      for (const token of tokens) {
        byAddr.set(token.address.toLowerCase(), token);
      }
    }
    if (summaryData) {
      for (const token of summaryData.money.byToken) {
        byAddr.set(token.token.toLowerCase(), {
          address: token.token,
          symbol: token.symbol,
          decimals: token.decimals,
        });
      }
    }
    return [...byAddr.values()];
  }, [config.tokens, tokens, summaryData]);

  const freshHeartbeatTrade = useMemo(() => {
    const exec = heartbeat.data?.latestExecution;
    if (!exec || !summaryData) return null;
    if (exec.block <= summaryData.asOf.block) return null;
    const tokenInMeta = mergedTokens.find(
      (t) => t.address.toLowerCase() === exec.tokenIn.toLowerCase(),
    );
    const tokenOutMeta = mergedTokens.find(
      (t) => t.address.toLowerCase() === exec.tokenOut.toLowerCase(),
    );
    const inSymbol = tokenInMeta?.symbol ?? shortAddress(exec.tokenIn);
    const outSymbol = tokenOutMeta?.symbol ?? shortAddress(exec.tokenOut);
    const inLabel =
      tokenInMeta?.decimals !== undefined
        ? formatTokenAmount(BigInt(exec.amountIn), tokenInMeta.decimals, inSymbol)
        : `${exec.amountIn} ${inSymbol}`;
    const outLabel =
      tokenOutMeta?.decimals !== undefined
        ? formatTokenAmount(BigInt(exec.amountOut), tokenOutMeta.decimals, outSymbol)
        : `${exec.amountOut} ${outSymbol}`;
    const side = resolveTradeSide({
      grantId: exec.grantId,
      tokenIn: exec.tokenIn,
      tokenOut: exec.tokenOut,
      config,
      plan: summaryData.plan,
    });
    const sentence =
      side === "buy"
        ? `Bought ${outLabel} for ${inLabel}`
        : side === "sell"
          ? `Sold ${inLabel} for ${outLabel}`
          : `Swapped ${inLabel} for ${outLabel}`;
    return {
      sentence,
      txHash: exec.txHash,
      txUrl: explorerUrl(config, "tx", exec.txHash),
    };
  }, [heartbeat.data?.latestExecution, summaryData, mergedTokens, config]);

  if (!summaryData || !summaryV1) {
    return (
      <div className="stack vault-dash-overview" data-overview-mode="fallback">
        <section className="card" aria-label="Vault overview actions">
          <span className="eyebrow">VAULT OVERVIEW</span>
          <h2>Your vault is ready. Add an agent.</h2>
          <p className="muted">
            Deposit, check the signed limits, or hire a Farmhand. Everything here is read from the chain.
          </p>
          <div className="actions">
            {onOpenBalances && (
              <button
                type="button"
                className="game-btn game-btn-gold game-btn-sm"
                onClick={onOpenBalances}
              >
                <Icon name="sprout" /> Balances and Deposit
              </button>
            )}
            <Link className="game-btn game-btn-wood game-btn-sm" href={hireHref}>
              <Icon name="permit" /> Hire a Farmhand
            </Link>
            {pairAgentHref && (
              <Link className="text-link small" href={pairAgentHref}>
                Connect your own agent <Icon name="arrow" />
              </Link>
            )}
          </div>
        </section>

        <VaultActivityFeed
          items={activity.items}
          status={activity.status}
          unavailableMessage={activity.unavailableMessage}
          errorMessage={activity.errorMessage}
          retrying={activity.retrying}
          onRetry={activity.onRetry}
          config={config}
          tokens={mergedTokens}
          verifiedReports={mergedVerifiedReports}
          compact
          maxItems={5}
          onOpenFullActivity={onOpenFullActivity}
          fullActivityHref={fullActivityHref}
          walletSession={walletSession}
          payloadSessionAddress={activity.sessionAddress}
          onSignIn={onSignIn}
        />
      </div>
    );
  }

  return (
    <div className="stack vault-dash-overview" data-overview-mode="summary">
      {freshHeartbeatTrade && (
        <Notice kind="success">
          <div className="vault-dash-notice-row">
            <p>
              <strong>Latest trade on-chain:</strong> {freshHeartbeatTrade.sentence}.{" "}
              {freshHeartbeatTrade.txUrl ? (
                <a className="text-link mono" href={freshHeartbeatTrade.txUrl} target="_blank" rel="noreferrer">
                  {shortAddress(freshHeartbeatTrade.txHash)} ↗
                </a>
              ) : (
                <span className="mono">{shortAddress(freshHeartbeatTrade.txHash)}</span>
              )}
            </p>
          </div>
        </Notice>
      )}

      {showEndState && endStateKind && (
        <EndStateCard
          summary={summaryV1}
          state={endStateKind}
          allowedActions={originVerified ? allowedActions : []}
          onAction={originVerified && onMoneyAction ? handleAction : undefined}
          actionHrefs={originVerified ? actionHrefs : undefined}
        />
      )}

      {holdingNote && (
        <Notice kind="info">
          <p>Keeping your tokens in your vault. Only you can withdraw.</p>
        </Notice>
      )}

      {planStoryInput ? (
        <div className="stack vault-dash-plan-block">
          <PlanStory
            plan={planStoryInput}
            latestReport={verifiedSelection.report}
            latestReportGrantId={verifiedSelection.grantId}
            latestReportVault={verifiedSelection.vault}
            vault={summaryData.vault}
            proof={verifiedSelection.proof}
            chainNote={null}
            nowSeconds={nowSeconds > 0n ? nowSeconds.toString() : summaryData.asOf.time}
            config={config}
            takeProfitValuations={takeProfitValuations}
            detailsAccess={
              verifiedSelection.proof?.status === "failed" && verifiedSelection.proof.failureCode === "withheld"
                ? walletSession
                  ? detailsAccess(true, walletSession)
                  : "sign-in"
                : "visible"
            }
            onSignIn={onSignIn}
            payloadSessionAddress={verifiedSelection.sessionAddress}
            walletSession={walletSession}
          />

          {(heartbeat.status === "error" || heartbeat.proofError) && (
            <Notice kind="warning">
              <div className="vault-dash-notice-row">
                <p>
                  <strong>Live check verification could not refresh.</strong>{" "}
                  {heartbeat.proofError ??
                    heartbeat.errorMessage ??
                    "Could not read live heartbeat checks from the indexer."}
                </p>
                {heartbeat.onRetry && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-small"
                    disabled={heartbeat.retrying}
                    onClick={heartbeat.onRetry}
                  >
                    {heartbeat.retrying ? "Retrying…" : "Try again"}
                  </button>
                )}
              </div>
            </Notice>
          )}

          {(heartbeat.status === "not-available" ||
            heartbeat.status === "not-configured" ||
            heartbeat.status === "unknown-vault") && (
            <Notice kind="info">
              <div className="vault-dash-notice-row">
                <p>
                  <strong>Signed reports are not available yet.</strong>{" "}
                  {heartbeat.unavailableMessage ??
                    "Signed reports will appear here once the agent sends its first one."}
                </p>
                {heartbeat.status !== "not-configured" && heartbeat.onRetry && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-small"
                    disabled={heartbeat.retrying}
                    onClick={heartbeat.onRetry}
                  >
                    {heartbeat.retrying ? "Checking…" : "Check again"}
                  </button>
                )}
              </div>
            </Notice>
          )}
        </div>
      ) : (
        <EmptyState
          eyebrow="Your plan"
          title="No active plan on this vault"
          description="Hire a Farmhand with a clear goal and ending rule, or connect your own agent. Your tokens stay in your vault until you act."
          actions={
            originVerified ? (
              <>
                <Link className="game-btn game-btn-gold game-btn-sm" href={hireHref}>
                  Hire a Farmhand
                </Link>
                {pairAgentHref && (
                  <Link className="game-btn game-btn-wood game-btn-sm" href={pairAgentHref}>
                    Connect your own agent
                  </Link>
                )}
              </>
            ) : undefined
          }
        />
      )}

      {history.status === "ready" && history.data ? (
        <ValueChart
          history={history.data}
          tokens={summaryV1.money.byToken}
          testnet={summaryV1.testnet}
          ranges={CHART_RANGES}
          onRangeChange={history.onRangeChange}
          explorerBaseUrl={config.chain.blockExplorers?.default.url}
        />
      ) : history.status === "loading" ? (
        <section className="vault-ledger" aria-label="Vault value over time" aria-busy="true">
          <header className="vault-ledger-rail money-chart-rail">
            <h2>
              <Icon name="activity" /> Vault value over time
            </h2>
            <div className="game-segment" role="group" aria-label="Chart time range">
              {CHART_RANGES.map((rangeKey) => {
                const active = history.range === rangeKey;
                return (
                  <button
                    key={rangeKey}
                    type="button"
                    className={`game-segment-btn ${active ? "is-active" : ""}`}
                    aria-pressed={active}
                    disabled={!history.onRangeChange && !active}
                    onClick={() => history.onRangeChange?.(rangeKey)}
                  >
                    {CHART_RANGE_LABELS[rangeKey]}
                  </button>
                );
              })}
            </div>
          </header>
          <div className="vault-dash-section-body">
            <Skeleton label="Loading vault value history" />
          </div>
        </section>
      ) : history.status === "error" ? (
        <ReadError
          title="Chart history read failed"
          retrying={Boolean(history.retrying)}
          onRetry={history.onRetry ?? (() => undefined)}
        >
          {history.errorMessage ?? "Could not load vault value history."}
        </ReadError>
      ) : (
        <section className="vault-ledger" aria-label="Vault value over time">
          <header className="vault-ledger-rail">
            <h2>
              <Icon name="activity" /> Vault value over time
            </h2>
          </header>
          <div className="vault-dash-section-body">
            <Notice kind="info">
              <div className="vault-dash-notice-row">
                <p>
                  <strong>Value chart is not available yet.</strong>{" "}
                  {history.unavailableMessage ??
                    "Historical vault values will appear here once the history endpoint is live."}
                </p>
                {history.status !== "not-configured" && history.onRetry && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-small"
                    disabled={history.retrying}
                    onClick={history.onRetry}
                  >
                    {history.retrying ? "Checking…" : "Check again"}
                  </button>
                )}
              </div>
            </Notice>
          </div>
        </section>
      )}

      {summaryV1.plan && (
        <div className="stack">
          <PlanResults
            summary={summaryV1}
            fills={fills.fills}
            nowSeconds={nowSeconds > 0n ? nowSeconds.toString() : summaryData.asOf.time}
            explorerBaseUrl={config.chain.blockExplorers?.default.url}
            onStopOverlap={originVerified ? onStopOverlap : undefined}
            showTakeProfit={false}
            showPlanPath={false}
            showPartialPricingNotice={false}
            showStatusBadge={false}
          />
          {fills.status === "error" && (
            <Notice kind="warning">
              <div className="vault-dash-notice-row">
                <p>
                  <strong>On-chain trade list could not load.</strong>{" "}
                  {fills.errorMessage ?? "Could not load fills from the indexer."}
                </p>
                {fills.onRetry && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-small"
                    disabled={fills.retrying}
                    onClick={fills.onRetry}
                  >
                    {fills.retrying ? "Retrying…" : "Try again"}
                  </button>
                )}
              </div>
            </Notice>
          )}
        </div>
      )}

      {originVerified && viewerIsOwner && (
        <MoneyActions
          summary={summaryV1}
          allowedActions={allowedActions}
          onAction={onMoneyAction ? handleAction : undefined}
          actionHrefs={actionHrefs}
          chainName={config.name}
          cancelled={walletCancelled}
        />
      )}

      <VaultActivityFeed
        items={activity.items}
        status={activity.status}
        unavailableMessage={activity.unavailableMessage}
        errorMessage={activity.errorMessage}
        retrying={activity.retrying}
        onRetry={activity.onRetry}
        config={config}
        tokens={mergedTokens}
        verifiedReports={mergedVerifiedReports}
        expectedSettingsHash={expectedSettingsHash}
        signerLabel={signerLabel}
        activePlanGrantIds={activePlanGrantIdSet}
        currentPlanKind={plan?.kind ?? null}
        compact
        maxItems={5}
        onOpenFullActivity={onOpenFullActivity}
        fullActivityHref={fullActivityHref}
        walletSession={walletSession}
        payloadSessionAddress={activity.sessionAddress}
        onSignIn={onSignIn}
      />
    </div>
  );
}

/**
 * Full money-first vault dashboard combining VaultMoneyHeader and VaultOverviewContent.
 */
export function VaultDashboard({
  origin,
  onDeposit,
  depositHref,
  withdrawHref,
  onRefreshAll,
  fallbackHero,
  ...overview
}: VaultDashboardProps) {
  const headerLatest = useMemo(() => {
    const plan = overview.summary.data?.plan ?? null;
    const grantIds = plan ? plan.grants.map((grant) => grant.grantId) : [];
    const preferredGrantId = plan?.latest?.grantId ?? null;
    const fromHeartbeat = selectLatestVerifiedReport(overview.heartbeat.verifiedReports, {
      grantIds,
      preferredGrantId,
      proofsPending: overview.heartbeat.proofsPending,
    });
    if (fromHeartbeat.report) {
      return {
        report: fromHeartbeat.report,
        grantId: fromHeartbeat.grantId,
        vault: fromHeartbeat.vault,
        sessionAddress: overview.heartbeat.sessionAddress ?? null,
      };
    }
    if (overview.verifiedActivityReports && overview.verifiedActivityReports.size > 0) {
      const fromActivity = selectLatestVerifiedReport([...overview.verifiedActivityReports.values()], {
        grantIds,
        preferredGrantId,
      });
      if (fromActivity.report) {
        return {
          report: fromActivity.report,
          grantId: fromActivity.grantId,
          vault: fromActivity.vault,
          sessionAddress: overview.activity.sessionAddress ?? null,
        };
      }
    }
    return { report: null, grantId: null, vault: null, sessionAddress: null };
  }, [
    overview.summary.data?.plan,
    overview.heartbeat.verifiedReports,
    overview.heartbeat.proofsPending,
    overview.heartbeat.sessionAddress,
    overview.verifiedActivityReports,
    overview.activity.sessionAddress,
  ]);

  return (
    <div className="stack vault-dashboard">
      <VaultMoneyHeader
        config={overview.config}
        vaultName={overview.vaultName}
        nowSeconds={overview.nowSeconds}
        summary={overview.summary}
        origin={origin}
        onDeposit={onDeposit}
        depositHref={depositHref}
        withdrawHref={withdrawHref}
        onRefreshAll={onRefreshAll}
        fallbackHero={fallbackHero}
        latestReport={headerLatest.report}
        latestReportGrantId={headerLatest.grantId}
        latestReportVault={headerLatest.vault}
        payloadSessionAddress={headerLatest.sessionAddress}
        walletSession={overview.walletSession}
      />
      <VaultOverviewContent {...overview} originStatus={overview.originStatus ?? origin?.status} />
    </div>
  );
}
