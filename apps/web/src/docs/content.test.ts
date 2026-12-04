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

describe("Field Guide content and copy guardrails", () => {
  it("loads all 13 live chapters cleanly and embeds every registered visualization", () => {
    const chapters = loadAllLiveChapters();
    expect(chapters.length).toBe(13);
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

  it("drives Meet the Farmhands and the catalog from one roster list with Balancer marked removable", () => {
    const balancer = DOCS_ROSTER.find((entry) => entry.id === "balancer");
    expect(balancer?.removable).toBe(true);

    const crewCatalog = getCatalogItem("meet-the-farmhands");
    expect(crewCatalog?.summary).toContain(formatRosterNames(DOCS_ROSTER));
  });

  it("marks Range orders as On hold rather than Coming soon", () => {
    const item = getCatalogItem("range-orders");
    const chapter = loadDocChapter("range-orders");
    expect(item?.statusTag).toBe("hold");
    expect(chapter?.statusTag).toBe("hold");

    const html = renderToStaticMarkup(
      createElement(DocsShell, {
        currentSlug: "range-orders",
        currentTitle: chapter?.title,
      }, chapter ? createElement(DocsChapterView, { chapter }) : null),
    );
    expect(html).toContain("On hold");
    expect(html).toContain("We built and tested range orders.");
    expect(html).not.toContain("Earning fees while waiting");
  });

  it("enforces strict copy rules: zero parentheses, zero em dashes, no scarecrow, no hype, and AI at most once plain", () => {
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
    }

    for (const item of DOCS_CATALOG) {
      const meta = `${item.title} ${item.summary} ${item.vizLabel ?? ""}`;
      expect(meta, `Catalog item ${item.slug}`).not.toMatch(/[()—]/);
      expect(meta, `Retired name or scarecrow in ${item.slug}`).not.toMatch(/Steady Buyer|scarecrow/i);
      expect(meta, `AI in catalog item ${item.slug}`).not.toMatch(/\bAI\b/);
    }

    const coverHtml = renderToStaticMarkup(createElement(DocsShell, { currentSlug: null }, createElement(DocsHome)));
    expect(stripTags(coverHtml)).not.toMatch(/[()—]/);
    expect(coverHtml).not.toMatch(/price-scarecrow|scarecrow/i);
    expect(stripTags(coverHtml)).not.toMatch(/\bAI\b/);

    let totalAiCount = 0;

    for (const chapter of loadAllLiveChapters()) {
      const prose = `${chapter.title}\n${chapter.eyebrow}\n${chapter.summary}\n${blocksToPlainText(chapter.blocks)}`;
      expect(prose, `Parentheses or em dash in ${chapter.slug}`).not.toMatch(/[()—]/);
      expect(prose, `Hype wording in ${chapter.slug}`).not.toMatch(/\bAPY\b|guaranteed profit|risk-free|AI-powered/i);
      expect(prose, `Retired name or scarecrow in ${chapter.slug}`).not.toMatch(/Steady Buyer|scarecrow/i);

      const html = renderToStaticMarkup(
        createElement(
          DocsShell,
          { currentSlug: chapter.slug, currentTitle: chapter.title },
          createElement(DocsChapterView, { chapter }),
        ),
      );
      const visible = stripTags(html);
      expect(visible, `Visible copy in ${chapter.slug}`).not.toMatch(/[()—]/);
      expect(html, `Scarecrow reference in ${chapter.slug}`).not.toMatch(/price-scarecrow|scarecrow/i);

      for (const forbidden of extractTagText(html, "h1|h2|h3|h4|strong|button")) {
        expect(forbidden, `AI forbidden inside heading/bold/button in ${chapter.slug}`).not.toMatch(/\bAI\b/);
      }

      const aiMatches = visible.match(/\bAI\b/g);
      totalAiCount += aiMatches ? aiMatches.length : 0;
    }

    expect(totalAiCount).toBe(1);
  });

  it("returns null for unknown slugs", () => {
    expect(loadDocChapter("non-existent-chapter")).toBeNull();
  });
});
