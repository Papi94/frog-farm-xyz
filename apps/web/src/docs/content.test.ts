import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DOCS_CATALOG, DOCS_SECTIONS, LIVE_CHAPTERS, getCatalogItem } from "./catalog";
import { loadAllLiveChapters, loadDocChapter } from "./content";
import { DocsChapterView } from "./DocsChapterView";
import { DocsHome } from "./DocsHome";
import { DocsShell } from "./DocsShell";
import { blocksToPlainText, type DocBlock } from "./markdown";
import { DOCS_ROSTER, formatRosterNames } from "./roster";
import { DOCS_TERMS } from "./terms";
import { isKnownVizId, VIZ_IDS } from "./viz";

function collectVizIds(blocks: readonly DocBlock[]): string[] {
  const ids: string[] = [];
  for (const block of blocks) {
    if (block.type === "viz") ids.push(block.id);
    if (block.type === "callout" || block.type === "blockquote") {
      ids.push(...collectVizIds(block.blocks));
    }
  }
  return ids;
}

const BANNED_METAPHORS_AND_RETIRED =
  /\bbarn\b|\bfield\b|\bfields\b|\bcrew\b|\bharvest\b|\bfence\b|\balmanac\b|work permit|work contract|stock the barn|field guide|tool shed|stop-work gate|plant a farm|crew and ledger|\bledger\b|\bmeadow\b|\bplot\b|price guard|scarecrow|\bpermit\b|\bpermits\b|Steady Buyer|Balancer|Pulse Reader|range order|liquidity band|accumulate toward 40%/i;

describe("Docs content, unified vocabulary, and copy guardrails", () => {
  it("loads all 8 live pages cleanly and embeds every registered visualization", () => {
    const chapters = loadAllLiveChapters();
    expect(chapters.length).toBe(8);
    expect(chapters.length).toBe(LIVE_CHAPTERS.length);

    const embeddedViz = new Set<string>();
    for (const chapter of chapters) {
      expect(chapter.blocks.length).toBeGreaterThan(0);
      for (const vizId of collectVizIds(chapter.blocks)) {
        expect(isKnownVizId(vizId), `Unknown viz id "${vizId}" in ${chapter.slug}`).toBe(true);
        embeddedViz.add(vizId);
      }
    }

    for (const expectedViz of VIZ_IDS) {
      expect(embeddedViz.has(expectedViz), `Missing visualization "${expectedViz}"`).toBe(true);
    }
  });

  it("drives The agents and the catalog from one roster list containing Weathervane, Trench Digger, and Blue Chip", () => {
    expect(DOCS_ROSTER.map((entry) => entry.id)).toEqual(["weathervane", "trench-digger", "blue-chip"]);

    const agentsCatalog = getCatalogItem("the-agents");
    expect(agentsCatalog?.summary).toContain(formatRosterNames(DOCS_ROSTER));

    const faq = loadDocChapter("faq");
    expect(faq).not.toBeNull();
    const faqHtml = renderToStaticMarkup(
      createElement(DocsShell, { currentSlug: "faq", currentTitle: faq?.title }, faq ? createElement(DocsChapterView, { chapter: faq }) : null),
    );
    const faqText = faqHtml.replace(/&amp;/g, "&");
    for (const item of DOCS_TERMS) {
      expect(faqText).toContain(item.term);
    }
  });

  it("enforces strict copy rules: zero parentheses, zero em dashes, zero farm metaphors, no retired items, and AI at most once plain", () => {
    const stripTags = (html: string) => html.replace(/<[^>]+>/g, " ");
    const extractTagText = (html: string, tagPattern: string) => {
      const re = new RegExp(`<(${tagPattern})\\b[^>]*>([\\s\\S]*?)<\\/\\1>`, "gi");
      const out: string[] = [];
      for (const match of html.matchAll(re)) out.push(stripTags(match[2]));
      return out;
    };

    for (const section of DOCS_SECTIONS) {
      expect(section.title).not.toMatch(/[()—]/);
      expect(section.title).not.toMatch(/\bAI\b/);
      expect(section.title).not.toMatch(BANNED_METAPHORS_AND_RETIRED);
    }

    for (const item of DOCS_CATALOG) {
      const meta = `${item.title} ${item.summary} ${item.vizLabel ?? ""}`;
      expect(meta, `Catalog item ${item.slug}`).not.toMatch(/[()—]/);
      expect(meta, `Farm metaphor or retired term in ${item.slug}`).not.toMatch(BANNED_METAPHORS_AND_RETIRED);
      expect(meta, `AI in catalog item ${item.slug}`).not.toMatch(/\bAI\b/);
    }

    const coverHtml = renderToStaticMarkup(createElement(DocsShell, { currentSlug: null }, createElement(DocsHome)));
    const coverText = stripTags(coverHtml);
    expect(coverText).not.toMatch(/[()—]/);
    expect(coverText).not.toMatch(BANNED_METAPHORS_AND_RETIRED);
    expect(coverHtml).not.toMatch(/price-scarecrow|range-orders/i);
    expect(coverText).not.toMatch(/\bAI\b/);

    let totalAiCount = 0;

    for (const chapter of loadAllLiveChapters()) {
      const prose = `${chapter.title}\n${chapter.eyebrow}\n${chapter.summary}\n${blocksToPlainText(chapter.blocks)}`;
      expect(prose, `Parentheses or em dash in ${chapter.slug}`).not.toMatch(/[()—]/);
      expect(prose, `Hype wording in ${chapter.slug}`).not.toMatch(/\bAPY\b|guaranteed profit|risk-free|AI-powered/i);
      expect(prose, `Farm metaphor or retired term in ${chapter.slug}`).not.toMatch(BANNED_METAPHORS_AND_RETIRED);

      const html = renderToStaticMarkup(
        createElement(
          DocsShell,
          { currentSlug: chapter.slug, currentTitle: chapter.title },
          createElement(DocsChapterView, { chapter }),
        ),
      );
      const visible = stripTags(html);
      expect(visible, `Visible copy in ${chapter.slug}`).not.toMatch(/[()—]/);
      expect(visible, `Visible farm metaphor or retired term in ${chapter.slug}`).not.toMatch(
        BANNED_METAPHORS_AND_RETIRED,
      );
      expect(html, `Scarecrow or removed slug in ${chapter.slug}`).not.toMatch(/price-scarecrow|range-orders/i);

      for (const forbidden of extractTagText(html, "h1|h2|h3|h4|strong|button")) {
        expect(forbidden, `AI forbidden inside heading/bold/button in ${chapter.slug}`).not.toMatch(/\bAI\b/);
      }

      const aiMatches = visible.match(/\bAI\b/g);
      totalAiCount += aiMatches ? aiMatches.length : 0;
    }

    expect(totalAiCount).toBeLessThanOrEqual(1);
  });

  it("returns null for unknown or removed slugs", () => {
    expect(loadDocChapter("non-existent-chapter")).toBeNull();
    expect(loadDocChapter("range-orders")).toBeNull();
    expect(loadDocChapter("glossary")).toBeNull();
  });
});
