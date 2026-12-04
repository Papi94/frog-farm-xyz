import { DEFAULT_SPREAD_BPS } from "@/config/chains";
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

/** Parses a grant id typed by the owner: a positive whole number below the vault's nextGrantId. */
export function parseGrantId(text: string, nextGrantId: bigint): { id?: bigint; error?: string } {
  const trimmed = text.trim().replace(/^#/, "");
  if (!/^\d+$/.test(trimmed)) return { error: "Enter a grant id such as 7." };
  const id = BigInt(trimmed);
  if (id < 1n) return { error: "Grant ids start at 1." };
  if (nextGrantId <= 1n) return { error: "This vault has not issued any permits yet." };
  if (id >= nextGrantId) return { error: `This vault has issued grants 1–${nextGrantId - 1n} so far.` };
  return { id };
}
