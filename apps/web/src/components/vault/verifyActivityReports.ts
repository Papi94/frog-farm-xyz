import { zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { frogVaultAbi } from "@/abi";
import type { ChainConfig } from "@/config/chains";
import type { GroupedActivityItem } from "@/lib/indexer/activity";
import type { HeartbeatReport } from "@/lib/indexer/heartbeat";
import { isReportRecord, same, type ReportRecord } from "@/lib/reports/envelopes";
import { reportClient } from "@/lib/reports/indexer";
import { failedProof, verifyReport, type GrantEvidence } from "@/lib/reports/verify";
import { reportRecordKey } from "./vaultAdapters";

const MAX_ACTIVITY_REPORTS_TO_VERIFY = 20;

export function collectActivityReportRecords(items: readonly GroupedActivityItem[]): ReportRecord[] {
  const seen = new Set<string>();
  const records: ReportRecord[] = [];
  for (const item of items) {
    const embedded =
      item.kind === "checks"
        ? [item.latest]
        : item.kind === "trade"
          ? item.reports
          : [];
    for (const record of embedded) {
      if (!isReportRecord(record)) continue;
      const key = reportRecordKey(record);
      if (seen.has(key)) continue;
      seen.add(key);
      records.push(record);
      if (records.length >= MAX_ACTIVITY_REPORTS_TO_VERIFY) return records;
    }
  }
  return records;
}

/**
 * Browser-verifies embedded report records from /v1/vaults/{vault}/activity through C2's verifyReport.
 * Never fabricates verified: true and only supplies owner-verified settingsHash for grants in the active plan.
 */
export async function verifyActivityReports(
  client: PublicClient,
  config: ChainConfig,
  vault: Address,
  items: readonly GroupedActivityItem[],
  signal: AbortSignal,
  now: bigint,
  options: {
    knownReports?: ReadonlyMap<string, HeartbeatReport>;
    activePlanGrantIds?: ReadonlySet<string>;
    verifiedSettingsHash?: Hex;
  } = {},
): Promise<Map<string, HeartbeatReport>> {
  const verifiedMap = new Map<string, HeartbeatReport>();
  const records = collectActivityReportRecords(items);
  if (records.length === 0 || !config.indexerUrl) return verifiedMap;

  const pending: ReportRecord[] = [];
  for (const record of records) {
    const key = reportRecordKey(record);
    const existing = options.knownReports?.get(key);
    if (existing) {
      verifiedMap.set(key, existing);
    } else {
      pending.push(record);
    }
  }
  if (pending.length === 0) return verifiedMap;

  const base = new URL(config.indexerUrl);
  const uniqueGrantIds = [...new Set(pending.map((record) => record.report.grantId))];
  const grantCache = new Map<
    string,
    {
      grant: { operator: Address; revoked: boolean };
      current: unknown;
    } | null
  >();

  await Promise.all(
    uniqueGrantIds.map(async (grantIdStr) => {
      try {
        const grantId = BigInt(grantIdStr);
        const indexer = reportClient(base, vault, grantId);
        const [grant, activeReporter] = await Promise.all([
          client.readContract({
            address: vault,
            abi: frogVaultAbi,
            functionName: "getGrant",
            args: [grantId],
          }),
          indexer.authorization(signal),
        ]);
        const current = "authorization" in activeReporter ? activeReporter.authorization : null;
        grantCache.set(grantIdStr, { grant, current });
      } catch {
        grantCache.set(grantIdStr, null);
      }
    }),
  );
  signal.throwIfAborted();

  for (let start = 0; start < pending.length; start += 6) {
    const batch = pending.slice(start, start + 6);
    const results = await Promise.all(
      batch.map(async (record): Promise<[string, HeartbeatReport]> => {
        const key = reportRecordKey(record);
        const { report, chainId, schemaVersion, payloadBase64, signature, authorization } = record;
        const request = { report, chainId, schemaVersion, payloadBase64, signature };
        const covered = { ...authorization, chainId, schemaVersion };
        const cached = grantCache.get(report.grantId);
        if (!cached) {
          const proof = await verifyReport(request, covered, undefined, now);
          return [
            key,
            {
              record,
              result: proof.status === "pending" ? failedProof("unavailable", {}, proof) : proof,
            },
          ];
        }

        const { grant, current } = cached;
        if (grant.operator === zeroAddress) {
          const proof = await verifyReport(request, covered, undefined, now);
          return [
            key,
            {
              record,
              result:
                proof.status === "pending" ? failedProof("operator-mismatch", {}, proof) : proof,
            },
          ];
        }

        const isHouse = Boolean(
          config.farmhandOperator && same(grant.operator, config.farmhandOperator),
        );
        const expectedSettingsHash: Hex | null | undefined = isHouse
          ? options.activePlanGrantIds?.has(report.grantId)
            ? options.verifiedSettingsHash
            : undefined
          : config.farmhandOperator
            ? null
            : undefined;

        const evidence: GrantEvidence = {
          chainId: config.id,
          vault,
          grantId: BigInt(report.grantId),
          operator: grant.operator,
          revokedAt: grant.revoked ? null : undefined,
          settingsHash: expectedSettingsHash,
        };
        const result = await verifyReport(request, covered, evidence, now, current);
        return [key, { record, result }];
      }),
    );
    for (const [key, entry] of results) {
      verifiedMap.set(key, entry);
    }
    signal.throwIfAborted();
  }

  return verifiedMap;
}
