import type { Hex } from "viem";
import { findToken, type ChainConfig } from "@/config/chains";
import type { FillsLedger } from "@/farmhands/costbasis/indexer";
import type { GrantView, TokenPricing } from "@/lib/chainReads";
import type { GroupedActivityItem } from "@/lib/indexer/activity";
import type {
  VaultSummary,
  VaultSummaryByToken,
  VaultSummaryExit,
  VaultSummaryPlan,
} from "@/lib/indexer/generated";
import type { HeartbeatReport } from "@/lib/indexer/heartbeat";
import { isLivePermit } from "@/lib/policy";
import type { ReportRecord } from "@/lib/reports/envelopes";
import type { DecisionPayloadV2, HoldPayloadV2 } from "@/lib/reports/payload";
import type { ProofResult as VerifierProofResult, Verified } from "@/lib/reports/verify";
import type { PlanFill, TrenchDiggerExit, VaultSummaryV1 } from "../money/types";
import type { TakeProfitValuationState } from "../plan/TakeProfitBar";
import type {
  PlanAssetSummary,
  PlanLiveness,
  ProofResult as PlanProofResult,
  ReportPayloadV2 as PlanReportPayloadV2,
  VaultPlanSummary,
} from "../plan/types";

/** Threshold in seconds before a vault summary timestamp is flagged as behind the latest chain block. */
export const SUMMARY_STALE_LAG_SECONDS = 300;
/** Block lag threshold when /status reports a much newer indexed block than /summary asOf.block. */
export const SUMMARY_STALE_BLOCK_LAG = 20;

export function toSummaryExit(exit: VaultSummaryExit | undefined): TrenchDiggerExit | undefined {
  if (!exit) return undefined;
  if (exit.mode === "hold") return { mode: "hold" };
  if (
    exit.mode === "takeProfit" &&
    exit.upPct !== undefined &&
    exit.sellSharePct !== undefined &&
    exit.after !== undefined
  ) {
    return {
      mode: "takeProfit",
      upPct: exit.upPct,
      sellSharePct: exit.sellSharePct,
      after: exit.after,
    };
  }
  return undefined;
}

export function toPlanSummary(
  plan: VaultSummaryPlan,
  livenessOverride?: PlanLiveness | null,
): VaultPlanSummary {
  return {
    ...plan,
    liveness: livenessOverride ?? plan.liveness,
    settings: plan.settings
      ? {
          schema: plan.settings.schema,
          hash: plan.settings.hash,
          exit: toSummaryExit(plan.settings.exit),
          onPark: plan.settings.onPark,
          exitBeforeExpiry: plan.settings.exitBeforeExpiry,
        }
      : null,
  };
}

export function toSummaryV1(summary: VaultSummary): VaultSummaryV1 {
  return {
    ...summary,
    plan: summary.plan ? toPlanSummary(summary.plan) : null,
  };
}

/**
 * Derives TakeProfitBar's typed valuation state from live on-chain token pricing and summary metadata.
 * Marks a token with no configured feed as `not-priced` (never valued at zero or collapsed into stale).
 */
export function deriveTakeProfitValuation(
  asset: PlanAssetSummary,
  statePricing?: TokenPricing,
  summaryByToken?: readonly VaultSummaryByToken[],
  config?: ChainConfig,
): TakeProfitValuationState | undefined {
  if (statePricing?.kind === "not-priced") {
    return { kind: "not-priced", tokenSymbol: asset.asset.symbol, reason: statePricing.reason };
  }
  const byToken = summaryByToken?.find(
    (entry) => entry.token.toLowerCase() === asset.asset.address.toLowerCase(),
  );
  if (
    byToken?.priceStatus === "missing" &&
    !asset.price &&
    config &&
    !findToken(config, asset.asset.address)?.feed
  ) {
    return { kind: "not-priced", tokenSymbol: asset.asset.symbol, reason: "no-feed" };
  }
  if (asset.book?.upBps !== null && asset.book?.upBps !== undefined) {
    return { kind: "priced" };
  }
  return undefined;
}

type VerifiedReasonedV2 = Verified & {
  payload:
    | { kind: "hold"; value: HoldPayloadV2 }
    | { kind: "decision"; value: DecisionPayloadV2 };
};

export function isVerifiedReasonedV2(result: VerifierProofResult): result is VerifiedReasonedV2 {
  if (result.status !== "verified" || result.verified !== true) return false;
  if (result.payload.kind !== "hold" && result.payload.kind !== "decision") return false;
  return result.payload.value.schemaVersion === "2";
}

function parseBigIntSafe(raw: string | number | undefined): bigint {
  if (raw === undefined) return 0n;
  try {
    return BigInt(raw);
  } catch {
    return 0n;
  }
}

function compareVerifiedRows(a: HeartbeatReport, b: HeartbeatReport): number {
  const aPayload = isVerifiedReasonedV2(a.result) ? a.result.payload.value : null;
  const bPayload = isVerifiedReasonedV2(b.result) ? b.result.payload.value : null;
  const pairs: Array<[bigint, bigint]> = [
    [parseBigIntSafe(aPayload?.checkedAt), parseBigIntSafe(bPayload?.checkedAt)],
    [parseBigIntSafe(a.record.receivedAt), parseBigIntSafe(b.record.receivedAt)],
    [parseBigIntSafe(a.record.report.sequence), parseBigIntSafe(b.record.report.sequence)],
    [parseBigIntSafe(a.record.report.grantId), parseBigIntSafe(b.record.report.grantId)],
  ];
  for (const [av, bv] of pairs) {
    if (av !== bv) return av > bv ? 1 : -1;
  }
  return 0;
}

/**
 * Selects the newest browser-verified v2 hold/decision report from C3's useHeartbeat results.
 * Never exposes an unverified payload and never fabricates `verified: true`.
 */
export function selectLatestVerifiedReport(
  rows: readonly HeartbeatReport[],
  options?: {
    grantIds?: readonly string[];
    preferredGrantId?: string | null;
    proofsPending?: boolean;
  },
): {
  report: PlanReportPayloadV2 | null;
  proof: PlanProofResult | null;
  /** Grant ID from the selected verified row's signed envelope; null when no report is verified. */
  grantId: string | null;
  /** Vault from the selected verified row's signed envelope; null when no report is verified. */
  vault: string | null;
} {
  const allowedGrants =
    options?.grantIds && options.grantIds.length > 0 ? new Set(options.grantIds) : null;
  const scoped = allowedGrants
    ? rows.filter((row) => allowedGrants.has(row.record.report.grantId))
    : rows;

  const verified = scoped.filter((row) => isVerifiedReasonedV2(row.result));
  if (verified.length > 0) {
    let best = verified[0];
    for (let i = 1; i < verified.length; i += 1) {
      const candidate = verified[i];
      const cmp = compareVerifiedRows(candidate, best);
      if (
        cmp > 0 ||
        (cmp === 0 &&
          options?.preferredGrantId &&
          candidate.record.report.grantId === options.preferredGrantId &&
          best.record.report.grantId !== options.preferredGrantId)
      ) {
        best = candidate;
      }
    }
    const verifiedResult = best.result as VerifiedReasonedV2;
    return {
      report: verifiedResult.payload.value,
      proof: verifiedResult,
      grantId: best.record.report.grantId,
      vault: best.record.report.vault,
    };
  }

  if (scoped.length > 0) {
    let latestAttempt = scoped[0];
    for (let i = 1; i < scoped.length; i += 1) {
      if (compareVerifiedRows(scoped[i], latestAttempt) > 0) {
        latestAttempt = scoped[i];
      }
    }
    return {
      report: null,
      proof: latestAttempt.result,
      grantId: null,
      vault: null,
    };
  }

  if (options?.proofsPending) {
    return {
      report: null,
      proof: { status: "pending", verified: false },
      grantId: null,
      vault: null,
    };
  }

  return { report: null, proof: null, grantId: null, vault: null };
}

export function reportRecordKey(record: Pick<ReportRecord, "report">): string {
  return `${record.report.grantId}:${record.report.sequence}:${record.report.payloadHash.toLowerCase()}`;
}

export function indexVerifiedReports(
  rows: readonly HeartbeatReport[],
): ReadonlyMap<string, HeartbeatReport> {
  const map = new Map<string, HeartbeatReport>();
  for (const row of rows) {
    map.set(reportRecordKey(row.record), row);
  }
  return map;
}

export function toPlanFills(ledger: FillsLedger | undefined): PlanFill[] | undefined {
  if (!ledger) return undefined;
  return ledger.fills.map((fill) => ({
    grantId: fill.grantId,
    tokenIn: fill.tokenIn,
    tokenOut: fill.tokenOut,
    amountIn: fill.amountIn.toString(),
    amountOut: fill.amountOut.toString(),
    block: Number(fill.block),
    blockTime: fill.blockTime.toString(),
    txHash: fill.txHash,
    logIndex: fill.logIndex,
  }));
}

export interface StaleSummaryInfo {
  /** True when the indexed summary is behind the latest chain read or status block. */
  isIndexerStale: boolean;
  /** True when one or more token feeds in the summary are stale. */
  hasStalePrice: boolean;
  /** Seconds between RPC nowSeconds and summary.asOf.time when behind. */
  lagSeconds: number;
  /** Plain explanation shown when the indexer snapshot lags behind chain state. */
  detail: string | null;
}

/**
 * Resolves the comparison clock (unix seconds) for stale-summary detection and relative timestamps.
 * Prefers live on-chain block time when RPC state is loaded, and falls back to the browser wall clock
 * (never summary.asOf.time itself) so disconnected visitors still see time-lag staleness warnings.
 */
export function resolveVaultNowSeconds(rpcNowSeconds: bigint | undefined, wallClockMs: number): bigint {
  if (rpcNowSeconds !== undefined && rpcNowSeconds > 0n) return rpcNowSeconds;
  return wallClockMs > 0 ? BigInt(Math.floor(wallClockMs / 1000)) : 0n;
}

export function detectStaleSummary(
  summary: VaultSummary,
  nowSeconds: bigint,
  indexedBlock?: number,
): StaleSummaryInfo {
  const hasStalePrice =
    summary.money.byToken.some((token) => token.priceStatus === "stale") ||
    summary.money.pricing.partialReasons.includes("price-stale");

  const summaryTime = parseBigIntSafe(summary.asOf.time);
  const lagSeconds =
    nowSeconds > 0n && summaryTime > 0n && nowSeconds > summaryTime
      ? Number(nowSeconds - summaryTime)
      : 0;
  const blockBehind =
    indexedBlock !== undefined && indexedBlock > summary.asOf.block + SUMMARY_STALE_BLOCK_LAG;
  const timeBehind = lagSeconds > SUMMARY_STALE_LAG_SECONDS;
  const isIndexerStale = timeBehind || blockBehind;

  if (!isIndexerStale) {
    return { isIndexerStale: false, hasStalePrice, lagSeconds, detail: null };
  }

  const minutes = Math.max(1, Math.round(lagSeconds / 60));
  const detail = timeBehind
    ? `Indexer summary is about ${minutes} ${minutes === 1 ? "minute" : "minutes"} behind the latest block. Showing block ${summary.asOf.block}.`
    : `Indexer summary is at block ${summary.asOf.block}, behind indexed block ${indexedBlock}.`;

  return { isIndexerStale: true, hasStalePrice, lagSeconds, detail };
}

export function filterActivityByPermit(
  items: readonly GroupedActivityItem[],
  permit?: bigint,
): GroupedActivityItem[] {
  if (permit === undefined) return [...items];
  const target = permit.toString();
  return items.filter((item) => {
    switch (item.kind) {
      case "checks":
      case "trade":
        return item.grantId === target;
      case "hire":
      case "stop":
      case "permission-invalidated":
        return item.grants.includes(target);
      default:
        return false;
    }
  });
}

export function mergeActivityPages(
  firstPage: readonly GroupedActivityItem[],
  olderPages: readonly GroupedActivityItem[],
): GroupedActivityItem[] {
  const seen = new Set<string>();
  const merged: GroupedActivityItem[] = [];
  for (const item of [...firstPage, ...olderPages]) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  return merged;
}

export function resolvePlanGrantsFromState(
  plan: VaultSummaryPlan | null,
  stateGrants: readonly GrantView[],
  nowSeconds: bigint,
  role?: "buy" | "sell",
): GrantView[] {
  if (!plan) return [];
  const wantedIds = new Set(
    plan.grants
      .filter((grant) => !grant.revoked && (!role || grant.role === role))
      .map((grant) => grant.grantId),
  );
  return stateGrants.filter(
    (grant) => wantedIds.has(grant.id.toString()) && isLivePermit(grant, nowSeconds),
  );
}

export function resolveOlderOverlapGrants(
  summary: VaultSummary,
  stateGrants: readonly GrantView[],
  nowSeconds: bigint,
): GrantView[] {
  if (!summary.overlap || summary.overlap.plans.length === 0) return [];
  const currentPlanId = summary.plan?.planId.toLowerCase();
  const olderEntries = currentPlanId
    ? summary.overlap.plans.filter((entry) => entry.planId.toLowerCase() !== currentPlanId)
    : summary.overlap.plans.slice(1);
  const olderIds = new Set(olderEntries.flatMap((entry) => entry.grants));
  return stateGrants.filter(
    (grant) => olderIds.has(grant.id.toString()) && isLivePermit(grant, nowSeconds),
  );
}

export function planGrantIdsForFills(plan: VaultSummaryPlan | null): bigint[] {
  if (!plan) return [];
  const unique = new Set<bigint>();
  for (const grant of plan.grants) {
    try {
      const id = BigInt(grant.grantId);
      if (id >= 0n) unique.add(id);
    } catch {
      // Ignore malformed grant IDs.
    }
    if (unique.size >= 16) break;
  }
  return [...unique].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function matchingSettingsHashForPlan(
  plan: VaultSummaryPlan | null,
  heartbeatSettingsHash: Hex | null | undefined,
  heartbeatPlanId: Hex | null | undefined,
): Hex | null {
  if (!plan || plan.kind !== "hosted" || plan.settingsStatus !== "verified") return null;
  if (plan.settings?.hash) return plan.settings.hash;
  if (
    heartbeatSettingsHash &&
    heartbeatPlanId &&
    heartbeatPlanId.toLowerCase() === plan.planId.toLowerCase()
  ) {
    return heartbeatSettingsHash;
  }
  return null;
}

export const EXECUTION_REFRESH_BASE_BACKOFF_MS = 10_000;
export const EXECUTION_REFRESH_MAX_BACKOFF_MS = 60_000;

export interface ExecutionRefreshState {
  lastSeenTxHash: string | null;
  lastAttemptAtMs: number;
  consecutiveBackoffs: number;
}

export interface ExecutionRefreshInput {
  txHash: string | null;
  executionBlock: number | undefined;
  summaryAsOfBlock: number | undefined;
  isFetching: boolean;
  nowMs: number;
}

export interface ExecutionRefreshDecision {
  shouldRefresh: boolean;
  /** When the summary still lags after a refresh, milliseconds until the next backed-off retry. */
  retryAfterMs: number | null;
  nextState: ExecutionRefreshState;
}

export function createExecutionRefreshState(): ExecutionRefreshState {
  return { lastSeenTxHash: null, lastAttemptAtMs: 0, consecutiveBackoffs: 0 };
}

/**
 * Bounded, loop-free refresh controller for heartbeat latestExecution vs. /summary asOf.block.
 * Refreshes at most once when a new execution tx arrives, and while summary lags behind the execution
 * block waits with exponential backoff (10s -> 20s -> 40s -> 60s) without cancelling in-flight queries.
 */
export function planExecutionRefresh(
  state: ExecutionRefreshState,
  input: ExecutionRefreshInput,
): ExecutionRefreshDecision {
  const tx = input.txHash ? input.txHash.toLowerCase() : null;
  if (!tx) {
    return { shouldRefresh: false, retryAfterMs: null, nextState: state };
  }

  const aheadOfSummary =
    input.executionBlock !== undefined &&
    input.summaryAsOfBlock !== undefined &&
    input.executionBlock > input.summaryAsOfBlock;
  const caughtUp =
    input.executionBlock !== undefined &&
    input.summaryAsOfBlock !== undefined &&
    input.executionBlock <= input.summaryAsOfBlock;

  // Brand-new execution tx (or first observation on mount).
  if (state.lastSeenTxHash !== tx) {
    // First observation where summary already includes this execution: record it without refetching.
    if (state.lastSeenTxHash === null && caughtUp) {
      return {
        shouldRefresh: false,
        retryAfterMs: null,
        nextState: { lastSeenTxHash: tx, lastAttemptAtMs: 0, consecutiveBackoffs: 0 },
      };
    }
    // New execution after mount, or first observation already ahead of summary: wait if already fetching.
    if (input.isFetching) {
      return { shouldRefresh: false, retryAfterMs: null, nextState: state };
    }
    if (state.lastSeenTxHash !== null || aheadOfSummary) {
      return {
        shouldRefresh: true,
        retryAfterMs: null,
        nextState: { lastSeenTxHash: tx, lastAttemptAtMs: input.nowMs, consecutiveBackoffs: 0 },
      };
    }
    // Initial mount while summary has not loaded yet: remember the tx without triggering an extra fetch.
    return {
      shouldRefresh: false,
      retryAfterMs: null,
      nextState: { lastSeenTxHash: tx, lastAttemptAtMs: 0, consecutiveBackoffs: 0 },
    };
  }

  // Same execution tx and summary has caught up: reset backoff.
  if (!aheadOfSummary) {
    return {
      shouldRefresh: false,
      retryAfterMs: null,
      nextState:
        state.consecutiveBackoffs === 0
          ? state
          : { ...state, consecutiveBackoffs: 0 },
    };
  }

  // Same execution tx and summary is still lagging: never loop while fetching; wait with backoff.
  if (input.isFetching) {
    return { shouldRefresh: false, retryAfterMs: null, nextState: state };
  }

  const backoffMs = Math.min(
    EXECUTION_REFRESH_MAX_BACKOFF_MS,
    EXECUTION_REFRESH_BASE_BACKOFF_MS * 2 ** Math.min(state.consecutiveBackoffs, 4),
  );
  const elapsed = input.nowMs - state.lastAttemptAtMs;
  if (state.lastAttemptAtMs > 0 && elapsed < backoffMs) {
    return {
      shouldRefresh: false,
      retryAfterMs: backoffMs - elapsed,
      nextState: state,
    };
  }

  return {
    shouldRefresh: true,
    retryAfterMs: null,
    nextState: {
      lastSeenTxHash: tx,
      lastAttemptAtMs: input.nowMs,
      consecutiveBackoffs: state.lastAttemptAtMs > 0 ? state.consecutiveBackoffs + 1 : 0,
    },
  };
}

/**
 * Resolves trade direction ("buy" or "sell") strictly from grant roles, plan stable/asset addresses,
 * or configured stable tokens (`TokenInfo.kind === "stable"` / explicit `stableAddress`), never by
 * guessing from token symbol text like `/USD/i`.
 */
export function resolveTradeSide(input: {
  grantId?: string | null;
  tokenIn: string;
  tokenOut: string;
  config?: Pick<ChainConfig, "tokens">;
  plan?: Pick<VaultSummaryPlan, "grants" | "assets"> | null;
  stableAddress?: string | null;
}): "buy" | "sell" | null {
  const inLower = input.tokenIn.toLowerCase();
  const outLower = input.tokenOut.toLowerCase();

  if (input.grantId && input.plan) {
    const grant = input.plan.grants.find((entry) => entry.grantId === input.grantId);
    if (grant?.role === "buy" || grant?.role === "sell") return grant.role;
  }

  const stableAddresses = new Set<string>();
  if (input.stableAddress) stableAddresses.add(input.stableAddress.toLowerCase());
  if (input.plan) {
    for (const asset of input.plan.assets) {
      stableAddresses.add(asset.stable.address.toLowerCase());
    }
  }
  if (input.config) {
    for (const token of input.config.tokens) {
      if (token.kind === "stable") stableAddresses.add(token.address.toLowerCase());
    }
  }

  const inIsStable = stableAddresses.has(inLower);
  const outIsStable = stableAddresses.has(outLower);
  if (inIsStable && !outIsStable) return "buy";
  if (outIsStable && !inIsStable) return "sell";
  return null;
}
