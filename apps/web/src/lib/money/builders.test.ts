import { decodeFunctionData, numberToHex, zeroAddress, type Address, type PublicClient } from "viem";
import { expect, it, vi } from "vitest";
import { frogVaultAbi } from "@/abi";
import { hederaTestnetConfig as config } from "@/config/chains";
import { getHireRegistry } from "@/config/hireRegistry";
import { decodeSettingsTransaction } from "@/farmhands/settings/transaction";
import type { WeathervaneV2Settings, WeathervaneV3Settings } from "@/farmhands/settings/generated";
import weathervaneV2Defaults from "../../../../../schemas/examples/farmhands/weathervane.v2/valid/hedera-btc-defaults.json";
import vectors from "../../../../../schemas/farmhands/hire-plan-vectors.json";
import type { GrantView } from "../chainReads";
import { buildCanonicalSettings, createInitialHireDraft } from "../hireSettings";
import { encodeTokenPair, routeHash } from "../route";
import { buildExtendPlan, buildResumePlan, buildSetPlanEndDate, buildStopBuying, buildStopPlan, buildWithdrawEverything, signMoneyRenewal, simulateMoneyAction,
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
// Existing on-chain Weathervane v2 plan fixture (renewals keep the plan's original schema version).
const settings = weathervaneV2Defaults as WeathervaneV2Settings;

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

function renewalRPC(initialBuy = buy) {
  let currentBuy = initialBuy;
  let block = 100n;
  const getBlock = vi.fn(async () => ({ number: block, hash: numberToHex(block, { size: 32 }), timestamp: nowSeconds + block - 100n }));
  const readContract = vi.fn(async ({ functionName, args }: { functionName: string; args?: readonly [bigint] }) => {
    if (functionName === "owner") return owner;
    if (functionName === "nextGrantId") return 9n;
    if (functionName === "grantInvalidated") return false;
    if (functionName === "getGrant") return args?.[0] === buy.id ? currentBuy : args?.[0] === sell.id ? sell : { ...buy, operator: owner };
    throw new Error(`Unexpected read ${functionName}`);
  });
  const call = vi.fn().mockResolvedValue({});
  const rpc = { call, getBlock, readContract, getChainId: vi.fn().mockResolvedValue(config.id) };
  function newBlock(spent: bigint) {
    currentBuy = { ...buy, spent };
    block++;
  }
  return { client: rpc as unknown as PublicClient, call, readContract, getBlock, newBlock };
}

it.each([
  ["Extend", () => buildExtendPlan(context, new Map([[buy.id, 10_000_000n]]))],
  ["Set a new end date", () => buildSetPlanEndDate(context, expiry + 60n)],
] as const)("%s refuses the wallet write when a grant spent more since review", async (_name, build) => {
  const reviewed = build();
  const { client, call } = renewalRPC({ ...buy, spent: buy.spent + 1n });
  const send = vi.fn();
  await expect(signMoneyRenewal(client, reviewed, send)).rejects.toThrow("grant usage changed");
  expect(call).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("rechecks a block mined during simulation and refuses replenishing the newly spent amount", async () => {
  const review = buildExtendPlan(context, new Map([[buy.id, 10_000_000n]]));
  const { client, call, newBlock } = renewalRPC();
  call.mockImplementationOnce(async () => { newBlock(buy.spent + 1n); });
  const send = vi.fn();
  await expect(signMoneyRenewal(client, review, send)).rejects.toThrow("grant usage changed");
  expect(call).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});

it("does not request a wallet signature when the sign-time simulation fails", async () => {
  const review = buildSetPlanEndDate(context, expiry + 60n);
  const { client, call } = renewalRPC();
  call.mockRejectedValueOnce(new Error("Vault simulation reverted"));
  const send = vi.fn();
  await expect(signMoneyRenewal(client, review, send)).rejects.toThrow("Vault simulation reverted");
  expect(send).not.toHaveBeenCalled();
});

it.each([false, true])("resimulates the exact renewal at the new head (revert: %s)", async (reverts) => {
  const review = buildSetPlanEndDate(context, expiry + 60n);
  const { client, call, newBlock } = renewalRPC();
  call.mockImplementationOnce(async () => { newBlock(buy.spent); });
  if (reverts) call.mockRejectedValueOnce(new Error("Vault simulation reverted at the new head"));
  const send = vi.fn().mockResolvedValue("submitted");
  const signed = signMoneyRenewal(client, review, send);
  if (reverts) {
    await expect(signed).rejects.toThrow("Vault simulation reverted at the new head");
    expect(send).not.toHaveBeenCalled();
  } else {
    await expect(signed).resolves.toBe("submitted");
    expect(send).toHaveBeenCalledExactlyOnceWith({ to: vault, account: owner, chainId: config.id, data: review.data, value: 0n });
  }
  const request = { to: vault, account: owner, data: review.data, value: 0n };
  expect(call.mock.calls).toEqual([[{ ...request, blockNumber: 100n }], [{ ...request, blockNumber: 101n }]]);
});

it("refuses the wallet write if the head keeps changing after simulation", async () => {
  const review = buildSetPlanEndDate(context, expiry + 60n);
  const { client, call, newBlock } = renewalRPC();
  call.mockImplementation(async () => { newBlock(buy.spent); });
  const send = vi.fn();
  await expect(signMoneyRenewal(client, review, send)).rejects.toThrow("Try signing again in a moment.");
  expect(call).toHaveBeenCalledTimes(3);
  expect(send).not.toHaveBeenCalled();
});

it("simulates and sends only the unchanged reviewed bytes, including the settings suffix", async () => {
  const review = buildSetPlanEndDate(context, expiry + 60n);
  const { client, call, getBlock } = renewalRPC();
  const send = vi.fn().mockResolvedValue("submitted");
  await expect(signMoneyRenewal(client, review, send)).resolves.toBe("submitted");
  expect(call).toHaveBeenCalledExactlyOnceWith({ to: vault, account: owner, data: review.data, value: 0n, blockNumber: 100n });
  expect(getBlock).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledExactlyOnceWith({ to: vault, account: owner, chainId: config.id, data: review.data, value: 0n });

  review.data = "0x1234";
  await expect(signMoneyRenewal(client, review, send)).rejects.toThrow("money action changed");
  expect(send).toHaveBeenCalledOnce();
});

it("resumes Weathervane by signing only a nonce increment and reaffirming the enabled adapter", () => {
  const resumed = buildResumePlan(context);
  const decoded = decodeSettingsTransaction(resumed.data);
  expect(decoded.value).toEqual({ ...settings, resumeNonce: 1 });
  expect(decoded.inner.map(decode)).toEqual([{ functionName: "setAdapter", args: [adapter, true] }]);
});

it("resumes and extends Weathervane v3 while keeping the owner's final-day exit", () => {
  const v3 = buildCanonicalSettings(
    { ...createInitialHireDraft({ farmhand: "weathervane", stable, initialAssets: [asset] }), exitBeforeExpiry: true },
    config.id,
  )!.payload as WeathervaneV3Settings;
  expect(v3).toMatchObject({ schemaVersion: "3", exitBeforeExpiry: true });
  const decoded = decodeSettingsTransaction(buildResumePlan({ ...context, settings: v3 }).data);
  expect(decoded.value).toEqual({ ...v3, resumeNonce: 1 });
  const extended = buildExtendPlan({ ...context, settings: v3 }, new Map([[7n, 50_000_000n]]));
  expect(decodeSettingsTransaction(extended.data).value).toEqual(v3);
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
