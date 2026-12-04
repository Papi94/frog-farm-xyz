import type { Hex } from "viem";
import { expect, it } from "vitest";
import { EMPTY_FINGERPRINT } from "./costbasis";
import type { FillsLedger } from "./indexer";
import { positionProgress, type TakeProfitPosition } from "./progress";
import { signedTakeProfitValuation, type TakeProfitReportRow } from "./valuationReport";

const settingsHash: Hex = `0x${"aa".repeat(32)}`;
const position = {
  vault: "0x1111111111111111111111111111111111111111", stable: "0x2222222222222222222222222222222222222222",
  asset: "0x3333333333333333333333333333333333333333", buyGrantId: 5n, sellGrantId: 8n, upPct: 10,
  assetSymbol: "tWBTC", settingsHash, primaryReportGrantId: 1n,
} as const satisfies TakeProfitPosition;

const fields = [
  { key: "asset", kind: "symbol", value: "tWBTC" }, { key: "basis", kind: "price-e8", value: "2000000000" },
  { key: "value", kind: "price-e8", value: "2175000000" }, { key: "upNowPct", kind: "bps", value: "875" },
  { key: "targetPct", kind: "bps", value: "1000" }, { key: "avgCost", kind: "price-e8", value: "4444444444444" },
];

function report(options: { sequence?: string; status?: Exclude<TakeProfitReportRow["result"]["status"], "stale">; reasonFields?: typeof fields;
  grantId?: string; kind?: "hold" | "decision"; payload?: Record<string, unknown> } = {}): TakeProfitReportRow {
  const { sequence = "10", status = "verified", reasonFields = fields, grantId = "1", kind = "hold", payload = {} } = options;
  const hash: Hex = `0x${"22".repeat(32)}`;
  const binding = { vault: position.vault, grantId, operator: position.stable, reporter: position.asset };
  const proof = {};
  const result: TakeProfitReportRow["result"] = status === "verified"
    ? { status, verified: true, proof, eip712: proof, payload: { kind, value: {
        schemaVersion: "2", dryRun: false, strategy: { name: "trench-digger" },
        provider: { name: "rules" }, settingsHash, checkedAt: "999",
        reasons: [{ code: "take-profit-waiting", fields: reasonFields }], ...payload,
      } } }
    : status === "failed" ? { status, verified: false, code: "bad-signature", failureCode: "bad-signature", proof, eip712: proof }
    : { status, verified: false };
  return {
    record: { schemaVersion: "1", chainId: 296, receivedAt: 1001,
      report: { ...binding, kind, sequence, issuedAt: "1000", payloadHash: hash },
      signature: "0x", payloadBase64: "", authorization: { authorization: { ...binding, nonce: "1", expiresAt: "2000" }, signature: "0x" } },
    result,
  };
}

it("preserves the latest verified runner valuation and flags each difference from the browser price", () => {
  const live = { basisE8: 2_000_000_000n, valueE8: 2_200_000_000n, upNowPct: 1000n };
  const latest = report();
  const wrong = report({ sequence: "11", status: "failed", payload: { reasons: [] } });
  expect(signedTakeProfitValuation([latest, report({ sequence: "8" }), wrong], 296, position, live)).toMatchObject({
    source: "runner-signed-report", label: "At the runner’s signed check", basisE8: 2_000_000_000n, valueE8: 2_175_000_000n,
    upNowPct: 875n, targetPct: 1000n, checkedAt: 999n, differences: ["valueE8", "upNowPct"],
  });
});

it("does not carry old figures forward over the newest check without take-profit numbers", () => {
  const later = report({ sequence: "11", payload: { reasons: [{ code: "sale-pending-unknown", fields: [] }] } });
  expect(signedTakeProfitValuation([report(), later], 296, position)).toBeUndefined();
});

it("ignores mismatched settings, grant scopes, unsigned values and numbers for another asset", () => {
  const candidates = [report({ status: "failed" }), report({ grantId: "42" }), report({ payload: { schemaVersion: "1" } }),
    report({ payload: { settingsHash: `0x${"bb".repeat(32)}` } }), report({ payload: { dryRun: true } }),
    report({ reasonFields: [{ key: "asset", kind: "symbol", value: "tETH" }, ...fields.slice(1)] }),
    report({ reasonFields: [...fields, { key: "basis", kind: "price-e8", value: "4000000000" }] })];
  for (const candidate of candidates) expect(signedTakeProfitValuation([candidate], 296, position)).toBeUndefined();
  expect(signedTakeProfitValuation([report()], 84532, position)).toBeUndefined();
});

it.each(["pending", "unverified", "stale", "failed"])("keeps %s reports unsigned even when valuation fields are present", (status) => {
  const row = report();
  const unsigned = { ...row, result: { ...row.result, status, verified: false, ageSeconds: 960n } } as unknown as TakeProfitReportRow;
  expect(signedTakeProfitValuation([unsigned], 296, position)).toBeUndefined();
});

it("keeps a stale verified hold as a historical valuation and does not use it for trigger math", () => {
  const historical = report({ sequence: "11", reasonFields: fields.map((field) => field.key === "upNowPct"
    ? { ...field, value: "3500" } : field) });
  if (historical.result.status !== "verified") throw new Error("Expected a verified fixture");
  const stale = { ...historical, result: { ...historical.result, status: "stale", ageSeconds: 960n } } as const;
  const ledger: FillsLedger = { vault: position.vault, grants: ["5", "8"], indexedBlock: 1n, fromBlock: 1n, lastBlock: 1n,
    count: 1, fingerprint: EMPTY_FINGERPRINT, byGrant: [], fills: [{ grantId: "5", tokenIn: position.stable, tokenOut: position.asset,
      amountIn: 20_000_000n, amountOut: 40_000n, block: 1n, blockTime: 1n, logIndex: 0, txHash: settingsHash }] };
  const current = positionProgress(ledger, position);
  expect(current.atCurrentPrice).toBeUndefined();
  expect(signedTakeProfitValuation([report(), stale], 296, position, current.atCurrentPrice)).toMatchObject({
    stale: true, ageSeconds: 961n, upNowPct: 3500n, label: "Last checked 16m 1s ago",
  });
  const fresh = positionProgress(ledger, position, { assetE8: 5_000_000_000_000n, stableE8: 100_000_000n, assetDecimals: 8, stableDecimals: 6 });
  expect(fresh.atCurrentPrice).toMatchObject({ reached: false, upNowPct: 0n });
});

it("only accepts a verified hold for signed take-profit figures", () => {
  expect(signedTakeProfitValuation([report({ kind: "decision" }), report({ status: "pending" })], 296, position)).toBeUndefined();
});
