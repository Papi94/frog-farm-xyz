# Frog Farm Docs Design · The Farmer's Field Guide

## 1. Concept

The Frog Farm docs live inside the same storybook countryside world as the app. They feel like an illustrated, linen-bound **Farmer's Field Guide** laid open on the parchment folio tabletop, never a generic developer portal or wall of SaaS cards.

Core principles:

- **One shared world.** Reuse the app's existing game shell, countryside backdrop, carved-wood HUD, bottom dock, colour tokens (`--ff-ink`, `--ff-parchment`, `--ff-linen`, `--ff-wood`, `--ff-gold`, `--ff-moss`, `--ff-wax`, `--ff-pond`), and `TeX Gyre Bonum` display serif.
- **Plain words first, farm words as flavour.** Every chapter title, heading, and label is clear to someone who has never used DeFi or Frog Farm. Warm farm art and tactile surfaces carry the charm.
- **Short sentences, zero clutter.** One idea per line, scannable callouts, tables, and interactive explainers right where a concept needs seeing rather than reading.
- **Strict copy rules.** Zero parentheses and zero em dashes across all docs copy and UI labels. Use "AI" at most once subtly across the entire guide, never in headings or buttons. No hype, no APY, no profit promises. Always honest about risk: "Farmhands can lose money. Your vault limits how much."
- **Honest separation of illustration and chain state.** Every diagram and interactive slider is explicitly labelled as an explanatory illustration, never live chain data or performance.
- **Easy to edit in Markdown.** Chapter text lives in `apps/web/content/docs/*.md`, rendered at build time by a small, zero-dependency, safe Markdown renderer.

---

## 2. Information Architecture

The Field Guide lives under `/docs` with static export routes (`/docs/` for the cover and map, `/docs/[slug]/` for each chapter via `generateStaticParams` with `trailingSlash: true`). Docs routes bypass the undeployed-network gate in `AppShell` so owners can read the guide regardless of which network is selected.

### Full 13-Chapter Map

| Order | Group | Slug | Title | Status in Step 1 | Embedded Viz |
| --- | --- | --- | --- | --- | --- |
| 1 | First steps | `start-here` | Start here | **Live** | `trade-journey` |
| 2 | First steps | `your-vault` | Your vault | Planned | — |
| 3 | First steps | `hiring-a-farmhand` | Hiring a Farmhand | **Live** | `price-check` and planned `permit-card` + `rate-window` |
| 4 | Safety and rules | `the-price-check` | The price check | Planned | `price-check` |
| 5 | Safety and rules | `safety-and-risks` | Safety and what can go wrong | Planned | — |
| 6 | Crew and ledger | `meet-the-farmhands` | Meet the Farmhands | Planned | — |
| 7 | Crew and ledger | `journal-and-results` | Reading the journal and results | Planned | `results-vs-holding` |
| 8 | Coming soon | `range-orders` | Range orders | Planned · Coming soon | `range-orders` |
| 9 | Coming soon | `bring-your-own-agent` | Bring your own agent | Planned · Coming soon | — |
| 10 | Coming soon | `build-your-own-farmhand` | Build your own Farmhand | **Live · Coming soon** | — |
| 11 | Reference | `networks-and-test-tokens` | Networks and test tokens | Planned | — |
| 12 | Reference | `glossary` | Glossary | Planned | — |
| 13 | Reference | `faq` | FAQ | Planned | — |

### Navigation & Discoverability

- **Minimal shared app touchpoints** (to stay conflict-free with `feat/ui-game`):
  - One `⌘K` Farm Compass entry in `src/config/routes.ts` pointing to `/docs`.
  - One menu item in the `Settings & tools` ("Tool Shed") popover in `src/components/AppShell.tsx` pointing to `/docs`.
  - `/docs` and `/docs/*` added to open routes in `AppShell.tsx` so docs always render even when viewing an undeployed mainnet.
  - Dedicated stylesheet `src/styles/docs.css` imported only inside `src/app/docs/layout.tsx` (no edit to `src/app/layout.tsx`).
- **Inside the Field Guide shell (`src/docs/DocsShell.tsx`):**
  - **Desktop:** Two-column bound almanac spread inside `.game-folio-sheet`. Left column is a linen chapter index with section dividers, active bookmark ribbon, and quiet labels for chapters still being drafted (non-clickable so there are zero dead links). Right column is the parchment reading page with chapter header art, quick "On this page" section links, prose + interactive visualizations, and previous/next wooden page-turn navigation.
  - **Mobile (`390×844`):** Collapsible top chapter bar showing the active chapter title and index toggle, keeping the reading flow front and center without scrolling past a tall sidebar.

---

## 3. How Markdown Maps to Game-Style Components

All docs prose lives in `apps/web/content/docs/<slug>.md` with a simple YAML-lite frontmatter header:

```markdown
---
slug: start-here
title: Start here
eyebrow: Chapter 1 · First steps
summary: A 60-second tour of vaults, Farmhands, and on-chain limits.
readTime: 1 min read
art: docsChapterStart
ctaLabel: Open your farms
ctaHref: /
---
```

### Block & Inline Mapping

| Markdown construct | Game-style component / CSS class |
| --- | --- |
| Frontmatter `title`, `eyebrow`, `summary`, `art` | Illustrated parchment chapter header card (`.docs-chapter-hero`) with bespoke Pepe-farmer spot art and `TeX Gyre Bonum` heading |
| `## Heading` / `### Heading` | Serif display headings with deterministic anchor `id`s and stitched divider beneath `##` |
| Paragraphs | Calm 16–17px body text (`max-width: 64ch`, generous `1.62` leading) |
| `- item` / `1. item` | Styled lists with meadow-moss or wood-peg markers (`.docs-list`, `.docs-list-ordered`) |
| `**bold**`, `*italic*` | Deep ink emphasis |
| `` `inline code` `` | Warm linen monospace chip (`.docs-inline-code`) |
| Fenced code block (` ``` `) | Stitched ledger preformatted box with optional language tab (`.docs-code-block`) |
| GFM pipe table | Scrollable wooden-header ledger table (`.docs-table-wrap`) |
| `> blockquote` | Farmer's margin note card with pine vertical rail (`.docs-quote`) |
| `:::callout <tone> \| <title>` | Tactile callout plaque (`.docs-callout`) with icon and tone: `note` (pond), `rule` (on-chain pine shield), `warning` (amber honey), `soon` (linen ribbon) |
| `:::viz <id>` | Allowlisted interactive React + SVG visualization framed in a parchment specimen plate (`.docs-viz-plate`) |
| `---` | Dashed parchment stitch divider |

---

## 4. Safe Markdown Renderer Rules

Because zero third-party dependencies are allowed, `src/docs/markdown.ts` implements a focused, auditable, linear-time parser that outputs a typed AST (`DocBlock[]` and `InlineNode[]`). `src/docs/MarkdownBody.tsx` renders React elements directly from that AST.

### Security Invariants

1. **Zero raw HTML execution.** The renderer never uses `dangerouslySetInnerHTML`, `innerHTML`, or HTML string concatenation. Any raw HTML tag written in Markdown (such as `<script>`, `<img onerror=...>`, `<svg onload=...>`, `<iframe>`) is kept as plain text and escaped by React.
2. **Strict link protocol allowlist.** `sanitizeHref` trims control characters and whitespace, rejects protocol-relative URLs (`//...`), and allows only:
   - internal root paths starting with `/` (single slash),
   - relative paths starting with `./` or `../`,
   - fragment anchors starting with `#`,
   - `https://`, `http://`, and `mailto:`.
   All other schemes (`javascript:`, `data:`, `vbscript:`, `file:`, `blob:`, mixed-case or control-character obfuscated variants, HTML-entity-obfuscated schemes) are rejected and rendered as plain text with no `<a>` tag.
3. **Safe external links.** External `http://` and `https://` links always render with `target="_blank"` and `rel="noopener noreferrer"`.
4. **Allowlisted directives only.** `:::viz <id>` checks an explicit registry map. Unknown visualization IDs never resolve dynamically and render nothing. `:::callout <tone>` falls back strictly to `"note"` for unknown tones.
5. **Bounded linear parsing.** No catastrophic-backtracking regexes; inline scanning walks character indices left to right so hostile malformed Markdown cannot stall builds.
6. **Build-time parsing.** Server Components read and parse `content/docs/*.md` during `next build` static export. The browser receives pre-parsed structured content and never parses untrusted Markdown strings at runtime.
7. **Automated verification.** `src/docs/markdown.test.ts` tests every supported construct plus a hostile input suite (XSS tags, protocol smuggling, entity tricks, malformed syntax). `src/docs/content.test.ts` validates every Markdown file in `content/docs/`, checks frontmatter and viz IDs, and enforces the owner's copy rules (zero parentheses, zero em dashes, at most one subtle "AI" mention, zero hype claims).

---

## 5. Interactive Visualizations

All visualizations are built strictly with SVG, CSS, and React, using the app's exact ink-and-parchment palette, `prefers-reduced-motion` + `.reduce-motion` support, full keyboard navigation, and explicit **"Interactive illustration · Not live data"** plates.

### Built in Step 1

1. **`trade-journey` — One trade's journey** (embedded in `start-here`)
   - Animates a single example trade from Weathervane through five gates: **Signal** -> **Rules** -> **Model check** -> **Permit limits** -> **Price check** -> **Outcome**.
   - Visually separates the **Farmhand's own promise** (off-chain gates 1 to 3) from **Your vault's hard limits** (on-chain gates 4 to 5) with a hand-drawn wooden fence boundary.
   - Includes a scenario switcher (`Passing trade`, `Blocked by permit`, `Blocked by price check`), Play/Pause control, and clickable/focusable gate stations with a live plain-English inspector.
2. **`price-check` — The price check slider** (embedded in `hiring-a-farmhand` and planned `the-price-check`)
   - Interactive fill-price slider and spread preset toggle (`1.0%`, `1.5%`, `2.0%`) against an example Chainlink price.
   - Hand-inked SVG price gauge showing the Chainlink stake, dynamically sized spread band, minimum allowed floor, blocked zone, and quoted fill marker alongside the Price-Guard Scarecrow art.
   - Live pass/fail readout plus quick preset buttons, including a mispriced pool example illustrating the real Base Sepolia testnet guard behavior.

### Planned for Step 2

3. **`permit-card` — Interactive work permit** (`hiring-a-farmhand`)
   - A wax-sealed contract card where hovering or focusing each clause highlights exactly what the vault checks on-chain (pair, per-trade cap, total budget, rate window, expiry, and spread).
4. **`rate-window` — The 6-hour trade clock** (`hiring-a-farmhand`)
   - An illustrated 6-hour farm dial showing 4 trade slots filling up, resting once full, and resetting cleanly when the window rolls over.
5. **`range-orders` — Liquidity band explainer** (`range-orders`)
   - An interactive price line moving through a buy liquidity band below market price, showing partial fill percentage, fees accruing, and expiry returning unfilled funds to the vault.
6. **`results-vs-holding` — Vault vs just holding** (`journal-and-results`)
   - A calm illustrative comparison chart showing how on-chain vault results are compared against simply holding the starting balance, clearly marked as an illustration.

---

## 6. Generated Art Assets

New spot illustrations follow the established Frog Farm Pepe-farmer style (`#162e20` hand-inked contours, flat warm matte fills, subtle vintage print stippling, genuine alpha transparency, zero text):

- `public/art/docs-almanac-cover.webp` — Pepe farmer reading a linen-bound field almanac on a wooden bench, used on the `/docs` Field Guide cover.
- `public/art/docs-chapter-start.webp` — Open field notebook, brass compass, wooden signpost, and seedling sprout, used on `Start here`.
- `public/art/docs-chapter-permit.webp` — Pepe farmer stamping a parchment permit scroll with a crimson wax seal beside a wooden hourglass, used on `Hiring a Farmhand`.

All full-size raw renders stay outside the repository; only lightweight WebP exports are committed and logged in `apps/web/public/art/ASSETS.md`.
