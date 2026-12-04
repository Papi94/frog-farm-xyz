import type { ActivityItem } from "@/lib/chainReads";
import { same } from "./envelopes";
import type { ReportRow } from "./stream";

export function executionMatches(row: ReportRow, event: ActivityItem): boolean {
  return Boolean(row.record && row.result.status !== "failed" && row.result.payload.kind === "execution-context" &&
    event.kind === "Executed" && event.args.grantId === BigInt(row.record.report.grantId) &&
    typeof event.args.operator === "string" && same(event.args.operator, row.record.report.operator) &&
    event.transactionHash && same(event.transactionHash, row.result.payload.value.txHash));
}

export function decisionFor(row: ReportRow, rows: readonly ReportRow[]): ReportRow | undefined {
  const context = row.record;
  if (!context || row.result.status === "failed" || row.result.payload.kind !== "execution-context") return;
  const { decisionSequence } = row.result.payload.value;
  return rows.find(({ result, record }) => record && result.status !== "failed" && result.payload.kind === "decision" &&
    record.chainId === context.chainId && same(record.report.vault, context.report.vault) &&
    record.report.grantId === context.report.grantId && same(record.report.operator, context.report.operator) &&
    record.report.sequence === decisionSequence);
}
