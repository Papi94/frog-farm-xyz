import type { Address, Hex } from "viem";
import type { ReportProof, VerificationCode } from "@/lib/reports/verify";

/**
 * Pure TypeScript types mirroring the frozen S0 contracts:
 * - schemas/reports/payloads/{hold,decision}.v2.schema.json
 * - schemas/indexer/heartbeat.v1.schema.json
 * - schemas/indexer/summary.v1.schema.json
 *
 * TODO(C2/C3): re-export from @/lib/reports/payload and @/lib/indexer/* once C2 and C3 land.
 */

export type ReportFieldKind =
  | "bps"
  | "count"
  | "seconds"
  | "time"
  | "price-e8"
  | "amount"
  | "symbol"
  | "name"
  | "prob";

export interface ReportField {
  key: string;
  kind: ReportFieldKind;
  value: string;
  decimals?: number;
  symbol?: string;
}

export interface ReportReason {
  code: string;
  fields: readonly ReportField[];
}

export interface ReportCheck {
  name: string;
  ok: boolean;
}

export interface ReportPosition {
  asset: Address | string;
  fills: string;
  fingerprint: Hex | string;
}

export interface ReportStrategy {
  name: string;
  version: string;
  rulebook?: string;
}

export type ReportProviderName = "rules" | "openrouter" | "jev" | "mock" | "external";

export interface ReportProvider {
  name: ReportProviderName;
  model?: string;
}

export interface ReportCoalesce {
  count: string;
  sinceAt: string;
}

export type HoldStateV2 = "starting" | "waiting" | "holding" | "paused" | "parked" | "finished";

export interface HoldPayloadV2 {
  schemaVersion: "2";
  strategy: ReportStrategy;
  provider: ReportProvider;
  settingsHash?: Hex | string;
  dryRun: boolean;
  state: HoldStateV2;
  reasonCode: string;
  reasons: readonly ReportReason[];
  watch: readonly ReportReason[];
  position?: ReportPosition;
  checkedAt: string;
  nextCheckAt: string;
  coalesce: ReportCoalesce;
  checks: readonly ReportCheck[];
}

export interface DecisionSimulationV2 {
  ok: boolean;
  amountOut?: string;
  errorCode?: string;
  rateLimitedUntil?: number;
}

export interface DecisionPayloadV2 {
  schemaVersion: "2";
  strategy: ReportStrategy;
  provider: ReportProvider;
  settingsHash?: Hex | string;
  assetIn: Address | string;
  assetOut: Address | string;
  amountIn: string;
  minAmountOut: string;
  routeHash: Hex | string;
  routeSource?: "uniswap-api" | "static";
  quotedAmountOut?: string;
  deadline: number;
  expiresAt: number;
  checks: readonly ReportCheck[];
  simulation: DecisionSimulationV2;
  dryRun: boolean;
  state: "buying" | "selling";
  reasons: readonly ReportReason[];
  watch: readonly ReportReason[];
  position?: ReportPosition;
  checkedAt: string;
  nextCheckAt: string;
}

export type ReportPayloadV2 = HoldPayloadV2 | DecisionPayloadV2;

export type LivenessStatus = "first-check-pending" | "live" | "late" | "quiet";

export interface PlanLiveness {
  status: LivenessStatus;
  lastCheckAt: string | null;
  nextCheckAt: string | null;
}

export interface HeartbeatExecution {
  grantId: string;
  txHash: Hex | string;
  block: number;
  blockTime: string;
  tokenIn: Address | string;
  tokenOut: Address | string;
  amountIn: string;
  amountOut: string;
  minAmountOut: string;
}

export type PlanKind = "hosted" | "byo";

export type PlanSettingsStatus = "verified" | "missing" | "invalid";

export interface HeartbeatResponse {
  chainId: number;
  vault: Address | string;
  planId: Hex | string | null;
  planKind: PlanKind | null;
  settingsStatus: PlanSettingsStatus | null;
  settingsInvalidCode: string | null;
  settingsHash: Hex | string | null;
  indexedBlock: number;
  liveness: PlanLiveness | null;
  reports: readonly unknown[];
  latestExecution: HeartbeatExecution | null;
}

export interface ActivityHireItem {
  id: string;
  kind: "hire";
  time: string;
  block: number;
  txHash: Hex | string;
  planId: Hex | string;
  planKind: PlanKind;
  farmhand: string | null;
  settingsStatus: PlanSettingsStatus | null;
  settingsInvalidCode: string | null;
  replacedPlanId: Hex | string | null;
  grants: readonly string[];
  settingsHash: Hex | string | null;
  raw: readonly unknown[];
}

export type PlanState = "starting" | "running" | "parked" | "finished";

export type PlanActivity =
  | "waiting"
  | "holding"
  | "paused"
  | "buying"
  | "selling"
  | "sell-only"
  | "no-cash"
  | null;

export type PlanEndReason =
  | "stopped"
  | "took-profit"
  | "budget-used"
  | "ended-on-date"
  | null;

export type PlanExitRule =
  | { mode: "hold" }
  | {
      mode: "takeProfit";
      upPct: number;
      sellSharePct: 25 | 50 | 100;
      after: "stop" | "repeat";
    };

export interface PlanSettingsSummary {
  schema: string;
  hash: Hex | string;
  exit?: PlanExitRule;
  onPark?: "hold" | "exit-to-cash";
  /** Weathervane v3 only: the owner's final-day exit choice. */
  exitBeforeExpiry?: boolean;
}

export interface PlanBlockTime {
  block: number;
  time: string;
}

export interface PlanGrantWindow {
  max: number;
  seconds: number;
  usedNow: number;
  resetsAt: string | null;
}

export interface PlanGrantSummary {
  grantId: string;
  role: "buy" | "sell";
  tokenIn: Address | string;
  tokenOut: Address | string;
  maxAmountPerTradeRaw: string;
  totalBudgetRaw: string;
  spentRaw: string;
  expiry: string;
  revoked: boolean;
  window: PlanGrantWindow;
}

export interface PlanTokenRef {
  address: Address | string;
  symbol: string;
  decimals: number;
}

export interface PlanAssetBook {
  fills: number;
  fingerprint: Hex | string;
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

export interface PlanAssetSummary {
  asset: PlanTokenRef;
  stable: PlanTokenRef;
  book: PlanAssetBook | null;
  takeProfit: PlanTakeProfit | null;
  price: PlanAssetPrice | null;
}

export interface PlanLatestReportRef {
  grantId: string;
  sequence: string;
  reasonCode: string;
}

export interface VaultPlanSummary {
  planId: Hex | string;
  kind: PlanKind;
  farmhand: string | null;
  operator: Address | string;
  settingsStatus: PlanSettingsStatus | null;
  settingsInvalidCode: string | null;
  settings: PlanSettingsSummary | null;
  hiredAt: PlanBlockTime;
  state: PlanState;
  activity: PlanActivity;
  endReason: PlanEndReason;
  endsAt: string | null;
  liveness: PlanLiveness;
  latest: PlanLatestReportRef | null;
  grants: readonly PlanGrantSummary[];
  assets: readonly PlanAssetSummary[];
}

export interface ProofEnvelopeMeta {
  /** Report sequence number from the signed envelope. */
  sequence?: string;
  /** Grant id bound in the signed envelope. */
  grantId?: string;
  /** Reporter address recovered from the FarmhandReport EIP-712 signature. */
  reporter?: Address | string;
  /** Operator address recovered from the ReporterAuthorization EIP-712 signature. */
  operator?: Address | string;
  /** keccak256 of the signed payload bytes. */
  payloadHash?: Hex | string;
  /** settingsHash carried inside the signed v2 payload (absent for BYO). */
  settingsHash?: Hex | string;
}

/**
 * Typed browser EIP-712 verification result produced by C2's verifier (`@/lib/reports/verify`).
 *
 * - `status: "verified"`: EIP-712 signature, reporter authorization, payload hash, and grant evidence
 *   passed browser verification.
 * - `status: "failed"`: EIP-712 verification failed with a typed `VerificationCode`.
 * - `status: "pending"`: Verification has not completed yet.
 *
 * Components must never fabricate `status: "verified"` outside unit tests.
 */
export type ProofResult =
  | ({
      status: "verified";
      verified: true;
      eip712?: ReportProof;
    } & ProofEnvelopeMeta)
  | ({
      status: "failed";
      verified: false;
      failureCode: VerificationCode;
      eip712?: ReportProof;
    } & ProofEnvelopeMeta)
  | ({
      status: "pending";
      verified: false;
    } & ProofEnvelopeMeta);

/** @deprecated Use ProofResult. Kept as an alias for backwards compatibility. */
export type ReportVerificationProof = ProofResult;

export type SpriteMotionState =
  | "checking"
  | "waiting"
  | "acting"
  | "idle"
  | "working"
  | "celebrating"
  | "parked";

export interface PlanStoryAction {
  id: string;
  label: string;
  description: string;
  tone?: "primary" | "secondary" | "danger";
  href?: string;
  onClick?: () => void;
  disabled?: boolean;
}
