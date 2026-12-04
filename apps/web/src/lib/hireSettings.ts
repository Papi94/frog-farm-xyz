import { keccak256, toBytes, type Address, type Hex } from "viem";
import type { ChainConfig, TokenInfo } from "@/config/chains";
import type { VaultState } from "./chainReads";
import type { PermitPreset } from "./permit";
import type { RouteAvailability } from "./routeAvailability";

export type HireFarmhandId = "weathervane" | "trench-digger" | "balancer" | "custom";
export type ComfortTier = "careful" | "standard" | "busy";
export type DecisionModelMode = "on" | "rules-only";
export type NewsCautionMode = "standard" | "strict";
export type ExecutionMode = "swap" | "orders";
export type PriceSourceMode = "coinbase" | "chainlink";

export interface WeathervaneBasketItem {
  asset: string;
  targetPct: number;
  trimAbovePct: number;
}

export interface WeathervaneSettingsV1 {
  schemaVersion: "1";
  farmhand: "weathervane";
  rulebook: "weathervane-btc-1.1.0";
  chainId: number;
  stable: string;
  basket: WeathervaneBasketItem[];
  comfort: ComfortTier;
  decisionModel: DecisionModelMode;
  newsCaution: NewsCautionMode;
  execution: ExecutionMode;
  notes?: string;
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
}

export interface BalancerBasketItem {
  asset: string;
  targetPct: number;
}

export interface BalancerSettingsV1 {
  schemaVersion: "1";
  farmhand: "balancer";
  rulebook: "band-1.1.0";
  chainId: number;
  stable: string;
  stableTargetPct: number;
  basket: BalancerBasketItem[];
  bandPts: number;
  stepUsd: string;
}

export type FarmhandSettingsPayload =
  | WeathervaneSettingsV1
  | TrenchDiggerSettingsV1
  | BalancerSettingsV1;

export type BasketAssetStatusCode = "ready" | "blocked-price" | "feed-stale" | "not-deployed";

export interface BasketAssetCheck {
  address: Address;
  symbol: string;
  status: BasketAssetStatusCode;
  label: string;
  detail: string;
  feedDescription?: string;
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
  // Weathervane-specific
  decisionModel: DecisionModelMode;
  newsCaution: NewsCautionMode;
  execution: ExecutionMode;
  notes: string;
  // Trench Digger-specific
  triggers: TrenchDiggerTrigger[];
  buySize: string;
  useDeeperDip: boolean;
  deeperDipMultiplier: number;
  cooldownHours: number;
  maxBuysPerDay: number;
  priceSource: PriceSourceMode;
  maxSourceGapPct: number;
  // Balancer-specific
  stableTargetPct: number;
  bandPts: number;
  stepUsd: string;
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
  maxPerTradeUsd: number;
  totalBudgetUsd: number;
  sentence: string;
}

export interface CanonicalSettingsBundle {
  schemaId: "weathervane.v1" | "trench-digger.v1" | "balancer.v1";
  payload: FarmhandSettingsPayload;
  canonicalJson: string;
  hash: Hex;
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

const FORBIDDEN_NOTES_RE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/;
const CANONICAL_AMOUNT_RE = /^(0|[1-9][0-9]{0,11})(\.[0-9]{0,17}[1-9])?$/;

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
): HireBasketRow[] {
  if (basket.length === 0) return [];
  const totalTarget = basket.reduce((sum, row) => sum + Math.max(1, row.targetPct), 0);
  return basket.map((row) => {
    if (row.manualOverride) return row;
    const share = Math.max(1, row.targetPct) / totalTarget;
    const cap = Math.max(1, Math.round(totalPerTradeUsd * share));
    const budget = Math.max(cap, Math.round(totalBudgetUsd * share));
    return {
      ...row,
      buyCap: String(cap),
      buyBudget: String(budget),
      sellCap: row.sellCap || "1",
      sellBudget: row.sellBudget || "5",
    };
  });
}

export function createInitialHireDraft(input: {
  farmhand: HireFarmhandId;
  stable?: TokenInfo;
  initialAssets: readonly TokenInfo[];
  comfort?: ComfortTier;
}): HireSettingsDraft {
  const comfort = input.comfort ?? "standard";
  const tier = COMFORT_DEFAULTS[comfort];
  const count = Math.max(1, input.initialAssets.length);
  const perTarget = input.farmhand === "balancer"
    ? Math.max(5, Math.floor(80 / count))
    : Math.max(5, Math.min(40, Math.floor(80 / count)));

  const rawBasket: HireBasketRow[] = input.initialAssets.map((t) => ({
    address: t.address,
    symbol: t.symbol,
    decimals: t.decimals,
    targetPct: perTarget,
    trimAbovePct: Math.min(80, perTarget + 15),
    buyCap: String(Math.max(1, Math.round(tier.totalPerTradeUsd / count))),
    buyBudget: String(Math.max(1, Math.round(tier.totalBudgetUsd / count))),
    sellCap: "1",
    sellBudget: "5",
  }));

  const basket = splitBasketByTarget(rawBasket, tier.totalPerTradeUsd, tier.totalBudgetUsd);
  const balancerTotal = basket.reduce((s, r) => s + r.targetPct, 0);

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
    decisionModel: "on",
    newsCaution: "standard",
    execution: "swap",
    notes: "",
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
    stableTargetPct: Math.max(0, 100 - balancerTotal),
    bandPts: 5,
    stepUsd: tier.stepUsd,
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

export function buildCanonicalSettings(
  draft: HireSettingsDraft,
  chainId: number,
): CanonicalSettingsBundle | undefined {
  if (draft.farmhand === "custom" || !draft.stableAddress || draft.basket.length === 0) return undefined;
  const stable = draft.stableAddress.toLowerCase();

  if (draft.farmhand === "weathervane") {
    const trimmedNotes = draft.notes.trim();
    const payload: WeathervaneSettingsV1 = {
      schemaVersion: "1",
      farmhand: "weathervane",
      rulebook: "weathervane-btc-1.1.0",
      chainId,
      stable,
      basket: draft.basket.map((row) => ({
        asset: row.address.toLowerCase(),
        targetPct: Math.round(row.targetPct),
        trimAbovePct: Math.round(row.trimAbovePct),
      })),
      comfort: draft.comfort,
      decisionModel: draft.decisionModel,
      newsCaution: draft.newsCaution,
      execution: draft.execution,
      ...(trimmedNotes ? { notes: trimmedNotes } : {}),
    };
    const canonicalJson = canonicalJsonString(payload);
    return { schemaId: "weathervane.v1", payload, canonicalJson, hash: keccak256(toBytes(canonicalJson)) };
  }

  if (draft.farmhand === "trench-digger") {
    const payload: TrenchDiggerSettingsV1 = {
      schemaVersion: "1",
      farmhand: "trench-digger",
      rulebook: "trench-digger-1.0.0",
      chainId,
      stable,
      assets: draft.basket.map((row) => row.address.toLowerCase()),
      triggers: draft.triggers.map((t) => ({ ...t })),
      buySize: normalizeDecimalAmount(draft.buySize),
      ...(draft.useDeeperDip ? { deeperDipMultiplier: draft.deeperDipMultiplier } : {}),
      cooldownHours: Math.round(draft.cooldownHours),
      maxBuysPerDay: Math.round(draft.maxBuysPerDay),
      priceSource: draft.priceSource,
      maxSourceGapPct: draft.maxSourceGapPct,
    };
    const canonicalJson = canonicalJsonString(payload);
    return { schemaId: "trench-digger.v1", payload, canonicalJson, hash: keccak256(toBytes(canonicalJson)) };
  }

  const payload: BalancerSettingsV1 = {
    schemaVersion: "1",
    farmhand: "balancer",
    rulebook: "band-1.1.0",
    chainId,
    stable,
    stableTargetPct: Math.round(draft.stableTargetPct),
    basket: draft.basket.map((row) => ({
      asset: row.address.toLowerCase(),
      targetPct: Math.round(row.targetPct),
    })),
    bandPts: Math.round(draft.bandPts),
    stepUsd: normalizeDecimalAmount(draft.stepUsd),
  };
  const canonicalJson = canonicalJsonString(payload);
  return { schemaId: "balancer.v1", payload, canonicalJson, hash: keccak256(toBytes(canonicalJson)) };
}

/**
 * Validates every schema and cross-field rule for the selected Farmhand, returning gentle
 * plain-language messages and one-click fixes wherever possible.
 */
export function validateHireSettings(
  draft: HireSettingsDraft,
  options: { rangeOrdersEnabled?: boolean } = {},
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
  }

  if (draft.farmhand === "weathervane") {
    const targetSum = draft.basket.reduce((sum, row) => sum + Math.round(row.targetPct), 0);
    if (targetSum > 90) {
      const largest = [...draft.basket].sort((a, b) => b.targetPct - a.targetPct)[0];
      const excess = targetSum - 90;
      const lowered = Math.max(5, Math.round(largest.targetPct) - excess);
      const canSingleFix = targetSum - (Math.round(largest.targetPct) - lowered) <= 90;
      issues.push({
        id: "wv-target-sum",
        field: "basket",
        assetAddress: canSingleFix ? largest.address : undefined,
        severity: "error",
        message: `Target shares add up to ${targetSum}%, above the 90% maximum so at least 10% stays in cash.`,
        fix: canSingleFix
          ? {
              label: `Lower ${largest.symbol} target to ${lowered}%`,
              apply: (d) => ({
                ...d,
                basket: d.basket.map((r) =>
                  r.address.toLowerCase() === largest.address.toLowerCase()
                    ? { ...r, targetPct: lowered, trimAbovePct: Math.max(r.trimAbovePct, lowered + 5) }
                    : r,
                ),
              }),
            }
          : {
              label: "Scale targets to 90%",
              apply: (d) => {
                const factor = 90 / targetSum;
                let running = 0;
                const scaled = d.basket.map((r, idx) => {
                  const next = idx === d.basket.length - 1
                    ? Math.max(5, 90 - running)
                    : Math.max(5, Math.floor(r.targetPct * factor));
                  running += next;
                  return { ...r, targetPct: next, trimAbovePct: Math.max(r.trimAbovePct, Math.min(80, next + 8)) };
                });
                return { ...d, basket: scaled };
              },
            },
      });
    }

    for (const row of draft.basket) {
      const t = Math.round(row.targetPct);
      const trim = Math.round(row.trimAbovePct);
      if (t < 5 || t > 60) {
        const clamped = Math.min(60, Math.max(5, t));
        issues.push({
          id: `wv-target-bounds-${row.address}`,
          field: "basket",
          assetAddress: row.address,
          severity: "error",
          message: `${row.symbol} target must stay between 5% and 60%.`,
          fix: {
            label: `Set ${row.symbol} target to ${clamped}%`,
            apply: (d) => ({
              ...d,
              basket: d.basket.map((r) =>
                r.address === row.address
                  ? { ...r, targetPct: clamped, trimAbovePct: Math.max(r.trimAbovePct, Math.min(80, clamped + 5)) }
                  : r,
              ),
            }),
          },
        });
      }
      if (trim <= t || trim > 80 || trim < 6) {
        const safeTrim = Math.min(80, Math.max(6, Math.min(60, Math.max(5, t)) + 10));
        issues.push({
          id: `wv-trim-${row.address}`,
          field: "basket",
          assetAddress: row.address,
          severity: "error",
          message: `${row.symbol} trim line must sit above its ${t}% target and at most 80%.`,
          fix: {
            label: `Set ${row.symbol} trim to ${safeTrim}%`,
            apply: (d) => ({
              ...d,
              basket: d.basket.map((r) => (r.address === row.address ? { ...r, trimAbovePct: safeTrim } : r)),
            }),
          },
        });
      }
    }

    if (draft.notes.length > 280) {
      issues.push({
        id: "wv-notes-length",
        field: "notes",
        severity: "error",
        message: "Notes must stay at or under 280 characters.",
        fix: {
          label: "Shorten to 280 characters",
          apply: (d) => ({ ...d, notes: d.notes.trim().slice(0, 280).trimEnd() }),
        },
      });
    } else if (draft.notes.length > 0 && (/^ | $/.test(draft.notes) || FORBIDDEN_NOTES_RE.test(draft.notes))) {
      issues.push({
        id: "wv-notes-chars",
        field: "notes",
        severity: "error",
        message: "Notes must be plain single-line text without leading or trailing spaces.",
        fix: {
          label: "Clean up notes",
          apply: (d) => ({
            ...d,
            notes: d.notes.replace(new RegExp(FORBIDDEN_NOTES_RE.source, "g"), " ").replace(/\s+/g, " ").trim().slice(0, 280),
          }),
        },
      });
    }

    if (draft.execution === "orders" && !options.rangeOrdersEnabled) {
      issues.push({
        id: "wv-orders-soon",
        field: "execution",
        severity: "error",
        message: "Range orders need Vault v2 and are coming soon.",
        fix: {
          label: "Use Swap now",
          apply: (d) => ({ ...d, execution: "swap" }),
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

    const minAssetBuyCap = Math.min(...draft.basket.map((r) => Number(r.buyCap) || 0));
    const buyNum = Number(draft.buySize);
    if (!isValidCanonicalAmount(draft.buySize) || !Number.isFinite(buyNum) || buyNum <= 0) {
      issues.push({
        id: "td-buy-size-invalid",
        field: "buySize",
        severity: "error",
        message: `Enter a positive ${draft.stableSymbol} buy amount.`,
        fix: {
          label: `Set to 25 ${draft.stableSymbol}`,
          apply: (d) => ({ ...d, buySize: "25" }),
        },
      });
    } else if (minAssetBuyCap > 0 && buyNum > minAssetBuyCap) {
      issues.push({
        id: "td-buy-size-cap",
        field: "buySize",
        severity: "error",
        message: `Buy size of ${buyNum} ${draft.stableSymbol} exceeds the ${minAssetBuyCap} ${draft.stableSymbol} per-trade cap.`,
        fix: {
          label: `Match cap at ${minAssetBuyCap} ${draft.stableSymbol}`,
          apply: (d) => ({ ...d, buySize: String(minAssetBuyCap) }),
        },
      });
    } else if (draft.useDeeperDip) {
      const worstTier = buyNum * draft.deeperDipMultiplier * draft.deeperDipMultiplier;
      if (draft.deeperDipMultiplier <= 1 || draft.deeperDipMultiplier > 3) {
        issues.push({
          id: "td-mult-bounds",
          field: "deeperDipMultiplier",
          severity: "error",
          message: "Deeper-dip multiplier must sit above 1 and at most 3.",
          fix: { label: "Set multiplier to 1.5x", apply: (d) => ({ ...d, deeperDipMultiplier: 1.5 }) },
        });
      } else if (minAssetBuyCap > 0 && worstTier > minAssetBuyCap) {
        const safeBuy = Math.max(1, Math.floor(minAssetBuyCap / (draft.deeperDipMultiplier * draft.deeperDipMultiplier)));
        issues.push({
          id: "td-mult-cap",
          field: "deeperDipMultiplier",
          severity: "error",
          message: `Largest deeper-dip tier would spend ${worstTier.toFixed(2)} ${draft.stableSymbol}, above the ${minAssetBuyCap} ${draft.stableSymbol} cap.`,
          fix: {
            label: `Lower base buy to ${safeBuy} ${draft.stableSymbol}`,
            apply: (d) => ({ ...d, buySize: String(safeBuy) }),
          },
        });
      }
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
        message: `Max ${draft.maxBuysPerDay} buys per day exceeds your permit rate of ${dailyAllowedByGrant} trades per day.`,
        fix: {
          label: `Match permit at ${dailyAllowedByGrant} per day`,
          apply: (d) => ({ ...d, maxBuysPerDay: dailyAllowedByGrant }),
        },
      });
    }
  }

  if (draft.farmhand === "balancer") {
    const assetSum = draft.basket.reduce((s, r) => s + Math.round(r.targetPct), 0);
    const total = assetSum + Math.round(draft.stableTargetPct);
    if (total !== 100) {
      const neededStable = 100 - assetSum;
      issues.push({
        id: "bal-sum-100",
        field: "basket",
        severity: "error",
        message: `Asset targets plus cash share equal ${total}%. Balancer targets must add up to 100%.`,
        fix:
          neededStable >= 0 && neededStable <= 99
            ? {
                label: `Set cash share to ${neededStable}%`,
                apply: (d) => ({ ...d, stableTargetPct: neededStable }),
              }
            : {
                label: "Rebalance targets to 100%",
                apply: (d) => {
                  const per = Math.max(5, Math.floor(80 / d.basket.length));
                  const next = d.basket.map((r) => ({ ...r, targetPct: per }));
                  const sum = next.reduce((s, r) => s + r.targetPct, 0);
                  return { ...d, basket: next, stableTargetPct: Math.max(0, 100 - sum) };
                },
              },
      });
    }

    const band = Math.round(draft.bandPts);
    if (band < 3 || band > 15) {
      const clamped = Math.min(15, Math.max(3, band));
      issues.push({
        id: "bal-band-bounds",
        field: "bandPts",
        severity: "error",
        message: "Rebalance band must sit between 3 and 15 percentage points.",
        fix: { label: `Set band to ${clamped} pts`, apply: (d) => ({ ...d, bandPts: clamped }) },
      });
    } else {
      for (const row of draft.basket) {
        const t = Math.round(row.targetPct);
        if (t - band < 1 || t + band > 99) {
          const maxSafe = Math.max(3, Math.min(15, t - 1, 99 - t));
          issues.push({
            id: `bal-band-fit-${row.address}`,
            field: "bandPts",
            assetAddress: row.address,
            severity: "error",
            message: `${row.symbol} target ${t}% with a ${band}-point band crosses the 1% to 99% guardrail.`,
            fix:
              t >= 4 && t <= 96
                ? {
                    label: `Tighten band to ${maxSafe} pts`,
                    apply: (d) => ({ ...d, bandPts: maxSafe }),
                  }
                : {
                    label: `Raise ${row.symbol} target to 10%`,
                    apply: (d) => ({
                      ...d,
                      basket: d.basket.map((r) => (r.address === row.address ? { ...r, targetPct: 10 } : r)),
                    }),
                  },
          });
        }
      }
    }

    const stepNum = Number(draft.stepUsd);
    const minCap = Math.min(...draft.basket.map((r) => Number(r.buyCap) || 0));
    if (!isValidCanonicalAmount(draft.stepUsd) || !Number.isFinite(stepNum) || stepNum <= 0) {
      issues.push({
        id: "bal-step-invalid",
        field: "stepUsd",
        severity: "error",
        message: `Enter a positive ${draft.stableSymbol} rebalance step.`,
        fix: { label: `Set step to 50 ${draft.stableSymbol}`, apply: (d) => ({ ...d, stepUsd: "50" }) },
      });
    } else if (minCap > 0 && stepNum > minCap) {
      issues.push({
        id: "bal-step-cap",
        field: "stepUsd",
        severity: "error",
        message: `Rebalance step of ${stepNum} ${draft.stableSymbol} exceeds the ${minCap} ${draft.stableSymbol} per-trade cap.`,
        fix: { label: `Match cap at ${minCap} ${draft.stableSymbol}`, apply: (d) => ({ ...d, stepUsd: String(minCap) }) },
      });
    }
  }

  return issues;
}

/** Summarizes combined limits across every asset permit in the basket in plain language. */
export function summarizeHireTotals(draft: HireSettingsDraft): HireBasketTotals {
  const assetCount = draft.basket.length;
  const sidesPerAsset = draft.farmhand === "trench-digger" ? 1 : 2;
  const permitCount = assetCount * sidesPerAsset;
  const maxTradesPerWindow = permitCount * Math.max(1, Math.round(draft.maxTradesPerWindow));
  const windowHours = Math.max(1, Math.round(draft.windowHours));
  const windowSeconds = windowHours * 3600;
  const maxPerTradeUsd = draft.basket.reduce((sum, r) => sum + Math.max(0, Number(r.buyCap) || 0), 0);
  const totalBudgetUsd = draft.basket.reduce((sum, r) => sum + Math.max(0, Number(r.buyBudget) || 0), 0);
  const perTradeDisplay = maxPerTradeUsd > 0 ? `$${Math.round(maxPerTradeUsd).toLocaleString("en-US")}` : "$0";
  const assetLabel = `${assetCount} ${assetCount === 1 ? "asset" : "assets"}`;
  const windowLabel = windowHours === 1 ? "1 hour" : `${windowHours} hours`;
  const sentence = `At most ${maxTradesPerWindow} trades every ${windowLabel} across ${assetLabel}, at most ${perTradeDisplay} per trade.`;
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
}): BasketAssetCheck[] {
  const { config, state, basket, routeChecks = [] } = input;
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
        rc.cap.kind !== "passes",
    );
    if (blockedRoute || config.routeUnavailable) {
      return {
        address: row.address,
        symbol: row.symbol,
        status: "blocked-price",
        label: "Blocked by the price check",
        detail: config.routeUnavailable ?? "Current pool quote sits below the vault's Chainlink floor.",
        feedDescription: feed?.description,
      };
    }

    if (liveToken && liveToken.config.allowed && !liveToken.config.oracleCheckDisabled && liveToken.balance && liveToken.balance > 0n && liveToken.usdValue === undefined) {
      return {
        address: row.address,
        symbol: row.symbol,
        status: "feed-stale",
        label: "Feed stale",
        detail: "The Chainlink feed needs a fresh update before trades can run.",
        feedDescription: feed?.description,
      };
    }

    return {
      address: row.address,
      symbol: row.symbol,
      status: "ready",
      label: "Ready",
      detail: feed ? `Chainlink ${feed.description} active.` : "Configured for on-chain whitelist and route.",
      feedDescription: feed?.description,
    };
  });
}

/** One-sentence plain contract summary for the active Farmhand draft. */
export function buildHireContractHeadline(
  draft: HireSettingsDraft,
  options: { rangeOrdersEnabled?: boolean } = {},
): string {
  const symbols = draft.basket.map((b) => b.symbol);
  const marketText =
    symbols.length === 0
      ? "no assets yet"
      : symbols.length <= 3
        ? symbols.join(", ")
        : `${symbols.slice(0, 2).join(", ")} and ${symbols.length - 2} more`;

  if (draft.farmhand === "trench-digger") {
    const first = draft.triggers[0] ? describeTrigger(draft.triggers[0], symbols.length === 1 ? symbols[0] : "any basket asset") : "Buy dips";
    return `${first}, spending ${draft.buySize || "0"} ${draft.stableSymbol} per buy up to ${draft.maxBuysPerDay} times a day, never selling, cross-checked against Chainlink within ${draft.maxSourceGapPct}%.`;
  }

  if (draft.farmhand === "balancer") {
    return `Keep ${marketText} within ${draft.bandPts} percentage points of your target mix, moving ${draft.stepUsd || "0"} ${draft.stableSymbol} per step with ${draft.stableTargetPct}% kept in ${draft.stableSymbol}.`;
  }

  if (draft.farmhand === "custom") {
    return `Allow your outside operator to trade ${marketText} against ${draft.stableSymbol} within your per-trade caps, rate window, and Chainlink price floor.`;
  }

  const orderClause =
    draft.execution === "orders" && options.rangeOrdersEnabled
      ? ` Posts up to ${draft.totalPerTradeUsd} ${draft.stableSymbol} in orders at a time, between 0.5% and 2% from the market price, each lasting up to a day.`
      : "";
  const modelText = draft.decisionModel === "on" ? "with the decision model double-checking trades" : "using fixed rules only";
  return `Build ${marketText} toward your targets and trim above your trim lines ${modelText}, with ${draft.newsCaution} news caution.${orderClause}`;
}
