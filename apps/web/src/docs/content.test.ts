import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BLUE_CHIP_AVAILABILITY, BYO_AVAILABILITY, HOSTED_FARMHAND_AVAILABILITY } from "@/lib/farmhandRoster";
import { DOCS_CATALOG, DOCS_SECTIONS, LIVE_CHAPTERS, getAdjacentLiveChapters, getCatalogItem } from "./catalog";
import { loadAllLiveChapters, loadDocChapter } from "./content";
import { DocsChapterView } from "./DocsChapterView";
import { DocsHome } from "./DocsHome";
import { DocsShell } from "./DocsShell";
import { blocksToPlainText, type DocBlock } from "./markdown";
import { DOCS_ROSTER, formatRosterNames } from "./roster";
import { DOCS_TERMS } from "./terms";
import { isKnownVizId, VIZ_IDS } from "./viz";
import { RosterBriefView, RosterFullView } from "./viz/RosterCards";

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
    expect(coverText).not.toMatch(/[()—–]/);
    expect(coverText).not.toMatch(BANNED_METAPHORS_AND_RETIRED);
    expect(coverText).not.toMatch(/\bsafe\b|\bsafely\b|\brecommended\b|\bguaranteed\b/i);
    expect(coverHtml).not.toMatch(/price-scarecrow|range-orders/i);
    expect(coverText).not.toMatch(/\bAI\b/);

    // C10: Start here guides are numbered sequentially 1..4 with no skipped Guide 2, and use unified Farmhand titles.
    const featuredBadges = [...coverHtml.matchAll(/docs-chapter-badge">([^<]+)</g)].map((m) => m[1]);
    expect(featuredBadges).toEqual(["Guide 1", "Guide 2", "Guide 3", "Guide 4"]);
    expect(coverText).toContain("Bring your own agent");
    expect(coverText).toContain("The Farmhands");
    expect(coverText).toContain("Permissions");
    expect(coverText).toContain("Protections and the price check");
    expect(coverText).toContain("Networks and test funds");
    expect(coverText).not.toContain("Hiring an agent");
    expect(coverText).not.toContain("The agents");

    let totalAiCount = 0;

    for (const chapter of loadAllLiveChapters()) {
      const prose = `${chapter.title}\n${chapter.eyebrow}\n${chapter.summary}\n${blocksToPlainText(chapter.blocks)}`;
      expect(prose, `Parentheses or dashes in ${chapter.slug}`).not.toMatch(/[()—–]/);
      expect(prose, `Hype or banned wording in ${chapter.slug}`).not.toMatch(
        /\bAPY\b|\brecommended\b|\bsafe\b|\bsafely\b|\bguaranteed\b|risk-free|AI-powered/i,
      );
      expect(prose, `Farm metaphor or retired term in ${chapter.slug}`).not.toMatch(BANNED_METAPHORS_AND_RETIRED);

      const html = renderToStaticMarkup(
        createElement(
          DocsShell,
          { currentSlug: chapter.slug, currentTitle: chapter.title },
          createElement(DocsChapterView, { chapter }),
        ),
      );
      const visible = stripTags(html);
      expect(visible, `Visible copy in ${chapter.slug}`).not.toMatch(/[()—–]/);
      expect(visible, `Visible banned wording in ${chapter.slug}`).not.toMatch(
        /\bAPY\b|\brecommended\b|\bsafe\b|\bsafely\b|\bguaranteed\b/i,
      );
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

  it("puts the vault guide first, then bring your own agent before the ready-made Farmhands", () => {
    expect(LIVE_CHAPTERS.slice(0, 4).map(({ slug }) => slug)).toEqual([
      "what-frog-farm-is",
      "your-vault",
      "bring-your-own-agent",
      "the-agents",
    ]);
    expect(getAdjacentLiveChapters("what-frog-farm-is").next?.slug).toBe("your-vault");
    expect(getAdjacentLiveChapters("your-vault").next?.slug).toBe("bring-your-own-agent");
    const intro = loadDocChapter("what-frog-farm-is")!;
    const vault = loadDocChapter("your-vault")!;
    expect(blocksToPlainText(intro.blocks).trimEnd()).toMatch(/Read Your vault to create and fund your vault before you connect an agent\.$/);
    expect(vault.eyebrow).toBe("Guide 2 of 10");
    expect(blocksToPlainText(vault.blocks).trimEnd()).toMatch(/Once your vault is funded, read Bring your own agent to connect your agent\.$/);
  });

  it("documents the live bring your own agent, protections, sign-in, and faucet facts", () => {
    const text = (slug: string) => blocksToPlainText(loadDocChapter(slug)!.blocks);
    const byo = text("bring-your-own-agent");
    expect(byo).toContain("https://frogfarm.xyz/agents/v1/0.1.0/SKILL.md");
    expect(byo).toContain("frogfarm-agent");
    expect(byo).toContain("examples/byo-agents");
    expect(byo).toContain("Agent requests");
    expect(byo).toContain("4-word code");

    const protections = text("safety-and-price-check");
    expect(protections).toContain("On by default, per token.");
    expect(protections).toContain("Max slippage");
    expect(protections).toContain("Pool live price against its recent average.");
    expect(protections).toContain("Pool live price against Chainlink.");
    expect(protections).toContain("Vaults built for mainnet refuse it.");
    expect(protections).toContain("Off-chain in the agent:");
    expect(protections).not.toMatch(/Every protection on this page is enforced on-chain/);

    const permissions = text("hiring-an-agent");
    expect(permissions).toContain("raising its maximum feed age");
    expect(permissions).toContain("The vaults deployed on the testnets today predate this rule.");
    expect(permissions).not.toMatch(/rolling window/);

    const activity = text("activity-and-results");
    expect(activity).toContain("Wallet sign-in");
    expect(activity).toContain("It is not a transaction, costs no gas, and moves no funds.");

    const networks = text("networks");
    expect(networks).toContain("Get test funds");
    expect(networks).toMatch(/Base Sepolia: tokens only\./);
    expect(networks).toContain("pool keeper");
    expect(networks).not.toMatch(/blocks test buys|mispriced/i);
    expect(networks).toContain("Vaults, permissions, Farmhands, and their signed reports.");
    expect(activity).toContain("Base Sepolia has no intake for your own agent's reports yet.");
    expect(byo).toContain("Base Sepolia has no intake for them yet.");

    const brief = renderToStaticMarkup(createElement(RosterBriefView));
    expect(brief).not.toMatch(/coming soon/i);
    expect(brief).toContain("/docs/bring-your-own-agent");
  });

  it("applies the slop-review glossary and drops overclaims across docs", () => {
    const coverHtml = renderToStaticMarkup(createElement(DocsHome));
    const coverText = coverHtml.replace(/<[^>]+>/g, " ");
    expect(coverText).toContain("How your vault, your agent and your limits work.");
    // The sidebar and Start here list the guides; the home page no longer repeats them in a third map.
    expect(coverHtml).not.toContain("docs-map-heading");
    expect(coverText).not.toContain("All guides");
    expect(coverText).not.toMatch(/interactive diagrams/i);
    expect(getCatalogItem("faq")?.summary).toBe("Terms and short answers.");

    // "Ready-made" only appears paired with Farmhand, as in "Farmhands are ready-made, automated trading agents".
    const retired = /ready-made agents?\b|Hosted plan|hosted Farmhand|price floor|on-chain floor|allowed gap|\bgap\b|check-in report|signed check|Farmhand claims|Honest risk|\boperator|live Chainlink price|major crypto shock|signal score|past edge/i;
    for (const chapter of loadAllLiveChapters()) {
      if (chapter.slug === "bring-your-own-agent") continue;
      const html = renderToStaticMarkup(
        createElement(DocsShell, { currentSlug: chapter.slug, currentTitle: chapter.title }, createElement(DocsChapterView, { chapter })),
      );
      // The "For developers" section uses the contract's own terms, such as operator, one click below the plain guide.
      const visible = html.replace(/<[^>]+>/g, " ").replace(/For developers[\s\S]*?Source:/, " ");
      expect(visible, `Retired term in ${chapter.slug}`).not.toMatch(retired);
    }

    const safety = blocksToPlainText(loadDocChapter("safety-and-price-check")!.blocks);
    expect(safety).toContain("the latest Chainlink price");
    expect(safety).toContain("up to 2% below Chainlink for the pair. That is 1% per token.");
    expect(safety).toContain("Strict allows up to 1% below Chainlink for the pair. Standard allows 2%. Relaxed allows 4%.");

    const farmhands = blocksToPlainText(loadDocChapter("the-agents")!.blocks);
    expect(farmhands).toContain("Farmhands are ready-made, automated trading agents we run for you.");
    expect(farmhands).toContain("for 72 hours after a large exchange hack");

    const weathervane = DOCS_ROSTER.find((entry) => entry.id === "weathervane")!;
    expect(weathervane.bullets.map((b) => b.text).join(" ")).toContain("Off by default. When you turn it on, it can veto a buy.");
    expect(weathervane.riskNote).toMatch(/^Risk: /);
    const blueChip = DOCS_ROSTER.find((entry) => entry.id === "blue-chip")!;
    expect(`${blueChip.howItWorks} ${blueChip.shortLine} ${blueChip.lead}`).toContain("not built yet");
    expect(`${blueChip.howItWorks} ${blueChip.shortLine}`).not.toMatch(/\b10\b/);
  });

  it("returns null for unknown or removed slugs", () => {
    expect(loadDocChapter("non-existent-chapter")).toBeNull();
    expect(loadDocChapter("range-orders")).toBeNull();
    expect(loadDocChapter("glossary")).toBeNull();
  });

  it("shares single-source availability copy across docs roster and roster table", () => {
    const byId = new Map(DOCS_ROSTER.map((entry) => [entry.id, entry]));
    expect(byId.get("weathervane")?.availability).toBe(HOSTED_FARMHAND_AVAILABILITY);
    expect(byId.get("trench-digger")?.availability).toBe(HOSTED_FARMHAND_AVAILABILITY);
    expect(byId.get("blue-chip")?.availability).toBe(BLUE_CHIP_AVAILABILITY);

    const tableHtml = renderToStaticMarkup(createElement(RosterFullView));
    expect(tableHtml).toContain(HOSTED_FARMHAND_AVAILABILITY);
    expect(tableHtml).toContain(BLUE_CHIP_AVAILABILITY);
    expect(tableHtml).toContain(BYO_AVAILABILITY);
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

  it("keeps live docs free of stale pre-launch BYO and runner-not-live wording", () => {
    for (const chapter of loadAllLiveChapters()) {
      const html = renderToStaticMarkup(
        createElement(
          DocsShell,
          { currentSlug: chapter.slug, currentTitle: chapter.title },
          createElement(DocsChapterView, { chapter }),
        ),
      );
      const text = html.replace(/<[^>]+>/g, " ");
      expect(text, `Stale runner wording in ${chapter.slug}`).not.toMatch(/once the (?:hosted )?runner is live/i);
      expect(text, `Stale BYO coming-soon wording in ${chapter.slug}`).not.toMatch(
        /Bring your own agent\s*,\s*coming soon|When Bring your own agent launches/i,
      );
    }
  });
});
