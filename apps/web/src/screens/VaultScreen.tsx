"use client";

import { BreakItPanel } from "@/components/vault/BreakItPanel";
import { reviewTokenProtection, TOKEN_PROTECTION_REVIEW_TEXT } from "@/lib/vaultSafety";
import { encodeSetTokens } from "@/lib/vaultCalls";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isAddress, keccak256, toBytes, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { useConfig, usePublicClient, useSwitchChain } from "wagmi";
import { writeContract } from "wagmi/actions";
import { frogVaultAbi } from "@/abi";
import { art } from "@/art/manifest";
import { DepositForm, needsDepositTokens } from "@/components/DepositForm";
import { FaucetCard, useLowGasContext } from "@/components/FaucetCard";
import { vaultHref } from "@/components/FarmContext";
import { GrantCard } from "@/components/GrantCard";
import { fieldHasUnprotectedPermit, permitHref } from "@/components/GrantPermit";
import { GrantReplacement } from "@/components/GrantReplacement";
import { Icon } from "@/components/icons";
import { formatFarmhandName } from "@/components/money/format";
import { resolvePermissionOwner } from "@/components/money/planLimits";
import type { HistoryRange, MoneyActionKind } from "@/components/money/types";
import { useAdapterToggle, useRevoke } from "@/components/ownerActions";
import { proofSignerLabel } from "@/components/plan/catalogAdapter";
import { SpotArt } from "@/components/SpotArt";
import {
  AddressText,
  ChainLabel,
  EmptyState,
  Kv,
  Notice,
  OwnerNote,
  Status,
  TokenChip,
} from "@/components/ui";
import {
  VaultActivityFeed,
  type ActivityFeedStatus,
  type ActivityTokenMeta,
} from "@/components/vault/VaultActivityFeed";
import { TradeToastStack } from "@/components/vault/TradeToast";
import {
  createExecutionRefreshState,
  detectStaleSummary,
  indexVerifiedReports,
  matchingSettingsHashForPlan,
  mergeActivityPages,
  planExecutionRefresh,
  planGrantIdsForFills,
  reportRecordKey,
  resolveOlderOverlapGrants,
  resolvePlanGrantsFromState,
  resolveVaultNowSeconds,
  selectLatestVerifiedReport,
  toPlanFills,
  type ExecutionRefreshState,
} from "@/components/vault/vaultAdapters";
import {
  VaultMoneyHeader,
  VaultOverviewContent,
  type FillsViewProps,
  type OriginStatusView,
  type ViewStatus,
} from "@/components/vault/VaultDashboard";
import { VaultProtectionsPanel } from "@/components/vault/VaultProtectionsPanel";
import { collectActivityReportRecords, verifyActivityReports } from "@/components/vault/verifyActivityReports";
import { OwnerActionNote, ReadError, Skeleton, useVaultScope, type VaultScope } from "@/components/VaultGate";
import { useWalletSessionContext } from "@/components/WalletSessionContext";
import { useSessionScope } from "@/lib/auth/useWalletSession";
import { findFeed, findToken, type ChainConfig } from "@/config/chains";
import type { SupportedChainId } from "@/config/wagmi";
import { useCurrentFarmhandSettings } from "@/farmhands/settings/hooks";
import { adapterLabel } from "@/lib/adapters";
import { demoVenueNote, useDemoVenueSpreads } from "@/lib/demoVenue";
import type { TokenPricing, VaultState } from "@/lib/chainReads";
import { classifyEndedGrants, formatPlanEnded } from "@/lib/currentSettingsState";
import { buildDepositTokenOptions } from "@/lib/depositForm";
import { routeUnavailableNotice } from "@/lib/farmhandRoster";
import { FIELD_STATUS, activeGrants, fieldStatus, formatUsd, totalUsd } from "@/lib/fieldStatus";
import { formatBps, formatDuration, shortAddress } from "@/lib/format";
import {
  errorMessage,
  useCompleteHostedGrants,
  useCustomDepositToken,
  useLocalStorage,
  useWalletTokenBalances,
  useWatchedVaults,
} from "@/lib/hooks";
import {
  TRADE_NOTIFICATIONS_PREF_KEY,
  advanceTradeToastTracker,
  canSendTradeNotification,
  canShowTradeToast,
  createTradeToastTracker,
  dispatchTradeNotification,
  formatTradeToastEvent,
  readNotificationPermission,
  verifyExecutionOnChain,
  type BrowserNotificationPermission,
  type TradeToastItem,
  type TradeToastTracker,
} from "@/lib/tradeToast";
import type { Heartbeat, HeartbeatExecution, VaultSummaryPlan } from "@/lib/indexer/generated";
import {
  readActivity,
  useActivity as useGroupedActivity,
  type GroupedActivityItem,
} from "@/lib/indexer/activity";
import { useFills } from "@/lib/indexer/fills";
import { useHeartbeat } from "@/lib/indexer/heartbeat";
import { useHistory } from "@/lib/indexer/history";
import { useVaultSummary } from "@/lib/indexer/summary";
import { formatIssuedGrants, grantStatus, isLivePermit, parseGrantId } from "@/lib/policy";
import { probeVaultGuardSettings } from "@/lib/protections";
import { amountText } from "@/lib/tokens";
import { useDeposit } from "@/lib/useDeposit";
import type { TokenSettingInput } from "@/lib/vaultCalls";

const TABS = [
  ["overview", "Overview"],
  ["balances", "Balances"],
  ["protections", "Protections"],
  ["permissions", "Permissions"],
  ["activity", "Activity"],
] as const;
type Tab = (typeof TABS)[number][0];
type PermitAction = "pause" | "fire" | "change";

export function vaultUsdSummary(state: VaultState): { value?: number; partial: boolean; empty: boolean } {
  const usd = totalUsd(state);
  const hasNative = state.nativeBalance !== undefined && state.nativeBalance > 0n;
  const empty = state.tokens.length > 0 && state.tokens.every((t) => t.balance === 0n) && !hasNative;
  if (usd.value !== undefined) return { value: usd.value, partial: usd.partial || hasNative, empty };
  if (!usd.partial && empty) return { value: 0, partial: false, empty: true };
  return { value: undefined, partial: usd.partial || hasNative, empty };
}

export function resolveVaultTab(rawTab: string | null): Tab {
  if (rawTab === "farmhand") return "overview";
  return TABS.find(([id]) => id === rawTab)?.[0] ?? "overview";
}

function indexerViewStatus(query: {
  isPending: boolean;
  isError: boolean;
  availability?: "available" | "not-configured" | "not-available" | "unknown-vault";
  data?: unknown;
}): ViewStatus {
  if (query.data !== undefined && query.availability === "available") return "ready";
  if (query.isError) return "error";
  if (query.availability === "not-configured") return "not-configured";
  if (query.availability === "unknown-vault") return "unknown-vault";
  if (query.availability === "not-available") return "not-available";
  if (query.isPending) return "loading";
  return "not-available";
}

export interface VaultTradeAlertContext {
  readonly tokens: readonly ActivityTokenMeta[];
  readonly plan: VaultSummaryPlan | null;
  readonly heartbeatPlanKind?: Heartbeat["planKind"];
  readonly heartbeatSettingsStatus?: Heartbeat["settingsStatus"];
  readonly verifiedSettingsHash?: Hex;
  readonly tradeNotificationsPref: string | null;
  readonly isOwner: boolean;
  readonly publicClient?: Pick<PublicClient, "getTransactionReceipt">;
}

/**
 * Shared fail-closed verifier and dispatcher for VaultScreen's in-page trade toasts and optional
 * desktop notifications. Never enqueues a toast or fires a browser notification unless the vault
 * is factory-verified, owned by the connected wallet, and the exact FrogVault Executed log is
 * confirmed on-chain from the transaction receipt.
 */
export async function handleVaultHeartbeatExecution(input: {
  config: ChainConfig;
  vault: Address;
  execution: HeartbeatExecution;
  originVerified: boolean;
  getContext: () => VaultTradeAlertContext;
  isActive: () => boolean;
  notifiedTxIds: Set<string>;
  onToast: (toast: TradeToastItem) => void;
  onNotify?: (toast: TradeToastItem) => void;
  readPermission?: () => BrowserNotificationPermission;
  verifyExecution?: typeof verifyExecutionOnChain;
}): Promise<"verified" | "rejected" | "skipped"> {
  const initialCtx = input.getContext();
  if (!input.originVerified || !initialCtx.isOwner || !initialCtx.publicClient) {
    return "skipped";
  }

  const verify = input.verifyExecution ?? verifyExecutionOnChain;
  let receiptVerified = false;
  try {
    receiptVerified = await verify(initialCtx.publicClient, input.vault, input.execution);
  } catch {
    receiptVerified = false;
  }

  if (!input.isActive()) {
    return "skipped";
  }

  const latestCtx = input.getContext();
  if (
    !canShowTradeToast({
      originVerified: input.originVerified,
      isOwner: latestCtx.isOwner,
      receiptVerified,
    })
  ) {
    return "rejected";
  }

  const planKind = latestCtx.plan?.kind ?? latestCtx.heartbeatPlanKind;
  const settingsVerifiedOrByo =
    planKind === "byo" ||
    (planKind === "hosted" &&
      Boolean(latestCtx.verifiedSettingsHash) &&
      (latestCtx.plan?.settingsStatus ?? latestCtx.heartbeatSettingsStatus) === "verified");

  const safePlan =
    latestCtx.plan && latestCtx.plan.kind === "hosted" && !settingsVerifiedOrByo
      ? { ...latestCtx.plan, settingsStatus: "missing" as const }
      : latestCtx.plan;

  const toast = formatTradeToastEvent({
    config: input.config,
    vault: input.vault,
    execution: input.execution,
    tokens: latestCtx.tokens,
    plan: safePlan,
    heartbeatPlanKind: latestCtx.heartbeatPlanKind,
    heartbeatSettingsStatus:
      planKind === "hosted" && !settingsVerifiedOrByo ? "missing" : latestCtx.heartbeatSettingsStatus,
  });

  input.onToast(toast);

  const readPermission = input.readPermission ?? readNotificationPermission;
  const notify = input.onNotify ?? dispatchTradeNotification;
  if (
    !input.notifiedTxIds.has(toast.id) &&
    canSendTradeNotification({
      enabled: latestCtx.tradeNotificationsPref === "true",
      permission: readPermission(),
      originVerified: input.originVerified,
      isOwner: latestCtx.isOwner,
      receiptVerified,
      settingsVerifiedOrByo,
    })
  ) {
    input.notifiedTxIds.add(toast.id);
    notify(toast);
  }

  return "verified";
}

export function VaultScreen() {
  const search = useSearchParams();
  const requestedTab = resolveVaultTab(search.get("tab"));
  const [needsRpcState, setNeedsRpcState] = useState(false);
  const loadState =
    requestedTab === "balances" ||
    requestedTab === "protections" ||
    requestedTab === "permissions" ||
    needsRpcState;
  const scope = useVaultScope({ loadState });
  const requestedPermit = search.getAll("permit").length === 1 ? search.get("permit") : null;
  const requestedAction = search.get("action");
  const action =
    search.getAll("action").length === 1 &&
    (requestedAction === "pause" || requestedAction === "fire" || requestedAction === "change")
      ? requestedAction
      : undefined;
  const rawDeposit = search.get("deposit")?.trim();
  const initialDepositAmount =
    rawDeposit && /^\d+(?:\.\d{1,18})?$/.test(rawDeposit) && Number(rawDeposit) > 0
      ? rawDeposit
      : undefined;
  const rawDepositToken = search.get("depositToken")?.trim();
  const initialDepositToken =
    rawDepositToken && isAddress(rawDepositToken, { strict: false })
      ? rawDepositToken
      : undefined;
  const requestRpcState = useCallback(() => setNeedsRpcState(true), []);

  return (
    <>
      <Link className="ws-back text-link" href="/farm">
        ← Back to your vaults
      </Link>
      {!scope.vault ? (
        <>
          <h1>Your vault</h1>
          <VaultDiscoveryEmpty scope={scope} />
        </>
      ) : (
        <VaultBody
          key={`${scope.config.id}:${scope.vault}:${requestedTab}:${requestedPermit}:${action}:${initialDepositAmount ?? ""}:${initialDepositToken ?? ""}`}
          scope={scope}
          vault={scope.vault}
          state={scope.state.data}
          initialTab={requestedTab}
          requestedPermit={requestedPermit}
          action={action}
          initialDepositAmount={initialDepositAmount}
          initialDepositToken={initialDepositToken}
          onNeedRpcState={requestRpcState}
        />
      )}
    </>
  );
}

function VaultDiscoveryEmpty({ scope }: { scope: VaultScope }) {
  if (scope.account && scope.discovery.isLoading) return <Skeleton label="Finding your vaults" />;
  if (scope.account && scope.discovery.error) {
    return (
      <ReadError
        title="Could not find your vaults"
        retrying={scope.discovery.isFetching}
        onRetry={() => void scope.discovery.refetch()}
      >
        {errorMessage(scope.discovery.error)}
      </ReadError>
    );
  }
  const partial = scope.discovery.data?.partial === true;
  return (
    <EmptyState
      eyebrow="Your vault"
      title={
        partial
          ? "No vaults found in the scanned blocks"
          : scope.account
            ? "Create your vault"
            : "Connect your wallet"
      }
      description={
        partial
          ? "Vault discovery covered recent blocks. Older vaults may be missing."
          : scope.account
            ? "Your vault holds the money. Only you can withdraw. Create it first, then add an agent."
            : "Your vaults belong to your wallet. Connect it to see them."
      }
      actions={
        <Link className="btn btn-primary" href={scope.account ? "/deploy" : "/connect"}>
          {partial ? "Create your vault" : scope.account ? "Create your vault" : "Connect wallet"}
        </Link>
      }
    />
  );
}

/** "2 more active limits on this vault, from an earlier Farmhand plan." from chain reads, or null when there are none. */
export function describeOtherChainLimits(
  state: Pick<VaultState, "grants" | "nowSeconds">,
  summary: Parameters<typeof resolvePermissionOwner>[2],
  farmhandOperator?: string,
): string | null {
  const planGrants = new Set((summary?.plan?.grants ?? []).map((grant) => grant.grantId));
  const others = state.grants.filter(
    (grant) => grantStatus(grant, state.nowSeconds) === "active" && !planGrants.has(grant.id.toString()),
  );
  if (others.length === 0) return null;
  const owners = [
    ...new Set(
      others.map((grant) => {
        const name = resolvePermissionOwner(grant.id, grant.operator, summary, formatFarmhandName, farmhandOperator).name;
        return name === "Earlier Farmhand plan" ? "an earlier Farmhand plan" : name === "Agent" ? "another agent" : `a ${name} plan`;
      }),
    ),
  ];
  const list = owners.length <= 1 ? owners.join("") : `${owners.slice(0, -1).join(", ")} and ${owners[owners.length - 1]}`;
  return `${others.length} more active ${others.length === 1 ? "limit" : "limits"} on this vault, from ${list}.`;
}

function VaultBody({
  scope,
  vault,
  state,
  initialTab,
  requestedPermit,
  action,
  initialDepositAmount,
  initialDepositToken,
  onNeedRpcState,
}: {
  scope: VaultScope;
  vault: Address;
  state: VaultState | undefined;
  initialTab: Tab;
  requestedPermit: string | null;
  action?: PermitAction;
  initialDepositAmount?: string;
  initialDepositToken?: string;
  onNeedRpcState: () => void;
}) {
  const router = useRouter();
  const publicClient = usePublicClient({ chainId: scope.config.id });
  const watched = useWatchedVaults(scope.config.id, scope.account);
  const { state: walletSession, openModal: openSignInModal } = useWalletSessionContext();
  const sessionScope = useSessionScope(scope.config.indexerUrl);
  const activityScopeKey = `${scope.config.id}:${vault.toLowerCase()}:${sessionScope}`;
  const [tab, setTab] = useState<Tab>(initialTab);
  const [directLink, setDirectLink] = useState(true);
  const [historyRange, setHistoryRange] = useState<HistoryRange>("7d");
  const [olderActivity, setOlderActivity] = useState<{
    scopeKey: string;
    items: GroupedActivityItem[];
    nextCursor: string | null;
    initialized: boolean;
  }>({ scopeKey: activityScopeKey, items: [], nextCursor: null, initialized: false });
  const [loadingMoreScope, setLoadingMoreScope] = useState<string | null>(null);
  const [loadMoreErrorState, setLoadMoreErrorState] = useState<{ scopeKey: string; message: string }>();
  const loadMoreAbort = useRef<AbortController | null>(null);
  const activityScopeRef = useRef(activityScopeKey);
  const stockSection = useRef<HTMLElement>(null);

  const activeOlderActivity =
    olderActivity.scopeKey === activityScopeKey
      ? olderActivity
      : { scopeKey: activityScopeKey, items: [], nextCursor: null, initialized: false };
  const loadingMoreActivity = loadingMoreScope === activityScopeKey;
  const loadMoreError =
    loadMoreErrorState?.scopeKey === activityScopeKey ? loadMoreErrorState.message : undefined;

  useEffect(() => () => loadMoreAbort.current?.abort(), []);
  useEffect(() => {
    activityScopeRef.current = activityScopeKey;
    // Abort any in-flight pagination read from a prior session, chain, or vault immediately.
    loadMoreAbort.current?.abort();
  }, [activityScopeKey]);
  useEffect(() => {
    if (!initialDepositAmount || tab !== "balances") return;
    const frame = requestAnimationFrame(() => {
      stockSection.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    return () => cancelAnimationFrame(frame);
  }, [initialDepositAmount, tab]);

  const summaryQuery = useVaultSummary(scope.config, vault);
  const summaryData = summaryQuery.data;
  const completeHosted = useCompleteHostedGrants(scope.config, state);
  const liveHostedGrantIds = useMemo(() => {
    const hosted = scope.config.farmhandOperator?.toLowerCase();
    if (!hosted) return [];
    return completeHosted.grants
      .filter((g) => g.operator.toLowerCase() === hosted && isLivePermit(g, completeHosted.nowSeconds))
      .map((g) => g.id);
  }, [scope.config.farmhandOperator, completeHosted.grants, completeHosted.nowSeconds]);
  const activeHostedPlanId =
    summaryData?.plan?.kind === "hosted" ? summaryData.plan.planId : undefined;
  const activeHostedExpectedFarmhand =
    summaryData?.plan?.kind === "hosted" &&
    summaryData.plan.settingsStatus === "verified" &&
    (summaryData.plan.farmhand === "weathervane" || summaryData.plan.farmhand === "trench-digger")
      ? summaryData.plan.farmhand
      : undefined;
  const currentSettingsQuery = useCurrentFarmhandSettings(scope.config, vault, {
    transactionHash: activeHostedPlanId,
    expectedFarmhand: activeHostedExpectedFarmhand,
    liveGrantIds: liveHostedGrantIds,
    enabled: liveHostedGrantIds.length > 0 || Boolean(activeHostedPlanId),
  });
  const verifiedSettingsHash = currentSettingsQuery.data?.settingsHash;

  const heartbeatQuery = useHeartbeat(scope.config, vault, { verifiedSettingsHash });
  const historyQuery = useHistory(scope.config, vault, historyRange);
  const fillGrantIds = useMemo(
    () => planGrantIdsForFills(summaryData?.plan ?? null),
    [summaryData?.plan],
  );
  const fillsQuery = useFills(scope.config, vault, fillGrantIds);
  const activityQuery = useGroupedActivity(scope.config, vault, { limit: 30 });

  const executionRefreshRef = useRef<ExecutionRefreshState>(createExecutionRefreshState());
  const [executionRetryTick, setExecutionRetryTick] = useState(0);
  const executionRefetchersRef = useRef({
    summary: summaryQuery.refetch,
    history: historyQuery.refetch,
    activity: activityQuery.refetch,
    fills: fillsQuery.refetch,
    state: scope.state.refetch,
  });
  useEffect(() => {
    executionRefetchersRef.current = {
      summary: summaryQuery.refetch,
      history: historyQuery.refetch,
      activity: activityQuery.refetch,
      fills: fillsQuery.refetch,
      state: scope.state.refetch,
    };
  });

  const latestExecutionTxHash = heartbeatQuery.data?.latestExecution?.txHash?.toLowerCase() ?? null;
  const latestExecutionBlock = heartbeatQuery.data?.latestExecution?.block;
  const summaryAsOfBlock = summaryData?.asOf.block;
  const summaryIsFetching = summaryQuery.isFetching;
  const hasFillGrants = fillGrantIds.length > 0;
  const hasRpcStateLoaded = Boolean(state);
  useEffect(() => {
    const decision = planExecutionRefresh(executionRefreshRef.current, {
      txHash: latestExecutionTxHash,
      executionBlock: latestExecutionBlock,
      summaryAsOfBlock,
      isFetching: summaryIsFetching,
      nowMs: Date.now(),
    });
    executionRefreshRef.current = decision.nextState;
    if (decision.shouldRefresh) {
      const refetchers = executionRefetchersRef.current;
      void refetchers.summary({ cancelRefetch: false });
      void refetchers.history({ cancelRefetch: false });
      void refetchers.activity({ cancelRefetch: false });
      if (hasRpcStateLoaded) void refetchers.state({ cancelRefetch: false });
      if (hasFillGrants) void refetchers.fills({ cancelRefetch: false });
      return;
    }
    if (decision.retryAfterMs !== null) {
      const timer = window.setTimeout(
        () => setExecutionRetryTick((tick) => tick + 1),
        decision.retryAfterMs,
      );
      return () => window.clearTimeout(timer);
    }
  }, [
    latestExecutionTxHash,
    latestExecutionBlock,
    summaryAsOfBlock,
    summaryIsFetching,
    hasFillGrants,
    hasRpcStateLoaded,
    executionRetryTick,
  ]);

  const mergedActivityItems = useMemo(
    () => mergeActivityPages(activityQuery.data?.items ?? [], activeOlderActivity.items),
    [activityQuery.data?.items, activeOlderActivity.items],
  );

  const nextActivityCursor = activeOlderActivity.initialized
    ? activeOlderActivity.nextCursor
    : activityQuery.data?.nextCursor ?? null;

  const knownHeartbeatMap = useMemo(
    () => indexVerifiedReports(heartbeatQuery.verifiedReports),
    [heartbeatQuery.verifiedReports],
  );

  const activePlanGrantIdSet = useMemo(
    () => new Set((summaryData?.plan?.grants ?? []).map((grant) => grant.grantId)),
    [summaryData?.plan?.grants],
  );

  const activityProofFingerprint = useMemo(() => {
    const keys = collectActivityReportRecords(mergedActivityItems).map(reportRecordKey).sort();
    return keys.length > 0 ? keccak256(toBytes(keys.join(","))) : undefined;
  }, [mergedActivityItems]);

  const activityProofsQuery = useQuery({
    queryKey: [
      "vault-activity-proofs",
      scope.config.id,
      scope.config.indexerUrl,
      vault.toLowerCase(),
      verifiedSettingsHash,
      summaryData?.plan?.planId,
      activityProofFingerprint,
      sessionScope,
    ],
    enabled: Boolean(
      publicClient &&
        scope.config.indexerUrl &&
        mergedActivityItems.length > 0 &&
        activityProofFingerprint,
    ),
    staleTime: 30_000,
    retry: false,
    queryFn: ({ signal }) =>
      verifyActivityReports(
        publicClient!,
        scope.config,
        vault,
        mergedActivityItems,
        signal,
        BigInt(Math.floor(Date.now() / 1000)),
        {
          knownReports: knownHeartbeatMap,
          activePlanGrantIds: activePlanGrantIdSet,
          verifiedSettingsHash,
        },
      ),
  });

  const mergedVerifiedReports = useMemo(() => {
    const map = new Map(knownHeartbeatMap);
    if (activityProofsQuery.data) {
      for (const [key, entry] of activityProofsQuery.data) {
        if (!map.has(key) || entry.result.status === "verified") {
          map.set(key, entry);
        }
      }
    }
    return map;
  }, [knownHeartbeatMap, activityProofsQuery.data]);

  const refreshAll = useCallback(() => {
    void scope.state.refetch();
    void summaryQuery.refetch();
    void heartbeatQuery.refetch();
    void historyQuery.refetch();
    if (fillGrantIds.length > 0) void fillsQuery.refetch();
    void activityQuery.refetch();
    void completeHosted.refetch();
    void currentSettingsQuery.refetch();
  }, [
    scope.state,
    summaryQuery,
    heartbeatQuery,
    historyQuery,
    fillGrantIds.length,
    fillsQuery,
    activityQuery,
    completeHosted,
    currentSettingsQuery,
  ]);

  const activeFarmhandLabel = summaryData?.plan
    ? formatFarmhandName(
        summaryData.plan.farmhand,
        summaryData.plan.kind,
        summaryData.plan.settingsStatus,
      )
    : undefined;
  const activeProofSignerLabel = summaryData?.plan
    ? proofSignerLabel(
        summaryData.plan.farmhand,
        summaryData.plan.kind,
        summaryData.plan.settingsStatus,
      )
    : "your Farmhand";

  const stopRevoke = useRevoke(scope, state, {
    pause: true,
    farmhandLabel: activeFarmhandLabel,
    onConfirmed: refreshAll,
  });

  const permit =
    directLink && requestedPermit !== null && /^\d{1,78}$/.test(requestedPermit)
      ? state
        ? parseGrantId(requestedPermit, state.nextGrantId).id
        : BigInt(requestedPermit)
      : undefined;

  const selectTab = useCallback(
    (id: Tab) => {
      if (id === "balances" || id === "protections" || id === "permissions") onNeedRpcState();
      setDirectLink(false);
      setTab(id);
    },
    [onNeedRpcState],
  );

  const openStock = useCallback(() => {
    selectTab("balances");
    requestAnimationFrame(() => {
      stockSection.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      stockSection.current?.querySelector<HTMLInputElement>("input")?.focus({ preventScroll: true });
    });
  }, [selectTab]);

  const loadMoreActivity = useCallback(async () => {
    if (!nextActivityCursor || loadingMoreActivity) return;
    const scopeAtStart = activityScopeRef.current;
    loadMoreAbort.current?.abort();
    const controller = new AbortController();
    loadMoreAbort.current = controller;
    setLoadingMoreScope(scopeAtStart);
    setLoadMoreErrorState(undefined);
    try {
      const snapshot = await readActivity(
        scope.config,
        vault,
        { limit: 30, cursor: nextActivityCursor },
        controller.signal,
      );
      if (controller.signal.aborted || activityScopeRef.current !== scopeAtStart) return;
      if (snapshot.status === "available") {
        setOlderActivity((prev) => ({
          scopeKey: scopeAtStart,
          items: mergeActivityPages(prev.scopeKey === scopeAtStart ? prev.items : [], snapshot.data.items),
          nextCursor: snapshot.data.nextCursor,
          initialized: true,
        }));
      } else {
        setLoadMoreErrorState({ scopeKey: scopeAtStart, message: snapshot.message });
      }
    } catch (error) {
      if (!controller.signal.aborted && activityScopeRef.current === scopeAtStart) {
        setLoadMoreErrorState({ scopeKey: scopeAtStart, message: errorMessage(error) });
      }
    } finally {
      if (!controller.signal.aborted && activityScopeRef.current === scopeAtStart) {
        setLoadingMoreScope((current) => (current === scopeAtStart ? null : current));
      }
    }
  }, [nextActivityCursor, loadingMoreActivity, scope.config, vault]);

  const hireBaseHref = vaultHref("/permissions", vault);
  const planFarmhandParam =
    summaryData?.plan?.kind === "hosted" &&
    summaryData.plan.settingsStatus === "verified" &&
    (summaryData.plan.farmhand === "weathervane" || summaryData.plan.farmhand === "trench-digger")
      ? `&farmhand=${summaryData.plan.farmhand}`
      : "";
  const permissionsPlanHref = `${hireBaseHref}${planFarmhandParam}`;
  const withdrawHref = vaultHref("/withdraw", vault);
  const pairAgentHref = `${hireBaseHref}&operator=custom`;
  const fullActivityHref = `${vaultHref("/vault", vault)}&tab=activity`;

  const originView = useMemo<OriginStatusView>(() => {
    if (scope.origin.isLoading) return { status: "checking" };
    if (scope.origin.error) {
      return {
        status: "error",
        message: errorMessage(scope.origin.error),
        retrying: scope.origin.isFetching,
        onRetry: () => void scope.origin.refetch(),
      };
    }
    if (scope.origin.data?.status === "unverified") {
      const remembered = watched.vaults.some((entry) => entry.toLowerCase() === vault.toLowerCase());
      return {
        status: "unverified",
        partial: scope.origin.data.partial,
        reason: scope.origin.data.reason,
        vault,
        remembered,
        onForget: () => watched.remove(vault),
      };
    }
    if (scope.origin.data?.status === "verified") return { status: "verified" };
    return { status: "checking" };
  }, [scope.origin, watched, vault]);
  const originVerified = originView.status === "verified";

  const grantPool = useMemo(
    () => (completeHosted.complete ? completeHosted.grants : (state?.grants ?? [])),
    [completeHosted.complete, completeHosted.grants, state?.grants],
  );
  const grantPoolNow = completeHosted.complete ? completeHosted.nowSeconds : (state?.nowSeconds ?? 0n);

  const handleStopOverlap = useCallback(() => {
    if (!summaryData || !originVerified) return;
    const grants = resolveOlderOverlapGrants(summaryData, grantPool, grantPoolNow);
    if (scope.verified && grants.length > 0) {
      stopRevoke.open(grants);
      return;
    }
    router.push(vaultHref("/revoke", vault));
  }, [summaryData, originVerified, scope.verified, grantPool, grantPoolNow, stopRevoke, router, vault]);

  const handleMoneyAction = useCallback(
    (moneyAction: MoneyActionKind) => {
      if (!originVerified) return;
      switch (moneyAction) {
        case "deposit":
          openStock();
          return;
        case "withdraw-asset":
        case "withdraw-stable":
        case "withdraw-all":
          router.push(withdrawHref);
          return;
        case "stop-buying": {
          const buyGrants = resolvePlanGrantsFromState(
            summaryData?.plan ?? null,
            grantPool,
            grantPoolNow,
            "buy",
          );
          if (scope.verified && buyGrants.length > 0) {
            stopRevoke.open(buyGrants);
          } else {
            router.push(vaultHref("/revoke", vault));
          }
          return;
        }
        case "stop-plan": {
          const planGrants = resolvePlanGrantsFromState(
            summaryData?.plan ?? null,
            grantPool,
            grantPoolNow,
          );
          if (scope.verified && planGrants.length > 0) {
            stopRevoke.open(planGrants);
          } else {
            router.push(vaultHref("/revoke", vault));
          }
          return;
        }
        case "extend-budget":
        case "set-new-end-date":
        case "resume-plan":
          router.push(permissionsPlanHref);
          return;
        case "keep-holding":
          return;
      }
    },
    [
      originVerified,
      scope.verified,
      openStock,
      router,
      withdrawHref,
      summaryData?.plan,
      grantPool,
      grantPoolNow,
      stopRevoke,
      vault,
      permissionsPlanHref,
    ],
  );

  // Wall-clock reference for stale-summary detection when RPC state is deferred (e.g. disconnected Overview visitor).
  const [wallClockMs, setWallClockMs] = useState<number>(0);
  useEffect(() => {
    const syncClock = () => setWallClockMs(Date.now());
    syncClock();
    const timer = window.setInterval(syncClock, 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const effectiveWallClockMs = Math.max(wallClockMs, summaryQuery.dataUpdatedAt);
  const nowSeconds = resolveVaultNowSeconds(state?.nowSeconds, effectiveWallClockMs);

  const summaryStatus = indexerViewStatus(summaryQuery);
  useEffect(() => {
    if (
      summaryStatus === "error" ||
      summaryStatus === "not-available" ||
      summaryStatus === "not-configured" ||
      summaryStatus === "unknown-vault"
    ) {
      onNeedRpcState();
    }
  }, [summaryStatus, onNeedRpcState]);
  const heartbeatStatus = indexerViewStatus(heartbeatQuery);
  const historyStatus = indexerViewStatus(historyQuery);
  const activityStatus: ActivityFeedStatus = indexerViewStatus(activityQuery);
  const fillsStatus: FillsViewProps["status"] =
    fillGrantIds.length === 0
      ? "idle"
      : indexerViewStatus({
          isPending: fillsQuery.isPending,
          isError: fillsQuery.isError,
          availability: fillsQuery.availability as
            | "available"
            | "not-configured"
            | "not-available"
            | undefined,
          data: fillsQuery.data,
        });

  const planFills = useMemo(() => toPlanFills(fillsQuery.data), [fillsQuery.data]);
  const staleCheck = useMemo(
    () =>
      summaryData
        ? detectStaleSummary(summaryData, nowSeconds, summaryQuery.indexedBlock)
        : null,
    [summaryData, nowSeconds, summaryQuery.indexedBlock],
  );

  const stateTokenMeta = useMemo<ActivityTokenMeta[]>(
    () =>
      state
        ? state.tokens.map((token) => ({
            address: token.address,
            symbol: token.symbol,
            decimals: token.decimals,
          }))
        : scope.config.tokens.map((token) => ({
            address: token.address,
            symbol: token.symbol,
            decimals: token.decimals,
          })),
    [state, scope.config.tokens],
  );

  const stateTokenPricing = useMemo(() => {
    if (!state) return undefined;
    const map = new Map<string, TokenPricing>();
    for (const token of state.tokens) {
      if (token.pricing) map.set(token.address.toLowerCase(), token.pricing);
    }
    return map.size > 0 ? map : undefined;
  }, [state]);

  const [tradeNotificationsPref] = useLocalStorage(TRADE_NOTIFICATIONS_PREF_KEY);
  const [tradeToasts, setTradeToasts] = useState<TradeToastItem[]>([]);
  const toastTrackerRef = useRef<TradeToastTracker>(createTradeToastTracker());
  const notifiedTxRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const toastTokenMeta = useMemo<ActivityTokenMeta[]>(() => {
    const byAddr = new Map<string, ActivityTokenMeta>();
    for (const token of stateTokenMeta) {
      byAddr.set(token.address.toLowerCase(), token);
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
  }, [stateTokenMeta, summaryData]);

  const toastContextRef = useRef<VaultTradeAlertContext>({
    tokens: toastTokenMeta,
    plan: summaryData?.plan ?? null,
    heartbeatPlanKind: heartbeatQuery.data?.planKind,
    heartbeatSettingsStatus: heartbeatQuery.data?.settingsStatus,
    verifiedSettingsHash,
    tradeNotificationsPref,
    isOwner: scope.isOwner,
    publicClient,
  });
  const activeToastScope = `${scope.config.id}:${vault.toLowerCase()}`;
  const activeToastScopeRef = useRef(activeToastScope);
  useEffect(() => {
    activeToastScopeRef.current = activeToastScope;
    toastContextRef.current = {
      tokens: toastTokenMeta,
      plan: summaryData?.plan ?? null,
      heartbeatPlanKind: heartbeatQuery.data?.planKind,
      heartbeatSettingsStatus: heartbeatQuery.data?.settingsStatus,
      verifiedSettingsHash,
      tradeNotificationsPref,
      isOwner: scope.isOwner,
      publicClient,
    };
  });

  const heartbeatLatestExecution = heartbeatQuery.data?.latestExecution;
  const hasPublicClient = Boolean(publicClient);
  useEffect(() => {
    if (!scope.isOwner || !hasPublicClient) return;
    const { nextTracker, newExecution } = advanceTradeToastTracker(toastTrackerRef.current, {
      chainId: scope.config.id,
      vault,
      execution: heartbeatLatestExecution,
      heartbeatReady: heartbeatStatus === "ready",
      originVerified,
    });
    toastTrackerRef.current = nextTracker;
    if (!newExecution) return;

    const requestScope = `${scope.config.id}:${vault.toLowerCase()}`;
    void handleVaultHeartbeatExecution({
      config: scope.config,
      vault,
      execution: newExecution,
      originVerified,
      getContext: () => toastContextRef.current,
      isActive: () => mountedRef.current && activeToastScopeRef.current === requestScope,
      notifiedTxIds: notifiedTxRef.current,
      onToast: (toast) => {
        setTradeToasts((prev) => {
          if (prev.some((item) => item.id === toast.id)) return prev;
          return [toast, ...prev].slice(0, 3);
        });
      },
    });
  }, [scope.config, scope.isOwner, hasPublicClient, vault, heartbeatLatestExecution, heartbeatStatus, originVerified]);

  const dismissTradeToast = useCallback((id: string) => {
    setTradeToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const expectedSettingsHash = useMemo(
    () =>
      matchingSettingsHashForPlan(
        summaryData?.plan ?? null,
        heartbeatQuery.data?.settingsHash,
        heartbeatQuery.data?.planId,
      ),
    [summaryData?.plan, heartbeatQuery.data?.settingsHash, heartbeatQuery.data?.planId],
  );

  const summaryView = {
    status: summaryStatus,
    data: summaryData,
    indexedBlock: summaryQuery.indexedBlock,
    unavailableMessage: summaryQuery.unavailableMessage,
    errorMessage: summaryQuery.error ? errorMessage(summaryQuery.error) : undefined,
    refetchError:
      summaryData && summaryQuery.isRefetchError && summaryQuery.error
        ? errorMessage(summaryQuery.error)
        : undefined,
    retrying: summaryQuery.isFetching,
    onRetry: () => void summaryQuery.refetch(),
  };

  const heartbeatView = {
    status: heartbeatStatus,
    data: heartbeatQuery.data,
    verifiedReports: heartbeatQuery.verifiedReports,
    verifiedLiveness: heartbeatQuery.verifiedLiveness,
    proofsPending: heartbeatQuery.proofsPending,
    proofError: heartbeatQuery.proofError ? errorMessage(heartbeatQuery.proofError) : undefined,
    sessionAddress: heartbeatQuery.sessionAddress,
    unavailableMessage: heartbeatQuery.unavailableMessage,
    errorMessage: heartbeatQuery.error ? errorMessage(heartbeatQuery.error) : undefined,
    retrying: heartbeatQuery.isFetching,
    onRetry: () => void heartbeatQuery.refetch(),
  };

  const historyView = {
    status: historyStatus,
    data: historyQuery.data,
    range: historyRange,
    onRangeChange: setHistoryRange,
    unavailableMessage: historyQuery.unavailableMessage,
    errorMessage: historyQuery.error ? errorMessage(historyQuery.error) : undefined,
    retrying: historyQuery.isFetching,
    onRetry: () => void historyQuery.refetch(),
  };

  const fillsView = {
    status: fillsStatus,
    fills: planFills,
    unavailableMessage: fillsQuery.unavailableMessage,
    errorMessage: fillsQuery.error ? errorMessage(fillsQuery.error) : undefined,
    retrying: fillsQuery.isFetching,
    onRetry: () => void fillsQuery.refetch(),
  };

  const activityView = {
    status: activityStatus,
    items: mergedActivityItems,
    sessionAddress: activityQuery.sessionAddress,
    unavailableMessage: activityQuery.unavailableMessage,
    errorMessage: activityQuery.error ? errorMessage(activityQuery.error) : undefined,
    retrying: activityQuery.isFetching,
    onRetry: () => void activityQuery.refetch(),
  };

  const headerLatestReport = useMemo(() => {
    const plan = summaryData?.plan ?? null;
    const grantIds = plan ? plan.grants.map((grant) => grant.grantId) : [];
    const preferredGrantId = plan?.latest?.grantId ?? null;
    const fromHeartbeat = selectLatestVerifiedReport(heartbeatQuery.verifiedReports, {
      grantIds,
      preferredGrantId,
      proofsPending: heartbeatQuery.proofsPending,
    });
    if (fromHeartbeat.report) {
      return {
        report: fromHeartbeat.report,
        grantId: fromHeartbeat.grantId,
        vault: fromHeartbeat.vault,
        sessionAddress: heartbeatQuery.sessionAddress ?? null,
      };
    }
    if (activityProofsQuery.data && activityProofsQuery.data.size > 0) {
      const fromActivity = selectLatestVerifiedReport([...activityProofsQuery.data.values()], {
        grantIds,
        preferredGrantId,
      });
      if (fromActivity.report) {
        return {
          report: fromActivity.report,
          grantId: fromActivity.grantId,
          vault: fromActivity.vault,
          sessionAddress: activityQuery.sessionAddress ?? null,
        };
      }
    }
    return { report: null, grantId: null, vault: null, sessionAddress: null };
  }, [
    summaryData?.plan,
    heartbeatQuery.verifiedReports,
    heartbeatQuery.proofsPending,
    heartbeatQuery.sessionAddress,
    activityProofsQuery.data,
    activityQuery.sessionAddress,
  ]);

  // Other live limits on the vault from chain reads, so the header never implies the plan's tokens are the only ones.
  const otherLimitsText = state && summaryData?.plan ? describeOtherChainLimits(state, summaryData, scope.config.farmhandOperator) : undefined;

  return (
    <>
      <VaultMoneyHeader
        otherLimitsText={otherLimitsText}
        viewerIsOwner={scope.isOwner}
        config={scope.config}
        vaultName={scope.name}
        nowSeconds={nowSeconds}
        summary={summaryView}
        origin={originView}
        onDeposit={originVerified ? openStock : undefined}
        withdrawHref={originVerified ? withdrawHref : undefined}
        onRefreshAll={refreshAll}
        fallbackHero={state ? <Summary scope={scope} state={state} onStock={openStock} /> : undefined}
        latestReport={headerLatestReport.report}
        latestReportGrantId={headerLatestReport.grantId}
        latestReportVault={headerLatestReport.vault}
        payloadSessionAddress={headerLatestReport.sessionAddress}
        walletSession={walletSession}
      />

      {staleCheck?.hasStalePrice && summaryStatus !== "ready" && (
        <Notice kind="warning">
          Some Chainlink price feeds are stale right now. On-chain token balances remain exact.
        </Notice>
      )}

      <OwnerActionNote scope={scope} />

      <div className="ws-tabs" role="tablist" aria-label="Vault sections">
        {TABS.map(([id, label], index) => (
          <button
            key={id}
            id={`vault-tab-${id}`}
            type="button"
            role="tab"
            aria-controls="vault-tab-panel"
            aria-selected={tab === id}
            tabIndex={tab === id ? 0 : -1}
            className={`ws-tab ${tab === id ? "is-active" : ""}`}
            onClick={() => selectTab(id)}
            onKeyDown={(event) => {
              const positions: Record<string, number> = {
                ArrowLeft: (index - 1 + TABS.length) % TABS.length,
                ArrowRight: (index + 1) % TABS.length,
                Home: 0,
                End: TABS.length - 1,
              };
              const next = TABS[positions[event.key]]?.[0];
              if (!next) return;
              event.preventDefault();
              selectTab(next);
              document.getElementById(`vault-tab-${next}`)?.focus();
            }}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="ws-vault-body" id="vault-tab-panel" role="tabpanel" aria-labelledby={`vault-tab-${tab}`}>
        {tab === "overview" && (
          <VaultOverviewContent
            viewerIsOwner={scope.isOwner}
            config={scope.config}
            vaultName={scope.name}
            nowSeconds={nowSeconds}
            summary={summaryView}
            heartbeat={heartbeatView}
            history={historyView}
            fills={fillsView}
            activity={activityView}
            originStatus={originView.status}
            tokens={stateTokenMeta}
            tokenPricing={stateTokenPricing}
            verifiedActivityReports={mergedVerifiedReports}
            onMoneyAction={originVerified ? handleMoneyAction : undefined}
            onStopOverlap={originVerified ? handleStopOverlap : undefined}
            hireHref={hireBaseHref}
            pairAgentHref={pairAgentHref}
            onOpenBalances={originVerified ? openStock : undefined}
            onOpenFullActivity={() => selectTab("activity")}
            fullActivityHref={fullActivityHref}
            walletSession={walletSession}
            onSignIn={openSignInModal}
          />
        )}
        {tab === "balances" &&
          (state ? (
            <Balances
              scope={scope}
              state={state}
              stockRef={stockSection}
              initialDepositAmount={initialDepositAmount}
              initialDepositToken={initialDepositToken}
              onOpenProtections={() => selectTab("protections")}
            />
          ) : scope.state.error ? (
            <ReadError
              title="Could not read the vault"
              retrying={scope.state.isFetching}
              onRetry={() => void scope.state.refetch()}
            >
              {errorMessage(scope.state.error)}
            </ReadError>
          ) : (
            <Skeleton label="Loading on-chain vault balances" />
          ))}
        {tab === "protections" &&
          (state ? (
            <VaultProtectionsPanel scope={scope} state={state} />
          ) : scope.state.error ? (
            <ReadError
              title="Could not read the vault"
              retrying={scope.state.isFetching}
              onRetry={() => void scope.state.refetch()}
            >
              {errorMessage(scope.state.error)}
            </ReadError>
          ) : (
            <Skeleton label="Loading vault protections" />
          ))}
        {tab === "permissions" &&
          (state ? (
            <Permissions
              scope={scope}
              state={state}
              permit={permit}
              action={directLink ? action : undefined}
              summary={summaryData}
            />
          ) : scope.state.error ? (
            <ReadError
              title="Could not read the vault"
              retrying={scope.state.isFetching}
              onRetry={() => void scope.state.refetch()}
            >
              {errorMessage(scope.state.error)}
            </ReadError>
          ) : (
            <Skeleton label="Loading signed limits" />
          ))}
        {tab === "activity" && (
          <VaultActivityFeed
            items={mergedActivityItems}
            status={activityStatus}
            unavailableMessage={activityQuery.unavailableMessage}
            errorMessage={activityQuery.error ? errorMessage(activityQuery.error) : undefined}
            retrying={activityQuery.isFetching}
            onRetry={() => void activityQuery.refetch()}
            config={scope.config}
            tokens={stateTokenMeta}
            verifiedReports={mergedVerifiedReports}
            expectedSettingsHash={expectedSettingsHash}
            signerLabel={activeProofSignerLabel}
            activePlanGrantIds={activePlanGrantIdSet}
            currentPlanKind={summaryData?.plan?.kind ?? null}
            permit={permit}
            clearPermitHref={fullActivityHref}
            nextCursor={nextActivityCursor}
            loadingMore={loadingMoreActivity}
            loadMoreError={loadMoreError}
            onLoadMore={() => void loadMoreActivity()}
            walletSession={walletSession}
            payloadSessionAddress={activityQuery.sessionAddress}
            onSignIn={openSignInModal}
          />
        )}
      </div>

      {stopRevoke.dialog}
      <TradeToastStack items={tradeToasts} onDismiss={dismissTradeToast} />
      <OwnerNote />
    </>
  );
}

function Summary({ scope, state, onStock }: { scope: VaultScope; state: VaultState; onStock: () => void }) {
  const usd = vaultUsdSummary(state);
  const status = fieldStatus(state);
  const ended = classifyEndedGrants(state.grants, state.nowSeconds);
  const statusBadge =
    status === "active" && scope.config.routeUnavailable
      ? ({ label: "Can't trade here", kind: "warning" } as const)
      : ended.kind === "expired"
        ? ({ label: formatPlanEnded(ended.endedAt), kind: "warning" } as const)
        : FIELD_STATUS[status];
  const unavailableNotice = routeUnavailableNotice(scope.config);
  return (
    <>
      <header className="barn-hero-card">
        <div className="barn-hero-rail">
          <div className="barn-hero-id">
            <span className="barn-kicker">
              <Icon name="barn" /> YOUR VAULT
            </span>
            <h1>{scope.name}</h1>
            <p className="barn-hero-caption">Your vault holds the tokens your Farmhands may trade. Only you can withdraw.</p>
          </div>
          <div className="read-permit-badges">
            <ChainLabel name={scope.config.name} testnet={scope.config.testnet} />
            <Status {...statusBadge} />
            {fieldHasUnprotectedPermit(state) && <Status label="Price check off" kind="neutral" />}
          </div>
        </div>

        <div className="barn-hero-body">
          <div className="barn-hero-chest">
            <SpotArt asset={art.vaultBarnChest} className="barn-chest-art" />
            <div>
              <small className="barn-balance-label">Vault balance</small>
              <strong className="barn-hero-value">{usd.value !== undefined ? formatUsd(usd.value) : "-"}</strong>
              <small className="muted">
                {usd.empty
                  ? "Empty vault. Deposit to get started."
                  : usd.value !== undefined
                    ? usd.partial
                      ? "Partial Chainlink USD estimate"
                      : "Chainlink USD estimate"
                    : "Live on-chain token balances"}
              </small>
              <div className="vault-detail-address">
                Owner <AddressText config={scope.config} address={state.owner} />
              </div>
            </div>
          </div>

          <div className="barn-owner-actions" aria-label="Owner-only actions">
            <span className="vault-owner-label">
              <Icon name="lock" /> Only you can withdraw
            </span>
            <div className="actions">
              <button
                type="button"
                className="game-btn game-btn-gold game-btn-sm"
                title="Deposit tokens into your vault"
                onClick={onStock}
              >
                <Icon name="sprout" /> Deposit
              </button>
              <Link
                className="game-btn game-btn-wood game-btn-sm"
                title="Withdraw tokens back to your wallet"
                href={vaultHref("/withdraw", state.address)}
              >
                <Icon name="crate" /> Withdraw
              </Link>
              <Link
                className="game-btn game-btn-wood game-btn-sm"
                title="Add an agent and sign its limits"
                href={vaultHref("/permissions", state.address)}
              >
                <Icon name="permit" /> Add an agent
              </Link>
              <Link
                className="game-btn game-btn-danger game-btn-sm"
                title="Permanently revoke Farmhand trading access"
                href={vaultHref("/revoke", state.address)}
              >
                <Icon name="gate" /> Revoke access
              </Link>
            </div>
            <Link className="text-link small" href={`${vaultHref("/withdraw", state.address)}&ownerCall=1#owner-call`}>
              Advanced owner call →
            </Link>
          </div>
        </div>
      </header>

      {unavailableNotice && <Notice kind="warning">{unavailableNotice}</Notice>}
      {status === "paused" && (
        <Notice kind="warning">The swap adapter for these active limits is switched off. Enable it under Swap adapters before trades can run.</Notice>
      )}
      {status === "revoked" && (
        <Notice kind="danger">
          The Farmhand&apos;s limits are revoked. Every later trade under them is blocked on-chain. Your tokens are in your vault. Only you can withdraw.
        </Notice>
      )}
      {status === "expired" && (
        <Notice kind="warning">These limits have ended. Sign new limits if you want a Farmhand to trade again.</Notice>
      )}
    </>
  );
}

function StockBarnCard({
  scope,
  state,
  sectionRef,
  initialDepositAmount,
  initialDepositToken,
}: {
  scope: VaultScope;
  state: VaultState;
  sectionRef: React.RefObject<HTMLElement | null>;
  initialDepositAmount?: string;
  initialDepositToken?: string;
}) {
  const { config, account, canSign, verified, isOwner, ownerActions } = scope;
  const wagmiConfig = useConfig();
  const client = usePublicClient({ chainId: config.id });
  const { mutate: switchChain } = useSwitchChain();
  const adapterSignature = state.adapters
    .map((a) => `${a.address.toLowerCase()}:${a.enabled ? "1" : "0"}`)
    .sort()
    .join(",");
  const guardQuery = useQuery({
    queryKey: ["vault-guard-settings", config.id, state.address.toLowerCase(), adapterSignature],
    enabled: Boolean(client),
    staleTime: 30_000,
    retry: false,
    queryFn: async () => {
      if (!client) throw new Error("Network client is not ready.");
      return probeVaultGuardSettings(client, config, state);
    },
  });
  const hasGuardedAdapter = guardQuery.data?.status === "active";
  const { prepare, simulate, send } = useDeposit(config, state.address, account, ownerActions);
  const allowToken = useCallback(
    async (settings: TokenSettingInput[]) => {
      if (!client) throw new Error(TOKEN_PROTECTION_REVIEW_TEXT["grant-invalidation-review-unavailable"]);
      const review = await reviewTokenProtection(client, state.address, encodeSetTokens(settings));
      if (review.code !== "no-impact") throw new Error(TOKEN_PROTECTION_REVIEW_TEXT[review.code]);
      return writeContract(wagmiConfig, {
        chainId: config.id,
        address: state.address,
        abi: frogVaultAbi,
        functionName: "setTokens",
        args: [settings],
      });
    },
    [wagmiConfig, config.id, state.address, client],
  );
  const [customAddress, setCustomAddress] = useState("");
  const depositableAddresses = useMemo(() => {
    const seen = new Set<string>();
    const addrs: Address[] = [];
    for (const t of config.tokens) {
      const k = t.address.toLowerCase();
      if (!seen.has(k)) {
        seen.add(k);
        addrs.push(t.address);
      }
    }
    for (const t of state.tokens) {
      const k = t.address.toLowerCase();
      if (t.config.allowed && t.decimals !== undefined && !seen.has(k)) {
        seen.add(k);
        addrs.push(t.address);
      }
    }
    return addrs;
  }, [config.tokens, state.tokens]);
  const walletBalances = useWalletTokenBalances(config, account, depositableAddresses);
  const customQuery = useCustomDepositToken(config, state.address, account, customAddress);
  const depositTokens = useMemo(
    () => buildDepositTokenOptions(state.tokens, walletBalances.data, config.tokens),
    [state.tokens, walletBalances.data, config.tokens],
  );
  const hasActiveFarmhand = activeGrants(state).length > 0;
  const walletNeedsTokens = needsDepositTokens(config, depositTokens, account);
  const { lowGas, balanceLabel, refetch: refetchNativeBalance } = useLowGasContext(config, account);
  const showInlineFaucet = walletNeedsTokens || lowGas;
  const lowGasNote = lowGas && balanceLabel
    ? `Your wallet has ${balanceLabel}. Get test funds for gas and demo tokens.`
    : undefined;

  const refresh = useCallback(() => {
    void scope.state.refetch();
    void walletBalances.refetch();
    refetchNativeBalance();
    if (customAddress.trim()) void customQuery.refetch();
  }, [scope.state, walletBalances, refetchNativeBalance, customQuery, customAddress]);

  return (
    <>
      {!showInlineFaucet && <FaucetCard variant="card" onClaimed={refresh} secondary />}
      <DepositForm
        config={config}
        vault={state.address}
        vaultName={scope.name}
        vaultOwner={state.owner}
        account={account}
        onChain={canSign}
        verified={verified}
        isOwner={isOwner}
        hasActiveFarmhand={hasActiveFarmhand}
        hasGuardedAdapter={hasGuardedAdapter}
        tokens={depositTokens}
        walletBalancesLoading={walletBalances.isLoading}
        customAddress={customAddress}
        onCustomAddressChange={setCustomAddress}
        customToken={customQuery.data ?? null}
        customLoading={customQuery.isFetching}
        customError={customQuery.error ? errorMessage(customQuery.error) : undefined}
        prepare={prepare}
        simulate={simulate}
        send={send}
        requireOracle={state.requireOracle}
        onAllowToken={allowToken}
        onConfirmed={refresh}
        onRefresh={refresh}
        onSwitchChain={() => switchChain({ chainId: config.id as SupportedChainId })}
        faucetSlot={showInlineFaucet ? <FaucetCard variant="inline" contextNote={lowGasNote} onClaimed={refresh} secondary /> : undefined}
        forceFaucetSlot={lowGas}
        sectionRef={sectionRef}
        initialSelection={initialDepositToken}
        initialAmount={initialDepositAmount}
      />
    </>
  );
}

function Balances({
  scope,
  state,
  stockRef,
  initialDepositAmount,
  initialDepositToken,
  onOpenProtections,
}: {
  scope: VaultScope;
  state: VaultState;
  stockRef: React.RefObject<HTMLElement | null>;
  initialDepositAmount?: string;
  initialDepositToken?: string;
  onOpenProtections: () => void;
}) {
  const tx = useAdapterToggle(scope);
  return (
    <>
      <StockBarnCard
        scope={scope}
        state={state}
        sectionRef={stockRef}
        initialDepositAmount={initialDepositAmount}
        initialDepositToken={initialDepositToken}
      />

      <section className="vault-ledger" role="region" aria-label="Balances">
        <header className="vault-ledger-rail">
          <h2>
            <Icon name="crate" /> Tokens in your vault
          </h2>
          <ChainLabel name={scope.config.name} testnet={scope.config.testnet} />
        </header>
        <table className="vault-balance-table">
          <thead>
            <tr>
              <th scope="col">Token</th>
              <th scope="col">Balance</th>
              <th scope="col">USD estimate</th>
            </tr>
          </thead>
          <tbody>
            {state.nativeBalance !== undefined && scope.config.chain.nativeCurrency && (
              <tr>
                <th scope="row">
                  <TokenChip symbol={scope.config.nativeSymbol} />
                  <small>Native currency</small>
                </th>
                <td>{amountText(state.nativeBalance, scope.config.chain.nativeCurrency)}</td>
                <td>{state.nativeBalance === 0n ? "$0.00" : "No price configured"}</td>
              </tr>
            )}
            {state.tokens.map((t) => (
              <tr key={t.address}>
                <th scope="row">
                  <TokenChip symbol={t.symbol} />
                  <small>{findToken(scope.config, t.address)?.name ?? shortAddress(t.address)}</small>
                </th>
                <td>{t.balance === undefined ? "Unavailable" : amountText(t.balance, t)}</td>
                <td>
                  {t.pricing?.kind === "not-priced"
                    ? "Not priced"
                    : t.usdValue !== undefined
                      ? formatUsd(t.usdValue)
                      : t.pricing?.kind === "stale"
                        ? "No fresh price"
                        : t.balance === 0n
                          ? "$0.00"
                          : "Price unavailable"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {state.tokens.length === 0 && state.nativeBalance === undefined && (
          <p className="vault-ledger-note">No token balances available on this network yet.</p>
        )}
        <p className="vault-ledger-note">
          USD figures come from each token&apos;s Chainlink feed when it is fresh. Trades are bounded by your limits, with the price check on top.
        </p>
      </section>

      <section className="card">
        <div className="card-head">
          <div>
            <span className="eyebrow">PRICE CHECK RULES</span>
            <h2>Allowed tokens</h2>
          </div>
          <button
            type="button"
            className="game-btn game-btn-wood game-btn-sm"
            onClick={onOpenProtections}
          >
            Edit protections
          </button>
        </div>
        <div className="table-wrap vault-whitelist-table" role="region" aria-label="Token whitelist" tabIndex={0}>
          <table>
            <thead>
              <tr>
                <th>Token</th>
                <th>Price check</th>
                <th>Chainlink feed</th>
                <th>Max spread</th>
                <th>Max age</th>
              </tr>
            </thead>
            <tbody>
              {state.tokens.map((t) => {
                const c = t.config;
                return (
                  <tr key={t.address}>
                    <td>
                      <strong>{t.symbol}</strong> <AddressText config={scope.config} address={t.address} />
                    </td>
                    <td>
                      {!c.allowed ? (
                        <Status label="Not whitelisted" />
                      ) : c.oracleCheckDisabled ? (
                        <Status label="Price check off" kind="neutral" />
                      ) : (
                        <Status label="Price check on" kind="success" />
                      )}
                    </td>
                    <td data-label="Chainlink feed">
                      {c.allowed && c.feed !== zeroAddress
                        ? findFeed(scope.config, c.feed)?.description ?? shortAddress(c.feed)
                        : "No feed"}
                    </td>
                    <td data-label="Max spread">{c.allowed ? formatBps(c.maxSpreadBps) : "-"}</td>
                    <td data-label="Max age">{c.allowed ? formatDuration(c.maxStaleness) : "-"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card ws-vault-details">
        <div className="card-head">
          <div>
            <span className="eyebrow">CONTRACT DETAILS</span>
            <h2>Vault details &amp; swap adapters</h2>
          </div>
          <span className="ws-record-seal">
            <Icon name="shield" />
          </span>
        </div>
        <Kv
          rows={[
            ["Vault", <AddressText key="v" config={scope.config} address={state.address} />],
            ["Owner", <AddressText key="o" config={scope.config} address={state.owner} />],
            ["Network", `${scope.config.name} · chain ${scope.config.id}`],
            [
              "Factory origin",
              scope.origin.data?.status === "verified"
                ? `Verified: VaultCreated from ${shortAddress(scope.origin.data.factory)}${scope.origin.data.blockNumber ? ` in block ${scope.origin.data.blockNumber}` : ""}`
                : "Not verified",
            ],
            ["Native fee token", scope.config.nativeSymbol],
            ["Grants issued", state.nextGrantId <= 1n ? "No grants yet" : formatIssuedGrants(state.nextGrantId)],
          ]}
        />
        <h3>Swap adapters</h3>
        {state.adapters.length === 0 && <p className="muted small">No swap tools enabled on this vault yet.</p>}
        {state.adapters.map((a) => (
          <div key={a.address} className="ff-adapter-row">
            <span>
              <strong>{adapterLabel(scope.config, a.address)}</strong>{" "}
              <AddressText config={scope.config} address={a.address} />
            </span>
            <Status label={a.enabled ? "Enabled" : "Disabled"} kind={a.enabled ? "success" : "neutral"} />
            {a.enabled && (
              <button type="button" className="game-btn game-btn-danger game-btn-sm" onClick={() => tx.open(a.address, false)}>
                Disable adapter
              </button>
            )}
          </div>
        ))}
        {tx.dialog}
      </section>
    </>
  );
}

function Permissions({
  scope,
  state,
  permit,
  action,
  summary,
}: {
  scope: VaultScope;
  state: VaultState;
  permit?: bigint;
  action?: PermitAction;
  summary?: Parameters<typeof resolvePermissionOwner>[2];
}) {
  const target = state.grants.find((grant) => grant.id === permit);
  const activeTarget = target && grantStatus(target, state.nowSeconds) === "active" ? target : undefined;
  const venueSpread = useDemoVenueSpreads(scope.config);
  const venueNoteFor = (adapter: Address): string | undefined => {
    const info = scope.config.adapters.find((entry) => entry.address.toLowerCase() === adapter.toLowerCase());
    if (!info) return undefined;
    if (info.kind === "oracle-swap") {
      return demoVenueNote(venueSpread(adapter));
    }
    return scope.config.testnet && info.kind === "uniswap-v3"
      ? "Venue: our own Uniswap v3 test pool, kept near Chainlink by a keeper on testnet."
      : undefined;
  };
  const pauseTrigger = useRef<HTMLButtonElement | null>(null);
  const restorePauseFocus = useCallback(() => {
    if (pauseTrigger.current?.isConnected) pauseTrigger.current.focus();
    else document.getElementById("vault-tab-permissions")?.focus();
  }, []);
  const revoke = useRevoke(scope, state, {
    pause: true,
    initial: action === "pause" || action === "fire" ? activeTarget : undefined,
    restoreFocus: restorePauseFocus,
  });
  const [changing, setChanging] = useState(action === "change" ? activeTarget?.id : undefined);
  const changeGrant = state.grants.find((grant) => grant.id === changing);
  const replacement = useRef<HTMLDivElement>(null);
  const changeTrigger = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (changing !== undefined) replacement.current?.focus();
  }, [changing]);
  const closeReplacement = useCallback(() => {
    setChanging(undefined);
    if (changeTrigger.current?.isConnected) changeTrigger.current.focus();
    else document.getElementById("vault-tab-permissions")?.focus();
  }, []);

  if (state.grants.length === 0) {
    return (
      <EmptyState
        eyebrow="No limits signed yet"
        title="Hire your first Farmhand"
        description="Start with Careful, Standard, or Busy limits and read the exact limits before you sign."
        art="permission-gate"
        actions={
          <Link className="game-btn game-btn-gold" href={vaultHref("/permissions", scope.vault)}>
            Hire a Farmhand
          </Link>
        }
      />
    );
  }

  // One gold action per tab: on an empty vault the header's Deposit leads, so Add an agent waits in wood.
  const vaultFunded = state.tokens.some((token) => (token.balance ?? 0n) > 0n);
  const ordered = target ? [target, ...state.grants.filter((grant) => grant.id !== target.id)] : state.grants;
  const activeList = ordered.filter((g) => grantStatus(g, state.nowSeconds) === "active");
  const retiredList = ordered.filter((g) => grantStatus(g, state.nowSeconds) !== "active");

  const renderCard = (g: VaultState["grants"][number]) => (
    <GrantCard
      key={g.id.toString()}
      grant={g}
      state={state}
      config={scope.config}
      selected={g.id === permit}
      owner={resolvePermissionOwner(g.id, g.operator, summary, formatFarmhandName, scope.config.farmhandOperator)}
      venueNote={venueNoteFor(g.adapter)}
      footer={
        <div className="read-permit-actions">
          {scope.isOwner && grantStatus(g, state.nowSeconds) === "active" && (
            <>
              <button
                type="button"
                className="btn btn-secondary btn-small"
                onClick={(event) => {
                  changeTrigger.current = event.currentTarget;
                  setChanging(g.id);
                }}
              >
                Change limits
              </button>
              <button
                type="button"
                className="game-btn game-btn-danger game-btn-sm"
                title="Revoke these limits on-chain for good"
                onClick={(event) => {
                  pauseTrigger.current = event.currentTarget;
                  revoke.open([g]);
                }}
              >
                Revoke
              </button>
            </>
          )}
          <Link className="text-link" href={permitHref(state.address, g.id, "activity")}>
            See activity
          </Link>
        </div>
      }
    />
  );

  return (
    <>
      <div className="ws-grants-intro">
        <div>
          <h2>Signed limits</h2>
          <p className="muted">
            Each agent&apos;s signed limits, with exact on-chain spend and trades left. Change limits or stop any agent anytime.
          </p>
        </div>
        {scope.isOwner && (
          <div className="actions">
            <Link
              className={`game-btn ${vaultFunded ? "game-btn-gold" : "game-btn-wood"} game-btn-sm`}
              href={vaultHref("/permissions", scope.vault)}
            >
              <Icon name="permit" /> Add an agent
            </Link>
            <Link className="game-btn game-btn-danger game-btn-sm" href={vaultHref("/revoke", scope.vault)}>
              <Icon name="gate" /> Revoke access
            </Link>
          </div>
        )}
      </div>

      {state.omittedGrants > 0n && (
        <Notice kind="warning">
          Showing the newest grants. {state.omittedGrants.toString()} older{" "}
          {state.omittedGrants === 1n ? "grant is" : "grants are"} not listed here.{" "}
          <Link className="text-link" href={vaultHref("/revoke", scope.vault)}>
            Look up and revoke an older grant by number
          </Link>
          .
        </Notice>
      )}
      {action && !activeTarget && (
        <Notice kind="warning">Those limits aren&apos;t active, or are older than the newest grants loaded here.</Notice>
      )}
      {changeGrant && (
        <div ref={replacement} className="permit-replacement-focus" tabIndex={-1} role="region" aria-label="Change limits">
          <GrantReplacement
            key={changeGrant.id.toString()}
            scope={scope}
            state={state}
            grant={changeGrant}
            onClose={closeReplacement}
          />
        </div>
      )}
      {activeList.length > 0 && <div className="ws-grant-cards">{activeList.map(renderCard)}</div>}
      {retiredList.length > 0 && (
        <section className="barn-retired-section" aria-label="Ended limits">
          <div className="barn-retired-head">
            <h3>{activeList.length > 0 ? `Ended limits · ${retiredList.length}` : "Ended limits · archived"}</h3>
            <span className="small muted">No remaining budget or trading authority</span>
          </div>
          <div className="ws-grant-cards">{retiredList.map(renderCard)}</div>
        </section>
      )}
      <BreakItPanel config={scope.config} state={state} initialGrantId={permit} />
      {revoke.dialog}
    </>
  );
}
