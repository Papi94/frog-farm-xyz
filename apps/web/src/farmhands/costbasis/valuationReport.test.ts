import { expect, it } from "vitest";
import { parseHeartbeat } from "@/lib/indexer/heartbeat";
import type { VaultScope } from "@/lib/indexer/client";
import { verifyStream } from "@/lib/reports/stream";
import type { GrantEvidence } from "@/lib/reports/verify";
import fixture from "../../../../../schemas/examples/indexer/heartbeat.v1/valid/live-plan.json";
import { EMPTY_FINGERPRINT } from "./costbasis";
import type { FillsLedger } from "./indexer";
import { positionProgress, type TakeProfitPosition } from "./progress";
import { signedTakeProfitValuation } from "./valuationReport";

const heartbeat = parseHeartbeat(fixture, fixture as VaultScope);
const [record] = heartbeat.reports;
const { tokenIn: stable, tokenOut: asset } = heartbeat.latestExecution!;
const position: TakeProfitPosition = { vault: heartbeat.vault, stable, asset, buyGrantId: 7n, sellGrantId: 8n,
  upPct: 10, assetSymbol: "tWBTC", settingsHash: heartbeat.settingsHash! };
const authorization = { ...record.authorization, schemaVersion: "1", chainId: record.chainId };
const grant: GrantEvidence = { chainId: heartbeat.chainId, vault: heartbeat.vault, grantId: 7n,
  operator: record.report.operator };
const issued = BigInt(record.report.issuedAt);
const resolveSettings = async () => heartbeat.settingsHash;
const verify = (entries: readonly unknown[], now: bigint, evidence = grant) =>
  verifyStream(entries, authorization, evidence, now, true, undefined, true, resolveSettings);

it("projects the actual C2 verified hold and flags differences from the browser price", async () => {
  const rows = await verify([record], issued + 1n);
  expect(rows[0].result).toMatchObject({ status: "verified", verified: true });
  const atCurrentPrice = { basisE8: 15_000_000_000n, valueE8: 15_000_000_000n, upNowPct: 0n };
  expect(signedTakeProfitValuation(rows, heartbeat.chainId, position, atCurrentPrice)).toMatchObject({
    source: "runner-signed-report", stale: false, label: "At the runner’s signed check", basisE8: 15_000_000_000n,
    valueE8: 15_521_997_300n, upNowPct: 347n, targetPct: 1000n, checkedAt: 1_796_388_600n, differences: ["valueE8", "upNowPct"],
  });
});

it("uses C2's stale proof age directly and keeps it separate from the live trigger inputs", async () => {
  const rows = await verify([record], issued + 960n);
  expect(rows[0].result).toMatchObject({ status: "stale", verified: true, ageSeconds: 960n });
  const ledger: FillsLedger = { vault: position.vault, grants: ["7", "8"], indexedBlock: 1n, fromBlock: 1n, lastBlock: 1n,
    count: 1, fingerprint: EMPTY_FINGERPRINT, byGrant: [], fills: [{ grantId: "7", tokenIn: stable, tokenOut: asset,
      amountIn: 20_000_000n, amountOut: 40_000n, block: 1n, blockTime: 1n, logIndex: 0, txHash: heartbeat.planId! }] };
  expect(positionProgress(ledger, position).atCurrentPrice).toBeUndefined();
  const fresh = positionProgress(ledger, position, { assetE8: 5_000_000_000_000n, stableE8: 100_000_000n, assetDecimals: 8, stableDecimals: 6 });
  expect(fresh.atCurrentPrice).toMatchObject({ reached: false, upNowPct: 0n });
  expect(signedTakeProfitValuation(rows, heartbeat.chainId, position, fresh.atCurrentPrice)).toMatchObject({
    stale: true, ageSeconds: 960n, upNowPct: 347n, label: "Last checked 16m ago",
  });
});

it("omits both a failed signature proof and unavailable on-chain evidence from C2", async () => {
  const tampered = await verify([{ ...record, payloadBase64: btoa("{}") }], issued + 1n);
  const unavailable = await verify([record], issued + 1n, { ...grant, revokedAt: null });
  expect(tampered[0].result).toMatchObject({ status: "failed", failureCode: "payload-hash-mismatch" });
  expect(unavailable[0].result).toMatchObject({ status: "failed", failureCode: "unavailable" });
  expect(signedTakeProfitValuation([...tampered, ...unavailable], heartbeat.chainId, position)).toBeUndefined();
});

it("does not reuse a verified figure for another asset, grant, chain, or settings hash", async () => {
  const rows = await verify([record], issued + 1n);
  expect(signedTakeProfitValuation(rows, 84532, position)).toBeUndefined();
  expect(signedTakeProfitValuation(rows, heartbeat.chainId, { ...position, buyGrantId: 12n })).toBeUndefined();
  expect(signedTakeProfitValuation(rows, heartbeat.chainId, { ...position, assetSymbol: "tETH" })).toBeUndefined();
  expect(signedTakeProfitValuation(rows, heartbeat.chainId, { ...position, settingsHash: `0x${"aa".repeat(32)}` })).toBeUndefined();
});
