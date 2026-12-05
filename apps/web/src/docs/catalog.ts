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
    summary: "A plain overview of your vault, your own agent or a Farmhand, on-chain permissions, and how a trade runs.",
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
    summary: "Your own smart contract, deposits, owner-only withdrawals, protections, and owner calls.",
    status: "live",
    featured: true,
    art: "pageVault",
  },
  {
    slug: "bring-your-own-agent",
    order: 3,
    section: "guides",
    title: "Bring your own agent",
    summary: "Connect Claude Code, OpenCode, or any MCP client with the hosted skill, pair it, and review its requests.",
    status: "live",
    featured: true,
    art: "pageCustom",
  },
  {
    slug: "the-agents",
    order: 4,
    section: "guides",
    title: "The Farmhands",
    summary: `${formatRosterNames(DOCS_ROSTER)}, the News Gate, and how to hire one or start from a template.`,
    status: "live",
    featured: true,
    art: "pageAgents",
  },
  {
    slug: "hiring-an-agent",
    order: 5,
    section: "guides",
    title: "Permissions",
    summary: "Every limit your vault checks on-chain, for your own agent or a Farmhand, and how to change or revoke it.",
    status: "live",
    art: "pagePermissions",
    vizLabel: "Interactive permission card",
  },
  {
    slug: "safety-and-price-check",
    order: 6,
    section: "guides",
    title: "Protections and the price check",
    summary: "The Chainlink price check, max slippage, pool safety checks, and honest risks.",
    status: "live",
    art: "pagePriceCheck",
    vizLabel: "Interactive price slider",
  },
  {
    slug: "activity-and-results",
    order: 7,
    section: "guides",
    title: "Activity and results",
    summary: "On-chain trade history, signed reports checked in your browser, plan status, and wallet sign-in.",
    status: "live",
    art: "pageActivity",
  },
  {
    slug: "adapters",
    order: 8,
    section: "guides",
    title: "Add a new way to trade",
    summary: "How your own agent can build, test, and propose a new adapter on a testnet, and what you check before you enable it.",
    status: "live",
    art: "pageCustom",
  },
  {
    slug: "networks",
    order: 9,
    section: "reference",
    title: "Networks and test funds",
    summary: "Hedera testnet, Base Sepolia, the test funds faucet, and mainnets that are not deployed yet.",
    status: "live",
    art: "pageVault",
  },
  {
    slug: "faq",
    order: 10,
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
