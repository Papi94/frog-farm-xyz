/**
 * Single source of truth for the Frog Farm agent roster documented across Docs.
 * Edit, add, or remove entries here to update The agents, What Frog Farm is, and catalog summaries together.
 */

import { BLUE_CHIP_AVAILABILITY, HOSTED_FARMHAND_AVAILABILITY } from "@/lib/farmhandRoster";

export interface DocsRosterEntry {
  id: string;
  name: string;
  howItWorks: string;
  sells: string;
  availability: string;
  shortLine: string;
  lead: string;
  bullets: readonly { lead: string; text: string }[];
  riskNote?: string;
}

export const DOCS_ROSTER: readonly DocsRosterEntry[] = [
  {
    id: "weathervane",
    name: "Weathervane",
    howItWorks: "50-day trend rule with a 3% band, plus News Gate",
    sells: "Yes",
    availability: HOSTED_FARMHAND_AVAILABILITY,
    shortLine:
      "rides the 50-day trend. It holds 60% in the asset when price is more than 3% above its 50-day average, moves to cash when price is more than 3% below, and holds steady in between.",
    lead: "Weathervane follows the 50-day price trend with a 3% buffer band so small wiggles do not trigger constant trades.",
    bullets: [
      {
        lead: "More than 3% above the 50-day average:",
        text: "targets 60% in the traded asset and keeps 40% in cash.",
      },
      {
        lead: "More than 3% below the 50-day average:",
        text: "moves to cash.",
      },
      {
        lead: "Within 3% of the 50-day average:",
        text: "holds steady and makes no change.",
      },
      {
        lead: "Protected by the News Gate.",
        text: "Pauses new buys around Fed and CPI announcements, during a USDC depeg, and for 72 hours after a large exchange hack. Never forces a trade.",
      },
      {
        lead: "Optional decision model.",
        text: "Off by default. When you turn it on, it can veto a buy. It never starts a trade or blocks a sell.",
      },
      {
        lead: "Optional final-day exit.",
        text: "If you turn on Sell back to cash before the plan ends, it stops buying and sells back to cash in the last 24 hours of your plan.",
      },
    ],
    riskNote:
      "Risk: It can lose money. It lags simply holding during strong rallies. Choppy markets cause repeated small losses. Its best past results came from a few big trends. Those may not repeat.",
  },
  {
    id: "trench-digger",
    name: "Trench Digger",
    howItWorks: "Dip triggers you choose, Coinbase checked against Chainlink, plus major-news pause",
    sells: "Optional take profit",
    availability: HOSTED_FARMHAND_AVAILABILITY,
    shortLine:
      "buys dips when price drops by amounts you choose. Holds by default, or takes profit at a gain target you set. Default triggers are a 5% drop in 24 hours, 15% below the 30-day high, or 7% below the 20-day average.",
    lead: "Trench Digger buys dips on fixed rules that you configure, and either holds what it buys or takes profit at your chosen target.",
    bullets: [
      {
        lead: "24-hour drop trigger:",
        text: "buys when price falls by your chosen percentage in 24 hours. Default is 5%.",
      },
      {
        lead: "Below 30-day high:",
        text: "buys when price drops by your chosen percentage below its 30-day high. Default is 15%.",
      },
      {
        lead: "Below 20-day average:",
        text: "buys when price dips by your chosen percentage below its 20-day average. Default is 7%.",
      },
      {
        lead: "Cross-checked market data.",
        text: "Reads free Coinbase prices and checks them against Chainlink. It holds if the two disagree by more than about 2%.",
      },
      {
        lead: "Protected by the News Gate.",
        text: "Pauses new buys around Fed and CPI announcements, during a USDC depeg, and for 72 hours after a large exchange hack.",
      },
      {
        lead: "Hold or take profit.",
        text: "By default it holds what it buys. Or choose Take profit: once its position is up by your target, it sells 25%, 50%, or all of it back to cash, then stops buying or keeps buying dips.",
      },
    ],
  },
  {
    id: "blue-chip",
    name: "Blue Chip",
    howItWorks: "Planned for tokenized stocks on Base mainnet. Not built yet.",
    sells: "Planned",
    availability: BLUE_CHIP_AVAILABILITY,
    shortLine:
      "is planned for tokenized stocks on Base mainnet. It is not built yet.",
    lead: "Blue Chip is a planned Farmhand for tokenized stocks on Base mainnet. It is not built yet.",
    bullets: [
      {
        lead: "Planned monthly selection.",
        text: "The plan is to review a set of tokenized stocks each month and hold the strongest few.",
      },
      {
        lead: "Planned volatility limit.",
        text: "The plan is to cut exposure when volatility rises.",
      },
      {
        lead: "Base mainnet only.",
        text: "Not on the testnets. It needs Base mainnet first.",
      },
    ],
  },
];

export function formatRosterNames(entries: readonly DocsRosterEntry[] = DOCS_ROSTER): string {
  const names = entries.map((entry) => entry.name);
  if (names.length === 0) return "Farmhands";
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]}`;
}
