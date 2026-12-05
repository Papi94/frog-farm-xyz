# Adopting the staged Frog Farm UI into apps/web

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.
>
> **Superseded: the app was later redesigned in a game style; blue Chip, the mainnet stock trader, was removed; hosted Farmhands are testnet-only.**

Source: `../staging-folder/frog-farm/apps/web` is a static, dependency-free clickable prototype. It has 16 hash routes, plain JS and CSS, and simulated data. Its own README lists the screen map. Run it with `node apps/web/server.mjs` from `../staging-folder/frog-farm`.

Target: the Next.js app in `repo/apps/web` (branch `feat/web-app`). It already has wagmi, viem, contract ABIs and the grant-encoding tests. Keep that wiring, and replace its look, layout and screen structure with the prototype's. Do not edit the staging folder.

## Keep from the prototype

- **Design tokens** from `styles.css` `:root`:
  - colours: ink/forest `#173b28`, muted `#687266`, paper `#f6f3e8`, surface `#fffdf5`, green `#6e8a4c`, wheat `#ebcf7b`, line `#cbd0bc`, danger `#9a4139`, pale `#edf1df`;
  - radius 8px and an 8px spacing unit;
  - display serif for h1–h3, Trebuchet body text, Courier mono for identifiers and eyebrows.
- **Layout shell:** header with the logo avatar, wordmark, chain pill and connect button. Sidebar groups are "Your farm" (Farm map, Vault detail, Farmhands, Activity), "Owner controls" (Permissions, Adapters, Withdraw, Settings) and "Field guide". At the bottom of the sidebar sits the "farmer keeps the keys" boundary card. Main content is a single column with eyebrow, h1 and lede, and the notice-board aside appears on the farm map.
- **Screens and copy tone:** landing hero ("Your farm. Your rules."), farm map with field cards over `farm-map` art and a Map/List toggle, vault detail tabs (Balances, Permissions, Farmhand, Activity), Farmhand catalogue, schema-driven configure form, the 3-step Parameters → Permissions → Review & sign flow, revoke preview, adapters, activity, withdraw, settings, interface states. Keep the style tile and screen index only when `NEXT_PUBLIC_SHOW_DESIGN_ROUTES=true`.
- **Artwork:** use the web-optimised WebP files in `../tools/ui-assets/` and put them in `apps/web/public/art/`:
  - `hero-farm.webp`, `farm-map.webp`: 1536×1024;
  - `farmhand-bluechip.webp`, `farmhand-hash.webp`: 640 px, with 128 px avatars;
  - `favicon.svg`.
  Copy `ASSETS.md` alongside, with its art briefs. The full-size PNG sources stay in the staging folder; do not commit them. Keep text out of images.
- **Font:** the prototype bundles URW Bookman Demi, which is AGPL-3 with a font exception. The exception only covers PostScript and PDF embedding. Use TeX Gyre Bonum Bold instead, which the owner approved on 2026-12-04. It is the GUST-licensed Bookman derivative, metric-compatible, and free to serve as a web font. Ready-made files are in `../tools/ui-assets/fonts/`: `texgyrebonum-bold.woff2` for display, `texgyrebonum-regular.woff2` if needed, and `GUST-FONT-LICENSE.txt`, which must ship next to the fonts. Fall back to Georgia. Do not ship the URW Bookman Demi OTF.

## Replace prototype assumptions with the real design (design.md on main)

- **Tokens and pairs:** the prototype uses a sample USDC/WETH pair. Use the configured tokens: USDC and Coinbase stock tokens such as NVDAc on Base, and tUSDC/tWBTC on the Hedera testnet demo. Token metadata comes from the chain config.
- **Identities:** the prototype uses placeholders such as `OWNER_DEMO` and `BASE_VAULT_DEMO_01`. Show real addresses, shortened with a copy button.
- **Farm map:** fields come from `VaultCreated` events for the connected owner. The map art has four field slots; use the list view beyond four, or when no wallet is connected.
- **Vault detail:**
  - live balances;
  - grants from `getGrant`, showing spent against budget, expiry and revoked state;
  - activity from `Executed`, `GrantCreated`, `GrantRevoked`, `TokenSet` and `OwnerCallExecuted` events;
  - backend decision audit later, behind a flag.
- **Permissions flow:**
  - Add a Token whitelist step. Per token it shows the Chainlink feed (prefilled from config), maximum spread (default 100 bps) and maximum feed age (default 25 h).
  - "Disable oracle check" lives under an Advanced disclosure. It requires an explicit confirmation checkbox and warns that swaps then have no price protection and that default Farmhands refuse the token.
  - Each grant has a rate limit: "Max executions" (default 4) per window (default 6 hours, with presets of 1 h, 6 h, 24 h and custom). Show it in the grant preview, and show executions remaining with the reset time from `executionsRemaining(grantId)` on vault detail and the farm map.
  - Setup is one `vault.multicall([setAdapter, setTokens, grant])` transaction.
  - The review step previews every call and field, including raw route hashes and the current oracle floor for one trade.
- **Adapters:**
  - Uniswap v3 uses a packed path.
  - Uniswap v4 uses an exact PoolKey. Show the hooks address, and warn on dynamic-fee hooks that only the oracle floor protects output.
  - KyberSwap stays pending review.
- **Withdraw:** `withdraw` by default. Under Advanced, an owner-call panel for `ownerExecute` with target, value and calldata, an `eth_call` simulation and the raw data shown.
- **Farmhands:**
  - Blue Chip is the Stock Trader on Base.
  - Hash is the Hedera Farmhand; show it as a testnet demo, no longer only a concept.
  - Custom portraits stay cosmetic only.
- **Feature flags:** `NEXT_PUBLIC_FEATURE_AGENT_PROPOSALS=false` renders nothing yet.
- **Demo mode:** keep the prototype's sample data as a fixture behind `NEXT_PUBLIC_DEMO_MODE=true`, so the app can be shown without a wallet. Label it clearly as demo data, as the prototype's "STATIC DEMO" badge does.

## Verification

`pnpm lint`, `pnpm test` and `pnpm build`. Take headless screenshots at 1440 and 390 widths of the landing page, farm map, vault detail and permissions screens, using a standalone Playwright browser rather than the shared MCP browser. Compare them with the prototype at the same routes.

## Later assets

Generate additional artwork through Paseo with `codex/gpt-6.2-sol`, using the art direction and prompt briefs in `ASSETS.md`. Keep new assets text-free and save the full-size sources outside the repo.

## v0.2 update (owner, 2026-12-04 02:34)

The owner delivered `Frog-Farm-UI-v0.2.zip`. It is extracted unchanged to `../staging-folder/ui-v0.2/frog-farm`, and v0.1 remains in `../staging-folder/frog-farm`. v0.2 only adds to v0.1; the four main illustrations are byte-identical. Adopt v0.2 as the reference:

- **Component system:** `apps/web/COMPONENTS.md`, `js/components.js` and `components.css`, loaded last. Port these helpers as React components and use them across the app:
  - avatar, Farmhand passport (identity kept separate from the strategy version), chain label, status (text plus shape plus colour), token chip, directional token pair, budget/spend meter (exact amounts, clamped fill), receipt (used for every transaction preview), authority card, empty state with spot art, labelled native field, switch, section;
  - the ⌘K/Ctrl+K screen search;
  - the `/#/components` workshop, only behind `NEXT_PUBLIC_SHOW_DESIGN_ROUTES`.
- **Tokens:** `design-tokens.json` uses the `pf-` prefix:
  - colours: forest `#173b28`, paper `#f6f3e8`, card `#fffdf5`, leaf `#6e8a4c`, wheat `#ebcf7b`, clay `#a15b43`, rule `#c7cfbb`, soft `#e9eedf`, muted `#5f7152`;
  - shadow, radius 8px, 150ms motion with its easing, and a 4–48px spacing scale.
  These supersede the v0.1 colour list where they differ (rule, muted).
- **Icons:** `tools/ui-assets/icons/frog-farm.svg` is a sprite of 14 custom symbols on a 24px grid. Use it instead of generic icon libraries.
- **New art:** `tools/ui-assets/field-rest.webp` for empty and waiting states, and `tools/ui-assets/permission-gate.webp` for permission and boundary components. Both are 640px with real transparency. Keep the alpha channel; do not matte them.
- **Real-data mapping still applies:**
  - Token chips and pairs must take real token metadata, not USDC/WETH only.
  - Budget meters show the grant's `spent` against `totalBudget`. Add an executions meter for the rate limit.
  - Receipts render every call in the multicall preview and the owner-call preview.
- Font: keep TeX Gyre Bonum, not the bundled Bookman.

## Owner layout feedback (2026-12-04 03:10), applies to the landing page and shell

Check every item at 1440×900 and 1512×982 (normal MacBook viewports) with headless screenshots before and after.

- **Hero:** compress the landing layout so the hero banner (`hero-farm`) fills the whole hero area and more of the illustration is visible. Avoid a narrow cropped card with large empty margins. Let the art span the hero, sizing the text column to fit, and keep the headline readable over or beside it.
- **Below the fold:** the section under the hero (Base first / Hedera, Farmhands, how it works) should be visible on a MacBook screen without heavy scrolling. Reduce vertical gaps and padding, and keep sections tighter.
- **Header:** the navigation buttons ("How it works", "Farmhands", "Connect wallet") are too small and plain. Make them larger, with clear button or pill styling, a visible hover state and adequate hit area, consistent with the `pf-` tokens.
- **Logo avatar:** the circular Pepe logo top left cuts off his hat. Show the whole hat by adjusting object-position or scale, or by using a looser crop with padding inside the frame.
- **Overall scale:** make the type, controls and logo slightly bigger, a step up from the prototype's sizes.
