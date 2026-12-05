import { formatSecondsDuration, formatUtcDay } from "@/components/plan/catalogAdapter";
import { formatTokenAmount } from "@/lib/format";
import { formatTokenRaw } from "./format";
import type { PlanGrant, SummaryPlan, VaultSummaryV1 } from "./types";

interface TokenInfo {
  symbol: string;
  decimals: number;
}

/** Plain lines for what the agent on a vault may and may not do, built from its signed limits. */
export interface PlanLimitsText {
  /** "Weathervane can spend up to 100 tUSDC per trade and 500 in total, until Jan 3. It cannot withdraw." */
  headline: string;
  /** "Up to 4 trades every 6 hours. It also cannot change its limits or trade any token except tUSDC and tWBTC." */
  detail: string;
  /** "0 of 500 tUSDC · 0.0025 of 0.00991375 tWBTC" */
  used: string;
  /** One technical line per live grant, for the detail layer: id, side, pair, raw caps, window, expiry. */
  grants: string[];
}

function tokenLookup(summary: VaultSummaryV1): (address: string) => TokenInfo | undefined {
  const known = new Map<string, TokenInfo>();
  for (const token of summary.money.byToken) {
    known.set(token.token.toLowerCase(), { symbol: token.symbol, decimals: token.decimals });
  }
  for (const asset of summary.plan?.assets ?? []) {
    known.set(asset.asset.address.toLowerCase(), asset.asset);
    known.set(asset.stable.address.toLowerCase(), asset.stable);
  }
  return (address) => known.get(address.toLowerCase());
}

/** Live permissions only: not revoked and not past their end. */
export function livePlanGrants(plan: SummaryPlan, nowSeconds: string): PlanGrant[] {
  const now = BigInt(nowSeconds);
  return plan.grants.filter((grant) => !grant.revoked && BigInt(grant.expiry) > now);
}

function joinWords(words: readonly string[]): string {
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/**
 * Describes the live permissions of the vault's plan in exact on-chain units. Returns null when the
 * plan has no live permission or a token in one is unknown, so the row never shows a guessed number.
 */
export function describePlanLimits(
  summary: VaultSummaryV1,
  nowSeconds?: string,
  agent = "Your agent",
  options: { othersActive?: boolean } = {},
): PlanLimitsText | null {
  const plan = summary.plan;
  if (!plan || plan.state === "finished") return null;
  const grants = livePlanGrants(plan, nowSeconds ?? summary.asOf.time);
  if (grants.length === 0) return null;
  const token = tokenLookup(summary);

  const tradeParts: string[] = [];
  const usedParts: string[] = [];
  const grantLines: string[] = [];
  const symbols = new Set<string>();
  for (const grant of [...grants].sort((a, b) => (a.role === b.role ? 0 : a.role === "buy" ? -1 : 1))) {
    const input = token(grant.tokenIn);
    const output = token(grant.tokenOut);
    if (!input || !output) return null;
    symbols.add(input.symbol);
    symbols.add(output.symbol);
    const perTrade = formatTokenAmount(BigInt(grant.maxAmountPerTradeRaw), input.decimals, input.symbol);
    const totalPlain = formatTokenAmount(BigInt(grant.totalBudgetRaw), input.decimals);
    const total = formatTokenRaw(grant.totalBudgetRaw, input.decimals, input.symbol);
    const sameSide = grants.filter((entry) => entry.role === grant.role).length > 1;
    tradeParts.push(
      grant.role === "buy"
        ? `spend up to ${perTrade} per trade and ${totalPlain} in total${sameSide ? ` on ${output.symbol}` : ""}`
        : `sell up to ${perTrade} per trade and ${totalPlain} in total${sameSide ? ` for ${output.symbol}` : ""}`,
    );
    usedParts.push(
      `${formatTokenRaw(grant.spentRaw, input.decimals, input.symbol)} of ${total}`,
    );
    grantLines.push(
      `Grant #${grant.grantId} · ${grant.role} · ${input.symbol} to ${output.symbol} · maxAmountPerTrade ${grant.maxAmountPerTradeRaw} · totalBudget ${grant.totalBudgetRaw} · spent ${grant.spentRaw} · ${grant.window.max} per ${grant.window.seconds}s window · expiry ${grant.expiry}`,
    );
  }

  const windows = new Set(grants.map((grant) => `${grant.window.max}/${grant.window.seconds}`));
  const pace =
    windows.size === 1
      ? `Up to ${grants[0].window.max} ${grants[0].window.max === 1 ? "trade" : "trades"} every ${formatSecondsDuration(grants[0].window.seconds)}.`
      : `Up to ${grants
          .map((grant) => `${grant.window.max} ${grant.role === "buy" ? "buys" : "sells"} every ${formatSecondsDuration(grant.window.seconds)}`)
          .join(" and ")}.`;
  const endsAt = grants.reduce((min, grant) => (BigInt(grant.expiry) < BigInt(min) ? grant.expiry : min), grants[0].expiry);

  return {
    headline: `${agent} can ${tradeParts.join(", and ")}, until ${formatUtcDay(endsAt, false)}. It cannot withdraw.`,
    // With other live limits on the vault, the token list describes only this agent's limits, so say so.
    detail: options.othersActive
      ? `${pace} It also cannot change its limits. Its limits name only ${joinWords([...symbols])}.`
      : `${pace} It also cannot change its limits or trade any token except ${joinWords([...symbols])}.`,
    used: usedParts.join(" · "),
    grants: grantLines,
  };
}

/** Compared with just holding the deposits: "$12.44 better", "$0.71 worse", or "the same". */
export function formatVsHoldingUsdE6(raw: string, format: (abs: string) => string): string {
  const n = BigInt(raw);
  if (n === 0n) return "the same";
  const abs = n < 0n ? -n : n;
  return `${format(abs.toString())} ${n > 0n ? "better" : "worse"}`;
}

/** The overlap warning in plain words: names the older plan and the one that keeps trading. */
export function describeOverlap(
  summary: VaultSummaryV1,
  name: (farmhand: string | null, kind: SummaryPlan["kind"], settingsStatus: SummaryPlan["settingsStatus"]) => string,
): { text: string; button: string } | null {
  if (!summary.overlap) return null;
  const currentId = summary.plan?.planId.toLowerCase();
  const older = summary.overlap.plans.filter((entry) => entry.planId.toLowerCase() !== currentId);
  if (older.length === 0) return null;
  const olderNames = [
    ...new Set(
      older.map((entry) =>
        entry.kind === "byo"
          ? "agent"
          : entry.settingsStatus === "verified" && entry.farmhand
            ? name(entry.farmhand, entry.kind, entry.settingsStatus)
            : "Farmhand",
      ),
    ),
  ];
  const label = joinWords(olderNames);
  const current = summary.plan ? name(summary.plan.farmhand, summary.plan.kind, summary.plan.settingsStatus) : null;
  const plural = older.length !== 1;
  const lead = plural
    ? `Older agents, ${label}, still have live limits on this vault.`
    : `An older ${label} still has live limits on this vault.`;
  const tail = current ? ` Stop ${plural ? "them" : "it"} so only ${current} can trade.` : ` Stop ${plural ? "them" : "it"}?`;
  return { text: lead + tail, button: plural ? "Stop the older agents" : "Stop the older agent" };
}

/** Who a permission belongs to, in words, and which way it trades. */
export interface PermissionOwner {
  name: string;
  role?: "buy" | "sell";
}

/**
 * Names the agent behind each permission from the vault summary: the current plan's grants, then any
 * overlapping plan's grants. A grant to the hosted operator outside both reads "Farmhand"; anything else
 * reads "Agent". Never returns an address.
 */
type OwnerPlanRef = Pick<SummaryPlan, "farmhand" | "kind" | "settingsStatus">;

export function resolvePermissionOwner(
  grantId: bigint,
  operator: string,
  summary:
    | {
        plan: (OwnerPlanRef & { grants: readonly Pick<PlanGrant, "grantId" | "role">[] }) | null;
        overlap: { plans: readonly (OwnerPlanRef & { grants: readonly string[] })[] } | null;
      }
    | null
    | undefined,
  name: (farmhand: string | null, kind: SummaryPlan["kind"], settingsStatus: SummaryPlan["settingsStatus"]) => string,
  farmhandOperator?: string,
): PermissionOwner {
  const id = grantId.toString();
  const plan = summary?.plan;
  const planGrant = plan?.grants.find((grant) => grant.grantId === id);
  if (plan && planGrant) return { name: name(plan.farmhand, plan.kind, plan.settingsStatus), role: planGrant.role };
  const overlapping = summary?.overlap?.plans.find((entry) => entry.grants.includes(id));
  if (overlapping) {
    return {
      name:
        overlapping.kind === "hosted" && (overlapping.settingsStatus !== "verified" || !overlapping.farmhand)
          ? "Earlier Farmhand plan"
          : name(overlapping.farmhand, overlapping.kind, overlapping.settingsStatus),
    };
  }
  if (farmhandOperator && operator.toLowerCase() === farmhandOperator.toLowerCase()) return { name: "Earlier Farmhand plan" };
  return { name: "Agent" };
}

/**
 * Other live limits on the vault besides the current plan's, from the summary's overlap list, named by their plan:
 * "2 more active limits on this vault, from an earlier Farmhand plan." Null when the current plan's are the only ones.
 */
export function describeOtherLiveLimits(
  summary: VaultSummaryV1,
  name: (farmhand: string | null, kind: SummaryPlan["kind"], settingsStatus: SummaryPlan["settingsStatus"]) => string,
): string | null {
  if (!summary.overlap) return null;
  const currentId = summary.plan?.planId.toLowerCase();
  const current = new Set((summary.plan?.grants ?? []).map((grant) => grant.grantId));
  const others = summary.overlap.plans.filter((entry) => entry.planId.toLowerCase() !== currentId);
  const grantIds = new Set(others.flatMap((entry) => entry.grants).filter((id) => !current.has(id)));
  if (grantIds.size === 0) return null;
  const owners = [
    ...new Set(
      others.map((entry) =>
        entry.kind === "byo"
          ? "your own agent"
          : entry.settingsStatus === "verified" && entry.farmhand
            ? `a ${name(entry.farmhand, entry.kind, entry.settingsStatus)} plan`
            : "an earlier Farmhand plan",
      ),
    ),
  ];
  const count = grantIds.size;
  return `${count} more active ${count === 1 ? "limit" : "limits"} on this vault, from ${joinWords(owners)}.`;
}
