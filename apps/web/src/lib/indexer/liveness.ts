export type LivenessStatus = "first-check-pending" | "live" | "late" | "quiet";
export type PlanLiveness = { status: LivenessStatus; lastCheckAt: string | null; nextCheckAt: string | null };

type Plan = { state: "starting" | "running" | "parked" | "finished"; grantIds: readonly string[] };
/** Project only browser-verified report data into this shape. Envelope sequence and grant ID are decimal strings. */
export type PlanLivenessReport = {
  grantId: string;
  sequence: string;
  kind: string;
  schemaVersion: string;
  checkedAt: string;
  nextCheckAt: string;
  receivedAt: string;
};

export function livenessStatus(now: bigint, nextCheckAt: bigint): Exclude<LivenessStatus, "first-check-pending"> {
  const sinceCheck = now - nextCheckAt;
  if (sinceCheck <= 120n) return "live";
  if (sinceCheck <= 900n) return "late";
  return "quiet";
}

function newer(first: PlanLivenessReport, second: PlanLivenessReport) {
  for (const key of ["checkedAt", "receivedAt", "sequence", "grantId"] as const) {
    const a = BigInt(first[key]);
    const b = BigInt(second[key]);
    if (a !== b) return a > b;
  }
  return false;
}

/** Uses the latest signed check across the selected plan's grants, including a non-primary grant. */
export function computePlanLiveness(
  plan: Plan | null, reports: readonly PlanLivenessReport[], now: bigint,
): PlanLiveness | null {
  if (!plan) return null;
  if (plan.state === "starting") return { status: "first-check-pending", lastCheckAt: null, nextCheckAt: null };
  const ids = new Set(plan.grantIds);
  let latest: PlanLivenessReport | undefined;
  for (const report of reports) {
    if (!ids.has(report.grantId) || report.schemaVersion !== "2" ||
        (report.kind !== "hold" && report.kind !== "decision")) continue;
    if (!latest || newer(report, latest)) latest = report;
  }
  if (!latest) return { status: "quiet", lastCheckAt: null, nextCheckAt: null };
  return { status: livenessStatus(now, BigInt(latest.nextCheckAt)), lastCheckAt: latest.checkedAt, nextCheckAt: latest.nextCheckAt };
}

/** Refresh an already verified liveness snapshot between indexer polls. */
export function refreshPlanLiveness(liveness: PlanLiveness | null, now: bigint): PlanLiveness | null {
  if (!liveness || liveness.nextCheckAt === null) return liveness;
  return { ...liveness, status: livenessStatus(now, BigInt(liveness.nextCheckAt)) };
}
