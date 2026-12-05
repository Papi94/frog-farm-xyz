"use client";

import { readGrantAuthority } from "../vaultSafety";

import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { decodeEventLog, keccak256, toBytes, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { usePublicClient } from "wagmi";
import { frogVaultAbi } from "@/abi";
import type { ChainConfig } from "@/config/chains";
import { readCurrentFarmhandSettings } from "@/farmhands/settings/current";
import { readFarmhandSettings } from "@/farmhands/settings/validation";
import { useSessionScope } from "@/lib/auth/useWalletSession";
import schema from "../../../../../schemas/indexer/heartbeat.v1.schema.json";
import { isReportRecord, same, type ReportRecord } from "../reports/envelopes";
import { reportClient } from "../reports/indexer";
import { failedProof, verifyReport, type ProofResult, type GrantEvidence } from "../reports/verify";
import { assertVaultScope, checkedResponse, readVaultIndexer, useIndexerView, useTabVisible,
  type IndexerConfig, type IndexerParser, type IndexerSnapshot } from "./client";
import type { Heartbeat } from "./generated";
import { computePlanLiveness, type PlanLivenessReport } from "./liveness";

export type { Heartbeat } from "./generated";
export type HeartbeatReport = { record: ReportRecord; result: ProofResult };
const heartbeatParams = new URLSearchParams();
const FAST_POLL_MS = 2_000;
const FAST_WINDOW_MS = 90_000;
const NORMAL_POLL_MS = 5_000;

export function heartbeatPollInterval(hireConfirmedAtMs: number | undefined, nowMs = Date.now(), visible = true) {
  if (!visible) return false;
  const elapsed = hireConfirmedAtMs === undefined ? Infinity : nowMs - hireConfirmedAtMs;
  return elapsed >= 0 && elapsed < FAST_WINDOW_MS ? FAST_POLL_MS : NORMAL_POLL_MS;
}

export const parseHeartbeat: IndexerParser<Heartbeat> = (value, scope) => {
  const data = checkedResponse<Heartbeat>(schema, value);
  assertVaultScope(data, scope);
  const seen = new Set<string>();
  for (const record of data.reports) {
    if (!isReportRecord(record) || seen.has(record.report.grantId)) throw new Error("The indexer returned malformed or duplicate heartbeat reports.");
    assertVaultScope({ chainId: record.chainId, vault: record.report.vault }, scope);
    assertVaultScope({ chainId: record.chainId, vault: record.authorization.authorization.vault }, scope);
    seen.add(record.report.grantId);
  }
  return data;
};

export function readHeartbeat(config: IndexerConfig, vault: Address, signal: AbortSignal, previous?: IndexerSnapshot<Heartbeat>) {
  return readVaultIndexer(config, vault, "heartbeat", heartbeatParams, parseHeartbeat, signal, previous);
}

async function planGrants(client: PublicClient, vault: Address, planId: Hex) {
  const receipt = await client.getTransactionReceipt({ hash: planId });
  if (!same(receipt.transactionHash, planId) || receipt.status !== "success" || !receipt.to || !same(receipt.to, vault)) return undefined;
  const grants = new Set<string>();
  for (const log of receipt.logs) {
    if (log.removed || !same(log.address, vault)) continue;
    try {
      const decoded = decodeEventLog({ abi: frogVaultAbi, data: log.data, topics: log.topics, strict: true, eventName: "GrantCreated" });
      grants.add(decoded.args.grantId.toString());
    } catch {
      // Other receipt logs are not plan grants.
    }
  }
  return grants;
}

async function ownerSettingsHash(client: PublicClient, config: ChainConfig, heartbeat: Heartbeat, signal: AbortSignal) {
  if (heartbeat.planKind !== "hosted" || !heartbeat.settingsHash || !heartbeat.planId) return undefined;
  const verified = await readCurrentFarmhandSettings(client, { config, vault: heartbeat.vault, transactionHash: heartbeat.planId,
    scanRecent: false, signal, validate(value) {
      const result = readFarmhandSettings(value, { chainId: config.id });
      if (!result.ok) throw new Error("The current settings could not be verified.");
      return result.settings;
    } });
  return verified?.settingsHash;
}

/** Verify the envelope, reporter authorization and owner-approved settings before exposing the payload. */
export async function verifyHeartbeatReports(client: PublicClient, config: ChainConfig, heartbeat: Heartbeat,
  signal: AbortSignal, now: bigint, verifiedSettingsHash?: Hex, houseOperators?: readonly Address[]): Promise<HeartbeatReport[]> {
  if (!heartbeat.reports.length || !heartbeat.planId || !config.indexerUrl) return [];
  const base = new URL(config.indexerUrl);
  const hosted = heartbeat.planKind === "hosted";
  const house = new Set((houseOperators ?? []).map((operator) => operator.toLowerCase()).filter((operator) => operator !== zeroAddress));
  const hasIndexerRoster = house.size > 0;
  // A status response can add operators, but cannot relabel the locally configured house operator as BYO.
  const pinned = config.farmhandOperator?.toLowerCase();
  if (pinned && pinned !== zeroAddress) house.add(pinned);
  const [ids, settingsHash] = await Promise.all([
    planGrants(client, heartbeat.vault, heartbeat.planId).catch(() => undefined),
    hosted && hasIndexerRoster ? verifiedSettingsHash ?? ownerSettingsHash(client, config, heartbeat, signal).catch(() => undefined) : undefined,
  ]);
  signal.throwIfAborted();
  const result: HeartbeatReport[] = [];
  for (let start = 0; start < heartbeat.reports.length; start += 6) {
    const batch = heartbeat.reports.slice(start, start + 6);
    result.push(...await Promise.all(batch.map(async (record): Promise<HeartbeatReport> => {
      const { report, chainId, schemaVersion, payloadBase64, signature, authorization } = record;
      const request = { report, chainId, schemaVersion, payloadBase64, signature };
      const covered = { ...authorization, chainId, schemaVersion };
      const withoutEvidence = async (code?: "operator-mismatch" | "unavailable"): Promise<HeartbeatReport> => {
        const proof = await verifyReport(request, covered, undefined, now);
        return { record, result: code && proof.status === "pending" ? failedProof(code, {}, proof) : proof };
      };
      try {
        if (hosted && !hasIndexerRoster) return withoutEvidence("unavailable");
        if (hosted && !settingsHash) return withoutEvidence();
        if (!ids) return withoutEvidence();
        if (!ids.has(report.grantId)) return withoutEvidence("operator-mismatch");
        const grantId = BigInt(report.grantId);
        const indexer = reportClient(base, heartbeat.vault, grantId);
        const [grant, activeReporter] = await Promise.all([
          readGrantAuthority(client, heartbeat.vault, grantId),
          indexer.authorization(signal),
        ]);
        const isHouse = house.has(grant.operator.toLowerCase());
        if (same(grant.operator, zeroAddress) || (hosted && !isHouse) ||
            (heartbeat.planKind === "byo" && isHouse)) return withoutEvidence("operator-mismatch");
        const evidence: GrantEvidence = { chainId: config.id, vault: heartbeat.vault, grantId, operator: grant.operator,
          revokedAt: grant.revoked ? null : undefined };
        const current = "authorization" in activeReporter ? activeReporter.authorization : null;
        const verified = await verifyReport(request, covered, evidence, now, current,
          async () => hosted ? settingsHash : houseOperators !== undefined ? null : undefined);
        if (verified.status === "verified" && hosted &&
            (!verified.settingsHash || !heartbeat.settingsHash || !same(verified.settingsHash, heartbeat.settingsHash))) {
          return { record, result: failedProof("payload-invalid", verified.proof, { grantId: report.grantId, sequence: report.sequence }) };
        }
        return { record, result: verified };
      } catch {
        return withoutEvidence("unavailable");
      }
    })));
    signal.throwIfAborted();
  }
  return result;
}

export function heartbeatLiveness(heartbeat: Heartbeat, rows: readonly HeartbeatReport[], now: bigint) {
  const verified = rows.flatMap(({ record, result }): PlanLivenessReport[] => {
    if (result.status !== "verified" || heartbeat.invalidatedGrants?.includes(record.report.grantId)) return [];
    const { payload } = result;
    if (payload.value.schemaVersion !== "2" || (payload.kind !== "hold" && payload.kind !== "decision")) return [];
    return [{ grantId: record.report.grantId, sequence: record.report.sequence, kind: payload.kind, schemaVersion: "2",
      checkedAt: payload.value.checkedAt, nextCheckAt: payload.value.nextCheckAt, receivedAt: String(record.receivedAt) }];
  });
  return computePlanLiveness(heartbeat.planId ? { state: heartbeat.liveness?.status === "first-check-pending" ? "starting" : "running",
    grantIds: verified.map(({ grantId }) => grantId) } : null, verified, now);
}

export function useHeartbeat(config: ChainConfig, vault: Address | undefined,
  { hireConfirmedAtMs, verifiedSettingsHash }: { hireConfirmedAtMs?: number; verifiedSettingsHash?: Hex } = {}) {
  const client = usePublicClient({ chainId: config.id });
  const visible = useTabVisible();
  const sessionScope = useSessionScope(config.indexerUrl);
  const [clock, setClock] = useState(0);
  const heartbeat = useIndexerView(config, vault, "heartbeat", heartbeatParams, parseHeartbeat,
    () => heartbeatPollInterval(hireConfirmedAtMs) || NORMAL_POLL_MS);
  const data = heartbeat.data;
  const { houseOperators } = heartbeat;
  useEffect(() => {
    if (!visible || !data?.planId) return;
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [visible, data?.planId]);
  const fingerprint = useMemo(() => data?.reports.length ? keccak256(toBytes(JSON.stringify(data.reports))) : undefined, [data]);
  const reports = useQuery({
    queryKey: ["heartbeat-proofs", config.id, config.indexerUrl, config.rpcUrl, vault?.toLowerCase(), data?.planId,
      data?.planKind, data?.indexedBlock, data?.settingsHash, verifiedSettingsHash, config.farmhandOperator, houseOperators, fingerprint, sessionScope],
    enabled: Boolean(client && data?.reports.length && visible), retry: false,
    queryFn: ({ signal }) => verifyHeartbeatReports(client!, config, data!, signal,
      BigInt(Math.floor(Date.now() / 1000)), verifiedSettingsHash, houseOperators),
  });
  const verifiedReports = reports.data ?? [];
  const now = BigInt(Math.floor(Math.max(clock, heartbeat.dataUpdatedAt) / 1000));
  return { ...heartbeat, verifiedReports, proofsPending: reports.isFetching, proofError: reports.error,
    verifiedLiveness: data ? heartbeatLiveness(data, verifiedReports, now) : null };
}
