import { describe, expect, it, vi } from "vitest";
import { ContractFunctionRevertedError, ContractFunctionZeroDataError, type PublicClient } from "viem";
import { encodeMulticall, encodeRevoke, encodeSetTokens, type TokenConfigInput } from "./vaultCalls";
import {
  canOfferOracleOptOut, protectionReviewAllowsSigning, readGrantAuthority, readVaultSafety, reviewTokenProtection,
  weakensProtection,
} from "./vaultSafety";

const vault = "0x1111111111111111111111111111111111111111";
const asset = "0x2222222222222222222222222222222222222222";
const stable = "0x3333333333333333333333333333333333333333";
const other = "0x4444444444444444444444444444444444444444" as const;
const feed = "0x5555555555555555555555555555555555555555";
const previous: TokenConfigInput = { allowed: true, oracleCheckDisabled: false, feed, maxSpreadBps: 100, maxStaleness: 3600 };

describe("hardened vault views", () => {
  it.each([
    new ContractFunctionZeroDataError({ functionName: "requireOracle" }),
    new ContractFunctionRevertedError({ abi: [], functionName: "requireOracle", data: "0x" }),
  ])("allows the old ABI on an empty selector response", async (missing) => {
    const readContract = vi.fn(async ({ functionName }: { functionName: string }) => {
      if (functionName === "getGrant") return { operator: vault, revoked: false };
      throw missing;
    });
    const client = { readContract } as unknown as PublicClient;
    await expect(readVaultSafety(client, vault)).resolves.toBeUndefined();
    await expect(readGrantAuthority(client, vault, 1n)).resolves.toMatchObject({ revoked: false, invalidated: false });
    expect(canOfferOracleOptOut(await readVaultSafety(client, vault))).toBe(true);
  });

  it("treats an invalidation as final and hides the opt-out on an oracle-required vault", async () => {
    const readContract = vi.fn(async ({ functionName }: { functionName: string }) => functionName === "getGrant"
      ? { operator: vault, revoked: false } : true);
    const client = { readContract } as unknown as PublicClient;
    expect(canOfferOracleOptOut(await readVaultSafety(client, vault))).toBe(false);
    await expect(readGrantAuthority(client, vault, 3n)).resolves.toMatchObject({ revoked: true, invalidated: true });
    await expect(reviewTokenProtection({ ...client, getBlock: vi.fn().mockResolvedValue({ number: 12n }) },
      vault, encodeSetTokens([{ token: asset, config: { ...previous, oracleCheckDisabled: true } }])))
      .resolves.toEqual({ code: "oracle-check-required" });
  });

  it("keeps a failed RPC read distinct from an old vault", async () => {
    const client = { readContract: vi.fn().mockRejectedValue(new Error("RPC offline")) } as unknown as PublicClient;
    await expect(readVaultSafety(client, vault)).rejects.toThrow("RPC offline");
  });
});

describe("setTokens invalidation review", () => {
  it.each([{ allowed: false }, { oracleCheckDisabled: true }, { feed: other }, { maxSpreadBps: 101 }, { maxStaleness: 3601 }])(
    "matches FrogVault's weakening rule for %j", (change) => {
      expect(weakensProtection(previous, { ...previous, ...change })).toBe(true);
    },
  );

  it("does not treat tightening, adding a token, or retuning a disabled check as weakening", () => {
    expect(weakensProtection(previous, { ...previous, maxSpreadBps: 90, maxStaleness: 1200 })).toBe(false);
    expect(weakensProtection({ ...previous, allowed: false }, previous)).toBe(false);
    expect(weakensProtection({ ...previous, oracleCheckDisabled: true }, { ...previous, feed: other })).toBe(false);
  });

  it("lists only affected grants and binds acknowledgment to the exact batch and grant set", async () => {
    const getBlock = vi.fn().mockResolvedValue({ number: 100n, timestamp: 1000n });
    const readContract = vi.fn(async ({ functionName, args }: { functionName: string; args?: readonly [bigint] }) => {
      if (functionName === "requireOracle") return false;
      if (functionName === "getToken") return previous;
      if (functionName === "nextGrantId") return 5n;
      if (functionName === "grantInvalidated") return args?.[0] === 4n;
      const id = args?.[0];
      return { operator: vault, revoked: false, tokenIn: stable, tokenOut: id === 3n ? other : asset };
    });
    const client = { getBlock, readContract } as unknown as PublicClient;
    const weaken = encodeSetTokens([{ token: asset, config: { ...previous, maxSpreadBps: 120 } }]);
    const data = encodeMulticall([encodeRevoke([1n]), weaken]);
    const review = await reviewTokenProtection(client, vault, data);
    expect(review).toMatchObject({ code: "grants-will-be-invalidated", grantIds: [2n], tokens: [asset] });
    expect(protectionReviewAllowsSigning(review)).toBe(false);
    if (review.code !== "grants-will-be-invalidated") throw new Error("Missing review");
    expect(protectionReviewAllowsSigning(review, review.acknowledgment)).toBe(true);
    const reordered = await reviewTokenProtection(client, vault, encodeMulticall([weaken, encodeRevoke([1n])]));
    expect(reordered).toMatchObject({ code: "grants-will-be-invalidated", grantIds: [1n, 2n] });
    expect(protectionReviewAllowsSigning(reordered, review.acknowledgment)).toBe(false);
    for (const [request] of readContract.mock.calls) expect(request).toMatchObject({ blockNumber: 100n });
  });
});
