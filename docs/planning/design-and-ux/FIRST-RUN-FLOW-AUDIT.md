# Frog Farm first-run flow audit

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.

Reviewer: independent pass, 2026-12-05, about 07:25 to 07:50 UTC. Review only. Nothing was edited and nothing was signed.

**How I tested.** Live site https://frogfarm.xyz at 1440 and 390. I injected a read-only wallet (EIP-1193 and EIP-6963) that returns one address and rejects every signing and sending method. Two addresses: a fresh one with no vault (`0x7A3F…c0De`) and the demo owner `0xE56F…FceF`, who has 3 vaults on Hedera testnet and 1 on Base Sepolia. The wallet was only ever asked for `eth_accounts` and `eth_chainId`. I did not press "Get test funds".

**What I could and could not see live.**
- Seen live: no wallet, connected with no vault, agent running.
- Not seen live: an empty vault, and a funded vault with no agent. All four of the demo owner's vaults already have agents. For those two states I read the code on `main` (`FarmMapScreen.tsx`, `journey.ts`, `VaultScreen.tsx`, `DeployScreen.tsx`).
- PR #102 is read from its diff, not from a deployed build.

Screenshots: `fable-shots/flow-*`.

---

## 1. The finding

The owner is right, and PR #102 does not fix it.

With a wallet connected and no vault, the gold button on Home is **"Connect your agent"**. It goes to `/agents/pair/`, a form asking for a pairing link from an agent the user does not have, with a disabled button and no mention that a vault is needed first. "Create your first vault" is a small text link under the buttons (`flow-02-novault-home-1440.png`).

PR #102 renames that gold button to **"Bring your own agent"** and keeps the same target. It also hides the 4-step bar whenever there are no vaults, and that bar's highlighted "2 Create vault" is today the only prominent pointer to the real next step. So after #102 lands, a newly connected user sees a gold button that leads off the path and one text link that leads on it.

The steps themselves are sound once you are on them: creating a vault ends with a "Deposit funds" button, depositing ends with "Hire a Farmhand". The problem is the entry, plus a few places where pages assume a vault and do not say so.

---

## 2. State to primary button

One gold button per screen. "Today" is the live site. "After #102" is from the diff.

| State | Gold button on Home today | After #102 | Should be | Target |
|---|---|---|---|---|
| No wallet | "Connect wallet" (hero), plus a gold "Connect" in the header | Same, with "Bring your own agent" and "Hire a Farmhand" as secondary | **"Connect wallet"** | Connect dialog. Correct already. |
| Connected, no vault | "Connect your agent" to `/agents/pair/` | "Bring your own agent" to `/agents/pair/` | **"Create your vault"** | Opens the create-vault dialog that the text link opens today |
| Vault, empty | Two golds: "Create vault" in the vault-list header, and "Deposit funds" on the selected vault's card | Same | **"Deposit"** | `/vault?vault=…#deposit-funds` |
| Funded, no agent | Two golds: "Create vault" in the header, and "Hire a Farmhand" on the card | Same | **"Add an agent"**, with "Hire a Farmhand" gold and "Bring your own agent" beside it | `/permissions?vault=…` and `/agents/pair?vault=…` |
| Agent running | Two golds: "Create vault" in the header, and "Open vault" on the card | Same | **"View your vault"** | `/vault?vault=…` |

The vault card on Home already picks the right action per state (`FarmMapScreen.tsx`, `primaryAction`, about line 890 on `main`). The fixes are to make the hero do the same for the no-vault state, and to stop the header's "Create vault" competing once vaults exist.

Other screens, as seen with no vault:

| Screen | Gold button today | Verdict |
|---|---|---|
| `/vault/`, `/permissions/`, `/activity/` | "Create your first vault" to `/deploy/` | Good. Consistent. |
| `/deploy/` | "Create vault on Hedera testnet" | Good. On mobile it sits at y=971, below the fold. |
| `/connect/` | "Create your first vault" | Good. |
| `/agents/pair/` | "Verify pairing link", disabled | Dead end. No word about a vault. |
| `/agents/` | "Set up your agent" to templates | Leads further from a vault. The prompt it offers needs a vault address. |
| `/farmhands/` | "Connect your own agent" | Wrong primary for the Farmhands page. "Hire Weathervane" is the second gold, 800 px lower. |

---

## 3. Paths and where users get stuck

### No vault to a running agent, shortest path today

| Step | Click | Notes |
|---|---|---|
| 1 | Header "Connect" | A test-funds dialog opens straight away. |
| 2 | "Not now", or get funds | The dialog closes to the Home hero. Nothing says "next: create your vault". |
| 3 | Text link "Create your first vault", or step-bar "2 Create vault" | Opens the create dialog. This is the step people miss. |
| 4 | "Create vault on Hedera testnet" | Signature 1. Ends with a "Deposit funds" button. |
| 5 | "Deposit funds", enter amount, "Deposit" | Signature 2. Ends with "Hire a Farmhand". |
| 6 | "Hire a Farmhand", review, sign | Signature 3. Ends with "See your vaults". |

About 9 clicks and 3 signatures. That is fine. Steps 4 to 6 hand off to each other.

### The same user following the gold buttons

1. Home gold "Connect your agent" goes to `/agents/pair/` (`flow-04-novault-pair-1440.png`). The form wants a pairing link. The button is disabled. The only way out is "Back to Agents".
2. `/agents/` gold "Set up your agent" goes to templates. The setup prompt asks for "your vault and network".
3. The Agents sub-navigation (Overview, Set up, Requests, Ready-made) has no item that mentions a vault.
4. "Ready-made" leads to `/farmhands/`. "Hire Weathervane" goes to `/permissions/?farmhand=weathervane`, which finally shows "Create your first vault".

That is four screens before the product says a vault is needed. This is the "stuck in the menus" the owner describes.

### Stuck points

| # | Where | What happens | Shot |
|---|---|---|---|
| 1 | Home, connected, no vault | Gold button leads to the pairing form. The real next step is a text link. | `flow-02-novault-home-1440.png` |
| 2 | `/agents/pair/`, no vault | Disabled button, no explanation, no link to create a vault. | `flow-04-novault-pair-1440.png`, `flow-42-novault-pair-390.png` |
| 3 | Mobile Home, connected, no vault | The step bar takes y=198 to 231, the title starts at y=477, gold "Connect your agent" at y=571, "Create your first vault" text link at y=683. | `flow-41-novault-home-390.png` |
| 4 | After the test-funds dialog | Closing it returns to the hero with no hand-off to "create your vault". | `flow-01-novault-faucet-dialog-1440.png` |
| 5 | Test funds once connected | The header "Test funds" button is not shown when a wallet is connected. After "Not now", the remaining faucet card is on the vault's Balances tab, which needs a vault, which needs gas. The dialog did reappear on some page loads while the balance was zero. | `flow-02-…` header |
| 6 | Test funds limit | The dialog said "This network connection already received test funds" for a brand-new address. The limit is per network connection, so judges sharing an office or VPN address may get nothing. | `flow-01-…` |
| 7 | `/deploy/` with no gas | The fresh wallet had 0 HBAR. I found no balance check or gas warning in `DeployScreen.tsx`; the button was enabled. I could not test what the wallet then shows. | `flow-09-novault-deploy-1440.png` |
| 8 | Header pill "0 vaults · Hedera testnet" | Opens "How vault rules protect you", an explainer, not the vault list or the create dialog. | `flow-11-novault-vaultpill-1440.png` |
| 9 | Header "Sign in" next to a connected address | A new user who just connected sees "Sign in" and wonders what they have not done. The FAQ says it is not needed today. | `flow-02-…` |
| 10 | `/farmhands/`, no vault | "Go to your vaults" goes to Home, which has no vaults. "Hire Weathervane" leads to "Create your first vault", and the chosen Farmhand is not carried through create and deposit. | `flow-06-novault-farmhands-1440.png` |
| 11 | Home with vaults | The gold "Create vault" in the header is the highest gold button on the page for someone who already has three vaults. | `flow-20-owner-home-1440.png` |
| 12 | Funded vault, no agent (from code) | The hand-off after deposit and the Home card both offer only "Hire a Farmhand". Bringing your own agent, the headline feature, is not offered at the moment it applies. The vault page itself does offer both. | n/a |
| 13 | Demo vault `0x4ce1…9ED8` | Shows "Hosted plan · Settings missing" and "This plan's settings aren't on-chain yet, so its Farmhand holds." Not a flow issue, but it is the first vault the demo owner's Home selects. | `flow-21-owner-vault-running-1440.png` |

### Navigation by state

| Item | No wallet | Connected, no vault | With a vault |
|---|---|---|---|
| Home | Works | Works, wrong gold button | Works |
| Vault | "Connect to see your vaults" | "Create your first vault". Good. | Works |
| Permissions ("Hire" after #102) | Same card | Same card. Good. | Hire form |
| Agents | Reads fine | Every sub-page assumes a vault and none says so | Works |
| Docs | Works | Works | Works |
| Header vault pill | n/a | Opens an explainer | Opens an explainer |

After #102 the order becomes Home, Vault, Agents, Hire, Docs, which is the right order.

---

## 4. Minimal changes, ranked

Paths are under `apps/web/src/`. Line numbers are from `main` today.

### 1. Home hero: make the gold button follow the state. Easy

- **File:** `screens/FarmMapScreen.tsx`, `HomeHeroStage`, the `meadow-primary-actions` block (about lines 486 to 527; the same block in #102).
- **Change:** in the connected branch, when the wallet has no vault, the gold button is **"Create your vault"** and calls `onPlant`. "Bring your own agent" and "Hire a Farmhand" become the two secondary (wood) buttons. Remove the "Create your first vault" text link.
- **Under the buttons, one line:** "Your vault holds the money. Create it first, then add an agent."
- **Test to update:** `screens/byoFirst.test.ts` in #102 asserts "Connected: Bring your own agent is the primary button". Change it to expect "Create your vault" when no vault exists.
- This is the owner's issue. Everything else is secondary.

### 2. Keep a step indicator that includes the vault. Easy

- **File:** `screens/FarmMapScreen.tsx`. #102 adds `!isEmptyState && !isScanning` to the `FarmJourney` render, which hides the 4-step bar exactly when a new user needs it.
- **Either** drop that condition for connected wallets, **or** change the hero's three cards (`BYO_HOME_STEPS`: "Pair your agent", "Set its limits", "Watch it trade") so they start with the vault:
  1. **Create your vault.** "Your own contract. Only you can withdraw."
  2. **Deposit and add an agent.** "Hire a Farmhand or bring your own."
  3. **Sign its limits and watch.** "How much, how often, until when."
- The second option is better, because the three cards are what a visitor reads, and today they describe pairing an agent without ever mentioning a vault.

### 3. Guard the agent pages when there is no vault. Easy

- **Files:** `screens/PairAgentScreen.tsx`, `screens/AgentsHubScreen.tsx`, `screens/AgentTemplatesScreen.tsx`.
- **Change:** when connected with no vault, show one notice at the top with a gold button:
  > **Create a vault first.** An agent trades from your vault, so you need one before pairing.
  > [Create your vault]
- Reuse the "Create your first vault" card that `/vault/`, `/permissions/` and `/activity/` already show. On `/agents/pair/`, hide the pairing-link form behind it.

### 4. Hand off from the test-funds dialog to the next step. Easy

- **File:** the test-funds dialog (in `components/GameModals.tsx` or the faucet component it renders).
- **Change:** when the wallet has no vault, the closing action reads **"Next: create your vault"** and opens the create dialog. Keep "Not now" as the secondary.
- **Also:** keep the header "Test funds" button visible while a connected wallet has zero gas (`components/AppShell.tsx`).

### 5. One gold button on Home once vaults exist. Easy

- **File:** `screens/FarmMapScreen.tsx`, about lines 226 to 232.
- **Change:** the header "Create vault" button becomes secondary and reads **"New vault"**. The selected vault's card then holds the only gold button, which already changes with state.
- **Label change in `primaryAction`** (about line 890): "Open vault" becomes **"View your vault"**.

### 6. Offer both kinds of agent at the "add an agent" moment. Easy

- **Files:** `lib/journey.ts`, `nextStepAfter("deposit")`; `screens/FarmMapScreen.tsx`, `primaryAction`.
- **Change:** after a deposit, primary **"Hire a Farmhand"** to `/permissions?vault=…`, secondary **"Bring your own agent"** to `/agents/pair?vault=…` (replacing "See your vaults"). On the Home card, add the same secondary link when the vault is funded with no agent.
- `VaultScreen.tsx` already shows both; this makes the three places agree.

### 7. Farmhands page: right primary, and no loop. Easy

- **File:** `screens/FarmhandsScreen.tsx`.
- **Change:** the top "Connect your own agent" becomes a secondary button; the gold button is "Hire Weathervane" (or the selected Farmhand). With no vault, the hire button reads **"Create a vault to hire Weathervane"** and "Go to your vaults" reads **"Create your vault"**, both to `/deploy/`.
- **Bigger, optional:** carry `?farmhand=` through create and deposit so the user lands back on the Farmhand they picked.

### 8. Header: make the pill and "Sign in" stop misleading. Easy

- **File:** `components/AppShell.tsx`.
- **Pill:** "0 vaults · Hedera testnet" should open the create dialog when there are none and go to Home's vault list otherwise. Move the "How vault rules protect you" explainer to the trust strip's link.
- **Sign in:** hide it until the wallet has a vault with a bring-your-own agent, which is the only case it serves.

### 9. Create-vault screen: gas check and button position. Easy to medium

- **File:** `screens/DeployScreen.tsx`.
- **Change:** if the wallet's native balance is zero, show "You need HBAR for the network fee. [Get test funds]" and disable the create button. I did not find such a check in the file; confirm before building.
- **Mobile:** the gold button is at y=971 on a 844 px screen (`flow-43-novault-deploy-390.png`). Move it above "Read the fine print".

### 10. Test-funds limit per network connection. Check, ops

- A fresh address was refused because "this network connection already received test funds". If judges share an address, the second judge cannot start. Consider limiting per wallet address during judging, or raising the per-connection allowance.

---

## 5. If only one thing ships

Change 1. It is a few lines in `HomeHeroStage` plus one test expectation, and it should go into PR #102 before it merges, because #102 as written keeps the wrong gold button and removes the step bar that currently compensates for it.
