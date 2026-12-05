import type { StatusKind } from "@/components/ui";
import type { AdapterCheckStatus, AdapterTier } from "@/lib/adapterChecks";
import type { AdapterRiskInputs } from "@/lib/byo/adapterProposal";
import { shortAddress } from "@/lib/format";
import { formatUnits } from "viem";

function cleanAmount(raw: bigint, decimals: number, symbol: string): string {
  const formatted = formatUnits(raw, decimals);
  return `${formatted.includes(".") ? formatted.replace(/\.?0+$/, "") : formatted} ${symbol}`;
}

export const ADAPTER_KIND_LABEL = "New way to trade";

export function adapterHeadline(purpose: string): string {
  const trimmed = purpose.replace(/[.\s]+$/, "");
  return `Your agent wants to add a new way to trade: ${trimmed}.`;
}

export function adapterTierDisplay(tier: AdapterTier): { label: string; kind: StatusKind } {
  switch (tier) {
    case "reviewed":
      return { label: "Reviewed by Frog Farm", kind: "success" };
    case "checks-passed":
      return { label: "Not reviewed · checks passed", kind: "warning" };
    case "incomplete":
      return { label: "Checks not finished", kind: "neutral" };
    case "blocked":
      return { label: "Blocked", kind: "danger" };
  }
}

export function adapterTierNotice(tier: AdapterTier): { kind: "info" | "warning" | "danger"; text: string } {
  switch (tier) {
    case "reviewed":
      return { kind: "info", text: "Frog Farm reviewed this adapter. Your browser still ran the checks below." };
    case "checks-passed":
      return { kind: "warning", text: "Frog Farm has not reviewed this adapter. It passed every check your browser ran." };
    case "incomplete":
      return { kind: "warning", text: "Some checks could not finish. Try again before you add this adapter." };
    case "blocked":
      return { kind: "danger", text: "Frog Farm won't add this adapter. A check below failed." };
  }
}

export function checkStatusDisplay(status: AdapterCheckStatus): { label: string; kind: StatusKind; symbol: "ok" | "danger" | "neutral" } {
  switch (status) {
    case "pass":
      return { label: "Pass", kind: "success", symbol: "ok" };
    case "fail":
      return { label: "Fail", kind: "danger", symbol: "danger" };
    case "not-run":
      return { label: "Not run", kind: "neutral", symbol: "neutral" };
  }
}

function percent(bps: number): string {
  return (bps / 100).toFixed(2).replace(/\.?0+$/, "");
}

/** Widest spread across the proposed pairs whose price check is on, in basis points. */
export function widestSpreadBps(risk: AdapterRiskInputs): number | undefined {
  const spreads = risk.pairs.flatMap((pair) => (pair.spreadBps === undefined ? [] : [pair.spreadBps]));
  return spreads.length ? Math.max(...spreads) : undefined;
}

/**
 * The risk line in numbers, from the vault's own settings. The spread is the most the adapter can keep below the
 * Chainlink price on each trade; the budget left on grants that name the adapter caps the volume.
 */
export function adapterRiskLine(risk: AdapterRiskInputs): string {
  const spread = widestSpreadBps(risk);
  const budget = risk.budgets.filter((b) => b.remaining > 0n)
    .map((b) => cleanAmount(b.remaining, b.decimals, b.symbol))
    .join(" and ");
  if (spread === undefined) {
    return "Its price limit and budget come with the permission you sign next. It can never withdraw.";
  }
  const keep = `It can keep up to about ${percent(spread)}% of every trade`;
  if (risk.grantCount === 0 || !budget) {
    return `${keep}. Its limits come with the permission you sign next. It can never withdraw.`;
  }
  return `${keep}, at most ${budget} in total. It can never withdraw.`;
}

/** Pairs whose price check is off have no oracle floor, so the line above does not bound them. */
export function uncheckedPairs(risk: AdapterRiskInputs): string[] {
  return risk.pairs.filter((pair) => pair.priceCheck === "off").map((pair) => `${pair.inSymbol} to ${pair.outSymbol}`);
}

/** The adapter's short address, as typed by the owner to confirm an unreviewed adapter. */
export function adapterConfirmPhrase(adapter: string): string {
  return shortAddress(adapter.toLowerCase());
}

/** Accepts the short address with an ellipsis or three dots, in any letter case, ignoring spaces. */
export function adapterConfirmMatches(adapter: string, typed: string): boolean {
  const normalize = (value: string) => value.toLowerCase().replace(/\s+/g, "").replace(/\.\.\./g, "…");
  return typed.trim() !== "" && normalize(typed) === normalize(adapterConfirmPhrase(adapter));
}
