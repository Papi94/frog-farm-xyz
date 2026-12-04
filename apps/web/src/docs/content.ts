import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DocsArtKey } from "./art";
import { docsArt } from "./art";
import { LIVE_CHAPTERS, getCatalogItem, type DocsStatusTag } from "./catalog";
import { parseMarkdown, type DocBlock, type DocHeading } from "./markdown";
import { DOCS_ROSTER, formatRosterNames } from "./roster";

export interface DocChapter {
  slug: string;
  order: number;
  title: string;
  eyebrow: string;
  summary: string;
  readTime: string;
  art?: DocsArtKey;
  statusTag?: DocsStatusTag;
  ctaLabel?: string;
  ctaHref?: string;
  blocks: DocBlock[];
  headings: DocHeading[];
}

function resolveDocsDir(): string {
  const candidates = [
    path.join(process.cwd(), "content", "docs"),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../content/docs"),
  ];
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return candidates[0];
}

function isDocsArtKey(value: string | undefined): value is DocsArtKey {
  return Boolean(value && Object.prototype.hasOwnProperty.call(docsArt, value));
}

function parseStatusTag(fm: Record<string, string>, fallback?: DocsStatusTag): DocsStatusTag | undefined {
  if (fm.statusTag === "hold" || fm.statusTag === "soon") return fm.statusTag;
  if (fm.comingSoon === "true") return "soon";
  return fallback;
}

export function getLiveDocSlugs(): string[] {
  return LIVE_CHAPTERS.map((item) => item.slug);
}

/** Reads and parses a live Markdown chapter at build time. */
export function loadDocChapter(slug: string): DocChapter | null {
  const entry = getCatalogItem(slug);
  if (!entry || entry.status !== "live") return null;

  const filePath = path.join(resolveDocsDir(), `${slug}.md`);
  if (!existsSync(filePath)) return null;

  const raw = readFileSync(filePath, "utf8");
  const parsed = parseMarkdown(raw);
  const fm = parsed.frontmatter;
  const artKey = isDocsArtKey(fm.art) ? fm.art : entry.art;

  // Keep Meet the Farmhands jump links and summary synced automatically with DOCS_ROSTER.
  const headings: DocHeading[] =
    entry.slug === "meet-the-farmhands"
      ? [
          ...parsed.headings.slice(0, 1),
          ...DOCS_ROSTER.map((r) => ({ level: 2 as const, id: r.id, text: r.name })),
          ...parsed.headings.slice(1),
        ]
      : parsed.headings;

  const summary =
    entry.slug === "meet-the-farmhands"
      ? `Compare ${formatRosterNames(DOCS_ROSTER)}, plus bringing or building your own agent.`
      : fm.summary || entry.summary;

  return {
    slug: entry.slug,
    order: entry.order,
    title: fm.title || entry.title,
    eyebrow: fm.eyebrow || `Chapter ${entry.order}`,
    summary,
    readTime: fm.readTime || "2 min read",
    art: artKey,
    statusTag: parseStatusTag(fm, entry.statusTag),
    ctaLabel: fm.ctaLabel || undefined,
    ctaHref: fm.ctaHref || undefined,
    blocks: parsed.blocks,
    headings,
  };
}

export function loadAllLiveChapters(): DocChapter[] {
  const chapters: DocChapter[] = [];
  for (const item of LIVE_CHAPTERS) {
    const loaded = loadDocChapter(item.slug);
    if (loaded) chapters.push(loaded);
  }
  return chapters;
}
