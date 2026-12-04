import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";
import { blocksToPlainText, parseMarkdown } from "../docs/markdown";

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const web = join(repo, "apps/web");

type Copy = { location: string; text: string; action?: boolean };

const proseRules = [
  ["parentheses", /[()]/],
  ["em or en dash", /[—–]/],
  ["safety claim", /\bsafe(?:ly)?\b/i],
  ["recommendation", /\brecommended\b/i],
  ["APY", /\bAPY\b/i],
  ["hype", /\b(?:guaranteed|risk[-\s]+free|AI-powered)\b/i],
] as const;
const actionJargon = /\b(?:switch\s+to\b|grant\s*#|hire another farmhand\b|resumeNonce\b)/i;

// Machine-readable attributes carry CSS, routing, DOM, SVG or ARIA identifiers.
const codeAttribute = /^(?:className|style|id|key|ref|href|src|srcSet|media|d|transform|patternTransform|viewBox|clipPath|fill|stroke|htmlFor|role|data-.+|aria-(?:controls|describedby|labelledby))$/;
const actionProp = /^(?:actionLabel|buttonLabel|confirmLabel|ctaLabel|nextLabel|resetLabel|submitLabel)$/;
const actionSlot = /^(?:primary|secondary|onAgain|fallback|unconfirmedFallback)$/;

// Match individual disclosures. Other copy in the same components stays in scope.
const technicalPanels = [
  ["components/HireWorkspace.tsx", "details", "ref={finePrintRef}", "Canonical settings, FFS1 suffix, and exact calldata"],
  ["components/GameModals.tsx", "details", "Read the fine print · exact contract call", "Exact vault factory call and calldata"],
  ["screens/DeployScreen.tsx", "details", "deployment record", "Exact vault factory call and deployment record"],
  ["components/OwnerTxDialog.tsx", "details", "Raw calldata", "Raw transaction bytes"],
  ["components/DepositForm.tsx", "span", 'key="call"', "Decoded deposit calldata in its review row"],
] as const;

const exceptions = [
  ["components/DepositAction.tsx", "transfer(vault, amount)", "Deposit review call signature"],
  ["components/ownerActions.tsx", "setAdapter(address,bool)", "Adapter review call signature"],
  ["components/ownerActions.tsx", "setAdapter(…, …)", "Adapter receipt call signature"],
  ["components/ownerActions.tsx", "revoke(uint256[])", "Revocation review call signature"],
  ["screens/AdaptersScreen.tsx", "abi.encode(PoolKey), exactly 160 bytes", "Adapter route encoding"],
  ["screens/AdaptersScreen.tsx", "abi.encodePacked(tokenIn, tokenOut)", "Adapter route encoding"],
  ["screens/DeployScreen.tsx", "createVault(owner)", "Vault creation review call signature"],
  ["screens/WithdrawScreen.tsx", "withdraw(address,address,uint256)", "Withdrawal review call signature"],
  ["components/HireWorkspace.tsx", "Hire another Farmhand", "TODO U1: Replace this reset action with the goal-first hire completion flow"],
] as const;

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function decodeJsx(text: string): string {
  const entities: Record<string, string> = {
    lpar: "(", rpar: ")", mdash: "—", ndash: "–", nbsp: " ",
  };
  return text.replace(/&(#x[\da-f]+|#\d+|lpar|rpar|mdash|ndash|nbsp);/gi, (entity, name: string) => {
    if (name[0] !== "#") return entities[name] ?? entity;
    const hex = name[1].toLowerCase() === "x";
    const value = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
    return value <= 0x10ffff ? String.fromCodePoint(value) : entity;
  });
}

function collectTsx(source: string, file: string): Copy[] {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const entries: Copy[] = [];

  function visit(node: ts.Node, action = false) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isTypeNode(node)) return;

    if (ts.isJsxElement(node)) {
      const opening = node.openingElement.getText(parsed);
      const tag = node.openingElement.tagName.getText(parsed);
      const summary = tag === "details" && node.children.find((child) => ts.isJsxElement(child) && child.openingElement.tagName.getText(parsed) === "summary");
      if (technicalPanels.some(
        ([path, element, marker]) => file === `apps/web/src/${path}` && tag === element
          && (opening.includes(marker) || (summary && summary.getText(parsed).includes(marker))),
      )) return;
      action ||= /^(?:button|a|Link|\w*Button)$/.test(tag) || /\brole\s*=\s*["']button["']/.test(opening);
    }

    if (ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(parsed);
      action ||= /^(?:button|\w*Button)$/.test(tag)
        || (tag === "input" && /\btype\s*=\s*["'](?:button|submit|reset)["']/.test(node.getText(parsed)));
    }

    if (ts.isJsxAttribute(node)) {
      const name = node.name.getText(parsed);
      if (codeAttribute.test(name)) return;
      if (/^on[A-Z]/.test(name)) action = false;
      action ||= actionProp.test(name) || actionSlot.test(name);
    }

    if (ts.isPropertyAssignment(node) || ts.isVariableDeclaration(node)) {
      action ||= actionProp.test(node.name.getText(parsed));
    }

    if (ts.isTemplateExpression(node)) {
      add(node, [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join("…"), action);
    } else if (ts.isStringLiteralLike(node) || ts.isJsxText(node)) {
      const parent = node.parent;
      const identifier = ("name" in parent && parent.name === node)
        || (ts.isCaseClause(parent) && parent.expression === node)
        || (ts.isElementAccessExpression(parent) && parent.argumentExpression === node)
        // DOM selectors and media queries are parsed by the browser.
        || (ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression)
          && /^(?:querySelector(?:All)?|matchMedia)$/.test(parent.expression.name.text))
        || (ts.isBinaryExpression(parent) && /^(?:===?|!==?)$/.test(parent.operatorToken.getText(parsed)));
      if (!identifier) {
        const value = ts.isJsxText(node) || ts.isJsxAttribute(parent) ? decodeJsx(node.text) : node.text;
        add(node, value, action);
      }
    }

    ts.forEachChild(node, (child) => visit(child, action));
  }

  function add(node: ts.Node, value: string, action: boolean) {
    const text = normalize(value);
    if (!text) return;
    const { line, character } = parsed.getLineAndCharacterOfPosition(node.getStart(parsed));
    entries.push({ location: `${file}:${line + 1}:${character + 1}`, text, action });
  }

  visit(parsed);
  return entries;
}

function collectMarkdown(source: string, file: string): Copy[] {
  const { frontmatter, blocks } = parseMarkdown(source);
  // Only these frontmatter fields are rendered as copy. Link destinations,
  // Markdown syntax, and fenced code examples are handled by the docs parser.
  return [
    ...["title", "eyebrow", "summary", "readTime", "ctaLabel"].map((key) => ({
      location: `${file}:${key}`, text: frontmatter[key] ?? "", action: key === "ctaLabel",
    })),
    ...blocksToPlainText(blocks).split("\n").map((text) => ({ location: file, text })),
  ];
}

function collectCatalog(value: unknown, location: string, action = false): Copy[] {
  if (typeof value === "string") return [{ location, text: normalize(value), action }];
  if (Array.isArray(value)) return value.flatMap((item, index) => collectCatalog(item, `${location}[${index}]`, action));
  if (value && typeof value === "object") {
    return Object.entries(value)
      // Report identifiers and field types are machine-readable metadata.
      .filter(([key, item]) => typeof item !== "string" || !/^(?:code|id|key|kind)$/.test(key))
      .flatMap(([key, item]) => collectCatalog(
        item, `${location}.${key}`, action || /^(?:actions?|buttons?|nextSteps?|cta)$/i.test(key) || actionProp.test(key),
      ));
  }
  return [];
}

function violations(entries: Copy[]): string[] {
  const failures: string[] = [];
  const aiMentions: Copy[] = [];
  let aiCount = 0;
  for (const entry of entries) {
    const { location, text, action } = entry;
    if (exceptions.some(([file, allowed]) => location.startsWith(`apps/web/src/${file}:`) && allowed === text)) continue;
    for (const [rule, pattern] of proseRules) {
      if (pattern.test(text)) failures.push(`${location} [${rule}] ${text}`);
    }
    if (action && actionJargon.test(text)) failures.push(`${location} [next-step jargon] ${text}`);
    const count = text.match(/\bAI\b/g)?.length ?? 0;
    aiCount += count;
    if (count > 0) aiMentions.push(entry);
  }
  if (aiCount > 1) {
    failures.push(`AI appears ${aiCount} times across the app. Allow at most one.`);
    for (const { location, text } of aiMentions) failures.push(`${location} [AI] ${text}`);
  }
  return failures;
}

it("enforces the copy rules across TSX, docs, and the report catalog", () => {
  const src = join(web, "src");
  const docs = join(web, "content/docs");
  const entries = readdirSync(src, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.tsx$/.test(entry.name) && !/\.(?:test|spec)\.tsx$/.test(entry.name))
    .map((entry) => relative(repo, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .filter((file) => !file.split("/").includes("__tests__"))
    .sort()
    .flatMap((file) => collectTsx(readFileSync(join(repo, file), "utf8"), file));

  for (const file of readdirSync(docs).filter((file) => file.endsWith(".md")).sort()) {
    entries.push(...collectMarkdown(readFileSync(join(docs, file), "utf8"), relative(repo, join(docs, file))));
  }

  const catalog = "schemas/reports/catalog.json";
  try {
    const value: unknown = JSON.parse(readFileSync(join(repo, catalog), "utf8"));
    entries.push(...collectCatalog(value, catalog));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }

  const failures = violations(entries);
  expect(failures, failures.join("\n")).toHaveLength(0);
});

it("reports copy violations from each source and counts AI mentions together", () => {
  const entries = [
    ...collectTsx(`
      import Panel from "./(recommended)/panel";
      const status = { "risk-free": 0 };
      const copy = <Panel title="A fixed APY" className="rotate(45)">
        Keep cash &lpar;safe&rpar; &mdash; guaranteed.
        <button>{\`Grant #\${id}\`}</button>
        <button>Switch to <strong>Weathervane</strong></button>
      </Panel>;
    `, "fixture.tsx"),
    ...collectMarkdown("---\nsummary: AI tools\n---\n[Read more](/docs/link)\n\nA Recommended option.\n\n```js\ncall()\n```", "fixture.md"),
    ...collectCatalog({ "(key)": ["AI support", "Cash – held safely", "Risk-free"] }, "catalog.json"),
  ];

  expect(violations(entries).map((failure) => failure.replace(/:\d+:\d+/g, ""))).toEqual([
    "fixture.tsx [APY] A fixed APY",
    "fixture.tsx [parentheses] Keep cash (safe) — guaranteed.",
    "fixture.tsx [em or en dash] Keep cash (safe) — guaranteed.",
    "fixture.tsx [safety claim] Keep cash (safe) — guaranteed.",
    "fixture.tsx [hype] Keep cash (safe) — guaranteed.",
    "fixture.tsx [next-step jargon] Grant #…",
    "fixture.tsx [next-step jargon] Switch to",
    "fixture.md [recommendation] A Recommended option.",
    "catalog.json.(key)[1] [em or en dash] Cash – held safely",
    "catalog.json.(key)[1] [safety claim] Cash – held safely",
    "catalog.json.(key)[2] [hype] Risk-free",
    "AI appears 2 times across the app. Allow at most one.",
    "fixture.md:summary [AI] AI tools",
    "catalog.json.(key)[0] [AI] AI support",
  ]);
});
