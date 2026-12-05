import type { VaultSummary } from "../indexer/generated";

export type PlanAction = "deposit" | "withdraw" | "withdraw-everything" | "stop-buying" | "stop-plan" | "stop-older-plan"
  | "extend" | "set-end-date" | "resume" | "keep-holding";

type Summary = Pick<VaultSummary, "asOf" | "money" | "plan" | "overlap">;

/** Select the money actions the view can offer. The transaction builders still require fresh chain state. */
export function planActions({ asOf, money, plan, overlap }: Summary): PlanAction[] {
  const hasFunds = money.byToken.some(({ balanceNowRaw }) => BigInt(balanceNowRaw) > 0n) || BigInt(money.nativeExcluded.balanceRaw) > 0n;
  const withdraw: PlanAction[] = hasFunds ? ["withdraw", "withdraw-everything"] : [];
  if (overlap) return ["stop-older-plan", ...withdraw];
  if (!plan) return ["deposit", ...withdraw];

  const now = BigInt(asOf.time);
  const live = plan.grants.filter((grant) => !grant.revoked && BigInt(grant.expiry) > now);
  const liveBuy = live.some(({ role }) => role === "buy");
  const liveSell = live.some(({ role }) => role === "sell");
  const stop: PlanAction[] = liveBuy && liveSell ? ["stop-buying", "stop-plan"] : live.length ? ["stop-plan"] : [];
  const canRenew = plan.kind === "hosted" && plan.settingsStatus === "verified" && plan.settings !== null;
  if (plan.kind === "hosted" && !canRenew) return [...stop, ...withdraw];

  if (plan.state === "finished") {
    const hold: PlanAction[] = hasFunds ? ["keep-holding"] : [];
    if (plan.endReason === "budget-used" && canRenew) return [...withdraw, "extend", ...hold];
    if (plan.endReason === "ended-on-date" && canRenew) {
      const renewable = plan.grants.filter(({ revoked }) => !revoked);
      const hasRemaining = renewable.some(({ role }) => role === "buy") && renewable.every(({ totalBudgetRaw, spentRaw }) => BigInt(totalBudgetRaw) > BigInt(spentRaw));
      return [...withdraw, hasRemaining ? "set-end-date" : "extend", ...hold];
    }
    return [...withdraw, ...stop, ...hold];
  }
  if (plan.state === "parked") {
    return [...(canRenew && (plan.settings?.schema === "weathervane.v2" || plan.settings?.schema === "weathervane.v3") && liveBuy && liveSell ? ["resume" as const] : []), ...stop, ...withdraw];
  }
  if (plan.activity === "sell-only") return [...(liveSell ? ["stop-plan" as const] : []), ...withdraw];
  return ["deposit", ...stop, ...withdraw];
}
