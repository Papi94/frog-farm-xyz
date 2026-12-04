import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DOCS_CATALOG, DOCS_SECTIONS, LIVE_CHAPTERS } from "./catalog";
import { loadAllLiveChapters, loadDocChapter } from "./content";
import { DocsChapterView } from "./DocsChapterView";
import { DocsHome } from "./DocsHome";
import { DocsShell } from "./DocsShell";
import { blocksToPlainText, type DocBlock } from "./markdown";
import { isKnownVizId } from "./viz";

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
  it("loads every live chapter cleanly with valid visualization embeds", () => {
    const chapters = loadAllLiveChapters();
    expect(chapters.length).toBe(LIVE_CHAPTERS.length);
    expect(chapters.map((c) => c.slug)).toEqual([
      "start-here",
      "hiring-a-farmhand",
      "build-your-own-farmhand",
    ]);

    for (const chapter of chapters) {
      expect(chapter.blocks.length).toBeGreaterThan(0);
      for (const vizId of collectVizIds(chapter.blocks)) {
        expect(isKnownVizId(vizId), `Unknown viz id "${vizId}" in ${chapter.slug}`).toBe(true);
      }
    }
  });

  it("enforces strict copy rules: zero parentheses, zero em dashes, no hype, and AI at most once subtly", () => {
    const chapters = loadAllLiveChapters();
    let aiCount = 0;

    for (const section of DOCS_SECTIONS) {
      expect(section.title).not.toMatch(/[()—]/);
    }

    for (const item of DOCS_CATALOG) {
      const meta = `${item.title} ${item.summary} ${item.vizLabel ?? ""}`;
      expect(meta, `Catalog item ${item.slug}`).not.toMatch(/[()—]/);
      expect(item.title, `Catalog title ${item.slug}`).not.toMatch(/\bAI\b/);
    }

    for (const chapter of chapters) {
      const headingTexts = [chapter.title, chapter.eyebrow, ...chapter.headings.map((h) => h.text)];
      for (const heading of headingTexts) {
        expect(heading, `Heading in ${chapter.slug}`).not.toMatch(/[()—]/);
        expect(heading, `Heading AI check in ${chapter.slug}`).not.toMatch(/\bAI\b/);
      }

      const prose = `${chapter.title}\n${chapter.eyebrow}\n${chapter.summary}\n${blocksToPlainText(chapter.blocks)}`;
      expect(prose, `Parentheses or em dash in ${chapter.slug}`).not.toMatch(/[()—]/);
      expect(prose, `Hype wording in ${chapter.slug}`).not.toMatch(/\bAPY\b|guaranteed profit|risk-free|AI-powered/i);
      expect(prose, `Retired Farmhand name in ${chapter.slug}`).not.toMatch(/Steady Buyer/i);

      const aiMatches = prose.match(/\bAI\b/g);
      aiCount += aiMatches ? aiMatches.length : 0;
    }

    expect(aiCount).toBeLessThanOrEqual(1);
  });

  it("returns null for planned or unknown slugs", () => {
    expect(loadDocChapter("your-vault")).toBeNull();
    expect(loadDocChapter("non-existent-chapter")).toBeNull();
  });

  it("renders the Field Guide cover and live chapters without parentheses or em dashes in visible copy", () => {
    const stripTags = (html: string) => html.replace(/<[^>]+>/g, " ");
    const coverHtml = renderToStaticMarkup(createElement(DocsShell, { currentSlug: null }, createElement(DocsHome)));
    expect(stripTags(coverHtml)).not.toMatch(/[()—]/);

    for (const chapter of loadAllLiveChapters()) {
      const html = renderToStaticMarkup(
        createElement(
          DocsShell,
          { currentSlug: chapter.slug, currentTitle: chapter.title },
          createElement(DocsChapterView, { chapter }),
        ),
      );
      expect(stripTags(html), `Visible copy in ${chapter.slug}`).not.toMatch(/[()—]/);
    }
  });
});
