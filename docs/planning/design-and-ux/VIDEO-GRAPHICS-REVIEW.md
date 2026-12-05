# Frog Farm video graphics review

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.

Reviewer: independent pass, 2026-12-05. Review only. Nothing was edited.

Reviewed: the six scenes in `demo-kit/explainers-v2/` (final frames, plus mid-animation frames pulled from `rendered-v2/*.mp4`), the two section cards and two wipes in `demo-kit/transitions/`, against `demo-kit/VOICEOVER.md`, `transitions/SPEC.md`, `timeline.json` (`final`) and `facecam/facecam.json`.

How I judged readability: I viewed every frame at 1920 px and again scaled to 960 px, which is roughly what a judge sees in an embedded player on a laptop. Font sizes come from each scene's CSS.

## Three things to know first

1. **The script does not cover these graphics yet.** `VOICEOVER.md` is still the 3:41 cut. Its first three lines were written for the old title, problem and vault scenes, and it has no line for architecture, two ways, what you can do, the Uniswap path or the two cards. So "fits the script" below means: what line would fit, and how many words the scene's length allows. Proposed lines are sized at about 2.3 spoken words per second.
2. **The face circle is configured for the other corner.** `SPEC.md` and the transitions README reserve the bottom-left 400 x 400. `facecam.json` still has the old cut's timings and puts the face bottom-right in every segment. One of the two has to change before compositing. Both corners are checked below.
3. **The opening is 45.5 seconds of slides before any product.** Welcome 7.5, architecture 16, two ways 11, what you can do 11. The four middle scenes carry about 12 to 18 words per second on screen, four to six times what a viewer can read while listening. The art and layout are good; the problem is the amount of small text.

## Verdicts

| # | Graphic | Length | Words on screen | Words per second | Boxes to parse | Verdict |
|---|---|---:|---:|---:|---:|---|
| 1 | `01-welcome` | 7.5 s | 38 | 5 | 8 | **Keep**, trim chips |
| 2 | `02-architecture` | 16 s | about 190 | 12 | 13 | **Fix** |
| 3 | `03-two-ways` | 11 s | about 140 | 13 | 10 | **Simplify** |
| 4 | `04-what-you-can-do` | 11 s | about 135 | 12 | 9 | **Cut**, or simplify hard |
| 5 | `05-uniswap` | 7.5 s | about 140 | 18 | 8 | **Fix** |
| 6 | `99-outro` | 6.5 s | 25 | 4 | 5 | **Keep**, one accuracy fix |
| 7 | `card-live-demo` | 1.6 s (2.0 in timeline) | 14 | 7 | 3 | **Keep**, drop the subline |
| 8 | `card-farmhand` | 1.6 s (2.0 in timeline) | 10 | 5 | 2 | **Keep**, shorten the title |
| 9 | wipes | 0.6 s | 1 or 2 | n/a | 1 | **Keep** |

Text sizes: titles are 50 to 86 px and card headings 22 to 29 px, which are fine. Body copy is 15 to 20 px and the mono tags are 12 to 14 px. At 960 px playback that is about 8 to 10 px and 6 to 7 px. Body copy and tags are not readable there; card headings are.

---

## Top fixes, ranked

### 1. `05-uniswap`: fix the title, and strip it to headings. Fix

- **Accuracy.** The title "Swaps run through Uniswap." is true only on Base Sepolia. The demo that fills most of the video is on Hedera, where swaps go through the demo adapter, and `VOICEOVER.md`'s own honesty note says so. The Base qualifier is in a 15 px kicker nobody will read. Change the title to **"On Base Sepolia, swaps run through Uniswap v3."**
- **Simple.** 140 words in 7.5 s, and the fourth card only finishes drawing at 4.6 s, so it gets under 3 s. Delete all four body paragraphs. Keep per card: step tag, icon, heading. Keep the arrow labels and the return pill, shortened to **"Output returns to your vault"**. Delete the subtitle under the title; the diagram says it.
- **Footer.** "Uniswap v4 adapter built and fork-tested" reads as shipped. Either delete the footer bar or write **"v3 live on Base Sepolia · v4 adapter fork-tested, not deployed"**.
- **Timing.** With bodies gone, 7.5 s works. If the bodies stay, it needs 12 s.
- **Line (about 17 words):** "On Base Sepolia the swap goes through Uniswap. The vault sets a minimum from Chainlink, and the output comes straight back."
- **Face zone.** Bottom-left: the return arrow's corner and the footer text sit in it. Bottom-right: the "Recipient fixed to your vault" pill and the bottom of card 4. Hide the face for this scene.

### 2. `02-architecture`: one idea per box, and split the 16 seconds. Fix

- **Simple.** About 190 words and 13 boxes. Each card appears for one to two seconds before the next lands, then the trade flow starts at 10.6 s and pulls the eye away. Nobody will read a body paragraph.
- **Cut all seven body paragraphs.** Keep heading plus one short tag:
  - Your FrogVault: **"Only you withdraw"**
  - Your permission: keep the five chips. This is the best box on the slide.
  - Swap adapters: **"Uniswap v3 on Base Sepolia · demo adapter on Hedera"**
  - Chainlink price check: **"Minimum output on every swap"**
  - Agents: keep the two chips, rename to **"Farmhands"** and **"Your own agent"**
  - Signed reports: **"Every decision signed"**
  - Web app: **"Verifies in your browser"**
- **Cut the eyebrows** over each heading (`FROGVAULTFACTORY`, `SIGNED GRANT`, `TYPED ROUTES`, `ON BY DEFAULT`, `DECISION LAYER`, `EIP-712 DECISION LOG`, `BROWSER VERIFICATION`) and the "Deployed testnets" bar. They are 12 to 14 px and repeat the outro.
- **Enlarge** headings from 26 to about 34 px and tags to about 22 px with the space freed.
- **Trade flow rail.** Keep it; it is the one part that explains the system. Drop the mono sublabels (`OFF-CHAIN`, `ON-CHAIN GATE`, `TO VAULT`, `EIP-712 INDEXER`, `IN BROWSER`) and enlarge the five step names.
- **Accuracy.** "A separate reporter key signs every decision and hold" overstates slightly: the README records one bring-your-own buy with no signed report, and says bring-your-own reports are not collected on Base Sepolia yet. Cutting the paragraph removes the issue.
- **Line (about 36 words, in three parts that follow the build):**
  "On-chain: your own vault, the limits you sign, and a Chainlink price check on every swap." *(1 to 6 s)*
  "Off-chain: the agents, their signed reports, and the web app that checks them." *(6 to 10 s)*
  "The agent decides. The vault checks. Only then does the swap happen." *(10.6 to 16 s)*
- **Face zone.** Both bottom corners are full: step 1 of the trade flow bottom-left, step 5 bottom-right. Hide the face for this scene.

### 3. `04-what-you-can-do`: cut the scene, or reduce it to seven headings. Cut

- **Why cut.** It lists the steps the live demo shows immediately afterwards, and it repeats the trade flow from scene 2. Removing it saves 11 s and brings the product on screen at 0:35 instead of 0:46.
- **If it stays:** seven tiles pop about one second apart, each with a 19 px sentence and a 13 px tag, then a footer rail repeats all seven titles. Delete the seven sentences, the seven tags and the footer rail. Keep number, icon, heading, and enlarge headings from 29 to about 40 px.
- **Accuracy, tile 07 "Extend it".** "Your agent can build a new adapter. You review it and approve it." describes something the product does not do today; the tag admits "Approval UI coming next" in 13 px. The agent's own skill file says it must never propose approvals, and Settings shows "Agent-proposed owner transactions: Off". It is also the last tile to land, so it is what the viewer remembers. Remove tile 07, or grey it out with a large **"Coming next"** label in place of the number.
- **Wording.** Tile 03's tag says "On-chain permit"; scene 2 says "Signed grant" and "Your permission"; scene 5 says "signed permit". Use "limits" in headings and one of the other words, not three.
- **Line if kept (about 22 words):** "Deploy a vault. Deposit. Sign the limits. Hire an agent or pair your own. Watch every decision. Revoke or withdraw any time."
- **Face zone.** Bottom-left is tile 05 and the footer rail. Bottom-right is tile 07 and the network pill. Hide the face.

### 4. `03-two-ways`: halve the text, remove "For judges". Simplify

- **Cut "FOR JUDGES · READY TODAY".** A label addressed to judges breaks the frame and will look odd to anyone else who watches. Replace with **"BUILT IN"**. The pill beside it already says "Built-in Farmhands"; keep one.
- **Cut both grey sub-paragraphs** ("Hosted by Frog Farm on deterministic rules, with an optional decision model buy veto." and "Claude Code, OpenCode, or your own runner built with our Go SDK or starter examples."). The chips and the cards already say it.
- **Cut "Hosted runner checks hired vaults every 5 minutes"** and the right-hand pill "Hosted SKILL.md + MCP".
- **Left and right headings say the title again.** "Built-in agents act for your vault today." and "Bring any agent you choose." repeat "Ready-made Farmhands, or any agent you bring." Replace with **"Hire one of ours"** and **"Bring your own"**.
- **Farmhand captions:** "Follows the 50-day trend" and "Buys dips". Enlarge from 17 to about 24 px.
- **Terminal.** Good idea, 18 px mono. Cut to three lines and enlarge to about 26 px: `> Read SKILL.md`, `✓ Signed release verified`, `→ Pairing link ready`.
- **Chips.** Keep "Claude Code" and "OpenCode". "Go SDK" and "Examples": confirm the Go SDK is something an outsider can use today; if not, drop both.
- **Footer banner.** The best line on the slide. Shorten and enlarge: **"Every agent obeys the same vault limits."**
- **Line (about 24 words):** "Two ways to run an agent. Hire one of our Farmhands, Weathervane or Trench Digger. Or bring your own, like Claude Code. Same limits either way."
- **Face zone.** Bottom-left covers the Weathervane card's caption and the banner's start; bottom-right covers the "Examples" chip. Hide the face, or shrink the two panels' height by about 80 px.

### 5. `01-welcome`: keep, open with the problem in the voice. Keep

- 38 words, but 20 of them are the two pitch lines, which are large (40 and 29 px) and land at 1.9 s. Readable.
- **Trim:** drop the three trust chips. They are 16 px and reappear in the outro. That takes the slide to 30 words and gives "Let's dive in." room.
- **Script.** The v2 cut has no "problem" scene, so the reason for the product is now nowhere in the video. Put it in the first line, over this slide (about 17 words): **"What if an agent could trade for you, but never run off with your money? That's Frog Farm."** The on-screen pitch then answers it without competing.
- **Face zone.** Bottom-left covers the "Let's dive in." button and "frogfarm.xyz". Bottom-right covers only the frog's boots. For this slide the face belongs bottom-right, as `facecam.json` has it, or the button moves up.

### 6. `99-outro`: keep, fix "Open source". Keep

- 25 words in 6.5 s, URL at 34 px. This is the standard the middle scenes should meet.
- **Accuracy.** "Open source": the repository is public, but it has no licence file and GitHub reports no licence. Either add a licence before submitting or change the footer to **"Testnets only · Public repo · Only your wallet withdraws"**.
- **Script fit.** The spoken line is "Agents can lose money. Your vault limits how much. Try Frog Farm, at frogfarm.xyz." The risk sentence is not on screen. Optional: make the footer **"Agents can lose money. Your vault limits how much."**, which matters more than the three tags.
- **Face zone.** The Weathervane frog stands bottom-left and the mechanic frog bottom-right. A face in either corner covers a frog, not text. Hide the face here, or remove the frog on the face's side.

### 7. Section cards: keep, lighten. Keep

- **`card-live-demo`.** Clean, 90 px title, bottom-left clear (pond only). 14 words in 1.6 to 2.0 s is too many; the subline "Real wallet. Real transactions. Test tokens." will not be read. Drop it, or hold the card 2.5 s. It is a good sentence, so say it instead: **"Now the live demo. A real wallet, real transactions, test tokens."**
- **`card-farmhand`.** Three-line title at 84 px. Shorten to **"Trench Digger"** with the kicker "BUILT-IN FARMHAND · BASE SEPOLIA"; "decides, then trades" is what the next clip shows and what the voice says.
- Bottom-right holds the frog art on both cards. A face there covers the chest or the shovel, not text. Bottom-left is clear, as specified.
- The timeline gives each card 2.0 s and the README says 1.6 s. Use 2.0.

### 8. Wipes: keep. Keep

- 0.6 s, full cover on frames 8 to 10, cut under frame 9. The "Terminal" and "Web app" labels are visible for about a tenth of a second, which is fine as texture and does not need reading.
- Use them only at the web-to-terminal switches. Six wipes plus two cards in under four minutes is the upper limit; skip the two optional ones (12 to 13, 14 to 15).
- The terminal wipe's full-cover preview shows a thin gold strip at the far right edge. Check frame 9 covers the full width in the composite.

---

## Face circle summary

| Graphic | Bottom-left 400 x 400 | Bottom-right 300 px | Recommendation |
|---|---|---|---|
| `01-welcome` | Covers the "Let's dive in." button | Frog's boots only | Face bottom-right, or move the button |
| `02-architecture` | Trade flow step 1 | Trade flow step 5 | Hide the face |
| `03-two-ways` | Weathervane caption, banner | "Examples" chip, banner | Hide the face |
| `04-what-you-can-do` | Tile 05, footer rail | Tile 07, network pill | Hide the face |
| `05-uniswap` | Return arrow, footer text | Pill, card 4 | Hide the face |
| `99-outro` | Weathervane frog | Mechanic frog | Hide the face, or drop one frog |
| Section cards | Clear | Frog art | Face bottom-left as specified |

`facecam.json` needs regenerating for the new cut in any case: its segment times and notes are the old 3:41 beats.

## If there is time for only three changes

1. Retitle `05-uniswap` to "On Base Sepolia, swaps run through Uniswap v3." It is the one statement on screen that is untrue for most of the video.
2. Remove or grey out tile 07 "Extend it" in `04`, or cut scene 04 entirely.
3. Delete the body paragraphs in `02`, `03` and `05`, and write the lines above into `VOICEOVER.md` so the voice carries what the paragraphs tried to.
