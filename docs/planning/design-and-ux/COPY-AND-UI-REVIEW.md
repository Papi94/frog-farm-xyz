# Frog Farm copy and UI review

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.

Reviewer: skeptical-editor pass, 2026-12-05, about 06:15 UTC. Review only. Nothing in the repo was edited.
Live site: https://frogfarm.xyz at 1440 and 390 px, no wallet connected, nothing signed.
README: GitHub `main` at `8475f14`. Script: `demo-kit/SCRIPT.md` "Final cut", checked against `demo-kit/VOICEOVER.md` and `timeline.json`.
Screenshots: a local screenshots folder (not published). Files named `crop-*` are the cited close-ups.

Reviewed lightly because they are being rebuilt: `/agents/*`, already covered by `BYO-UX-AUDIT.md`, and the test-funds and connect-first flow in PR #98. Light notes for both are in section 2.12.

Already good, so leave it alone:
- No scarecrow, "Price Guard", em dashes or AI sparkles appear anywhere in the UI.
- Docs copy has no farm metaphors. Barn, harvest and field show up only in code comments, tests and alt text.
- "What can I do with my money right now?", "Take my money out" and "Funds leaving your vault right now: none" are excellent. Keep them.
- The "Exact agreement · every number below is what you sign" box is the right idea. The fixes below are about the numbers around it agreeing with it.
- Selecting Base mainnet in the header is handled honestly. The page says "Frog Farm is not live on Base yet" and offers to switch.
- The docs page "What Frog Farm is" and its interactive trade-journey diagram are the best explainer on the site.

---

## 1. Top 10, ranked by effect on judges

| # | Fix | Area | Type |
|---|---|---|---|
| 1 | **The vault page says "Checks before every trade: 0 of 1 passed".** When expanded, it shows the raw code `in-cash`. On both demo vaults, the first thing under the agent reads like a failure. Rename it, for example "Holding · no trade needed", and turn the code into a sentence. | Vault | copy, must-fix |
| 2 | **One vault shows four different "results".** The header says "Down $2.53", the plan card "Up $12.44 since hire", the comparison "Ahead $12.44", and a tile "Realized +124.29972 tUSDC". The last one reads as a $124 profit. It is really the sale proceeds. Show one result plus one comparison with holding, and drop "Realized". | Vault | copy, must-fix |
| 3 | **README first screen.** The opening line is generic and doesn't match the pitch. There is no video link, no screenshot and no try-it path. The Base row is a 50-word hedge, and PR numbers and commit hashes clutter the BYO paragraph. The GitHub repo also has no description, website or topics. | README | copy/layout, must-fix |
| 4 | **Several names for the same thing.** "Farmhand", "ready-made agent", "Hosted plan" and "operator" all mean the agent. "Permission", "permit" and "grant" all mean the limits. "Price check", "price floor", "spread" and "gap" all mean the price rule. "Check-in report", "signed report" and "signed check" all mean the report. Pick one name for each. A glossary is below. | Global | copy, must-fix |
| 5 | **Numbers disagree with the "exact" promise.** The price check reads 1% on the Protections tab and the hire page but "2.00%" on the vault's Permissions tab. The hire page states three paces: "2 buys a day", "Waits 12h between buys" and "4 trades / 6h". The Custom preset says "Max spread up to 25%", but the field says "0% to 5%". | Hire, Vault | copy, must-fix |
| 6 | **"How Weathervane works" overclaims.** It mentions "a signal score proposes moves". It shows a "Decision model double-check" step as always on, although the model is optional and off by default. Its "Markets covered" says "Hedera: BTC and ETH. Base: … about 10 tokenized stocks", but only tWBTC is live. The browser tab still says "Working instructions". The same 4-step block repeats on /farmhands. | /configure, /farmhands | copy, must-fix |
| 7 | **Activity opens with 20 identical rows** of "Farmhand held / Held. The last buy was less than 6 hours ago…" before any trade. Group them the way the vault page already does ("53 checks · waiting"), and put the trades first. | Activity | layout, must-fix |
| 8 | **The Base showcase vault shows an error banner.** It reads "More than one plan has live permissions on this vault. Active plans: Trench Digger and Hosted plan. Stop the older plan". Revoke the stale grant on the demo vault (ops), or at least name the old plan. | Vault, ops | layout/ops, must-fix |
| 9 | **The home page has two competing step bars, too many CTAs, an undefined "Farmhand" and no risk line.** One bar says 1–4 Connect/Create/Deposit/Hire and the other 1–3 Pair/Set/Watch. There are 8 calls to action above the fold. "Farmhand" is never defined, and "Agents can lose money; your vault limits how much" appears nowhere on the landing page. | Home | layout/copy, must-fix |
| 10 | **The video script.** There are two out-of-sync scripts: SCRIPT.md at 3:35 and VOICEOVER.md at 3:41, which is what `voiceover.sh` plays. Beats 3 and 10 are overstuffed, at 3 words a second. No line says the test tokens have no value. Jargon includes "keeper", "hosted skill", "trend is off" and "custom AI runner". A rewrite is in section 4. | Video | narrative, must-fix |

---

## 2. Findings by page

Format: **ID · type · priority.** Current text, then the problem, then the replacement.

### 2.0 Glossary to apply everywhere (copy, must-fix)

| Thing | Use | Stop using in UI |
|---|---|---|
| Our built-in agents | **Farmhand**, defined once: "Farmhands are automated trading agents we run for you." | "ready-made agent" as a title, "Hosted plan", "hosted Farmhand runner" |
| The agent's on-chain address | the agent's name, such as "Weathervane" or "Your agent" | "operator" |
| The signed limits | **permission** | "permit", "grant #5", "Grant details". A number can stay in the fine print. |
| The Chainlink rule | **Price check** | "price floor", "allowed gap", "on-chain floor", "Chainlink price floor" |
| The % in the price check | **spread**, always stated as the pair total, "up to 2% below Chainlink", with "1% per token" in the detail | mixing 1% and 2% without saying which |
| What agents sign each tick | **signed report** | "check-in report", "signed check", "Farmhand claims" |
| Reason a trade did not happen | **Held** with a sentence | raw codes such as `in-cash`, `x-cooldown` or `trench-digger-2.0.0` |
| The risk box | **Risk** | "HONEST RISK", 12 occurrences in source. "Honest" is decoration. |

### 2.1 Header and nav (all pages)

- **N1 · layout · nice-to-have.** The "Your keys · Your vault" pill sits next to the logo, and the hero trust strip says "Your keys, your vault" again. Keep the trust strip and drop the header pill, or make the pill the network status.
- **N2 · layout · nice-to-have.** On /connect the nav highlights **Settings**, and on /configure it highlights **Agents**. Highlight nothing, or the correct tab.
- **N3 · layout · nice-to-have.** At 390 px the header takes 3 rows plus a 2-row step bar, so the hero starts around y=430 (`home-390-top.png`). Hide the 4-step bar on mobile.
- **N4 · copy · nice-to-have.** There is no `og:description` or `og:image`, so a frogfarm.xyz link pasted into Discord or X shows a bare preview. Use: "Agents trade from your own vault, only inside limits you sign. Live on Hedera testnet and Base Sepolia."
- **N5 · copy · must-fix.** This footer appears on every page: "Owner powers stay with you. Withdraw funds, enable adapters, issue grants, and revoke access. The operator has no access to owner functions." It is jargon in all three nouns. Replace with "Only your wallet can withdraw, change limits or stop an agent."

### 2.2 Home `/` (`home-1440.png`, `home-fresh-1440-full.png`, `home-390-full.png`)

- **H1 · layout · must-fix.** There are two step bars: the global "1 Connect wallet 2 Create vault 3 Deposit funds 4 Hire a Farmhand" and the hero's "1 Pair your agent 2 Set its limits 3 Watch it trade". A judge can't tell which path is real. Remove the global bar from Home and keep the hero's 3 steps.
- **H2 · layout · must-fix.** Above the fold there are 8 CTAs: Connect (header), Test funds, Connect your agent, Try a ready-made agent, Connect wallet, Browse starter templates, Protections, and the 4 trust chips. Each trust chip also links to the same Protections tab. Keep 2 buttons, "Connect your agent" and "Hire a Farmhand". Make the chips plain text with one "How your vault protects you" link.
- **H3 · copy · must-fix.** Current: "Run any AI or custom trading agent on your own on-chain vault. Your money stays in your vault, limits hold on-chain, and every move is signed and checked." It is one long line, and "every move is signed and checked" is vague. Replace with:
  > Your agent trades. Your vault holds the money.
  > It can only make trades inside limits you sign.
  > Agents can lose money. Your vault limits how much.
  This drops the "AI" mention. If you want the one allowed AI mention, put it in the H1 sub-line instead: "Bring your own AI agent, or hire a Farmhand."
- **H4 · copy · must-fix.** "Farmhand" appears in the step bar ("Hire a Farmhand"), but the cards call them "Ready-made agent". Label the card group "Farmhands" and define it once: "Farmhands are automated trading agents we run for you."
- **H5 · copy · nice-to-have.** Step 1, "Link OpenCode, Claude Code, or any custom runner using a 4-word check.", becomes "Connect Claude Code, OpenCode or your own agent." The 4-word check belongs on the pairing screen. Step 3, "Follow signed check-in reports and verified swaps in your vault.", becomes "See every trade and the reason for it."
- **H6 · copy · nice-to-have.** The section has an eyebrow "TEMPLATES & READY-MADE AGENTS" over the heading "Copy a starter template, or hire a ready-made agent", which says the same thing twice. Drop the eyebrow and use the heading "Start with a template or a Farmhand".
- **H7 · copy · nice-to-have.** The template card says "Practice-mode MCP setups with dip buyer, 50-day trend, and vol-sized DCA strategies." MCP and vol-sized DCA are jargon. Replace with "Claude Code and OpenCode starters. They run in practice mode until you go live."
- **H8 · copy · nice-to-have.** The Weathervane card says "Rides the 50-day trend in the asset when up and moves to cash when it breaks. Hire on testnet." Replace with "Follows the 50-day trend. Holds Bitcoin in uptrends, cash in downtrends." Trench Digger becomes "Buys dips in small steps. Optional take profit." Drop "Hire on testnet." from both, since the network pill already says it.
- **H9 · layout · nice-to-have.** The "How it works" links go to different places: Weathervane to `/configure`, Trench Digger to `/docs/the-agents/`. Point both to the docs.
- **H10 · layout · nice-to-have.** The trust chips wrap 3+1, leaving "Revoke anytime" orphaned on its own line. At 1440 px there is also about 250 px of empty dark green below the last card.

### 2.3 Farmhands `/farmhands` (`farmhands-1440.png`)

- **F1 · layout · must-fix.** Weathervane is described 4 times on one page: the featured card, the Compare grid, "How Weathervane decides" and the art caption. "Choose a ready-made agent" and "Compare ready-made agents" show the same 3 agents twice. Keep the selector with the featured card and delete the Compare grid.
- **F2 · copy · must-fix.** Title "Ready-made agents", eyebrow "READY-MADE AGENTS", body "Built-in Farmhands you can hire…": three names in three lines. Title it **Farmhands**. Body: "Automated trading agents we run for you. You sign the limits. You can stop them anytime."
- **F3 · copy · must-fix.** "Holds 60% in the asset more than 3% above its 50-day average, moves to cash more than 3% below, and holds steady in between." It is ungrammatical. Replace with:
  > Price 3% above the 50-day average: 60% in Bitcoin.
  > Price 3% below: all cash.
  > In between: no change.
- **F4 · copy · must-fix.** "Rules first, then trend signals, then a model double-check" plus step 3, "Decision model double-check". The model is optional and off by default (README, Runtime AI components). Replace the heading with "How Weathervane decides". Step 3: "Optional: a decision model can veto a buy. Off by default. It never starts a trade or blocks a sell."
- **F5 · copy · must-fix.** Step 1, "Fixed rules lead. Hard rules decide which pairs, sizes, and windows are allowed before any signal is checked." Your permission decides that, not the rules. Use "Your limits come first. Pair, size and timing are set by what you sign." Step 4 says "Safeguards can park the Farmhand until you approve. Every swap must pass your vault limits and Chainlink price floor." Use "If your loss stop trips, it pauses until you restart it. Every trade must pass your limits and the price check."
- **F6 · copy · nice-to-have.** The Blue Chip card has "Inspect details" and "How it works" for an agent that doesn't exist yet, and "Tokenized stocks specialist" is filler. Collapse it to one muted line: "Blue Chip · tokenized stocks · not built yet, planned for Base mainnet".
- **F7 · copy · nice-to-have.** The "Simplified starter, not Weathervane" link is confusing. Use "Want to run this yourself? Get the starter template."
- **F8 · layout · nice-to-have.** The empty beige placeholder box next to "Select or create a vault first" looks broken (`crop-farmhands-empty-vault-box.png`). Drop the box or show the vault chest art.
- **F9 · copy · nice-to-have.** The "Permissions ready on Hedera testnet" badge shows under Weathervane when no vault is selected. Use "Live on Hedera testnet and Base Sepolia".
- **F10 · copy · nice-to-have.** The protections strip reads "Limits enforced on-chain / Limits enforced on-chain; Chainlink price check on by default.", repeating the title in the body. The body becomes "Price check on by default." Also "Every check-in report and permission request is cryptographically signed and checked." becomes "Every report is signed. Your browser checks the signature."
- **F11 · copy · nice-to-have.** The BYO card's badge says "Live on Hedera testnet", and the grid below says both chains are live. Badge: "Live on 2 testnets". The rest of this card is in the BYO rebuild.

### 2.4 How Weathervane works `/configure` (`configure-1440.png`)

- **C1 · copy · must-fix.** The page `<title>` is "Working instructions · Frog Farm". Change it to "How Weathervane works · Frog Farm".
- **C2 · copy · must-fix.** "One strategy family across Frog Farm. Fixed rules lead, a signal score proposes moves, and your vault enforces every limit on-chain." There is no signal score, and "strategy family" is filler. Replace with "Weathervane follows rules, not predictions. Your vault checks every trade."
- **C3 · copy · must-fix.** "Markets covered: Hedera: BTC and ETH. Base: BTC, ETH, and about 10 tokenized stocks once Base mainnet deploys." This overclaims: today only tWBTC is live, and "about 10" is vague. Replace with "Today: test Bitcoin on Hedera testnet and Base Sepolia."
- **C4 · copy · nice-to-have.** The "This page is read-only…" banner plus the "Read-only" chip plus two "Set permissions" buttons is too much. Keep one "Hire Weathervane" button and drop the banner. Steps 1, 3 and 4 have the same fixes as F4 and F5.

### 2.5 Vault, Overview tab, Hedera `0x0E68…F74a` and Base `0xdaEF…DfaC`

Screenshots: `vault-hedera-1440-loaded.png`, `vault-base-1440.png`, crops `crop-vault-*`.

- **V1 · copy · must-fix.** "Checks before every trade: 0 of 1 passed", expanding to `in-cash` (`crop-vault-hedera-checks-0-of-1.png`). It reads as a failure and shows on both demo vaults, in the clip frames too. Use "Holding · no trade needed", and on expand: "Weathervane is in cash because the trend is down." For Trench Digger, use "Waiting · last buy was under 6 hours ago."
- **V2 · copy · must-fix.** The vault shows competing results, and one reads as profit (`crop-vault-hedera-money-tiles.png`, `crop-vault-hedera-result-since-hire.png`):
  - The header says "Down $2.53 · -0.40%".
  - The "vs holding deposits" card says "Ahead $12.44".
  - The plan card says "Up $12.44 since hire · Ahead $12.44 compared with holding deposits".
  - The tile says "Realized +124.29972 tUSDC". That is the proceeds of selling 0.0025 tWBTC, but with a plus sign and "Realized" it reads as profit.

  Keep the header figure as the only result. In the plan card, use one line: "Compared with just holding: $12.44 better. Test tokens, no real value." Delete the "Realized" tile, or relabel it "Received from sells: 124.30 tUSDC". The Base vault has the same pattern: "Down $0.60", "Trailing $0.71" and "Down $0.71 · -3.57%".
- **V3 · copy · must-fix.** "Sold the remaining 25.405633 tUSDC of tWBTC to reach 100 percent tUSDC." and "Bought 10 tUSDC of tWBTC." describe tUSDC "of" tWBTC, which is backwards (`crop-vault-hedera-tusdc-of-twbtc.png`). The Base line appears in the video clip. Use "Sold $25.41 worth of tWBTC. Now 100% tUSDC." and "Spent 10 tUSDC on tWBTC."
- **V4 · copy · must-fix.** "The last daily close of $45,442.63 is -35.63% against the average of $70,598.52." A negative sign plus "against" is machine phrasing. Use "Bitcoin closed at $45,442.63, 35.63% below its 50-day average of $70,598.52." The same applies to every report line.
- **V5 · copy · must-fix.** On the Base vault the same tWBTC price carries two ages. The header says "Chainlink prices 23:35 UTC · 7h ago · tWBTC $44,661.94". The tile says "tWBTC Chainlink · 06:14 UTC … $44,661.94 · 5 min ago". One of these labels is wrong; check it and show one time.
- **V6 · ops/copy · must-fix.** The Base vault shows "More than one plan has live permissions on this vault. Active plans: Trench Digger and Hosted plan. Stop the older plan" (`crop-vault-base-two-plans-warning.png`). Best fix: revoke the stale grant on the demo vault. The copy should also name the plan: "An older Trench Digger permission is still live. Stop it?"
- **V7 · copy · must-fix.** "If Weathervane parks at your loss stop, it stops trading and your tWBTC stays in your vault." Here the vault holds 0 tWBTC, and "parks" is jargon. Use "If your loss stop trips, Weathervane stops trading. Your tokens stay in your vault."
- **V8 · copy · nice-to-have.** There are four status labels for one state: "Weathervane · Watching", "Running", "Live" and "Watching". Keep "Watching" with the next check time.
- **V9 · copy · nice-to-have.** "Testnet values have no real dollar value" appears 5 times on one page. Keep the header pill and one footer line.
- **V10 · copy · nice-to-have.** "Chainlink round 18446744073709562573" is a raw uint80. Hide it in the fine print.
- **V11 · copy · nice-to-have.** Mono eyebrows sit over every heading: "VAULT OVERVIEW", "SIGNED WATCH TRIGGERS", "TRADES BEHIND THE NUMBER", "ACTIVE FARMHAND PLAN". The pattern reads as template. Drop the eyebrows where the heading already says it. "Trades behind the number" becomes "Trades".
- **V12 · layout · nice-to-have.** For 5 to 10 seconds after load, the page shows a generic card, "Manage your vault directly on-chain. Deposit funds, inspect active trading permissions, or set up a Farmhand plan using direct on-chain reads.", and every activity row says "Not verified yet" (`vault-hedera-1440.png`). Use a skeleton instead of placeholder copy, and "Checking signature…" instead of "Not verified yet".
- **V13 · layout · nice-to-have.** At 390 px the chart's x-axis labels overlap ("Dec 04 04:14Dec 04…") and the y-axis labels are about 6 px tall (`crop-vault-base-390-chart-axis.png`). Show 2 or 3 x labels on mobile.
- **V14 · copy · nice-to-have.** Dates appear in four formats: "Jan 3, 2027", "Jan 03, 2027 17:36 UTC", "2027-01-03 17:36:28 UTC" and "Dec 04, 2026 19:01 UTC". Pick "Jan 3, 2027 17:36 UTC".
- **V15 · copy · nice-to-have.** "Before your wallet opens: Every review states what changes on Vault 0x0e68…f74a before you confirm." is filler. Drop it, because each button already says what it does.

### 2.6 Vault, Protections tab (`vault-hedera-protections-1440.png`, `crop-protections-presets-25pct.png`)

- **P1 · copy · must-fix.** Custom says "Max spread up to 25%", but each field says "Per-token side · 0% to 5%". Make them agree.
- **P2 · copy · must-fix.** A Hedera vault shows the cards "MAX SLIPPAGE · UNISWAP / Plain adapter / Coming" and "Until a guarded Uniswap adapter is deployed on Hedera testnet…". Uniswap isn't on Hedera, so this implies a plan that doesn't exist. On Hedera show "Swap venue: demo swap at the Chainlink price". Show the Uniswap pool-safety card on Base only, as "Pool safety checks: not deployed yet."
- **P3 · copy · must-fix.** "VAULT INVARIANTS · 5 rules on" is jargon. Use "Always on · 5 vault rules". The list itself is great.
- **P4 · copy · nice-to-have.** "Relaxed: Above Farmhand limit … Hosted Farmhands hold above 1% spread while Chainlink is on" becomes "Farmhands won't trade at this setting." Also "Presets keep Chainlink and pool checks turned on within contract limits." can go.
- **P5 · copy · nice-to-have.** "Ignore prices older than 1500 minutes · 25 hours" plus "Feed heartbeat is 1440 minutes" becomes "Refuse prices older than 25 hours. This feed updates once a day."

### 2.7 Vault, Permissions tab (`vault-hedera-permissions-1440.png`)

- **VP1 · copy · must-fix.** "Grant #2 … The operator may swap up to 0.00198275 tWBTC for tUSDC per trade … The Chainlink price floor allows up to 2.00% below the oracle value." Replace with:
  > Weathervane · sell permission
  > Up to 0.00198275 tWBTC per trade. Up to 0.00991375 tWBTC in total.
  > Up to 4 trades every 6 hours. Ends Jan 3, 2027.
  > Price check: up to 2% below Chainlink for the pair.
- **VP2 · copy · nice-to-have.** "Cumulative spend on this grant / Input-token spend / Executions this window / No window open: the next execution starts one" becomes "Used: 0.0025 of 0.00991375 tWBTC" and "Trades left now: 4 of 4".

### 2.8 Hire `/permissions` on the Base vault (`permissions-base-1440.png`)

- **R1 · copy · must-fix.** The same message appears twice in a row: "Trench Digger is already working on this vault. Signing below replaces Trench Digger's 3 permissions…" in a banner, then again in the card body (`crop-permissions-duplicate-banners.png`). Keep it in the card only.
- **R2 · copy · must-fix.** The pace is stated three ways (`crop-permissions-pace-numbers.png`): "Buys 50 tUSDC on dips, up to 2 buys a day", "Waits 12h between buys" and the Standard preset's "4 trades / 6h". In the agreement, split them explicitly:
  > Trench Digger's rule: at most 2 buys a day, 12 hours apart.
  > Your vault's hard limit: 4 trades every 6 hours.
- **R3 · copy · must-fix.** The agreement says "Every trade clears your vault's Chainlink price check within 1.00% spread.", while the vault's Permissions tab says 2.00% for the same setting. Use the pair figure everywhere: "Price check: up to 2% below Chainlink."
- **R4 · copy · nice-to-have.** Two stop buttons, "Stop permissions" in the header and "Stop Trench Digger" in the banner. Keep one, "Stop Trench Digger".
- **R5 · copy · nice-to-have.** "Current on-chain strategy settings: Trench Digger · trench-digger-2.0.0. Signing a new hire records updated settings on-chain." Drop this line, or move it to the fine print.
- **R6 · layout · nice-to-have.** The eyebrow "ONE SIGNATURE · REPLACE PLAN ·" ends with a dangling separator, and it repeats the "One-signature replace" badge. Remove one.
- **R7 · copy · nice-to-have.** "Zero sell permission signed." becomes "No sell permission." "Adds sell permit" becomes "Adds a sell permission". "Buy 50 tUSDC of tWBTC on dips" becomes "Spend 50 tUSDC on tWBTC per dip".
- **R8 · copy · nice-to-have.** "The plan ends on Jan 4, 2027. Your tokens stay in your vault until you withdraw." appears 4 times on the page. Keep it in "How it ends" and in the agreement.
- **R9 · copy · nice-to-have.** The Busy preset shows "2000 tUSDC budget" while the vault holds 980. Cap the preset at the vault balance, or say "more than your vault holds".
- **R10 · layout · nice-to-have.** The "Hold until you withdraw" card stretches to the height of the Take-profit card and leaves about 250 px of blank space. Align it to the top, or put the two options in tabs.
- **R11 · copy · check.** This page's Trench Digger triggers, "drops 3% in a day" and "8% below its 7-day high", differ from the docs defaults: 5% in 24 hours, 15% below the 30-day high, 7% below the 20-day average. That is fine if these are the vault's saved settings. Then label them "Your current settings", so judges don't read them as a contradiction.

### 2.9 Activity `/activity` (`activity-1440.png`, `crop-activity-held-rows.png`)

- **A1 · layout · must-fix.** Twenty rows of "Farmhand held / Held. The last buy was less than 6 hours ago. Next buy can happen after Dec 5 07:56 UTC." come before the trades. Group runs of holds into one row: "Trench Digger checked 53 times · waiting for a dip". Put "Vault activity" with the trades first.
- **A2 · copy · must-fix.** "Farmhand held / Held." stutters, and the row says "Farmhand" instead of the agent's name. Use "Trench Digger waited · last buy under 6 hours ago."
- **A3 · copy · must-fix.** The badge "Verified by the Farmhand's key" here becomes "Signed by Trench Digger" on the vault page. Pick one: "Signed by Trench Digger ✓".
- **A4 · copy · nice-to-have.** "Farmhand claims. The on-chain ledger is the record of trades." becomes "What the agent says it did. The chain is the final record." The "Grant #5" filter becomes "Permission: Trench Digger buys".
- **A5 · copy · nice-to-have.** "Grant #5; enforced minimum 0.00022869 tWBTC" becomes "Price check minimum: 0.00022869 tWBTC". Also "You set permissions · 2 permissions … Expand contract details to inspect each on-chain step." can be cut to "You hired Trench Digger".
- **A6 · copy · nice-to-have.** The loading line "Checking the vault's factory origin…" becomes "Checking this is a real Frog Farm vault…".

### 2.10 Connect `/connect` (`connect-1440.png`). PR #98 rebuilds the flow, so light notes only.

- **K1 · copy · nice-to-have.** "Base and Hedera share the vault's permission logic; deployments and tokens are configured per chain." is developer copy. Delete it.
- **K2 · layout · nice-to-have.** The Base mainnet and Hedera mainnet cards look selectable. Grey them out with "Not deployed".

### 2.11 Settings `/settings` (`settings-1440.png`)

- **S1 · layout · nice-to-have.** Internals sit in the main view: "Log scan 20000 blocks per request", "Scan request limit 2000 requests per factory scan, retries included", "Origin check Up to 400 log requests…". Put them behind a "Technical details" toggle.
- **S2 · copy · nice-to-have.** The mainnets say "Coming soon", which is a promise; other pages say "Not deployed yet". Use "Not deployed" everywhere. Also hide the "Use Base" and "Use Hedera mainnet" buttons.
- **S3 · copy · nice-to-have.** "Sequencer uptime feed: Not deployed yet" on Base Sepolia reads as something missing. Use "Not used on testnet".
- **S4 · copy · nice-to-have.** "Alerts fire only for factory-verified vaults owned by your connected wallet after on-chain receipt verification." becomes "Alerts only for your own vaults, after the trade is confirmed."
- **S5 · copy · nice-to-have.** Sign-in copy elsewhere says "Sign this message to unlock your private agent details". "Unlock" is a filler word. Use "to see your private agent details".

### 2.12 Agents and test funds (being rebuilt, light only)

- **B1 · copy · must-fix.** On /agents, "Your agent can read anything and follow any strategy" overclaims and sounds like hype. Use "Your agent picks the strategy. Your vault sets the limits." Everything else is in `BYO-UX-AUDIT.md`: 871 words, 7 code blocks, duplicate cards.
- **B2 · narrative · must-fix.** When PR #98 makes test funds connect-first, the faucet clip in the video still shows "paste a wallet address… No wallet signature needed." The rewritten VO line in section 4 avoids describing the mechanics, so it stays true either way. Also check that the PR #98 copy keeps "Test tokens have no real value".

### 2.13 Docs (`docs-1440.png`, `docs-what-1440.png`, `docs-390.png`)

- **D1 · layout · must-fix.** Docs home lists every guide 3 times: the sidebar, "Start here" and "All guides". Keep the sidebar plus "Start here" with 4 cards, and drop "All guides".
- **D2 · copy · must-fix.** "Plain guides to your vault … Every rule is written in plain words and paired with interactive diagrams." is self-praise. Use "How your vault, your agent and your limits work." On the FAQ card, "Unified term guide plus direct answers…" becomes "Terms and short answers."
- **D3 · copy · must-fix.** The safety page says "the live Chainlink price". The Hedera test feed is about 12 hours old. Use "the latest Chainlink price".
- **D4 · copy · must-fix.** "gap" in "2.0% allowed gap" and "2.0% GAP", and "floor" in "Test the price check floor", "Chainlink price floor". Apply the glossary: spread and Price check.
- **D5 · copy · nice-to-have.** "guarded adapter" and "plain adapter" appear about 10 times on the safety page. Define once: "An adapter is the contract that sends your trade to a market." Or say "Uniswap pool checks, not deployed yet".
- **D6 · copy · nice-to-have.** "for 72 hours after major crypto shocks" is vague. The README says it precisely: "for 72 hours after a large exchange hack". Use that in the app, docs and hire page.
- **D7 · copy · nice-to-have.** Weathervane risk: "its past edge came from a few large trend moves that may not repeat". "Edge" is trader jargon and hints at profit. Use "Its best past results came from a few big trends. Those may not repeat."
- **D8 · copy · nice-to-have.** Slugs don't match titles: `/docs/the-agents/` is "The Farmhands", and `/docs/hiring-an-agent/` is "Permissions". Fix only if redirects are cheap.
- **D9 · copy · nice-to-have.** The trade-journey diagram states the outcome 3 times: the step text, "Executed. The bought tokens stay inside your vault…", and "Trade executed inside your vault. Every check passed…". Keep the green box only.

---

## 3. README on GitHub

The engineering content is strong and unusually honest: the proof tables, "Not built", the AI usage counts. The problem is the order and density. The first screen doesn't sell, and the strongest material sits below 3 walls of text.

- **R-1 · copy · must-fix · opening.** Current: "Frog Farm is a DeFi smart vault that lets owners delegate specific on-chain actions to automated strategies. Each strategy, called a Farmhand, operates under permissions the vault enforces." It's generic, doesn't match the pitch, and defines Farmhand as a "strategy" while the app calls it an agent. Replace with:
  > # Frog Farm
  > Let an agent trade for you without handing it your money.
  > Your tokens stay in your own vault contract. The agent can only make the trades you allow, and the vault checks every limit on-chain.
  > Bring your own AI agent, such as Claude Code or OpenCode, or hire a Farmhand, an automated trading agent we run.
  >
  > **Live on Hedera testnet and Base Sepolia:** https://frogfarm.xyz · **Demo video:** <link> · Testnets only. Test tokens have no real value.
  > Agents can lose money. Your vault limits how much.
- **R-2 · layout · must-fix.** There is no image. Add one hero screenshot under the intro: the Weathervane vault top, or the home hero. Add a "Try it in 3 minutes" list: 1. Open frogfarm.xyz and pick Hedera testnet. 2. Get test funds. 3. Create a vault and deposit. 4. Hire Weathervane, or paste the skill prompt into your agent.
- **R-3 · copy · must-fix.** The second paragraph is 90 words with a semicolon, a parenthesis and a cross-reference. Turn it into bullets:
  > - You deploy a vault and deposit tokens. Only you can withdraw.
  > - You sign a permission for one agent: which tokens, which route, how much per trade and in total, how often, and until when.
  > - Every trade must also fill near the Chainlink price, or the vault reverts it.
  > - Revoke the permission and the agent's next trade fails.
- **R-4 · copy · must-fix.** The Base Sepolia table cell is a 50-word hedge: "Bring-your-own agents are `live` in the manifest and can pair and trade; no public check-in intake runs here yet, so their signed reports are not delivered". Replace with "Vaults, Farmhands, bring-your-own agents. BYO signed reports are not collected here yet." Move the keeper sentence from the venue cell to the Base section.
- **R-5 · copy · must-fix.** The BYO paragraph carries process noise: "Indexer-backed agent proposals, PR #67, and the web app's pairing and inbox screens with their browser checks, PRs #56 and #54, are merged… The Hedera proof below ran before PRs #45 and #50 merged… commit `aad4074`… on a preview build". Judges don't need PR numbers. Cut it to "The Hedera proof below was run with an agent binary built from commit `aad4074`. A scripted MetaMask driver signed as the testnet owner."
- **R-6 · layout · must-fix · order.** Today the order is How the agents decide, an 8-step wall, then Proof. Move "Proof on Hedera testnet" and the Base Trench Digger row directly after the intro. They are the most convincing thing in the repo. Then Guardrails, then the pipeline.
- **R-7 · copy · must-fix.** The Weathervane bullet says "Holds 60 percent of its field in the asset". "Field" is an internal farm metaphor that's never defined. Use "of its budget".
- **R-8 · copy · must-fix.** The README mixes permit, grant and permission. Use "permission" in prose, and "grant" only for the contract struct ("grant 8"). Also put the app's label in the heading, "Chainlink price floor" becoming "Price check (Chainlink floor)", so README and UI match.
- **R-9 · copy · nice-to-have.** "Blue Chip (Stock Trader)" gives two names for something unbuilt. Use "Blue Chip: tokenized stocks, not built, needs Base mainnet."
- **R-10 · copy · nice-to-have.** The Guardrails intro, "The first five are enforced by the vault contract… The sixth is enforced by the hardened contract on `main`, PR #82, and so applies only to vaults from a factory deployed after it…", plus the 200-word price-floor bullet are too dense. Keep 1 line per guardrail and link design.md for the opt-out rules.
- **R-11 · copy · nice-to-have.** The paragraph on Hedera tWBTC sharing an address with the Base Sepolia adapter is trivia. Move it to `deploy/README.md`.
- **R-12 · copy · nice-to-have.** The end of the README repeats "See design.md for the vault, Farmhands, and chain integration plan." The Architecture list already links it. Drop the line.
- **R-13 · copy · nice-to-have.** AI usage says "Not every review was posted to GitHub: on 5 December, 9 of the 57 merged pull requests … record a review verdict there." Keep the honesty but tighten: "Each PR was reviewed by a separate agent; 9 of 57 have the verdict posted on GitHub."
- **R-14 · copy · must-fix · repo meta.** The GitHub description, website and topics are empty. Description: "Agents trade from your own vault, only inside limits you sign on-chain. Live on Hedera testnet and Base Sepolia." Website: https://frogfarm.xyz. Topics: hedera, base, uniswap, chainlink, ai-agents, mcp, defi.

---

## 4. Video narrative

### 4.1 Findings on the SCRIPT.md "Final cut"

- **S-1 · narrative · must-fix.** There are two scripts. SCRIPT.md "Final cut" is 3:35 with 12 beats and clip `final-4-byo.mp4`. VOICEOVER.md is 3:41 (221.4 s) with 13 beats, including the terminal and app beats. `timeline.json` `final` and `voiceover.sh` use the 3:41 cut. The owner could read the wrong one. Mark SCRIPT.md "Final cut" as superseded, or paste section 4.2 into both.
- **S-2 · narrative · must-fix.** No line says the test tokens have no real value. Say it once, in the faucet beat.
- **S-3 · narrative · must-fix.** Beat 3, at 0:17, packs about 30 words into 10 s: "…the limits you sign: the pair, the caps, the budget, the rate and the end date." The list is a tongue twister. Cut the list; the hire beat shows it.
- **S-4 · narrative · must-fix.** Beat 10, Base, packs about 85 words into 36 s, with "5.53 percent", "Uniswap v3 swap paying the vault" and "kept near Chainlink by a keeper". "Keeper" is jargon, and "five point five three percent" is hard to say. Use "five and a half percent", and drop "keeper".
- **S-5 · narrative · must-fix.** Jargon to remove: "custom AI runner" (beat 4), "paired through the hosted skill" (beat 9), "The trend is off" (beat 7), and "simulates the exact call" (beat 6). Use "your own agent", "reads our skill file", "Bitcoin fell below its trend" and "simulates the exact transaction".
- **S-6 · narrative · nice-to-have.** "What it's worth today and what I put in both come from the chain and Chainlink" is hard to say. Split it into two short sentences.
- **S-7 · narrative · nice-to-have.** The SCRIPT notes say "AI is said twice". On a pitch, once is cleaner. Section 4.2 uses it once, in the terminal beat, which is where it means something.
- **S-8 · narrative · check.** In the Weathervane beat the screen shows "Up $12.44 since hire" (finding V2). Don't comment on it. If V2 lands before re-recording, the frame will be clean.

### 4.2 Rewritten voiceover for the 3:41 rough cut

Timings come from `timeline.json` `final`, with 0.4 s crossfades. The budget is about 130 wpm with pauses. The total is about 435 words, roughly 200 s of speech in 221 s. "frogfarm dot xyz" is spelled out for reading.

| Time | On screen | Say | Words |
|---|---|---|---|
| 0:00–0:06 | Title | What if a trading agent could never run off with your money? | 12 |
| 0:06–0:15 | Raw keys vs. limits | Most trading bots want your private key. One bug or one leak, and the wallet is empty. | 17 |
| 0:15–0:24 | Your vault, on-chain limits | Frog Farm flips that. Your money stays in your own vault. The agent gets only the limits you sign. | 19 |
| 0:24–0:38 | Home page | This is the live site. Bring your own agent, like Claude Code or OpenCode. Or hire a Farmhand, our ready-made agent. Pair it. Sign its limits. Watch it trade. | 28 |
| 0:38–0:48 | Test funds | To try it, get free test funds. Test dollars, test Bitcoin and gas. None of it has real value. | 18 |
| 0:48–1:22 | Hire Weathervane, MetaMask, Reject | I hire Weathervane, a fifty-day trend follower. I pick test Bitcoin, standard settings, a hundred test dollars, and thirty days. / The agreement shows every number I sign. Up to a hundred per buy. A hundred in total. And an end date. / Before my wallet opens, Frog Farm simulates the exact transaction. / MetaMask shows one transaction, to my own vault. I reject it. Nothing is sent. | 64 |
| 1:22–1:46 | Weathervane vault | This vault already has Weathervane working. / Balances come from the chain. Dollar values come from Chainlink. / Every check it makes is signed, and my browser verifies the signature. / Test Bitcoin fell below its trend, so it sold to cash and waits. Each sell shows its reason. | 47 |
| 1:46–1:52 | Protections tab | Every trade must fill near the Chainlink price, or the vault blocks it. | 13 |
| 1:52–2:31 | Terminal, variant A or B below | | 75–79 |
| 2:31–2:43 | Agent's activity in the app, variant A or B below | | 16–20 |
| 2:43–3:18 | Base Sepolia, Trench Digger, BaseScan | Now Base Sepolia, and a Farmhand called Trench Digger. It buys dips. / Test Bitcoin fell five and a half percent in a day, past its five percent trigger. So it signed that decision, and bought ten test dollars' worth. / On BaseScan, the trade succeeded. The logs show a Uniswap swap, paying my vault. / The pool is our own. Public test pools are priced far from Chainlink, so the vault refuses them. | 71 |
| 3:18–3:33 | Agents, templates, SKILL.md | To bring your own agent, start at Agents. There are starter templates for Claude Code and OpenCode. Your agent reads one skill file first. It lists what it must never do. | 31 |
| 3:33–3:41 | Outro | Agents can lose money. Your vault limits how much. Try it on testnet, at frogfarm dot xyz. | 16 |

**Bring-your-own-agent beat, 1:52–2:31, about 40 s**

Variant A, the practice-mode run, matches `final-8-byo-terminal-practice.mp4`. The clip ends with "nothing was signed or submitted".
> Now my own AI agent. OpenCode, running DeepSeek, in an empty folder. I type one line: check my vault and run one tick.
> It verifies the skill files. It reads my vault and its limits. Then it checks the Bitcoin price and the news.
> Bitcoin is about a quarter below its weekly high. But it bought less than a day ago, so its own rule says wait.
> It holds. This is practice mode, so nothing is signed or sent.

Variant B, the live trade. Read it only if the live take is swapped in, and match the chain and outcome to the screen.
> Now my own AI agent. OpenCode, running DeepSeek, on a signed build. I tell it: go live, and run one tick.
> It verifies the skill files and the build. It reads my vault and its limits. Then it checks the Bitcoin price and the news.
> Bitcoin is well below its weekly high, and the news is quiet. So it buys, inside its limit.
> It simulates the trade, sends it on Hedera testnet, and signs its report.

If the live take ends in a hold, replace the last two sentences with: "But its rule says wait. So it holds, and signs a hold report. No trade is sent." Never say it bought unless a transaction hash is on screen.

**App follow-up, 2:31–2:43, about 12 s**
- After A: "Earlier, this same agent made a live trade on this vault. Here is its signed decision, checked in my browser."
- After B: "And here is that trade in the app, with its signed report, checked in my browser."

If the 3:35 cut with `final-4-byo.mp4` is used instead, read it as one 21 s beat: "Now my own AI agent, DeepSeek in OpenCode. It works inside the same signed limits. Here is its signed decision, and the trades it made on Hedera testnet. Frog Farm doesn't run it. The vault still enforces every limit."

**Honesty checks for this script.** It promises no profit. Test value is stated once and the risk line is in the outro. "Live price" is never said over Hedera frames. The only DEX swap claimed is the Base Uniswap one. "AI" is said once.

---

## 5. Must-fix count by area

| Area | Must-fix | Nice-to-have |
|---|---|---|
| Global glossary and nav footer (2.0, N5) | 2 | 4 |
| Home (2.2) | 4 | 6 |
| Farmhands (2.3) | 5 | 6 |
| /configure (2.4) | 3 | 1 |
| Vault Overview (2.5) | 7 | 8 |
| Vault Protections (2.6) | 3 | 2 |
| Vault Permissions tab (2.7) | 1 | 1 |
| Hire /permissions (2.8) | 3 | 7, plus 1 check |
| Activity (2.9) | 3 | 3 |
| Connect and Settings (2.10, 2.11) | 0 | 7 |
| Agents and test funds, light (2.12) | 2 | 0 |
| Docs (2.13) | 4 | 5 |
| README (3) | 9 | 5 |
| Video (4.1) | 5 | 2, plus 1 check |
| **Total** | **51** | **57** |
