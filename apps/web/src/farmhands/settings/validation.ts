import { zeroAddress } from "viem";
import { DEFAULT_MAX_FEED_AGE_SECONDS, DEFAULT_SPREAD_BPS } from "@/config/chains";
import { formatTokenAmount, parseAmount } from "@/lib/format";
import {
  DEFAULT_MAX_SLIPPAGE_BPS, isMainnet, MAX_SLIPPAGE_BPS, ORACLE_CHECK_REQUIRED_TEXT, oracleOptionalGuards,
  oracleRequiredGuards, priceBound, UNBOUNDED_PRICE_MESSAGE, unboundedPriceSeverity, unboundedPriceText, type GuardProfile,
} from "@/lib/priceCheck";
import { object } from "@/lib/reports/json";
import type { BasketAssetIntent } from "./basket";
import {
  validateBalancerShape, validateTrenchDiggerShape, validateTrenchDiggerV2Shape, validateWeathervaneShape, validateWeathervaneV2Shape, validateWeathervaneV3Shape,
  type BalancerSettings, type TrenchDiggerSettings, type TrenchDiggerV2Settings, type WeathervaneSettings, type WeathervaneV2Settings, type WeathervaneV3Settings,
} from "./generated";
import type { SettingsIssue } from "./schemaRules";

export type FarmhandSettings = TrenchDiggerSettings | TrenchDiggerV2Settings | BalancerSettings | WeathervaneSettings | WeathervaneV2Settings | WeathervaneV3Settings;
export type TrenchDiggerExit = NonNullable<TrenchDiggerV2Settings["exit"]>;
export type SettingsPermitGrant = {
  grantId: string; in: string; out: string; maxAmountPerTrade: string; totalBudget: string; expiry: number;
  revoked: boolean; maxExecutionsPerWindow: number; windowSeconds: number;
  adapterEnabled?: boolean;
  /** The grant's adapter. Absent counts as a plain adapter for unbounded-price. */
  adapter?: string;
};
export type SettingsPermitToken = {
  address: string;
  allowed: boolean;
  oracleCheckDisabled: boolean;
  feed: string;
  maxSpreadBps: number;
  maxStaleness: number;
} & ({ feedUpdatedAt?: undefined; feedAnswer?: undefined } | { feedUpdatedAt: number; feedAnswer: string; feedRoundValid?: boolean });
export type SettingsPermitContext = {
  chainId: number; now: number; stableDecimals?: number; grants: readonly SettingsPermitGrant[];
  tokens?: readonly SettingsPermitToken[];
  /**
   * The chain's guarded adapters in the oracle-optional profile: the only adapters that bound a price-check-off grant
   * on-chain (unbounded-price). Production-profile guards are not listed: they refuse check-off swaps.
   */
  guardedAdapters?: readonly string[];
};
type ValidationContext = { chainId?: number; stableDecimals?: number; permit?: SettingsPermitContext }
  | SettingsPermitContext;
type SettingsValidation = { ok: true; settings: FarmhandSettings } | { ok: false; issues: SettingsIssue[] };

export const TRENCH_DIGGER_DEFAULTS = { newsGate: "on" } as const satisfies Pick<TrenchDiggerSettings, "newsGate">;

export { DEFAULT_MAX_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS };

/** Settings documents that can carry maxSlippageBps. weathervane.v1 cannot. */
export type SlippageSettings = Exclude<FarmhandSettings, WeathervaneSettings>;

export function supportsMaxSlippage(settings: FarmhandSettings): settings is SlippageSettings {
  return !(settings.farmhand === "weathervane" && settings.schemaVersion === "1");
}

/** The slippage limit a Farmhand applies: the document's maxSlippageBps, or the default when it is absent. */
export function effectiveMaxSlippageBps(settings: FarmhandSettings): number {
  return supportsMaxSlippage(settings) && settings.maxSlippageBps !== undefined ? settings.maxSlippageBps : DEFAULT_MAX_SLIPPAGE_BPS;
}

/**
 * Sets or clears maxSlippageBps. undefined omits the member, so default settings keep their bytes and hash and the
 * runner applies the 50 bps default. A number is written as given, never clamped: readFarmhandSettings rejects values
 * outside 1 to 500 or not whole.
 */
export function withMaxSlippageBps<T extends FarmhandSettings>(settings: T, bps: number | undefined): T {
  if (!supportsMaxSlippage(settings)) {
    if (bps === undefined) return settings;
    throw new Error("This settings version has no slippage setting.");
  }
  const { maxSlippageBps: _omit, ...rest } = settings as SlippageSettings;
  void _omit;
  if (bps === undefined) return rest as T;
  return { ...rest, maxSlippageBps: bps } as T;
}
export const TRENCH_DIGGER_DEFAULT_EXIT = { mode: "hold" } as const satisfies TrenchDiggerExit;

/** New permits use v2 for Trench Digger and v3 for Weathervane. Existing older settings still decode and validate as written. */
export function settingsForNewHire(settings: FarmhandSettings): FarmhandSettings {
  if (settings.farmhand === "trench-digger") {
    const exit = settings.schemaVersion === "2" ? settings.exit : undefined;
    return { ...settings, schemaVersion: "2", rulebook: "trench-digger-2.0.0", exit: exit ?? TRENCH_DIGGER_DEFAULT_EXIT };
  }
  if (settings.farmhand === "weathervane" && settings.schemaVersion === "2") {
    return { ...settings, schemaVersion: "3" };
  }
  return settings;
}

function trenchDiggerTakesProfit(settings: TrenchDiggerSettings | TrenchDiggerV2Settings): boolean {
  return settings.schemaVersion === "2" && settings.exit?.mode === "takeProfit";
}

export const PUBLIC_SETTINGS_NOTES = "Notes are public on-chain and are displayed only.";

export function sanitizeFarmhandNotes(text: string): string {
  const withoutFormatting = text.replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/gu, "");
  return [...withoutFormatting.trim()].slice(0, 280).join("").trimEnd();
}

function shapeIssues(input: Record<string, unknown>): SettingsIssue[] | undefined {
  if (input.farmhand === "trench-digger") {
    return input.schemaVersion === "2" ? validateTrenchDiggerV2Shape(input) : validateTrenchDiggerShape(input);
  }
  if (input.farmhand === "balancer") return validateBalancerShape(input);
  if (input.farmhand === "weathervane") {
    if (input.schemaVersion === "3") return validateWeathervaneV3Shape(input);
    return input.schemaVersion === "2" ? validateWeathervaneV2Shape(input) : validateWeathervaneShape(input);
  }
  return undefined;
}

function getTypedSettings(input: unknown): SettingsValidation {
  if (!object(input) || typeof input.farmhand !== "string") {
    return { ok: false, issues: [{ code: "schema-invalid", path: "/farmhand", message: "Choose a supported Farmhand." }] };
  }
  const issues = shapeIssues(input);
  if (!issues) {
    return { ok: false, issues: [{ code: "schema-invalid", path: "/farmhand", message: "Choose a supported Farmhand." }] };
  }
  if (issues.length) {
    const first = issues[0];
    return { ok: false, issues: [{
      code: "schema-invalid", path: first.path.replace(/^\$\.?/, "/").replace(/\[(\d+)\]/g, "/$1").replaceAll(".", "/"),
      message: first.message,
    }] };
  }
  return { ok: true, settings: input as FarmhandSettings };
}

const tokenRules = {
  "token-not-allowed": "Whitelist this token in the vault.",
  "oracle-check-disabled": "Configure a price feed for this token, or turn its price check off.",
  "spread-above-default": "The feed spread is above the default Farmhand limit of 100 bps.",
  "staleness-above-default": "Set a maximum feed age between 1 and 90,000 seconds.",
  "feed-stale": "The token’s price feed is stale.",
  "feed-answer-invalid": "The token’s price feed must return a valid round with a positive answer.",
} as const;

function permitTokenIssues(
  stable: string, assets: readonly { token: string; path: string }[], permit?: SettingsPermitContext,
): SettingsIssue[] {
  if (!permit || !permit.tokens) return [];
  const ranked = new Map<keyof typeof tokenRules, string[]>();
  const add = (code: keyof typeof tokenRules, path: string) => {
    const paths = ranked.get(code);
    if (paths) paths.push(path);
    else ranked.set(code, [path]);
  };
  for (const { token, path } of [{ token: stable, path: "/stable" }, ...assets]) {
    const setting = permit.tokens.find(({ address }) => address.toLowerCase() === token);
    if (!setting?.allowed) {
      add("token-not-allowed", path);
      continue;
    }
    // The price check off is a supported owner choice: trades are then bounded by a fresh venue quote less the
    // owner's slippage limit, and the spread, staleness, and feed rules only configure the on-chain check.
    if (setting.oracleCheckDisabled) continue;
    // A checked token without a feed: the vault refuses this configuration, so it only comes from a malformed permit.
    if (setting.feed.toLowerCase() === zeroAddress) {
      add("oracle-check-disabled", path);
      continue;
    }
    if (setting.maxSpreadBps > DEFAULT_SPREAD_BPS) add("spread-above-default", path);
    if (setting.maxStaleness === 0 || setting.maxStaleness > DEFAULT_MAX_FEED_AGE_SECONDS) {
      add("staleness-above-default", path);
    }
    if (setting.feedUpdatedAt !== undefined) {
      if (setting.feedUpdatedAt === 0 || setting.feedUpdatedAt > permit.now || permit.now - setting.feedUpdatedAt > setting.maxStaleness) {
        add("feed-stale", path);
      }
      if (setting.feedRoundValid === false || BigInt(setting.feedAnswer) <= 0n) add("feed-answer-invalid", path);
    }
  }
  // Backend issues are ordered by rule, with the stable first and then assets in document order.
  return (Object.keys(tokenRules) as (keyof typeof tokenRules)[]).flatMap((code) =>
    (ranked.get(code) ?? []).map((path) => ({ code, path, message: tokenRules[code] })));
}

/** The settings' assets with their JSON Pointer paths, in document order. */
function settingsAssets(settings: FarmhandSettings): { token: string; path: string }[] {
  return settings.farmhand === "trench-digger"
    ? settings.assets.map((token, index) => ({ token, path: `/assets/${index}` }))
    : settings.farmhand === "weathervane" && settings.schemaVersion !== "1"
      ? [{ token: settings.asset, path: "/asset" }]
      : settings.basket.map(({ asset }, index) => ({ token: asset, path: `/basket/${index}/asset` }));
}

/**
 * Each asset's live buy grant and, when the settings sell, live sell grant: not revoked, unexpired at the permit's
 * time, the highest grant ID for the pair.
 */
function liveGrants(settings: FarmhandSettings, assets: readonly { token: string }[], permit?: SettingsPermitContext) {
  const live = (from: string, to: string) => permit?.grants.reduce<SettingsPermitGrant | undefined>((best, grant) => {
    if (grant.revoked || grant.expiry <= permit.now || grant.in.toLowerCase() !== from || grant.out.toLowerCase() !== to) return best;
    return !best || BigInt(grant.grantId) > BigInt(best.grantId) ? grant : best;
  }, undefined);
  const buys = assets.map(({ token }) => live(settings.stable, token));
  const needsSell = settings.farmhand !== "trench-digger" || trenchDiggerTakesProfit(settings);
  const sells = needsSell ? assets.map(({ token }) => live(token, settings.stable)) : [];
  return { buys, sells, needsSell };
}

/**
 * The asset paths whose live grants have no on-chain price bound, on any chain: the same test as rule 21 without its
 * mainnet gate, so the hire flow can warn about them on testnets. Empty without permit tokens.
 */
export function unboundedPriceAssetPaths(settings: FarmhandSettings, permit: SettingsPermitContext): string[] {
  if (!permit.tokens) return [];
  const assets = settingsAssets(settings);
  const { buys, sells } = liveGrants(settings, assets, permit);
  return unboundedPricePaths(settings.stable, assets, buys, sells, permit);
}

/**
 * Rule 21, unbounded-price, on mainnets only (any chain but the known testnets, so an unknown chain fails closed): for
 * each asset whose stable or asset has the vault's price check off, the live buy grant and, when the document sells,
 * the live sell grant must go through a guarded adapter. Through a plain adapter the vault only requires a non-zero
 * minimum, so nothing on-chain bounds the price. Reported once per asset. Missing grants are left to buy-not-granted
 * and sell-not-granted. On testnets the hire flow warns instead (hireSettings).
 */
function unboundedPriceIssues(
  stable: string, assets: readonly { token: string; path: string }[], buys: readonly (SettingsPermitGrant | undefined)[],
  sells: readonly (SettingsPermitGrant | undefined)[], permit?: SettingsPermitContext,
): SettingsIssue[] {
  if (!permit?.tokens || !isMainnet(permit.chainId)) return [];
  return unboundedPricePaths(stable, assets, buys, sells, permit)
    .map((path) => ({ code: "unbounded-price", path, message: UNBOUNDED_PRICE_MESSAGE }));
}

function unboundedPricePaths(
  stable: string, assets: readonly { token: string; path: string }[], buys: readonly (SettingsPermitGrant | undefined)[],
  sells: readonly (SettingsPermitGrant | undefined)[], permit: SettingsPermitContext,
): string[] {
  const guarded = permit.guardedAdapters ?? [];
  return checkOffGrantPaths(stable, assets, buys, sells, permit, (grant) => priceBound(false, grant.adapter, guarded) === "unbounded");
}

/** Asset paths with a price-check-off stable or asset whose live buy or sell grant matches pick. */
function checkOffGrantPaths(
  stable: string, assets: readonly { token: string; path: string }[], buys: readonly (SettingsPermitGrant | undefined)[],
  sells: readonly (SettingsPermitGrant | undefined)[], permit: SettingsPermitContext, pick: (grant: SettingsPermitGrant) => boolean,
): string[] {
  const tokens = permit.tokens ?? [];
  const off = (token: string) => tokens.some(({ address, allowed, oracleCheckDisabled }) =>
    address.toLowerCase() === token.toLowerCase() && allowed && oracleCheckDisabled);
  return assets.flatMap(({ token, path }, i) => {
    if (!off(stable) && !off(token)) return [];
    const grants = [buys[i], sells[i]].filter((grant): grant is SettingsPermitGrant => grant !== undefined);
    return grants.some(pick) ? [path] : [];
  });
}

/**
 * The asset paths with a price-check-off token whose live grant goes through one of requiredGuards: guarded adapters in
 * the production profile, which refuse every check-off swap (oracle-check-required, blocked on every chain).
 */
export function oracleRequiredAssetPaths(settings: FarmhandSettings, permit: SettingsPermitContext, requiredGuards: readonly string[]): string[] {
  if (!permit.tokens || requiredGuards.length === 0) return [];
  const assets = settingsAssets(settings);
  const { buys, sells } = liveGrants(settings, assets, permit);
  const required = new Set(requiredGuards.map((a) => a.toLowerCase()));
  return checkOffGrantPaths(settings.stable, assets, buys, sells, permit,
    (grant) => grant.adapter !== undefined && required.has(grant.adapter.toLowerCase()));
}

export type PermitPriceCheck = {
  code: "oracle-check-required" | "unbounded-price";
  severity: "blocking" | "warning";
  path: string;
  text: string;
};

export class PermitPriceError extends Error {
  readonly code: PermitPriceCheck["code"];

  constructor(readonly check: PermitPriceCheck) {
    super(check.text);
    this.code = check.code;
  }
}

/** The review policy for check-off grants, shared by hire, settings updates and renewals. */
export function permitPriceChecks(
  config: { id: number; guardedAdapters: readonly GuardProfile[] }, settings: FarmhandSettings, permit: SettingsPermitContext,
): PermitPriceCheck[] {
  const severity = unboundedPriceSeverity(config.id) === "error" ? "blocking" : "warning";
  const required = oracleRequiredAssetPaths(settings, permit, oracleRequiredGuards(config));
  return [
    ...required.map((path): PermitPriceCheck => ({ code: "oracle-check-required", severity: "blocking", path, text: ORACLE_CHECK_REQUIRED_TEXT })),
    ...unboundedPriceAssetPaths(settings, { ...permit, guardedAdapters: oracleOptionalGuards(config) })
      .filter((path) => !required.includes(path))
      .map((path): PermitPriceCheck => ({ code: "unbounded-price", severity, path, text: unboundedPriceText(config.id) })),
  ];
}

export function readFarmhandSettings(input: unknown, context: ValidationContext = {}): SettingsValidation {
  const parsed = getTypedSettings(input);
  if (!parsed.ok) return parsed;
  const { settings } = parsed;
  const permit = "grants" in context ? context : context.permit;
  const chainId = permit?.chainId ?? context.chainId;
  const stableDecimals = permit?.stableDecimals ?? context.stableDecimals;
  const issues: SettingsIssue[] = [];
  const issue = (code: string, path: string, message: string) => issues.push({ code, path, message });
  const assets = settingsAssets(settings);
  const seen = new Set<string>();
  for (const { token, path } of assets) if (token === settings.stable) issue("asset-is-stable", path, "Choose an asset other than the settlement token.");
  for (const { token, path } of assets) {
    if (seen.has(token)) issue("basket-duplicate-asset", path, "This asset already appears in the basket.");
    seen.add(token);
  }

  if (settings.farmhand === "trench-digger") {
    const triggers = new Set<string>();
    settings.triggers.forEach((trigger, index) => {
      const key = `${trigger.kind}:${"days" in trigger ? trigger.days : ""}`;
      if (triggers.has(key)) issue("trigger-duplicate", `/triggers/${index}`, "Keep one trigger for each kind and look-back.");
      triggers.add(key);
    });
  }

  if (settings.farmhand === "balancer") {
    const total = settings.basket.reduce((sum, { targetPct }) => sum + targetPct, settings.stableTargetPct);
    if (total !== 100) issue("basket-sum", "/basket", "Asset and stable targets must add up to 100%.");
  }
  if (settings.farmhand === "weathervane" && settings.schemaVersion === "1") {
    if (settings.basket.reduce((sum, { targetPct }) => sum + targetPct, 0) > 90) {
      issue("basket-target-total", "/basket", "Basket targets can use up to 90%.");
    }
    settings.basket.forEach(({ trimAbovePct, targetPct }, index) => {
      if (trimAbovePct <= targetPct) issue("trim-not-above-target", `/basket/${index}/trimAbovePct`, "Set the trim line above the target.");
    });
  }
  if (settings.farmhand === "balancer") {
    settings.basket.forEach(({ targetPct }, index) => {
      if (targetPct - settings.bandPts < 1 || targetPct + settings.bandPts > 99) {
        issue("band-outside-range", `/basket/${index}/targetPct`, "The target and band must stay within 1% and 99%.");
      }
    });
  }
  if (settings.farmhand === "weathervane" && settings.schemaVersion === "1" && settings.execution === "orders") {
    issue("execution-unavailable", "/execution", "Range orders require a vault that supports them.");
  }

  if (chainId !== undefined && settings.chainId !== chainId) issue("chain-mismatch", "/chainId", "Choose settings for this chain.");
  const { buys, sells, needsSell } = liveGrants(settings, assets, permit);
  if (permit) {
    assets.forEach(({ path }, i) => {
      if (!buys[i]) issue("buy-not-granted", path, "Add an active buy permit for this asset.");
    });
    if (needsSell) {
      assets.forEach(({ path }, i) => {
        if (!sells[i]) issue("sell-not-granted", path, "Add an active sell permit for this asset.");
      });
    }
  }

  const amountPath = settings.farmhand === "trench-digger" ? "/buySize" : "/stepUsd";
  if (settings.farmhand !== "weathervane" && stableDecimals !== undefined) {
    const amount = parseAmount(settings.farmhand === "trench-digger" ? settings.buySize : settings.stepUsd, stableDecimals);
    if (amount === undefined) issue("amount-precision", amountPath, "Use a size that fits the settlement token’s precision.");
    else {
      for (const grant of buys) {
        if (!grant) continue;
        const cap = BigInt(grant.maxAmountPerTrade);
        if (amount > cap) issue("amount-above-cap", amountPath, "The size must fit the active buy permit.");
        if (settings.farmhand === "trench-digger" && settings.deeperDipMultiplier !== undefined &&
            deeperBuySize(amount, settings.deeperDipMultiplier) > cap) {
          issue("amount-above-cap", "/deeperDipMultiplier", "The largest deeper-dip buy must fit the active permit.");
        }
      }
    }
  }
  if (settings.farmhand === "trench-digger") {
    for (const grant of buys) {
      if (grant && settings.maxBuysPerDay > grant.maxExecutionsPerWindow * Math.ceil(86_400 / grant.windowSeconds)) {
        issue("max-buys-above-rate", "/maxBuysPerDay", "Lower the daily buy count to fit the active permit.");
      }
    }
  }
  issues.push(...permitTokenIssues(settings.stable, assets, permit));
  issues.push(...unboundedPriceIssues(settings.stable, assets, buys, sells, permit));
  assets.forEach(({ path }, i) => {
    if (buys[i]?.adapterEnabled === false || sells[i]?.adapterEnabled === false) {
      issue("adapter-disabled", path, "Enable the swap adapter used by the active permit for this asset.");
    }
  });
  return issues.length ? { ok: false, issues } : parsed;
}

export function deeperBuySize(raw: bigint, multiplier: number | undefined): bigint {
  if (multiplier === undefined) return raw;
  const [whole, fraction = ""] = multiplier.toString().split(".");
  const numerator = BigInt(whole + fraction);
  const denominator = 10n ** BigInt(fraction.length);
  return raw * numerator * numerator / (denominator * denominator);
}

export function settingsBasket(settings: FarmhandSettings, stableDecimals: number): BasketAssetIntent[] {
  if (settings.farmhand === "trench-digger") {
    const raw = parseAmount(settings.buySize, stableDecimals);
    if (raw === undefined) throw new Error("The buy size must fit the settlement token’s precision.");
    const amount = formatTokenAmount(deeperBuySize(raw, settings.deeperDipMultiplier), stableDecimals);
    const takeProfit = trenchDiggerTakesProfit(settings);
    return settings.assets.map((token) => ({
      token, sides: takeProfit ? ["buy", "sell"] : ["buy"], requiredBuyStable: amount,
      sellBudgetFromBuy: takeProfit,
    }));
  }
  if (settings.farmhand === "weathervane" && settings.schemaVersion !== "1") {
    return [{ token: settings.asset, weight: settings.riskOnSharePct, sides: ["buy", "sell"] }];
  }
  return settings.basket.map(({ asset, targetPct }) => ({
    token: asset, weight: targetPct, sides: ["buy", "sell"],
    requiredBuyStable: settings.farmhand === "balancer" ? settings.stepUsd : undefined,
  }));
}

/** App hire policy for a six-hour permit. Kept separate from the published wire-format parity rules. */
export function hireCadenceIssue(settings: FarmhandSettings, windowHours = 6): SettingsIssue | undefined {
  if (settings.farmhand === "trench-digger" && (settings.cooldownHours < 6 || settings.cooldownHours % windowHours !== 0)) {
    return { path: "/cooldownHours", code: "cadence-alignment", message: "Choose a cooldown of at least six hours in whole permit windows." };
  }
}
