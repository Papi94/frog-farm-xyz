import { DEFAULT_SPREAD_BPS } from "@/config/chains";
import type { GrantView } from "./chainReads";
import type { TokenConfigInput } from "./vaultCalls";

export interface EligibilityResult {
  eligible: boolean;
  reasons: string[];
}

/**
 * Default Farmhands act only on grants whose tokens are both whitelisted, oracle-checked, and at or below the
 * recommended spread. The orchestrator enforces this too; the UI shows it so owners know before signing.
 */
export function defaultFarmhandEligibility(
  tokens: { label: string; config: Pick<TokenConfigInput, "allowed" | "oracleCheckDisabled" | "maxSpreadBps"> | undefined }[],
): EligibilityResult {
  const reasons: string[] = [];
  for (const { label, config } of tokens) {
    if (!config || !config.allowed) {
      reasons.push(`${label} is not whitelisted.`);
      continue;
    }
    if (config.oracleCheckDisabled) reasons.push(`${label} has the oracle check disabled.`);
    if (config.maxSpreadBps > DEFAULT_SPREAD_BPS) {
      reasons.push(`${label} spread ${config.maxSpreadBps} bps is above the ${DEFAULT_SPREAD_BPS} bps default.`);
    }
  }
  return { eligible: reasons.length === 0, reasons };
}

/**
 * Display status of a grant, matching FrogVault.execute: revoked grants never execute, and a grant expires once the
 * block time is past its expiry (execution at exactly `expiry` is still allowed).
 */
export function grantStatus(g: { revoked: boolean; expiry: bigint }, nowSeconds: bigint): "active" | "revoked" | "expired" {
  if (g.revoked) return "revoked";
  if (nowSeconds > g.expiry) return "expired";
  return "active";
}

/**
 * Live-permit predicate for the one-hosted-Farmhand guard and Stop flow: `!revoked && expiry > now`.
 * Rate-limited (`remaining === 0n`), spent (`spent >= totalBudget`), and adapter-disabled permits still
 * count as live so a second hosted Farmhand cannot stack and Stop revokes every live hosted grant.
 */
export function isLivePermit(g: { revoked: boolean; expiry: bigint }, nowSeconds: bigint): boolean {
  return !g.revoked && g.expiry > nowSeconds;
}

/** Revoked grant counters remain on-chain as history and confer no spending or execution authority. */
export function grantAuthority(grant: Pick<GrantView, "revoked" | "spent" | "totalBudget" | "remaining" | "windowResetsAt">) {
  return {
    historical: grant.revoked,
    spent: grant.spent,
    remainingBudget: !grant.revoked && grant.totalBudget > grant.spent ? grant.totalBudget - grant.spent : 0n,
    remainingExecutions: grant.revoked ? 0n : grant.remaining,
    windowResetsAt: grant.revoked ? 0n : grant.windowResetsAt,
  };
}

function issuedGrantRange(nextGrantId: bigint): string | undefined {
  const last = nextGrantId - 1n;
  if (last < 1n) return undefined;
  return last === 1n ? "id 1" : `ids 1–${last}`;
}

/** Summarizes issued grant IDs from the on-chain next-id counter, including an empty vault. */
export function formatIssuedGrants(nextGrantId: bigint): string {
  const range = issuedGrantRange(nextGrantId);
  return range ? `${nextGrantId - 1n} (${range})` : "0";
}

export const permitRevocationCopy = {
  title: "Revoke this permit",
  confirmation: "Revocation permanently ends this permit and blocks every later trade under it.",
} as const;

/** Parses a grant id typed by the owner: a positive whole number below the vault's nextGrantId. */
export function parseGrantId(text: string, nextGrantId: bigint): { id?: bigint; error?: string } {
  const trimmed = text.trim().replace(/^#/, "");
  if (!/^\d+$/.test(trimmed)) return { error: "Enter a grant id such as 7." };
  const id = BigInt(trimmed);
  if (id < 1n) return { error: "Grant ids start at 1." };
  if (id >= nextGrantId) {
    const range = issuedGrantRange(nextGrantId);
    return { error: range ? `This vault has issued ${range} so far.` : "This vault has not issued any grants." };
  }
  return { id };
}
