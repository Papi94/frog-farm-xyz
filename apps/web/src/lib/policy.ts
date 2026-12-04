import { DEFAULT_SPREAD_BPS } from "@/config/chains";
import { DEFAULT_MAX_SLIPPAGE_BPS } from "@/farmhands/settings/validation";
import type { GrantView } from "./chainReads";
import {
  classifyCheckOff, isMainnet, ORACLE_CHECK_REQUIRED_TEXT, priceCheckOffLine, UNBOUNDED_PRICE_MAINNET_TEXT,
  UNBOUNDED_PRICE_TESTNET_TEXT, type GuardProfile,
} from "./priceCheck";
import type { TokenConfigInput } from "./vaultCalls";

export interface EligibilityResult {
  eligible: boolean;
  reasons: string[];
  /** Informational lines that do not block, such as a token whose price check is off. */
  notes: string[];
  /**
   * How a price-check-off grant is bounded, when a token's check is off and the route was given: guard-twap (an
   * oracle-optional guarded adapter), unbounded-price (a plain adapter: not eligible on mainnet, a warning note on
   * testnets), or oracle-check-required (a production-profile guard refuses the swap: not eligible on any chain).
   */
  checkOff?: "guard-twap" | "unbounded-price" | "oracle-check-required";
}

/** The grant's route: its chain, its adapter, and the chain's guarded adapters with their profiles. */
export type EligibilityRoute = { chainId: number; adapter?: string; guardedAdapters: readonly GuardProfile[] };

/**
 * Default Farmhands act on grants whose tokens are whitelisted. A token with the vault's price check on must be at or
 * below the recommended spread. A token with the check off has no oracle floor; the Farmhand bounds each trade by a
 * fresh venue quote less the owner's slippage limit. With the grant's route given, the same price-bound rule as the
 * hire flow and the runner applies: through an oracle-optional guarded adapter it is eligible with the slippage note;
 * through a plain adapter it is not eligible on mainnet (unbounded-price) and eligible with a plain warning on
 * testnets; through a production-profile guard it is not eligible (oracle-check-required). Without a route only the
 * slippage note is given. The orchestrator enforces the same rules; the UI shows them so owners know before signing.
 */
export function defaultFarmhandEligibility(
  tokens: { label: string; config: Pick<TokenConfigInput, "allowed" | "oracleCheckDisabled" | "maxSpreadBps"> | undefined }[],
  maxSlippageBps: number = DEFAULT_MAX_SLIPPAGE_BPS,
  route?: EligibilityRoute,
): EligibilityResult {
  const reasons: string[] = [];
  const notes: string[] = [];
  let checkOff = false;
  for (const { label, config } of tokens) {
    if (!config || !config.allowed) {
      reasons.push(`${label} is not whitelisted.`);
      continue;
    }
    if (config.oracleCheckDisabled) {
      checkOff = true;
      notes.push(priceCheckOffLine(label, maxSlippageBps));
      continue;
    }
    if (config.maxSpreadBps > DEFAULT_SPREAD_BPS) {
      reasons.push(`${label} spread ${config.maxSpreadBps} bps is above the ${DEFAULT_SPREAD_BPS} bps default.`);
    }
  }
  if (!checkOff || !route) return { eligible: reasons.length === 0, reasons, notes };
  const kind = classifyCheckOff(route.adapter, route.guardedAdapters);
  if (kind === "oracle-check-required") reasons.push(ORACLE_CHECK_REQUIRED_TEXT);
  else if (kind === "unbounded-price" && isMainnet(route.chainId)) reasons.push(UNBOUNDED_PRICE_MAINNET_TEXT);
  else if (kind === "unbounded-price") notes.push(UNBOUNDED_PRICE_TESTNET_TEXT);
  return { eligible: reasons.length === 0, reasons, notes, checkOff: kind };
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
