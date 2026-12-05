import type { ReportRecord } from "./envelopes";
import { isReportRecord } from "./envelopes";
import { renderCatalogReason } from "./catalog";
import type { DecisionPayloadV2, HoldPayloadV2, Payload } from "./payload";
import { failedProof, verifyReport, type Failure, type GrantEvidence, type ResolveReportSettings, type Verified } from "./verify";

/**
 * The two signed requests inside a stored report record, exactly as the verifier checks them: the report, and the
 * reporter authorization on the report's chain. The proof dialog shows these same objects, so what it displays is
 * what was verified.
 */
export function recordRequests(record: ReportRecord) {
  const { authorization, schemaVersion, chainId, report, signature, payloadBase64 } = record;
  return {
    request: { schemaVersion, chainId, report, signature, payloadBase64 },
    coveredBy: { schemaVersion: "1" as const, chainId, ...authorization },
  };
}

export const DEFAULT_STALE_SECONDS = 15n * 60n;
// Report history still uses a v1-shaped view model. Keep signed payloads untouched in verifyReport.
type DisplayPayload =
  | { kind: "decision"; value: DecisionPayloadV2 & { provider: { answer: { choice: "buy" | "sell" } } } }
  | { kind: "hold"; value: HoldPayloadV2 & { summary: string } }
  | { kind: "decision"; value: Exclude<Extract<Payload, { kind: "decision" }>["value"], DecisionPayloadV2> }
  | { kind: "hold"; value: Exclude<Extract<Payload, { kind: "hold" }>["value"], HoldPayloadV2> }
  | Extract<Payload, { kind: "execution-context" }>;
type DisplayVerified = Omit<Verified, "payload"> & { payload: DisplayPayload };

function displayPayload(payload: Payload): DisplayPayload {
  if (payload.kind === "decision") {
    const { value } = payload;
    if (value.schemaVersion === "1") return { kind: "decision", value };
    const choice = value.state === "buying" ? "buy" : "sell";
    return { kind: "decision", value: { ...value, provider: { ...value.provider, answer: { choice } } } };
  }
  if (payload.kind === "hold") {
    const { value } = payload;
    if (value.schemaVersion === "1") return { kind: "hold", value };
    return { kind: "hold", value: { ...value, summary: renderCatalogReason(value.reasons[0], value.strategy.name) } };
  }
  return payload;
}

export type ReportRow = {
  record?: ReportRecord;
  result: Failure | DisplayVerified | (Omit<DisplayVerified, "status"> & { status: "stale"; ageSeconds: bigint });
  gap?: bigint;
};

export async function verifyStream(
  entries: readonly unknown[], current: unknown, grant: GrantEvidence, now: bigint, startsAtBeginning: boolean,
  expectedTickSeconds?: bigint,
  isLatestPage = true,
  resolveSettings?: ResolveReportSettings,
): Promise<ReportRow[]> {
  const rows: ReportRow[] = [];
  const checked = new Map<bigint, string>();
  const decisionSettings = new Map<string, Exclude<Verified["proof"]["expectedSettingsHash"], undefined>>();
  let previous: ReportRecord | undefined;
  let newestVerified: ReportRow | undefined;
  for (const entry of entries) {
    if (!isReportRecord(entry)) {
      rows.push({ result: failedProof("malformed") });
      continue;
    }

    const { authorization, report } = entry;
    const { request, coveredBy } = recordRequests(entry);
    const result = await verifyReport(request, coveredBy, grant, now, current ?? null, async (payload) => {
      // Execution context carries the decision's settings and has no check timestamp of its own.
      if ("decisionSequence" in payload) {
        const expected = decisionSettings.get(payload.decisionSequence);
        if (expected !== undefined) return expected;
      }
      return resolveSettings?.(payload);
    });
    if (result.status !== "verified") {
      rows.push({ record: entry, result: result.status === "pending" ? failedProof("unavailable", {}, result) : result });
      continue;
    }

    const sequence = BigInt(entry.report.sequence);
    const nonce = BigInt(authorization.authorization.nonce);
    const digest = result.proof.authorization!.digest;
    const priorDigest = checked.get(nonce);
    // A higher authorization nonce starts a new epoch, where the sequence may start again (the indexer's recovery
    // from a reporter that pinned the sequence, design.md "Backend hardening"). issuedAt never goes backwards.
    const newEpoch = previous !== undefined && nonce > BigInt(previous.authorization.authorization.nonce);
    if (previous && ((!newEpoch && sequence <= BigInt(previous.report.sequence)) || BigInt(entry.report.issuedAt) < BigInt(previous.report.issuedAt))) {
      rows.push({ record: entry, result: failedProof("sequence-not-increasing", result.proof) });
      continue;
    }
    if ((previous && nonce < BigInt(previous.authorization.authorization.nonce)) || (priorDigest && priorDigest !== digest)) {
      rows.push({ record: entry, result: failedProof("stale-nonce", result.proof) });
      continue;
    }

    const expected = previous ? (newEpoch ? sequence : BigInt(previous.report.sequence) + 1n) : startsAtBeginning ? 1n : sequence;
    const row: ReportRow = { record: entry, result: { ...result, payload: displayPayload(result.payload) }, gap: sequence > expected ? sequence - expected : undefined };
    checked.set(nonce, digest);
    if (result.payload.kind === "decision" && result.proof.expectedSettingsHash !== undefined) {
      decisionSettings.set(report.sequence, result.proof.expectedSettingsHash);
    }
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
