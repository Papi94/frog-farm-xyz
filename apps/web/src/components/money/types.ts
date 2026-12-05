/**
 * Frozen contract types matching schemas/indexer/summary.v1.schema.json,
 * schemas/indexer/history.v1.schema.json, and /v1/vaults/{vault}/fills.
 * Pure data shapes only: no runtime mocks, no network hooks.
 */

export interface BlockTime {
  block: number;
  time: string;
}

export interface TokenRef {
  address: string;
  symbol: string;
  decimals: number;
}

export interface SummaryTokenBalance {
  token: string;
  symbol: string;
  decimals: number;
  depositedRaw: string;
  withdrawnRaw: string;
  balanceNowRaw: string;
  priceE8: string | null;
  priceRoundId: string | null;
  priceUpdatedAt: string | null;
  priceStatus: "fresh" | "stale" | "missing";
  worthTodayUsdE6: string | null;
}

export interface SummaryMoney {
  worthTodayUsdE6: string;
  totalDepositedUsdE6: string;
  totalWithdrawnUsdE6: string;
  netDepositedUsdE6: string;
  gainLossUsdE6: string;
  gainLossBps: string | null;
  holdDepositsNowUsdE6: string | null;
  marketMoveUsdE6: string | null;
  planTradesEffectUsdE6: string | null;
  byToken: readonly SummaryTokenBalance[];
  pricing: {
    partial: boolean;
    partialReasons: readonly string[];
    oldestPriceAt: string | null;
  };
  nativeExcluded: {
    symbol: string;
    balanceRaw: string;
  };
}

export type TrenchDiggerExit =
  | { mode: "hold" }
  | {
      mode: "takeProfit";
      upPct: number;
      sellSharePct: 25 | 50 | 100;
      after: "stop" | "repeat";
    };

export interface SummaryPlanSettings {
  schema: string;
  hash: string;
  exit?: TrenchDiggerExit;
  onPark?: "hold" | "exit-to-cash";
  exitBeforeExpiry?: boolean;
}

export type PlanState = "starting" | "running" | "parked" | "finished";

export type PlanActivity =
  | "waiting"
  | "holding"
  | "paused"
  | "buying"
  | "selling"
  | "sell-only"
  | "no-cash";

export type PlanEndReason = "stopped" | "took-profit" | "budget-used" | "ended-on-date";

export type LivenessStatus = "first-check-pending" | "live" | "late" | "quiet";

export interface PlanGrant {
  grantId: string;
  role: "buy" | "sell";
  tokenIn: string;
  tokenOut: string;
  maxAmountPerTradeRaw: string;
  totalBudgetRaw: string;
  spentRaw: string;
  expiry: string;
  revoked: boolean;
  window: {
    max: number;
    seconds: number;
    usedNow: number;
    resetsAt: string | null;
  };
}

export interface PlanBook {
  fills: number;
  fingerprint: string;
  units: string;
  cost: string;
  bought: string;
  sold: string;
  realized: string;
  avgCostE8: string | null;
  basisE8: string | null;
  valueE8: string | null;
  upBps: string | null;
  resultSinceHireUsdE6: string;
  vaultHoldsRaw: string;
  oversell: boolean;
}

export interface PlanTakeProfit {
  upPct: number;
  targetBps: string;
  reached: boolean;
  sellAmountRaw: string;
  finished: boolean;
}

export interface PlanAssetPrice {
  assetE8: string;
  stableE8: string;
  roundId: string;
  updatedAt: string;
}

export interface PlanAsset {
  asset: TokenRef;
  stable: TokenRef;
  book: PlanBook | null;
  takeProfit: PlanTakeProfit | null;
  price: PlanAssetPrice | null;
}

export type PlanKind = "hosted" | "byo";

export type PlanSettingsStatus = "verified" | "missing" | "invalid";

export interface SummaryPlan {
  planId: string;
  kind: PlanKind;
  farmhand: string | null;
  operator: string;
  settingsStatus: PlanSettingsStatus | null;
  settingsInvalidCode: string | null;
  settings: SummaryPlanSettings | null;
  hiredAt: BlockTime;
  state: PlanState;
  activity: PlanActivity | null;
  endReason: PlanEndReason | null;
  endsAt: string | null;
  liveness: {
    status: LivenessStatus;
    lastCheckAt: string | null;
    nextCheckAt: string | null;
  };
  latest: {
    grantId: string;
    sequence: string;
    reasonCode: string;
  } | null;
  grants: readonly PlanGrant[];
  assets: readonly PlanAsset[];
}

export interface PreviousPlan {
  planId: string;
  kind: PlanKind;
  farmhand: string | null;
  settingsStatus: PlanSettingsStatus | null;
  hiredAt: BlockTime;
  endedAt: BlockTime;
  endReason: PlanEndReason | "replaced";
  resultSinceHireUsdE6: string | null;
}

export interface OverlapPlanEntry {
  planId: string;
  kind: PlanKind;
  farmhand: string | null;
  settingsStatus: PlanSettingsStatus | null;
  operator: string;
  grants: readonly string[];
}

export interface VaultSummaryV1 {
  chainId: number;
  testnet: boolean;
  vault: string;
  owner: string;
  asOf: BlockTime;
  chainNote: string | null;
  money: SummaryMoney;
  plan: SummaryPlan | null;
  previousPlans: readonly PreviousPlan[];
  overlap: { plans: readonly OverlapPlanEntry[] } | null;
}

export type HistoryRange = "24h" | "7d" | "30d" | "all";

export interface HistoryFeed {
  token: string;
  symbol: string;
  feed: string;
  maxStaleness: number;
}

export interface HistoryPoint {
  t: string;
  vaultValueUsdE6: string | null;
  netDepositedUsdE6: string;
  holdDepositsUsdE6: string | null;
  partial: boolean;
  staleTokens: readonly string[];
}

export type HistoryMarkerKind = "deposit" | "withdraw" | "buy" | "sell" | "hire" | "stop";

export interface HistoryMarker {
  t: string;
  kind: HistoryMarkerKind;
  txHash: string;
  block: number;
  vaultValueUsdE6: string | null;
  farmhand?: string | null;
  grantId?: string;
  token?: string;
  amountRaw?: string;
  tokenIn?: string;
  tokenOut?: string;
  amountIn?: string;
  amountOut?: string;
  priceE8?: string;
  roundId?: string;
}

export interface VaultHistoryV1 {
  chainId: number;
  vault: string;
  range: HistoryRange;
  fromTime: string;
  toTime: string;
  feeds: readonly HistoryFeed[];
  points: readonly HistoryPoint[];
  markers: readonly HistoryMarker[];
}

/** On-chain execution fill matching /v1/vaults/{vault}/fills and activity trade items. */
export interface PlanFill {
  grantId: string;
  tokenIn: string;
  tokenOut: string;
  amountIn: string;
  amountOut: string;
  block: number;
  blockTime?: number | string;
  time?: string;
  txHash: string;
  logIndex?: number;
  side?: "buy" | "sell";
}

export type PlanEndStateKind =
  | "took-profit"
  | "budget-used"
  | "ended-on-date"
  | "stopped"
  | "parked"
  | "sell-only"
  | "no-cash";

export type MoneyActionKind =
  | "withdraw-asset"
  | "withdraw-stable"
  | "withdraw-all"
  | "deposit"
  | "stop-buying"
  | "stop-plan"
  | "extend-budget"
  | "set-new-end-date"
  | "resume-plan"
  | "keep-holding";
