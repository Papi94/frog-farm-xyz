/**
 * Single source of truth for the Farmhand roster documented across the Field Guide.
 * Edit, add, or remove entries here to update Meet the Farmhands, Start here, and the catalog together.
 */

export interface DocsRosterEntry {
  id: string;
  name: string;
  role: string;
  howItDecides: string;
  sells: string;
  status: string;
  shortLine: string;
  lead: string;
  bullets: readonly { lead: string; text: string }[];
  note?: string;
  /** Marks entries slated for potential removal when the final launch roster is picked. */
  removable?: boolean;
}

export const DOCS_ROSTER: readonly DocsRosterEntry[] = [
  {
    id: "weathervane",
    name: "Weathervane",
    role: "Lead",
    howItDecides: "Fixed rules, published signal score, plus model confirm or veto",
    sells: "Yes",
    status: "Lead",
    shortLine:
      "is the lead Farmhand. Fixed rules decide what is allowed, a published signal score proposes a direction from trend, volatility, and market data, and a decision model can confirm or veto without ever starting a trade alone. News can only make it hold back, and loss safeguards park it until you check in.",
    lead: "Weathervane is the lead Farmhand.",
    bullets: [
      { lead: "Fixed rules decide what is allowed.", text: "Sizing, quiet hours, and hard guardrails run first." },
      {
        lead: "A published signal score proposes a direction",
        text: "using trend, volatility, and market data.",
      },
      {
        lead: "A decision model can confirm or veto,",
        text: "and never starts a trade on its own.",
      },
      {
        lead: "News can only make it hold back.",
        text: "Headlines never trigger a buy or sell; they can only pause a proposed trade.",
      },
      {
        lead: "Loss safeguards park it.",
        text: "If Weathervane's own trading loses too much, it parks itself and waits for you to review.",
      },
    ],
    note: "Weathervane's decision model is a kind of AI. It answers fixed questions; it can't write its own trades.",
  },
  {
    id: "trench-digger",
    name: "Trench Digger",
    role: "Roster",
    howItDecides: "Drop triggers you set, Coinbase data checked against Chainlink",
    sells: "Never",
    status: "Roster",
    shortLine:
      "buys whenever the market drops by an amount you set: a percentage drop in 24 hours, a dip below its recent high, or a dip below its recent average. It never sells. Decisions use free Coinbase market data cross-checked against Chainlink, and it holds if the two disagree by more than about 2%.",
    lead: "Trench Digger is a rules-only buyer built for dips. It never sells and uses no decision model.",
    bullets: [
      { lead: "24-hour drop trigger.", text: "Buys when price falls by your chosen percentage in 24 hours." },
      { lead: "Below recent high.", text: "Buys when price drops by your chosen percentage below its recent high." },
      { lead: "Below recent average.", text: "Buys when price dips by your chosen percentage below its recent average." },
      {
        lead: "Cross-checked market data.",
        text: "Reads free Coinbase market data and compares it against Chainlink. It holds if the two disagree by more than about 2%.",
      },
    ],
  },
  // Removable entry: delete this entry once the final 2 to 3 Farmhand launch roster is confirmed.
  {
    id: "balancer",
    name: "Balancer",
    role: "Roster",
    howItDecides: "Keeps roughly a 50/50 token mix, trades rarely",
    sells: "Yes",
    status: "Roster",
    shortLine: "keeps about a 50/50 mix and rarely trades.",
    lead: "Balancer keeps roughly a 50/50 balance between the two tokens in your permit.",
    bullets: [
      {
        lead: "Simple rules, rare trades.",
        text: "Follows fixed rules with no decision model and only rebalances when one side drifts far from the middle.",
      },
    ],
    removable: true,
  },
];

export function formatRosterNames(entries: readonly DocsRosterEntry[] = DOCS_ROSTER): string {
  const names = entries.map((entry) => entry.name);
  if (names.length === 0) return "Farmhands";
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]}`;
}
