import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { computePlanLiveness, refreshPlanLiveness, type PlanLiveness, type PlanLivenessReport } from "./liveness";

type Vector = {
  name: string;
  input: {
    now: string;
    grants: { grantId: string; createdTx: string }[];
    reports: PlanLivenessReport[];
  } | null;
  want: {
    planId: string | null;
    state: NonNullable<Parameters<typeof computePlanLiveness>[0]>["state"];
    liveness: PlanLiveness | null;
  } | null;
};
const fixturePath = process.env.FROGFARM_PLAN_STATE_VECTORS ??
  new URL("../../../../../schemas/indexer/plan-state-vectors.json", import.meta.url);
const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as { status: string; cases: Vector[] };

// The contract branch reserves these names. B3 fills their inputs and wants; use that same file when available.
describe.runIf(fixture.status === "filled")("shared B3 liveness vectors", () => {
  it.each(fixture.cases)("$name", ({ input, want }) => {
    if (!input || !want) throw new Error("B3 vector is missing its input or expected output");
    const plan = want.planId ? {
      state: want.state,
      grantIds: input.grants.filter(({ createdTx }) => createdTx === want.planId).map(({ grantId }) => grantId),
    } : null;
    expect(computePlanLiveness(plan, input.reports, BigInt(input.now))).toEqual(want.liveness);
  });
});

const plan = { state: "running", grantIds: ["7", "8"] } as const;
const hold = { grantId: "7", schemaVersion: "2", kind: "hold", checkedAt: "100", nextCheckAt: "400", receivedAt: "102", sequence: "5" };
it.each([[520n, "live"], [521n, "late"], [1300n, "late"], [1301n, "quiet"]])(
  "refreshes at the signed deadline boundaries, now=%s", (now, status) => {
    const baseline = computePlanLiveness(plan, [hold], 400n);
    expect(refreshPlanLiveness(baseline, now)).toEqual({ status, lastCheckAt: "100", nextCheckAt: "400" });
  },
);

it("limits liveness to verified v2 check or decision timing on the selected plan", () => {
  const newer = { ...hold, grantId: "8", kind: "decision", checkedAt: "500", nextCheckAt: "800", receivedAt: "502" };
  expect(computePlanLiveness(plan, [newer, hold, { ...newer, grantId: "6", checkedAt: "600" }], 800n))
    .toEqual({ status: "live", lastCheckAt: "500", nextCheckAt: "800" });
  const ignored = [{ ...hold, schemaVersion: "1" }, { ...hold, kind: "execution-context" }];
  expect(computePlanLiveness({ ...plan, state: "starting" }, ignored, 400n))
    .toEqual({ status: "first-check-pending", lastCheckAt: null, nextCheckAt: null });
  expect(computePlanLiveness({ ...plan, state: "finished" }, ignored, 400n))
    .toEqual({ status: "quiet", lastCheckAt: null, nextCheckAt: null });
  expect(computePlanLiveness(null, [hold], 400n)).toBeNull();
});
