import type { Address, Hex, PublicClient } from "viem";
import type { ChainConfig } from "@/config/chains";
import type { ActivityItem } from "@/lib/chainReads";
import type { GroupedActivityItem } from "@/lib/indexer/activity";
import type { HeartbeatReport } from "@/lib/indexer/heartbeat";
import { readGrantEvidence } from "@/lib/reports/chain";
import { isReportRecord, same, type ReportRecord } from "@/lib/reports/envelopes";
import { reportClient } from "@/lib/reports/indexer";
import { failedProof, verifyReport, type GrantEvidence } from "@/lib/reports/verify";
import { reportRecordKey } from "./vaultAdapters";

const MAX_ACTIVITY_REPORTS_TO_VERIFY = 20;
const EVIDENCE_CACHE_TTL_MS = 30_000;
const EVIDENCE_CACHE_MAX_ENTRIES = 64;

interface CachedGrantEvidence {
  evidence: GrantEvidence | undefined;
  current: unknown;
  cachedAtMs: number;
}

const grantEvidenceCache = new Map<string, CachedGrantEvidence>();

/** Clears the in-memory vault grant/authorization cache used by verifyActivityReports. Intended for tests. */
export function clearActivityGrantEvidenceCache(): void {
  grantEvidenceCache.clear();
}

function evidenceCacheKey(config: ChainConfig, vault: Address, grantIdStr: string): string {
  return `${config.id}:${config.indexerUrl ?? ""}:${vault.toLowerCase()}:${grantIdStr}`;
}

function readCachedEvidence(key: string, nowMs: number): CachedGrantEvidence | undefined {
  const entry = grantEvidenceCache.get(key);
  if (!entry) return undefined;
  if (nowMs - entry.cachedAtMs > EVIDENCE_CACHE_TTL_MS) {
    grantEvidenceCache.delete(key);
    return undefined;
  }
  return entry;
}

function writeCachedEvidence(key: string, entry: CachedGrantEvidence): void {
  if (grantEvidenceCache.size >= EVIDENCE_CACHE_MAX_ENTRIES) {
    const oldestKey = grantEvidenceCache.keys().next().value;
    if (oldestKey !== undefined) grantEvidenceCache.delete(oldestKey);
  }
  grantEvidenceCache.set(key, entry);
}

/**
 * Extracts advisory GrantRevoked block hints from grouped activity items (both explicit `stop` items
 * naming the grant and Replace `hire` transactions emitting GrantRevoked logs) so readGrantEvidence
 * confirms revocation timestamps directly on-chain in 1 eth_getLogs + 1 getBlock call.
 */
function buildRevocationHints(items: readonly GroupedActivityItem[], grantId: bigint): ActivityItem[] {
  const grantIdStr = grantId.toString();
  const hints: ActivityItem[] = [];
  const seenBlocks = new Set<string>();
  const addHint = (block: number, txHash: Hex | null) => {
    const key = String(block);
    if (seenBlocks.has(key)) return;
    seenBlocks.add(key);
    hints.push({
      kind: "GrantRevoked",
      args: { grantId },
      blockNumber: BigInt(block),
      logIndex: null,
      transactionHash: txHash,
    });
  };
  for (const item of items) {
    if ((item.kind === "stop" || item.kind === "permission-invalidated") && item.grants.includes(grantIdStr)) {
      addHint(item.block, item.txHash);
    }
  }
  for (const item of items) {
    if (
      item.kind === "hire" &&
      !item.grants.includes(grantIdStr) &&
      (item.replacedPlanId !== null || item.raw.some((entry) => entry.event === "GrantRevoked"))
    ) {
      addHint(item.block, item.txHash);
    }
  }
  return hints;
}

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
 * Browser-verifies embedded report records from /v1/vaults/{vault}/activity through C2's verifyReport,
 * reading real on-chain GrantRevoked timestamps via readGrantEvidence and caching per-grant evidence.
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
    /** Optional per-grant verified settings hashes (for example, when verifying a specific grant's plan). */
    settingsHashByGrantId?: ReadonlyMap<string, Hex | null>;
    /** Override cache clock in ms for deterministic tests. */
    nowMs?: number;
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
  const nowMs = options.nowMs ?? Date.now();
  const uniqueGrantIds = [...new Set(pending.map((record) => record.report.grantId))];
  const grantCache = new Map<string, { evidence: GrantEvidence | undefined; current: unknown } | null>();

  await Promise.all(
    uniqueGrantIds.map(async (grantIdStr) => {
      const grantId = BigInt(grantIdStr);
      const hints = buildRevocationHints(items, grantId);
      const cacheKey = evidenceCacheKey(config, vault, grantIdStr);
      const cached = readCachedEvidence(cacheKey, nowMs);
      // Bypass a cached non-revoked snapshot immediately when newer activity already shows a revocation hint.
      if (cached && !(hints.length > 0 && cached.evidence && cached.evidence.revokedAt == null)) {
        grantCache.set(grantIdStr, { evidence: cached.evidence, current: cached.current });
        return;
      }
      try {
        const indexer = reportClient(base, vault, grantId);
        const [evidence, activeReporter] = await Promise.all([
          readGrantEvidence(client, config, vault, grantId, hints, signal),
          indexer.authorization(signal),
        ]);
        const current = "authorization" in activeReporter ? activeReporter.authorization : null;
        writeCachedEvidence(cacheKey, { evidence, current, cachedAtMs: nowMs });
        grantCache.set(grantIdStr, { evidence, current });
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

        const { evidence: baseEvidence, current } = cached;
        if (!baseEvidence) {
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
          config.farmhandOperator && same(baseEvidence.operator, config.farmhandOperator),
        );
        let expectedSettingsHash: Hex | null | undefined;
        if (options.settingsHashByGrantId?.has(report.grantId)) {
          expectedSettingsHash = options.settingsHashByGrantId.get(report.grantId);
        } else if (isHouse) {
          expectedSettingsHash = options.activePlanGrantIds?.has(report.grantId)
            ? options.verifiedSettingsHash
            : undefined;
        } else {
          expectedSettingsHash = config.farmhandOperator ? null : undefined;
        }

        const result = await verifyReport(
          request,
          covered,
          baseEvidence,
          now,
          current,
          async () => expectedSettingsHash,
        );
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
