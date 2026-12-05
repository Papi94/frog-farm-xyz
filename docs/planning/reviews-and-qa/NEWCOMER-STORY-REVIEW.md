# Frog Farm newcomer and story review

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.

Reviewer: independent newcomer pass, 2026-12-05, about 06:20 to 06:45 UTC. Review only. Nothing was edited, no wallet was connected, nothing was signed.
Live site: https://frogfarm.xyz at 1440 and 390 px, cold (no wallet, empty localStorage).
README: GitHub `main` as served by the API at 06:40 UTC. Script: `demo-kit/SCRIPT.md` "Final cut", `demo-kit/VOICEOVER.md`, and COPY-AND-UI-REVIEW.md section 4.2.
Screenshots: a local screenshots folder (not published).

This does not repeat COPY-AND-UI-REVIEW.md. That review fixes the wording line by line. This one asks whether a stranger understands the product and believes it.

---

## 1. Verdict

A newcomer who watches the video gets the idea, because the video opens with the problem ("a bot that can never run off with your money"). A newcomer who opens the site or the README first does not, because neither says that sentence: the site opens with "Bring your own agent" and the README with "a DeFi smart vault that lets owners delegate specific on-chain actions". The story breaks hardest at the second click: with no wallet, Vault, Permissions and Activity all dead-end at "Connect to see your vaults", and nothing on the site or in the README links to the two live demo vaults, so a judge never sees the product working. When a judge does reach a vault, the first screen is a portfolio tracker; the agent starts one screen down and its limits three and a half screens down, so the thing that makes Frog Farm different is the hardest thing to find. Finally, the central claim, that the vault refuses anything outside the limits, is asserted everywhere and shown nowhere: every live example and every video beat is a trade that succeeded or a trade that did not happen.

---

## 2. Newcomer journey log

Each step: what I think the product is, what I think I should do next, what confuses me.

| Step | Page | I think this is | I think I should | What confuses me |
|---|---|---|---|---|
| 1 | Home, 1440 (`01-home-1440-fold.png`) | A place to plug in a trading bot. I don't know why I would. | Unclear. "Connect your agent" (I have none), "Try a ready-made agent", or the step bar's "Connect wallet". | The H1 "Bring your own agent" is an instruction, and it never says what I get. "On-chain vault" is used before a vault is explained. Nav order is Agents, Home, Vault, Permissions. No link shows me the thing running. |
| 2 | Home, 390 (`20-home-390-fold.png`) | Same. | "Connect wallet", now the top button. | The H1 starts at y=427. Header, nav and step bar take half the first screen. |
| 3 | Agents (`02-agents-1440-fold.png`) | A developer setup page. | Paste a JSON block into a config file. | "Pair", "4-word check", "runner", "MCP", "hosted skill", "pinned manifest" all arrive before I know what a vault is. Being rebuilt in PR #100, so story level only: this page assumes I already bought the idea. |
| 4 | Pair (`03-agents-pair-1440-fold.png`) | A form waiting for a link I don't have. | Go back. | "Run propose_permission from your own agent" is the first instruction. A dead end for anyone without an agent already running. |
| 5 | Farmhands (`04-farmhands-1440-fold.png`) | The clearest page so far: two bots I can hire, with what they do, how they end and the risk. | "Hire Weathervane". | Reached only through an Agents sub-tab called "Ready-made agents". The home step bar says "Hire a Farmhand" but no nav item says Farmhand. Halfway down, the whole bring-your-own setup block with JSON repeats. |
| 6 | Vault, cold (`05-vault-cold-1440-fold.png`) | A locked door. | Connect a wallet, or leave. | "Your vaults come from the factory's VaultCreated events." No example vault is offered. Permissions (`06-…`) and Activity (`07-…`) show the same card. |
| 7 | Hedera demo vault (`11-vault-hedera-1440-fold.png`, `…-screen2.png`) | A portfolio page: $624.13, down $2.53, four money tiles. | Scroll. | It says "YOUR VAULT" and "Back to your vaults" but it is not mine. The agent starts at y=980. Its limits ("Plan rule") are at y=3293 of 5751. "0 tUSDC of 500 tUSDC budget used · 2 on-chain fills" looks like a contradiction (the fills were sells). "Day 1 of 30" with a Bitcoin price 35% under its average makes me wonder whether these are real prices. |
| 8 | Vault, Permissions tab (`13-vault-hedera-permissions-fold.png`) | The actual product: per trade, total, 4 per 6 hours, end date, used and remaining. | Nothing. This is the proof. | It is the fourth tab. The nav item also called "Permissions" goes somewhere else, to a hire form titled "Set up your plan". |
| 9 | Base demo vault (`12-vault-base-1440-fold.png`) | Same as step 7, with buys this time. | Scroll. | Opened cold from a link, before I picked Base Sepolia, it says "Unverified vault. There is no contract at this address." (`12-vault-base-wrongchain-cold.png`). The link carries no network. |
| 10 | Activity (`14-activity-hedera-fold.png`) | A log. | Click a transaction. | Fine once I am here. It is the "proof" stage and it works. |
| 11 | Docs, "What Frog Farm is" (`15-docs-what-fold.png`) | Now I get it. Vault, agent, permissions, protections, reports, in that order, in six bullets, then a diagram that shows a blocked trade. | Wish I had started here. | The only place a blocked trade appears is labelled "Interactive illustration · Not live data". |

What is real and what is testnet is clear within 10 seconds on every page: the "Hedera testnet · Live testnet" pill, "Testnet USD · no real value", "Not deployed yet" on the mainnets. That part works. The one gap is that test prices are not labelled as test prices next to the number (step 7).

Concept order, as each surface delivers it:

| Surface | Order |
|---|---|
| Video | problem, vault, limits, agent, proof |
| Docs guide 1 | vault, agent, limits, protections, proof |
| Home hero | agent, limits, proof. The vault is never introduced. |
| Home step bar | wallet, vault, deposit, agent. Limits are missing. |
| Vault page | money, agent, proof, limits |
| README | vault, limits, 8-step pipeline, agents, proof |

The video and the docs agree with each other. The home page and the vault page are the two that need to be pulled into line.

---

## 3. Top 8 changes, ranked

### 1. Give the wallet-less judge a door into a live vault. Easy (links and copy)

**Where:** Home hero; the "Connect to see your vaults" empty state on /vault, /permissions and /activity; the README intro.

**Problem:** A judge with 3 minutes will not install a wallet. Today the natural path home, Vault ends at a locked card, and the README's proof links go to raw JSON (see change 6). The Hedera demo vault opens cold with no wallet and no setup; I tested it.

**Fix:**
- Home, third hero button, or replace the "Connect wallet · Browse starter templates" text links: **"See a live vault"** linking to `/vault/?vault=0x0e68d916d13aca69f8138c1f234716a6a8a5f74a`.
- Empty state, replace "Connect the owner wallet. Your vaults come from the factory's VaultCreated events." with:
  > Connect your wallet to see your vaults.
  > No wallet? Look at a live example: Weathervane on Hedera testnet.
- README, under the intro: "**See it working, no wallet needed:** [Weathervane's vault on Hedera testnet](…)".
- Link only the Hedera vault for now. The Base vault link shows "Unverified vault. There is no contract at this address." unless Base Sepolia is already selected, because the URL carries no network. Putting the network in the link is the proper fix, and it is the bigger one.

### 2. Lead the home page with the promise, and use the same sentence everywhere. Easy (copy)

**Where:** Home H1 and `<title>` ("Frog Farm · Bring your own trading agent"), README line 1, GitHub description, video title card.

**Problem:** Four surfaces give four different descriptions. Only the video states why anyone would want this. "Bring your own agent" tells me what to do before telling me what I get.

**Fix:** One sentence, used on all four:
> **Let an agent trade for you. It can never run off with your money.**

Home sub-line:
> Your money stays in a vault only you can withdraw from. An agent gets only the limits you sign: how much, how often, until when. Bring your own AI agent, or hire one of ours.

"Bring your own agent" then becomes the label on the first button, where it already is.

### 3. Put the limits at the top of the vault page. Easy (ordering) if the header can take one row; otherwise copy only

**Where:** Vault overview, directly under the "Worth today" header and above the four money tiles.

**Problem:** The page reads as a portfolio tracker. The limits, which are the product, sit at y=3293 of 5751 at 1440, and in the fourth tab. In the video this page is on screen for 24 seconds while the voice talks about limits that are not visible.

**Fix:** One row, using data the page already has:
> **Weathervane can:** spend up to 100 tUSDC per trade · 500 tUSDC in total · 4 trades every 6 hours · until Jan 3, 2027.
> **Weathervane cannot:** withdraw, change its limits, or trade any other token.
> Used so far: 0 of 500 tUSDC · See limits →

If moving a block is too risky today, move the existing "Plan rule" block (buy budget, sell budget) to sit directly under the "Active Farmhand plan" card. Also change "0 tUSDC of 500 tUSDC budget used · 2 on-chain fills" to "2 sells so far · 0 of 500 tUSDC buy budget used".

### 4. Show one refused trade. Easy if a failed transaction already exists, bigger if one must be made

**Where:** README proof table, the Protections beat of the video, the docs trade-journey diagram.

**Problem:** The pitch is "the vault refuses anything outside the limits". Every piece of evidence is a trade that went through. The only refusal a judge can see is a diagram marked "Not live data". The README says public Base Sepolia pools are blocked by the price check and points to FEEDBACK.md for the numbers, but links no transaction. I did not find a recorded failed transaction; I did not search the deploy records exhaustively.

**Fix:**
- If a reverted transaction exists (a buy through the public Base Sepolia pool, or a trade over the cap), add one row to the README proof table: "**Refused:** buy through the public pool, 3x off the Chainlink price. The vault reverted it." with the explorer link, and link the same transaction under the docs diagram: "A real refused trade: …".
- If none exists, one over-the-cap call from the demo operator against the demo vault produces it. That is a signing action for the owner, not something this review did.
- Video, voice only: move the refusal to the front of the Base beat instead of the last subordinate clause. "On Base Sepolia the public test pools are priced far from Chainlink. The vault refuses to trade there. So we run our own pool, and here is Trench Digger buying a dip through it."

### 5. Reorder the video so something happens before 2:43. Easy (ordering in `timeline.json`, then re-assemble)

**Where:** `timeline.json` `final`; VOICEOVER.md.

**Problem:** Heard without the picture, the middle of the video is three non-events in a row. 1:22 "I reject it. Nothing is sent." 1:46 "it sold to cash and waits." 2:31 "it holds… nothing is signed or sent." The first trade a judge hears about that ends in a visible transaction is at about 2:55. A judge who stops at 2:00 has heard the product do nothing.

**Fix:** Move the Base beat (Trench Digger, BaseScan) to directly after the hire beat, before the Weathervane vault. New order: problem, vault and limits, home, test funds, hire, **Base trade with explorer**, Weathervane vault, protections, own agent, agents page, outro. Then give the reject a reason, because unexplained it sounds like a failure:
> "I'll stop here, so this demo wallet stays clean. Here is a vault where the same signature went through."

If variant A (practice mode) stays, say why up front: "First in practice mode, where nothing is sent."

### 6. Make the README's proof clickable by a human. Easy (links)

**Where:** README "Proof on Hedera testnet" table and the three indexer links.

**Problem:** Every Hedera proof link goes to `testnet.mirrornode.hedera.com/api/v1/contracts/results/0x…`, and the vault links go to `indexer-hedera.frogfarm.xyz/v1/vaults/…/activity`. Both return raw JSON. A judge who clicks the best evidence in the repo gets a wall of JSON. The app itself already links the same transactions to `https://hashscan.io/testnet/tx/0x…`.

**Fix:** Change the transaction links to the HashScan form the app uses. Change the vault links to the app's vault page (Hedera only, see change 1) and keep the indexer link as a secondary "raw data" link. The Base table already uses BaseScan and is fine.

### 7. Make the nav tell the story in order. Easy (labels and order), light touch because PR #100 is rebuilding Agents

**Where:** Main nav (Agents, Home, Vault, Permissions, Docs, Settings) and the home step bar.

**Problem:** Agents comes before Home. "Permissions" in the nav opens a hire form titled "Hire a Farmhand · Set up your plan", while the real permissions are a tab inside Vault. "Farmhand" is in the step bar but in no nav item. The step bar (wallet, vault, deposit, hire) never mentions limits, which is the step that matters.

**Fix:** Order: **Home, Vault, Agents, Docs, Settings**. Rename the nav item "Permissions" to **"Hire"**, or fold it into Agents, so the word "Permissions" means one thing. Step bar step 4: **"Add an agent and sign its limits"**.

### 8. Say the prices are test prices, next to the price. Easy (copy)

**Where:** Vault header line "Chainlink prices 18:36 UTC · 12h ago · tWBTC $44,729.42", and the report line that says the close is 35.63% below the 50-day average.

**Problem:** "Testnet USD · no real value" covers the money. It does not cover the market. A judge sees Bitcoin at $44,729, 35% below its average, last updated 12 hours ago, on a product that claims live Chainlink checks, and concludes either that the feed is broken or that the numbers are invented.

**Fix:**
> Test price feed · tWBTC $44,729.42 · updates about once a day · not the real Bitcoin price

One line in the video's Weathervane beat does the same job: "These are test prices, so test Bitcoin moves more than the real thing."

---

## 4. Where I disagree with the Opus review

1. **H3 keeps the H1 "Bring your own agent" and rewrites only the sub-line.** The H1 is the problem. Opus's own README opening (R-1, "Let an agent trade for you without handing it your money") is the right sentence, and it should be the home H1 too. See change 2.
2. **H2 says keep two buttons, "Connect your agent" and "Hire a Farmhand".** Both lead a wallet-less judge to a dead end. The third button, "See a live vault", is worth more than either. See change 1.
3. **The glossary drops "ready-made agent" in favour of "Farmhand".** For a newcomer "ready-made agent" is the plain term and "Farmhand" is the brand term. Opus's own script writes "hire a Farmhand, our ready-made agent", which is the right pattern. Keep "Farmhand" as the name and pair it with "ready-made agent" at the first mention on every page, including the /farmhands title: "Farmhands: ready-made agents we run for you".
4. **The glossary picks "permission" over "limits".** The pitch, the home page and the video all say "limits you sign", and that is the word a stranger understands. Use "limits" in prose and keep "permission" only as the name of the on-chain object and the vault tab.
5. **The rewritten script says "AI" once, at 1:52.** SCRIPT.md notes that the Hedera prize judges an AI agent and says it twice on purpose. I agree with SCRIPT.md. Say "your own AI agent, like Claude Code" in the home beat at 0:24, so the category is clear in the first 30 seconds, and again in the terminal beat.
6. **The rewritten script keeps the clip order.** The wording in 4.2 is better than the Final cut and should be used, but the order still gives three non-events before the first trade. See change 5.
7. **R-6 moves the proof table up.** Agreed, but moving it up makes the JSON links more visible. Do change 6 at the same time.
8. **V2 says keep the header figure as the only result.** The header figure (down $2.53) is market plus agent; "compared with holding" is the agent alone, and it is the number that answers "did the agent help?". If only one survives next to the agent's name, it should be the comparison. Both can stay if each is labelled: "Vault: down $2.53" and "Weathervane vs just holding: $12.44 better".

---

## 5. What I did not check

- PR #98 and PR #100 are not live. Comments on Agents, Pair and test funds are at story level only.
- I did not watch the rendered video. The video notes come from the scripts and `timeline.json`.
- I did not find a recorded refused transaction and did not search every deploy record, so change 4 may be easier than "bigger".
- FEEDBACK.md, which the README cites for the public-pool numbers, was not opened.

---

# Crypto-native pass

Added 2026-12-05 after owner feedback: wallet-less visitors are out of scope. Change 1 above (the door for wallet-less judges) is withdrawn as a design goal; a shareable demo-vault link is still useful to natives, see item 8 here.

Reader for this pass: has MetaMask or Rabby, knows vaults, approvals, Uniswap, Chainlink and session-key-style permissions, and assumes an "AI agent" project is a custodial bot with a landing page until shown otherwise. Still review only: no wallet connected, nothing signed. Reasoned from the live UI, the hosted manifest and the README. Screenshots `30-cn-*` to `34-cn-*` in `fable-shots/`.

## What already works for this reader (keep, and surface)

- **Grant details** on the vault's Permissions tab: operator address, adapter address with explorer link, per-trade cap, total budget, spent, rate limit, expiry in ISO time, "Output recipient: this vault, enforced by both the adapter and the vault". This is exactly the right density. It is collapsed, in the fourth tab.
- **Hire fine print**: canonical settings JSON, settings hash, the exact multicall calldata (2355 bytes), "Copy calldata".
- **Signed report proof**: recovered reporter address, report digest, signed payload hash next to the computed payload hash, "Copy proof as JSON".
- **Signed release**: `manifest.json` carries an ssh-ed25519 release key, `signatureStatus: signed`, a `.sig` file that is served, per-platform SHA-256 of the agent binary, the exact reproducible build command and the source commit.
- **Factory origin check** on every vault, with the `VaultCreated` block.
- The never-do list in SKILL.md is specific and credible ("Never lower minOut, or split a trade to dodge the cap or window").

The pattern: the strongest material for a native is behind "Read the fine print" and "Grant details", while the first screen talks to them like a beginner.

## Top 8 for the crypto native, ranked

### 1. Verified source and a one-line trust statement. Easy (ops plus copy)

**Where:** block explorers; README first screen; docs "Your vault"; vault "Vault details" card.

**What:** A native's first click is vault address, explorer, Contract tab.
- On Blockscout for Base Sepolia, the factory `0x725A…7B16`, the demo vault `0xdaEF…DfaC` and the Uniswap adapter `0x9a65…71E1` are **not verified**. I could not confirm BaseScan or Sourcify (which HashScan uses) either way; check both. Verify the factory, one vault and each adapter on BaseScan and Sourcify for both chains.
- Nowhere in the README, the docs or the app is there a statement on audit status, upgradeability or admin powers. The only mention is "Mainnet vaults await audit and release sign-off" on the Agents page.
- Add this block, with each claim checked against the contracts before it ships:
  > **Trust model.** Unaudited. Testnets only. Each vault is its own contract, deployed by the factory, with source verified on BaseScan and HashScan. No proxy, no upgrade path, no admin key, no pause, no protocol fee. Frog Farm cannot move funds in any vault. The owner can withdraw and make arbitrary calls; an operator can only call `execute` through an adapter the owner enabled.
  > Tests: N unit, N fuzz, N fork (`cd contracts && forge test`).

**Why it matters:** Unverified bytecode ends the evaluation at the first click, regardless of how good the UI is. And "unaudited, no admin, no proxy" stated plainly reads as competence; silence reads as hiding.

### 2. Say what it is in their vocabulary, once, at the top. Easy (copy)

**Where:** README intro; docs guide 1; a "For developers" line on the home hero or footer.

**What:**
> A per-user vault with scoped operator grants. Each grant binds one operator EOA to one adapter, one token pair, an allowlist of route hashes, a per-trade cap, a lifetime budget, a fixed-window rate limit and an expiry. `execute` enforces all of it and sets `minOut` from Chainlink minus a per-token spread in bps. Output can only return to the vault. Revoke is one owner transaction.

**Why it matters:** This reader maps new things onto known ones (session keys, Zodiac Roles, scoped allowances) and decides in ten seconds whether it is real. The current copy ("limits hold on-chain, every move is signed and checked") forces them to dig for the mechanism. This is also where I part from COPY-AND-UI-REVIEW's glossary: do not remove "operator", "grant #", "floor" and bps from the detail layer. Plain words on top, exact terms one click down.

### 3. Decode the calldata they are about to sign. Bigger (small build), with an easy fallback

**Where:** Hire page, "Read the fine print · settings JSON, hash, and calldata".

**What:** The exact calldata is shown as 2355 bytes of hex. Nobody can read that. The receipt of the same transaction already lists the result in the app: `AdapterSet`, `TokenSet` ×2, `GrantCreated` ×2, `GrantRateLimitSet` ×2. Show the same thing before signing, as decoded calls:
> `multicall` on your vault `0x0E68…F74a`, 7 calls:
> 1. `setAdapter(OracleSwapAdapter 0xcfe8…72Ee, true)`
> 2. `setToken(tUSDC, feed 0xb632…B6B5, 100 bps, 90000 s)` …
> 5. `createGrant(operator 0x8959…d05b, adapter, tUSDC→tWBTC, cap 100e6, budget 500e6, expiry 1798997788, routes [0x…])`
> No `approve`. No `transferOwnership`. No ETH value. Target is your own vault.

Easy fallback for today: one sentence above the hex, "This is one `multicall` to your own vault: enable adapter, set 2 tokens, create 2 grants, set 2 rate limits. No token approval, no value.", and state that the simulation result (the `eth_call` the app runs before the wallet opens) is shown with its block number.

**Why it matters:** "What exactly am I signing" is the question. Rabby will show its own simulation; the app's summary has to match it line for line or the native trusts Rabby and distrusts the app.

### 4. State the approval story and the worst case in numbers. Easy (copy), after checking the facts

**Where:** Deposit card (Balances tab); Grant details; docs "Your vault"; README Guardrails.

**What:** "approve" and "allowance" appear nowhere in the app or docs. A native checks revoke.cash after every new dapp.
- If deposit is a plain ERC-20 `transfer` to the vault (the copy "Send tokens straight from your wallet" suggests so), say it: "Deposit is a plain transfer. You never approve Frog Farm for anything. Nothing to revoke on your wallet."
- From the README, already true but invisible in the app: "The adapter approves the router per trade and resets to zero. Adapters hold no balances and no approvals."
- Add one worst-case line to each grant:
  > If this operator key is stolen: it can trade tUSDC→tWBTC only, at most 100 per trade and 500 in total, at no worse than 2% under Chainlink. Loss from bad fills is bounded at about 10 tUSDC, plus normal market moves. It cannot withdraw or change limits.
- Say that the hosted Farmhands share one operator EOA per chain (`0x8959…d05b`, listed as `houseOperators` in the manifest) and that its blast radius is the sum of live grants.

**Why it matters:** The skeptic's real question is not "can it steal" but "what is the maximum I lose if your server is owned". A number answers it; "limits enforced on-chain" does not.

### 5. First 60 seconds after connect: a guaranteed first action, then let them try to break it. Easy part plus a bigger part

**Where:** Post-connect path; home card order; /farmhands default selection; vault page.

**What:** Today the path is create vault, deposit, hire, then wait. The default Farmhand everywhere is Weathervane, which at current test prices sits in cash and does nothing ("Watching", 137 checks, no trade). A native who hires it sees no agent action at all.
- **Easy, ordering:** lead with Trench Digger while the test feed is in a dip. On the Base demo vault it bought on a drop of 18.36% in 24 hours, so a fresh vault should get a first buy at the next 5-minute check. Put it first on the home cards and as the default on /farmhands, with: "At current test prices the first buy is expected within about 5 minutes." Then the 60 seconds read: connect, create, deposit, hire, and a countdown to the first signed check and first fill. This depends on feed conditions at judging time; whoever runs the test feed and pool should keep it there.
- **Bigger, small build, the most convincing thing you could add:** a "Try to break it" panel on the vault page. Four buttons that run `eth_call` with `from` set to the operator, no signature and no gas: trade over the per-trade cap, trade a token not in the grant, send output to another address, call `withdraw`. Each shows the revert with the custom error name and the block number.
- **Easy fallback for the same idea:** a copy-paste snippet in the README and docs:
  > `cast call <vault> "withdraw(…)" … --from 0x8959…d05b --rpc-url https://testnet.hashio.io/api` reverts with `NotOwner`.

  Use the real signatures and error names from `FrogVault.sol`.

**Why it matters:** Natives believe reverts they can reproduce, not diagrams. This also fills the gap in section 3, change 4: the central claim is never shown failing an attack.

### 6. Make the signed report checkable end to end. Easy (links and three rows)

**Where:** Activity, "Signed report proof"; vault overview badges "Signed by Weathervane".

**What:** The proof panel shows a recovered reporter address and matching hashes, then stops. Missing:
- Who says `0xaC64…9549` is Weathervane's reporter? The "Reporter authorization" row is empty in the panel I opened. Link the on-chain authorization (transaction or event) and the grant it belongs to.
- The EIP-712 domain and primary type, so the digest can be recomputed from "Copy proof as JSON".
- The transaction hash the report refers to, linked. In the Activity list, executed rows show "Block 43931595" with no link.
- Say what the signature does not prove: "The signature proves who wrote the report, not that the report is true. The chain is the record." The Activity header has a version of this; the vault badge "Matches your signed settings" does not.

**Why it matters:** "Signed" without a chain of custody for the key is theatre to this reader. One link closes it.

### 7. Label the oracle and the venue honestly, with addresses. Easy (copy and links)

**Where:** Vault header price line; Protections tab; Balances "Price check rules"; Settings.

**What:**
- The header says "Chainlink prices 18:36 UTC · 12h ago" and the max age is 25 hours. A native reads a 12-hour-old price and a 25-hour staleness bound as a broken oracle setup. Say why: "Testnet feed, 24 h heartbeat, max age 25 h. Mainnet would use each feed's own heartbeat."
- Say who operates each feed. If these are Chainlink's own testnet aggregators, link them as such. If any is a mock with the Chainlink interface that the team can set, say "Chainlink-interface test feed, set by us". A native will open the feed address and look at the owner; the label must match what they find. I could not determine which is the case.
- Feed addresses are shown on Protections (`0x058f…9ABd`) but I did not find them among the explorer links. Link them.
- "Sequencer uptime feed: Not deployed yet" on Base Sepolia should say what the contract does on an L2 without one.
- On Hedera the venue is `OracleSwapAdapter`, which fills from the team's own inventory at Chainlink minus 0.5%. The README says so clearly; the app calls it "OracleSwapAdapter · testnet" and the hire page lists Uniswap route formats beside it. Put the README's sentence in the Grant details: "Demo venue. Fills from our inventory at the oracle price less 50 bps. Not a DEX."
- The rate limit is a fixed 6-hour window, and the hire fine print already says "at most 16 trades in any six hours" for two grants of 4. Say "fixed windows; up to 2× across a boundary" so the 4 and the 16 do not look like a mistake.

**Why it matters:** These are the first four things a reviewer of an oracle-gated vault checks. Each has a good answer in the repo and a vague one in the app.

### 8. Raise the density and drop the hand-holding for connected wallets. Easy (defaults and links)

**Where:** Vault page, all tabs.

**What:**
- The vault address in the page header is not an explorer link and the header shows no copy control; the owner address next to it is linked. Link the vault, and show full checksummed addresses on hover or click.
- Open "Grant details" by default, and put a one-row grant summary (operator, pair, cap, budget used, trades left, expiry) at the top of the Overview. This is the same change as section 3, change 3, in native terms.
- Cut what talks down to this reader: "Your wallet will show: Transaction request · Interacting with your vault…", "Before your wallet opens: Every review states what changes…", "Frog Farm never advises when to withdraw, stop, or add funds", five repeats of "Testnet values have no real dollar value". One testnet pill is enough.
- Rename the two labels that hide a standard thing behind the theme: "Vault record · land deed" to "Contract details", "Disable tool" to "Disable adapter". The art and the Farmhand names are fine; natives tolerate a theme when the data underneath is exact.
- Publish the release key fingerprint (`SHA256:YASAMx3d…wXcQ`) in the README and the GitHub repo description or a release note. Today it lives only in `manifest.json` on the same origin it is meant to authenticate, so a compromised site could serve its own key. Add the three-line `ssh-keygen -Y verify` snippet from SKILL.md to the Agents page and the README; right now the signed release is the best-kept secret in the project.
- Put the network in vault links (`?chain=84532`). A Base vault link opened while the app is on Hedera says "There is no contract at this address", which is exactly the kind of thing a native screenshots.
- The app links Hedera transactions as `hashscan.io/testnet/tx/…` while the manifest's template is `…/transaction/{hash}`. Check that both resolve.
- The raw README contains an HTML comment `<!-- TODO(owner): add "The owner's contributions"… -->` at line 210. Invisible when rendered, visible to anyone who opens the file.

**Why it matters:** This reader scans for addresses, links and numbers. Every missing link is a small "why can't I check this", and they add up faster than any copy can offset.

## What they will poke at, in one list

| Poke | Today | Good answer exists? |
|---|---|---|
| Is the source verified? | Not on Blockscout (Base Sepolia). BaseScan and Sourcify unconfirmed. | Do it. Item 1. |
| Audited? Upgradeable? Admin keys? Fees? | Not stated anywhere. | Needs one paragraph. Item 1. |
| What do I approve? | Not stated. | Probably "nothing". Item 4. |
| What if your operator key leaks? | Not stated. One shared EOA per chain. | Bounded by grants. Item 4. |
| Owner can make arbitrary calls from the vault: phishing surface? | README says so. Settings shows "Agent-proposed owner transactions: Off". | Say in docs that an agent can never propose an arbitrary owner call, if true. |
| Who controls the price feed? | Labelled "Chainlink · testnet". | Unknown to me. Item 7. |
| 12-hour-old price, 25-hour max age | Shown without explanation. | Testnet heartbeat. Item 7. |
| Hedera venue is the team's own inventory | Clear in README, soft in app. | Item 7. |
| Base pool is the team's own, re-centred by a keeper every minute | Clear in README. Not in app. | One line on the Base grant: "Our own Uniswap v3 pool, kept near Chainlink by a keeper on testnet." |
| Rate limit window semantics | "4 per 6h" and "16 in any six hours". | Item 7. |
| Does a refused trade exist on-chain? | No example found. | Item 5. |
| Reporter key authorisation | Row present, empty. | Item 6. |
| Deployed testnet vaults predate the hardening in PR #82 | README says so, honestly. | Keep. State in app: "This vault: pre-hardening build" with what differs. |
| Weathervane does nothing after hire | True at current test prices. | Item 5. |

## Where this pass disagrees with COPY-AND-UI-REVIEW.md

- **Glossary.** Removing "operator", "grant", "floor", raw reason codes and bps from the UI is right for the top layer and wrong for the detail layer. Natives search for those exact words. Keep them one click down, with the rule ID (`regime-switch-2.0.0`, `in-cash`) shown next to the sentence, not replaced by it.
- **S1, hide Settings internals** (log scan sizes, RPC URLs, deploy blocks). A native likes that page. Keep it; it shows the app reads the chain directly.
- **V10, hide the Chainlink round ID.** Keep it, as a link to the round, in the detail layer.
- **R5, drop "Current on-chain strategy settings … hash".** Keep it. A settings hash committed on-chain is a selling point for this reader.
