import { readGrantAuthority } from "./vaultSafety";
import { isAddressEqual, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { frogVaultAbi } from "@/abi";
import type { ChainConfig } from "@/config/chains";
import type { GrantView, VaultState } from "./chainReads";
import { grantStatus } from "./policy";
import { encodeSingleHop, encodeTokenPair, encodeV4PoolKey, routeHash, V3_FEE_TIERS } from "./route";
import { amountText, type TokenMeta } from "./tokens";
import { encodeRevoke, type TokenConfigInput, type VaultCall } from "./vaultCalls";

export interface ReplacementSnapshot {
  grant: GrantView;
  owner: Address;
  input: TokenConfigInput | undefined;
  output: TokenConfigInput | undefined;
  adapterEnabled: boolean;
  nextGrantId: bigint;
  nowSeconds: bigint;
}

export function remainingPermitBudget(grant: Pick<GrantView, "spent" | "totalBudget">): bigint {
  return grant.spent < grant.totalBudget ? grant.totalBudget - grant.spent : 0n;
}

export function keepSamePermitTotal(grant: Pick<GrantView, "spent" | "totalBudget">, cap: bigint) {
  const totalBudget = remainingPermitBudget(grant);
  return { totalBudget, maxAmountPerTrade: cap < totalBudget ? cap : totalBudget };
}

export function orderedGrantIds(ids: readonly bigint[]): bigint[] {
  return [...new Set(ids)].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
}

export function replacementRevokeCall(ids: readonly bigint[]): VaultCall {
  if (!ids.length || ids.some((id) => id <= 0n)) throw new Error("Choose at least one existing grant.");
  return { functionName: "revoke", data: encodeRevoke(orderedGrantIds(ids)) };
}

export function replacementBudgetText(original: Pick<GrantView, "id" | "spent">, newBudget: bigint, token: TokenMeta): string {
  return `This creates a new grant. Its spend and trade counters start at zero. The Farmhand can spend up to ${amountText(newBudget, token)} more, on top of the ${amountText(original.spent, token)} already spent under grant #${original.id}.`;
}

export function replacementSnapshot(state: VaultState, grant: GrantView): ReplacementSnapshot {
  const token = (address: Address) => state.tokens.find((item) => isAddressEqual(item.address, address))?.config;
  return {
    grant,
    owner: state.owner,
    input: token(grant.tokenIn),
    output: token(grant.tokenOut),
    adapterEnabled: state.adapters.some(({ address, enabled }) => enabled && isAddressEqual(address, grant.adapter)),
    nextGrantId: state.nextGrantId,
    nowSeconds: state.nowSeconds,
  };
}

/** Use one block for usage, token settings and the predicted new grant ID. */
export async function fetchReplacementSnapshot(
  client: PublicClient,
  vault: Address,
  original: GrantView,
): Promise<ReplacementSnapshot & { blockNumber: bigint }> {
  const { timestamp, number } = await client.getBlock({ blockTag: "latest" });
  const contract = { address: vault, abi: frogVaultAbi, blockNumber: number } as const;
  const [grant, [remaining, windowResetsAt], input, output, adapterEnabled, owner, nextGrantId] = await Promise.all([
    readGrantAuthority(client, vault, original.id, number ?? undefined),
    client.readContract({ ...contract, functionName: "executionsRemaining", args: [original.id] }),
    client.readContract({ ...contract, functionName: "getToken", args: [original.tokenIn] }),
    client.readContract({ ...contract, functionName: "getToken", args: [original.tokenOut] }),
    client.readContract({ ...contract, functionName: "isAdapterEnabled", args: [original.adapter] }),
    client.readContract({ ...contract, functionName: "owner" }),
    client.readContract({ ...contract, functionName: "nextGrantId" }),
  ]);
  return {
    grant: { id: original.id, ...grant, remaining, windowResetsAt },
    owner,
    input,
    output,
    adapterEnabled,
    nextGrantId,
    nowSeconds: timestamp,
    blockNumber: number,
  };
}

function sameProtection(before: TokenConfigInput | undefined, after: TokenConfigInput | undefined): boolean {
  if (!before || !after) return before === after;
  return before.allowed === after.allowed && before.oracleCheckDisabled === after.oracleCheckDisabled &&
    isAddressEqual(before.feed, after.feed) && before.maxSpreadBps === after.maxSpreadBps && before.maxStaleness === after.maxStaleness;
}

/** Detect changes to what the owner saw. The block timestamp itself need not remain the same. */
export function replacementReviewError(
  before: ReplacementSnapshot,
  after: ReplacementSnapshot,
  checkNextId: boolean,
): string | undefined {
  const original = before.grant;
  const current = after.grant;
  if (isAddressEqual(current.operator, zeroAddress) || grantStatus(current, after.nowSeconds) !== "active") {
    return "The original grant is no longer active.";
  }
  if (!isAddressEqual(before.owner, after.owner)) return "The vault owner changed. Reopen Change limits.";
  if (
    original.id !== current.id ||
    !(["operator", "adapter", "tokenIn", "tokenOut"] as const).every((key) => isAddressEqual(original[key], current[key])) ||
    !(["maxAmountPerTrade", "totalBudget", "expiry", "maxExecutionsPerWindow", "windowSeconds"] as const)
      .every((key) => original[key] === current[key])
  ) return "The original grant changed. Reopen Change limits.";
  if (original.spent !== current.spent || original.remaining !== current.remaining || original.windowResetsAt !== current.windowResetsAt) {
    return "Grant usage or the rate window changed. Reopen Change limits to use the latest figures.";
  }
  if (
    before.adapterEnabled !== after.adapterEnabled ||
    !sameProtection(before.input, after.input) ||
    !sameProtection(before.output, after.output)
  ) return "Token coverage, price protection or adapter status changed. Reopen Change limits.";
  if (checkNextId && before.nextGrantId !== after.nextGrantId) return "The next grant ID changed. Rebuild the preview.";
}

export function parseReplacementExpiry(utc: string): bigint | undefined {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?$/.test(utc)) return;
  const milliseconds = Date.parse(`${utc}Z`);
  if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString().slice(0, utc.length) !== utc) return;
  return BigInt(milliseconds / 1000);
}

/** Publish a route description only when known bytes reproduce an original route hash. */
export function matchingReplacementRoutes(grant: GrantView, hashes: readonly Hex[], config: ChainConfig): Map<string, Hex> {
  const { tokenIn, tokenOut } = grant;
  const fees = new Set<number>([...V3_FEE_TIERS, ...(config.uniswapV3?.pools.map((pool) => pool.fee) ?? [])]);
  const candidates = [
    ...[...fees].map((fee) => encodeSingleHop(tokenIn, fee, tokenOut)),
    encodeTokenPair(tokenIn, tokenOut),
    ...(config.uniswapV4?.pools.map(({ key }) => encodeV4PoolKey(key)) ?? []),
  ];
  const expected = new Set<string>(hashes.map((hash) => hash.toLowerCase()));
  const matched = new Map<string, Hex>();
  for (const bytes of candidates) {
    const hash = routeHash(bytes).toLowerCase();
    if (expected.has(hash)) matched.set(hash, bytes);
  }
  return matched;
}
