import type { Address } from "viem";
import type { GrantView, VaultState } from "./chainReads";
import { grantStatus } from "./policy";

export type FieldStatus = "active" | "unassigned" | "revoked" | "expired" | "paused";

export const FIELD_STATUS: Record<FieldStatus, { label: string; kind: "success" | "neutral" | "danger" | "warning" }> = {
  active: { label: "Active", kind: "success" },
  unassigned: { label: "No Farmhand", kind: "neutral" },
  revoked: { label: "Revoked", kind: "danger" },
  expired: { label: "Expired grant", kind: "warning" },
  paused: { label: "Adapter off", kind: "warning" },
};

/**
 * One label per field, matching FrogVault.execute: active when some grant is unrevoked and unexpired and its adapter is
 * enabled; "paused" when active grants exist but every one of their adapters is disabled; otherwise the reason no grant
 * can execute.
 */
export function fieldStatus(state: Pick<VaultState, "grants" | "adapters" | "nowSeconds">): FieldStatus {
  if (state.grants.length === 0) return "unassigned";
  const active = state.grants.filter((g) => grantStatus(g, state.nowSeconds) === "active");
  if (active.length > 0) {
    const enabled = (a: Address) => state.adapters.some((x) => x.enabled && x.address.toLowerCase() === a.toLowerCase());
    return active.some((g) => enabled(g.adapter)) ? "active" : "paused";
  }
  return state.grants.some((g) => !g.revoked) ? "expired" : "revoked";
}

export function activeGrants(state: Pick<VaultState, "grants" | "nowSeconds">): GrantView[] {
  return state.grants.filter((g) => grantStatus(g, state.nowSeconds) === "active");
}

export function fieldSceneStatus(state: Pick<VaultState, "grants" | "adapters" | "nowSeconds">): FieldStatus | "rate-limited" {
  const status = fieldStatus(state);
  if (status !== "active") return status;
  const enabledGrants = activeGrants(state).filter((g) =>
    state.adapters.some((a) => a.enabled && a.address.toLowerCase() === g.adapter.toLowerCase()),
  );
  return enabledGrants.every((g) => g.remaining === 0n && g.windowResetsAt > state.nowSeconds) ? "rate-limited" : "active";
}

/** Small farms keep their plot positions. Larger farms show the active fields first, with stable ties. */
export function mapPlotIndices(states: readonly (Pick<VaultState, "grants" | "adapters" | "nowSeconds"> | undefined)[]): number[] {
  const indices = states.map((_, index) => index);
  if (indices.length <= 4) return indices;
  const active = (index: number) => {
    const state = states[index];
    return state !== undefined && fieldStatus(state) === "active";
  };
  return indices.sort((a, b) => Number(active(b)) - Number(active(a))).slice(0, 4);
}

/** Lead with the grant whose usage matters now. Keep every loaded grant accessible. */
export function inspectorPermits(state: Pick<VaultState, "grants" | "nowSeconds">): GrantView[] {
  const rank = (grant: GrantView) => grantStatus(grant, state.nowSeconds) !== "active"
    ? 2 : grant.windowResetsAt > state.nowSeconds ? 0 : 1;
  return [...state.grants].sort((a, b) => rank(a) - rank(b));
}

/** Sum of known balances, or undefined when every balance is unknown or unpriced. */
export function totalUsd(state: Pick<VaultState, "tokens" | "nativeBalance">): { value?: number; partial: boolean } {
  let value: number | undefined;
  let partial = state.nativeBalance !== undefined && state.nativeBalance > 0n;
  let hasZeroBalance = state.nativeBalance === 0n;
  for (const t of state.tokens) {
    if (t.balance === 0n) {
      hasZeroBalance = true;
      continue;
    }
    if (t.balance === undefined || t.usdValue === undefined) partial = true;
    else value = (value ?? 0) + t.usdValue;
  }
  return { value: value ?? (hasZeroBalance && !partial ? 0 : undefined), partial };
}

export function formatUsd(value: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(value);
}
