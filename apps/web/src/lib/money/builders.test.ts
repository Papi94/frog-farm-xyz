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
import { buildCanonicalSettings, createInitialHireDraft, validateSignedPlanGrants } from "../hireSettings";
import { ORACLE_CHECK_REQUIRED_TEXT, UNBOUNDED_PRICE_MAINNET_TEXT, UNBOUNDED_PRICE_TESTNET_TEXT } from "../priceCheck";
import { encodeTokenPair, routeHash } from "../route";
import { buildExtendPlan, buildResumePlan, buildSetPlanEndDate, buildStopBuying, buildStopPlan, buildWithdrawEverything, signMoneyRenewal, simulateMoneyAction,
  type MoneyPlanContext } from "./builders";
import { prepareMoneyRenewalReview, requireReviewedRenewal, type MoneyRenewalIntent } from "./renewalReview";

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

const guardedAdapter: Address = "0x3333333333333333333333333333333333333333";

function withCheckOff(chainId: number, guarded: boolean, oracleRequired = false): MoneyPlanContext {
  const routeAdapter = guarded ? guardedAdapter : adapter;
  return {
    ...context,
    config: { ...config, id: chainId, guardedAdapters: [{ address: guardedAdapter, oracleRequired }] },
    settings: { ...settings, chainId },
    state: {
      ...state,
      adapters: [{ address: routeAdapter, enabled: true }],
      tokens: state.tokens.map((token) => token.address === asset.address
        ? { ...token, config: { ...token.config, oracleCheckDisabled: true } } : token),
    },
    grants: context.grants.map((entry) => ({ ...entry, grant: { ...entry.grant, adapter: routeAdapter } })),
  };
}

const renewalScope = (chainId: number) => ({ chainId, vault, account: owner, ownerActions: true });

it.each([
  { kind: "extend-budget", additions: new Map([[buy.id, 50_000_000n]]) },
  { kind: "set-new-end-date", expiry: expiry + 60n },
] as const)("$kind surfaces a mainnet blocker and never produces a signable review", async (action) => {
  const { client, call } = renewalRPC();
  const scope = renewalScope(8453);
  const review = await prepareMoneyRenewalReview(client, scope, { ...action, context: withCheckOff(8453, false) });
  expect(review).toEqual({
    canSign: false, error: UNBOUNDED_PRICE_MAINNET_TEXT,
    priceChecks: [{ code: "unbounded-price", severity: "blocking", path: "/asset", text: UNBOUNDED_PRICE_MAINNET_TEXT }],
  });
  const send = vi.fn();
  await expect(Promise.resolve().then(() => signMoneyRenewal(client, requireReviewedRenewal(scope, review), send)))
    .rejects.toThrow(UNBOUNDED_PRICE_MAINNET_TEXT);
  expect(call).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("exposes the testnet warning in the simulated renewal review", async () => {
  const { client, call } = renewalRPC();
  const scope = renewalScope(296);
  const intent: MoneyRenewalIntent = { kind: "set-new-end-date", context: withCheckOff(296, false), expiry: expiry + 60n };
  const review = await prepareMoneyRenewalReview(client, scope, intent);
  expect(review).toMatchObject({
    canSign: true,
    priceChecks: [{ code: "unbounded-price", severity: "warning", path: "/asset", text: UNBOUNDED_PRICE_TESTNET_TEXT }],
  });
  const renewal = requireReviewedRenewal(scope, review);
  expect(call).toHaveBeenCalledExactlyOnceWith({ to: vault, account: owner, data: renewal.data, value: 0n });
});

it("rejects testnet settings on the actual mainnet chain before price classification or simulation", async () => {
  const { client, call } = renewalRPC();
  const mainnet = withCheckOff(8453, false);
  const legacyTestnet = buildSetPlanEndDate(withCheckOff(296, false), expiry + 60n);
  expect(() => validateSignedPlanGrants(legacyTestnet.settings, legacyTestnet.grants.map((grant) => grant.params), {
    chainId: 8453, nowSeconds, stableDecimals: 6, tokens: mainnet.state.tokens.map(({ address, config }) => ({ address, ...config })),
    guardedAdapters: mainnet.config.guardedAdapters,
  })).toThrow("Choose settings for this chain.");
  const review = await prepareMoneyRenewalReview(client, renewalScope(8453), {
    kind: "set-new-end-date", expiry: expiry + 60n, context: { ...mainnet, settings },
  });
  expect(review).toEqual({ canSign: false, priceChecks: [], error: "Choose settings for this chain." });
  expect(call).not.toHaveBeenCalled();
});

it.each([
  ["Extend", (ctx: MoneyPlanContext) => buildExtendPlan(ctx, new Map([[buy.id, 50_000_000n]]))],
  ["Set a new end date", (ctx: MoneyPlanContext) => buildSetPlanEndDate(ctx, expiry + 60n)],
] as const)("%s applies the hire price-bound policy to each signed replacement", (_label, renew) => {
  // An unrelated oracle-optional guard in the chain config must not bless the plain route.
  expect(() => renew(withCheckOff(8453, false))).toThrow(expect.objectContaining({
    code: "unbounded-price", message: UNBOUNDED_PRICE_MAINNET_TEXT,
  }));
  const guarded = renew(withCheckOff(8453, true));
  expect(guarded.priceChecks).toEqual([]);
  expect(guarded.grants.map(({ params }) => params.adapter)).toEqual([guardedAdapter, guardedAdapter]);
  expect(decodeSettingsTransaction(guarded.data).value).toMatchObject({ chainId: 8453 });

  for (const chainId of [8453, 296]) {
    expect(() => renew(withCheckOff(chainId, true, true))).toThrow(expect.objectContaining({
      code: "oracle-check-required", message: ORACLE_CHECK_REQUIRED_TEXT,
    }));
  }
  const mixed = withCheckOff(8453, true);
  expect(() => renew({
    ...mixed, state: { ...mixed.state, adapters: [...mixed.state.adapters, { address: adapter, enabled: true }] },
    grants: [mixed.grants[0], { ...mixed.grants[1], grant: { ...mixed.grants[1].grant, adapter } }],
  })).toThrow(UNBOUNDED_PRICE_MAINNET_TEXT);

  expect(renew(withCheckOff(296, false)).priceChecks).toEqual([
    { code: "unbounded-price", severity: "warning", path: "/asset", text: UNBOUNDED_PRICE_TESTNET_TEXT },
  ]);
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
  let currentTokens: MoneyPlanContext["state"]["tokens"] = state.tokens;
  const getBlock = vi.fn(async () => ({ number: block, hash: numberToHex(block, { size: 32 }), timestamp: nowSeconds + block - 100n }));
  const readContract = vi.fn(async ({ functionName, args }: { functionName: string; args?: readonly [bigint | Address]; blockNumber?: bigint }) => {
    if (functionName === "owner") return owner;
    if (functionName === "nextGrantId") return 9n;
    if (functionName === "grantInvalidated") return false;
    if (functionName === "getGrant") return args?.[0] === buy.id ? currentBuy : args?.[0] === sell.id ? sell : { ...buy, operator: owner };
    if (functionName === "getToken") return currentTokens.find(({ address }) => address === args?.[0])!.config;
    throw new Error(`Unexpected read ${functionName}`);
  });
  const call = vi.fn().mockResolvedValue({});
  const rpc = { call, getBlock, readContract, getChainId: vi.fn().mockResolvedValue(config.id) };
  function newBlock(spent: bigint, tokens = currentTokens) {
    currentBuy = { ...buy, spent };
    currentTokens = tokens;
    block++;
  }
  return { client: rpc as unknown as PublicClient, call, readContract, getBlock, newBlock };
}

it("requires a fresh review if a new head introduces a testnet price warning after simulation", async () => {
  const review = buildSetPlanEndDate(context, expiry + 60n);
  const { client, call, readContract, newBlock } = renewalRPC();
  call.mockImplementationOnce(async () => { newBlock(buy.spent, withCheckOff(296, false).state.tokens); });
  const send = vi.fn();
  await expect(signMoneyRenewal(client, review, send)).rejects.toThrow("price protection changed");
  expect(call).toHaveBeenCalledOnce();
  const tokenBlocks = readContract.mock.calls.filter(([request]) => request.functionName === "getToken")
    .map(([request]) => request.blockNumber);
  expect(tokenBlocks).toEqual([100n, 100n, 101n, 101n]);
  expect(call).toHaveBeenCalledExactlyOnceWith({ to: vault, account: owner, data: review.data, value: 0n, blockNumber: 100n });
  expect(send).not.toHaveBeenCalled();
});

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
