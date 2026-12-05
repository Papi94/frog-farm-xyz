import {
  BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, RawContractError, decodeFunctionData,
  isAddressEqual, zeroAddress, type Address, type Hex, type PublicClient,
} from "viem";
import { frogVaultAbi } from "@/abi";
import { renderPlanCatalogLine } from "./reports/catalog";
import { withRouteDeadline } from "./routeAvailability";
import type { TokenConfigInput } from "./vaultCalls";

type Reader = Pick<PublicClient, "readContract">;

export function isMissingVaultSelector(error: unknown): boolean {
  if (!(error instanceof BaseError)) return false;
  const reverted = error.walk((cause) => cause instanceof ContractFunctionRevertedError);
  if (reverted instanceof ContractFunctionRevertedError && (reverted.raw === "0x" ||
      (reverted.raw === undefined && reverted.reason === "execution reverted"))) return true;
  const raw = error.walk((cause) => cause instanceof RawContractError);
  if (raw instanceof RawContractError) {
    return raw.data === "0x" || (raw.data === undefined && /^execution reverted\.?$/i.test(raw.shortMessage));
  }
  return error.walk((cause) => cause instanceof ContractFunctionZeroDataError) instanceof ContractFunctionZeroDataError;
}

/** Undefined means the old ABI. A transport failure or nonempty revert must never look like an old vault. */
export async function readVaultSafety(client: Reader, vault: Address, blockNumber?: bigint): Promise<boolean | undefined> {
  try {
    return await client.readContract({ address: vault, abi: frogVaultAbi, functionName: "requireOracle", blockNumber });
  } catch (error) {
    if (!isMissingVaultSelector(error)) throw error;
    return undefined;
  }
}

export async function readGrantInvalidated(client: Reader, vault: Address, id: bigint, blockNumber?: bigint): Promise<boolean> {
  try {
    return await client.readContract({ address: vault, abi: frogVaultAbi, functionName: "grantInvalidated", args: [id], blockNumber }) === true;
  } catch (error) {
    if (!isMissingVaultSelector(error)) throw error;
    return false;
  }
}

export function canOfferOracleOptOut(requireOracle: boolean | undefined): boolean {
  return requireOracle !== true;
}

export async function readGrantAuthority(client: Reader, vault: Address, id: bigint, blockNumber?: bigint) {
  const contract = { address: vault, abi: frogVaultAbi, blockNumber } as const;
  const grant = await client.readContract({ ...contract, functionName: "getGrant", args: [id] });
  const invalidated = !grant.revoked && !isAddressEqual(grant.operator, zeroAddress)
    ? await readGrantInvalidated(client, vault, id, blockNumber)
    : false;
  return { ...grant, revoked: grant.revoked || invalidated, invalidated };
}

/** Matches FrogVault._weakens, including ordered duplicate token settings. */
export function weakensProtection(previous: TokenConfigInput, next: TokenConfigInput): boolean {
  if (!previous.allowed) return false;
  if (!next.allowed) return true;
  if (previous.oracleCheckDisabled) return false;
  if (next.oracleCheckDisabled) return true;
  return !isAddressEqual(previous.feed, next.feed) ||
    next.maxSpreadBps > previous.maxSpreadBps || next.maxStaleness > previous.maxStaleness;
}

export const GRANT_INVALIDATED_TEXT = renderPlanCatalogLine("grant-invalidated");

export const TOKEN_PROTECTION_REVIEW_TEXT = {
  "grants-will-be-invalidated": renderPlanCatalogLine("plan-grants-will-be-invalidated"),
  "grant-invalidation-review-unavailable": renderPlanCatalogLine("plan-grant-invalidation-review-unavailable"),
  "oracle-check-required": renderPlanCatalogLine("plan-oracle-check-required"),
} as const;

type ReviewedGrant = { id: bigint; tokenIn: Address; tokenOut: Address; revoked: boolean };
export type TokenProtectionReview =
  | { code: "no-impact" }
  | { code: "grant-invalidation-review-unavailable" | "oracle-check-required" }
  | { code: "grants-will-be-invalidated"; grantIds: readonly bigint[]; tokens: readonly Address[]; acknowledgment: string };

export function protectionReviewAllowsSigning(review: TokenProtectionReview, acknowledgment?: string): boolean {
  return review.code === "no-impact" ||
    (review.code === "grants-will-be-invalidated" && review.acknowledgment === acknowledgment);
}

export function affectedPermissions(grants: readonly ReviewedGrant[], weakened: readonly Address[]) {
  const affected = new Set(weakened.map((token) => token.toLowerCase()));
  return grants.filter((g) => !g.revoked &&
    (affected.has(g.tokenIn.toLowerCase()) || affected.has(g.tokenOut.toLowerCase())));
}

export async function reviewTokenProtection(
  client: Pick<PublicClient, "readContract" | "getBlock">, vault: Address, data: Hex,
): Promise<TokenProtectionReview> {
  const deadline = AbortSignal.timeout(8_000);
  const read = async (): Promise<TokenProtectionReview> => {
    const decode = (bytes: Hex) => decodeFunctionData({ abi: frogVaultAbi, data: bytes });
    const call = decode(data);
    function flatten(entry: ReturnType<typeof decode>, depth = 0): ReturnType<typeof decode>[] {
      if (depth > 4) throw new Error("The vault multicall nests too deeply.");
      return entry.functionName === "multicall"
        ? entry.args[0].flatMap((bytes) => flatten(decode(bytes), depth + 1)) : [entry];
    }
    const calls = flatten(call);
    const settings = calls.flatMap((entry, index) => entry.functionName === "setTokens"
      ? entry.args[0].map((setting) => ({ ...setting, index })) : []);
    if (!settings.length) return { code: "no-impact" };

    const head = await client.getBlock({ blockTag: "latest", includeTransactions: false });
    if (head.number === null) return { code: "grant-invalidation-review-unavailable" };
    const blockNumber = head.number;
    const oracle = await readVaultSafety(client, vault, blockNumber);
    if (oracle === undefined) return { code: "no-impact" };
    if (oracle && settings.some(({ config }) => config.allowed && config.oracleCheckDisabled)) {
      return { code: "oracle-check-required" };
    }

    const contract = { address: vault, abi: frogVaultAbi, blockNumber } as const;
    const configured = new Map<string, TokenConfigInput>();
    const weakened = new Map<Address, number>();
    for (const setting of settings) {
      const key = setting.token.toLowerCase();
      const previous = configured.get(key) ?? await client.readContract({
        ...contract, functionName: "getToken", args: [setting.token],
      });
      if (weakensProtection(previous, setting.config) && !weakened.has(key as Address)) weakened.set(key as Address, setting.index);
      configured.set(key, setting.config);
    }
    if (!weakened.size) return { code: "no-impact" };
    const firstGrant = calls.findIndex((entry) => entry.functionName === "grant");
    if (firstGrant >= 0 && [...weakened.values()].some((index) => index > firstGrant)) {
      return { code: "grant-invalidation-review-unavailable" };
    }
    const next = await client.readContract({ ...contract, functionName: "nextGrantId" });
    if (next < 1n || next > 501n) return { code: "grant-invalidation-review-unavailable" };

    const explicitlyRevoked = new Map<bigint, number>();
    calls.forEach((entry, index) => {
      if (entry.functionName === "revoke") entry.args[0].forEach((id) => {
        if (!explicitlyRevoked.has(id)) explicitlyRevoked.set(id, index);
      });
    });
    const tokens = [...weakened.keys()].sort();
    const grantIds: bigint[] = [];
    for (let first = 1n; first < next; first += 12n) {
      deadline.throwIfAborted();
      const ids = Array.from({ length: Number(next - first < 12n ? next - first : 12n) }, (_, i) => first + BigInt(i));
      const grants = await Promise.all(ids.map(async (id) => ({ id, ...await readGrantAuthority(client, vault, id, blockNumber) })));
      for (const grant of affectedPermissions(grants, tokens)) {
        const firstWeakened = Math.min(...[grant.tokenIn, grant.tokenOut].map(
          (token) => weakened.get(token.toLowerCase() as Address) ?? Infinity));
        if (firstWeakened < (explicitlyRevoked.get(grant.id) ?? Infinity)) grantIds.push(grant.id);
      }
    }
    if (!grantIds.length) return { code: "no-impact" };
    return { code: "grants-will-be-invalidated", grantIds, tokens,
      acknowledgment: `${vault.toLowerCase()}:${data}:${tokens.join(",")}:${grantIds.join(",")}` };
  };
  const unavailable = (): TokenProtectionReview => ({ code: "grant-invalidation-review-unavailable" });
  return withRouteDeadline(read().catch(unavailable), unavailable, 8_000);
}
