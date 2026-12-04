import type { Address, Hex } from "viem";
import { formatDuration } from "@/lib/format";
import { decimal, same } from "@/lib/reports/envelopes";
import { object } from "@/lib/reports/json";
import type { ReportKind } from "@/lib/reports/payload";
import type { ReportRow } from "@/lib/reports/stream";
import type { ReportProof, VerificationCode } from "@/lib/reports/verify";
import type { TakeProfitPosition } from "./progress";

// Both a fresh proof and a stale report-history row retain cryptographic verification.
type ProofEnvelopeMeta = {
  sequence?: string;
  grantId?: string;
  reporter?: Address;
  operator?: Address;
  payloadHash?: Hex;
  settingsHash?: Hex;
};
type C2ReportProof = ReportProof & { signedSettingsHash?: Hex; expectedSettingsHash?: Hex | null };
type VerifiedValuationProof = { verified: true; eip712: C2ReportProof; proof: C2ReportProof; payload: { kind: ReportKind; value: unknown } };
type ProofResult = ProofEnvelopeMeta & (
  | ({ status: "verified" } & VerifiedValuationProof)
  | ({ status: "stale"; ageSeconds: bigint } & VerifiedValuationProof)
  | { status: "failed"; verified: false; failureCode: VerificationCode; eip712: C2ReportProof; code: VerificationCode; proof: C2ReportProof }
  | { status: "pending"; verified: false }
);

/** A row from the signed-report verifier. V1 rows have no take-profit numbers. */
export type TakeProfitReportRow = Pick<ReportRow, "record"> & { result: ProofResult };

const valuationFields = ["basisE8", "valueE8", "upNowPct"] as const;
type ValuationField = typeof valuationFields[number];
type Valuation = Partial<Record<ValuationField, bigint>>;
const supportedReasons = new Set(["take-profit-waiting", "take-profit-partial", "take-profit-rearm", "take-profit-sold"]);
const hostedProviders = new Set(["rules", "openrouter", "jev"]);

function fieldValue(fields: readonly unknown[], key: string, kind: string): string | undefined {
  const matching = fields.filter((field) => object(field) && field.key === key);
  const field = matching[0];
  return matching.length === 1 && object(field) && field.kind === kind && typeof field.value === "string" ? field.value : undefined;
}

function int64(value: string | undefined, allowNegative = false): bigint | undefined {
  if (value === undefined || !/^(?:0|-?[1-9][0-9]{0,18})(?![\s\S])/.test(value)) return undefined;
  const n = BigInt(value);
  return n >= (allowNegative ? -(1n << 63n) : 0n) && n < (1n << 63n) ? n : undefined;
}

/** Project values only from the latest verified report bound to the current settings and asset. */
export function signedTakeProfitValuation(rows: readonly TakeProfitReportRow[], chainId: number, input: TakeProfitPosition, atCurrentPrice?: Valuation) {
  const { settingsHash, assetSymbol, primaryReportGrantId } = input;
  if (!settingsHash || !assetSymbol || !Number.isInteger(input.upPct) || input.upPct < 5 || input.upPct > 500) return undefined;
  const targetBps = BigInt(input.upPct) * 100n;
  const grants = new Set([String(input.buyGrantId), String(input.sellGrantId)]);
  if (primaryReportGrantId !== undefined) grants.add(String(primaryReportGrantId));
  let latest: { issuedAt: bigint; checkedAt: bigint; sequence: bigint; reasons: unknown[]; ageSeconds?: bigint } | undefined;
  for (const { record, result } of rows) {
    if (!record || result.verified !== true || (result.status !== "verified" && result.status !== "stale") ||
        record.chainId !== chainId || record.report.kind !== "hold" || !same(record.report.vault, input.vault) ||
        !grants.has(record.report.grantId) || !decimal(record.report.issuedAt, 64) || !decimal(record.report.sequence, 64) ||
        result.payload?.kind !== "hold") continue;
    if (result.status === "stale" && (typeof result.ageSeconds !== "bigint" || result.ageSeconds < 0n)) continue;
    const payload = result.payload.value;
    if (!object(payload) || payload.schemaVersion !== "2" || payload.dryRun !== false ||
        !object(payload.strategy) || payload.strategy.name !== "trench-digger" ||
        !object(payload.provider) || typeof payload.provider.name !== "string" || !hostedProviders.has(payload.provider.name) ||
        typeof payload.settingsHash !== "string" || !same(payload.settingsHash, settingsHash) ||
        !decimal(payload.checkedAt, 64) || !Array.isArray(payload.reasons)) continue;
    const issuedAt = BigInt(record.report.issuedAt);
    const checkedAt = BigInt(payload.checkedAt);
    const sequence = BigInt(record.report.sequence);
    if (checkedAt > issuedAt || (latest && (issuedAt < latest.issuedAt || (issuedAt === latest.issuedAt && sequence <= latest.sequence)))) continue;
    const ageSeconds = result.status === "stale" ? result.ageSeconds + issuedAt - checkedAt : undefined;
    latest = { issuedAt, checkedAt, sequence, reasons: payload.reasons, ageSeconds };
  }
  if (!latest) return undefined;
  for (const reason of latest.reasons) {
    if (!object(reason) || typeof reason.code !== "string" || !supportedReasons.has(reason.code) || !Array.isArray(reason.fields) ||
        fieldValue(reason.fields, "asset", "symbol") !== assetSymbol) continue;
    const basisE8 = int64(fieldValue(reason.fields, "basis", "price-e8"));
    const valueE8 = int64(fieldValue(reason.fields, "value", "price-e8"));
    const upNowPct = int64(fieldValue(reason.fields, "upNowPct", "bps"), true);
    const targetPct = int64(fieldValue(reason.fields, "targetPct", "bps"));
    if (basisE8 === undefined || valueE8 === undefined || upNowPct === undefined || targetPct !== targetBps) continue;
    const values = { basisE8, valueE8, upNowPct, targetPct };
    const differences = valuationFields.filter((key) => atCurrentPrice?.[key] !== undefined && atCurrentPrice[key] !== values[key]);
    const stale = latest.ageSeconds !== undefined;
    const label = latest.ageSeconds === undefined ? "At the runner’s signed check" : `Last checked ${formatDuration(latest.ageSeconds)} ago`;
    return { ...values, source: "runner-signed-report" as const, label, stale, ageSeconds: latest.ageSeconds,
      checkedAt: latest.checkedAt, issuedAt: latest.issuedAt, differences,
      avgCostE8: int64(fieldValue(reason.fields, "avgCost", "price-e8")), priceE8: int64(fieldValue(reason.fields, "price", "price-e8")) };
  }
  return undefined;
}

export type SignedTakeProfitValuation = NonNullable<ReturnType<typeof signedTakeProfitValuation>>;
