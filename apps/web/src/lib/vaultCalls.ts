import {
  decodeFunctionData,
  decodeFunctionResult,
  encodeFunctionData,
  isAddress,
  isHex,
  size,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { frogVaultAbi } from "@/abi";
import { MAX_FEED_AGE_SECONDS, MAX_TOKEN_SPREAD_BPS } from "@/config/chains";

/** Mirrors FrogVault.TokenConfig. */
export interface TokenConfigInput {
  allowed: boolean;
  oracleCheckDisabled: boolean;
  feed: Address;
  maxSpreadBps: number;
  maxStaleness: number;
}

/** Mirrors FrogVault.TokenSetting. */
export interface TokenSettingInput {
  token: Address;
  config: TokenConfigInput;
}

/** Mirrors FrogVault.GrantParams. */
export interface GrantParamsInput {
  operator: Address;
  adapter: Address;
  tokenIn: Address;
  tokenOut: Address;
  maxAmountPerTrade: bigint;
  totalBudget: bigint;
  expiry: bigint;
  /** Successful executions allowed per window (FrogVault rejects zero). */
  maxExecutionsPerWindow: number;
  /** Fixed window length in seconds (FrogVault rejects zero). */
  windowSeconds: number;
  routeHashes: Hex[];
}

/** Recommended rate limit (design.md): 4 executions per 6-hour window. */
export const DEFAULT_MAX_EXECUTIONS_PER_WINDOW = 4;
export const DEFAULT_WINDOW_SECONDS = 6 * 60 * 60;

/** True when a rate limit allows more executions per second than the recommended 4 per 6 hours. */
export function exceedsDefaultRate(maxExecutionsPerWindow: number, windowSeconds: number): boolean {
  return maxExecutionsPerWindow * DEFAULT_WINDOW_SECONDS > DEFAULT_MAX_EXECUTIONS_PER_WINDOW * windowSeconds;
}

export type SetupFunctionName = "setAdapter" | "setTokens" | "grant";

export interface VaultCall {
  functionName: SetupFunctionName | "revoke";
  data: Hex;
}

export interface SetupInput {
  adapter: Address;
  adapterEnabled: boolean;
  tokens: TokenSettingInput[];
  grants: GrantParamsInput[];
}

const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffff_ffff;
const MAX_UINT64 = (1n << 64n) - 1n;
const MAX_UINT256 = (1n << 256n) - 1n;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const isZeroOrInvalid = (a: string) => !isAddress(a, { strict: false }) || same(a, zeroAddress);

/** Checks a token setting against the rules FrogVault.setTokens enforces, plus ABI type bounds. */
export function validateTokenSetting(setting: TokenSettingInput): string[] {
  const errors: string[] = [];
  const c = setting.config;
  if (isZeroOrInvalid(setting.token)) errors.push("Token address is missing or zero.");
  if (!Number.isInteger(c.maxSpreadBps) || c.maxSpreadBps < 0 || c.maxSpreadBps > MAX_UINT16) {
    errors.push("Max spread must be an integer number of bps.");
  }
  if (!Number.isInteger(c.maxStaleness) || c.maxStaleness < 0 || c.maxStaleness > MAX_UINT32) {
    errors.push("Max feed age must be a whole number of seconds.");
  }
  if (!isAddress(c.feed, { strict: false })) errors.push("Feed must be an address.");
  if (c.allowed && !c.oracleCheckDisabled) {
    if (same(c.feed, zeroAddress)) errors.push("An oracle-checked token needs a Chainlink feed.");
    if (c.maxStaleness === 0) errors.push("An oracle-checked token needs a non-zero max feed age.");
    if (c.maxStaleness > MAX_FEED_AGE_SECONDS) {
      errors.push(`Max feed age is above the contract cap of ${MAX_FEED_AGE_SECONDS} seconds.`);
    }
    if (c.maxSpreadBps > MAX_TOKEN_SPREAD_BPS) {
      errors.push(`Max spread is above the contract cap of ${MAX_TOKEN_SPREAD_BPS} bps.`);
    }
  }
  return errors;
}

export interface GrantValidationContext {
  nowSeconds: bigint;
  /** Tokens whitelisted when the grant call runs (existing settings plus earlier calls in the batch). */
  allowedTokens: ReadonlySet<string>;
  /** Adapters enabled when the grant call runs. */
  enabledAdapters: ReadonlySet<string>;
}

/** Checks grant parameters against the rules FrogVault.grant enforces, plus ABI type bounds. */
export function validateGrant(p: GrantParamsInput, ctx: GrantValidationContext): string[] {
  const errors: string[] = [];
  if (isZeroOrInvalid(p.operator)) errors.push("Operator address is missing or zero.");
  if (isZeroOrInvalid(p.adapter)) errors.push("Adapter address is missing or zero.");
  if (isZeroOrInvalid(p.tokenIn)) errors.push("Input token is missing or zero.");
  if (isZeroOrInvalid(p.tokenOut)) errors.push("Output token is missing or zero.");
  if (!isZeroOrInvalid(p.tokenIn) && !isZeroOrInvalid(p.tokenOut) && same(p.tokenIn, p.tokenOut)) {
    errors.push("Input and output tokens must differ.");
  }
  if (p.maxAmountPerTrade <= 0n) errors.push("Per-trade cap must be above zero.");
  if (p.totalBudget > MAX_UINT256 || p.maxAmountPerTrade > MAX_UINT256) errors.push("Amount exceeds uint256.");
  if (p.maxAmountPerTrade > p.totalBudget) errors.push("Per-trade cap cannot exceed the total budget.");
  if (p.expiry > MAX_UINT64) errors.push("Expiry exceeds uint64.");
  if (p.expiry <= ctx.nowSeconds) errors.push("Expiry must be in the future.");
  if (!Number.isInteger(p.maxExecutionsPerWindow) || p.maxExecutionsPerWindow < 1 || p.maxExecutionsPerWindow > MAX_UINT32) {
    errors.push("Max executions per window must be a whole number from 1 to 4294967295.");
  }
  if (!Number.isInteger(p.windowSeconds) || p.windowSeconds < 1 || p.windowSeconds > MAX_UINT32) {
    errors.push("Rate-limit window must be a whole number of seconds from 1 to 4294967295.");
  }
  if (p.routeHashes.length === 0) errors.push("At least one route is required.");
  for (const h of p.routeHashes) {
    if (!isHex(h) || size(h) !== 32) errors.push(`Route hash ${h} is not 32 bytes.`);
  }
  if (!isZeroOrInvalid(p.adapter) && !ctx.enabledAdapters.has(p.adapter.toLowerCase())) {
    errors.push("Adapter is not enabled.");
  }
  if (!isZeroOrInvalid(p.tokenIn) && !ctx.allowedTokens.has(p.tokenIn.toLowerCase())) {
    errors.push("Input token is not whitelisted.");
  }
  if (!isZeroOrInvalid(p.tokenOut) && !ctx.allowedTokens.has(p.tokenOut.toLowerCase())) {
    errors.push("Output token is not whitelisted.");
  }
  return errors;
}

export function encodeSetAdapter(adapter: Address, enabled: boolean): Hex {
  return encodeFunctionData({ abi: frogVaultAbi, functionName: "setAdapter", args: [adapter, enabled] });
}

export function encodeSetTokens(settings: readonly TokenSettingInput[]): Hex {
  return encodeFunctionData({
    abi: frogVaultAbi,
    functionName: "setTokens",
    args: [settings.map((s) => ({ token: s.token, config: { ...s.config } }))],
  });
}

export function encodeGrant(params: readonly GrantParamsInput[]): Hex {
  return encodeFunctionData({
    abi: frogVaultAbi,
    functionName: "grant",
    args: [params.map((p) => ({ ...p, routeHashes: [...p.routeHashes] }))],
  });
}

export function encodeRevoke(grantIds: readonly bigint[]): Hex {
  return encodeFunctionData({ abi: frogVaultAbi, functionName: "revoke", args: [[...grantIds]] });
}

export interface DecodedRevokeCall {
  grantIds: bigint[];
  /** True only when calldata is FrogVault.revoke(uint256[]) matching the exact non-empty reviewed grant IDs. */
  matchesReview: boolean;
}

/**
 * Decodes `FrogVault.revoke(uint256[])` calldata and verifies it revokes the exact grant IDs
 * displayed to the owner in the Stop / Revoke review dialog.
 */
export function decodeRevokeCall(data: Hex, expectedIds: readonly bigint[]): DecodedRevokeCall | undefined {
  try {
    const decoded = decodeFunctionData({ abi: frogVaultAbi, data });
    if (decoded.functionName !== "revoke") return undefined;
    const [rawIds] = decoded.args;
    const grantIds = [...rawIds];
    const matchesReview =
      expectedIds.length > 0 &&
      grantIds.length === expectedIds.length &&
      grantIds.every((id, index) => id === expectedIds[index]);
    return { grantIds, matchesReview };
  } catch {
    return undefined;
  }
}

export function encodePriceFloor(grantId: bigint, amountIn: bigint): Hex {
  return encodeFunctionData({ abi: frogVaultAbi, functionName: "priceFloor", args: [grantId, amountIn] });
}

export function encodeMulticall(calls: readonly Hex[]): Hex {
  return encodeFunctionData({ abi: frogVaultAbi, functionName: "multicall", args: [[...calls]] });
}

/**
 * Builds the owner setup batch in the order the vault needs it: enable the adapter, whitelist tokens, then create
 * grants (grant creation checks both).
 */
export function buildSetupCalls(input: SetupInput): VaultCall[] {
  const calls: VaultCall[] = [
    { functionName: "setAdapter", data: encodeSetAdapter(input.adapter, input.adapterEnabled) },
  ];
  if (input.tokens.length > 0) calls.push({ functionName: "setTokens", data: encodeSetTokens(input.tokens) });
  if (input.grants.length > 0) calls.push({ functionName: "grant", data: encodeGrant(input.grants) });
  return calls;
}

/** Validates the whole batch in order, as the vault would execute it. Returns errors keyed by location. */
export function validateSetup(
  input: SetupInput,
  ctx: { nowSeconds: bigint; existingAllowedTokens?: ReadonlySet<string>; existingEnabledAdapters?: ReadonlySet<string> },
): string[] {
  const errors: string[] = [];
  if (isZeroOrInvalid(input.adapter)) errors.push("setAdapter: adapter address is missing or zero.");

  const enabledAdapters = new Set(ctx.existingEnabledAdapters ?? []);
  if (!isZeroOrInvalid(input.adapter)) {
    if (input.adapterEnabled) enabledAdapters.add(input.adapter.toLowerCase());
    else enabledAdapters.delete(input.adapter.toLowerCase());
  }

  const allowedTokens = new Set(ctx.existingAllowedTokens ?? []);
  const seen = new Set<string>();
  input.tokens.forEach((s, i) => {
    for (const e of validateTokenSetting(s)) errors.push(`setTokens[${i}]: ${e}`);
    const key = s.token.toLowerCase();
    if (seen.has(key)) errors.push(`setTokens[${i}]: token appears more than once.`);
    seen.add(key);
    if (s.config.allowed) allowedTokens.add(key);
    else allowedTokens.delete(key);
  });

  input.grants.forEach((g, i) => {
    for (const e of validateGrant(g, { nowSeconds: ctx.nowSeconds, allowedTokens, enabledAdapters })) {
      errors.push(`grant[${i}]: ${e}`);
    }
  });
  return errors;
}

/**
 * Simulation batch: the setup calls followed by `priceFloor(firstGrantId + i, maxAmountPerTrade)` for every new grant.
 * Running this through `multicall` with eth_call from the owner shows the floor the vault would enforce for one
 * full-size trade right after setup, without sending anything.
 */
export function buildFloorSimulation(setupCalls: readonly VaultCall[], grants: readonly GrantParamsInput[], firstGrantId: bigint) {
  const floorCalls = grants.map((g, i) => encodePriceFloor(firstGrantId + BigInt(i), g.maxAmountPerTrade));
  return { data: encodeMulticall([...setupCalls.map((c) => c.data), ...floorCalls]), floorOffset: setupCalls.length };
}

export interface FloorResult {
  oracleChecked: boolean;
  floor: bigint;
}

/** Decodes the `priceFloor` results from a simulated multicall return value. */
export function decodeFloorSimulation(returnData: Hex, floorOffset: number): FloorResult[] {
  const results = decodeFunctionResult({ abi: frogVaultAbi, functionName: "multicall", data: returnData });
  return results.slice(floorOffset).map((r) => {
    const [oracleChecked, floor] = decodeFunctionResult({ abi: frogVaultAbi, functionName: "priceFloor", data: r });
    return { oracleChecked, floor };
  });
}
