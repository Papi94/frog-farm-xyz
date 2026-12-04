# Frog Farm — Game World & UI Concept

Frog Farm is a self-custodial DeFi smart vault wrapped in a warm, hand-illustrated storybook farm world. The goal is simple: make managing real on-chain money feel as calm, legible, and tactile as the first five minutes of a lovingly crafted indie game — **never** like an admin dashboard, a developer form, or an intimidating wall of hex.

Every number, token, address, rate limit, and safety check on screen is **real live chain data**. There is no demo data, no mock balances, and no invented farm names.

---

## 1. The World & Its Metaphors

Every piece of the farm world maps 1:1 to a real, on-chain contract concept. Game language makes the world inviting; exact on-chain values sit right beside every metaphor so safety is never hidden or softened.

| Game metaphor | Real on-chain concept | Exact data always visible |
| --- | --- | --- |
| **The Homestead (Home)** | Connected owner's vaults on the active network (`VaultCreated` factory logs + verified watched vaults) | Active network name & chain ID, live count of vaults, exact Chainlink USD estimate (or raw token balances) |
| **A Farm Plot** | One `FrogVault` contract owned by the connected wallet | Honest identifier: user's chosen browser label or `Vault 0x1234…abcd` (never invented names), live status (`Working`, `Resting`, `Unassigned`, `Paused`, `Revoked`, `Expired`), live balance |
| **Plant a Farm** | `FrogVaultFactory.createVault(owner)` | Exact factory address, owner wallet address, chain ID, and transaction confirmation receipt |
| **The Barn (Vault Chest)** | Token balances held inside the `FrogVault` (`balanceOf`, `withdraw`, `ownerExecute`) | Exact per-token balances (grouped decimals), Chainlink USD estimates where fresh, exact recipient & raw amount on withdrawal |
| **Seed Packets** | Whitelisted ERC-20 tokens on the vault (`TokenSet` / `setTokens`) | Token symbol, contract address, Chainlink USD feed, max spread (`100 bps` = `1.00%`), max feed age (`25 h`) |
| **Farmhands** | Scoped operator signers running versioned strategy templates (Blue Chip on Base / Base Sepolia, Hopper on Hedera testnet, or a custom operator address). Some Farmhands are AI-driven, some are simple rule-based bots, and owners can bring their own agent. | Farmhand name, strategy template & version, exact operator `0x…` address (never baked into art) |
| **Work Contract (Wax-Sealed Scroll)** | On-chain `Grant` created via `vault.multicall([setAdapter, setTokens, grant])` | Exact plain-language permit sentence (from `permit.ts`), token pair, per-trade cap, total budget, rate limit (`4 trades / 6 h`), exact UTC expiry |
| **Farmhand Energy / Daylight** | Rate-limit window (`maxExecutionsPerWindow`, `windowSeconds`, `executionsRemaining(grantId)`) | Exact remaining executions (`3 of 4 trades left`), exact window reset time in UTC & relative time |
| **The Price-Guard Scarecrow** | Chainlink price floor (`PriceFloor` + L2 sequencer uptime feed + per-token `maxSpreadBps`) | Exact combined allowed spread (`2.00% below Chainlink`), active/unprotected state; disabling the oracle stays hidden under Advanced with an explicit confirmation |
| **The Wooden Fence & Gate** | On-chain owner authority boundary (only owner can withdraw, enable adapters, whitelist tokens, grant, revoke, or run `ownerExecute`) | Exact separation between owner-only functions and operator-only `execute` |
| **The Farm Ledger (Journal)** | On-chain vault events (`Executed`, `GrantCreated`, `GrantRateLimitSet`, `GrantRevoked`, `TokenSet`, `AdapterSet`, `Withdrawn`, `OwnerCallExecuted`) + verified EIP-712 Farmhand reports (when enabled) | Exact block numbers, tx hashes, on-chain amounts; reports clearly labelled as signed Farmhand claims |
| **The Tool Shed** | Typed adapters (`UniswapV3Adapter`, `UniswapV4Adapter`, `OracleSwapAdapter`), route encodings, revoke-by-ID, and display settings | Exact adapter addresses, route hashes, PoolKey/hook warnings |

---

## 2. Core Loop & Screen Map

Every screen emphasizes **one obvious primary action** matching where the player is in the loop:

```
1. Pick up your keys (Connect)
        ↓
2. Plant your first farm (Create vault via factory)
        ↓
3. Stock the barn (Deposit tokens to your vault address)
        ↓
4. Hire a Farmhand (Pick Careful / Standard / Busy → Adjust → Read fine print → Sign)
        ↓
5. Watch them work (Farm plots animate, ledger logs on-chain swaps & energy resets)
        ↓
6. Take a break, fire them, or harvest (Pause / Revoke grant, or Withdraw to wallet)
```

### Guided Quest Signpost (First-Time Experience)

Instead of a multi-step modal wizard full of fields, an empty or newly connected farm displays a friendly wooden **Farm Journey** quest signpost right inside the meadow:

1. **Pick up your keys** — Connect an injected wallet.
2. **Plant your first farm** — Deploy your own vault contract on a live testnet (or switch networks if the current network isn't deployed yet).
3. **Stock the barn** — Copy your vault address or send tokens into your barn.
4. **Hire a Farmhand** — Seal your first bounded work contract.

Once a step completes on-chain, its wooden peg checks off automatically and the next step takes the spotlight.

### Tone & Voice: Delegating Safely, Not AI Hype

- **Farmhands are agents that work your farm for you.** They trade strictly inside the on-chain permit you sign. Some are AI-driven, some are simple rule-based bots, and you can bring your own.
- **Subtle, natural clarity on the home screen.** One calm, factual line on the Farm Home explains that Farmhands are automated trading agents (some AI-driven, some rule-based, or your own) working inside your vault's limits.
- **Zero hype language anywhere.** No "AI-powered" badges, no sparkles, no "autonomous AI" headlines, no buzzword buttons. Across the app, refer to them simply as **Farmhands** or **agents**, mentioning AI only where factually relevant (such as describing what drives a specific Farmhand's decisions).

### Layered Detail for Every Signature (Safety Without Jargon)

1. **Simple Contract Card** — Plain English sentence ("Hire Blue Chip to trade USDC ↔ NVDAc: up to 100 USDC a trade, 500 USDC total, 4 trades every 6 hours, for 30 days") with safe presets (**Careful** / **Standard** / **Busy**). Presets never unlock unsafe options or disable the Price-Guard Scarecrow.
2. **Adjust** — Friendly controls for per-trade cap, total budget, energy rate window, expiry, and spread.
3. **Read the fine print** — One click away before every signature: exact decoded calls, raw route hashes, live `eth_call` simulation + oracle floor reading, and copyable calldata.
4. **Advanced** — Adapters, routes, custom feeds, and the oracle opt-out: collapsed by default with explicit confirmation checkboxes.

### Screen Map (Preserving Every Existing Route)

| Route | In-World Place | Primary Purpose |
| --- | --- | --- |
| `/` and `/farm` | **My Farm (Home)** | Illustrated farmstead world, live plots (or empty clearing + Quest Signpost + Plant your first farm), Price-Guard Scarecrow, quick plot inspector |
| `/connect` | **The Farm Gate (Keys)** | Connect injected wallet & pick active network (also accessible directly from the HUD keyring dialog) |
| `/deploy` | **Planting Plot** | Plant a new vault via `createVault(owner)` or verify & adopt an existing factory-created vault |
| `/vault` | **The Barn** | Vault token seed packets, balances, deposit address, active contracts, Farmhand status, and activity |
| `/farmhands` & `/configure` | **Farmhand Barracks** | Meet Blue Chip & Hopper, inspect strategy templates/versions, set off-chain working instructions |
| `/permissions` | **Contract Desk** | Seal a bounded work permit (Presets → Adjust → Read fine print → Sign `multicall`) |
| `/revoke` | **Stop-Work Gate** | Revoke active grants or look up older grants by ID |
| `/withdraw` | **Harvest Crate** | Withdraw tokens back to owner wallet; `ownerExecute` tucked under Advanced |
| `/activity` | **The Farm Ledger** | On-chain event log + verified signed Farmhand claims |
| `/adapters` & `/settings` | **The Tool Shed** | Adapter switches, display preferences (compact, reduced motion), and chain status |

---

## 3. Game Shell HUD & Navigation

No SaaS sidebar. No accounting KPI ribbon. No marketing footer. The entire viewport is the game frame:

### Top HUD (Floating Carved Wood & Parchment Plaques)
- **Top-Left — Farm Crest:** Round illustrated Pepe emblem + "Frog Farm" serif wordmark (returns to `/`).
- **Top-Center (optional contextual pill):** Compact **Journey / Homestead Pill** showing either the active quest step (e.g., `Quest 1/4 · Connect wallet`) or live homestead summary (`2 Farms · $1,240.00`) when vaults exist.
- **Top-Right — Controls Cluster:**
  1. **World Signpost (Network Switcher):** Tactile wooden selector showing live testnets (`Base Sepolia`, `Hedera testnet`) and clearly tagging undeployed networks (`Not deployed yet`).
  2. **Keyring (Wallet Button):** Chunky brass-accented button (`Connect` when disconnected; owner badge `0x1234…abcd` when connected, opening the owner keyring & boundary dialog).
  3. **Farm Compass (`⌘K`):** Compact round brass compass button that opens the keyboard-accessible screen jump modal (`Cmd/Ctrl + K`).

### Bottom Dock (Walking Around the Farm)
A chunky carved-wood & parchment dock anchored along the bottom of the game frame (floating pill dock on desktop, full-width ergonomic tab bar on mobile `≤ 640px`):
1. **My Farm** (`/`) — Homestead & plots
2. **Barn** (`/vault`) — Vault chest & harvest
3. **Crew** (`/farmhands`) — Farmhands & portraits
4. **Contracts** (`/permissions`) — Wax-sealed work permits
5. **Ledger** (`/activity`) — Farm journal
6. **Shed** (compact popover / `/adapters`, `/withdraw`, `/revoke`, `/settings`) — Owner tools, harvest shortcut, and preferences

### Accessibility Invariants
- First `Tab` always lands on the `Skip to content` link, jumping focus directly to `<main id="main" tabIndex={-1}>`.
- `⌘K` / `Ctrl+K` opens the Farm Compass modal from anywhere, traps focus cleanly, and restores focus on `Escape`.
- Arrow keys navigate plots on the farm map; `aria-pressed`, `aria-current="page"`, and polite `aria-live` status regions remain intact.
- Contrast exceeds WCAG AA (≥ 4.5:1 for body text, ≥ 3:1 for large display & UI borders).

---

## 4. Type, Colour & Motion System

### Colour Palette (Derived Directly from the Storybook Ink Art)
| Role | Token | Hex | Usage |
| --- | --- | --- | --- |
| Deep Ink | `--ff-ink` | `#162e20` | Primary text, crisp 2px ink outlines, tactile button lips |
| Pine Canopy | `--ff-pine` | `#1f4a32` | Primary confirm buttons, active badges, deep HUD headers |
| Meadow Moss | `--ff-moss` | `#5d8242` | Healthy status, active crop growth, positive focus accents |
| Warm Parchment | `--ff-parchment` | `#fbf5e6` | Scrolls, dialogue panels, quest cards, ledger pages |
| Aged Linen | `--ff-linen` | `#f0e4c8` | Recessed panels, plot signs, secondary paper |
| Honey Wood | `--ff-wood` | `#c88d40` | Carved HUD dock, wooden signpost trims, fence bevels |
| Dark Timber | `--ff-timber` | `#6e421b` | Wood shadows, bottom lips of wooden frames |
| Harvest Gold | `--ff-gold` | `#f0c85e` | Primary CTA buttons ("Plant your first farm", "Connect") |
| Barn Rust / Wax | `--ff-wax` | `#ad4132` | Wax seals, revoke/fire controls, danger warnings |
| Slate Pond | `--ff-pond` | `#466c85` | Info states, rate-limit energy meters, testnet tags |
| Muted Sage Ink | `--ff-sage-ink` | `#475c42` | Secondary helper copy (5.9:1 on parchment) |

### Typography
- **Display & Wooden Signs:** `'TeX Gyre Bonum', Georgia, serif` (bold 700, tight `-0.03em` tracking, warm storybook weight).
- **Plain-Language UI Body:** `'Avenir Next', 'Segoe UI', 'Trebuchet MS', system-ui, sans-serif` (16–17px base, open leading `1.5`, friendly and calm).
- **Exact Numbers & Fine Print:** `ui-monospace, 'SFMono-Regular', Menlo, 'Courier New', monospace` with `font-variant-numeric: tabular-nums`.

### Tactile Surfaces & Purposeful Motion
- **Chunky Tactile Buttons:** `2px solid var(--ff-ink)` outline, subtle inner top highlight (`inset 0 2px 0 rgba(255,250,235,0.45)`), solid `0 4px 0` bottom edge. Hover lifts `-1px`; active presses down `+3px` collapsing the shadow lip.
- **Gentle World Life:** Subtle idle float on active Farmhand sprites (`3.2s` ease-in-out) and gentle hover lift on farm plots. Confirmations land with a crisp wax-stamp pop (`240ms`).
- **Reduced Motion & Sound-Free:** Every transition, transform, and animation is disabled cleanly under `@media (prefers-reduced-motion: reduce)` and the `.reduce-motion` user preference. Zero sound effects.

---

## 5. Art Asset List

All artwork uses one unified style: **hand-inked `#162e20` contours, flat warm matte storybook fills, subtle vintage print stippling, classic calm Pepe frog identity (single clean hats only), zero baked-in UI or text**, exported as WebP and recorded in `public/art/ASSETS.md`.

### Generated in Phase 1 (Hero Vertical Slice)
1. **`farm-world-bg.webp`** — Full-bleed illustrated countryside homestead backdrop (sunny sky band for HUD, distant hills, red Vault Barn & silo, frog pond, coherent two-rail wooden fence, wide sunlit meadow clearing for live plots).
2. **`farmer-welcome.webp`** — Classic Pepe Frog Farmer cutout (single clean woven straw hat, red plaid shirt, blue denim overalls, spade & seedling) greeting the player at the empty clearing (replaces the old double-hat hero).
3. **`price-scarecrow.webp`** — Friendly Price-Guard Scarecrow cutout (single straw hat, warm stitched smile, brass lantern, tiny perched frog) representing the Chainlink price-floor guardian.

### Existing Reusable Assets (Already in `public/art/`)
- `farmhand-bluechip.webp` / `farmhand-bluechip-128.webp` — Blue Chip portrait & avatar
- `farmhand-hash.webp` / `farmhand-hash-128.webp` — Hopper portrait & avatar
- `blue-chip-at-work.webp` / `hash-at-work.webp` — Active Farmhand plot sprites
- `resting-farmhand.webp` — Rate-limited resting Farmhand sprite
- `seed-satchel.webp` — Unassigned plot / planting satchel & trowel
- `permission-gate.webp` — Paused / revoked wooden gate
- `field-rest.webp` — Resting / expired field illustration
- `custom-agent-farmhand.webp` — Custom operator mechanic Pepe

### Planned for Phase 2 (Remaining Screens)
- **`farm-world-mobile.webp`** — Tall portrait homestead scene tailored for `390×844` mobile viewports.
- **`vault-barn-chest.webp`** — Chunky wooden barn/treasure chest illustration for the Barn (`/vault`) & Harvest (`/withdraw`) screens.
- **`contract-scroll-seal.webp`** — Rolled parchment contract with crimson wax seal for the Contract Desk (`/permissions`).
- **`farmhand-fired-wave.webp`** — Friendly waving/packing-up Pepe sprite for revoked permits (`/revoke`).
- **`seed-packets-set`** — Matching illustrated paper seed-packet badges for USDC, ETH, stock tokens, and test tokens.
- **`plot-states`** — Dedicated empty staked soil patch, sprouting young plot, and lush active crop bed overlays.

---

## 9. Plain-language glossary (clarity rule)

**Rule:** Plain word leads; farm word is flavour. Someone who has never used DeFi or played Frog Farm must understand what every button, tab, and place does from its label alone—without decoding a metaphor. Keep the charm in the artwork, tactile wooden framing, gentle motion, and friendly tone.

| Plain meaning (leads labels & CTAs) | In-world flavour (art & subtle subtitle) | One-line explanation shown in UI |
| --- | --- | --- |
| **Farms** *(Your vaults)* | Meadow / Homestead | Your farm is your own vault (a smart contract only you control). |
| **Vault** *(Your funds)* | The Barn (chest & barn art) | Your vault holds the tokens your Farmhands may trade. Only you can withdraw. |
| **Create vault** | Plant a farm | Creates your own personal FrogVault smart contract on-chain. |
| **Deposit** *(Deposit funds)* | Stock the barn | Transfer tokens into your vault contract; only your wallet can withdraw. |
| **Withdraw** *(Withdraw funds)* | Harvest to wallet | Move tokens out of your vault back to your wallet. Owner-only. |
| **Farmhands** *(Trading agents)* | The Crew (Hopper, Blue Chip, custom) | Automated trading agents that trade inside your vault’s on-chain limits. |
| **Permissions** *(Trading limits)* | Work permits / Contract desk | Per-trade caps, total budgets, rate limits (4 trades / 6 h), and expiry enforced on-chain. |
| **Revoke** *(Revoke permissions)* | Stop-Work Gate / Fire Farmhand | Permanently revokes a permission on-chain; stops future trades immediately. Cannot be undone; you can hire again later. |
| **Activity** *(Trade history)* | Farm Ledger | Verified on-chain trades, deposits, withdrawals, permission changes, and owner calls. |
| **Settings & tools** | Tool Shed | Swap adapters, network status, display preferences, withdraw, and revoke tools. |
| **Price Guard** *(Chainlink price floor)* | Price-Guard Scarecrow | Checks Chainlink USD feeds on-chain and blocks fills below your allowed spread. |

**Journey strip (plain verbs first):**
1. **Connect wallet**
2. **Create vault** *(plant your farm)*
3. **Deposit funds**
4. **Hire a Farmhand**
