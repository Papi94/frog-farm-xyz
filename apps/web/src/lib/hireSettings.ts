import { keccak256, toBytes, type Address, type Hex } from "viem";
import type { ChainConfig, TokenInfo } from "@/config/chains";
import { getHireRegistry, sameToken, type HireRegistry } from "@/config/hireRegistry";
import { buildBasketFromIntent, type BasketAdjust, type BasketPermit, type BasketPermitOptions } from "@/farmhands/settings/basket";
import type { HireSnapshot } from "@/farmhands/settings/chainFacts";
import { ceilDivide } from "@/farmhands/costbasis/costbasis";
import type { TrenchDiggerV2Settings, WeathervaneV3Settings } from "@/farmhands/settings/generated";
import { encodeSettingsSuffix } from "@/farmhands/settings/suffix";
import { buildSettingsTransaction, type SettingsTransaction } from "@/farmhands/settings/transaction";
import {
  DEFAULT_MAX_SLIPPAGE_BPS,
  deeperBuySize,
  hireCadenceIssue,
  MAX_SLIPPAGE_BPS,
  PermitPriceError,
  permitPriceChecks,
  readFarmhandSettings,
  settingsBasket,
  settingsForNewHire,
  TRENCH_DIGGER_DEFAULT_EXIT,
  type FarmhandSettings,
  type PermitPriceCheck,
  type SettingsPermitToken,
  type TrenchDiggerExit,
} from "@/farmhands/settings/validation";
import type { VaultState } from "./chainReads";
import { orderedGrantIds, replacementRevokeCall } from "./grantReplacement";
import { parseAmount } from "./format";
import type { PermitPreset } from "./permit";
import {
  classifyCheckOff, ORACLE_CHECK_REQUIRED_TEXT, oracleOptionalGuards, priceBound, priceCheckOffLine, unboundedPriceSeverity,
  unboundedPriceText, type GuardProfile, type PriceBound, type PriceCheckState,
} from "./priceCheck";
import type { RouteAvailability } from "./routeAvailability";
import type { WizardForm } from "./wizard";
import { encodeGrant, validateGrant, type GrantParamsInput, type GrantValidationContext } from "./vaultCalls";

export type HireFarmhandId = "weathervane" | "trench-digger" | "blue-chip" | "custom";
export type ComfortTier = "careful" | "standard" | "busy";
export type DecisionModelMode = "off" | "shadow";
export type NewsGateMode = "on" | "off";
export type OnParkMode = "hold" | "exit-to-cash";
export type PriceSourceMode = "coinbase" | "chainlink";

export interface WeathervaneSettingsV2 {
  schemaVersion: "2";
  farmhand: "weathervane";
  rulebook: "regime-switch-2.0.0";
  chainId: number;
  stable: string;
  asset: string;
  maDays: number;
  hysteresisPct: number;
  riskOnSharePct: number;
  rebalanceBandPct: number;
  lossParkPct: number;
  onPark: OnParkMode;
  resumeNonce: number;
  fillCostAlertBps?: number;
  decisionModel: DecisionModelMode;
  newsGate: NewsGateMode;
  /** The owner's slippage limit below a fresh venue quote, 1 to 500 bps. Absent means 50. */
  maxSlippageBps?: number;
}

export type TrenchDiggerTrigger =
  | { kind: "drop24hPct"; pct: number }
  | { kind: "belowHighPct"; days: number; pct: number }
  | { kind: "belowAvgPct"; days: number; pct: number };

export interface TrenchDiggerSettingsV1 {
  schemaVersion: "1";
  farmhand: "trench-digger";
  rulebook: "trench-digger-1.0.0";
  chainId: number;
  stable: string;
  assets: string[];
  triggers: TrenchDiggerTrigger[];
  buySize: string;
  deeperDipMultiplier?: number;
  cooldownHours: number;
  maxBuysPerDay: number;
  priceSource: PriceSourceMode;
  maxSourceGapPct: number;
  newsGate: NewsGateMode;
  /** The owner's slippage limit below a fresh venue quote, 1 to 500 bps. Absent means 50. */
  maxSlippageBps?: number;
}

export type FarmhandSettingsPayload =
  | WeathervaneV3Settings
  | TrenchDiggerV2Settings;

export type BasketAssetStatusCode = "ready" | "blocked-price" | "feed-stale" | "not-deployed";

export { formatBpsPercent, priceBound, priceCheckOffLine, type PriceBound, type PriceCheckState } from "./priceCheck";

export interface BasketAssetCheck {
  address: Address;
  symbol: string;
  status: BasketAssetStatusCode;
  label: string;
  detail: string;
  feedDescription?: string;
  /** The vault's price check for the token, when the vault's token setting was read. */
  priceCheck?: PriceCheckState;
  /**
   * What bounds the fill price on-chain with the price check off, through the chain's hire adapter: guard-twap for a
   * guarded adapter, unbounded for a plain one. Absent when the check is on (the vault floor) or unknown.
   */
  priceBound?: PriceBound;
  /** Set when priceBound is unbounded: error blocks the hire on mainnet, warning is a plain testnet warning. */
  unboundedPrice?: "error" | "warning";
  /**
   * Set when the token's price check is off and the route's guarded adapter is in the production profile
   * (oracleRequired true): the adapter refuses the swap, so the hire is blocked on every chain.
   */
  oracleCheckRequired?: true;
}

export interface HireBasketRow {
  address: Address;
  symbol: string;
  decimals: number;
  targetPct: number;
  trimAbovePct: number;
  buyCap: string;
  buyBudget: string;
  sellCap: string;
  sellBudget: string;
  manualOverride?: boolean;
}

export interface HireSettingsDraft {
  farmhand: HireFarmhandId;
  stableAddress: Address | "";
  stableSymbol: string;
  comfort: ComfortTier;
  windowHours: number;
  maxTradesPerWindow: number;
  expiryDays: number;
  totalPerTradeUsd: number;
  totalBudgetUsd: number;
  basket: HireBasketRow[];
  // Weathervane v3 trend & safeguards
  maDays: number;
  hysteresisPct: number;
  riskOnSharePct: number;
  rebalanceBandPct: number;
  lossParkPct: number;
  onPark: OnParkMode;
  exitBeforeExpiry?: boolean;
  resumeNonce: number;
  fillCostAlertBps?: number;
  decisionModel: DecisionModelMode;
  // Shared News Gate
  newsGate: NewsGateMode;
  // Trench Digger-specific
  triggers: TrenchDiggerTrigger[];
  buySize: string;
  useDeeperDip: boolean;
  deeperDipMultiplier: number;
  cooldownHours: number;
  maxBuysPerDay: number;
  priceSource: PriceSourceMode;
  maxSourceGapPct: number;
  /**
   * The owner's slippage limit below a fresh venue quote, in bps (1 to 500). undefined leaves it out of the signed
   * settings, which means the 50 bps default. It bounds every trade's minimum output, and is the only bound when the
   * vault's price check is off for a traded token.
   */
  maxSlippageBps?: number;
  exit?: TrenchDiggerExit;
}

export interface HireValidationFix {
  label: string;
  apply: (draft: HireSettingsDraft) => HireSettingsDraft;
}

export interface HireValidationIssue {
  id: string;
  field: string;
  assetAddress?: Address;
  severity: "error" | "warning";
  message: string;
  fix?: HireValidationFix;
}

export interface HireBasketTotals {
  assetCount: number;
  permitCount: number;
  maxTradesPerWindow: number;
  windowSeconds: number;
  maxPerTradeUsd?: number;
  totalBudgetUsd: number;
  sentence: string;
}

export interface CanonicalSettingsBundle {
  schemaId: "weathervane.v3" | "trench-digger.v2";
  payload: FarmhandSettingsPayload;
  canonicalJson: string;
  hash: Hex;
  dataSuffix?: Hex;
}

/**
 * Typed interface matching the upcoming Codex hire-settings hooks so the redesigned UI
 * plugs straight into on-chain FFS1 encoding once feat/hire-settings lands.
 */
export interface HireSettingsHookAdapter {
  encodeSettings?: (payload: FarmhandSettingsPayload) => Hex;
  hashSettings?: (payload: FarmhandSettingsPayload) => Hex;
  validateSettings?: (payload: FarmhandSettingsPayload) => readonly HireValidationIssue[];
}

const CANONICAL_AMOUNT_RE = /^(0|[1-9][0-9]{0,11})(\.[0-9]{0,17}[1-9])?$/;
const WHOLE_AMOUNT_RE = /^[1-9][0-9]{0,11}$/;
export const TRENCH_DIGGER_TAKE_PROFIT_DEFAULTS = { mode: "takeProfit", upPct: 10, sellSharePct: 50, after: "stop" } as const satisfies TrenchDiggerExit;
const WEATHERVANE_PRESETS = {
  careful: { riskOnSharePct: 40, lossParkPct: 8 },
  standard: { riskOnSharePct: 60, lossParkPct: 12 },
  busy: { riskOnSharePct: 75, lossParkPct: 16 },
} as const;

export const COMFORT_DEFAULTS: Record<
  ComfortTier,
  {
    label: string;
    preset: PermitPreset;
    summary: string;
    totalPerTradeUsd: number;
    totalBudgetUsd: number;
    maxTradesPerWindow: number;
    windowHours: number;
    expiryDays: number;
    buySize: string;
    stepUsd: string;
  }
> = {
  careful: {
    label: "Careful",
    preset: "Careful",
    summary: "Smaller steps, shorter window, lower lifetime cap.",
    totalPerTradeUsd: 50,
    totalBudgetUsd: 200,
    maxTradesPerWindow: 2,
    windowHours: 6,
    expiryDays: 14,
    buySize: "25",
    stepUsd: "25",
  },
  standard: {
    label: "Standard",
    preset: "Standard",
    summary: "Balanced sizing for daily market swings.",
    totalPerTradeUsd: 100,
    totalBudgetUsd: 500,
    maxTradesPerWindow: 4,
    windowHours: 6,
    expiryDays: 30,
    buySize: "50",
    stepUsd: "50",
  },
  busy: {
    label: "Busy",
    preset: "Busy",
    summary: "Wider per-trade room and more trades per window.",
    totalPerTradeUsd: 250,
    totalBudgetUsd: 2000,
    maxTradesPerWindow: 6,
    windowHours: 6,
    expiryDays: 60,
    buySize: "100",
    stepUsd: "100",
  },
};

export function comfortToPreset(comfort: ComfortTier): PermitPreset {
  return COMFORT_DEFAULTS[comfort].preset;
}

export function normalizeDecimalAmount(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !/^\d+(\.\d+)?$/.test(trimmed)) return trimmed;
  const [intRaw, fracRaw = ""] = trimmed.split(".");
  const intPart = intRaw.replace(/^0+(?=\d)/, "");
  const fracPart = fracRaw.replace(/0+$/, "");
  return fracPart ? `${intPart}.${fracPart}` : intPart;
}

export function isValidCanonicalAmount(raw: string): boolean {
  const norm = normalizeDecimalAmount(raw);
  return norm !== "0" && CANONICAL_AMOUNT_RE.test(norm);
}

/** Splits basket caps proportionally to targetPct for rows that have not been manually overridden. */
export function splitBasketByTarget(
  basket: readonly HireBasketRow[],
  totalPerTradeUsd: number,
  totalBudgetUsd: number,
  syncSellToUsd = false,
): HireBasketRow[] {
  if (basket.length === 0) return [];
  const totalTarget = basket.reduce((sum, row) => sum + Math.max(1, row.targetPct), 0);
  let assignedTarget = 0;
  return basket.map((row) => {
    const before = assignedTarget;
    assignedTarget += Math.max(1, row.targetPct);
    if (row.manualOverride) return row;
    const shareOf = (total: number) => Math.round(total * assignedTarget / totalTarget) - Math.round(total * before / totalTarget);
    const cap = Math.max(1, shareOf(totalPerTradeUsd));
    const budget = Math.max(cap, shareOf(totalBudgetUsd));
    return {
      ...row,
      buyCap: String(cap),
      buyBudget: String(budget),
      sellCap: syncSellToUsd ? String(cap) : row.sellCap || "1",
      sellBudget: syncSellToUsd ? String(budget) : row.sellBudget || "5",
    };
  });
}

export function splitHireBasketByTarget(draft: Pick<HireSettingsDraft, "farmhand" | "basket" | "totalPerTradeUsd" | "totalBudgetUsd">): HireBasketRow[] {
  // Trench Digger's per-buy limit comes from its strategy, so a hidden draft cap cannot inflate an auto-split budget.
  const cap = draft.farmhand === "trench-digger" ? 0 : draft.totalPerTradeUsd;
  return splitBasketByTarget(draft.basket, cap, draft.totalBudgetUsd, draft.farmhand === "weathervane");
}

export function createInitialHireDraft(input: {
  farmhand: HireFarmhandId;
  stable?: TokenInfo;
  initialAssets: readonly TokenInfo[];
  comfort?: ComfortTier;
}): HireSettingsDraft {
  const comfort = input.comfort ?? "standard";
  const tier = COMFORT_DEFAULTS[comfort];
  const chosenAssets = input.farmhand === "weathervane" ? input.initialAssets.slice(0, 1) : input.initialAssets;
  const count = Math.max(1, chosenAssets.length);
  const trend = WEATHERVANE_PRESETS[comfort];
  const perTarget = input.farmhand === "weathervane" ? trend.riskOnSharePct : Math.max(5, Math.min(40, Math.floor(80 / count)));
  const syncSellToUsd = input.farmhand === "weathervane";
  const defaultCap = String(Math.max(1, Math.round(tier.totalPerTradeUsd / count)));
  const defaultBudget = String(Math.max(1, Math.round(tier.totalBudgetUsd / count)));

  const rawBasket: HireBasketRow[] = chosenAssets.map((t) => ({
    address: t.address,
    symbol: t.symbol,
    decimals: t.decimals,
    targetPct: perTarget,
    trimAbovePct: Math.min(80, perTarget + 15),
    buyCap: defaultCap,
    buyBudget: defaultBudget,
    sellCap: syncSellToUsd ? defaultCap : "1",
    sellBudget: syncSellToUsd ? defaultBudget : "5",
  }));

  const basket = splitHireBasketByTarget({ farmhand: input.farmhand, basket: rawBasket,
    totalPerTradeUsd: tier.totalPerTradeUsd, totalBudgetUsd: tier.totalBudgetUsd });

  return {
    farmhand: input.farmhand,
    stableAddress: input.stable?.address ?? "",
    stableSymbol: input.stable?.symbol ?? "USDC",
    comfort,
    windowHours: tier.windowHours,
    maxTradesPerWindow: tier.maxTradesPerWindow,
    expiryDays: tier.expiryDays,
    totalPerTradeUsd: tier.totalPerTradeUsd,
    totalBudgetUsd: tier.totalBudgetUsd,
    basket,
    maDays: 50,
    hysteresisPct: 3,
    riskOnSharePct: trend.riskOnSharePct,
    rebalanceBandPct: 10,
    lossParkPct: trend.lossParkPct,
    onPark: "hold",
    exitBeforeExpiry: false,
    resumeNonce: 0,
    fillCostAlertBps: undefined,
    decisionModel: "off",
    newsGate: "on",
    triggers: [
      { kind: "drop24hPct", pct: 3 },
      { kind: "belowHighPct", days: 7, pct: 8 },
    ],
    buySize: tier.buySize,
    useDeeperDip: false,
    deeperDipMultiplier: 1.5,
    cooldownHours: 12,
    maxBuysPerDay: 2,
    priceSource: "coinbase",
    maxSourceGapPct: 2,
    exit: TRENCH_DIGGER_DEFAULT_EXIT,
  };
}

export function applyHirePreset(draft: HireSettingsDraft, comfort: ComfortTier): HireSettingsDraft {
  const preset = COMFORT_DEFAULTS[comfort];
  const trend = draft.farmhand === "weathervane" ? WEATHERVANE_PRESETS[comfort] : undefined;
  const basket = trend ? draft.basket.map((row) => ({ ...row, targetPct: trend.riskOnSharePct,
    trimAbovePct: Math.min(80, trend.riskOnSharePct + 15) })) : draft.basket;
  return { ...draft, comfort, expiryDays: preset.expiryDays, windowHours: preset.windowHours,
    maxTradesPerWindow: preset.maxTradesPerWindow, totalPerTradeUsd: preset.totalPerTradeUsd,
    totalBudgetUsd: preset.totalBudgetUsd, buySize: preset.buySize, ...trend,
    basket: splitHireBasketByTarget({ ...draft, basket, totalPerTradeUsd: preset.totalPerTradeUsd, totalBudgetUsd: preset.totalBudgetUsd }),
  };
}

/** Deterministic sorted-key JSON serialization (RFC 8785 subset for these schema payloads). */
export function canonicalJsonString(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJsonString(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJsonString(v)}`).join(",")}}`;
}

function encodeBundle(
  schemaId: CanonicalSettingsBundle["schemaId"],
  payload: FarmhandSettingsPayload,
): CanonicalSettingsBundle {
  try {
    const encoded = encodeSettingsSuffix(payload);
    return {
      schemaId,
      payload,
      canonicalJson: encoded.canonicalJson,
      hash: encoded.settingsHash,
      dataSuffix: encoded.dataSuffix,
    };
  } catch {
    const canonicalJson = canonicalJsonString(payload);
    return { schemaId, payload, canonicalJson, hash: keccak256(toBytes(canonicalJson)) };
  }
}

export function buildCanonicalSettings(
  draft: HireSettingsDraft,
  chainId: number,
): CanonicalSettingsBundle | undefined {
  if (draft.farmhand === "custom" || draft.farmhand === "blue-chip" || !draft.stableAddress || draft.basket.length === 0) return undefined;
  const stable = draft.stableAddress.toLowerCase();

  if (draft.farmhand === "weathervane") {
    const payload: WeathervaneV3Settings = {
      schemaVersion: "3",
      farmhand: "weathervane",
      rulebook: "regime-switch-2.0.0",
      chainId,
      stable,
      asset: draft.basket[0].address.toLowerCase(),
      maDays: draft.maDays,
      hysteresisPct: Number(draft.hysteresisPct),
      riskOnSharePct: draft.riskOnSharePct,
      rebalanceBandPct: draft.rebalanceBandPct,
      lossParkPct: draft.lossParkPct,
      onPark: draft.onPark,
      resumeNonce: draft.resumeNonce,
      ...(draft.fillCostAlertBps !== undefined ? { fillCostAlertBps: draft.fillCostAlertBps } : {}),
      decisionModel: draft.decisionModel,
      newsGate: draft.newsGate,
      ...(draft.exitBeforeExpiry ? { exitBeforeExpiry: true as const } : {}),
      ...(draft.maxSlippageBps !== undefined && Number.isFinite(draft.maxSlippageBps)
        ? { maxSlippageBps: draft.maxSlippageBps }
        : {}),
    };
    return encodeBundle("weathervane.v3", payload);
  }

  const payload: TrenchDiggerV2Settings = {
    schemaVersion: "2",
    farmhand: "trench-digger",
    rulebook: "trench-digger-2.0.0",
    chainId,
    stable,
    assets: draft.basket.map((row) => row.address.toLowerCase()),
    triggers: draft.triggers.map((t) => ({ ...t })),
    buySize: normalizeDecimalAmount(draft.buySize),
    ...(draft.useDeeperDip ? { deeperDipMultiplier: draft.deeperDipMultiplier } : {}),
    cooldownHours: draft.cooldownHours,
    maxBuysPerDay: draft.maxBuysPerDay,
    priceSource: draft.priceSource,
    maxSourceGapPct: draft.maxSourceGapPct,
    newsGate: draft.newsGate,
    exit: draft.exit ?? TRENCH_DIGGER_DEFAULT_EXIT,
    ...(draft.maxSlippageBps !== undefined && Number.isFinite(draft.maxSlippageBps)
      ? { maxSlippageBps: draft.maxSlippageBps }
      : {}),
  };
  return encodeBundle("trench-digger.v2", payload);
}

/** Hosted advanced controls with a signed representation. The generic wizard remains the custom-agent path. */
export type HostedHireAdvanced = {
  spreadBps?: Readonly<Record<string, number>>;
  v3Fee?: number;
  confirmed?: boolean;
};

/** Whole settlement tokens signed as the cap on each Trench Digger buy grant. */
export function trenchDiggerBuyCap(draft: Pick<HireSettingsDraft, "buySize" | "useDeeperDip" | "deeperDipMultiplier">, stableDecimals = 6): bigint | undefined {
  if (!isValidCanonicalAmount(draft.buySize)) return undefined;
  const rawBuySize = parseAmount(normalizeDecimalAmount(draft.buySize), stableDecimals);
  const multiplier = draft.useDeeperDip ? draft.deeperDipMultiplier : undefined;
  if (!rawBuySize || (multiplier !== undefined && (!Number.isFinite(multiplier) || multiplier <= 1 || multiplier > 3))) return undefined;
  const cap = ceilDivide(deeperBuySize(rawBuySize, multiplier), 10n ** BigInt(stableDecimals));
  return WHOLE_AMOUNT_RE.test(cap.toString()) ? cap : undefined;
}

export function buildBasketPermitOptions(
  draft: HireSettingsDraft,
  advancedForm: WizardForm,
  advancedConfirmed = false,
  stableDecimals = 6,
): BasketPermitOptions {
  return signedBasketOptions(draft, {
    spreadBps: Object.fromEntries(advancedForm.tokens.map(({ address, spreadBps }) => [address.toLowerCase(), Number(spreadBps || 100)])),
    v3Fee: advancedForm.grant.routeEncoding === "uniswap-v3-path" ? advancedForm.grant.fee : undefined,
    confirmed: advancedConfirmed,
  }, stableDecimals);
}

function signedBasketOptions(draft: HireSettingsDraft, advanced: HostedHireAdvanced = {}, stableDecimals = 6): BasketPermitOptions {
  const overrides: Record<string, BasketAdjust> = {};
  const spreadBps = new Map(Object.entries(advanced.spreadBps ?? {}).map(([address, bps]) => [address.toLowerCase(), bps]));

  const expiryDays = Math.round(draft.expiryDays);
  if (!Number.isInteger(draft.expiryDays) || expiryDays < 1 || expiryDays > 365) {
    throw new Error("Expiry must be a whole number of days between 1 and 365.");
  }
  const windowHours = Math.round(draft.windowHours);
  if (!Number.isInteger(draft.windowHours) || windowHours < 1 || windowHours > 168) {
    throw new Error("Rate window must be a whole number of hours between 1 and 168.");
  }
  const executionsPerWindow = Math.round(draft.maxTradesPerWindow);
  if (!Number.isInteger(draft.maxTradesPerWindow) || executionsPerWindow < 1 || executionsPerWindow > 24) {
    throw new Error("Max trades per window must be a whole number between 1 and 24.");
  }
  const isTrenchDigger = draft.farmhand === "trench-digger";
  const derived = isTrenchDigger ? trenchDiggerBuyCap(draft, stableDecimals) : undefined;
  if (isTrenchDigger && derived === undefined) throw new Error("Choose a valid buy size and deeper-dip multiplier within the permission’s limits.");

  for (const row of draft.basket) {
    const key = row.address.toLowerCase();
    const signedBuyCap = derived?.toString() ?? normalizeDecimalAmount(row.buyCap);
    const buyBudget = normalizeDecimalAmount(row.buyBudget);
    if (!WHOLE_AMOUNT_RE.test(signedBuyCap) || !WHOLE_AMOUNT_RE.test(buyBudget)) {
      throw new Error(`${row.symbol}: enter a positive buy cap and total buy budget in whole ${draft.stableSymbol}.`);
    }
    if (BigInt(signedBuyCap) > BigInt(buyBudget)) {
      throw new Error(isTrenchDigger ? `${row.symbol}: buy budget must cover the ${signedBuyCap} ${draft.stableSymbol} signed buy cap.`
        : `${row.symbol}: buy cap cannot exceed total buy budget.`);
    }

    let sell: BasketAdjust["sell"];
    if (isTrenchDigger) {
      if (draft.exit?.mode === "takeProfit") sell = { executionsPerWindow };
    } else {
      const sellCap = normalizeDecimalAmount(row.sellCap);
      const sellBudget = normalizeDecimalAmount(row.sellBudget);
      const rawSellCap = parseAmount(sellCap, 6);
      const rawSellBudget = parseAmount(sellBudget, 6);
      if (!isValidCanonicalAmount(sellCap) || !rawSellCap || !isValidCanonicalAmount(sellBudget) || !rawSellBudget) {
        throw new Error(`${row.symbol}: enter positive sell cap and total sell budget amounts with up to 6 decimals.`);
      }
      if (rawSellCap > rawSellBudget) {
        throw new Error(`${row.symbol}: sell cap cannot exceed total sell budget.`);
      }
      sell = { capUsd: sellCap, budgetUsd: sellBudget, executionsPerWindow };
    }

    overrides[key] = {
      buy: { capTokens: signedBuyCap, budgetTokens: buyBudget, executionsPerWindow },
      ...(sell ? { sell } : {}),
      maxSpreadBps: spreadBps.get(key),
      v3Fee: advanced.v3Fee,
    };
  }

  return {
    comfort: comfortToPreset(draft.comfort),
    overrides,
    stableSpreadBps: spreadBps.get(draft.stableAddress.toLowerCase()),
    advancedConfirmed: advanced.confirmed,
    expiryDays,
    windowSeconds: windowHours * 3_600,
  };
}

type HirePlanSource = { draft: HireSettingsDraft; advanced?: HostedHireAdvanced }
  | { settings: unknown; options: BasketPermitOptions };
type HirePlanInput = HirePlanSource & {
  mode: "hire"; registry: HireRegistry; snapshot: HireSnapshot;
  /** Complete, pinned list for the hosted operator. Replace must name exactly this set. */
  liveGrantIds: readonly bigint[]; replaceGrantIds?: readonly bigint[];
};
type RenewPlanInput = GrantValidationContext & {
  mode: "renew"; vault: Address; chainId: number; stableDecimals: number;
  settings: unknown; grants: readonly GrantParamsInput[]; revokeGrantIds: readonly bigint[];
  permitTokens: readonly SettingsPermitToken[];
  guardedAdapters: readonly GuardProfile[];
};
export type SignedHirePlan = BasketPermit & {
  settings: FarmhandSettings; firstGrantId: bigint; revokedGrantIds: readonly bigint[];
};
type SignedRenewPlan = {
  transaction: SettingsTransaction; settings: FarmhandSettings; priceChecks: PermitPriceCheck[];
};

function checkedSettings(raw: unknown, chainId: number, stableDecimals: number): FarmhandSettings {
  const validated = readFarmhandSettings(raw, { chainId, stableDecimals });
  if (!validated.ok) throw new Error(validated.issues[0].message);
  if (validated.settings.farmhand === "balancer") throw new Error("This Farmhand cannot be hired or renewed.");
  return validated.settings;
}

export function validateSignedPlanGrants(
  settings: FarmhandSettings, grants: readonly GrantParamsInput[],
  { chainId, nowSeconds, stableDecimals, tokens, guardedAdapters = [] }: {
    chainId: number; nowSeconds: bigint; stableDecimals: number;
    tokens?: readonly SettingsPermitToken[]; guardedAdapters?: readonly GuardProfile[];
  },
): PermitPriceCheck[] {
  const profile = { id: chainId, guardedAdapters };
  const permit = { chainId, now: Number(nowSeconds), stableDecimals, tokens, guardedAdapters: oracleOptionalGuards(profile),
    grants: grants.map((grant, i) => ({ grantId: String(i + 1), in: grant.tokenIn, out: grant.tokenOut, adapter: grant.adapter,
      maxAmountPerTrade: grant.maxAmountPerTrade.toString(), totalBudget: grant.totalBudget.toString(), expiry: Number(grant.expiry),
      revoked: false, maxExecutionsPerWindow: grant.maxExecutionsPerWindow, windowSeconds: grant.windowSeconds })) };
  const validated = readFarmhandSettings(settings, permit);
  const priceChecks = permitPriceChecks(profile, settings, permit);
  const blockedPrice = priceChecks.find(({ severity }) => severity === "blocking");
  if (!validated.ok && (validated.issues[0].code !== "unbounded-price" || !blockedPrice)) {
    throw new Error(validated.issues[0].message);
  }
  if (blockedPrice) throw new PermitPriceError(blockedPrice);
  return priceChecks;
}

export function buildSignedHirePlan(input: HirePlanInput): SignedHirePlan;
export function buildSignedHirePlan(input: RenewPlanInput): SignedRenewPlan;
export function buildSignedHirePlan(input: HirePlanInput | RenewPlanInput): SignedHirePlan | SignedRenewPlan {
  if (input.mode === "renew") {
    const settings = checkedSettings(input.settings, input.chainId, input.stableDecimals);
    if (!input.grants.length) throw new Error("Choose at least one plan grant to renew.");
    for (const grant of input.grants) {
      const errors = validateGrant(grant, input);
      if (errors.length) throw new Error(errors[0]);
    }
    const priceChecks = validateSignedPlanGrants(settings, input.grants, { ...input, tokens: input.permitTokens });
    const calls = input.revokeGrantIds.length ? [replacementRevokeCall(input.revokeGrantIds)] : [];
    calls.push({ functionName: "grant", data: encodeGrant(input.grants) });
    return { settings, transaction: buildSettingsTransaction(input.vault, calls, settings), priceChecks };
  }

  const { registry, snapshot } = input;
  const stable = registry.settlement;
  if (!stable) throw new Error("A settlement token is required to hire.");
  const live = orderedGrantIds(input.liveGrantIds);
  const approved = orderedGrantIds(input.replaceGrantIds ?? []);
  if (live.length !== approved.length || live.some((id, index) => id !== approved[index])) {
    throw new Error("The active Farmhand permissions differ from this replacement. Review again or stop the active plan first.");
  }
  if ("draft" in input && input.draft.farmhand === "weathervane" && input.draft.basket.length !== 1) {
    throw new Error("Choose exactly one asset for Weathervane.");
  }
  const raw = "draft" in input ? buildCanonicalSettings(input.draft, registry.chainId)?.payload : input.settings;
  const settings = settingsForNewHire(checkedSettings(raw, registry.chainId, stable.decimals));
  if (!sameToken(settings.stable, stable.address)) throw new Error("Choose the settlement token for this chain.");
  const cadence = hireCadenceIssue(settings);
  if (cadence) throw new Error(cadence.message);
  const options = "draft" in input ? signedBasketOptions(input.draft, input.advanced, stable.decimals) : input.options;
  const permit = buildBasketFromIntent(registry, snapshot, settings, settingsBasket(settings, stable.decimals), options);
  validateSignedPlanGrants(settings, permit.grants.map(({ params }) => params), {
    chainId: registry.chainId, nowSeconds: snapshot.nowSeconds, stableDecimals: stable.decimals,
  });
  const transaction = live.length === 0 ? permit.transaction : buildSettingsTransaction(snapshot.vault,
    [replacementRevokeCall(live), ...permit.transaction.calls], settings);
  return { ...permit, transaction, settings, firstGrantId: snapshot.firstGrantId, revokedGrantIds: live };
}

/**
 * Validates every schema and cross-field rule for the selected Farmhand, returning gentle
 * plain-language messages and one-click fixes wherever possible.
 */
export function validateHireSettings(
  draft: HireSettingsDraft,
  context: { chainId?: number; stableDecimals?: number } = {},
): HireValidationIssue[] {
  const issues: HireValidationIssue[] = [];

  if (!draft.stableAddress) {
    issues.push({
      id: "missing-stable",
      field: "stable",
      severity: "error",
      message: "Choose a stable token to fund buys and receive trims.",
    });
  }

  if (draft.basket.length === 0) {
    issues.push({
      id: "empty-basket",
      field: "basket",
      severity: "error",
      message: "Drop at least one asset into your basket to continue.",
    });
    return issues;
  }

  if (draft.basket.length > 12) {
    issues.push({
      id: "basket-too-large",
      field: "basket",
      severity: "error",
      message: "A basket can hold at most 12 assets.",
      fix: {
        label: "Keep first 12 assets",
        apply: (d) => ({ ...d, basket: d.basket.slice(0, 12) }),
      },
    });
  }

  const isTrenchDigger = draft.farmhand === "trench-digger";
  const derivedBuyCap = isTrenchDigger ? trenchDiggerBuyCap(draft, context.stableDecimals) : undefined;
  const seen = new Set<string>();
  for (const row of draft.basket) {
    const key = row.address.toLowerCase();
    if (draft.stableAddress && key === draft.stableAddress.toLowerCase()) {
      issues.push({
        id: `stable-in-basket-${key}`,
        field: "basket",
        assetAddress: row.address,
        severity: "error",
        message: `${row.symbol} is your cash token and cannot also sit in the traded basket.`,
        fix: {
          label: `Remove ${row.symbol} from basket`,
          apply: (d) => ({ ...d, basket: d.basket.filter((x) => x.address.toLowerCase() !== key) }),
        },
      });
    }
    if (seen.has(key)) {
      issues.push({
        id: `dup-${key}`,
        field: "basket",
        assetAddress: row.address,
        severity: "error",
        message: `${row.symbol} appears more than once in the basket.`,
      });
    }
    seen.add(key);

    const buyCapNorm = isTrenchDigger ? undefined : normalizeDecimalAmount(row.buyCap);
    const buyBudgetNorm = normalizeDecimalAmount(row.buyBudget);
    const hosted = draft.farmhand === "weathervane" || draft.farmhand === "trench-digger";
    const validBuyLimit = (amount: string) => hosted ? WHOLE_AMOUNT_RE.test(amount) : isValidCanonicalAmount(amount) && parseAmount(amount, 6) !== undefined;
    const buyCapValid = buyCapNorm !== undefined && validBuyLimit(buyCapNorm);
    const buyBudgetValid = validBuyLimit(buyBudgetNorm);
    const trenchBudget = isTrenchDigger && buyBudgetValid ? BigInt(buyBudgetNorm) : undefined;

    if (!isTrenchDigger && !buyCapValid) {
      issues.push({
        id: `row-buy-cap-${key}`,
        field: "buyCap",
        assetAddress: row.address,
        severity: "error",
        message: `${row.symbol}: enter a positive per-trade buy cap in ${hosted ? "whole " : ""}${draft.stableSymbol}.`,
        fix: {
          label: `Set to ${COMFORT_DEFAULTS[draft.comfort].totalPerTradeUsd} ${draft.stableSymbol}`,
          apply: (d) => ({
            ...d,
            basket: d.basket.map((r) =>
              r.address.toLowerCase() === key ? { ...r, buyCap: String(COMFORT_DEFAULTS[d.comfort].totalPerTradeUsd) } : r,
            ),
          }),
        },
      });
    }
    if (!buyBudgetValid) {
      issues.push({
        id: `row-buy-budget-${key}`,
        field: "buyBudget",
        assetAddress: row.address,
        severity: "error",
        message: `${row.symbol}: enter a positive total buy budget in ${hosted ? "whole " : ""}${draft.stableSymbol}.`,
        fix: {
          label: `Set to ${COMFORT_DEFAULTS[draft.comfort].totalBudgetUsd} ${draft.stableSymbol}`,
          apply: (d) => ({
            ...d,
            basket: d.basket.map((r) =>
              r.address.toLowerCase() === key ? { ...r, buyBudget: String(COMFORT_DEFAULTS[d.comfort].totalBudgetUsd) } : r,
            ),
          }),
        },
      });
    } else if (derivedBuyCap !== undefined && trenchBudget !== undefined && trenchBudget < derivedBuyCap) {
      issues.push({
        id: `td-budget-below-buy-cap-${key}`,
        field: "buyBudget",
        assetAddress: row.address,
        severity: "error",
        message: `${row.symbol}: buy budget must cover the ${derivedBuyCap} ${draft.stableSymbol} signed buy cap.`,
        fix: {
          label: `Raise budget to ${derivedBuyCap} ${draft.stableSymbol}`,
          apply: (d) => ({ ...d, basket: d.basket.map((r) => r.address.toLowerCase() === key
            ? { ...r, buyBudget: derivedBuyCap.toString(), manualOverride: true } : r) }),
        },
      });
    } else if (buyCapValid && Number(buyCapNorm) > Number(buyBudgetNorm)) {
      issues.push({
        id: `row-buy-cap-gt-budget-${key}`,
        field: "buyCap",
        assetAddress: row.address,
        severity: "error",
        message: `${row.symbol}: buy cap cannot exceed its total buy budget.`,
        fix: {
          label: `Match budget at ${buyBudgetNorm} ${draft.stableSymbol}`,
          apply: (d) => ({
            ...d,
            basket: d.basket.map((r) => (r.address.toLowerCase() === key ? { ...r, buyCap: buyBudgetNorm } : r)),
          }),
        },
      });
    }

    if (draft.farmhand !== "trench-digger") {
      const sellUnit = draft.farmhand === "weathervane" ? "USD" : row.symbol;
      const maxSellDecimals = draft.farmhand === "weathervane" ? 6 : row.decimals;
      const sellCapNorm = normalizeDecimalAmount(row.sellCap);
      const sellBudgetNorm = normalizeDecimalAmount(row.sellBudget);
      const sellCapValid =
        isValidCanonicalAmount(sellCapNorm) && (!sellCapNorm.includes(".") || sellCapNorm.split(".")[1].length <= maxSellDecimals);
      const sellBudgetValid =
        isValidCanonicalAmount(sellBudgetNorm) && (!sellBudgetNorm.includes(".") || sellBudgetNorm.split(".")[1].length <= maxSellDecimals);
      const defaultSellCap = draft.farmhand === "weathervane" ? String(COMFORT_DEFAULTS[draft.comfort].totalPerTradeUsd) : "1";
      const defaultSellBudget = draft.farmhand === "weathervane" ? String(COMFORT_DEFAULTS[draft.comfort].totalBudgetUsd) : "5";

      if (!sellCapValid) {
        issues.push({
          id: `row-sell-cap-${key}`,
          field: "sellCap",
          assetAddress: row.address,
          severity: "error",
          message: `${row.symbol}: enter a positive per-trade sell cap in ${sellUnit}.`,
          fix: {
            label: `Set to ${defaultSellCap} ${sellUnit}`,
            apply: (d) => ({
              ...d,
              basket: d.basket.map((r) => (r.address.toLowerCase() === key ? { ...r, sellCap: defaultSellCap } : r)),
            }),
          },
        });
      }
      if (!sellBudgetValid) {
        issues.push({
          id: `row-sell-budget-${key}`,
          field: "sellBudget",
          assetAddress: row.address,
          severity: "error",
          message: `${row.symbol}: enter a positive total sell budget in ${sellUnit}.`,
          fix: {
            label: `Set to ${defaultSellBudget} ${sellUnit}`,
            apply: (d) => ({
              ...d,
              basket: d.basket.map((r) => (r.address.toLowerCase() === key ? { ...r, sellBudget: defaultSellBudget } : r)),
            }),
          },
        });
      } else if (sellCapValid && Number(sellCapNorm) > Number(sellBudgetNorm)) {
        issues.push({
          id: `row-sell-cap-gt-budget-${key}`,
          field: "sellCap",
          assetAddress: row.address,
          severity: "error",
          message: `${row.symbol}: sell cap cannot exceed its total sell budget.`,
          fix: {
            label: `Match sell budget at ${sellBudgetNorm} ${sellUnit}`,
            apply: (d) => ({
              ...d,
              basket: d.basket.map((r) => (r.address.toLowerCase() === key ? { ...r, sellCap: sellBudgetNorm } : r)),
            }),
          },
        });
      }
    }
  }

  if (!Number.isInteger(draft.expiryDays) || draft.expiryDays < 1 || draft.expiryDays > 365) {
    const safeDays = Math.min(365, Math.max(1, Number.isFinite(draft.expiryDays) ? Math.round(draft.expiryDays) : 30));
    issues.push({
      id: "permit-expiry-bounds",
      field: "expiryDays",
      severity: "error",
      message: "Expiry must be a whole number between 1 and 365 days.",
      fix: { label: `Set expiry to ${safeDays} days`, apply: (d) => ({ ...d, expiryDays: safeDays }) },
    });
  }
  if (!Number.isInteger(draft.windowHours) || draft.windowHours < 1 || draft.windowHours > 168) {
    const safeHours = Math.min(168, Math.max(1, Number.isFinite(draft.windowHours) ? Math.round(draft.windowHours) : 6));
    issues.push({
      id: "permit-window-bounds",
      field: "windowHours",
      severity: "error",
      message: "Rate window must be a whole number between 1 and 168 hours.",
      fix: { label: `Set window to ${safeHours} hours`, apply: (d) => ({ ...d, windowHours: safeHours }) },
    });
  }
  if (!Number.isInteger(draft.maxTradesPerWindow) || draft.maxTradesPerWindow < 1 || draft.maxTradesPerWindow > 24) {
    const safeTrades = Math.min(24, Math.max(1, Number.isFinite(draft.maxTradesPerWindow) ? Math.round(draft.maxTradesPerWindow) : 4));
    issues.push({
      id: "permit-max-trades-bounds",
      field: "maxTradesPerWindow",
      severity: "error",
      message: "Max trades per window must be a whole number between 1 and 24.",
      fix: { label: `Set to ${safeTrades} trades`, apply: (d) => ({ ...d, maxTradesPerWindow: safeTrades }) },
    });
  }

  if (draft.farmhand === "weathervane") {
    if (draft.basket.length > 1) {
      issues.push({
        id: "wv-single-asset",
        field: "asset",
        severity: "error",
        message: "Weathervane rides one asset against your cash token.",
        fix: {
          label: `Keep ${draft.basket[0].symbol} only`,
          apply: (d) => ({ ...d, basket: d.basket.slice(0, 1) }),
        },
      });
    }

    const ma = Math.round(draft.maDays);
    if (!Number.isFinite(draft.maDays) || !Number.isInteger(draft.maDays) || ma < 20 || ma > 200) {
      const clamped = Math.min(200, Math.max(20, Number.isFinite(ma) ? ma : 50));
      issues.push({
        id: "wv-ma-days",
        field: "maDays",
        severity: "error",
        message: "Moving average look-back must be a whole number between 20 and 200 days.",
        fix: {
          label: `Set to ${clamped} days`,
          apply: (d) => ({ ...d, maDays: clamped }),
        },
      });
    }

    if (!Number.isFinite(draft.hysteresisPct) || draft.hysteresisPct < 0 || draft.hysteresisPct > 10) {
      const clamped = Math.min(10, Math.max(0, Number.isFinite(draft.hysteresisPct) ? draft.hysteresisPct : 3));
      issues.push({
        id: "wv-hysteresis",
        field: "hysteresisPct",
        severity: "error",
        message: "Trend flip buffer must stay between 0% and 10%.",
        fix: {
          label: `Set buffer to ${clamped}%`,
          apply: (d) => ({ ...d, hysteresisPct: clamped }),
        },
      });
    }

    const share = Math.round(draft.riskOnSharePct);
    if (!Number.isFinite(draft.riskOnSharePct) || !Number.isInteger(draft.riskOnSharePct) || share < 10 || share > 80) {
      const clamped = Math.min(80, Math.max(10, Number.isFinite(share) ? share : 60));
      issues.push({
        id: "wv-risk-on-share",
        field: "riskOnSharePct",
        severity: "error",
        message: "Asset share when the trend is up must stay between 10% and 80%.",
        fix: {
          label: `Set asset share to ${clamped}%`,
          apply: (d) => ({ ...d, riskOnSharePct: clamped }),
        },
      });
    }

    const band = Math.round(draft.rebalanceBandPct);
    if (!Number.isFinite(draft.rebalanceBandPct) || !Number.isInteger(draft.rebalanceBandPct) || band < 5 || band > 15) {
      const clamped = Math.min(15, Math.max(5, Number.isFinite(band) ? band : 10));
      issues.push({
        id: "wv-rebalance-band",
        field: "rebalanceBandPct",
        severity: "error",
        message: "Drift band must stay between 5% and 15%.",
        fix: {
          label: `Set drift band to ${clamped}%`,
          apply: (d) => ({ ...d, rebalanceBandPct: clamped }),
        },
      });
    }

    const park = Math.round(draft.lossParkPct);
    if (!Number.isFinite(draft.lossParkPct) || !Number.isInteger(draft.lossParkPct) || park < 8 || park > 20) {
      const clamped = Math.min(20, Math.max(8, Number.isFinite(park) ? park : 12));
      issues.push({
        id: "wv-loss-park",
        field: "lossParkPct",
        severity: "error",
        message: "Max loss park line must stay between 8% and 20%.",
        fix: {
          label: `Set park line to ${clamped}%`,
          apply: (d) => ({ ...d, lossParkPct: clamped }),
        },
      });
    }

    if (!Number.isInteger(draft.resumeNonce) || draft.resumeNonce < 0 || draft.resumeNonce > 4_294_967_295) {
      issues.push({
        id: "wv-resume-nonce",
        field: "resumeNonce",
        severity: "error",
        message: "Resume counter must be a whole number starting at 0.",
        fix: {
          label: "Reset resume counter to 0",
          apply: (d) => ({ ...d, resumeNonce: 0 }),
        },
      });
    }

    if (
      draft.fillCostAlertBps !== undefined &&
      (!Number.isInteger(draft.fillCostAlertBps) || draft.fillCostAlertBps < 10 || draft.fillCostAlertBps > 140)
    ) {
      const clamped = Math.min(140, Math.max(10, Number.isFinite(draft.fillCostAlertBps) ? Math.round(draft.fillCostAlertBps) : 90));
      issues.push({
        id: "wv-fill-cost",
        field: "fillCostAlertBps",
        severity: "error",
        message: "Fill cost alert must stay between 10 and 140 bps, or leave blank for the network default.",
        fix: {
          label: `Set fill cost alert to ${clamped} bps`,
          apply: (d) => ({ ...d, fillCostAlertBps: clamped }),
        },
      });
    }
  }

  if (draft.farmhand === "trench-digger") {
    if (draft.triggers.length === 0) {
      issues.push({
        id: "td-no-triggers",
        field: "triggers",
        severity: "error",
        message: "Add at least one dip trigger so Trench Digger knows when to buy.",
        fix: {
          label: "Add 3% daily drop trigger",
          apply: (d) => ({ ...d, triggers: [{ kind: "drop24hPct", pct: 3 }] }),
        },
      });
    } else if (draft.triggers.length > 6) {
      issues.push({
        id: "td-too-many-triggers",
        field: "triggers",
        severity: "error",
        message: "Trench Digger supports at most 6 dip triggers.",
        fix: {
          label: "Keep first 6 triggers",
          apply: (d) => ({ ...d, triggers: d.triggers.slice(0, 6) }),
        },
      });
    }

    const triggerKeys = new Set<string>();
    draft.triggers.forEach((tr, idx) => {
      const k = tr.kind === "drop24hPct" ? tr.kind : `${tr.kind}:${tr.days}`;
      if (triggerKeys.has(k)) {
        issues.push({
          id: `td-dup-trigger-${idx}`,
          field: "triggers",
          severity: "error",
          message: "Each trigger rule needs a distinct look-back period.",
          fix: {
            label: "Remove duplicate trigger",
            apply: (d) => ({ ...d, triggers: d.triggers.filter((_, j) => j !== idx) }),
          },
        });
      }
      triggerKeys.add(k);

      if (tr.kind === "drop24hPct" && (tr.pct < 0.5 || tr.pct > 50)) {
        const clamped = Math.min(50, Math.max(0.5, tr.pct));
        issues.push({
          id: `td-drop-bounds-${idx}`,
          field: "triggers",
          severity: "error",
          message: "24-hour drop trigger must stay between 0.5% and 50%.",
          fix: {
            label: `Set to ${clamped}%`,
            apply: (d) => ({
              ...d,
              triggers: d.triggers.map((x, j) => (j === idx && x.kind === "drop24hPct" ? { ...x, pct: clamped } : x)),
            }),
          },
        });
      }
      if (tr.kind !== "drop24hPct" && (tr.pct < 1 || tr.pct > 80 || tr.days < 1 || tr.days > 90)) {
        const safePct = Math.min(80, Math.max(1, tr.pct));
        const safeDays = Math.min(90, Math.max(1, Math.round(tr.days)));
        issues.push({
          id: `td-lookback-bounds-${idx}`,
          field: "triggers",
          severity: "error",
          message: "Look-back triggers need 1 to 90 days and a 1% to 80% drop.",
          fix: {
            label: `Set to ${safePct}% over ${safeDays}d`,
            apply: (d) => ({
              ...d,
              triggers: d.triggers.map((x, j) =>
                j === idx && x.kind !== "drop24hPct" ? { ...x, days: safeDays, pct: safePct } : x,
              ),
            }),
          },
        });
      }
    });

    const invalidMultiplier = draft.useDeeperDip &&
      (!Number.isFinite(draft.deeperDipMultiplier) || draft.deeperDipMultiplier <= 1 || draft.deeperDipMultiplier > 3);
    if (invalidMultiplier) {
      issues.push({
        id: "td-mult-bounds",
        field: "deeperDipMultiplier",
        severity: "error",
        message: "Deeper-dip multiplier must sit above 1 and at most 3.",
        fix: { label: "Set multiplier to 1.5x", apply: (d) => ({ ...d, deeperDipMultiplier: 1.5 }) },
      });
    }
    if (!trenchDiggerBuyCap(invalidMultiplier ? { ...draft, useDeeperDip: false } : draft, context.stableDecimals)) {
      issues.push({
        id: "td-buy-size-invalid",
        field: "buySize",
        severity: "error",
        message: `Enter a positive ${draft.stableSymbol} buy amount within the permission’s limit and token precision.`,
        fix: {
          label: `Set to 25 ${draft.stableSymbol}`,
          apply: (d) => ({ ...d, buySize: "25" }),
        },
      });
    }

    const roundedCooldown = Math.round(draft.cooldownHours);
    if (!Number.isFinite(roundedCooldown) || roundedCooldown < 6 || roundedCooldown > 168 || roundedCooldown % 6 !== 0) {
      const snapped = Math.min(168, Math.max(6, Math.round((Number.isFinite(roundedCooldown) ? roundedCooldown : 6) / 6) * 6));
      issues.push({
        id: "td-cooldown-cadence",
        field: "cooldownHours",
        severity: "error",
        message: "Choose a cooldown of at least 6 hours in whole 6-hour windows.",
        fix: {
          label: `Set cooldown to ${snapped}h`,
          apply: (d) => ({ ...d, cooldownHours: snapped }),
        },
      });
    }

    if (draft.maxSourceGapPct < 0.1 || draft.maxSourceGapPct > 10) {
      issues.push({
        id: "td-gap-bounds",
        field: "maxSourceGapPct",
        severity: "error",
        message: "Coinbase vs Chainlink cross-check gap must stay between 0.1% and 10%.",
        fix: { label: "Reset cross-check to 2%", apply: (d) => ({ ...d, maxSourceGapPct: 2 }) },
      });
    }

    const dailyAllowedByGrant = Math.floor((24 / Math.max(1, draft.windowHours)) * draft.maxTradesPerWindow);
    if (draft.maxBuysPerDay > dailyAllowedByGrant && dailyAllowedByGrant >= 1) {
      issues.push({
        id: "td-max-buys-rate",
        field: "maxBuysPerDay",
        severity: "error",
        message: `Max ${draft.maxBuysPerDay} buys per day exceeds your permission’s rate of ${dailyAllowedByGrant} trades per day.`,
        fix: {
          label: `Match permission at ${dailyAllowedByGrant} per day`,
          apply: (d) => ({ ...d, maxBuysPerDay: dailyAllowedByGrant }),
        },
      });
    }
  }

  if (draft.maxSlippageBps !== undefined &&
      (!Number.isInteger(draft.maxSlippageBps) || draft.maxSlippageBps < 1 || draft.maxSlippageBps > MAX_SLIPPAGE_BPS)) {
    issues.push({
      id: "max-slippage-bounds",
      field: "maxSlippageBps",
      severity: "error",
      message: `The slippage limit must be a whole number of basis points from 1 to ${MAX_SLIPPAGE_BPS} (0.01% to ${MAX_SLIPPAGE_BPS / 100}%).`,
      fix: { label: `Use the default of ${DEFAULT_MAX_SLIPPAGE_BPS / 100}%`, apply: (d) => ({ ...d, maxSlippageBps: undefined }) },
    });
  }

  if (draft.farmhand === "blue-chip") {
    issues.push({
      id: "bc-coming-later",
      field: "farmhand",
      severity: "error",
      message: "Blue Chip is not built yet. It is planned for tokenized stocks on Base mainnet.",
      fix: {
        label: "Switch to Weathervane",
        apply: (d) => ({ ...d, farmhand: "weathervane" }),
      },
    });
  }

  // Run the generated schema & cross-field validator from schemas/farmhands so wire-format parity always holds.
  if (draft.farmhand === "weathervane" || draft.farmhand === "trench-digger") {
    const chainId = context.chainId ?? 296;
    const bundle = buildCanonicalSettings(draft, chainId);
    if (bundle) {
      const schemaResult = readFarmhandSettings(bundle.payload, {
        chainId,
        stableDecimals: context.stableDecimals,
      });
      const mapField = (path: string): string => {
        const clean = path.replace(/^\//, "").split("/")[0];
        return clean || "settings";
      };
      const existingFields = new Set(issues.map((i) => i.field));
      if (!schemaResult.ok) {
        schemaResult.issues.forEach((si, idx) => {
          const field = mapField(si.path);
          if (!existingFields.has(field)) {
            issues.push({
              id: `schema-${si.code ?? "invalid"}-${idx}`,
              field,
              severity: "error",
              message: si.message,
            });
            existingFields.add(field);
          }
        });
      } else {
        const cadence = hireCadenceIssue(schemaResult.settings);
        if (cadence && !existingFields.has("cooldownHours")) {
          issues.push({
            id: "schema-cadence",
            field: "cooldownHours",
            severity: "error",
            message: cadence.message,
          });
        }
      }
    }
  }

  return issues;
}

/** Summarizes combined limits across every asset permit in the basket in plain language. */
export function summarizeHireTotals(draft: HireSettingsDraft, stableDecimals?: number): HireBasketTotals {
  const assetCount = draft.basket.length;
  const isTrenchDigger = draft.farmhand === "trench-digger";
  const sidesPerAsset = isTrenchDigger && draft.exit?.mode !== "takeProfit" ? 1 : 2;
  const permitCount = assetCount * sidesPerAsset;
  const maxTradesPerWindow = permitCount * Math.max(1, Math.round(draft.maxTradesPerWindow));
  const windowHours = Math.max(1, Math.round(draft.windowHours));
  const windowSeconds = windowHours * 3600;
  const maxPerTradeUsd = isTrenchDigger ? undefined : draft.basket.reduce((sum, r) => sum + Math.max(0, Number(r.buyCap) || 0), 0);
  const totalBudgetUsd = draft.basket.reduce((sum, r) => sum + Math.max(0, Number(r.buyBudget) || 0), 0);
  const assetLabel = `${assetCount} ${assetCount === 1 ? "asset" : "assets"}`;
  const windowLabel = windowHours === 1 ? "1 hour" : `${windowHours} hours`;
  const prefix = `At most ${maxTradesPerWindow} trades every ${windowLabel} across ${assetLabel}`;
  const cap = isTrenchDigger ? trenchDiggerBuyCap(draft, stableDecimals) : undefined;
  const sentence = isTrenchDigger
    ? `${prefix}${cap !== undefined ? `, with a ${cap} ${draft.stableSymbol} cap per buy` : ""}.`
    : `${prefix}, at most $${Math.round(maxPerTradeUsd ?? 0).toLocaleString("en-US")} per trade.`;
  return {
    assetCount,
    permitCount,
    maxTradesPerWindow,
    windowSeconds,
    maxPerTradeUsd,
    totalBudgetUsd,
    sentence,
  };
}

/** Human-readable trigger phrase, zero parentheses or em dashes. */
export function describeTrigger(trigger: TrenchDiggerTrigger, symbolLabel = "an asset"): string {
  switch (trigger.kind) {
    case "drop24hPct":
      return `Buy when ${symbolLabel} drops ${trigger.pct}% in a day`;
    case "belowHighPct":
      return `Buy when ${symbolLabel} is ${trigger.pct}% below its ${trigger.days}-day high`;
    case "belowAvgPct":
      return `Buy when ${symbolLabel} is ${trigger.pct}% below its ${trigger.days}-day average`;
  }
}

/** Evaluates live readiness status chips for each token in the basket. */
export function deriveBasketAssetChecks(input: {
  config: ChainConfig;
  state?: VaultState;
  basket: readonly HireBasketRow[];
  routeChecks?: readonly RouteAvailability[];
  /** The draft's slippage limit, for the price-check-off line. Absent means the default. */
  maxSlippageBps?: number;
}): BasketAssetCheck[] {
  const { config, state, basket, routeChecks = [], maxSlippageBps } = input;
  const hasFactory = Boolean(config.factory);

  return basket.map((row) => {
    const cfgToken = config.tokens.find((t) => t.address.toLowerCase() === row.address.toLowerCase());
    const liveToken = state?.tokens.find((t) => t.address.toLowerCase() === row.address.toLowerCase());
    const feed =
      cfgToken?.feed ??
      config.feeds.find((f) => f.address.toLowerCase() === (liveToken?.config.feed ?? "").toLowerCase());

    if (!hasFactory || !cfgToken) {
      return {
        address: row.address,
        symbol: row.symbol,
        status: "not-deployed",
        label: "Not deployed on this network",
        detail: `No live deployment record for ${row.symbol} on ${config.name} yet.`,
      };
    }

    const blockedRoute = routeChecks.find(
      (rc) =>
        (rc.tokenIn.toLowerCase() === row.address.toLowerCase() || rc.tokenOut.toLowerCase() === row.address.toLowerCase()) &&
        rc.cap.kind !== "passes" && rc.cap.kind !== "price-check-off",
    );
    const priceCheck: PriceCheckState | undefined = liveToken?.config.allowed
      ? liveToken.config.oracleCheckDisabled ? "off" : "on" : undefined;
    if (blockedRoute || config.routeUnavailable) {
      return {
        address: row.address,
        symbol: row.symbol,
        status: "blocked-price",
        label: "Blocked by the price check",
        detail: config.routeUnavailable ?? (blockedRoute?.cap.kind === "unavailable"
          ? "The swap venue could not quote this route right now, so trades hold until it can."
          : "Current pool quote sits below the vault's Chainlink floor."),
        feedDescription: feed?.description,
        priceCheck,
      };
    }

    if (priceCheck === "off") {
      // Trades are bounded by a fresh venue quote less the owner's slippage limit; the feed, if any, only prices it.
      // That bound is on-chain only through a guarded adapter. Through a plain adapter nothing on-chain bounds the
      // price: blocked on mainnet, a plain warning on testnets.
      const adapter = getHireRegistry(config).adapter?.address;
      if (classifyCheckOff(adapter, config.guardedAdapters) === "oracle-check-required") {
        return {
          address: row.address,
          symbol: row.symbol,
          status: "blocked-price",
          label: "Route needs the price check on",
          detail: ORACLE_CHECK_REQUIRED_TEXT,
          feedDescription: feed?.description,
          priceCheck,
          oracleCheckRequired: true,
        };
      }
      const bound = priceBound(false, adapter, oracleOptionalGuards(config));
      if (bound === "unbounded") {
        const severity = unboundedPriceSeverity(config.id);
        return {
          address: row.address,
          symbol: row.symbol,
          status: severity === "error" ? "blocked-price" : "ready",
          label: severity === "error" ? "No on-chain price bound" : "Ready, testnet only",
          detail: severity === "error"
            ? unboundedPriceText(config.id)
            : `${priceCheckOffLine(row.symbol, maxSlippageBps)} ${unboundedPriceText(config.id)}`,
          feedDescription: feed?.description,
          priceCheck,
          priceBound: bound,
          unboundedPrice: severity,
        };
      }
      return {
        address: row.address,
        symbol: row.symbol,
        status: "ready",
        label: "Ready",
        detail: priceCheckOffLine(row.symbol, maxSlippageBps),
        feedDescription: feed?.description,
        priceCheck,
        priceBound: bound,
      };
    }

    if (liveToken && priceCheck === "on" && liveToken.balance && liveToken.balance > 0n && liveToken.usdValue === undefined) {
      return {
        address: row.address,
        symbol: row.symbol,
        status: "feed-stale",
        label: "Feed stale",
        detail: "The Chainlink feed needs a fresh update before trades can run.",
        feedDescription: feed?.description,
        priceCheck,
      };
    }

    return {
      address: row.address,
      symbol: row.symbol,
      status: "ready",
      label: "Ready",
      detail: feed ? `Chainlink ${feed.description} active.` : "Configured for on-chain whitelist and route.",
      feedDescription: feed?.description,
      priceCheck,
    };
  });
}

/** One-sentence plain contract summary for the active Farmhand draft. */
export function buildHireContractHeadline(draft: HireSettingsDraft): string {
  const symbols = draft.basket.map((b) => b.symbol);
  const marketText =
    symbols.length === 0
      ? "no assets yet"
      : symbols.length <= 3
        ? symbols.join(", ")
        : `${symbols.slice(0, 2).join(", ")} and ${symbols.length - 2} more`;

  if (draft.farmhand === "trench-digger") {
    const first = draft.triggers[0] ? describeTrigger(draft.triggers[0], symbols.length === 1 ? symbols[0] : "any basket asset") : "Buy dips";
    const gate = draft.newsGate === "on"
      ? "News Gate pauses new buys around Fed and CPI news, USDC depegs, and major shocks."
      : "News Gate is off.";
    const exit = draft.exit?.mode === "takeProfit"
      ? `Take profit at +${draft.exit.upPct}% by selling ${draft.exit.sellSharePct}% of the position, then ${draft.exit.after === "stop" ? "stop buying" : "wait for another dip"}.`
      : "Hold the position after buying.";
    return `${first}, spending ${draft.buySize || "0"} ${draft.stableSymbol} per base buy up to ${draft.maxBuysPerDay} times a day, cross-checked against Chainlink within ${draft.maxSourceGapPct}%. ${exit} ${gate}`;
  }

  if (draft.farmhand === "blue-chip") {
    return "Blue Chip is not built yet. It is planned for tokenized stocks on Base mainnet.";
  }

  if (draft.farmhand === "custom") {
    return `Allow your own agent to trade ${marketText} against ${draft.stableSymbol} within your per-trade caps, rate window and price check.`;
  }

  const asset = symbols[0] ?? "your asset";
  const gateText = draft.newsGate === "on"
    ? "News Gate pauses new buys around Fed and CPI news, USDC depegs, and major shocks."
    : "News Gate is off.";
  const finalDayText = draft.exitBeforeExpiry
    ? ` Sells back to ${draft.stableSymbol} 24 hours before the plan ends.`
    : "";
  const modelText = draft.decisionModel === "shadow"
    ? "Decision model shadow check enabled before buys."
    : "Fixed rules only, decision model off.";
  return `Hold ${draft.riskOnSharePct}% in ${asset} more than ${draft.hysteresisPct}% above its ${draft.maDays}-day average, move to ${draft.stableSymbol} more than ${draft.hysteresisPct}% below, and hold steady in between.${finalDayText} ${gateText} ${modelText}`;
}
