import { getAddress, isAddress, zeroAddress, type Address, type Hex } from "viem";
import {
  DEFAULT_SPREAD_BPS,
  defaultMaxFeedAge,
  type ChainConfig,
  type TokenInfo,
} from "@/config/chains";
import { buildStockTraderGrants, type BuiltGrant, type StockTraderRoute } from "@/farmhands/stockTrader";
import { parseAmount } from "./format";
import type { RouteEncoding } from "./route";
import {
  DEFAULT_MAX_EXECUTIONS_PER_WINDOW,
  DEFAULT_WINDOW_SECONDS,
  exceedsDefaultRate,
  validateSetup,
  type SetupInput,
  type TokenSettingInput,
} from "./vaultCalls";

/** One token in the whitelist step. Text fields hold exactly what the owner typed. */
export interface WizardTokenRow {
  address: Address;
  symbol: string;
  decimals: number | undefined;
  include: boolean;
  feed: string;
  spreadBps: string;
  maxAgeHours: string;
  /** Owner choice: when true, disables the vault's Chainlink price check for this token. */
  disableOracle: boolean;
  /** Legacy field kept for compatibility; toggling the price check off requires no second confirmation box. */
  confirmDisable: boolean;
  note?: string;
}

/** Rate-limit window presets in the grant step. "custom" takes a number of hours. */
export const WINDOW_PRESETS = [
  { id: "1h", label: "1 hour", seconds: 3_600 },
  { id: "6h", label: "6 hours", seconds: DEFAULT_WINDOW_SECONDS },
  { id: "24h", label: "24 hours", seconds: 86_400 },
] as const;

export type WindowChoice = (typeof WINDOW_PRESETS)[number]["id"] | "custom";

export interface WizardSide {
  enabled: boolean;
  perTrade: string;
  budget: string;
  /** "Max executions" per window, as typed. */
  maxExecutions: string;
  window: WindowChoice;
  /** Used only when `window` is "custom". */
  customWindowHours: string;
}

export interface WizardGrantForm {
  operator: string;
  stableToken: string;
  stockToken: string;
  /** Route format of the selected adapter. Follows the adapter when it is in the chain config. */
  routeEncoding: RouteEncoding;
  /** Uniswap v3 pool fee, for v3 path routes. */
  fee: number;
  /** Index into the chain's configured v4 pools, for PoolKey routes. */
  v4Pool: number;
  expiryDays: string;
  buy: WizardSide;
  sell: WizardSide;
}

export function defaultSide(perTrade: string, budget: string): WizardSide {
  return {
    enabled: true,
    perTrade,
    budget,
    maxExecutions: String(DEFAULT_MAX_EXECUTIONS_PER_WINDOW),
    window: "6h",
    customWindowHours: "12",
  };
}

const MAX_UINT32 = 0xffff_ffff;

/** Parses a side's rate limit. Returns errors instead of guessing. */
export function parseRateLimit(
  side: Pick<WizardSide, "maxExecutions" | "window" | "customWindowHours">,
): { maxExecutionsPerWindow?: number; windowSeconds?: number; errors: string[] } {
  const errors: string[] = [];
  const text = side.maxExecutions.trim();
  const max = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isInteger(max) || max < 1 || max > MAX_UINT32) errors.push("max executions must be a whole number of at least 1.");
  let windowSeconds: number | undefined;
  if (side.window === "custom") {
    const hoursText = side.customWindowHours.trim();
    const hours = /^\d+(\.\d+)?$/.test(hoursText) ? Number(hoursText) : Number.NaN;
    const seconds = Math.round(hours * 3600);
    if (!Number.isFinite(hours) || seconds < 1 || seconds > MAX_UINT32) {
      errors.push("custom window must be a positive number of hours (at most about 136 years).");
    } else {
      windowSeconds = seconds;
    }
  } else {
    windowSeconds = WINDOW_PRESETS.find((w) => w.id === side.window)?.seconds;
    if (windowSeconds === undefined) errors.push("choose a rate-limit window.");
  }
  return { maxExecutionsPerWindow: errors.length === 0 ? max : undefined, windowSeconds, errors };
}

export interface WizardForm {
  adapter: string;
  tokens: WizardTokenRow[];
  grant: WizardGrantForm;
}

export function tokenRowFrom(token: TokenInfo, include: boolean): WizardTokenRow {
  return {
    address: token.address,
    symbol: token.symbol,
    decimals: token.decimals,
    include,
    feed: token.feed?.address ?? "",
    spreadBps: String(DEFAULT_SPREAD_BPS),
    maxAgeHours: String(defaultMaxFeedAge(token.feed) / 3600),
    disableOracle: false,
    confirmDisable: false,
    note: token.note,
  };
}

export function initialWizardForm(config: ChainConfig): WizardForm {
  const st = config.stockTrader;
  const defaults = new Set([st?.stableToken.toLowerCase(), st?.stockToken.toLowerCase()]);
  const adapter = config.adapters[0];
  return {
    adapter: adapter?.address ?? "",
    tokens: config.tokens.map((t) => tokenRowFrom(t, defaults.has(t.address.toLowerCase()))),
    grant: {
      operator: "",
      stableToken: st?.stableToken ?? "",
      stockToken: st?.stockToken ?? "",
      routeEncoding: adapter?.routeEncoding ?? "uniswap-v3-path",
      fee: st?.v3Fee ?? 3000,
      v4Pool: 0,
      expiryDays: "30",
      buy: defaultSide("100", "500"),
      sell: defaultSide("1", "5"),
    },
  };
}

/** The route the grant step builds, or an error when the chosen encoding has no matching configuration. */
export function wizardRoute(form: WizardGrantForm, config?: ChainConfig): StockTraderRoute | { error: string } {
  if (form.routeEncoding === "uniswap-v3-path") return { encoding: "uniswap-v3-path", fee: form.fee };
  if (form.routeEncoding === "token-pair") return { encoding: "token-pair" };
  const pool = config?.uniswapV4?.pools[form.v4Pool];
  if (!pool) return { error: "Route: choose a configured Uniswap v4 pool." };
  return { encoding: "uniswap-v4-poolkey", key: pool.key };
}

export interface WizardBuild {
  input?: SetupInput;
  grants: BuiltGrant[];
  errors: string[];
  warnings: string[];
}

const MAX_EXPIRY_DAYS = 366;

export function wizardExpiry(days: string, nowSeconds: bigint): bigint | undefined {
  const duration = Number(days);
  if (!Number.isFinite(duration) || duration <= 0 || duration > MAX_EXPIRY_DAYS) return undefined;
  return nowSeconds + BigInt(Math.round(duration * 86_400));
}

/**
 * Converts the wizard form into the exact setup batch. Returns errors instead of guessing whenever input is
 * ambiguous. Turning off a token's price check adds a plain warning and preserves the review-before-sign flow.
 */
export function buildWizardSetup(
  form: WizardForm,
  ctx: {
    nowSeconds: bigint;
    config?: ChainConfig;
    owner?: Address;
    vault?: Address;
    existingAllowedTokens?: ReadonlySet<string>;
    existingEnabledAdapters?: ReadonlySet<string>;
  },
): WizardBuild {
  const errors: string[] = [];
  const warnings: string[] = [];

  const adapter = form.adapter.trim();
  if (!isAddress(adapter, { strict: false })) errors.push("Adapter: enter the adapter contract address.");

  const tokens: TokenSettingInput[] = [];
  const included = form.tokens.filter((t) => t.include);
  for (const row of included) {
    const label = row.symbol || row.address;
    const spread = Number(row.spreadBps);
    const hours = Number(row.maxAgeHours);
    const feedText = row.feed.trim();
    let feed: Address = zeroAddress;
    if (feedText) {
      if (isAddress(feedText, { strict: false })) feed = getAddress(feedText);
      else errors.push(`${label}: feed is not an address.`);
    } else if (!row.disableOracle) {
      errors.push(`${label}: enter the Chainlink USD feed for this token.`);
    }
    if (row.spreadBps.trim() === "" || !Number.isInteger(spread)) errors.push(`${label}: max spread must be whole bps.`);
    if (row.maxAgeHours.trim() === "" || !Number.isFinite(hours) || hours <= 0) {
      errors.push(`${label}: max feed age must be a positive number of hours.`);
    }
    if (row.disableOracle) {
      warnings.push(`${label}: price check off. The vault sets no oracle floor; Farmhands bound each trade by a fresh venue quote less your slippage limit.`);
    } else if (Number.isInteger(spread) && spread > DEFAULT_SPREAD_BPS) {
      warnings.push(`${label}: spread above ${DEFAULT_SPREAD_BPS} bps; default Farmhands refuse it.`);
    }
    tokens.push({
      token: row.address,
      config: {
        allowed: true,
        oracleCheckDisabled: row.disableOracle,
        feed,
        maxSpreadBps: Number.isInteger(spread) ? spread : 0,
        maxStaleness: Number.isFinite(hours) && hours > 0 ? Math.round(hours * 3600) : 0,
      },
    });
  }

  const g = form.grant;
  const operator = g.operator.trim();
  if (!isAddress(operator, { strict: false })) errors.push("Grant: enter the Farmhand operator address.");
  const findIncluded = (a: string) => included.find((t) => t.address.toLowerCase() === a.toLowerCase());
  const stable = findIncluded(g.stableToken);
  const stock = findIncluded(g.stockToken);
  if (!stable) errors.push("Grant: choose a stable token from the whitelisted tokens.");
  if (!stock) errors.push("Grant: choose a stock token from the whitelisted tokens.");
  const expiry = wizardExpiry(g.expiryDays, ctx.nowSeconds);
  if (expiry === undefined) {
    errors.push(`Grant: expiry must be between 0 and ${MAX_EXPIRY_DAYS} days.`);
  }
  if (!g.buy.enabled && !g.sell.enabled) warnings.push("No grants selected: the batch only sets the adapter and tokens.");

  const side = (name: "Buy" | "Sell", s: WizardSide, decimals: number | undefined) => {
    const off = { enabled: false, maxAmountPerTrade: 0n, totalBudget: 0n, maxExecutionsPerWindow: 0, windowSeconds: 0 };
    if (!s.enabled) return off;
    const rate = parseRateLimit(s);
    for (const e of rate.errors) errors.push(`${name}: ${e}`);
    const maxExecutionsPerWindow = rate.maxExecutionsPerWindow ?? 0;
    const windowSeconds = rate.windowSeconds ?? 0;
    if (rate.errors.length === 0 && exceedsDefaultRate(maxExecutionsPerWindow, windowSeconds)) {
      warnings.push(
        `${name}: rate limit is above the recommended ${DEFAULT_MAX_EXECUTIONS_PER_WINDOW} executions per ${DEFAULT_WINDOW_SECONDS / 3600} hours.`,
      );
    }
    if (decimals === undefined) {
      errors.push(`${name}: input token decimals are unknown.`);
      return { ...off, enabled: true, maxExecutionsPerWindow, windowSeconds };
    }
    const perTrade = parseAmount(s.perTrade, decimals);
    const budget = parseAmount(s.budget, decimals);
    if (perTrade === undefined) errors.push(`${name}: per-trade cap is not a valid amount (max ${decimals} decimals).`);
    if (budget === undefined) errors.push(`${name}: budget is not a valid amount (max ${decimals} decimals).`);
    return { enabled: true, maxAmountPerTrade: perTrade ?? 0n, totalBudget: budget ?? 0n, maxExecutionsPerWindow, windowSeconds };
  };
  const buy = side("Buy", g.buy, stable?.decimals);
  const sell = side("Sell", g.sell, stock?.decimals);

  if (ctx.owner && isAddress(operator, { strict: false }) && operator.toLowerCase() === ctx.owner.toLowerCase()) {
    warnings.push("The operator is your own owner wallet. Farmhands should use a separate operator key.");
  }
  if (ctx.vault && operator.toLowerCase() === ctx.vault.toLowerCase()) errors.push("Grant: the operator cannot be the vault.");

  const route = wizardRoute(g, ctx.config);
  if ("error" in route) errors.push(route.error);
  const known = ctx.config?.adapters.find((a) => a.address.toLowerCase() === adapter.toLowerCase());
  if (known && known.routeEncoding !== g.routeEncoding) {
    errors.push(`Route: ${known.label} expects ${known.routeEncoding} routes, not ${g.routeEncoding}.`);
  }
  if (known?.demoOnly) warnings.push(`${known.label} is a testnet adapter. Never enable it in a production vault.`);

  if (errors.length > 0 || !stable || !stock || expiry === undefined || "error" in route) return { grants: [], errors, warnings };

  let grants: BuiltGrant[] = [];
  try {
    grants = buildStockTraderGrants({
      operator: getAddress(operator),
      adapter: getAddress(adapter),
      stableToken: stable.address,
      stockToken: stock.address,
      route,
      expiry,
      buy,
      sell,
    });
  } catch (e) {
    errors.push(`Route: ${e instanceof Error ? e.message : String(e)}`);
    return { grants: [], errors, warnings };
  }

  const input: SetupInput = {
    adapter: getAddress(adapter),
    adapterEnabled: true,
    tokens,
    grants: grants.map((b) => b.params),
  };
  errors.push(
    ...validateSetup(input, {
      nowSeconds: ctx.nowSeconds,
      existingAllowedTokens: ctx.existingAllowedTokens,
      existingEnabledAdapters: ctx.existingEnabledAdapters,
    }),
  );
  return { input: errors.length === 0 ? input : undefined, grants, errors, warnings };
}

export function routesByHash(grants: readonly BuiltGrant[]): Map<string, Hex> {
  return new Map(grants.map((g) => [g.params.routeHashes[0].toLowerCase(), g.route]));
}

/** Seconds for a side's chosen window, for labels. Undefined when the custom value is invalid. */
export function windowSecondsOf(side: Pick<WizardSide, "maxExecutions" | "window" | "customWindowHours">): number | undefined {
  return parseRateLimit({ ...side, maxExecutions: "1" }).windowSeconds;
}
