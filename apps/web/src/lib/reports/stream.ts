import type { ReportRecord } from "./envelopes";
import { isReportRecord } from "./envelopes";
import { verifyReport, type Failure, type GrantEvidence, type Verified } from "./verify";

export const DEFAULT_STALE_SECONDS = 15n * 60n;
export type ReportRow = {
  record?: ReportRecord;
  result: Failure | Verified | (Omit<Verified, "status"> & { status: "stale"; ageSeconds: bigint });
  gap?: bigint;
};

export async function verifyStream(
  entries: readonly unknown[], current: unknown, grant: GrantEvidence, now: bigint, startsAtBeginning: boolean,
  expectedTickSeconds?: bigint,
  isLatestPage = true,
): Promise<ReportRow[]> {
  const rows: ReportRow[] = [];
  const checked = new Map<bigint, string>();
  let previous: ReportRecord | undefined;
  let newestVerified: ReportRow | undefined;
  for (const entry of entries) {
    if (!isReportRecord(entry)) {
      rows.push({ result: { status: "failed", code: "malformed", proof: {} } });
      continue;
    }

    const { authorization, schemaVersion, chainId, report, signature, payloadBase64 } = entry;
    const request = { schemaVersion, chainId, report, signature, payloadBase64 };
    const coveredBy = { schemaVersion: "1", chainId: entry.chainId, ...authorization };
    const result = await verifyReport(request, coveredBy, grant, now, current ?? null);
    if (result.status === "failed") {
      rows.push({ record: entry, result });
      continue;
    }

    const sequence = BigInt(entry.report.sequence);
    const nonce = BigInt(authorization.authorization.nonce);
    const digest = result.proof.authorization!.digest;
    const priorDigest = checked.get(nonce);
    if (previous && (sequence <= BigInt(previous.report.sequence) || BigInt(entry.report.issuedAt) < BigInt(previous.report.issuedAt))) {
      rows.push({ record: entry, result: { status: "failed", code: "sequence-not-increasing", proof: result.proof } });
      continue;
    }
    if ((previous && nonce < BigInt(previous.authorization.authorization.nonce)) || (priorDigest && priorDigest !== digest)) {
      rows.push({ record: entry, result: { status: "failed", code: "stale-nonce", proof: result.proof } });
      continue;
    }

    const expected = previous ? BigInt(previous.report.sequence) + 1n : startsAtBeginning ? 1n : sequence;
    const row: ReportRow = { record: entry, result, gap: sequence > expected ? sequence - expected : undefined };
    checked.set(nonce, digest);
    previous = entry;
    newestVerified = row;
    rows.push(row);
  }

  if (isLatestPage && newestVerified?.record && newestVerified.result.status === "verified") {
    const ageSeconds = now - BigInt(newestVerified.record.report.issuedAt);
    const twiceTick = (expectedTickSeconds ?? 0n) * 2n;
    if (ageSeconds > (twiceTick > DEFAULT_STALE_SECONDS ? twiceTick : DEFAULT_STALE_SECONDS)) {
      newestVerified.result = { ...newestVerified.result, status: "stale", ageSeconds };
    }
  }
  return rows;
}
