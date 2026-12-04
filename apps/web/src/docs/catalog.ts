import type { DocsArtKey } from "./art";
import { DOCS_ROSTER, formatRosterNames } from "./roster";

export type DocsSectionId = "guides" | "reference";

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
  featured?: boolean;
  art?: DocsArtKey;
  vizLabel?: string;
}

export const DOCS_SECTIONS: readonly DocsSection[] = [
  { id: "guides", title: "How it works" },
  { id: "reference", title: "Reference" },
];

export const DOCS_CATALOG: readonly DocsCatalogItem[] = [
  {
    slug: "what-frog-farm-is",
    order: 1,
    section: "guides",
    title: "What Frog Farm is",
    summary: "A plain overview of vaults, Farmhands, permissions, and how a trade runs.",
    status: "live",
    featured: true,
    art: "pageIntro",
    vizLabel: "Interactive trade journey",
  },
  {
    slug: "your-vault",
    order: 2,
    section: "guides",
    title: "Your vault",
    summary: "Your own smart contract, deposits, owner-only withdrawals, and owner calls.",
    status: "live",
    featured: true,
    art: "pageVault",
  },
  {
    slug: "hiring-an-agent",
    order: 3,
    section: "guides",
    title: "Hiring a Farmhand",
    summary: "How permissions set every on-chain limit, changing limits, and public on-chain settings.",
    status: "live",
    featured: true,
    art: "pagePermissions",
    vizLabel: "Interactive permission card",
  },
  {
    slug: "the-agents",
    order: 4,
    section: "guides",
    title: "The Farmhands",
    summary: `${formatRosterNames(DOCS_ROSTER)}, the News Gate, and Bring your own agent.`,
    status: "live",
    featured: true,
    art: "pageAgents",
  },
  {
    slug: "safety-and-price-check",
    order: 5,
    section: "guides",
    title: "Vault limits and the price check",
    summary: "How the vault price check blocks bad fills, on-chain limits versus Farmhand rules, and honest risks.",
    status: "live",
    art: "pagePriceCheck",
    vizLabel: "Interactive price slider",
  },
  {
    slug: "activity-and-results",
    order: 6,
    section: "guides",
    title: "Activity and results",
    summary: "On-chain trade history, signed decision notes, statuses, and comparison against holding.",
    status: "live",
    art: "pageActivity",
  },
  {
    slug: "networks",
    order: 7,
    section: "reference",
    title: "Networks",
    summary: "Base Sepolia, Hedera testnet, test tokens, and upcoming mainnets.",
    status: "live",
    art: "pageVault",
  },
  {
    slug: "faq",
    order: 8,
    section: "reference",
    title: "FAQ",
    summary: "Unified term guide plus direct answers on keys, limits, risks, and networks.",
    status: "live",
    art: "pageIntro",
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
