import { decodeFunctionData, type Hex, type PublicClient } from "viem";
import { describe, expect, it, vi } from "vitest";
import { frogVaultAbi } from "@/abi";
import { baseConfig } from "@/config/chains";
import { DEMO_FIELDS, demoActivity, demoVaultState } from "@/demo/fixture";
import {
  fetchReplacementSnapshot, keepSamePermitTotal, matchingReplacementRoutes, parseReplacementExpiry, remainingPermitBudget, replacementBudgetText, replacementReviewError, replacementSnapshot,
} from "./grantReplacement";
import { grantCreationRoutes, replacementGrant, replacementPermitDiff } from "./permit";
import { buildReplacementPreview, previewToText } from "./preview";
import { encodeSingleHop, routeHash } from "./route";
import { encodeMulticall } from "./vaultCalls";

function clover() {
  const vault = DEMO_FIELDS[0].address;
  const state = demoVaultState(vault)!;
  const grant = state.grants.find((item) => item.id === 1n)!;
  return { vault, state, grant };
}

describe("replace grant limits", () => {
  it("starts from unspent budget and clamps an exhausted grant at zero", () => {
    const { grant } = clover();
    expect(remainingPermitBudget(grant)).toBe(750_000_000n);
    expect(remainingPermitBudget({ ...grant, spent: grant.totalBudget + 1n })).toBe(0n);
    expect(keepSamePermitTotal(grant, 90_000_000n)).toEqual({ totalBudget: 750_000_000n, maxAmountPerTrade: 90_000_000n });
    expect(keepSamePermitTotal(grant, 900_000_000n)).toEqual({ totalBudget: 750_000_000n, maxAmountPerTrade: 750_000_000n });
    expect(keepSamePermitTotal({ ...grant, spent: grant.totalBudget }, 1n)).toEqual({ totalBudget: 0n, maxAmountPerTrade: 0n });
  });

  it("explains that the new allowance is additional to the amount already spent", () => {
    const { grant } = clover();
    expect(replacementBudgetText(grant, 750_000_000n, { symbol: "USDC", decimals: 6 })).toBe(
      "This creates a new grant. Its spend and trade counters start at zero. The Farmhand can spend up to 750 USDC more, on top of the 250 USDC already spent under grant #1.",
    );
  });

  it("builds one exact revoke-plus-grant multicall, preserving every original route hash", () => {
    const { vault, state, grant } = clover();
    const firstRoute = encodeSingleHop(grant.tokenIn, 3000, grant.tokenOut);
    const secondRoute = encodeSingleHop(grant.tokenIn, 500, grant.tokenOut);
    const routes = [routeHash(firstRoute), routeHash(secondRoute)];
    const activity = demoActivity(vault).items.map((event) => event.kind === "GrantCreated" && event.args.grantId === grant.id
      ? { ...event, args: { ...event.args, routeHashes: routes } }
      : event);
    const originalRoutes = grantCreationRoutes(grant, activity);
    expect(originalRoutes).toEqual(routes);
    const terms = {
      maxAmountPerTrade: 50_000_000n,
      totalBudget: remainingPermitBudget(grant),
      maxExecutionsPerWindow: 2,
      windowSeconds: 6 * 3600,
    };
    const replacement = replacementGrant(grant, terms, grant.expiry + 1n, originalRoutes!);
    const exactPreview = buildReplacementPreview(grant.id, replacement, {
      chainId: baseConfig.id,
      chainName: baseConfig.name,
      nowSeconds: state.nowSeconds,
      vault,
      firstGrantId: state.nextGrantId,
      existingGrants: state.grants,
      tokenMeta: () => undefined,
      feedLabel: () => undefined,
      adapterLabel: () => undefined,
      routesByHash: matchingReplacementRoutes(grant, routes, baseConfig),
    });
    expect(exactPreview.data).toBe(encodeMulticall(exactPreview.calls.map(({ data }) => data)));
    const outer = decodeFunctionData({ abi: frogVaultAbi, data: exactPreview.data });
    expect(outer.functionName).toBe("multicall");
    if (outer.functionName !== "multicall") throw new Error("Unexpected transaction.");
    const calls = outer.args[0].map((data) => decodeFunctionData({ abi: frogVaultAbi, data }));
    expect(calls).toEqual([
      { functionName: "revoke", args: [[grant.id]] },
      { functionName: "grant", args: [[replacement]] },
    ]);
    const diff = replacementPermitDiff(grant, replacement, state, baseConfig);
    expect(diff.before).toContain("250 USDC for NVDAc per trade, spend up to 1000 USDC in total");
    expect(diff.before).toContain("4 trades in each 6-hour window, until 2026-12-31 23:59:00 UTC");
    expect(diff.after).toContain("50 USDC for NVDAc per trade, spend up to 750 USDC in total");
    expect(diff.after).toContain("2 trades in each 6-hour window, until 2026-12-31 23:59:01 UTC");
    const text = previewToText(exactPreview);
    expect(text).toContain(`grantIds[0]: ${grant.id}`);
    expect(text).toContain(`${routes[0]} (v3 path`);
    expect(text).toContain(`${routes[1]} (v3 path`);
    expect(text).not.toContain("duplicates active grant #1");
  });

  it("requires a matching grant-created event and shows decoded routes only for matching hashes", () => {
    const { vault, grant } = clover();
    const activity = demoActivity(vault).items;
    expect(grantCreationRoutes(grant, [])).toBeUndefined();
    expect(grantCreationRoutes({ ...grant, tokenOut: grant.tokenIn }, activity)).toBeUndefined();
    const unknown: Hex = `0x${"7f".repeat(32)}`;
    expect(matchingReplacementRoutes(grant, [unknown], baseConfig).size).toBe(0);
  });

  it("requires a fresh review for usage, expiry, permission, or predicted ID changes", () => {
    const { state, grant } = clover();
    const saved = replacementSnapshot(state, grant);
    expect(replacementReviewError(saved, { ...saved, nowSeconds: saved.nowSeconds + 1n }, true)).toBeUndefined();
    expect(replacementReviewError(saved, { ...saved, grant: { ...grant, spent: grant.spent + 1n } }, true)).toContain("Grant usage");
    expect(replacementReviewError(saved, { ...saved, grant: { ...grant, remaining: grant.remaining - 1n } }, true)).toContain("Grant usage");
    expect(replacementReviewError(saved, { ...saved, grant: { ...grant, revoked: true } }, true)).toContain("no longer active");
    expect(replacementReviewError(saved, { ...saved, nowSeconds: grant.expiry + 1n }, true)).toContain("no longer active");
    expect(replacementReviewError(saved, { ...saved, input: { ...saved.input!, oracleCheckDisabled: true } }, true)).toContain("price protection");
    expect(replacementReviewError(saved, { ...saved, adapterEnabled: false }, true)).toContain("adapter status");
    expect(replacementReviewError(saved, { ...saved, nextGrantId: saved.nextGrantId + 1n }, false)).toBeUndefined();
    expect(replacementReviewError(saved, { ...saved, nextGrantId: saved.nextGrantId + 1n }, true)).toContain("next grant ID");
  });

  it("reads the grant, window, protection and next ID at one concrete block", async () => {
    const { state, grant, vault } = clover();
    const snapshot = replacementSnapshot(state, grant);
    const replies = {
      getGrant: grant,
      executionsRemaining: [grant.remaining, grant.windowResetsAt],
      getToken: snapshot.input,
      isAdapterEnabled: true,
      owner: state.owner,
      nextGrantId: state.nextGrantId,
    };
    const readContract = vi.fn(async ({ functionName }: { functionName: keyof typeof replies }) => replies[functionName]);
    const blockNumber = 39_100_123n;
    const getBlock = vi.fn(async () => ({ number: blockNumber, timestamp: state.nowSeconds }));
    await expect(fetchReplacementSnapshot({ getBlock, readContract } as unknown as PublicClient, vault, grant))
      .resolves.toMatchObject({ blockNumber, grant, nextGrantId: state.nextGrantId });
    expect(getBlock).toHaveBeenCalledWith({ blockTag: "latest" });
    expect(readContract).toHaveBeenCalledTimes(7);
    for (const [request] of readContract.mock.calls) expect(request).toMatchObject({ address: vault, blockNumber });
  });

  it("parses the exact UTC expiry without silently rolling dates forward", () => {
    expect(parseReplacementExpiry("2026-12-11T12:03:04")).toBe(BigInt(Date.UTC(2026, 11, 11, 12, 3, 4) / 1000));
    expect(parseReplacementExpiry("2026-12-11T12:03")).toBe(BigInt(Date.UTC(2026, 11, 11, 12, 3) / 1000));
    expect(parseReplacementExpiry("2026-02-31T12:03")).toBeUndefined();
    expect(parseReplacementExpiry("2026-12-11T12:03-05:00")).toBeUndefined();
  });
});
