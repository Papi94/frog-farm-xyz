import { readGrantAuthority } from "@/lib/vaultSafety";
import { encodeFunctionData, isAddress, maxUint256, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { frogVaultAbi } from "@/abi";
import type { ChainConfig } from "@/config/chains";
import { sameToken } from "@/config/hireRegistry";
import { readLiveHireGrantIds } from "@/farmhands/settings/chainFacts";
import { buildSettingsOnlyTransaction, type SettingsTransaction } from "@/farmhands/settings/transaction";
import { readFarmhandSettings, type FarmhandSettings, type PermitPriceCheck } from "@/farmhands/settings/validation";
import type { GrantView, VaultState } from "../chainReads";
import { keepSamePermitTotal, orderedGrantIds, replacementRevokeCall } from "../grantReplacement";
import { buildSignedHirePlan, validateSignedPlanGrants } from "../hireSettings";
import { encodeOwnerExecute } from "../ownerCall";
import { isLivePermit } from "../policy";
import { encodeMulticall, type GrantParamsInput } from "../vaultCalls";

type MoneyCall = { functionName: "revoke" | "grant" | "setAdapter" | "setTokens" | "withdraw" | "ownerExecute"; data: Hex };

type MoneyAction = {
  vault: Address; owner: Address; data: Hex; calls: readonly MoneyCall[];
  /** Value sent from the wallet. Native withdrawals use the vault's own balance. */
  value: 0n;
};

export type MoneyRenewalWrite = { to: Address; account: Address; chainId: number; data: Hex; value: 0n };
type RenewalSnapshot = {
  request: MoneyRenewalWrite;
  settingsHash: Hex;
  operator: Address;
  reviewedAt: bigint;
  liveGrantIds: readonly bigint[];
  originals: readonly GrantView[];
  priceReview: {
    settings: FarmhandSettings;
    replacementGrants: readonly GrantParamsInput[];
    stableDecimals: number;
    guardedAdapters: ChainConfig["guardedAdapters"];
    checks: readonly PermitPriceCheck[];
  };
};
const renewalSnapshots = new WeakMap<MoneyAction, RenewalSnapshot>();

type PlanGrant = { grant: GrantView; routeHashes: readonly Hex[] };
type PlanState = Pick<VaultState, "address" | "owner" | "nowSeconds" | "tokens" | "adapters">;

export type MoneyPlanContext = {
  config: Pick<ChainConfig, "id" | "farmhandOperator" | "guardedAdapters">;
  state: PlanState;
  /** Settings and grants from the verified current plan transaction. Grants must be fresh chain reads. */
  settings: FarmhandSettings;
  grants: readonly PlanGrant[];
  /** Complete live house-operator grant set, required before creating replacement grants. */
  liveGrantIds: readonly bigint[];
};

type StopScope = Pick<VaultState, "address" | "owner" | "nowSeconds">;

function action(state: Pick<VaultState, "address" | "owner">, data: Hex, calls: readonly MoneyCall[]): MoneyAction {
  return { vault: state.address, owner: state.owner, data, calls, value: 0n };
}

function withSettings(state: PlanState, transaction: SettingsTransaction) {
  return { ...action(state, transaction.data, transaction.calls), transaction };
}

function stop(state: StopScope, grants: readonly GrantView[]) {
  const grantIds = orderedGrantIds(grants.filter((grant) => isLivePermit(grant, state.nowSeconds)).map(({ id }) => id));
  const call = replacementRevokeCall(grantIds);
  return { ...action(state, call.data, [call]), grantIds };
}

/** Revoke only the plan's buy side. The remaining sell permissions and vault funds stay in place. */
export function buildStopBuying(state: StopScope, planGrants: readonly GrantView[], stable: Address) {
  if (!isAddress(stable, { strict: false }) || sameToken(stable, zeroAddress)) throw new Error("Choose the plan’s stable token.");
  return stop(state, planGrants.filter(({ tokenIn }) => sameToken(tokenIn, stable)));
}

export function buildStopPlan(state: StopScope, planGrants: readonly GrantView[]) {
  return stop(state, planGrants);
}

function planFacts({ config, state, settings, grants }: MoneyPlanContext) {
  const stable = state.tokens.find(({ address }) => sameToken(address, settings.stable));
  if (stable?.decimals === undefined || !config.farmhandOperator ||
      grants.some(({ grant }) => !sameToken(grant.operator, config.farmhandOperator!)) ||
      new Set(grants.map(({ grant }) => grant.id)).size !== grants.length) throw new Error("Read the current hosted plan and token precision first.");
  const checked = readFarmhandSettings(settings, { chainId: config.id, stableDecimals: stable.decimals });
  if (!checked.ok) throw new Error(checked.issues[0].message);
  const permitTokens = state.tokens.map(({ address, config }) => ({ address, ...config }));
  const enabledAdapters = new Set(state.adapters.filter(({ enabled }) => enabled).map(({ address }) => address.toLowerCase()));
  const allowedTokens = new Set(permitTokens.filter(({ allowed }) => allowed).map(({ address }) => address.toLowerCase()));
  return { stableDecimals: stable.decimals, settings: checked.settings, permitTokens, enabledAdapters, allowedTokens,
    operator: config.farmhandOperator, guardedAdapters: config.guardedAdapters };
}

function params(grant: GrantView, routeHashes: readonly Hex[], expiry: bigint, budget: bigint): GrantParamsInput {
  return { operator: grant.operator, adapter: grant.adapter, tokenIn: grant.tokenIn, tokenOut: grant.tokenOut,
    totalBudget: budget, maxAmountPerTrade: grant.maxAmountPerTrade < budget ? grant.maxAmountPerTrade : budget, expiry,
    maxExecutionsPerWindow: grant.maxExecutionsPerWindow, windowSeconds: grant.windowSeconds, routeHashes: [...routeHashes] };
}

function renew(context: MoneyPlanContext, updates: { expiry?: bigint; additions?: ReadonlyMap<bigint, bigint> }) {
  const { config, state, grants, liveGrantIds } = context;
  const facts = planFacts(context);
  const renewable = grants.filter(({ grant }) => !grant.revoked);
  const current = orderedGrantIds(liveGrantIds);
  const inPlan = orderedGrantIds(renewable.filter(({ grant }) => isLivePermit(grant, state.nowSeconds)).map(({ grant }) => grant.id));
  if (current.length !== inPlan.length || current.some((id, index) => id !== inPlan[index])) {
    throw new Error("Other hosted permissions are still active or the plan changed. Review the complete plan before replacing grants.");
  }
  for (const [id, extra] of updates.additions ?? []) {
    if (extra <= 0n || !renewable.some(({ grant }) => grant.id === id)) throw new Error("Choose positive budget additions for the current plan’s grants.");
  }
  const updatesByGrant = renewable.map(({ grant, routeHashes }) => {
    const remaining = keepSamePermitTotal(grant, grant.maxAmountPerTrade).totalBudget;
    const additional = updates.additions?.get(grant.id) ?? 0n;
    const expiry = updates.expiry ?? grant.expiry;
    return { oldGrantId: grant.id, alreadySpent: grant.spent, remaining, additional,
      params: params(grant, routeHashes, expiry, remaining + additional) };
  });
  const revokeGrantIds = renewable.map(({ grant }) => grant.id);
  const replacementGrants = updatesByGrant.map(({ params }) => params);
  const built = buildSignedHirePlan({ mode: "renew", vault: state.address, chainId: config.id, nowSeconds: state.nowSeconds,
    ...facts, revokeGrantIds, grants: replacementGrants });
  const review = { ...withSettings(state, built.transaction), settings: built.settings, grants: updatesByGrant,
    revokedGrantIds: orderedGrantIds(revokeGrantIds), priceChecks: built.priceChecks };
  renewalSnapshots.set(review, {
    request: { to: state.address, account: state.owner, chainId: config.id, data: review.data, value: 0n },
    settingsHash: built.transaction.settingsHash, operator: facts.operator, reviewedAt: state.nowSeconds, liveGrantIds: current,
    originals: renewable.map(({ grant }) => ({ ...grant })),
    priceReview: structuredClone({ settings: built.settings, replacementGrants, stableDecimals: facts.stableDecimals,
      guardedAdapters: facts.guardedAdapters, checks: built.priceChecks }),
  });
  return review;
}

export type MoneyRenewal = ReturnType<typeof renew>;

/** Add explicit raw token budget to selected grants, carrying forward only unspent authority. */
export function buildExtendPlan(context: MoneyPlanContext, additions: ReadonlyMap<bigint, bigint>, expiry?: bigint) {
  if (additions.size === 0) throw new Error("Add a budget amount before extending.");
  return renew(context, { additions, expiry });
}

/** Reissue the remaining plan authority at an exact future Unix timestamp. */
export function buildSetPlanEndDate(context: MoneyPlanContext, expiry: bigint) {
  if (expiry <= context.state.nowSeconds) throw new Error("Choose a future end date.");
  if (context.grants.filter(({ grant }) => !grant.revoked).every(({ grant }) => grant.expiry === expiry)) {
    throw new Error("Choose an end date different from the current plan.");
  }
  return renew(context, { expiry });
}

/** Sign an owner settings update for a parked Weathervane. No grant counters or limits change. */
export function buildResumePlan(context: MoneyPlanContext) {
  const { config, state, grants } = context;
  const facts = planFacts(context);
  if (facts.settings.farmhand !== "weathervane" || facts.settings.schemaVersion === "1" || facts.settings.resumeNonce >= 0xffff_ffff) {
    throw new Error("Only a current Weathervane plan can be resumed this way.");
  }
  const active = grants.filter(({ grant }) => isLivePermit(grant, state.nowSeconds));
  const adapter = active[0]?.grant.adapter;
  if (!adapter || active.some(({ grant }) => !facts.enabledAdapters.has(grant.adapter.toLowerCase()))) {
    throw new Error("The current plan requires enabled swap adapters.");
  }
  const settings = { ...facts.settings, resumeNonce: facts.settings.resumeNonce + 1 };
  const priceChecks = validateSignedPlanGrants(settings, active.map(({ grant, routeHashes }) => params(grant, routeHashes, grant.expiry, grant.totalBudget)), {
    chainId: config.id, nowSeconds: state.nowSeconds, stableDecimals: facts.stableDecimals,
    tokens: facts.permitTokens, guardedAdapters: facts.guardedAdapters,
  });
  return { ...withSettings(state, buildSettingsOnlyTransaction(state.address, adapter, settings)), settings, priceChecks };
}

/** Withdraw every known balance to the current owner in one call. The preview lists each transfer. */
export function buildWithdrawEverything(state: Pick<VaultState, "address" | "owner" | "tokens" | "nativeBalance">) {
  if (!isAddress(state.owner, { strict: false }) || sameToken(state.owner, zeroAddress) || sameToken(state.owner, state.address)) {
    throw new Error("Read the vault’s current owner before withdrawing.");
  }
  const seen = new Set<string>();
  const withdrawals: { token: Address; amount: bigint; recipient: Address }[] = [];
  const calls: MoneyCall[] = [];
  for (const { address, balance } of state.tokens) {
    const key = address.toLowerCase();
    if (seen.has(key) || !isAddress(address, { strict: false }) || sameToken(address, zeroAddress) || balance === undefined || balance < 0n || balance > maxUint256) {
      throw new Error("Read distinct, complete token balances before withdrawing everything.");
    }
    seen.add(key);
    if (balance === 0n) continue;
    withdrawals.push({ token: address, amount: balance, recipient: state.owner });
    calls.push({ functionName: "withdraw", data: encodeFunctionData({ abi: frogVaultAbi, functionName: "withdraw", args: [address, state.owner, balance] }) });
  }
  const native = state.nativeBalance;
  if (native === undefined || native < 0n || native > maxUint256) throw new Error("Read the native balance before withdrawing everything.");
  if (native > 0n) {
    withdrawals.push({ token: zeroAddress, amount: native, recipient: state.owner });
    calls.push({ functionName: "ownerExecute", data: encodeOwnerExecute([{ target: state.owner, value: native, data: "0x" }]) });
  }
  if (calls.length === 0) throw new Error("There is no balance to withdraw.");
  return { ...action(state, encodeMulticall(calls.map(({ data }) => data)), calls), withdrawals };
}

export function simulateMoneyAction(client: Pick<PublicClient, "call">, review: MoneyAction, blockNumber?: bigint) {
  return client.call({
    to: review.vault, account: review.owner, data: review.data, value: review.value,
    ...(blockNumber === undefined ? {} : { blockNumber }),
  });
}

type Head = Pick<Awaited<ReturnType<PublicClient["getBlock"]>>, "number" | "hash" | "timestamp">;
const STALE_RENEWAL = "The plan or its grant usage changed. Reopen the review to use the latest figures.";
const MAX_RENEWAL_SIMULATIONS = 3;

async function assertRenewalGrants(client: PublicClient, snapshot: RenewalSnapshot, head: Head) {
  const { request, operator, reviewedAt, liveGrantIds, originals, priceReview } = snapshot;
  if (head.number === null || !head.hash || head.timestamp < reviewedAt) throw new Error("Could not verify the current vault state. Review again.");
  const blockNumber = head.number;
  const vault = request.to;
  const contract = { address: vault, abi: frogVaultAbi, blockNumber } as const;
  const [owner, firstGrantId, grants] = await Promise.all([
    client.readContract({ ...contract, functionName: "owner" }),
    client.readContract({ ...contract, functionName: "nextGrantId" }),
    Promise.all(originals.map(({ id }) => readGrantAuthority(client, vault, id, blockNumber))),
  ]);
  if (!sameToken(owner, request.account)) throw new Error("The vault owner changed. Reopen the review.");
  for (let i = 0; i < grants.length; i++) {
    const current = grants[i];
    const before = originals[i];
    if (!(["operator", "adapter", "tokenIn", "tokenOut"] as const).every((key) => sameToken(current[key], before[key])) ||
        !(["spent", "totalBudget", "maxAmountPerTrade", "expiry", "revoked", "maxExecutionsPerWindow", "windowSeconds"] as const)
          .every((key) => current[key] === before[key])) throw new Error(STALE_RENEWAL);
  }
  const addresses = new Set(priceReview.replacementGrants.flatMap(({ tokenIn, tokenOut }) => [tokenIn, tokenOut]));
  const [live, tokens] = await Promise.all([
    readLiveHireGrantIds(client, { vault, operator, snapshot: { blockNumber, firstGrantId, nowSeconds: head.timestamp } }),
    Promise.all([...addresses].map(async (address) => ({
      address, ...await client.readContract({ ...contract, functionName: "getToken", args: [address] }),
    }))),
  ]);
  if (!live || live.length !== liveGrantIds.length || live.some((id, i) => id !== liveGrantIds[i])) throw new Error(STALE_RENEWAL);
  const checks = validateSignedPlanGrants(priceReview.settings, priceReview.replacementGrants, {
    chainId: request.chainId, nowSeconds: head.timestamp, stableDecimals: priceReview.stableDecimals, tokens,
    guardedAdapters: priceReview.guardedAdapters,
  });
  if (checks.some(({ code, path }) => !priceReview.checks.some((shown) => shown.code === code && shown.path === path))) {
    throw new Error("The plan’s price protection changed. Reopen the review before signing.");
  }
  return blockNumber;
}

/** Guard the wallet write for Extend and Set a new end date. Never rebuild different calldata at sign time. */
export async function signMoneyRenewal<T>(client: PublicClient, review: MoneyRenewal, send: (request: MoneyRenewalWrite) => Promise<T>): Promise<T> {
  const snapshot = renewalSnapshots.get(review);
  if (!snapshot) throw new Error("Build and review a fresh money action before signing.");
  const { request } = snapshot;
  const checkReview = () => {
    if (review.data !== request.data || review.transaction.data !== request.data || review.transaction.settingsHash !== snapshot.settingsHash ||
        !sameToken(review.vault, request.to) || !sameToken(review.owner, request.account) || review.value !== request.value) {
      throw new Error("The money action changed. Reopen the review.");
    }
  };
  checkReview();
  const getHead = () => client.getBlock({ blockTag: "latest", includeTransactions: false });
  const [initialHead, chainId] = await Promise.all([getHead(), client.getChainId()]);
  if (chainId !== request.chainId) throw new Error("The renewal is for a different network. Reopen the review.");
  const reviewedAction = { ...review, vault: request.to, owner: request.account, data: request.data, value: request.value };
  let head = initialHead;
  for (let attempt = 0; attempt < MAX_RENEWAL_SIMULATIONS; attempt++) {
    const blockNumber = await assertRenewalGrants(client, snapshot, head);
    await simulateMoneyAction(client, reviewedAction, blockNumber);
    const latest = await getHead();
    if (latest.hash === head.hash) {
      checkReview();
      return send({ ...request });
    }
    head = latest;
  }
  throw new Error("Try signing again in a moment.");
}
