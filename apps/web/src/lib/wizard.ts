import { getAddress, isAddress, zeroAddress, type Address, type Hex } from "viem";
import {
  DEFAULT_SPREAD_BPS,
  defaultMaxFeedAge,
  type ChainConfig,
  type TokenInfo,
} from "@/config/chains";
import { buildStockTraderGrants, type BuiltGrant } from "@/farmhands/stockTrader";
import { parseAmount } from "./format";
import { validateSetup, type SetupInput, type TokenSettingInput } from "./vaultCalls";

/** One token in the whitelist step. Text fields hold exactly what the owner typed. */
export interface WizardTokenRow {
  address: Address;
  symbol: string;
  decimals: number | undefined;
  include: boolean;
  feed: string;
  spreadBps: string;
  maxAgeHours: string;
  /** Advanced, unsafe: only honoured together with `confirmDisable`. */
  disableOracle: boolean;
  confirmDisable: boolean;
  note?: string;
}

export interface WizardSide {
  enabled: boolean;
  perTrade: string;
  budget: string;
}

export interface WizardGrantForm {
  operator: string;
  stableToken: string;
  stockToken: string;
  fee: number;
  expiryDays: string;
  buy: WizardSide;
  sell: WizardSide;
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
  return {
    adapter: config.adapters[0]?.address ?? "",
    tokens: config.tokens.map((t) => tokenRowFrom(t, defaults.has(t.address.toLowerCase()))),
    grant: {
      operator: "",
      stableToken: st?.stableToken ?? "",
      stockToken: st?.stockToken ?? "",
      fee: st?.v3Fee ?? 3000,
      expiryDays: "30",
      buy: { enabled: true, perTrade: "100", budget: "500" },
      sell: { enabled: true, perTrade: "1", budget: "5" },
    },
  };
}

export interface WizardBuild {
  input?: SetupInput;
  grants: BuiltGrant[];
  errors: string[];
  warnings: string[];
}

const MAX_EXPIRY_DAYS = 366;

/**
 * Converts the wizard form into the exact setup batch. Returns errors instead of guessing whenever input is
 * ambiguous. A disabled oracle check without the explicit confirmation is an error.
 */
export function buildWizardSetup(
  form: WizardForm,
  ctx: {
    nowSeconds: bigint;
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
    if (row.disableOracle && !row.confirmDisable) {
      errors.push(`${label}: tick the confirmation to disable the oracle check, or re-enable it.`);
    }
    if (row.disableOracle) {
      warnings.push(`${label}: oracle check disabled. Swaps have no price protection; default Farmhands refuse it.`);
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
  const days = Number(g.expiryDays);
  if (!Number.isFinite(days) || days <= 0 || days > MAX_EXPIRY_DAYS) {
    errors.push(`Grant: expiry must be between 0 and ${MAX_EXPIRY_DAYS} days.`);
  }
  if (!g.buy.enabled && !g.sell.enabled) warnings.push("No grants selected: the batch only sets the adapter and tokens.");

  const side = (name: "Buy" | "Sell", s: WizardSide, decimals: number | undefined) => {
    if (!s.enabled) return { enabled: false, maxAmountPerTrade: 0n, totalBudget: 0n };
    if (decimals === undefined) {
      errors.push(`${name}: input token decimals are unknown.`);
      return { enabled: true, maxAmountPerTrade: 0n, totalBudget: 0n };
    }
    const perTrade = parseAmount(s.perTrade, decimals);
    const budget = parseAmount(s.budget, decimals);
    if (perTrade === undefined) errors.push(`${name}: per-trade cap is not a valid amount (max ${decimals} decimals).`);
    if (budget === undefined) errors.push(`${name}: budget is not a valid amount (max ${decimals} decimals).`);
    return { enabled: true, maxAmountPerTrade: perTrade ?? 0n, totalBudget: budget ?? 0n };
  };
  const buy = side("Buy", g.buy, stable?.decimals);
  const sell = side("Sell", g.sell, stock?.decimals);

  if (ctx.owner && isAddress(operator, { strict: false }) && operator.toLowerCase() === ctx.owner.toLowerCase()) {
    warnings.push("The operator is your own owner wallet. Farmhands should use a separate operator key.");
  }
  if (ctx.vault && operator.toLowerCase() === ctx.vault.toLowerCase()) errors.push("Grant: the operator cannot be the vault.");

  if (errors.length > 0 || !stable || !stock) return { grants: [], errors, warnings };

  let grants: BuiltGrant[] = [];
  try {
    grants = buildStockTraderGrants({
      operator: getAddress(operator),
      adapter: getAddress(adapter),
      stableToken: stable.address,
      stockToken: stock.address,
      fee: g.fee,
      expiry: ctx.nowSeconds + BigInt(Math.round(days * 86_400)),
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
