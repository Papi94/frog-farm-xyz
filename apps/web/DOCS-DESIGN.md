# Frog Farm Docs Design

## 1. Concept

The Frog Farm docs live inside the same warm, illustrated visual world as the web app, using its existing colour tokens, hand-inked spot illustrations, and `TeX Gyre Bonum` headings, while keeping the language 100% plain and free of farm metaphors.

Core principles:

- **One plain vocabulary unified with the app:** Vault, Farmhand (defined once as an automated trading agent, then "the agent" or the agent's name), Permissions, Deposit, Withdraw funds, the price check, News Gate, Keep the same total, Revoke permissions, Activity, and Settings & networks.
- **No farm jargon:** Zero barn, field, crew, harvest, fence, almanac, work permit, work contract, Field Guide, Tool Shed, Stop-Work Gate, or Price Guard phrasing in docs copy or UI labels.
- **Short sentences, zero clutter:** One idea per line, scannable tables, callouts, and three focused interactive explainers.
- **Strict copy rules:** Zero parentheses and zero em dashes across all docs copy and UI labels. "AI" appears at most once across the entire guide, never bold or in headings/buttons. Honest about risk: "Farmhands can lose money. Your vault limits how much."
- **Easy to edit in Markdown:** All nine guides live in `apps/web/content/docs/*.md`, parsed at build time with zero third-party dependencies.

---

## 2. Information Architecture

Ten plain guides under `/docs` with static export (`output: "export"`, `trailingSlash: true`):

| Order | Group | Slug | Title | Embedded Viz |
| --- | --- | --- | --- | --- |
| 1 | How it works | `what-frog-farm-is` | What Frog Farm is | `trade-journey`, `roster-brief` |
| 2 | How it works | `your-vault` | Your vault | — |
| 3 | How it works | `bring-your-own-agent` | Bring your own agent | — |
| 4 | How it works | `the-agents` | The Farmhands | `roster-full` |
| 5 | How it works | `hiring-an-agent` | Permissions | `permission-card` |
| 6 | How it works | `safety-and-price-check` | Protections and the price check | `price-check` |
| 7 | How it works | `activity-and-results` | Activity and results | — |
| 8 | How it works | `adapters` | Add a new way to trade | — |
| 9 | Reference | `networks` | Networks and test funds | — |
| 10 | Reference | `faq` | FAQ | `terms-table` |

### Shared Data Sources

- `src/docs/roster.ts` (`DOCS_ROSTER`) is the single source of truth for **Weathervane**, **Trench Digger**, and **Blue Chip**.
- `src/docs/terms.ts` (`DOCS_TERMS`) is the single source of truth for the unified term table rendered in `FAQ`.

---

## 3. Interactive Visualizations

Three focused interactive explainers built strictly with React, SVG, and CSS, respecting `prefers-reduced-motion` and `.reduce-motion`, each labelled as an interactive illustration rather than live data:

1. **`trade-journey`** (`what-frog-farm-is`): Switch between Weathervane and Trench Digger and test Passing trade, Paused by News Gate, Blocked by permissions, and Blocked by price check.
2. **`permission-card`** (`hiring-an-agent`): Inspect every on-chain limit (token pair, per-trade cap, total budget, trades per 6-hour window, expiry, and the price check) plus an interactive toggle for **Keep the same total**.
3. **`price-check`** (`safety-and-price-check`): Draggable fill-price slider, 1.0% / 1.5% / 2.0% spread presets, neutral balance-scale emblem, and exact dollar distance from the minimum allowed fill.

---

## 4. Safe Zero-Dependency Markdown Renderer

`src/docs/markdown.ts` parses a safe Markdown subset into a typed AST at build time, and `src/docs/MarkdownBody.tsx` renders React nodes with zero `dangerouslySetInnerHTML`, strict URL protocol allowlisting, and allowlisted `:::viz` mounts. Automated tests in `src/docs/markdown.test.ts` and `src/docs/content.test.ts` verify XSS safety, zero parentheses/em dashes, zero farm metaphors, and single-source roster/terms integrity.
