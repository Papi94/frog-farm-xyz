import { decodeFunctionData, zeroAddress, type Address } from "viem";
import { expect, it, vi } from "vitest";
import { frogVaultAbi } from "@/abi";
import { hederaTestnetConfig as config } from "@/config/chains";
import { getHireRegistry } from "@/config/hireRegistry";
import { decodeSettingsTransaction } from "@/farmhands/settings/transaction";
import vectors from "../../../../../schemas/farmhands/hire-plan-vectors.json";
import type { GrantView } from "../chainReads";
import { buildCanonicalSettings, createInitialHireDraft } from "../hireSettings";
import { encodeTokenPair, routeHash } from "../route";
import { buildExtendPlan, buildResumePlan, buildSetPlanEndDate, buildStopBuying, buildStopPlan, buildWithdrawEverything, simulateMoneyAction,
  type MoneyPlanContext } from "./builders";

const registry = getHireRegistry(config);
const stable = registry.settlement!;
const [asset] = registry.assets;
const vault: Address = "0x1111111111111111111111111111111111111111";
const owner: Address = "0x2222222222222222222222222222222222222222";
const operator = config.farmhandOperator!;
const adapter = registry.adapter!.address;
const nowSeconds = 1_798_761_600n;
const expiry = nowSeconds + 86_400n;
const settings = buildCanonicalSettings(createInitialHireDraft({ farmhand: "weathervane", stable, initialAssets: [asset] }), config.id)!.payload;

function grant(id: bigint, tokenIn: Address, tokenOut: Address, cap: bigint, budget: bigint, spent: bigint): GrantView {
  return { id, operator, adapter, tokenIn, tokenOut, maxAmountPerTrade: cap, totalBudget: budget, spent, expiry,
    maxExecutionsPerWindow: 4, windowSeconds: 21_600, revoked: false, remaining: 1n, windowStart: 0n, executionsInWindow: 3, windowResetsAt: 0n };
}

const buy = grant(7n, stable.address, asset.address, 25_000_000n, 100_000_000n, 70_000_000n);
const sell = grant(8n, asset.address, stable.address, 50_000n, 200_000n, 180_000n);
const state = { address: vault, owner, nowSeconds, nativeBalance: 19n, adapters: [{ address: adapter, enabled: true }],
  tokens: [stable, asset].map(({ address, symbol, decimals, feed }) => ({ address, symbol, decimals, balance: 100n,
    config: { allowed: true, oracleCheckDisabled: false, feed: feed.address, maxSpreadBps: 100, maxStaleness: 90_000 } })) };
const context: MoneyPlanContext = { config, state, settings, liveGrantIds: [buy.id, sell.id],
  grants: [buy, sell].map((grant) => ({ grant, routeHashes: [routeHash(encodeTokenPair(grant.tokenIn, grant.tokenOut))] })) };

const decode = (data: `0x${string}`) => decodeFunctionData({ abi: frogVaultAbi, data });

it("stops live buys and sells even when their budget or executions for this window are exhausted", () => {
  const grants = [{ ...buy, remaining: 0n, executionsInWindow: buy.maxExecutionsPerWindow }, { ...sell, spent: sell.totalBudget },
    { ...buy, id: 4n, expiry: nowSeconds }, { ...buy, id: 5n, revoked: true }];
  const buys = buildStopBuying(state, grants, stable.address);
  const plan = buildStopPlan(state, grants);
  expect(decode(buys.data)).toEqual({ functionName: "revoke", args: [[7n]] });
  expect(decode(plan.data)).toEqual({ functionName: "revoke", args: [[7n, 8n]] });
  expect(plan.value).toBe(0n);
});

it.each([
  ["extend", () => buildExtendPlan(context, new Map([[7n, 50_000_000n]])), 80_000_000n, expiry],
  ["new end", () => buildSetPlanEndDate(context, expiry + 60n), 30_000_000n, expiry + 60n],
] as const)("%s carries only unspent authority forward and signs the exact FFS1 settings", (name, build, expectedBudget, expectedExpiry) => {
  const result = build();
  const payload = decodeSettingsTransaction(result.data);
  expect(payload.value).toEqual(settings);
  expect(payload.settingsHash).toBe(result.transaction.settingsHash);
  expect(payload.inner.map((call) => decode(call).functionName)).toEqual(["revoke", "grant"]);
  expect(decode(payload.inner[0]).args).toEqual([[7n, 8n]]);
  expect(decode(payload.inner[1]).args).toEqual([result.grants.map(({ params }) => params)]);
  expect(result.grants.map(({ params }) => [params.maxAmountPerTrade, params.totalBudget, params.expiry]))
    .toEqual([[25_000_000n, expectedBudget, expectedExpiry], [20_000n, 20_000n, expectedExpiry]]);
  if (name === "extend") {
    const vector = vectors.cases[1];
    expect(result.data).toBe(vector.calldata);
    expect(result.transaction.settingsHash).toBe(vector.settingsHash);
  }
});

it("renews an expired term with an explicit future date and does not restore revoked or fully spent grants", () => {
  const closed = { ...context, liveGrantIds: [], state: { ...state, nowSeconds: expiry } };
  expect(buildSetPlanEndDate(closed, expiry + 60n).grants[0].params.expiry).toBe(expiry + 60n);
  expect(() => buildSetPlanEndDate({ ...context, grants: [context.grants[0], { ...context.grants[1],
    grant: { ...sell, revoked: true } }], liveGrantIds: [7n] }, expiry + 1n)).toThrow("active sell permit");
  expect(() => buildSetPlanEndDate({ ...context, grants: [{ ...context.grants[0],
    grant: { ...buy, spent: buy.totalBudget } }, context.grants[1]] }, expiry + 1n)).toThrow("Per-trade cap");
  expect(() => buildExtendPlan({ ...context, liveGrantIds: [7n, 8n, 9n] }, new Map([[7n, 1n]]))).toThrow("Other hosted permissions");
});

it("resumes Weathervane by signing only a nonce increment and reaffirming the enabled adapter", () => {
  const resumed = buildResumePlan(context);
  const decoded = decodeSettingsTransaction(resumed.data);
  expect(decoded.value).toEqual({ ...settings, resumeNonce: 1 });
  expect(decoded.inner.map(decode)).toEqual([{ functionName: "setAdapter", args: [adapter, true] }]);
});

it("withdraws exact ERC-20 and native balances to the current owner while leaving permissions alone", async () => {
  const result = buildWithdrawEverything(state);
  expect(result.withdrawals).toEqual([{ token: stable.address, amount: 100n, recipient: owner },
    { token: asset.address, amount: 100n, recipient: owner }, { token: zeroAddress, amount: 19n, recipient: owner }]);
  const outer = decode(result.data);
  expect(outer.functionName).toBe("multicall");
  expect(result.calls.map(({ data }) => decode(data))).toEqual([
    { functionName: "withdraw", args: [stable.address, owner, 100n] },
    { functionName: "withdraw", args: [asset.address, owner, 100n] },
    { functionName: "ownerExecute", args: [[{ target: owner, value: 19n, data: "0x" }]] },
  ]);
  const call = vi.fn().mockResolvedValue(undefined);
  await simulateMoneyAction({ call }, result);
  expect(call).toHaveBeenCalledExactlyOnceWith({ to: vault, account: owner, data: result.data, value: 0n });
  expect(() => buildWithdrawEverything({ ...state, nativeBalance: undefined })).toThrow("native balance");
});
