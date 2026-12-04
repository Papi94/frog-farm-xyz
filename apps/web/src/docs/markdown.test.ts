import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarkdownBody } from "./MarkdownBody";
import { blocksToPlainText, parseInline, parseMarkdown, sanitizeHref } from "./markdown";

describe("safe Markdown parser", () => {
  it("parses frontmatter, headings with unique anchor ids, paragraphs, and lists", () => {
    const md = [
      "---",
      "slug: start-here",
      "title: Start here",
      'summary: "A 60-second tour"',
      "---",
      "",
      "## Your vault",
      "",
      "Only you can withdraw funds. Use **strong limits** and *calm defaults* with `4 trades`.",
      "",
      "- First rule",
      "- Second rule",
      "",
      "1. Connect wallet",
      "2. Create vault",
      "",
      "## Your vault",
      "",
      "Second section with matching heading.",
    ].join("\n");

    const parsed = parseMarkdown(md);
    expect(parsed.frontmatter).toEqual({
      slug: "start-here",
      title: "Start here",
      summary: "A 60-second tour",
    });
    expect(parsed.headings).toEqual([
      { level: 2, id: "your-vault", text: "Your vault" },
      { level: 2, id: "your-vault-2", text: "Your vault" },
    ]);
    expect(parsed.blocks.map((b) => b.type)).toEqual([
      "heading",
      "paragraph",
      "list",
      "list",
      "heading",
      "paragraph",
    ]);

    const ul = parsed.blocks[2];
    const ol = parsed.blocks[3];
    expect(ul.type === "list" && !ul.ordered && ul.items.length === 2).toBe(true);
    expect(ol.type === "list" && ol.ordered && ol.items.length === 2).toBe(true);
  });

  it("parses tables, fenced code blocks, blockquotes, callouts, and visualization embeds", () => {
    const md = [
      "| Plain word | Farm word |",
      "| --- | --- |",
      "| **Vault** | The barn |",
      "| Deposit | `stock the barn` |",
      "",
      "```text",
      "maxAmountPerTrade = 100 USDC",
      "<script>alert(1)</script>",
      "```",
      "",
      "> Farmhands can lose money. Your vault limits how much.",
      "",
      ":::callout rule | On-chain limit",
      "The vault checks every trade against your permit.",
      ":::",
      "",
      ":::viz trade-journey",
      ":::",
    ].join("\n");

    const parsed = parseMarkdown(md);
    expect(parsed.blocks.map((b) => b.type)).toEqual([
      "table",
      "code",
      "blockquote",
      "callout",
      "viz",
    ]);

    const table = parsed.blocks[0];
    expect(table.type).toBe("table");
    if (table.type === "table") {
      expect(table.headers).toHaveLength(2);
      expect(table.rows).toHaveLength(2);
    }

    const code = parsed.blocks[1];
    expect(code.type).toBe("code");
    if (code.type === "code") {
      expect(code.lang).toBe("text");
      expect(code.value).toContain("<script>alert(1)</script>");
    }

    const callout = parsed.blocks[3];
    expect(callout.type).toBe("callout");
    if (callout.type === "callout") {
      expect(callout.tone).toBe("rule");
      expect(callout.title).toBe("On-chain limit");
      expect(callout.blocks).toHaveLength(1);
    }

    const viz = parsed.blocks[4];
    expect(viz).toEqual({ type: "viz", id: "trade-journey" });
  });

  it("allows only safe link protocols and classifies internal vs external links", () => {
    expect(sanitizeHref("/docs/hiring-a-farmhand")).toEqual({
      href: "/docs/hiring-a-farmhand",
      external: false,
    });
    expect(sanitizeHref("#price-guard")).toEqual({ href: "#price-guard", external: false });
    expect(sanitizeHref("./other")).toEqual({ href: "./other", external: false });
    expect(sanitizeHref("https://frogfarm.xyz/docs")).toEqual({
      href: "https://frogfarm.xyz/docs",
      external: true,
    });
    expect(sanitizeHref("mailto:hello@frogfarm.xyz")).toEqual({
      href: "mailto:hello@frogfarm.xyz",
      external: true,
    });
  });

  it("rejects hostile link protocols, protocol-relative URLs, and obfuscated schemes", () => {
    const hostileUrls = [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "  JaVaScRiPt:alert(1)",
      "java\tscript:alert(1)",
      "java\nscript:alert(1)",
      "java\u0000script:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "blob:https://frogfarm.xyz/1234",
      "//evil.example/phish",
      "/\\evil.example/phish",
      "&#106;avascript:alert(1)",
      "mailto:bad@example.com\nBcc:evil@example.com",
    ];

    for (const url of hostileUrls) {
      expect(sanitizeHref(url), url).toBeNull();
    }

    const nodes = parseInline("Try [click me](javascript:alert(1)) and [ok](/permissions).");
    expect(nodes.some((n) => n.type === "link" && n.href.includes("javascript"))).toBe(false);
    expect(nodes).toContainEqual({
      type: "link",
      href: "/permissions",
      external: false,
      children: [{ type: "text", value: "ok" }],
    });
    expect(nodes.some((n) => n.type === "text" && n.value.includes("click me"))).toBe(true);
  });

  it("keeps raw HTML tags as literal plain text rather than parsed HTML nodes", () => {
    const hostileMd = [
      '<script>alert("xss")</script>',
      "",
      '<img src="x" onerror="alert(1)" />',
      "",
      '<svg onload="alert(1)"><a href="javascript:alert(1)">bad</a></svg>',
      "",
      '<iframe src="https://evil.example"></iframe>',
    ].join("\n");

    const parsed = parseMarkdown(hostileMd);
    expect(parsed.blocks).toHaveLength(4);
    for (const block of parsed.blocks) {
      expect(block.type).toBe("paragraph");
      if (block.type === "paragraph") {
        expect(block.children.every((n) => n.type === "text")).toBe(true);
      }
    }
    expect(blocksToPlainText(parsed.blocks)).toContain('<script>alert("xss")</script>');
  });

  it("handles inline code containing Markdown and HTML literally", () => {
    const nodes = parseInline("Use `[not a link](javascript:alert(1))` and `<b>bold</b>`.");
    expect(nodes).toEqual([
      { type: "text", value: "Use " },
      { type: "code", value: "[not a link](javascript:alert(1))" },
      { type: "text", value: " and " },
      { type: "code", value: "<b>bold</b>" },
      { type: "text", value: "." },
    ]);
  });

  it("handles malformed and deeply nested hostile input without hanging", () => {
    const hostile = `${"**".repeat(400)}[[[[[[[[unclosed${"```".repeat(50)}\n:::callout unknown | Bad\n${"> ".repeat(25)}deep`;
    const started = Date.now();
    const parsed = parseMarkdown(hostile);
    expect(Date.now() - started).toBeLessThan(250);
    expect(parsed.blocks.length).toBeGreaterThan(0);
  });

  it("renders hostile HTML and dangerous links strictly escaped with zero executable tags", () => {
    const hostile = [
      "Hello <script>alert(1)</script> world.",
      "",
      '<img src="x" onerror="alert(1)">',
      "",
      "Bad [link](javascript:alert(1)) and [data](data:text/html,<script>alert(1)</script>).",
      "",
      ":::viz not-registered",
      ":::",
    ].join("\n");

    const parsed = parseMarkdown(hostile);
    const html = renderToStaticMarkup(createElement(MarkdownBody, { blocks: parsed.blocks }));

    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("data:text/html");
    expect(html).not.toMatch(/<[a-z][^>]*\son[a-z]+=/i);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=&quot;x&quot; onerror=&quot;alert(1)&quot;&gt;");
  });
});
