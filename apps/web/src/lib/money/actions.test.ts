import type { Address, Hex } from "viem";
import { expect, it } from "vitest";
import vectors from "../../../../../schemas/indexer/plan-state-vectors.json";
import summaryFixture from "../../../../../schemas/examples/indexer/summary.v1/valid/trench-digger-take-profit.json";
import type { VaultSummary, VaultSummaryPlan } from "../indexer/generated";
import { planActions, type PlanAction } from "./actions";

const summary = summaryFixture as VaultSummary;
const withdraw = ["withdraw", "withdraw-everything"] as const;
const stop = ["stop-buying", "stop-plan"] as const;
const expectations: readonly (readonly [readonly PlanAction[], readonly string[]])[] = [
  [["deposit", ...withdraw], ["no-plan"]],
  [["deposit", "stop-plan", ...withdraw], ["starting-no-report", "starting-ignores-v1", "starting-ignores-older-plan-report", "running-waiting",
    "running-holding", "running-paused", "running-buying-decision", "running-no-cash", "took-profit-one-of-two-assets", "budget-used-boundary",
    "expiry-boundary", "one-grant-expired-other-live", "liveness-live-boundary", "liveness-live-boundary-over", "liveness-late-boundary",
    "liveness-late-boundary-over", "report-order-ties", "report-order-out-of-sequence"]],
  [["deposit", ...stop, ...withdraw], ["running-selling-decision", "weathervane-low-cash-not-no-cash", "budget-used-with-live-sell", "replaced-plan",
    "byo-plan-identity", "house-plan-identity", "report-on-non-primary-grant", "liveness-any-plan-grant"]],
  [["stop-plan", ...withdraw], ["running-sell-only", "primary-grant-sell-only"]],
  [["resume", ...stop, ...withdraw], ["parked-parked", "parked-holding", "parked-park-exit"]],
  [[...withdraw, "keep-holding"], ["finished-stopped", "finished-stopped-beats-expiry", "liveness-finished-plan"]],
  [[...withdraw, ...stop, "keep-holding"], ["finished-took-profit"]],
  [[...withdraw, "extend", "keep-holding"], ["finished-budget-used", "budget-used-boundary-at"]],
  [[...withdraw, "set-end-date", "keep-holding"], ["finished-ended-on-date", "expiry-boundary-at"]],
  [[...stop, ...withdraw], ["house-plan-settings-missing", "house-plan-settings-invalid"]],
];
const cases = new Map(expectations.flatMap(([actions, names]) => names.map((name) => [name, actions] as const)));

it("covers the full shared B3 plan-state vector set", () => {
  expect(vectors.status).toBe("filled");
  expect([...cases.keys()].sort()).toEqual(vectors.cases.map(({ name }) => name).sort());
});

it.each(vectors.cases)("maps $name to money actions", ({ name, input, want }) => {
  const { planId, kind, state, activity, endReason, farmhand, settingsStatus } = want;
  const livePlan = planId && kind && state;
  const stable = input.stables[0]?.address;
  const grants: VaultSummaryPlan["grants"] = input.grants.filter(({ createdTx }) => createdTx === planId)
    .map(({ grantId, tokenIn, tokenOut, revoked, expiry, maxAmountPerTrade, totalBudget, spent }) => ({ grantId,
      role: tokenOut === stable ? "sell" : "buy", tokenIn: tokenIn as Address, tokenOut: tokenOut as Address, revoked, expiry,
      maxAmountPerTradeRaw: maxAmountPerTrade, totalBudgetRaw: totalBudget, spentRaw: spent,
      window: { max: 2, seconds: 21600, usedNow: 0, resetsAt: null } }));
  const plan = livePlan ? { ...summary.plan!, planId, kind, state, activity, endReason, farmhand, settingsStatus, grants,
    settings: settingsStatus === "verified" ? { hash: want.settingsHash as Hex, schema: `${farmhand}.v2` } : null,
  } as VaultSummaryPlan : null;
  expect(planActions({ ...summary, asOf: { ...summary.asOf, time: input.now }, plan })).toEqual(cases.get(name));
});

it("offers resume for a parked Weathervane v3 plan", () => {
  const parked = vectors.cases.find(({ name }) => name === "parked-parked")!;
  const plan = { ...summary.plan!, state: "parked", activity: null, endReason: null, farmhand: "weathervane",
    settings: { schema: "weathervane.v3", hash: parked.want.settingsHash as Hex, exitBeforeExpiry: true } } as VaultSummaryPlan;
  expect(planActions({ ...summary, plan })[0]).toBe("resume");
});

it("does not offer withdrawal with zero balances and surfaces a legacy overlap explicitly", () => {
  const empty = { ...summary.money, byToken: summary.money.byToken.map((token) => ({ ...token, balanceNowRaw: "0" })),
    nativeExcluded: { ...summary.money.nativeExcluded, balanceRaw: "0" } };
  expect(planActions({ ...summary, money: empty, plan: null })).toEqual(["deposit"]);
  const first = summary.plan!;
  const plan = { planId: first.planId, kind: first.kind, farmhand: first.farmhand, settingsStatus: first.settingsStatus,
    operator: first.operator, grants: first.grants.map(({ grantId }) => grantId) };
  expect(planActions({ ...summary, overlap: { plans: [plan, { ...plan, planId: `0x${"11".repeat(32)}` }] } }))
    .toEqual(["stop-older-plan", ...withdraw]);
});
