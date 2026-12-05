# Frog Farm final wording sheet

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.

Prepared 2026-12-05. Review only: these are the words, others implement.

Sources read: `demo-kit/explainers-v2/*.html` and `demo-kit/transitions/card-*.html` as they are now, `demo-kit/VOICEOVER.md` (the 3:43 cut), and `main` at `7e51994` for the site. PR #102 is already merged, so "current" below is the text after it.

Copy rules applied to every new line: no parentheses, no long dashes, short sentences, one idea per line. "AI" appears only where marked.

---

## 1. Core lines

### The promise

| | Option |
|---|---|
| A | Let an agent trade for you. It can never run off with your money. |
| B | Let an agent trade. Keep the keys to your money. |
| C | Agents trade. Only you can take the money out. |

**Use A.** It is already the home title. It states the fear in the words people use for it. Keep it exactly, and always keep the risk line near it so "run off with" is not read as "lose".

**Risk line, unchanged:** Agents can lose money. Your vault limits how much.

### What it is, in one line

| | Option |
|---|---|
| A | Your money stays in your own on-chain vault. An agent trades it, only inside the limits you sign. |
| B | You own the vault. You sign the limits. The agent trades inside them. |
| C | A vault you own. An agent you limit. |

**Use A** for the site sub-line and the README. **Use B** where there is room for three beats, such as the video's second line. "A smart contract vault you deploy" goes: it describes the mechanism before the benefit.

### The trust lines

The owner is right about "Only your wallet withdraws". It makes the wallet the subject, and nobody talks about their wallet doing things.

**Replaces "Only your wallet withdraws" and "Your keys · Your vault":**

| | Option |
|---|---|
| A | Only you can withdraw |
| B | Agents can't withdraw |
| C | Your money leaves only when you say so |

**Use A.** It is true, it is four words, and it is how a person would say it. Use B as the second sentence wherever there is room: "Only you can withdraw. Agents can't." Drop "Your keys · Your vault": it says the same thing less directly, and having both is why the set felt repetitive.

**Replaces "On-chain limits":**

| | Option |
|---|---|
| A | Limits enforced on-chain |
| B | Limits the agent can't change |
| C | Hard limits, checked on every trade |

**Use A.** It is already on the site and it is the phrase a crypto reader looks for.

**Replaces "Revoke anytime":**

| | Option |
|---|---|
| A | Stop any agent anytime |
| B | Revoke anytime |
| C | One transaction stops it |

**Use A** in the top layer. Keep "Revoke" as the name of the action inside the vault's Permissions tab, where it is the exact term.

**Replaces "Every action signed"** on the site. That line overstates: the README records a trade with no signed report, and bring-your-own reports are not collected on Base Sepolia yet.

| | Option |
|---|---|
| A | Signed reports you can check |
| B | Every report is signed |
| C | Decisions signed, checked in your browser |

**Use A.**

### The recommended set

> **Let an agent trade for you. It can never run off with your money.**
> Your money stays in your own on-chain vault. An agent trades it, only inside the limits you sign.
>
> Only you can withdraw · Limits enforced on-chain · Stop any agent anytime
>
> Agents can lose money. Your vault limits how much.

Closing tagline, unchanged: **Your vault. Your limits. Any agent.**

---

## 2. Video

### 2.1 On-screen text

The scenes are already close after the redesign. Twelve changes.

| Scene | Current | New |
|---|---|---|
| `01-welcome` | A smart contract vault you deploy. | Your own on-chain vault. |
| `01-welcome` | Agents trade for you, only inside the limits you sign. | Keep. |
| `02-architecture` | minimum output | Chainlink price check |
| `02-architecture` | Uniswap pool | Swap |
| `02-architecture` | signed report → verified in your browser | signed report → checked in your browser |
| `03-two-ways` | Built in | Farmhands |
| `03-two-ways` | Open MCP | Your own agent |
| `04-what-you-can-do` | 01 Deploy a vault | 01 Create a vault |
| `04-what-you-can-do` | 03 Sign limits · 04 Hire or pair | 03 Add an agent · 04 Sign its limits |
| `04-what-you-can-do` | 05 Watch signed decisions | 05 Read its signed reports |
| `04-what-you-can-do` | 06 Revoke or withdraw | 06 Stop it or withdraw |
| `99-outro` | Testnets only · Open source · MIT · Only your wallet withdraws | Testnets only · Open source, MIT · Only you can withdraw |

Why these:
- `02`: the voice says "the Chainlink price", so the box should say the same. "Uniswap pool" on the general diagram is true only on Base Sepolia; scene 05 makes the Uniswap point properly.
- `03`: the two panels should carry the two glossary names.
- `04`: tiles 03 and 04 swap so the order matches the app, where you pick the agent and then sign its limits. "Create" matches the site's button.

Leave as they are: all of `05-uniswap`, both section cards, "Let's dive in.", "How Frog Farm works.", "Two ways to run an agent.", "Every agent obeys the same vault limits.", "Your vault. Your limits. Any agent.", "Live on Hedera testnet and Base Sepolia."

One check: tile 07 "Extend it · rolling out". The script never mentions it. Either cut the tile or keep it silent; do not add a line for it.

### 2.2 Spoken script, final

Sized at about 130 words a minute against the beat lengths in `VOICEOVER.md`. "AI" is said twice: in the opening and in the first terminal beat. It comes out of "Two ways".

| Time | Beat | Length | Say | Words |
|---|---|---:|---|---:|
| 0:00 | Welcome | 9.1 s | What if an **AI** agent could trade for you, and never run off with your money? That's Frog Farm. | 19 |
| 0:09 | Architecture | 15.6 s | An agent proposes a trade, off-chain. Your vault checks it on-chain: your limits, and the Chainlink price. Only then does it swap. Every decision is signed, and your browser checks the signature. | 32 |
| 0:24 | Two ways | 10.6 s | Two ways. Hire a Farmhand, a ready-made agent we run. Or bring your own, like Claude Code. Same limits either way. | 21 |
| 0:35 | What you can do | 8.6 s | Create a vault. Deposit. Add an agent. Sign its limits. Read every decision. Stop it or withdraw, anytime. | 18 |
| 0:43 | Live demo: deposit | 11.5 s | Now the live demo. A real wallet, real transactions, test tokens. I put fifty test dollars into a fresh vault. | 20 |
| 0:55 | Terminal: one prompt | 18.7 s | This is my own **AI** agent. OpenCode, running DeepSeek, in an empty folder. I give it one prompt. It reads our skill file, verifies the signed release, and builds the tool from a pinned commit. The hash matches. | 38 |
| 1:14 | Terminal: my plan | 12.1 s | My plan: buy the dip. Ten dollars a trade, thirty in total. It answers with a link, and four words. | 20 |
| 1:26 | Web: match and sign | 22.1 s | I open the link. The four words match my terminal. The limits are in plain words: ten per trade, thirty in total, two trades every six hours, for three days. One signature in MetaMask. The agent is paired. It can trade inside those limits. It cannot withdraw. | 47 |
| 1:48 | Terminal: practice tick | 10.1 s | First, a practice tick. Bitcoin is far below its weekly high, but the headlines are loud. So it holds. | 19 |
| 1:58 | Terminal: go live | 38.0 s | I tell it to use our starter strategy's exact news rule, and to go live. I paste my own hash of the build. The checklist passes. Now it decides. Test Bitcoin is twenty-five percent below its weekly high. No rate decision, no big hack, no stablecoin scare. So it buys. It quotes, simulates, and trades ten test dollars for test Bitcoin. Here is the transaction hash, and its signed reports. | 71 |
| 2:36 | Web: vault, HashScan | 8.1 s | The vault now holds the test Bitcoin. On HashScan, the transaction succeeded. | 12 |
| 2:44 | Web: earlier decision | 7.6 s | On my other vault, this agent's earlier decision: signed, and checked in my browser. | 14 |
| 2:51 | Base Sepolia: Trench Digger | 27.9 s | Now Base Sepolia, and a Farmhand. The public test pools are priced far from Chainlink, so the vault refuses them. We run our own pool. Trench Digger saw test Bitcoin fall five and a half percent in a day. It signed that decision, and bought. On BaseScan: success, and a Uniswap swap paying my vault. | 55 |
| 3:19 | Uniswap swap path | 7.1 s | On Base Sepolia, swaps go through Uniswap. Chainlink sets the minimum the vault will accept. | 15 |
| 3:26 | BaseScan and GitHub | 9.1 s | This is our Uniswap pool on BaseScan. And the adapter code, open on GitHub. | 14 |
| 3:36 | Outro | 7.4 s | Agents can lose money. Your vault limits how much. Try it on testnet, at frogfarm dot xyz. | 16 |

What changed and why:
- **Opening.** Same hook, with "AI" moved here and "but" changed to "and". "And never" is a promise; "but never" sounds like a catch.
- **Architecture.** Rewritten to follow the redesigned diagram left to right: agent, vault, swap, report.
- **Two ways.** Defines Farmhand in five words. No "AI" here.
- **Match and sign.** Ends on the claim the whole product rests on: "It can trade inside those limits. It cannot withdraw." This replaces "it never holds my key".
- **Go live.** "The dip is twenty-five percent" becomes "Test Bitcoin is twenty-five percent below its weekly high", which is what the screen shows.
- **Closing.** Ends on the risk line and the address. "Open source" is already on screen; the voice should give the viewer something to do.
- Unchanged: practice tick, vault and HashScan, earlier decision, BaseScan and GitHub.

The honesty notes at the bottom of `VOICEOVER.md` still apply. Update its last note to: "AI" is said twice only: in the opening and in the first terminal beat.

---

## 3. Site

Paths are under `apps/web/src/`. Line numbers are from `main` at `7e51994`.

### Home hero

| Where | Current | New |
|---|---|---|
| `lib/homeCopy.ts` `HOME_PROMISE` | Let an agent trade for you. It can never run off with your money. | Keep. |
| `lib/homeCopy.ts` `HOME_LEAD` | Your money stays in a vault only you can withdraw from. An agent can only trade inside the limits you sign. | Your money stays in your own on-chain vault. An agent trades it, only inside the limits you sign. |
| `lib/homeCopy.ts` `HOME_AGENTS_LINE` | Bring your own AI agent, or hire a Farmhand. Farmhands are ready-made, automated trading agents we run for you. | Bring your own AI agent, or hire a Farmhand. A Farmhand is a ready-made agent we run for you. |
| `lib/homeCopy.ts` `HOME_RISK_LINE` | Agents can lose money. Your vault limits how much. | Keep. |

### Buttons by state

These match the flow audit. One gold button per screen.

| State | Where | Current gold | New gold | Secondary |
|---|---|---|---|---|
| No wallet | `screens/FarmMapScreen.tsx` hero, about line 497 | Connect wallet | Keep. | Bring your own agent · Hire a Farmhand |
| Connected, no vault | same block, about lines 514 and 550 | Bring your own agent, with a text link "Create your first vault" | **Create your vault** | Bring your own agent · Hire a Farmhand |
| Vault, empty | `FarmMapScreen.tsx` `primaryAction`, about line 880 | Deposit funds | **Deposit** | |
| Funded, no agent | same, about line 886 | Hire a Farmhand | **Add an agent** | Hire a Farmhand · Bring your own agent |
| Agent running | same | Open vault | **View your vault** | |
| Vault list header | `FarmMapScreen.tsx`, about line 226 | Create vault, gold | **New vault**, secondary style | |

### Steps

| Where | Current | New |
|---|---|---|
| `lib/journey.ts:99` | Create vault | Create your vault |
| `lib/journey.ts:107` | Deposit funds | Deposit |
| `lib/journey.ts:119` and `components/GameModals.tsx:37` | Add an agent and sign its limits | Add an agent |
| `lib/byoTemplates.ts:367` card 1 | Pair your agent / Connect Claude Code, OpenCode or your own agent. | Create your vault / Your own contract. Only you can withdraw. |
| `lib/byoTemplates.ts:372` card 2 | Set its limits / Sign per-trade caps, total budget, rate windows, and expiry on-chain. | Add an agent / Hire a Farmhand, or bring your own. |
| `lib/byoTemplates.ts:378` card 3 | Watch it trade / See every trade and its signed report in your vault. | Sign its limits / How much, how often, until when. Then watch it work. |

### Trust strip

`lib/byoTemplates.ts`, `BYO_TRUST_PILLARS`, lines 118 to 143.

| Current label | New label | New detail |
|---|---|---|
| Your keys, your vault | Only you can withdraw | Agents can trade. They can never withdraw or change your limits. |
| Limits enforced on-chain | Keep. | Your vault checks every trade. The price check is on by default. |
| Every action signed | Signed reports you can check | Every report is signed. Your browser checks the signature. |
| Revoke anytime | Stop any agent anytime | One transaction from your wallet. Its next trade fails. |

### Header, footer and the repeated line

| Where | Current | New |
|---|---|---|
| `components/AppShell.tsx:367` header pill | Your keys · Your vault | Only you can withdraw |
| `components/ui.tsx:550` footer | Only your wallet can withdraw, change limits or stop an agent. | Only you can withdraw, change limits or stop an agent. |
| `screens/VaultScreen.tsx:1301` and `components/money/MoneyTiles.tsx:399` | Owner keys only | Only you can withdraw |
| Everywhere else: `docs/terms.ts:16`, `components/AppShell.tsx:875`, `screens/InboxScreen.tsx:604`, `screens/PairAgentScreen.tsx:1019`, `screens/VaultScreen.tsx:1347` | Only your wallet can withdraw | Only you can withdraw |

### Page headings

| Where | Current | New |
|---|---|---|
| `screens/FarmhandsScreen.tsx:40` `FARMHANDS_DEFINITION` | Farmhands are ready-made, automated trading agents we run for you. You sign the limits. You can stop them anytime. | Ready-made agents we run for you. You sign the limits. You can stop them anytime. |
| `screens/FarmhandsScreen.tsx:320` title | Farmhands | Keep. |
| `screens/AgentsHubScreen.tsx:48` description | Run your own agent inside on-chain limits, or hire a ready-made Farmhand on testnet. | Bring your own agent. It trades only inside the limits you sign. Or hire a Farmhand. |

### Empty states

| Where | Current | New |
|---|---|---|
| `components/VaultGate.tsx:57`, `screens/VaultScreen.tsx:340`, `screens/ConnectScreen.tsx:132`, no wallet title | Connect to see your vaults | Connect your wallet |
| `components/VaultGate.tsx:62`, no wallet text | Connect the owner wallet. Your vaults come from the factory's VaultCreated events. | Your vaults belong to your wallet. Connect it to see them. |
| Same files, no vault title and button | Create your first vault | Create your vault |
| `components/VaultGate.tsx:61`, no vault text | Create a vault through the factory, or add a vault the factory created for you. | Your vault holds the money. Only you can withdraw. Create it first, then add an agent. |
| `screens/FarmMapScreen.tsx:903`, empty vault on Home | Empty vault · Deposit tokens to start trading | Empty. Deposit to get started. |
| `screens/VaultScreen.tsx:1286`, empty vault header | Empty vault · Chainlink USD estimate | Empty vault. Deposit to get started. |
| `components/vault/VaultDashboard.tsx:674`, vault with no agent | Manage your vault directly on-chain | Your vault is ready. Add an agent. |

### Vault page and vault list

| Where | Current | New |
|---|---|---|
| `screens/VaultScreen.tsx`, header, new line under "Worth today" | None. | Weathervane can spend up to 100 tUSDC per trade and 500 in total, until Jan 3. It cannot withdraw. |
| `screens/FarmMapScreen.tsx:186` | Each vault is a smart contract you own on-chain. Select one to connect your own agent, deposit, or adjust protections. | Each vault is your own contract. Pick one to deposit, add an agent or change its limits. |
| `screens/FarmMapScreen.tsx:354` | Vault funded · Farmhands running | Funded. An agent can trade inside your limits. |

The header summary line is built from the vault's own grant, so the name and numbers change per vault. The pattern is fixed: "*Agent* can spend up to *cap* per trade and *budget* in total, until *date*. It cannot withdraw."

### `backend/internal/catalog/copy.go`

Checked. No change needed. Its two lines that mention withdrawing already read well: "Your tokens stay in your vault until you withdraw."

---

## 4. Glossary, identical on the video and the site

| Term | Means | Write it as | Do not write |
|---|---|---|---|
| **vault** | Your own contract that holds the money. | your vault · Create your vault | FrogVault in the top layer · smart contract vault · deploy |
| **limits** | What you sign for one agent: how much per trade, how much in total, how often, until when. | the limits you sign · sign its limits | permit · grant · permission in the top layer. "Permissions" stays as the vault tab's name. |
| **Farmhand** | A ready-made agent we run for you. Weathervane and Trench Digger. | Hire a Farmhand. Capital F. Defined once per page. | ready-made agent as a title · hosted plan · built-in agent |
| **your own agent** | An agent you run yourself, such as Claude Code or OpenCode. | Bring your own agent · your own agent | BYO · custom runner · MCP in the top layer |
| **signed report** | What an agent signs each time it decides. Your browser checks the signature. | signed report · signed, and checked in your browser | check-in report · journal · verified, on its own |
| **price check** | The vault refuses a trade that fills too far below the Chainlink price. | the price check · the Chainlink price | price floor · gap · oracle floor in the top layer |

Fixed phrases, word for word:
- Only you can withdraw.
- Limits enforced on-chain.
- Stop any agent anytime.
- Agents can lose money. Your vault limits how much.
- Your vault. Your limits. Any agent.

Verbs, one each: **Create** a vault. **Deposit**. **Add** an agent, which is either **Hire** a Farmhand or **Bring** your own. **Sign** its limits. **Stop** an agent. **Withdraw**.

The detail layer keeps the exact terms a crypto reader searches for: operator, grant number, bps, minimum output. The rule above is for headings, buttons, the video and the first sentence of any page.

---

## 5. Counts

| Area | Replacements |
|---|---:|
| Core lines | 5 recommended: 1 kept, 4 new |
| Video on-screen text | 12 |
| Video script | 12 of 16 beats reworded, 4 unchanged |
| Site | 32 rows, plus 5 further places for the one repeated line |

---

# Protections framing (Chainlink not a panacea)

Added 2026-12-05 after owner feedback. This section overrides anything above that puts Chainlink at the centre, including three lines I wrote in sections 2 and 4. Sources: `main` at `7e51994`, the current `VOICEOVER.md`, the current scene HTML. Fast pass: it covers the top layer and the lines that overclaim, not all 295 mentions in the app.

## The rule

The limits are the protection. They always apply, to every agent: token pair, per-trade cap, total budget, rate window, end date, allowed routes, no withdrawals, stop anytime. The worst case is bounded by them whatever else happens.

A price check is a second layer against one specific thing: a bad fill, where an agent or a manipulated pool pushes a trade far from a fair price. There are two kinds. An oracle floor from Chainlink, per token, on by default. Or a guard that compares the pool's price with its own recent average, which is being deployed on Base Sepolia now. Neither is perfect. An oracle can be stale or wrong. An average can lag.

Name Chainlink only where the reader needs to know which source is used: the Protections tab, the docs, the README. Everywhere else say "price check".

## 1. The canonical sentence

> **Your limits do the work. A price check adds a floor against bad fills. It is an extra layer, not a guarantee.**

Long form, for docs and the README:

> Your limits always apply: which tokens, how much per trade, how much in total, how often, until when. An agent cannot withdraw, and you can stop it anytime. A price check is an extra layer that refuses trades filling far from a fair price. It uses a Chainlink price or the pool's own recent average. Neither is perfect: an oracle can be stale and an average can lag. The limits bound the worst case either way.

One caution on the word "optional". On the deployed testnets the owner can turn the Chainlink check off per token, so "optional" is true today. The contract on `main` refuses that on any other chain. "An extra layer, on by default" stays true in both cases; prefer it.

## 2. Replacements

### Video script, `demo-kit/VOICEOVER.md`: 3

| Beat | Current | New |
|---|---|---|
| 0:09 Architecture, line 33 | On-chain: your vault, your signed limits, and a Chainlink price check. | On-chain: your vault, and the limits you signed. |
| 2:51 Base Sepolia, line 98 | Now Base Sepolia. Public test pools are priced far from Chainlink, so the vault refuses them. We run our own pool. | Now Base Sepolia. The public test pools are badly mispriced, and the vault's price check refuses them. So we run our own pool. |
| 3:19 Uniswap path, line 105 | On Base Sepolia, swaps go through Uniswap. Chainlink sets the minimum. | On Base Sepolia, swaps go through Uniswap. A price check sets a floor on what comes back. |

The same three beats in my final script in section 2.2 above change the same way:
- **Architecture, 32 words:** "An agent proposes a trade, off-chain. Your vault checks it on-chain, against the limits you signed. Only inside them does it swap. Every decision is signed, and your browser checks the signature."
- **Base Sepolia:** as in the table.
- **Uniswap path:** as in the table.

The two honesty notes at the bottom of `VOICEOVER.md` that mention the Chainlink test feed are notes to the reader, not spoken. Keep them.

### Scene text, `demo-kit/explainers-v2/`: 2

| Scene | Current | New |
|---|---|---|
| `02-architecture.html`, line 561 | Chainlink | price check |
| `05-uniswap.html`, line 274 | Chainlink price check | Price check |

Section 2.1 above asked for "Chainlink price check" on scene 02. Disregard that; use "price check". In scene 05 the "✓ minimum output" label under the box already says what the check does. If there is room, a small caption "Chainlink today" under the box is accurate and enough.

### Site, `apps/web/src/`: 9

| Where | Current | New |
|---|---|---|
| `components/GameModals.tsx:257` | Price check · Chainlink fair price | Price check · an extra layer |
| `components/GameModals.tsx:258` | Before any swap settles, your vault checks Chainlink USD feeds and blocks fills below your allowed spread, defaulting to 2.00% combined. | Your limits always apply. On top of them, your vault refuses a fill more than your allowed spread below the Chainlink price. The default is 2.00% for the pair. |
| `components/HireWorkspace.tsx:2581` | Every trade clears your vault's Chainlink price check and expires in N days. Only your wallet can withdraw. | Every trade must fit these limits. The price check is on. The limits end in N days. Only you can withdraw. |
| `components/vault/VaultProtectionsPanel.tsx:219` | Enforced on-chain by your vault before every swap. | An extra layer against bad fills. Your limits apply either way. |
| `components/vault/VaultProtectionsPanel.tsx:361` | Chainlink price check is on by default for each token. Your vault checks both tokens in a trade, so the total spread allowed on a pair is the sum of both sides. | The price check refuses trades that fill too far below the Chainlink price. It is on by default for each token. It is not a guarantee: a price feed can be stale. Your limits apply either way. The spread allowed on a pair is the sum of both tokens. |
| `components/vault/VaultProtectionsPanel.tsx:280` | Presets keep Chainlink and pool checks turned on within contract limits. Pick Custom to tune each token or pool rule yourself. | Presets set how strict the price check is. Pick Custom to tune each token or pool rule yourself. |
| `screens/VaultScreen.tsx:1563` | USD figures come from each token's live Chainlink feed when fresh. Real swaps are protected by the vault's on-chain price check. | USD figures come from each token's Chainlink feed when it is fresh. Trades are bounded by your limits, with the price check on top. |
| `lib/byoTemplates.ts:129`, trust strip detail | Price check on by default. | Per trade, in total, how often, until when. Your vault checks every trade. |
| `docs/terms.ts:46`, glossary entry | A vault rule that blocks any swap filling worse than Chainlink less your allowed spread. By default that is up to 2% below Chainlink for the pair, 1% per token. On by default for each token. | An extra vault rule against bad fills. It refuses a swap that fills more than your allowed spread below the Chainlink price. The default is 2% for the pair, 1% per token. On by default. Your limits apply whether it is on or off. |

The trust strip row replaces the detail I gave in section 3 ("Your vault checks every trade. The price check is on by default."). The label "Limits enforced on-chain" stays.

Leave as they are: the Protections tab's per-token controls and labels ("Chainlink price check: On", "Max spread below Chainlink", feed addresses), and the header chip "Chainlink · 18:36 UTC" on money figures. Those name a data source, which is the correct use.

### Docs, `apps/web/content/docs/`: 5

| Where | Current | New |
|---|---|---|
| `what-frog-farm-is.md:20` | **Protections** are price checks on every trade. The Chainlink price check runs inside your vault and is on by default for each token. | **Protections** are an extra layer on top of your limits. A price check refuses trades that fill far from a fair price. It is on by default and it is not a guarantee. |
| `safety-and-price-check.md:5`, summary | The Chainlink price check, max slippage, pool safety checks, what your vault enforces versus what agent code promises, and risks. | What your limits guarantee, what the price check adds, where each can fail, and what agent code only promises. |
| `safety-and-price-check.md`, new first paragraph under "The price check", before line 26 | None. | Your limits are the protection that always applies. The price check is a second layer against bad fills. It uses a Chainlink price, or on some pools the pool's own recent average. An oracle can be stale or wrong, and an average can lag. Your limits bound the worst case either way. |
| `your-vault.md:43` | The **Protections** tab shows the price checks on every swap. You can choose how strict the Chainlink price check is and, on testnets, turn it on or off for each token. | The **Protections** tab shows the extra checks on top of your limits. You can choose how strict the price check is and, on testnets, turn it on or off for each token. |
| `faq.md:25` | Permissions cap per-trade spend, total budget, and trade frequency, and for tokens with it on, the price check blocks bad fills relative to Chainlink. | Your limits cap per-trade spend, total budget and trade frequency. Where it is on, the price check also refuses fills far below the Chainlink price. It reduces bad fills. It does not remove risk. |

`safety-and-price-check.md` line 26 onward and `faq.md:33` already describe the mechanism accurately. Keep them. "Pool safety checks" at line 43 is where the pool-average guard belongs once it is deployed.

### `backend/internal/catalog/`: 0

Checked `copy.go` and `catalog.go`. Their five mentions state facts about a specific hold, for example "The pool price was too far from the Chainlink price". They do not oversell. No change.

### README: 3

| Where | Current | New |
|---|---|---|
| Line 25, "How it works" list | By default, every trade must also fill near the Chainlink price, or the vault reverts it. | A price check is an extra layer, on by default: a trade that fills too far below the Chainlink price reverts. It reduces bad fills. The limits above bound the worst case. |
| Line 70, guardrail heading | **Price check (Chainlink floor), on by default.** | **Price check, an extra layer, on by default.** Keep the rest of the bullet, and add at the end: "An oracle can be stale or wrong. The grant's caps and budget bound the loss either way." |
| Line 109 | Whatever the decision layer proposes, the vault enforces the owner's permission and, for tokens with the price check on, the Chainlink floor. A wrong or hostile decision can at most make a trade the permission already allows. | Whatever the decision layer proposes, the vault enforces the owner's permission. A wrong or hostile decision can at most make a trade the permission already allows. Where the price check is on, that trade must also fill near the Chainlink price. |

The developer line at README line 9 ("by default, sets `minOut` to at least the Chainlink value less a per-token spread in bps") is exact. Keep it. The Uniswap and Hedera sections name Chainlink as a data source. Keep them.

## 3. Glossary update

Replace the "price check" row in section 4 with:

| Term | Means | Write it as | Do not write |
|---|---|---|---|
| **price check** | An extra layer on top of your limits. It refuses a trade that fills far from a fair price. | the price check · an extra layer, on by default | Chainlink as the subject of a sentence in the top layer · "protected by" · "fair price" as a promise · "every trade is checked against Chainlink" |

And add one fixed phrase: **Your limits do the work. A price check adds a floor against bad fills.**

## 4. Counts

| Area | Replacements |
|---|---:|
| Video script | 3 |
| Scene text | 2 |
| Site, `apps/web/src` | 9 |
| Docs, `apps/web/content/docs` | 5 |
| `backend/internal/catalog` | 0 |
| README | 3 |
| **Total** | **22** |
