import { formatUnits } from "viem";
import { describePausedActivity, type VerifiedLatestReport } from "@/components/plan/catalogAdapter";
import type { StatusKind } from "@/components/ui";
import type {
  PlanEndReason,
  PlanEndStateKind,
  PlanKind,
  PlanSettingsStatus,
  SummaryPlan,
  SummaryTokenBalance,
  VaultSummaryV1,
} from "./types";

const MONTHS_UTC = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

function addCommas(intStr: string): string {
  return intStr.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function parseBigIntSafe(raw: string): bigint {
  try {
    return BigInt(raw);
  } catch {
    return 0n;
  }
}

/**
 * Formats an unsigned or signed decimal integer scaled by `scaleDecimals` to a dollar amount with `fractionDigits`
 * decimal places using exact BigInt half-up rounding. Never routes raw integers through JS Number.
 */
function formatScaledAbs(absValue: bigint, scaleDecimals: number, fractionDigits: number): string {
  const drop = scaleDecimals - fractionDigits;
  let rounded = absValue;
  if (drop > 0) {
    const divisor = 10n ** BigInt(drop);
    rounded = (absValue + divisor / 2n) / divisor;
  } else if (drop < 0) {
    rounded = absValue * 10n ** BigInt(-drop);
  }
  const factor = 10n ** BigInt(fractionDigits);
  const whole = rounded / factor;
  const frac = (rounded % factor).toString().padStart(fractionDigits, "0");
  return fractionDigits > 0 ? `$${addCommas(whole.toString())}.${frac}` : `$${addCommas(whole.toString())}`;
}

/** Formats a USD E6 integer string, e.g. `"509910000"` -> `"$509.91"`. */
export function formatUsdE6(raw: string): string {
  const n = parseBigIntSafe(raw);
  const abs = n < 0n ? -n : n;
  const formatted = formatScaledAbs(abs, 6, 2);
  return n < 0n ? `-${formatted}` : formatted;
}

/** Formats a signed USD E6 delta with explicit plus or minus sign, e.g. `"+$9.91"`, `"-$1.45"`, `"$0.00"`. */
export function formatSignedUsdE6(raw: string): string {
  const n = parseBigIntSafe(raw);
  if (n === 0n) return "$0.00";
  const abs = n < 0n ? -n : n;
  const formatted = formatScaledAbs(abs, 6, 2);
  return n > 0n ? `+${formatted}` : `-${formatted}`;
}

/** Formats gain or loss in plain neutral words: `"Up $9.91"`, `"Down $1.45"`, `"$0.00"`. */
export function formatDirectionUsdE6(raw: string): string {
  const n = parseBigIntSafe(raw);
  if (n === 0n) return "$0.00";
  const abs = n < 0n ? -n : n;
  const formatted = formatScaledAbs(abs, 6, 2);
  return n > 0n ? `Up ${formatted}` : `Down ${formatted}`;
}

/** Formats comparison vs holding in plain neutral words: `"Ahead $9.91"`, `"Trailing $1.45"`, `"Even $0.00"`. */
export function formatAheadTrailingUsdE6(raw: string): string {
  const n = parseBigIntSafe(raw);
  if (n === 0n) return "Even $0.00";
  const abs = n < 0n ? -n : n;
  const formatted = formatScaledAbs(abs, 6, 2);
  return n > 0n ? `Ahead ${formatted}` : `Trailing ${formatted}`;
}

/** Formats a USD E8 amount, e.g. `"15522000000"` -> `"$155.22"`. */
export function formatUsdE8(raw: string): string {
  const n = parseBigIntSafe(raw);
  const abs = n < 0n ? -n : n;
  const formatted = formatScaledAbs(abs, 8, 2);
  return n < 0n ? `-${formatted}` : formatted;
}

/** Formats a Chainlink price E8, keeping 4 decimals for sub-dollar tokens and 2 decimals for dollar+ tokens. */
export function formatPriceE8(raw: string): string {
  const n = parseBigIntSafe(raw);
  if (n === 0n) return "$0.00";
  const abs = n < 0n ? -n : n;
  const digits = abs < 100_000_000n ? 4 : 2;
  const formatted = formatScaledAbs(abs, 8, digits);
  return n < 0n ? `-${formatted}` : formatted;
}

/** Formats basis points as a percentage string, e.g. `"348"` -> `"+3.48%"` or `"3.48%"`. */
export function formatBpsPct(raw: string | number, signed = true): string {
  const n = typeof raw === "number" ? BigInt(Math.trunc(raw)) : parseBigIntSafe(raw);
  const abs = n < 0n ? -n : n;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, "0");
  const prefix = n < 0n ? "-" : signed && n > 0n ? "+" : "";
  return `${prefix}${whole.toString()}.${frac}%`;
}

/**
 * Formats an exact raw ERC-20 token amount in human units with grouping and clean fractional precision.
 * Stable-like tokens with <= 6 decimals always show at least 2 decimal places; higher-decimal assets preserve
 * significant digits up to `maxFractionDigits` without rounding away small balances.
 */
export function formatTokenRaw(
  raw: string,
  decimals: number,
  symbol?: string,
  maxFractionDigits = 8,
): string {
  const n = parseBigIntSafe(raw);
  const negative = n < 0n;
  const abs = negative ? -n : n;
  const full = formatUnits(abs, decimals);
  const [intPart = "0", fracPart = ""] = full.split(".");
  const groupedInt = addCommas(intPart);
  const minFrac = decimals <= 6 ? Math.min(2, decimals) : 0;
  let trimmedFrac = fracPart.slice(0, maxFractionDigits).replace(/0+$/, "");
  if (trimmedFrac.length < minFrac) {
    trimmedFrac = trimmedFrac.padEnd(minFrac, "0");
  }
  const numText = trimmedFrac.length > 0 ? `${groupedInt}.${trimmedFrac}` : groupedInt;
  const signedText = negative && abs > 0n ? `-${numText}` : numText;
  return symbol ? `${signedText} ${symbol}` : signedText;
}

/** Formats a signed raw token delta with explicit plus or minus sign. */
export function formatSignedTokenRaw(raw: string, decimals: number, symbol?: string): string {
  const n = parseBigIntSafe(raw);
  if (n === 0n) return formatTokenRaw("0", decimals, symbol);
  const base = formatTokenRaw((n < 0n ? -n : n).toString(), decimals, symbol);
  return n > 0n ? `+${base}` : `-${base}`;
}

/**
 * Computes effective price E8 = stableRaw * 10^(8 + assetDecimals) / (assetRaw * 10^stableDecimals)
 * purely in BigInt so fill tables never lose precision.
 */
export function computeEffectivePriceE8(
  stableRaw: string,
  stableDecimals: number,
  assetRaw: string,
  assetDecimals: number,
): string | null {
  const s = parseBigIntSafe(stableRaw);
  const a = parseBigIntSafe(assetRaw);
  if (s <= 0n || a <= 0n) return null;
  const num = s * 10n ** BigInt(8 + assetDecimals);
  const den = a * 10n ** BigInt(stableDecimals);
  return (num / den).toString();
}

function pad2(value: number): string {
  return value.toString().padStart(2, "0");
}

/** Deterministic UTC date such as `"Dec 04"`. */
export function formatUtcShortDate(unixSeconds: string | number): string {
  const sec = typeof unixSeconds === "number" ? unixSeconds : Number(unixSeconds);
  if (!Number.isFinite(sec)) return String(unixSeconds);
  const d = new Date(sec * 1000);
  if (Number.isNaN(d.getTime())) return String(unixSeconds);
  return `${MONTHS_UTC[d.getUTCMonth()]} ${pad2(d.getUTCDate())}`;
}

/** Deterministic UTC date with year such as `"Dec 04, 2026"`. */
export function formatUtcDate(unixSeconds: string | number): string {
  const sec = typeof unixSeconds === "number" ? unixSeconds : Number(unixSeconds);
  if (!Number.isFinite(sec)) return String(unixSeconds);
  const d = new Date(sec * 1000);
  if (Number.isNaN(d.getTime())) return String(unixSeconds);
  return `${MONTHS_UTC[d.getUTCMonth()]} ${pad2(d.getUTCDate())}, ${d.getUTCFullYear()}`;
}

/** Deterministic UTC time such as `"11:30 UTC"`. */
export function formatUtcTime(unixSeconds: string | number): string {
  const sec = typeof unixSeconds === "number" ? unixSeconds : Number(unixSeconds);
  if (!Number.isFinite(sec)) return String(unixSeconds);
  const d = new Date(sec * 1000);
  if (Number.isNaN(d.getTime())) return String(unixSeconds);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())} UTC`;
}

/** Deterministic UTC timestamp such as `"Dec 04, 2026 11:30 UTC"`. */
export function formatUtcDateTime(unixSeconds: string | number): string {
  const sec = typeof unixSeconds === "number" ? unixSeconds : Number(unixSeconds);
  if (!Number.isFinite(sec)) return String(unixSeconds);
  const d = new Date(sec * 1000);
  if (Number.isNaN(d.getTime())) return String(unixSeconds);
  return `${MONTHS_UTC[d.getUTCMonth()]} ${pad2(d.getUTCDate())}, ${d.getUTCFullYear()} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())} UTC`;
}

/** Compact table UTC stamp such as `"Dec 04 11:30"`. */
export function formatUtcCompact(unixSeconds: string | number): string {
  const sec = typeof unixSeconds === "number" ? unixSeconds : Number(unixSeconds);
  if (!Number.isFinite(sec)) return String(unixSeconds);
  const d = new Date(sec * 1000);
  if (Number.isNaN(d.getTime())) return String(unixSeconds);
  return `${MONTHS_UTC[d.getUTCMonth()]} ${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

/** Pure relative age computed against `referenceUnixSeconds` (never `Date.now()`). */
export function formatAgeRelative(unixSeconds: string | number, referenceUnixSeconds: string | number): string {
  const target = typeof unixSeconds === "number" ? unixSeconds : Number(unixSeconds);
  const ref = typeof referenceUnixSeconds === "number" ? referenceUnixSeconds : Number(referenceUnixSeconds);
  if (!Number.isFinite(target) || !Number.isFinite(ref)) return "";
  const delta = ref - target;
  if (delta <= 0) return "just now";
  if (delta < 60) return `${delta}s ago`;
  if (delta < 3600) return `${Math.round(delta / 60)} min ago`;
  if (delta < 86_400) return `${Math.round(delta / 3600)}h ago`;
  return `${Math.round(delta / 86_400)}d ago`;
}

export function formatFarmhandName(
  farmhand: string | null,
  kind?: PlanKind,
  settingsStatus?: PlanSettingsStatus | null,
): string {
  if (kind === "byo") return "Your own agent";
  if (kind === "hosted") {
    if (settingsStatus === "missing" || settingsStatus === "invalid" || farmhand === null) {
      return "Hosted plan";
    }
  } else if (farmhand === null) {
    return "Your own agent";
  }
  if (farmhand === "trench-digger") return "Trench Digger";
  if (farmhand === "weathervane") return "Weathervane";
  if (farmhand === "blue-chip") return "Blue Chip";
  return farmhand
    .split("-")
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : ""))
    .join(" ");
}

export function formatChainNote(code: string | null): string | null {
  if (!code) return null;
  if (code === "chain-no-trading") {
    return "Farmhands can't trade on this network yet. Your vault still holds your tokens.";
  }
  return `Network notice: ${code}`;
}

export function formatPartialPricingReason(code: string): string {
  if (code === "price-missing") return "A held or deposited token has no Chainlink price feed yet.";
  if (code === "price-stale") return "A Chainlink price feed is stale, so that token is excluded from live USD totals.";
  if (code === "balance-replay-mismatch") return "Replayed transfer totals differ from the current on-chain token balance.";
  return `Pricing note: ${code}`;
}

export function formatEndReasonLabel(reason: PlanEndReason | "replaced"): string {
  switch (reason) {
    case "took-profit":
      return "Took profit";
    case "budget-used":
      return "Budget used up";
    case "ended-on-date":
      return "End date reached";
    case "stopped":
      return "Stopped";
    case "replaced":
      return "Replaced by a new plan";
  }
}

export function deriveEndStateKind(plan: SummaryPlan | null): PlanEndStateKind | null {
  if (!plan) return null;
  if (plan.state === "finished" && plan.endReason) return plan.endReason;
  if (plan.state === "parked") return "parked";
  if (plan.state === "running" && plan.activity === "sell-only") return "sell-only";
  if (plan.state === "running" && plan.activity === "no-cash") return "no-cash";
  return null;
}

/**
 * Header status badge for a vault summary. `options.latest` is the browser-verified latest report with
 * its signed vault and grant; it only adds the cooldown "Next buy after" detail when bound to this vault
 * and plan.latest.grantId and still ahead of `options.nowSeconds`.
 */
export function describeSummaryStatus(
  summary: VaultSummaryV1,
  options?: { latest?: VerifiedLatestReport | null; nowSeconds?: string | number | bigint | null },
): { label: string; kind: StatusKind; detail?: string } {
  if (summary.chainNote === "chain-no-trading") {
    return { label: "Can't trade on this network", kind: "warning" };
  }
  const plan = summary.plan;
  if (!plan) return { label: "No active plan", kind: "neutral" };
  if (plan.kind === "hosted" && plan.settingsStatus === "missing") {
    return { label: "Hosted plan · Settings missing", kind: "warning" };
  }
  if (plan.kind === "hosted" && plan.settingsStatus === "invalid") {
    return { label: "Hosted plan · Settings invalid", kind: "danger" };
  }
  const name = formatFarmhandName(plan.farmhand, plan.kind, plan.settingsStatus);
  if (plan.state === "starting") return { label: `${name} · Waiting for first check`, kind: "info" };
  if (plan.state === "parked") return { label: `${name} · Paused at loss stop`, kind: "danger" };
  if (plan.state === "finished") {
    if (plan.endReason === "took-profit") return { label: "Finished · Took profit", kind: "success" };
    if (plan.endReason === "budget-used") return { label: "Finished · Budget used up", kind: "warning" };
    if (plan.endReason === "ended-on-date") return { label: "Finished · End date reached", kind: "warning" };
    return { label: `${name} · Stopped`, kind: "danger" };
  }
  if (plan.activity === "sell-only") return { label: `${name} · Buying stopped`, kind: "warning" };
  if (plan.activity === "no-cash") return { label: `${name} · Out of cash`, kind: "warning" };
  if (plan.activity === "paused") {
    const paused = describePausedActivity(plan.latest?.reasonCode, {
      latest: options?.latest ?? null,
      planGrantId: plan.latest?.grantId ?? null,
      vault: summary.vault,
      nowSeconds: options?.nowSeconds ?? null,
    });
    return {
      label: `${name} · ${paused.label}`,
      kind: paused.kind,
      ...(paused.detail ? { detail: paused.detail } : {}),
    };
  }
  if (plan.activity === "holding") return { label: `${name} · Holding position`, kind: "info" };
  if (plan.activity === "buying") return { label: `${name} · Buying`, kind: "success" };
  if (plan.activity === "selling") return { label: `${name} · Selling`, kind: "info" };
  return { label: `${name} · Watching`, kind: "success" };
}

export function describeHeldBalances(tokens: readonly SummaryTokenBalance[]): string {
  const held = tokens
    .filter((token) => parseBigIntSafe(token.balanceNowRaw) > 0n)
    .map((token) => formatTokenRaw(token.balanceNowRaw, token.decimals, token.symbol));
  if (held.length === 0) return "no tokens";
  if (held.length === 1) return held[0];
  return held.join(" and ");
}

export function findPrimaryNonStableToken(summary: VaultSummaryV1): SummaryTokenBalance | undefined {
  const planAssetAddr = summary.plan?.assets[0]?.asset.address.toLowerCase();
  if (planAssetAddr) {
    const match = summary.money.byToken.find((t) => t.token.toLowerCase() === planAssetAddr);
    if (match) return match;
  }
  return summary.money.byToken.find((t) => !/^t?usdc$/i.test(t.symbol) && parseBigIntSafe(t.balanceNowRaw) > 0n);
}

export function findPrimaryStableToken(summary: VaultSummaryV1): SummaryTokenBalance | undefined {
  const planStableAddr = summary.plan?.assets[0]?.stable.address.toLowerCase();
  if (planStableAddr) {
    const match = summary.money.byToken.find((t) => t.token.toLowerCase() === planStableAddr);
    if (match) return match;
  }
  return summary.money.byToken.find((t) => /^t?usdc$/i.test(t.symbol));
}

export function formatExplorerTxUrl(explorerBaseUrl: string | undefined, txHash: string): string | undefined {
  if (!explorerBaseUrl) return undefined;
  return `${explorerBaseUrl.replace(/\/$/, "")}/tx/${txHash}`;
}

export function formatExplorerAddressUrl(explorerBaseUrl: string | undefined, address: string): string | undefined {
  if (!explorerBaseUrl) return undefined;
  return `${explorerBaseUrl.replace(/\/$/, "")}/address/${address}`;
}
