import type { Address } from "viem";
import { formatDuration } from "./format";

export type RangeOrderSide = "buy" | "sell";
export type RangeOrderVenue = "uniswap-v3" | "uniswap-v4";
export type RangeOrderStatus = "open" | "filling" | "filled" | "expired" | "cancelled";

export interface PositionGrantDraft {
  venue: RangeOrderVenue;
  poolLabel: string;
  quoteSymbol: string;
  assetSymbol: string;
  maxPostAtOnce: string;
  lifetimeBudget: string;
  minOffsetBps: number;
  maxOffsetBps: number;
  maxWidthBps: number;
  maxPoolGapBps: number;
  maxOrderAgeSeconds: number;
  maxOpensPerWindow: number;
  windowSeconds: number;
  expiryDays: number;
  maxOpenOrders: number;
}

export interface RangeOrderView {
  id: string;
  grantId: string;
  side: RangeOrderSide;
  venue: RangeOrderVenue;
  assetSymbol: string;
  quoteSymbol: string;
  lowerPriceUsd: number;
  upperPriceUsd: number;
  marketPriceUsd: number;
  amountLabel: string;
  filledPct: number;
  feesEarnedUsd: number;
  timeLeftSeconds: number;
  status: RangeOrderStatus;
  vault: Address;
}

export type RangeOrderJournalEvent =
  | {
      kind: "placed";
      id: string;
      side: RangeOrderSide;
      amountLabel: string;
      lowerPriceUsd: number;
      upperPriceUsd: number;
      timestampLabel: string;
    }
  | {
      kind: "fill";
      id: string;
      filledPct: number;
      feesEarnedUsd: number;
      timestampLabel: string;
    }
  | {
      kind: "expired";
      id: string;
      returnedLabel: string;
      timestampLabel: string;
    }
  | {
      kind: "collected";
      id: string;
      receivedLabel: string;
      feesEarnedUsd: number;
      timestampLabel: string;
    };

export interface RangeOrderPnlSplit {
  feesEarnedUsd: number;
  priceEffectUsd: number;
  vsHoldingUsd: number;
  ordersFilledCount: number;
}

/** Hook adapter contract to plug directly into FrogVaultV2 position reads and cancel transactions once ABI lands. */
export interface RangeOrderHookAdapter {
  orders: readonly RangeOrderView[];
  journal: readonly RangeOrderJournalEvent[];
  pnl: RangeOrderPnlSplit;
  canCancel: boolean;
  onCancelOrder?: (order: RangeOrderView) => void;
}

export const DEFAULT_POSITION_GRANT: PositionGrantDraft = {
  venue: "uniswap-v4",
  poolLabel: "WETH / USDC · 0.05% · no hooks",
  quoteSymbol: "USDC",
  assetSymbol: "ETH",
  maxPostAtOnce: "100",
  lifetimeBudget: "500",
  minOffsetBps: 50,
  maxOffsetBps: 200,
  maxWidthBps: 150,
  maxPoolGapBps: 100,
  maxOrderAgeSeconds: 86_400,
  maxOpensPerWindow: 4,
  windowSeconds: 21_600,
  expiryDays: 30,
  maxOpenOrders: 3,
};

function fmtUsdWhole(n: number): string {
  return `$${Math.round(n).toLocaleString("en-US")}`;
}

export function fmtUsdExact(n: number): string {
  const abs = Math.abs(n);
  const digits = abs > 0 && abs < 1 ? 2 : 2;
  return `${n < 0 ? "-" : ""}$${abs.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

export function fmtSignedUsd(n: number): string {
  if (n > 0) return `+${fmtUsdExact(n)}`;
  if (n < 0) return fmtUsdExact(n);
  return "$0.00";
}

/** One-sentence plain contract clause for Weathervane range orders. Zero parentheses or em dashes. */
export function formatPositionGrantSentence(draft: PositionGrantDraft): string {
  const minPct = Number((draft.minOffsetBps / 100).toFixed(2));
  const maxPct = Number((draft.maxOffsetBps / 100).toFixed(2));
  const ageText = draft.maxOrderAgeSeconds === 86_400 ? "a day" : formatDuration(draft.maxOrderAgeSeconds);
  return `Posts up to ${draft.maxPostAtOnce} ${draft.quoteSymbol} in orders at a time, between ${minPct}% and ${maxPct}% from the market price, each lasting up to ${ageText}.`;
}

/** Exact FrogVault v2 position-grant receipt rows for fine print review. */
export function positionGrantFinePrintRows(draft: PositionGrantDraft): [string, string][] {
  return [
    ["Venue", `${draft.venue === "uniswap-v4" ? "Uniswap v4" : "Uniswap v3"} · static fee, no hooks`],
    ["Pool", draft.poolLabel],
    ["Max posted at once", `${draft.maxPostAtOnce} ${draft.quoteSymbol}`],
    ["Lifetime order budget", `${draft.lifetimeBudget} ${draft.quoteSymbol}`],
    ["Distance from Chainlink price", `${(draft.minOffsetBps / 100).toFixed(2)}% to ${(draft.maxOffsetBps / 100).toFixed(2)}%`],
    ["Max band width", `${(draft.maxWidthBps / 100).toFixed(2)}%`],
    ["Max pool-to-Chainlink gap", `${(draft.maxPoolGapBps / 100).toFixed(2)}%`],
    ["Max order lifetime", formatDuration(draft.maxOrderAgeSeconds)],
    ["Max open orders", String(draft.maxOpenOrders)],
    ["Oracle check", "Always on · no opt-out on position grants"],
    ["Proceeds recipient", "Your vault only"],
  ];
}

/** Plain-language journal lines for range orders. Zero parentheses or em dashes. */
export function formatOrderJournalLine(event: RangeOrderJournalEvent): string {
  switch (event.kind) {
    case "placed":
      return `Placed a ${event.side} order for ${event.amountLabel} between ${fmtUsdWhole(event.lowerPriceUsd)} and ${fmtUsdWhole(event.upperPriceUsd)}.`;
    case "fill":
      return `Order filled ${Math.round(event.filledPct)}%. Earned ${fmtUsdExact(event.feesEarnedUsd)} in fees.`;
    case "expired":
      return `Order expired unfilled. ${event.returnedLabel} returned to your vault.`;
    case "collected":
      return `Collected ${event.receivedLabel} back into your vault. Earned ${fmtUsdExact(event.feesEarnedUsd)} in fees.`;
  }
}

/** Distance from the live market price to the nearest edge of an order's band. */
export function distanceFromMarketPct(order: Pick<RangeOrderView, "side" | "lowerPriceUsd" | "upperPriceUsd" | "marketPriceUsd">): number {
  if (order.marketPriceUsd <= 0) return 0;
  if (order.marketPriceUsd >= order.lowerPriceUsd && order.marketPriceUsd <= order.upperPriceUsd) return 0;
  const nearest = order.side === "buy" ? order.upperPriceUsd : order.lowerPriceUsd;
  return Math.abs((nearest - order.marketPriceUsd) / order.marketPriceUsd) * 100;
}

export function calculatePnlSplit(input: { feesEarnedUsd: number; priceEffectUsd: number; ordersFilledCount: number }): RangeOrderPnlSplit {
  return {
    feesEarnedUsd: input.feesEarnedUsd,
    priceEffectUsd: input.priceEffectUsd,
    vsHoldingUsd: Number((input.feesEarnedUsd + input.priceEffectUsd).toFixed(4)),
    ordersFilledCount: input.ordersFilledCount,
  };
}
