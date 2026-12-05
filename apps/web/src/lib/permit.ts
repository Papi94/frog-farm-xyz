import { DEFAULT_MAX_FEED_AGE_SECONDS, DEFAULT_SPREAD_BPS, MAX_TOKEN_SPREAD_BPS, type ChainConfig } from "@/config/chains";
import { type Hex } from "viem";
import type { ActivityItem, GrantView, VaultState } from "./chainReads";
import { formatDuration, formatTokenAmount, formatUtc, parseAmount } from "./format";
import { formatBpsPercent } from "./protections";
import { tokenMeta } from "./tokens";
import { DEFAULT_MAX_EXECUTIONS_PER_WINDOW, DEFAULT_WINDOW_SECONDS, type GrantParamsInput, type TokenConfigInput } from "./vaultCalls";
import { parseRateLimit, WINDOW_PRESETS, type WizardForm, type WizardSide } from "./wizard";

export const PERMIT_PRESETS = {
  Careful: { expiryDays: "3", runs: "2", buy: ["25", "100"], sell: ["0.25", "2"] },
  Standard: { expiryDays: "30", runs: String(DEFAULT_MAX_EXECUTIONS_PER_WINDOW), buy: ["100", "500"], sell: ["1", "5"] },
  Busy: { expiryDays: "30", runs: String(DEFAULT_MAX_EXECUTIONS_PER_WINDOW), buy: ["250", "1000"], sell: ["2", "10"] },
} as const;

export type PermitPreset = keyof typeof PERMIT_PRESETS;

export function applyPermitPreset(form: WizardForm, preset: PermitPreset) {
  const { expiryDays, runs, buy, sell } = PERMIT_PRESETS[preset];
  form.grant.expiryDays = expiryDays;
  const assetDecimals = form.tokens.find((token) => token.address.toLowerCase() === form.grant.stockToken.toLowerCase())?.decimals ?? 0;
  const sellLimits = parseAmount(sell[0], assetDecimals) === undefined ? ["1", sell[1]] as const : sell;
  for (const [side, [perTrade, budget]] of [[form.grant.buy, buy], [form.grant.sell, sellLimits]] as const) {
    Object.assign(side, { perTrade, budget, maxExecutions: runs, window: "6h", customWindowHours: String(DEFAULT_WINDOW_SECONDS / 3600) });
  }
  for (const token of form.tokens.filter((row) => row.include)) {
    Object.assign(token, {
      spreadBps: String(DEFAULT_SPREAD_BPS),
      maxAgeHours: String(DEFAULT_MAX_FEED_AGE_SECONDS / 3600),
      disableOracle: false,
      confirmDisable: false,
    });
  }
}

export type PermitLimits = Pick<GrantParamsInput, "maxAmountPerTrade" | "totalBudget" | "maxExecutionsPerWindow" | "windowSeconds">;

export function readPermitLimits(side: WizardSide, decimals?: number): PermitLimits | undefined {
  if (decimals === undefined) return undefined;
  const maxAmountPerTrade = parseAmount(side.perTrade, decimals);
  const totalBudget = parseAmount(side.budget, decimals);
  const { maxExecutionsPerWindow, windowSeconds } = parseRateLimit(side);
  if (!maxAmountPerTrade || !totalBudget || maxAmountPerTrade > totalBudget || !maxExecutionsPerWindow || !windowSeconds) return undefined;
  return { maxAmountPerTrade, totalBudget, maxExecutionsPerWindow, windowSeconds };
}

/** Editable values are derived from raw limits, including non-preset windows. */
export function editPermitLimits(limits: PermitLimits, decimals: number): WizardSide {
  const preset = WINDOW_PRESETS.find((window) => window.seconds === limits.windowSeconds);
  return {
    enabled: true,
    perTrade: formatTokenAmount(limits.maxAmountPerTrade, decimals),
    budget: formatTokenAmount(limits.totalBudget, decimals),
    maxExecutions: String(limits.maxExecutionsPerWindow),
    window: preset?.id ?? "custom",
    customWindowHours: String(limits.windowSeconds / 3600),
  };
}

/**
 * The on-chain price protection of a permit's token pair. "unprotected" means the vault's price check is off for a
 * token, so the vault enforces no Chainlink floor: it is a supported owner choice, and Farmhands then bound each trade's
 * minimum output by a fresh venue quote less the owner's slippage limit. The kind name stays for existing consumers.
 */
export type PermitProtection =
  | { kind: "protected"; spreadBps: number }
  | { kind: "unprotected" }
  | { kind: "unknown" };

type OracleSetting = Pick<TokenConfigInput, "oracleCheckDisabled" | "maxSpreadBps">;

export function permitProtection(first?: OracleSetting, second?: OracleSetting): PermitProtection {
  if (first?.oracleCheckDisabled || second?.oracleCheckDisabled) return { kind: "unprotected" };
  const valid = (spread: number) => Number.isInteger(spread) && spread >= 0 && spread <= MAX_TOKEN_SPREAD_BPS;
  if (!first || !second || !valid(first.maxSpreadBps) || !valid(second.maxSpreadBps)) return { kind: "unknown" };
  return { kind: "protected", spreadBps: first.maxSpreadBps + second.maxSpreadBps };
}

export function protectionText(protection: PermitProtection): string {
  switch (protection.kind) {
    case "unprotected": return "Price check off. The vault does not compare trades with Chainlink, so Farmhands bound each trade by a fresh venue quote less your slippage limit.";
    case "unknown": return "The price check could not be read.";
    case "protected": return `Price check: up to ${formatBpsPercent(protection.spreadBps)} below Chainlink for the pair.`;
  }
}

/**
 * The price check for one grant in the Protections tab's terms: the pair figure first, then each token's own
 * spread, from the same on-chain token settings the vault enforces. With a token's check off it names that token
 * and the same bound the Protections tab states. Unknown settings fall back to protectionText.
 */
export function grantPriceCheckText(grant: GrantView, state: VaultState, config: ChainConfig): string {
  const protection = grantPermitProtection(grant, state);
  const setting = (address: string) => state.tokens.find((token) => token.address.toLowerCase() === address.toLowerCase())?.config;
  const input = tokenMeta(state, grant.tokenIn, config);
  const output = tokenMeta(state, grant.tokenOut, config);
  if (protection.kind === "protected") {
    const inBps = setting(grant.tokenIn)!.maxSpreadBps;
    const outBps = setting(grant.tokenOut)!.maxSpreadBps;
    const perToken = inBps === outBps
      ? `${formatBpsPercent(inBps)} per token`
      : `${formatBpsPercent(inBps)} for ${input.symbol} · ${formatBpsPercent(outBps)} for ${output.symbol}`;
    return `Price check: up to ${formatBpsPercent(protection.spreadBps)} below Chainlink · ${perToken}`;
  }
  if (protection.kind === "unprotected") {
    const off = [grant.tokenIn, grant.tokenOut]
      .filter((address) => setting(address)?.oracleCheckDisabled)
      .map((address) => tokenMeta(state, address, config).symbol);
    return `Price check off for ${off.join(" and ")}. The vault does not compare these trades with Chainlink, so Farmhands bound each trade by a fresh venue quote less your slippage limit.`;
  }
  return protectionText(protection);
}

type PermitToken = { symbol: string; decimals?: number };

/** The same formatter reads both an exact transaction grant and a grant recorded on-chain. */
export function permitSentence({
  name, limits, input, output, expiry, side,
}: {
  name: string;
  limits: PermitLimits;
  input: PermitToken;
  output: PermitToken;
  expiry: bigint | { days: string; at: bigint };
  side?: "buy" | "sell";
}): string {
  const amount = (raw: bigint) => input.decimals === undefined
    ? `${raw} raw units of ${input.symbol}`
    : formatTokenAmount(raw, input.decimals, input.symbol);
  const trade = side === "buy"
    ? `buy ${output.symbol} with up to ${amount(limits.maxAmountPerTrade)}`
    : `${side === "sell" ? "sell" : "swap"} up to ${amount(limits.maxAmountPerTrade)} for ${output.symbol}`;
  const window = limits.windowSeconds % 3600 === 0
    ? `${limits.windowSeconds / 3600}-hour`
    : formatDuration(limits.windowSeconds);
  const until = typeof expiry === "bigint"
    ? `until ${formatUtc(expiry).replace("T", " ").replace("Z", " UTC")}`
    : `for ${expiry.days} ${Number(expiry.days) === 1 ? "day" : "days"} (until ${formatUtc(expiry.at).replace("T", " ").replace("Z", " UTC")})`;
  return `${name} may ${trade} per trade, spend up to ${amount(limits.totalBudget)} in total, and make up to ${limits.maxExecutionsPerWindow} trades in each ${window} window, ${until}.`;
}

export function grantPermitProtection(grant: GrantView, state: VaultState): PermitProtection {
  const setting = (address: string) => state.tokens.find((token) => token.address.toLowerCase() === address.toLowerCase())?.config;
  return permitProtection(setting(grant.tokenIn), setting(grant.tokenOut));
}

export function storedPermitSentence(name: string, grant: PermitLimits & Pick<GrantParamsInput, "tokenIn" | "tokenOut" | "expiry">, state: VaultState, config: ChainConfig): string {
  return permitSentence({
    name,
    limits: grant,
    input: tokenMeta(state, grant.tokenIn, config),
    output: tokenMeta(state, grant.tokenOut, config),
    expiry: grant.expiry,
  });
}

export function replacementPermitDiff(original: GrantView, replacement: GrantParamsInput, state: VaultState, config: ChainConfig) {
  return {
    before: storedPermitSentence("Your agent", original, state, config),
    after: storedPermitSentence("Your agent", replacement, state, config),
  };
}

/** Replacements keep the operator, adapter, pair and the entire original route set. */
export function grantCreationRoutes(grant: GrantView, activity: readonly ActivityItem[]): Hex[] | undefined {
  const args = activity.find((event) => event.kind === "GrantCreated" && event.args.grantId === grant.id)?.args;
  const routes = args?.routeHashes;
  if (
    !args || !Array.isArray(routes) || routes.length === 0 ||
    !routes.every((route) => typeof route === "string" && /^0x[\da-f]{64}$/i.test(route)) ||
    !(["operator", "adapter", "tokenIn", "tokenOut"] as const).every((key) => String(args[key]).toLowerCase() === grant[key].toLowerCase())
  ) return undefined;
  return routes;
}

export function replacementGrant(original: GrantView, limits: PermitLimits, expiry: bigint, routeHashes: Hex[]): GrantParamsInput {
  const { operator, adapter, tokenIn, tokenOut } = original;
  return { operator, adapter, tokenIn, tokenOut, ...limits, expiry, routeHashes };
}
