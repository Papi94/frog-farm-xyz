# Design review — PR #113 (Onboarding) & Live Vault Pages (PR #104)

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.

**Reviewed:** 2026-12-05 (Design Owner pass — review only, no code changes made)  
**Scope:**
1. **PR #113** (`fix/onboarding-flow`, head `a795308`): all 26 screenshots in `<tmp>/onboarding-screenshots/` (`s1`–`s5` at `1440px` and `390px`, including the `"Add an agent"` choice dialog) plus component/CSS diff review against `game.css` and `ui.tsx`.
2. **Live Vault Pages (PR #104)** on `https://frogfarm.xyz`:
   - **Hedera testnet (`296`):** `0x0e68d916d13aca69f8138c1f234716a6a8a5f74a`
   - **Base Sepolia (`84532`):** `0xdaef0be67d14959824d99ed4dc8b51fabd58dfac`
   - All 5 tabs (`overview`, `balances`, `protections`, `permissions`, `activity`) captured at `1440px` and `390px` in a local screenshots folder (not published) (21 PNGs + DOM audit in `audit-report.json`).

---

## Executive Summary & Scorecard

Both PRs move the product in the right direction: PR #113's state-driven home CTAs and `FINAL-WORDING.md` updates make the happy path much clearer, and PR #104's `Protections` tab and plain-English vault summary sentences read well. However, visual inspection uncovered **12 Must-Fix defects** and **8 Polish items** that break our core visual rules (**one gold button per screen**, **zero pill/badge soup**, **consistent `.game-btn` / `game.css` tokens**, and **clean `390px` mobile layouts**).

| Surface | Gold Buttons Seen (Target: 1) | Bordered Pills Seen | Mobile `390px` Issues | Verdict |
| --- | :---: | :---: | --- | --- |
| PR #113 Home (`s1`–`s4`) | 1–2 (`Connect` header + hero) | 7–10 | Broken link contrast over dark pine/pond; 2-row wrapped connected HUD | **Must-fix before merge** |
| PR #113 Agents / Templates / Farmhands (`s2`) | **3–5 gold controls at once** | 8–14 | `NoVaultGuard` above subnav; 4–5 gold buttons stacked | **Must-fix before merge** |
| PR #113 Modals (`TestFunds`, `PlantFarm`, `Add an agent`) | 1 (wrong CTA when `0 HBAR`) | 4–5 | `Try again` clipped under sticky footer; blue `:focus` ring; jagged choice buttons | **Must-fix before merge** |
| Live Vault Overview (Hedera & Base) | **2–3** (`Connect` + `Deposit` + `Withdraw`) | **55–59** | 1,450 px before tabs; wrapped 2-row tabs; raw `0x` overflow in `Contract details` | **Must-fix** |
| Live Vault Balances (Hedera & Base) | **3–4** (two gold `Deposit` buttons!) | 14–25 | `USD ESTIMATE` clipped; `TEST WRAPPED BITCOIN` collides with balance; `Allowed tokens` cut off | **Must-fix** |
| Live Vault Permissions (Hedera & Base) | **3** (`Connect` + `Deposit` + `Add an agent`) | 18–26 | Wrapped tabs; legacy `.btn-danger` clash; red active `PermitStamp`; 55 expanded table rows | **Must-fix** |
| Live Vault Protections (Hedera & Base) | 2 (`Connect` + `Deposit`) | 34–37 | Wrapped 2-row tabs; clean cards otherwise | **Polish (fix tabs)** |
| Live Vault Activity (Hedera & Base) | 2 (`Connect` + `Deposit`) | **33–51** (4 per row) | Wrapped 2-row tabs; heavy pill clutter on every row | **Must-fix (de-pill + tabs)** |

> **Cross-PR note:** On live `frogfarm.xyz`, the header pill still shows `Your keys · Your vault` and the page footer still shows `Only your wallet can withdraw, change limits or stop an agent.` — both are already fixed in PR #113 (`AppShell.tsx:397`, `ui.tsx:550`), so they are not re-counted as PR #104 bugs.

---

## Part A — PR #113 (`fix/onboarding-flow`) Ranked Findings

### Must-Fix (PR #113)

#### A1. [MUST-FIX] 3–5 competing gold elements + inverted `NoVaultGuard` placement on `/agents`, `/agents/templates`, and `/farmhands`
- **Screenshots:** `<tmp>/onboarding-screenshots/s2-novault-agents-1440.png`, `s2-novault-agents-390.png`, `s2-novault-templates-1440.png`, `s2-novault-templates-390.png`, `s2-novault-farmhands-1440.png`, `s2-novault-pair-1440.png`
- **Files:**
  - `apps/web/src/screens/AgentsHubScreen.tsx:52,140`
  - `apps/web/src/screens/AgentTemplatesScreen.tsx:66`
  - `apps/web/src/components/byo/ByoPanel.tsx:157,184`
  - `apps/web/src/styles/byo-home.css:331` (`.ff-agents-subnav-link.is-active`)
  - `apps/web/src/screens/FarmhandsScreen.tsx:458,506-535`
- **What's off:**
  1. On `/agents` (`s2-novault-agents-1440.png`), **five** gold elements fight for attention simultaneously: `+ Create your vault` (`NoVaultGuard`), `Overview` (active sub-nav tab), `Set up your agent` (header CTA), `Claude Code` (active host toggle), and `Copy prompt` (`ByoPanel`). `/agents/templates` has the exact same 5-gold pileup (`+ Create your vault`, `Set up`, `SKILL.md`, `Claude Code`, `Copy prompt`).
  2. `<NoVaultGuard mode="notice">` renders **above** `<AgentsSubnav>` on `/agents` and `/agents/templates`, pushing the section navigation mid-page, whereas `/agents/pair` (`s2-novault-pair-1440.png`) renders `<NoVaultGuard>` **below** `<AgentsSubnav>`. Sibling tabs jump vertically when switching.
  3. On `/farmhands` (`s2-novault-farmhands-1440.png`), when `noVault` is true, the bottom `"No vault selected on Hedera testnet"` section renders a large empty beige portrait square (`No vault selected`) and **two identical `"Create your vault"` buttons** stacked 120 px apart — even though the main CTA above already reads `+ Create a vault to hire Trench Digger`.
- **Exact fix:**
  1. Move `<NoVaultGuard mode="notice">` **below** `<AgentsSubnav>` inside `AgentsHubScreen.tsx` and `AgentTemplatesScreen.tsx` so sub-nav position is identical across all 4 tabs.
  2. In `apps/web/src/styles/byo-home.css:331`, restyle `.ff-agents-subnav-link.is-active` from solid gold (`background: var(--ff-gold)`) to the folder-tab token pattern used in `game.css:2109`:
     ```css
     .ff-agents-subnav-link.is-active {
       background: var(--ff-parchment);
       border-color: var(--ff-ink);
       color: var(--ff-ink);
       box-shadow: inset 0 3px 0 var(--ff-gold);
     }
     ```
  3. In `ByoPanel.tsx:157`, change active host tab (`Claude Code` / `OpenCode` / `Other`) from `game-btn-gold` to a dark pine selected toggle (`background: var(--ff-pine); color: var(--ff-parchment); border-color: var(--ff-ink);`, matching the `Map | List` segmented control on Home), never gold.
  4. Downgrade `AgentsHubScreen.tsx:52` (`Set up your agent`), `AgentTemplatesScreen.tsx:66` (`SKILL.md` — an external doc link, never a primary gold CTA), and `ByoPanel.tsx:184` (`Copy prompt` when a vault-first guard or Hire CTA is already gold on the page) to `game-btn game-btn-wood`.
  5. In `FarmhandsScreen.tsx:491-550`, hide the redundant `"No vault selected"` empty card (with the blank beige square and duplicate `Create your vault` buttons) when `noVault` is true; keep only the single gold `+ Create a vault to hire Trench Digger` button above.

#### A2. [MUST-FIX] `"How your vault protects you →"` is illegible over the pond (`1440px`) and invisible on dark pine (`390px` / `s4`)
- **Screenshots:** `<tmp>/onboarding-screenshots/s3-emptyvault-home-1440.png`, `s3-emptyvault-home-390.png`, `s4-running-home-1440.png`, `s4-running-home-390.png`
- **Files:** `apps/web/src/screens/FarmMapScreen.tsx:297` (`.meadow-guardian-bar`), `apps/web/src/styles/byo-home.css:129-174` (`.ff-trust-strip--compact`)
- **What's off:** When vaults exist on Home, `<TrustStrip compact />` sits directly on the world backdrop inside `.meadow-guardian-bar` (outside any parchment card). Its `.text-link` (`"How your vault protects you →"`) uses dark `var(--ff-ink)` text with no backdrop: on `s3-emptyvault-home-1440.png` it runs across the dark pond lilies (barely readable), and on `s3-emptyvault-home-390.png`, `s4-running-home-1440.png`, and `s4-running-home-390.png` it sits directly on `#214530` dark forest green and completely vanishes.
- **Exact fix:** In `apps/web/src/styles/byo-home.css`, add a dedicated surface or light-on-dark override for `.meadow-guardian-bar`:
  - **Preferred:** Give `.meadow-guardian-bar` a subtle parchment bar (`background: rgba(251, 245, 230, 0.94); border: 2px solid var(--ff-ink); border-radius: 16px; padding: 10px 16px; box-shadow: 0 4px 0 var(--ff-ink);`) and remove `.ff-trust-strip--compact`'s `border-top` & `margin-top` inside `.meadow-guardian-bar`.
  - **Alternative (if kept open on the backdrop):** Set `.meadow-guardian-bar .ff-trust-strip--compact { border-top-color: rgba(251, 245, 230, 0.28); }` and `.meadow-guardian-bar .text-link { color: var(--ff-parchment); text-decoration-color: var(--ff-gold); }`.

#### A3. [MUST-FIX] `TestFundsModal` clips `"Try again"` in half at `390px`, shows browser blue focus ring, and highlights `"Next: create your vault"` gold with `0 HBAR`
- **Screenshots:** `<tmp>/onboarding-screenshots/s2-novault-testfunds-dialog-1440.png`, `s2-novault-testfunds-dialog-390.png`
- **Files:** `apps/web/src/components/ui.tsx:634`, `apps/web/src/components/TestFundsModal.tsx`, `apps/web/src/styles/game.css:1456,1935`
- **What's off:**
  1. At `390px` (`s2-novault-testfunds-dialog-390.png`), the 3 stacked full-width buttons in `.modal-footer` (`Next: create your vault`, `Not now`, `Check balances again`) eat ~185 px of height, causing `.modal-body` to slice the `"Try again"` button vertically in half and completely hide `"Complete the quick check below to send test funds."`.
  2. `<section className="modal" role="dialog" tabIndex={-1}>` (`ui.tsx:634`) displays the browser's default bright blue focus rectangle around the entire modal border on open (visible in both `1440px` and `390px`).
  3. While the wallet still has `0 HBAR` and the drip says `Unavailable`, `"Next: create your vault"` is bright gold (`game-btn-gold`), sending the user directly into a disabled create button.
- **Exact fix:**
  1. In `apps/web/src/styles/game.css:1456`, add `.modal:focus { outline: none; }` (interactive children inside still keep `:focus-visible` rings).
  2. In `game.css:1935` (`@media (max-width: 640px)`), lay out `.modal-footer` with the primary CTA full-width on top and secondary actions (`Not now`, `Check balances again`) side-by-side (`display: grid; grid-template-columns: 1fr 1fr; gap: 8px; padding: 12px 16px;` with `.game-btn-gold { grid-column: 1 / -1; }`), reclaiming ~65 px so the faucet card never clips at `390px`.
  3. In `TestFundsModal.tsx`, render `"Next: create your vault"` as `game-btn-wood` while `!hasNativeGas` (or `dripUnavailable`), upgrading it to `game-btn-gold` once gas is present or a drip succeeds.

#### A4. [MUST-FIX] `"Add an agent"` choice dialog (`OnboardingChoiceDialog`) has uneven button widths and misaligned floating descriptions
- **Screenshots:** `<tmp>/onboarding-screenshots/s5-funded-choice-1440.png`, `s5-funded-choice-390.png`
- **File:** `apps/web/src/components/OnboardingActions.tsx:21-41`
- **What's off:** Each choice renders `<div className="actions">` with an auto-sized `.game-btn-wood` next to `<span className="small muted">`. At `1440px`, `Hire a Farmhand` is ~35 px narrower than `Bring your own agent`, producing jagged edges and misaligned description starts. At `390px`, the two short buttons sit left-aligned with muted text dangling below each button instead of tapping as cohesive choice cards.
- **Exact fix:** Replace the inline button+span rows in `OnboardingChoiceDialog` with full-width tactile option tiles matching the game's parchment card tokens:
  ```tsx
  <Link key={choice.id} href={choice.href} className="ff-choice-tile" data-onboarding-choice-option={choice.id}>
    <span className="ff-choice-icon"><Icon name={ICONS[choice.id] ?? "arrow"} /></span>
    <span className="ff-choice-copy">
      <strong>{choice.label}</strong>
      <span className="small muted">{choice.detail}</span>
    </span>
    <Icon name="arrow" />
  </Link>
  ```
  Style `.ff-choice-tile` in `game.css` with `display: grid; grid-template-columns: 36px 1fr auto; align-items: center; gap: 12px; width: 100%; padding: 14px 16px; background: linear-gradient(180deg, #fffdf6 0%, var(--ff-parchment) 100%); border: 2px solid var(--ff-ink); border-radius: 14px; box-shadow: 0 3px 0 var(--ff-ink); text-decoration: none; color: var(--ff-ink);` and `:hover` lifting to `var(--ff-linen)`.

#### A5. [MUST-FIX] Step 1 `"Create your vault"` & `PlantFarmModal` still use Deposit (`seedSatchel`) artwork, old copy, and omit the zero-gas guard
- **Screenshots:** `<tmp>/onboarding-screenshots/s1-nowallet-home-1440.png`, `s2-novault-home-1440.png`, `s2-novault-vaultpill-1440.png`, `s3-emptyvault-home-1440.png`
- **Files:** `apps/web/src/screens/FarmMapScreen.tsx:280,283,459`, `apps/web/src/components/GameModals.tsx:402,470,514,517`
- **What's off:**
  1. `FarmMapScreen.tsx:459` maps Step 1 (`Create your vault`) to `art.seedSatchel` (the Deposit trowel/bag) instead of `art.vaultBarnChest`. Same in `FarmMapScreen.tsx:280` (`+ Create another vault`) which also still says `"Deploy a new vault on …"` (`FINAL-WORDING.md` retires `"Deploy"`).
  2. `PlantFarmModal` (`GameModals.tsx:402,514,517`, opened from both the hero `Create your vault` button and header vault pill) still shows `"Create your first vault"`, `art.seedSatchel`, `"Your vault is your own FrogVault smart contract… with no Farmhands hired."`, and **does not include the zero-gas warning / disabled button** that PR #113 added to `DeployScreen.tsx`.
- **Exact fix:**
  1. Replace `art.seedSatchel` with `art.vaultBarnChest` in `FarmMapScreen.tsx:280,459` and `GameModals.tsx:470,514`.
  2. Change `FarmMapScreen.tsx:283` `"Deploy a new vault on …"` → `"Create a new vault on …"`.
  3. Update `GameModals.tsx:402` title to `"Create your vault"`, line 517 copy to `"Your vault holds your money on-chain. Only you can withdraw."`, and add the same `nativeBalance === 0n` gas warning + `"Get test funds"` handoff used in `DeployScreen.tsx`.

#### A6. [MUST-FIX] Desktop Home hero orphans `"Hire a Farmhand"` alone on row 2 + duplicate gold `"Connect"` button on no-wallet state
- **Screenshots:** `<tmp>/onboarding-screenshots/s1-nowallet-home-1440.png`, `s2-novault-home-1440.png`
- **Files:** `apps/web/src/components/OnboardingActions.tsx:86-91`, `apps/web/src/components/AppShell.tsx` (`.game-btn-gold.game-btn-hud`), `apps/web/src/styles/game.css:1016`
- **What's off:**
  1. In `.meadow-primary-actions` (`s1` & `s2` at `1440px`), `Connect wallet` (or `Create your vault`) and `Bring your own agent` fill row 1 while `Hire a Farmhand` wraps awkwardly as a lone orphan button on row 2.
  2. On `s1-nowallet-home-1440.png` and `390.png`, both the HUD `Connect` button and hero `Connect wallet` button are `game-btn-gold` (2 gold buttons on screen).
- **Exact fix:**
  1. In `OnboardingActions.tsx` (when `hero` is true), render the primary gold CTA centered on row 1 (`margin-bottom: 10px`) and render secondary actions (`Bring your own agent`, `Hire a Farmhand`) neatly paired on row 2 (or as a crisp inline `game-btn-sm game-btn-wood` pair) so there is never a 2+1 orphan wrap.
  2. In `AppShell.tsx`, render the top-right `Connect` button as `game-btn game-btn-wood game-btn-hud` whenever the current route already presents a hero gold `Connect wallet` CTA (`route === "/"` or `route === "/connect"`), preserving strictly one gold button per viewport.

### Polish (PR #113)

- **A7. [POLISH] Connected mobile `390px` HUD wraps onto two asymmetric rows (`s2-novault-home-390.png`, `s3-emptyvault-home-390.png`).**
  - **File:** `apps/web/src/styles/game.css:1759-1820`
  - **What's off:** Disconnected (`s1-nowallet-home-390.png`), the entire top HUD fits on one clean row. Once connected (`0x7A3F…c0De`), the wallet address pill is ~35 px wider than `Connect`, pushing chain + address + search onto row 2 while `Frog Farm` floats alone top-left. Note also that `.game-status-pill` (`0 vaults · Hedera testnet`) is `display: none` under `1200px` (`game.css:1696`), so the header vault pill action is desktop-only (explaining why `s2-novault-vaultpill-390.png` is identical to `s2-novault-home-390.png`).
  - **Exact fix:** At `@media (max-width: 480px)`, keep `.game-hud { flex-wrap: nowrap; gap: 5px; }`, hide `.game-crest-wordmark` (showing the frog medallion crest only) or compact `.game-chain-pill { max-width: 98px; }` + `.game-btn-hud { padding: 6px 6px; font-size: 0.68rem; }` so the connected HUD stays cleanly single-row at `390px`.
- **A8. [POLISH] Leftover wording & disabled-gold hierarchy in PR #113 views.**
  - `apps/web/src/components/byo/ByoPanel.tsx:130`: `"Only your owner wallet can withdraw or change rules."` → `"Only you can withdraw or change limits."`
  - `apps/web/src/screens/FarmMapScreen.tsx:49,793` (`s4-running-home`, `s5-funded-card`): `"No Farmhand hired yet"` / `"No Farmhand"` / `"Hosted Farmhand"` → `"No agent added yet"` / `"No agent"` / `"Farmhand"` (especially visible on `s5-funded-card` directly above the `"Add an agent"` button).
  - `s4-running-home-1440.png` setup-complete banner: add a `·` separator (or `gap: 8px`) between bold `"Your vault is set up"` and `"Funded. An agent can trade inside your limits."`.
  - `apps/web/src/screens/DeployScreen.tsx:169` (`s2-novault-deploy-1440.png`, `390.png`): when native gas is `0`, promote `"Get test funds"` inside the amber notice to `game-btn-gold` and drop the disabled `"Create vault on Hedera testnet"` button to `game-btn-wood` so the one gold button is the action the user can actually perform.
- **A9. [POLISH] Home hero pill redundancy (`s1`–`s2`).**
  - **Files:** `apps/web/src/screens/FarmMapScreen.tsx:474-483`, `apps/web/src/styles/byo-home.css:155`
  - **What's off:** `.meadow-signpost-ribbon` renders a pill inside a pill (`[ • Hedera testnet [Live testnet] ]`), duplicating the header chain pill right above it; the 4 `.ff-trust-pill` chips below repeat `"Only you can withdraw"` from the top-left header pill.
  - **Exact fix:** Remove the nested `.meadow-live-tag` border/fill (render plain `Hedera testnet · Live testnet` text inside the ribbon), and render `.ff-trust-pill` inside `.ff-home-signpost` as borderless icon+text items (`border: 0; background: transparent; padding: 2px 4px;`) matching `game.css:1025` `.meadow-trust-strip`.

---

## Part B — Live Vault Pages (PR #104, `frogfarm.xyz`) Ranked Findings

### Must-Fix (PR #104 Live Vaults)

#### B1. [MUST-FIX] Mobile `390px` Balances tab clips `"USD ESTIMATE"` header, collides `TWBTC` label into balance, and slices `"Allowed tokens"` off-screen
- **Screenshots:** `nan-review-screenshots/vault-base-balances-390.png`, `nan-review-screenshots/audit-report.json` (lines 821–856)
- **Files:** `apps/web/src/screens/VaultScreen.tsx:1525-1610`, `apps/web/src/styles/ledger.css:69-85`
- **What's off:**
  1. In `.vault-balance-table` (`Tokens in your vault`), `table-layout: fixed` with `first-child { width: 38% }` at `390px` clips the right column header (`USD ESTIMAT`) and forces `TEST WRAPPED BITCOIN` to collide directly into `0.00065487 tWBTC`.
  2. In `.vault-whitelist-table` (`Allowed tokens`), the 5-column table extends to `right: 714px` inside a `390px` viewport — slicing every `Price check on` badge in half and hiding `Chainlink feed`, `Max spread`, and `Max age` completely off-screen without a visual scroll hint.
- **Exact fix:**
  1. In `apps/web/src/styles/ledger.css:82-85` (`@media (max-width: 640px)`), stack each `.vault-balance-table` row as a 2-column grid (`grid-template-columns: minmax(0, 1fr) auto; align-items: center; padding: 12px 14px;`), hide `thead`, and stack `Balance` (bold) over `USD estimate` (muted) in the right column — zero clipping, zero text collisions.
  2. For `.vault-whitelist-table` (`VaultScreen.tsx:1589`), render a responsive card-row list at `<= 640px` (or `display: grid` per `<tr>` with `Symbol + AddressText` + `Status` on row 1, and `Feed · Max spread · Max age` on row 2) so all 5 fields are visible without hidden horizontal scroll.

#### B2. [MUST-FIX] Mobile `390px` vault tabs wrap into an awkward 3+2 row pile disconnected from the folder tab underline
- **Screenshots:** `nan-review-screenshots/vault-hedera-protections-390.png`, `vault-base-permissions-390.png`, `vault-base-balances-390.png`
- **File:** `apps/web/src/styles/game.css:3034-3064` (`@media (max-width: 640px)`)
- **What's off:** `game.css:3034-3059` overrides the desktop folder tabs with `flex-wrap: wrap` and `border-radius: 10px` pill rectangles (`Overview / Balances / Protections` on row 1, `Permissions / Activity` on row 2), leaving a heavy stray `border-bottom: 2px solid var(--ff-ink)` line running awkwardly underneath the second row.
- **Exact fix:** Replace `game.css:3034-3064` with a single-row horizontally scrollable connected folder tab strip:
  ```css
  @media (max-width: 640px) {
    .game-folio-sheet .ws-tabs {
      flex-wrap: nowrap;
      overflow-x: auto;
      scrollbar-width: none;
      -webkit-overflow-scrolling: touch;
      gap: 4px;
      padding-bottom: 0;
    }
    .game-folio-sheet .ws-tabs::-webkit-scrollbar { display: none; }
    .game-folio-sheet .ws-tab {
      flex: 0 0 auto;
      min-height: 42px;
      padding: 8px 13px;
      font-size: 0.84rem;
      border-radius: 10px 10px 0 0;
      margin-bottom: -2px;
    }
  }
  ```

#### B3. [MUST-FIX] 3–4 competing gold buttons on Vault tabs (including TWO identical gold `Deposit` buttons on Balances and gold `Withdraw` alongside gold `Deposit` on Base Overview)
- **Screenshots:** `nan-review-screenshots/vault-base-balances-1440.png`, `vault-hedera-balances-settled-1440.png`, `vault-base-overview-1440.png`, `vault-hedera-permissions-1440.png`, `vault-base-permissions-1440.png`
- **Files:**
  - `apps/web/src/components/money/MoneyTiles.tsx:424-431` (hero `Deposit`)
  - `apps/web/src/components/DepositForm.tsx:691` (`.barn-deposit-submit` `Deposit`)
  - `apps/web/src/components/FaucetCard.tsx:863` (`Send test funds`)
  - `apps/web/src/components/money/MoneyActions.tsx:161` (`Withdraw $29.55 of tWBTC`)
  - `apps/web/src/screens/VaultScreen.tsx:1802` (`Add an agent`)
- **What's off:** Every vault tab starts with hero `Deposit` (`game-btn-gold`) plus topbar `Connect` (`game-btn-gold`), and then individual tabs add a **3rd and 4th gold button**: Balances adds full-width gold `Deposit` (plus gold `Send test funds` on Hedera!), Base Overview adds full-width gold `Withdraw $29.55 of tWBTC`, and Permissions adds gold `Add an agent`.
- **Exact fix:** Enforce strictly **one gold primary action per vault tab**:
  1. In `MoneyTiles.tsx:424-431`: make hero `Deposit` `game-btn-wood game-btn-sm` whenever the vault is already funded (or whenever `tab === "balances"`), keeping hero `Deposit` gold **only** on an empty vault!
  2. In `MoneyActions.tsx:161`: render `"Withdraw $…"` (`tone === "primary"`) as `game-btn-wood game-btn-sm game-btn-block` when a plan is still active (reserve `game-btn-gold` only for end-state withdrawal/funding actions).
  3. In `FaucetCard.tsx:863`: use `game-btn-wood game-btn-sm` for `Send test funds` inside the Balances tab so `.barn-deposit-submit` is the lone gold CTA on Balances.
  4. On Permissions, with hero `Deposit` downgraded to `game-btn-wood` on funded vaults, `Add an agent` becomes the single gold button on the Permissions tab.

#### B4. [MUST-FIX] Severe pill/badge soup (`55`–`59` bordered pills on Overview, `33`–`51` on Activity) + raw 20-digit Chainlink round ID exposed
- **Screenshots:** `nan-review-screenshots/vault-hedera-overview-1440.png`, `vault-base-overview-1440.png`, `vault-base-activity-1440.png`, `vault-hedera-activity-1440.png`
- **Files:**
  - `apps/web/src/components/money/MoneyTiles.tsx:279,291,316,401`
  - `apps/web/src/components/money/PlanResults.tsx` (6 static `"On-chain"` badges)
  - `apps/web/src/components/money/ValueChart.tsx:405,688`
  - `apps/web/src/components/money/MoneyActions.tsx:215-216`
  - `apps/web/src/components/plan/ProofPill.tsx:120-141`
  - `apps/web/src/components/ActivityList.tsx` / `FarmhandReports.tsx`
- **What's off:**
  1. Overview currently renders **55–59 bordered pills/badges** on a single page — almost every heading, metric tile, chart, and activity item carries 2–4 static provenance badges (`On-chain`, `On-chain fills`, `On-chain · Chainlink`, `On-chain · 3 fills`, `Oldest price 23:35 UTC` repeated twice, `Resting between buys` repeated twice, `Signed by …` + `Matches your signed settings` + `Checks` + `72 checks` on every single activity row).
  2. `ValueChart.tsx:688` exposes an unformatted 20-digit raw integer pill: **`Chainlink round 18446744073709584451`**.
  3. Inside `MoneyTiles`, **`Worth today $999.33` + `Oldest price 23:35 UTC`** is repeated verbatim twice 180 px apart (once in the hero header, once in the middle `MetricTile`).
- **Exact fix:**
  1. **Reserve `.badge` / `<Status>` strictly for dynamic status & warnings** (`Active`, `Resting between buys`, `Revoked`, `Testnet USD`). Replace all static provenance chips (`On-chain`, `On-chain fills`, `On-chain · Chainlink`, `On-chain · 3 fills`, `On-chain block …`) in `MoneyTiles`, `PlanResults`, `ValueChart`, and `MoneyActions` with quiet inline `<span className="small muted">` metadata.
  2. **Deduplicate `MoneyTiles`:** Keep the headline `$999.33` + `Oldest price` once in the hero, and replace the duplicate middle `WORTH TODAY` tile with a concise `"HELD TOKENS"` breakdown (or move the two token lines cleanly under `$999.33` and use a 2-column `Net deposited` / `Compared with just holding` row).
  3. **In `ValueChart.tsx:688`:** Render `Block ${activeMarker.block}` as plain `small muted` text; move `Chainlink round ${activeMarker.roundId}` into a `title` tooltip or collapsed `"Read the fine print"` section.
  4. **In `ActivityList.tsx` / `ProofPill.tsx`:** Keep the single clickable `Signed by …` verification chip (softened to a subtle inline link/button with shield icon) and convert `Matches your signed settings`, `12 checks`, and `On-chain` into inline dot-separated muted metadata (`Checks · 12 checks · Matches your signed settings`). This cuts Overview pill count from **~57 down to ~10**.

#### B5. [MUST-FIX] Legacy `.btn-danger` clashes visually beside `.game-btn`, red `PermitStamp` looks like an error on active grants, and all 55 grant-detail rows expand by default
- **Screenshots:** `nan-review-screenshots/vault-hedera-permissions-1440.png`, `vault-base-permissions-1440.png`, `vault-hedera-overview-1440.png`, `vault-base-overview-1440.png`, `vault-base-balances-1440.png`
- **Files:**
  - `apps/web/src/styles/game.css:2067,2330`
  - `apps/web/src/screens/VaultScreen.tsx:1805` (`Revoke access`)
  - `apps/web/src/components/money/MoneyActions.tsx:162` (`Stop Weathervane`)
  - `apps/web/src/components/GrantCard.tsx:91,107`
- **What's off:**
  1. Every destructive button (`Revoke access`, `Revoke`, `Stop Weathervane`, `Stop the older agent`, `Disable adapter`) uses legacy `.btn.btn-danger.btn-small` (lighter border, mismatched height, smaller radius/weight) sitting directly beside chunky `.game-btn` buttons (`2.5px solid var(--ff-ink)`, `0 3px 0` shadow) — creating an immediate visual seam.
  2. `.game-folio-sheet .permit-stamp` (`game.css:2330`) styles **healthy active grants** (`Weathervane · sell limits`, `Trench Digger · buy limits`) in wax-red (`border: 2.5px double var(--ff-wax); background: #f9ebe6; color: #7d291e;`), making active permissions read visually like errors or revoked badges.
  3. `GrantCard.tsx:107` uses `<details className="read-permit-details" open={Boolean(owner)}>`, expanding all 11 technical `<Kv>` rows by default on every active and ended grant — bloating Base Permissions to **>4,000 px** on desktop and **>7,500 px** on mobile.
- **Exact fix:**
  1. Add `.game-btn-danger` to `apps/web/src/styles/game.css` (same `border: 2.5px solid #7d291e; border-radius: 10px; min-height: 40px; font-weight: 700; background: linear-gradient(180deg, #fff4ef 0%, #f9dfd5 100%); color: #7d291e; box-shadow: inset 0 2px 0 rgba(255, 255, 255, 0.65), 0 3px 0 #7d291e;`) and switch all `btn btn-danger btn-small` usages in `VaultScreen.tsx`, `MoneyActions.tsx`, `PlanResults.tsx`, and `GrantCard` footers to `game-btn game-btn-danger game-btn-sm`.
  2. In `game.css:2330`, change `.game-folio-sheet .permit-stamp` to pine/sage (`border: 2px solid var(--ff-pine); background: #eaf2e4; color: var(--ff-pine);`), and apply `--ff-wax` (`#b04334`) **only** to `.read-permit[data-retired="true"] .permit-stamp`.
  3. In `GrantCard.tsx:107`, default `<details className="read-permit-details">` to **closed** (remove `open={Boolean(owner)}`), since the plain-English limits and spend meters above already display cap, budget, rate, and expiry.

#### B6. [MUST-FIX] Raw `0x` hashes overflow `390px` inside `Contract details` + Base `Claim test tokens` stuck showing `"Checking test token faucet..."` when disconnected
- **Screenshots:** `nan-review-screenshots/audit-report.json` (lines 206–217, 713–724), `vault-base-balances-1440.png`, `vault-base-balances-390.png`
- **Files:** `apps/web/src/components/money/MoneyTiles.tsx:494-514`, `apps/web/src/components/FaucetCard.tsx:1465-1466`
- **What's off:**
  1. Inside `MoneyTiles`'s `<details className="game-fine-print">` (`Contract details`), unshortened 42-char operator addresses and 66-char settings hashes extend to `right: 443px` and `right: 600px` on a `390px` screen (breaking mobile containment when expanded).
  2. On Base Sepolia `Balances` (`vault-base-balances-1440.png` & `390.png`), when disconnected, `Claim test tokens yourself` permanently displays `"Checking test token faucet on Base Sepolia…"` above `"Connect your wallet to claim test tokens."`.
- **Exact fix:**
  1. In `MoneyTiles.tsx:494-514`, render operator and settings hash via `shortAddress()` (with full value in `title` or `<AddressText />`), and add `.game-fine-print-body .mono { overflow-wrap: anywhere; word-break: break-all; }` in `game.css`.
  2. In `FaucetCard.tsx:1465`, guard the checking message with `account && loading && !status` so disconnected viewers never see a perpetual loading string.

### Polish (PR #104 Live Vaults)

- **B7. [POLISH] Mobile `390px` vault hero pushes the tabs ~1,450 px down the page (almost 2 full screens).**
  - **Files:** `apps/web/src/components/money/MoneyTiles.tsx`, `apps/web/src/styles/game.css`
  - **Fix:** On `@media (max-width: 640px)`, hide or collapse the 3 stacked `MetricTile` cards inside `MoneyTiles` behind a compact `"More vault figures"` disclosure (or render `Net deposited` + `Vs holding` in a tight 2-column grid with `padding: 10px 12px`), and move the 3 header status pills (`Origin verified`, `Testnet USD`, `Weathervane · Watching`) onto a compact horizontal inline strip so users reach the vault tabs within the first scroll.
- **B8. [POLISH] `"Compared with just holding"` is duplicated verbatim on Overview (`MoneyTiles` tile 3 AND `PlanResults` top card).**
  - **File:** `apps/web/src/components/money/PlanResults.tsx`
  - **Fix:** Remove the duplicate `YOUR VAULT VS JUST HOLDING` card inside `PlanResults` when rendered on the Overview tab below `MoneyTiles` (which already shows `COMPARED WITH JUST HOLDING: $11.19 better` / `$0.44 worse` with both numbers), letting `PlanResults` lead cleanly with the active Farmhand's position, cost basis, budget meters, and fills.
- **B9. [POLISH] Balances tab blanks out into a single `"Loading on-chain vault balances..."` bar for 2–4 seconds on Hedera (`vault-hedera-balances-1440.png`).**
  - **File:** `apps/web/src/screens/VaultScreen.tsx:1186`
  - **Fix:** Render the `Tokens in your vault` table shell immediately using `summary.money.byToken` (already loaded for `MoneyTiles` above!) with a subtle inline `"Refreshing on-chain balances…"` note while `scope.state` resolves, avoiding a jarring empty skeleton swap when switching tabs.
- **B10. [POLISH] `ValueChart` defaults to `7D` even when a vault is 1 day old, creating a half-empty `$0.00` cliff (`vault-base-overview-1440.png`).**
  - **File:** `apps/web/src/components/money/ValueChart.tsx`
  - **Fix:** When total vault history spans `< 36 hours`, default the active range button to `24H` (or clamp the x-axis start to `firstEventTime`) so fresh demo vaults fill the plot cleanly.
- **B11. [POLISH] Remaining wording polish on Vault components not touched by PR #113.**
  - `apps/web/src/components/DepositForm.tsx:436`: `"only your wallet can withdraw"` → `"only you can withdraw"`.
  - `apps/web/src/components/vault/VaultProtectionsPanel.tsx`: `"Revoke any agent at any time"` → `"Stop any agent anytime"`.
  - `apps/web/src/components/money/MoneyActions.tsx:216`: replace `<Status label="Owner wallet only" kind="info" />` pill with plain `<span className="vault-owner-label"><Icon name="lock" /> Only you can withdraw</span>` matching `MoneyTiles.tsx:420`.

---

## Reference Screenshot Index

### PR #113 (`<tmp>/onboarding-screenshots/`)
- `s1-nowallet-home-{1440,390}.png` — Home disconnected (orphan 3rd button, Step 1 art, duplicate gold `Connect`)
- `s2-novault-home-{1440,390}.png` — Home connected no vault (orphan 3rd button, mobile 2-row HUD wrap)
- `s2-novault-agents-{1440,390}.png` & `s2-novault-templates-{1440,390}.png` — 5 gold controls + `NoVaultGuard` above subnav
- `s2-novault-farmhands-{1440,390}.png` — duplicate `Create your vault` buttons + blank beige portrait box + `ByoPanel` copy
- `s2-novault-pair-{1440,390}.png` — correct `NoVaultGuard`-below-subnav reference
- `s2-novault-deploy-{1440,390}.png` — zero-gas disabled gold button hierarchy
- `s2-novault-testfunds-dialog-{1440,390}.png` — blue focus ring + mobile clipped `Try again` + gold `Next` with `0 HBAR`
- `s2-novault-vaultpill-{1440,390}.png` — `PlantFarmModal` old title/art/missing gas guard + hidden mobile pill
- `s3-emptyvault-home-{1440,390}.png` & `s4-running-home-{1440,390}.png` — illegible/invisible `"How your vault protects you →"` link
- `s5-funded-card-{1440,390}.png` & `s5-funded-choice-{1440,390}.png` — `"No Farmhand hired yet"` + jagged `"Add an agent"` choice buttons

### Live PR #104 Vaults (a local screenshots folder (not published))
- Hedera (`0x0E68…F74a`, chain `296`): `vault-hedera-{overview,balances,protections,permissions,activity}-{1440,390}.png` + `vault-hedera-balances-settled-1440.png`
- Base Sepolia (`0xdaEF…DfaC`, chain `84532`): `vault-base-{overview,balances,protections,permissions,activity}-{1440,390}.png`
- DOM & overflow telemetry: `audit-report.json`
