/**
 * Zero-dependency, safe Markdown subset parser for the Frog Farm Field Guide.
 *
 * Security invariants:
 * - Produces a typed AST only. Never emits HTML strings or passes raw HTML through.
 * - All raw HTML tags in source Markdown remain literal text nodes, escaped by React.
 * - Links pass a strict protocol allowlist; unsafe schemes degrade to plain text.
 * - Linear-time scanning with bounded nesting depth prevents catastrophic backtracking.
 */

export type CalloutTone = "note" | "rule" | "warning" | "soon" | "hold";

export type InlineNode =
  | { type: "text"; value: string }
  | { type: "strong"; children: InlineNode[] }
  | { type: "em"; children: InlineNode[] }
  | { type: "code"; value: string }
  | { type: "link"; href: string; external: boolean; children: InlineNode[] };

export type DocBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4; id: string; text: string; children: InlineNode[] }
  | { type: "paragraph"; children: InlineNode[] }
  | { type: "list"; ordered: boolean; items: InlineNode[][] }
  | { type: "code"; lang: string; value: string }
  | { type: "table"; headers: InlineNode[][]; rows: InlineNode[][][] }
  | { type: "blockquote"; blocks: DocBlock[] }
  | { type: "callout"; tone: CalloutTone; title?: string; blocks: DocBlock[] }
  | { type: "viz"; id: string }
  | { type: "hr" };

export interface DocHeading {
  level: 2 | 3;
  id: string;
  text: string;
}

export interface ParsedMarkdown {
  frontmatter: Record<string, string>;
  blocks: DocBlock[];
  headings: DocHeading[];
}

export interface SafeHref {
  href: string;
  external: boolean;
}

const MAX_INLINE_DEPTH = 6;
const MAX_BLOCK_DEPTH = 4;
const CALLOUT_TONES = new Set<CalloutTone>(["note", "rule", "warning", "soon", "hold"]);
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

/**
 * Validates and classifies a Markdown link target.
 * Allows internal root paths (/...), relative paths (./..., ../...), fragments (#...),
 * and explicit http://, https://, or mailto: URLs. Rejects everything else.
 */
export function sanitizeHref(raw: string): SafeHref | null {
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return null;

  // Reject protocol-relative URLs and backslash-obfuscated paths.
  if (trimmed.startsWith("//") || trimmed.startsWith("/\\") || trimmed.startsWith("\\")) {
    return null;
  }

  // Strip whitespace when checking for obfuscated schemes such as "java\nscript:".
  const compact = trimmed.replace(/\s+/g, "");
  if (compact.startsWith("//")) return null;

  if (trimmed.startsWith("/") || trimmed.startsWith("./") || trimmed.startsWith("../") || trimmed.startsWith("#")) {
    // Reject sneaky scheme prefixes hidden after whitespace or weird characters.
    return { href: trimmed, external: false };
  }

  if (/^https?:\/\//i.test(compact)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      return { href: parsed.toString(), external: true };
    } catch {
      return null;
    }
  }

  if (/^mailto:/i.test(compact)) {
    if (/\s/.test(trimmed)) return null;
    const address = trimmed.slice("mailto:".length);
    if (!address || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) return null;
    return { href: trimmed, external: true };
  }

  return null;
}

export function slugifyHeading(text: string): string {
  const base = text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-");
  return base || "section";
}

export function inlineToPlainText(nodes: readonly InlineNode[]): string {
  let out = "";
  for (const node of nodes) {
    if (node.type === "text" || node.type === "code") {
      out += node.value;
    } else {
      out += inlineToPlainText(node.children);
    }
  }
  return out;
}

export function blocksToPlainText(blocks: readonly DocBlock[], options?: { includeCode?: boolean }): string {
  const includeCode = options?.includeCode ?? false;
  const parts: string[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "heading":
      case "paragraph":
        parts.push(inlineToPlainText(block.children));
        break;
      case "list":
        for (const item of block.items) parts.push(inlineToPlainText(item));
        break;
      case "table":
        for (const h of block.headers) parts.push(inlineToPlainText(h));
        for (const row of block.rows) {
          for (const cell of row) parts.push(inlineToPlainText(cell));
        }
        break;
      case "blockquote":
        parts.push(blocksToPlainText(block.blocks, options));
        break;
      case "callout":
        if (block.title) parts.push(block.title);
        parts.push(blocksToPlainText(block.blocks, options));
        break;
      case "code":
        if (includeCode) parts.push(block.value);
        break;
      case "viz":
      case "hr":
        break;
    }
  }
  return parts.join("\n");
}

function pushText(target: InlineNode[], value: string) {
  if (!value) return;
  const prev = target[target.length - 1];
  if (prev && prev.type === "text") {
    prev.value += value;
  } else {
    target.push({ type: "text", value });
  }
}

function stripNestedLinks(nodes: InlineNode[]): InlineNode[] {
  const out: InlineNode[] = [];
  for (const node of nodes) {
    if (node.type === "link") {
      out.push(...stripNestedLinks(node.children));
    } else if (node.type === "strong" || node.type === "em") {
      out.push({ ...node, children: stripNestedLinks(node.children) });
    } else {
      out.push(node);
    }
  }
  return out;
}

function findMatchingBracket(input: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < input.length; i++) {
    const ch = input[i];
    if (ch === "\\" && i + 1 < input.length) {
      i++;
      continue;
    }
    if (ch === "`") {
      const closeTick = input.indexOf("`", i + 1);
      if (closeTick !== -1) {
        i = closeTick;
        continue;
      }
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findClosingParen(input: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < input.length; i++) {
    const ch = input[i];
    if (ch === "\\" && i + 1 < input.length) {
      i++;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Linear-time inline parser for bold, italic, inline code, and safe links. */
export function parseInline(input: string, depth = 0): InlineNode[] {
  if (!input) return [];
  if (depth >= MAX_INLINE_DEPTH) {
    return [{ type: "text", value: input }];
  }

  const nodes: InlineNode[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i];

    // Backslash escape for punctuation.
    if (ch === "\\" && i + 1 < input.length && /[\\`*_{}[\]()#+\-.!|<>]/.test(input[i + 1])) {
      pushText(nodes, input[i + 1]);
      i += 2;
      continue;
    }

    // Inline code span: literal text only, never parsed for nested Markdown or HTML.
    if (ch === "`") {
      const close = input.indexOf("`", i + 1);
      if (close > i + 1) {
        nodes.push({ type: "code", value: input.slice(i + 1, close) });
        i = close + 1;
        continue;
      }
      pushText(nodes, ch);
      i++;
      continue;
    }

    // Markdown link: [label](href)
    if (ch === "[") {
      const closeBracket = findMatchingBracket(input, i);
      if (closeBracket > i + 1 && input[closeBracket + 1] === "(") {
        const closeParen = findClosingParen(input, closeBracket + 1);
        if (closeParen !== -1) {
          const labelRaw = input.slice(i + 1, closeBracket);
          const hrefRaw = input.slice(closeBracket + 2, closeParen);
          const labelNodes = stripNestedLinks(parseInline(labelRaw, depth + 1));
          const safe = sanitizeHref(hrefRaw);
          if (safe) {
            nodes.push({
              type: "link",
              href: safe.href,
              external: safe.external,
              children: labelNodes,
            });
          } else {
            // Hostile or unsupported link protocol: render label safely as non-link content.
            nodes.push(...labelNodes);
          }
          i = closeParen + 1;
          continue;
        }
      }
      pushText(nodes, ch);
      i++;
      continue;
    }

    // Strong emphasis: **text**
    if (ch === "*" && input[i + 1] === "*") {
      const close = input.indexOf("**", i + 2);
      if (close > i + 2) {
        const inner = input.slice(i + 2, close);
        if (inner.trim().length > 0) {
          nodes.push({ type: "strong", children: parseInline(inner, depth + 1) });
          i = close + 2;
          continue;
        }
      }
      pushText(nodes, "**");
      i += 2;
      continue;
    }

    // Italic emphasis: *text*
    if (ch === "*" && input[i + 1] !== "*" && input[i + 1] !== " ") {
      let close = -1;
      for (let j = i + 1; j < input.length; j++) {
        if (input[j] === "\\" && j + 1 < input.length) {
          j++;
          continue;
        }
        if (input[j] === "`") {
          const endTick = input.indexOf("`", j + 1);
          if (endTick !== -1) {
            j = endTick;
            continue;
          }
        }
        if (input[j] === "*" && input[j + 1] === "*") {
          j++;
          continue;
        }
        if (input[j] === "*" && input[j - 1] !== " ") {
          close = j;
          break;
        }
      }
      if (close > i + 1) {
        const inner = input.slice(i + 1, close);
        nodes.push({ type: "em", children: parseInline(inner, depth + 1) });
        i = close + 1;
        continue;
      }
      pushText(nodes, ch);
      i++;
      continue;
    }

    // Consume plain text until next special token.
    let next = i + 1;
    while (next < input.length && !/[\\`*[]/.test(input[next])) {
      next++;
    }
    pushText(nodes, input.slice(i, next));
    i = next;
  }

  return nodes;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let current = "";
  let inCode = false;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\" && i + 1 < inner.length && inner[i + 1] === "|") {
      current += "|";
      i++;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") && !trimmed.includes("-")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function isHorizontalRule(line: string): boolean {
  return /^(?:---+|\*\*\*+|___+)$/.test(line.trim());
}

function isHeadingLine(line: string): RegExpMatchArray | null {
  return line.match(/^(#{1,4})\s+(.+?)\s*#*\s*$/);
}

function isUnorderedListLine(line: string): RegExpMatchArray | null {
  return line.match(/^\s*[-*]\s+(.+)$/);
}

function isOrderedListLine(line: string): RegExpMatchArray | null {
  return line.match(/^\s*\d+\.\s+(.+)$/);
}

function isBlockOpener(line: string, nextLine?: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith("```")) return true;
  if (trimmed.startsWith(":::")) return true;
  if (isHeadingLine(line)) return true;
  if (isHorizontalRule(line)) return true;
  if (trimmed.startsWith(">")) return true;
  if (isUnorderedListLine(line) || isOrderedListLine(line)) return true;
  if (trimmed.includes("|") && nextLine !== undefined && isTableSeparator(nextLine)) return true;
  return false;
}

function extractFrontmatter(normalized: string): { frontmatter: Record<string, string>; body: string } {
  if (!normalized.startsWith("---\n")) {
    return { frontmatter: {}, body: normalized };
  }
  const end = normalized.indexOf("\n---\n", 4);
  const endEof = end === -1 && normalized.endsWith("\n---") ? normalized.length - 4 : end;
  if (endEof === -1) {
    return { frontmatter: {}, body: normalized };
  }
  const rawBlock = normalized.slice(4, endEof);
  const frontmatter: Record<string, string> = {};
  for (const line of rawBlock.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colon = trimmed.indexOf(":");
    if (colon <= 0) continue;
    const key = trimmed.slice(0, colon).trim();
    let value = trimmed.slice(colon + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (/^[a-zA-Z0-9_-]+$/.test(key)) {
      frontmatter[key] = value;
    }
  }
  const body = end === -1 ? "" : normalized.slice(end + 5);
  return { frontmatter, body };
}

interface ParseContext {
  slugCounts: Map<string, number>;
  headings: DocHeading[];
}

function parseBlocks(lines: string[], ctx: ParseContext, depth: number): DocBlock[] {
  if (depth >= MAX_BLOCK_DEPTH) {
    const text = lines.join("\n").trim();
    return text ? [{ type: "paragraph", children: [{ type: "text", value: text }] }] : [];
  }

  const blocks: DocBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block: ```lang
    if (trimmed.startsWith("```")) {
      const lang = trimmed.slice(3).trim().replace(/[^a-zA-Z0-9_-]/g, "");
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length && lines[i].trim().startsWith("```")) i++;
      blocks.push({ type: "code", lang, value: codeLines.join("\n") });
      continue;
    }

    // Visualization embed: :::viz <id> (optionally closed by ::: on next line)
    const vizMatch = trimmed.match(/^:::viz\s+([a-z0-9-]+)\s*$/);
    if (vizMatch) {
      blocks.push({ type: "viz", id: vizMatch[1] });
      i++;
      if (i < lines.length && lines[i].trim() === ":::") {
        i++;
      }
      continue;
    }

    // Callout container: :::callout <tone> | <optional title> ... :::
    const calloutMatch = trimmed.match(/^:::callout(?:\s+([a-z]+))?(?:\s*\|\s*(.+))?$/i);
    if (calloutMatch) {
      const rawTone = (calloutMatch[1] ?? "note").toLowerCase() as CalloutTone;
      const tone: CalloutTone = CALLOUT_TONES.has(rawTone) ? rawTone : "note";
      const title = calloutMatch[2]?.trim() || undefined;
      const innerLines: string[] = [];
      i++;
      while (i < lines.length && lines[i].trim() !== ":::") {
        innerLines.push(lines[i]);
        i++;
      }
      if (i < lines.length && lines[i].trim() === ":::") i++;
      blocks.push({
        type: "callout",
        tone,
        title,
        blocks: parseBlocks(innerLines, ctx, depth + 1),
      });
      continue;
    }

    // Stray closing directive fence treated safely as text or skipped if empty
    if (trimmed === ":::") {
      i++;
      continue;
    }

    // Horizontal rule
    if (isHorizontalRule(line)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    // Headings (# to ####)
    const headingMatch = isHeadingLine(line);
    if (headingMatch) {
      const level = headingMatch[1].length as 1 | 2 | 3 | 4;
      const children = parseInline(headingMatch[2]);
      const text = inlineToPlainText(children).trim();
      const baseSlug = slugifyHeading(text);
      const seen = ctx.slugCounts.get(baseSlug) ?? 0;
      ctx.slugCounts.set(baseSlug, seen + 1);
      const id = seen === 0 ? baseSlug : `${baseSlug}-${seen + 1}`;
      if (depth === 0 && (level === 2 || level === 3)) {
        ctx.headings.push({ level, id, text });
      }
      blocks.push({ type: "heading", level, id, text, children });
      i++;
      continue;
    }

    // GFM pipe table
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headerCells = splitTableRow(line);
      const colCount = headerCells.length;
      const headers = headerCells.map((cell) => parseInline(cell));
      const rows: InlineNode[][][] = [];
      i += 2;
      while (i < lines.length) {
        const rowLine = lines[i].trim();
        if (!rowLine || !rowLine.includes("|")) break;
        const rawCells = splitTableRow(lines[i]);
        const normalizedRow: InlineNode[][] = [];
        for (let c = 0; c < colCount; c++) {
          normalizedRow.push(parseInline(rawCells[c] ?? ""));
        }
        rows.push(normalizedRow);
        i++;
      }
      blocks.push({ type: "table", headers, rows });
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push({ type: "blockquote", blocks: parseBlocks(quoteLines, ctx, depth + 1) });
      continue;
    }

    // Unordered or ordered list
    const ulMatch = isUnorderedListLine(line);
    const olMatch = isOrderedListLine(line);
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch);
      const items: InlineNode[][] = [];
      while (i < lines.length) {
        const current = lines[i];
        const match = ordered ? isOrderedListLine(current) : isUnorderedListLine(current);
        if (!match) break;
        const itemParts = [match[1].trim()];
        i++;
        while (
          i < lines.length &&
          lines[i].trim() !== "" &&
          /^\s{2,}/.test(lines[i]) &&
          !isUnorderedListLine(lines[i]) &&
          !isOrderedListLine(lines[i])
        ) {
          itemParts.push(lines[i].trim());
          i++;
        }
        items.push(parseInline(itemParts.join(" ")));
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }

    // Paragraph
    const paraLines: string[] = [trimmed];
    i++;
    while (i < lines.length && !isBlockOpener(lines[i], lines[i + 1])) {
      paraLines.push(lines[i].trim());
      i++;
    }
    blocks.push({ type: "paragraph", children: parseInline(paraLines.join(" ")) });
  }

  return blocks;
}

/** Parses a Markdown document with optional frontmatter into a safe, render-ready AST. */
export function parseMarkdown(source: string): ParsedMarkdown {
  const normalized = source.replace(/\r\n?/g, "\n");
  const { frontmatter, body } = extractFrontmatter(normalized);
  const ctx: ParseContext = { slugCounts: new Map(), headings: [] };
  const blocks = parseBlocks(body.split("\n"), ctx, 0);
  return { frontmatter, blocks, headings: ctx.headings };
}
