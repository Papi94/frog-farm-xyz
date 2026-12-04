import type { DocsArtKey } from "./art";

export type DocsSectionId = "first-steps" | "safety" | "crew-and-ledger" | "coming-soon" | "reference";

export interface DocsSection {
  id: DocsSectionId;
  title: string;
}

export interface DocsCatalogItem {
  slug: string;
  order: number;
  section: DocsSectionId;
  title: string;
  summary: string;
  status: "live" | "planned";
  comingSoon?: boolean;
  art?: DocsArtKey;
  vizLabel?: string;
}

export const DOCS_SECTIONS: readonly DocsSection[] = [
  { id: "first-steps", title: "First steps" },
  { id: "safety", title: "Safety and rules" },
  { id: "crew-and-ledger", title: "Crew and ledger" },
  { id: "coming-soon", title: "Coming soon" },
  { id: "reference", title: "Reference" },
];

export const DOCS_CATALOG: readonly DocsCatalogItem[] = [
  {
    slug: "start-here",
    order: 1,
    section: "first-steps",
    title: "Start here",
    summary: "A 60-second tour of vaults, Farmhands, and on-chain limits.",
    status: "live",
    art: "chapterStart",
    vizLabel: "Interactive trade journey",
  },
  {
    slug: "your-vault",
    order: 2,
    section: "first-steps",
    title: "Your vault",
    summary: "Your own smart contract, owner-only withdrawals, and live networks.",
    status: "planned",
  },
  {
    slug: "hiring-a-farmhand",
    order: 3,
    section: "first-steps",
    title: "Hiring a Farmhand",
    summary: "What each permit limit enforces on-chain, changing limits, and Price Guard.",
    status: "live",
    art: "chapterPermit",
    vizLabel: "Interactive price check",
  },
  {
    slug: "the-price-check",
    order: 4,
    section: "safety",
    title: "The price check",
    summary: "How Price Guard compares every trade against Chainlink feeds and spreads.",
    status: "planned",
  },
  {
    slug: "safety-and-risks",
    order: 5,
    section: "safety",
    title: "Safety and what can go wrong",
    summary: "Hard on-chain limits versus Farmhand promises, plus honest risks.",
    status: "planned",
  },
  {
    slug: "meet-the-farmhands",
    order: 6,
    section: "crew-and-ledger",
    title: "Meet the Farmhands",
    summary: "Weathervane, Trench Digger, and Balancer explained in plain words.",
    status: "planned",
  },
  {
    slug: "journal-and-results",
    order: 7,
    section: "crew-and-ledger",
    title: "Reading the journal and results",
    summary: "Signed plain-sentence decisions, statuses, and results versus just holding.",
    status: "planned",
  },
  {
    slug: "range-orders",
    order: 8,
    section: "coming-soon",
    title: "Range orders",
    summary: "Fee-earning Uniswap liquidity bands that expire back to your vault.",
    status: "planned",
    comingSoon: true,
  },
  {
    slug: "bring-your-own-agent",
    order: 9,
    section: "coming-soon",
    title: "Bring your own agent",
    summary: "Connect your own coding agent and wallet within your signed permit.",
    status: "planned",
    comingSoon: true,
  },
  {
    slug: "build-your-own-farmhand",
    order: 10,
    section: "coming-soon",
    title: "Build your own Farmhand",
    summary: "Write strategies that express intent while the runner enforces limits and signing.",
    status: "live",
    comingSoon: true,
    art: "chapterBuild",
  },
  {
    slug: "networks-and-test-tokens",
    order: 11,
    section: "reference",
    title: "Networks and test tokens",
    summary: "Base Sepolia, Hedera testnet, tUSDC, tWBTC, and upcoming mainnets.",
    status: "planned",
  },
  {
    slug: "glossary",
    order: 12,
    section: "reference",
    title: "Glossary",
    summary: "Every plain word paired with its farm word.",
    status: "planned",
  },
  {
    slug: "faq",
    order: 13,
    section: "reference",
    title: "FAQ",
    summary: "Straight answers to common questions about keys, permits, and testnets.",
    status: "planned",
  },
];

export const LIVE_CHAPTERS: readonly DocsCatalogItem[] = DOCS_CATALOG.filter((item) => item.status === "live");

export function getCatalogItem(slug: string): DocsCatalogItem | undefined {
  return DOCS_CATALOG.find((item) => item.slug === slug);
}

export function getAdjacentLiveChapters(slug: string): {
  prev?: DocsCatalogItem;
  next?: DocsCatalogItem;
} {
  const index = LIVE_CHAPTERS.findIndex((item) => item.slug === slug);
  if (index === -1) return {};
  return {
    prev: index > 0 ? LIVE_CHAPTERS[index - 1] : undefined,
    next: index + 1 < LIVE_CHAPTERS.length ? LIVE_CHAPTERS[index + 1] : undefined,
  };
}
