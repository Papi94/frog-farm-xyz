import { isAddress, maxUint128, zeroAddress, type Address } from "viem";
import { DEFAULT_SPREAD_BPS, MAX_TOKEN_SPREAD_BPS } from "@/config/chains";
import { findHireAsset, sameToken, type HireRegistry, type HireToken } from "@/config/hireRegistry";
import { formatTokenAmount, parseAmount } from "@/lib/format";
import { PERMIT_PRESETS, type PermitPreset } from "@/lib/permit";
import { encodeSingleHop, encodeTokenPair, routeHash } from "@/lib/route";
import { buildSetupCalls, DEFAULT_WINDOW_SECONDS, validateSetup, type TokenSettingInput } from "@/lib/vaultCalls";
import type { BuiltGrant } from "../stockTrader";
import { ceilDivide, chainlinkPriceE8, sellGrantLimits } from "../costbasis/costbasis";
import { MAX_HIRE_ASSETS, type HireCheck, type HirePrice, type HireSnapshot } from "./chainFacts";
import { buildSettingsTransaction } from "./transaction";

const USD_DECIMALS = 6;

export type BasketAssetIntent = {
  token: string;
  /** Positive allocation weight for the comfort-level budget. */
  weight?: number;
  sides: readonly BuiltGrant["side"][];
  /** A settings-defined ceiling the comfort choice and Adjust cannot exceed. */
  capUsd?: string;
  /** A strategy buys at this size. The permit must cover it. */
  requiredBuyStable?: string;
  /** Size the take-profit cap and budget from the buy budget at hire prices. */
  sellBudgetFromBuy?: boolean;
};
export type BasketAdjust = {
  buy?: TradeAdjust;
  sell?: TradeAdjust;
  maxSpreadBps?: number;
  v3Fee?: number;
};
type TradeAdjust = {
  capUsd?: string; budgetUsd?: string; executionsPerWindow?: number;
  /** Stable-token amounts for a signed hosted buy. Never price-convert these amounts. */
  capTokens?: string; budgetTokens?: string;
};
export type BasketPermitOptions = {
  comfort: PermitPreset;
  overrides?: Readonly<Record<string, BasketAdjust>>;
  stableSpreadBps?: number;
  advancedConfirmed?: boolean;
  expiryDays?: number;
  windowSeconds?: number;
};
export type BasketPermit = {
  transaction: ReturnType<typeof buildSettingsTransaction>;
  grants: BuiltGrant[];
  tokenSettings: TokenSettingInput[];
  checks: HireCheck[];
  limits: {
    fixedWindowTradeCount: number;
    rollingSixHourTradeCount: number;
    maxReviewTradeUsd: string;
    statement: string;
  };
};

const validAddress = (value: Address) => isAddress(value, { strict: false }) && !sameToken(value, zeroAddress);

function usd(value: string): bigint {
  const parsed = parseAmount(value, USD_DECIMALS);
  if (!parsed || parsed > maxUint128) throw new Error("Trade and budget amounts must be positive USD amounts with up to six decimals.");
  return parsed;
}

function rawFromUsd(value: bigint, token: HireToken, price: HirePrice) {
  return value * 10n ** BigInt(token.decimals + price.decimals) / (price.answer * 10n ** BigInt(USD_DECIMALS));
}

export class HireSpreadConfirmationError extends Error {
  constructor(readonly token: HireToken) {
    super(`Confirm Advanced price settings to use more than 100 bps for ${token.symbol}.`);
  }
}

function tokenSetting(token: HireToken, spread: number, advancedConfirmed: boolean): TokenSettingInput {
  if (!Number.isInteger(spread) || spread < 0 || spread > MAX_TOKEN_SPREAD_BPS) throw new Error(`The ${token.symbol} price spread is invalid.`);
  if (spread > DEFAULT_SPREAD_BPS && !advancedConfirmed) throw new HireSpreadConfirmationError(token);
  return {
    token: token.address,
    config: {
      allowed: true, oracleCheckDisabled: false, feed: token.feed.address, maxSpreadBps: spread,
      maxStaleness: token.feed.heartbeatSeconds + 3_600,
    },
  };
}

/** Builds the default oracle-checked TokenSettingInput for a chain-configured token. */
export function defaultTokenSetting(token: HireToken): TokenSettingInput {
  return tokenSetting(token, DEFAULT_SPREAD_BPS, false);
}

function chooseV3Fee(registry: HireRegistry, stable: HireToken, asset: HireToken, requested?: number) {
  const fees = registry.v3Pools.filter(({ token0, token1 }) =>
    (sameToken(token0, stable.address) && sameToken(token1, asset.address)) ||
    (sameToken(token1, stable.address) && sameToken(token0, asset.address)),
  ).map(({ fee }) => fee);
  const fee = requested ?? fees[0];
  if (!fees.includes(fee)) throw new Error(`No configured v3 route exists for ${asset.symbol} and ${stable.symbol} at that fee.`);
  return fee;
}

/** Build independent raw-token grants. Dollar caps reflect the pinned prices at review time. */
export function buildBasketFromIntent(
  registry: HireRegistry, snapshot: HireSnapshot, settings: unknown, intents: readonly BasketAssetIntent[], options: BasketPermitOptions,
): BasketPermit {
  const { settlement: stable, adapter } = registry;
  if (registry.deployment !== "deployed" || !stable || !adapter) throw new Error("Farmhand hiring is not available on this chain yet.");
  const { owner, operator, vault, prices, nowSeconds } = snapshot;
  if (![owner, operator, vault, adapter.address].every(validAddress) || sameToken(operator, vault) || sameToken(operator, owner)) {
    throw new Error("Choose a Farmhand operator separate from the owner wallet and vault.");
  }
  const preset = PERMIT_PRESETS[options.comfort];
  const expiryDays = options.expiryDays ?? Number(preset.expiryDays);
  if (!Number.isInteger(expiryDays) || expiryDays < 1 || expiryDays > 365) {
    throw new Error("Expiry must be a whole number of days between 1 and 365.");
  }
  const windowSeconds = options.windowSeconds ?? DEFAULT_WINDOW_SECONDS;
  if (!Number.isInteger(windowSeconds) || windowSeconds < 3_600 || windowSeconds > 168 * 3_600) {
    throw new Error("Rate window must be between 1 and 168 hours.");
  }
  const advanced = options.advancedConfirmed === true;
  const seen = new Set<string>();
  const assets = intents.map((intent) => {
    const asset = findHireAsset(registry, intent.token);
    if (!asset) throw new Error("Choose basket assets from this chain’s token registry.");
    const key = asset.address.toLowerCase();
    if (seen.has(key)) throw new Error(`${asset.symbol} already appears in the basket.`);
    seen.add(key);
    const override = options.overrides?.[key] ?? options.overrides?.[asset.address] ?? options.overrides?.[asset.symbol];
    const scaledWeight = Math.round((intent.weight ?? 1) * 1_000_000);
    if (!Number.isSafeInteger(scaledWeight) || scaledWeight <= 0) {
      throw new Error(`Set a positive allocation weight within the supported precision for ${asset.symbol}.`);
    }
    return { asset, intent, override, weight: BigInt(scaledWeight) };
  });
  if (!assets.length || assets.length > MAX_HIRE_ASSETS) throw new Error("Choose between one and fifteen basket assets.");
  const tokenSettings = [tokenSetting(stable, options.stableSpreadBps ?? DEFAULT_SPREAD_BPS, advanced)];
  const grants: BuiltGrant[] = [];
  const totalWeight = assets.reduce((sum, { weight }) => sum + weight, 0n);
  const presetBudget = usd(preset.buy[1]);
  const count = assets.reduce((sum, { intent }) => sum + intent.sides.length, 0);
  const expiry = nowSeconds + BigInt(expiryDays) * 86_400n;
  const perGrantExecutions = Math.max(1, Math.floor(Number(preset.runs) / Math.max(1, count)));
  let maxUsd = 0n;

  for (const { asset, intent, override, weight } of assets) {
    tokenSettings.push(tokenSetting(asset, override?.maxSpreadBps ?? DEFAULT_SPREAD_BPS, advanced));
    const defaultBudget = presetBudget * weight / totalWeight;
    const encoding = adapter.routeEncoding;
    if (encoding !== "uniswap-v3-path" && override?.v3Fee !== undefined) {
      throw new Error(`A v3 fee tier cannot be signed for the ${asset.symbol} adapter.`);
    }
    const v3Fee = encoding === "uniswap-v3-path" ? chooseV3Fee(registry, stable, asset, override?.v3Fee) : undefined;
    let buyBudget: bigint | undefined;
    for (const side of intent.sides) {
      const [input, output] = side === "buy" ? [stable, asset] : [asset, stable];
      const adjust = override?.[side];
      const inputPrice = prices.get(input.address.toLowerCase());
      if (!inputPrice || inputPrice.answer <= 0n) throw new Error(`A fresh ${input.symbol} price is required to size the grant.`);
      let maxAmountPerTrade: bigint;
      let totalBudget: bigint;
      let capUsd: bigint;
      if (side === "sell" && intent.sellBudgetFromBuy) {
        if (adjust?.budgetUsd !== undefined || adjust?.capUsd !== undefined || adjust?.budgetTokens !== undefined || adjust?.capTokens !== undefined) {
          throw new Error(`The ${asset.symbol} take-profit sell cap and budget are sized from its buy budget.`);
        }
        const stablePrice = prices.get(stable.address.toLowerCase());
        if (buyBudget === undefined || !stablePrice) throw new Error(`A priced ${asset.symbol} buy grant is required to size its exit.`);
        const limits = sellGrantLimits(buyBudget, {
          assetE8: chainlinkPriceE8(inputPrice.answer, inputPrice.decimals), stableE8: chainlinkPriceE8(stablePrice.answer, stablePrice.decimals),
          assetDecimals: asset.decimals, stableDecimals: stable.decimals,
        });
        ({ maxAmountPerTrade, totalBudget } = limits);
        capUsd = ceilDivide(maxAmountPerTrade * inputPrice.answer * 10n ** BigInt(USD_DECIMALS), 10n ** BigInt(input.decimals + inputPrice.decimals));
      } else if (side === "buy" && (adjust?.capTokens !== undefined || adjust?.budgetTokens !== undefined)) {
        if (!adjust?.capTokens || !adjust.budgetTokens || adjust.capUsd !== undefined || adjust.budgetUsd !== undefined || intent.capUsd !== undefined) {
          throw new Error(`Use one whole-token cap and budget for ${asset.symbol}.`);
        }
        if (!/^[1-9][0-9]{0,11}$/.test(adjust.capTokens) || !/^[1-9][0-9]{0,11}$/.test(adjust.budgetTokens)) {
          throw new Error(`${asset.symbol} buy limits must be positive whole ${stable.symbol} amounts.`);
        }
        const scale = 10n ** BigInt(stable.decimals);
        maxAmountPerTrade = BigInt(adjust.capTokens) * scale;
        totalBudget = BigInt(adjust.budgetTokens) * scale;
        buyBudget = totalBudget;
        capUsd = ceilDivide(maxAmountPerTrade * inputPrice.answer * 10n ** BigInt(USD_DECIMALS), 10n ** BigInt(input.decimals + inputPrice.decimals));
      } else {
        if (adjust?.capTokens !== undefined || adjust?.budgetTokens !== undefined) throw new Error("Whole stable-token limits only apply to buys.");
        const budget = adjust?.budgetUsd === undefined ? defaultBudget : usd(adjust.budgetUsd);
        const ceiling = intent.capUsd === undefined ? maxUint128 : usd(intent.capUsd);
        const preferredCap = adjust?.capUsd === undefined ? usd(preset.buy[0]) : usd(adjust.capUsd);
        if (adjust?.capUsd !== undefined && preferredCap > ceiling) throw new Error(`The ${asset.symbol} cap exceeds the settings limit.`);
        if (adjust?.capUsd !== undefined && preferredCap > budget) throw new Error(`The ${asset.symbol} cap exceeds its budget.`);
        capUsd = [preferredCap, ceiling, budget].reduce((a, b) => a < b ? a : b);
        maxAmountPerTrade = rawFromUsd(capUsd, input, inputPrice);
        totalBudget = rawFromUsd(budget, input, inputPrice);
        if (side === "buy") buyBudget = totalBudget;
      }
      const route = v3Fee !== undefined ? encodeSingleHop(input.address, v3Fee, output.address) : encodeTokenPair(input.address, output.address);
      const params = {
        operator, adapter: adapter.address, tokenIn: input.address, tokenOut: output.address, maxAmountPerTrade, totalBudget, expiry,
        maxExecutionsPerWindow: adjust?.executionsPerWindow ?? perGrantExecutions, windowSeconds,
        routeHashes: [routeHash(route)],
      };
      if (side === "buy" && intent.requiredBuyStable !== undefined) {
        const required = parseAmount(intent.requiredBuyStable, stable.decimals);
        if (required === undefined || required > params.maxAmountPerTrade) {
          throw new Error(`The ${asset.symbol} permit cap must cover the configured buy amount.`);
        }
      }
      if (params.totalBudget > maxUint128 || params.maxAmountPerTrade > maxUint128) throw new Error(`The ${asset.symbol} raw limits exceed the vault’s amount range.`);
      grants.push({ side, encoding, route, params });
      if (capUsd > maxUsd) maxUsd = capUsd;
    }
  }

  if (!grants.length) throw new Error("The basket needs at least one trade permission.");
  const setup = { adapter: adapter.address, adapterEnabled: true, tokens: tokenSettings, grants: grants.map(({ params }) => params) };
  const errors = validateSetup(setup, { nowSeconds });
  if (errors.length) throw new Error(errors[0]);
  const calls = buildSetupCalls(setup);
  const fixedWindowTradeCount = grants.reduce((sum, { params }) => sum + params.maxExecutionsPerWindow, 0);
  const rollingSixHourTradeCount = 2 * fixedWindowTradeCount;
  const maxReviewTradeUsd = formatTokenAmount(maxUsd, USD_DECIMALS);
  const plannedBuys = grants.filter(({ side }) => side === "buy").reduce((sum, { params }) => sum + params.totalBudget, 0n);
  const checks = [...snapshot.checks];
  if (snapshot.stableBalance !== undefined && snapshot.stableBalance < plannedBuys) {
    checks.push({ code: "stable-low", severity: "warning", token: stable.address, text: `The vault’s ${stable.symbol} balance is below the total buy budget.` });
  }

  const windowLabel = windowSeconds === DEFAULT_WINDOW_SECONDS
    ? "six hours"
    : `${Math.round((windowSeconds / 3_600) * 100) / 100} hours`;
  return {
    transaction: buildSettingsTransaction(vault, calls, settings), grants, tokenSettings, checks,
    limits: {
      fixedWindowTradeCount, rollingSixHourTradeCount, maxReviewTradeUsd,
      statement: `At most ${rollingSixHourTradeCount} trades in any ${windowLabel} across these new permits, at most $${maxReviewTradeUsd} per trade at review prices.`,
    },
  };
}
