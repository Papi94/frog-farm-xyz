# U5 Design Review — BYO Screens & Components (PR #56, `origin/feat/u5-byo-screens` @ `2ef2b8c`)

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.

**Verdict: Conditional Pass — strong design-system alignment; 3 small blocking UX/action fixes + 6 polish items before merge.**

## What Passed Design Check
- **Token & primitive discipline:** The `.byo-*` CSS block in `apps/web/src/styles/game.css` uses strictly existing design tokens (zero hardcoded `#hex`, zero `rgba()`, zero `box-shadow`, zero new fonts, palettes, or card systems).
- **Shared primitives reused cleanly:** `PlanPath`, `MetricTile`, `MetricTileGrid`, `WalletPreview`, `Status`, `Notice`, `PageHeading`, `FlowDoneScene`, `SpotArt` (`art.customAgentFarmhand`), and `PlanStory`/`MoneyTiles`/`EndStateCard`/`MoneyActions` (in `ByoCard`) are all wired consistently.
- **Same-app feel at 1440px and 390px:** `pair-agent`, `inbox`, `byo-panel`, and `byo-card` read unmistakably as the same storybook parchment & carved-timber app as Hire (U1) and Vault (U2/U3), with clean single-column mobile stacking and zero broken art.

---

## Blocking Findings (Fix Before Merge)

### B1. "Tighten and sign" in `InboxScreen` does not sign — and collapses the open editor
- **File:** `apps/web/src/screens/InboxScreen.tsx` (lines 661–679)
- **What's wrong:** On `inbox-1440.png`, when the Tighten Limits panel is already open, the bottom action row shows two sign-like buttons side-by-side: `[Review and sign]` (gold) and `[Tighten and sign]` (wood). Clicking `[Tighten and sign]` actually calls `setTightenOpen((prev) => !prev)` — it collapses the form instead of signing, discarding unapplied edits. Meanwhile, `[Review and sign]` appears when the owner is already looking at the review and `WalletPreview`.
- **Fix:**
  1. Match `PairAgentScreen.tsx` (lines 779–786): rename the secondary toggle button to `{showTighten ? "Hide limit editor" : "Tighten limits"}` (or place the toggle at the top of the limits section, never labelled `"… and sign"`).
  2. Make the primary gold CTA concrete and money-first: `"Stop agent in MetaMask"` (`permit.revoke`), `"Update limits in MetaMask"` (`permit.change`), or `"Approve limits in MetaMask"` (`permit.grant`).

### B2. Disabled primary sign buttons give no inline reason why they are disabled
- **Files:**
  - `apps/web/src/screens/PairAgentScreen.tsx` (lines 541, 856–865)
  - `apps/web/src/screens/InboxScreen.tsx` (lines 381, 661–669)
- **What's wrong:** On `pair-agent-1440.png` (`[Replace plan and sign]`) and `inbox-1440.png` (`[Review and sign]`), the primary gold CTA renders greyed-out with no explanation of which required gate is missing (matching the 4-word code, ticking Replace, checking the updated vault state, typing `"I understand"`, or connecting the owner wallet). In U1 (`HireWorkspace.tsx`), disabled sign buttons always pair with `<small className="barn-disabled-reason">`.
- **Fix:** Derive a plain `signDisabledReason` string from the exact missing gate (e.g., `"Tick the 4-word code box above first."`, `"Tick the replace confirmation box first."`, `"Tick the updated vault state box above first."`, `"Type I understand above to approve higher limits."`, or `"Connect the vault owner wallet to sign."`) and render `<small className="barn-disabled-reason">{signDisabledReason}</small>` beside the button.

### B3. Network-switch button labels show the wrong chain or hardcode Hedera testnet
- **Files:**
  - `apps/web/src/screens/PairAgentScreen.tsx` (lines 428–435, 497–504)
  - `apps/web/src/screens/InboxScreen.tsx` (lines 266–273, 336–344)
- **What's wrong:**
  1. In `preview-only` (`reason === "switch-network"`), the button calls `onSwitchNetwork(review.pairing.chainId)` / `onSwitchNetwork(verified.chainId)` but displays `Use {config.name}` — which is the **current wrong chain**, not the link's target chain.
  2. In `blocked` (`code === "chain-mismatch"`), the button hardcodes `onSwitchNetwork(296)` and `"Use Hedera testnet"` even if the link targets another chain.
- **Fix:** Resolve the target chain id (`review.pairing?.chainId` / `review.verified?.chainId`) via `getChainConfig(targetChainId)?.name ?? "the link's network"` and pass that target `chainId` to `onSwitchNetwork(targetChainId)` (only rendering the button when a supported target chain id is known).

---

## Polish Findings (Recommended Before or Immediately After Merge)

### P1. Remove duplicate `.byo-step-num` and stop borrowing U3's internal `.money-tile-head`
- **Files:**
  - `apps/web/src/styles/game.css` (lines 4894–4909)
  - `apps/web/src/screens/PairAgentScreen.tsx` (lines 133, 472, 682, 771, 773, 805)
  - `apps/web/src/components/byo/ByoPanel.tsx` (line 140)
  - `apps/web/src/components/byo/TightenLimitsForm.tsx` (line 95)
- **What's wrong:** `.byo-step-num` duplicates the existing `.home-beat-num` circle used across `HireWorkspace` and `FarmhandsScreen`. Separately, `.money-tile-head` is an internal U3 money-tile class guarded by `moneyComponents.test.ts`; BYO components should not silently depend on it.
- **Fix:** Use `.home-beat-num` for step circles (deleting `.byo-step-num`), and replace `.money-tile-head` in BYO files with `.card-head` (existing in `components.css`) or a dedicated `.byo-row-head` flex row in `.byo-*`.

### P2. Replace developer/spec jargon in visible tiles and headers with plain money-first copy
- **Files & exact replacements:**
  - `apps/web/src/screens/PairAgentScreen.tsx` (lines 481, 728) & `apps/web/src/screens/InboxScreen.tsx` (line 593): badge `Gross ceiling` -> `Max total` or `Hard cap`.
  - `apps/web/src/screens/PairAgentScreen.tsx` (lines 698, 723) & `apps/web/src/screens/InboxScreen.tsx` (line 588): `Clamped to vault balance` / `Clamps to cash in your vault.` -> `Limited by cash in your vault` / `Never more than cash in your vault.`.
  - `apps/web/src/screens/PairAgentScreen.tsx` (line 715) & `apps/web/src/screens/InboxScreen.tsx` (line 580): `Adapter: OracleSwapAdapter` in the top `TRADE PAIR` tile -> `Chainlink price check active` (the exact adapter name and address are already inside `Read the fine print`).
  - `apps/web/src/screens/PairAgentScreen.tsx` (line 745) & `apps/web/src/screens/InboxScreen.tsx` (line 510): `TYPED REASON FROM AGENT` -> `WHY YOUR AGENT ASKED`.
  - `apps/web/src/screens/PairAgentScreen.tsx` (line 655): `in one atomic transaction` -> `in one transaction`.
  - `apps/web/src/components/byo/ByoPanel.tsx` (line 141): `SETUP · frogfarm-agent LOCAL STDIO MCP AND CLI` -> `SETUP · CONNECT YOUR AGENT`.
  - `apps/web/src/components/byo/byoView.ts` (line 170): `Switch to a live testnet.` -> `Use a live testnet.` (aligns `byoView.ts` with the Q1 `switch to` rule already enforced on `.tsx` files).
  - `apps/web/src/screens/InboxScreen.tsx` (line 543): `I checked the latest vault state at block {blockNumber}` -> `I checked my current vault balances and limits` (keep the exact block numbers in the warning notice above and in `Read the fine print`).

### P3. Use a 2×2 grid for `SUPPORTED NETWORKS` in `ByoPanel`
- **File:** `apps/web/src/components/byo/ByoPanel.tsx` (line 120)
- **What's wrong:** On `byo-panel-1440.png`, placing `MetricTileGrid columns={4}` inside `.fh-showcase-card`'s right column squeezes each tile to ~175px wide, forcing the status badge onto a second row below `CHAIN 296` and wrapping short descriptions across 4 narrow lines.
- **Fix:** Change `columns={4}` to `columns={2}` so the 4 networks sit in a balanced 2×2 grid with header + badge cleanly on one row.

### P4. Remove redundant second copy of the 4-word fingerprint in `PairAgentScreen`
- **File:** `apps/web/src/screens/PairAgentScreen.tsx` (lines 143–153)
- **What's wrong:** On `pair-agent-1440.png` Step 1, `.byo-fingerprint-display` shows the 4 words + suffix as crisp pills (`sickle` `elbow` `moss` `ginger` `·` `dc79c8`) and immediately repeats the exact same text in tiny muted mono below (`sickle elbow moss ginger · dc79c8`).
- **Fix:** Keep the pill row visually and put the concatenated string in `.sr-only` (or behind a small `Copy code` button) rather than rendering it twice.

### P5. Post-confirmation secondary CTA on `InboxScreen` should be a money/vault action
- **File:** `apps/web/src/screens/InboxScreen.tsx` (lines 452–454)
- **What's wrong:** After stopping an agent or updating limits, `FlowDoneScene`'s secondary action says `"Pair another link"` (`/agents/pair`), mirroring the retired `"Hire another Farmhand"` pattern.
- **Fix:** Use a vault/money next step: `secondary={{ label: "Withdraw", href: vaultHref("/withdraw", proposal.vault) }}` for `permit.revoke` and `secondary={{ label: "View activity", href: vaultHref("/activity", proposal.vault) }}` for limit changes.

### P6. Break up the 6-sentence no-liability block for scannability
- **Files:** `apps/web/src/components/byo/byoView.ts` (line 17), `apps/web/src/screens/PairAgentScreen.tsx` (line 765), `apps/web/src/components/byo/ByoPanel.tsx` (line 195)
- **What's wrong:** `BYO_NO_LIABILITY_NOTICE` renders as one dense wall of text inside `.fh-risk-box` and `<Notice kind="warning">`, especially on 390px mobile (`byo-panel-390.png`, `pair-agent-390.png`).
- **Fix:** Keep every word intact, split into two short paragraphs or highlight the actionable final sentence (*"Use a new, dedicated, low-balance address, never your owner wallet, and start on testnet."*) as a bold closing line.
