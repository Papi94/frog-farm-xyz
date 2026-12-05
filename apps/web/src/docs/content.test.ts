import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LIVE_CHAPTERS, getCatalogItem } from "./catalog";
import { loadAllLiveChapters, loadDocChapter } from "./content";
import { DocsChapterView } from "./DocsChapterView";
import { DocsShell } from "./DocsShell";
import { type DocBlock } from "./markdown";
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

describe("Docs content, unified vocabulary, and copy guardrails", () => {
  it("loads all 10 live pages cleanly and embeds every registered visualization", () => {
    const chapters = loadAllLiveChapters();
    expect(chapters.length).toBe(10);
    expect(chapters.length).toBe(LIVE_CHAPTERS.length);
    expect(chapters.map(({ slug }) => slug)).toEqual([
      "what-frog-farm-is",
      "your-vault",
      "bring-your-own-agent",
      "the-agents",
      "hiring-an-agent",
      "safety-and-price-check",
      "activity-and-results",
      "adapters",
      "networks",
      "faq",
    ]);
    chapters.forEach((chapter, index) => {
      expect(chapter.order, `Order of ${chapter.slug}`).toBe(index + 1);
      expect(chapter.eyebrow, `Eyebrow of ${chapter.slug}`).toBe(`Guide ${index + 1} of ${chapters.length}`);
    });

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

  it("returns null for unknown or removed slugs", () => {
    expect(loadDocChapter("non-existent-chapter")).toBeNull();
    expect(loadDocChapter("range-orders")).toBeNull();
    expect(loadDocChapter("glossary")).toBeNull();
  });

  it("sanitizes frontmatter ctaHref in DocsChapterView and drops unsafe schemes", () => {
    const base = loadDocChapter("networks");
    expect(base).not.toBeNull();

    const unsafeJs = renderToStaticMarkup(
      createElement(DocsChapterView, {
        chapter: { ...base!, ctaHref: "javascript:alert(1)", ctaLabel: "Evil link" },
      }),
    );
    expect(unsafeJs).not.toContain("javascript:");
    expect(unsafeJs).not.toContain("Evil link");

    const unsafeProtoRel = renderToStaticMarkup(
      createElement(DocsChapterView, {
        chapter: { ...base!, ctaHref: "//evil.example/phish", ctaLabel: "Proto rel" },
      }),
    );
    expect(unsafeProtoRel).not.toContain("evil.example");
    expect(unsafeProtoRel).not.toContain("Proto rel");

    const safeInternal = renderToStaticMarkup(
      createElement(DocsChapterView, {
        chapter: { ...base!, ctaHref: "/settings", ctaLabel: "Open Settings" },
      }),
    );
    expect(safeInternal).toContain('href="/settings"');
    expect(safeInternal).toContain("Open Settings");

    const safeExternal = renderToStaticMarkup(
      createElement(DocsChapterView, {
        chapter: { ...base!, ctaHref: "https://example.com/guide", ctaLabel: "External guide" },
      }),
    );
    expect(safeExternal).toContain('href="https://example.com/guide"');
    expect(safeExternal).toContain('rel="noopener noreferrer"');
  });
});
