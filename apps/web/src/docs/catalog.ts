import type { DocsArtKey } from "./art";
import { DOCS_ROSTER, formatRosterNames } from "./roster";

export type DocsSectionId = "first-steps" | "safety" | "crew-and-ledger" | "upcoming-and-hold" | "reference";
export type DocsStatusTag = "soon" | "hold";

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
  statusTag?: DocsStatusTag;
  featured?: boolean;
  art?: DocsArtKey;
  vizLabel?: string;
}

export const DOCS_SECTIONS: readonly DocsSection[] = [
  { id: "first-steps", title: "First steps" },
  { id: "safety", title: "Safety and rules" },
  { id: "crew-and-ledger", title: "Crew and ledger" },
  { id: "upcoming-and-hold", title: "Upcoming and on hold" },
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
    featured: true,
    art: "chapterStart",
    vizLabel: "Interactive trade journey",
  },
  {
    slug: "your-vault",
    order: 2,
    section: "first-steps",
    title: "Your vault",
    summary: "Your own smart contract, owner-only withdrawals, and live networks.",
    status: "live",
    art: "chapterVault",
  },
  {
    slug: "hiring-a-farmhand",
    order: 3,
    section: "first-steps",
    title: "Hiring a Farmhand",
    summary: "What each permit limit enforces on-chain, the 6-hour clock, and changing limits.",
    status: "live",
    featured: true,
    art: "chapterPermit",
    vizLabel: "Permit card + 6-hour clock",
  },
  {
    slug: "the-price-check",
    order: 4,
    section: "safety",
    title: "The price check",
    summary: "A rule built into your vault that checks every fill against Chainlink feeds.",
    status: "live",
    featured: true,
    art: "chapterScale",
    vizLabel: "Interactive price slider",
  },
  {
    slug: "safety-and-risks",
    order: 5,
    section: "safety",
    title: "Safety and what can go wrong",
    summary: "Hard on-chain limits versus Farmhand promises, plus honest risks.",
    status: "live",
    art: "chapterGate",
  },
  {
    slug: "meet-the-farmhands",
    order: 6,
    section: "crew-and-ledger",
    title: "Meet the Farmhands",
    summary: `${formatRosterNames(DOCS_ROSTER)} explained in plain words.`,
    status: "live",
    featured: true,
    art: "chapterCrew",
  },
  {
    slug: "journal-and-results",
    order: 7,
    section: "crew-and-ledger",
    title: "Reading the journal and results",
    summary: "Signed plain-sentence decisions, statuses, and results versus just holding.",
    status: "live",
    art: "chapterJournal",
    vizLabel: "Vault vs holding chart",
  },
  {
    slug: "range-orders",
    order: 8,
    section: "upcoming-and-hold",
    title: "Range orders",
    summary: "Built and tested, on hold because plain swaps are cheaper for current Farmhand sizes.",
    status: "live",
    statusTag: "hold",
    art: "chapterStart",
    vizLabel: "How range orders work",
  },
  {
    slug: "bring-your-own-agent",
    order: 9,
    section: "upcoming-and-hold",
    title: "Bring your own agent",
    summary: "Connect your own coding agent and wallet within your signed permit.",
    status: "live",
    statusTag: "soon",
    art: "chapterBuild",
  },
  {
    slug: "build-your-own-farmhand",
    order: 10,
    section: "upcoming-and-hold",
    title: "Build your own Farmhand",
    summary: "Write strategies that express intent while the runner enforces limits and signing.",
    status: "live",
    statusTag: "soon",
    art: "chapterBuild",
  },
  {
    slug: "networks-and-test-tokens",
    order: 11,
    section: "reference",
    title: "Networks and test tokens",
    summary: "Base Sepolia, Hedera testnet, tUSDC, tWBTC, and upcoming mainnets.",
    status: "live",
    art: "chapterVault",
  },
  {
    slug: "glossary",
    order: 12,
    section: "reference",
    title: "Glossary",
    summary: "Every plain word paired with its farm word.",
    status: "live",
    art: "chapterJournal",
  },
  {
    slug: "faq",
    order: 13,
    section: "reference",
    title: "FAQ",
    summary: "Straight answers to common questions about keys, permits, and testnets.",
    status: "live",
    art: "chapterStart",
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
