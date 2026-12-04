import type { Address } from "viem";
import { describe, expect, it } from "vitest";
import {
  calculatePnlSplit,
  DEFAULT_POSITION_GRANT,
  distanceFromMarketPct,
  formatOrderJournalLine,
  formatPositionGrantSentence,
  positionGrantFinePrintRows,
  type RangeOrderJournalEvent,
  type RangeOrderView,
} from "./rangeOrders";

const TEST_VAULT = "0xc9Ba16C1BE988E2D541948dcc09f68B096872E25" as Address;

/** Test-only Range Orders fixtures for unit testing and dev mockup verification (never shipped in runtime code). */
export const TEST_RANGE_ORDERS: readonly RangeOrderView[] = [
  {
    id: "ord-sell-1",
    grantId: "12",
    side: "sell",
    venue: "uniswap-v4",
    assetSymbol: "ETH",
    quoteSymbol: "USDC",
    lowerPriceUsd: 3120,
    upperPriceUsd: 3165,
    marketPriceUsd: 3040,
    amountLabel: "0.025 ETH",
    filledPct: 0,
    feesEarnedUsd: 0,
    timeLeftSeconds: 58_400,
    status: "open",
    vault: TEST_VAULT,
  },
  {
    id: "ord-buy-1",
    grantId: "11",
    side: "buy",
    venue: "uniswap-v4",
    assetSymbol: "ETH",
    quoteSymbol: "USDC",
    lowerPriceUsd: 2950,
    upperPriceUsd: 3000,
    marketPriceUsd: 3040,
    amountLabel: "50 USDC",
    filledPct: 60,
    feesEarnedUsd: 0.04,
    timeLeftSeconds: 29_700,
    status: "filling",
    vault: TEST_VAULT,
  },
  {
    id: "ord-buy-2",
    grantId: "11",
    side: "buy",
    venue: "uniswap-v3",
    assetSymbol: "ETH",
    quoteSymbol: "USDC",
    lowerPriceUsd: 2880,
    upperPriceUsd: 2925,
    marketPriceUsd: 3040,
    amountLabel: "50 USDC",
    filledPct: 0,
    feesEarnedUsd: 0,
    timeLeftSeconds: 74_100,
    status: "open",
    vault: TEST_VAULT,
  },
];

export const TEST_RANGE_JOURNAL: readonly RangeOrderJournalEvent[] = [
  { kind: "placed", id: "j1", side: "buy", amountLabel: "50 USDC", lowerPriceUsd: 2950, upperPriceUsd: 3000, timestampLabel: "2h ago" },
  { kind: "fill", id: "j2", filledPct: 60, feesEarnedUsd: 0.04, timestampLabel: "45m ago" },
  { kind: "expired", id: "j3", returnedLabel: "50 USDC", timestampLabel: "Yesterday" },
];

describe("rangeOrders pure formatting and P&L split", () => {
  it("formats the one-sentence contract clause and fine print without parentheses or em dashes", () => {
    const sentence = formatPositionGrantSentence(DEFAULT_POSITION_GRANT);
    expect(sentence).toBe(
      "Posts up to 100 USDC in orders at a time, between 0.5% and 2% from the market price, each lasting up to a day.",
    );
    expect(sentence).not.toMatch(/[()—]/);

    const rows = positionGrantFinePrintRows(DEFAULT_POSITION_GRANT);
    expect(rows.length).toBeGreaterThanOrEqual(8);
    for (const [label, value] of rows) {
      expect(`${label} ${value}`).not.toMatch(/[()—]/);
    }
  });

  it("formats plain-language journal lines for placed, filled, and expired orders", () => {
    expect(formatOrderJournalLine(TEST_RANGE_JOURNAL[0])).toBe("Placed a buy order for 50 USDC between $2,950 and $3,000.");
    expect(formatOrderJournalLine(TEST_RANGE_JOURNAL[1])).toBe("Order filled 60%. Earned $0.04 in fees.");
    expect(formatOrderJournalLine(TEST_RANGE_JOURNAL[2])).toBe("Order expired unfilled. 50 USDC returned to your vault.");
  });

  it("calculates distance to market price and P&L split cleanly", () => {
    expect(distanceFromMarketPct(TEST_RANGE_ORDERS[1])).toBeCloseTo(1.315, 2);
    const pnl = calculatePnlSplit({ feesEarnedUsd: 0.19, priceEffectUsd: 1.42, ordersFilledCount: 3 });
    expect(pnl.vsHoldingUsd).toBeCloseTo(1.61, 2);
  });
});
