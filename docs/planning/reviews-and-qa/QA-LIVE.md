# Frog Farm live QA: judge walkthrough

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.

Reviewer: independent pass, 2026-12-05, about 09:00 to 09:25 UTC. Review only. Nothing was edited and nothing was signed.

**Build:** https://frogfarm.xyz with `main` at `e7e41a1`. README read from the same commit.
**How:** 1440 and 390, with a read-only injected wallet that rejects every signing method. Connected as a fresh address that owns no vault, which is what a judge's wallet looks like. The wallet was only asked for accounts and chain id.
**Covered:** home, connect, `/agents` (Overview, Set up, Requests, Farmhands), `/agents/pair`, `/farmhands`, `/configure`, settings, test funds, create vault, the Hedera vault `0x0e68…f74a` and the Base vault `0xdaef…dfac` on all five tabs, the activity page, the proof dialog, the hire page, all nine docs guides, and the README.
**Not live yet, so not judged:** onboarding (#113) and the pool-average guard (#112). Items that those two will replace are marked.

Screenshots: `fable-shots/qa-*`.

## What is clean

- No failed requests and no broken images on any page visited. All nine docs guides return 200. Every GitHub link from the app that I checked resolves.
- No horizontal page scroll at 390 on any page.
- The vault page is much stronger than this morning. The limits sentence is at the top, the worst-case line is on each grant, the test feed is labelled, "0 of 1 passed" and the raw `in-cash` code are gone, and the results are down to one figure plus one comparison.
- The Protections tab and the README now treat the price check as an extra layer.
- The proof dialog opens from the "Signed by" badge and shows reporter, operator, hashes and digest.
- The README has the trust model, a "Try to break it" section with real revert data, the release key fingerprint, HashScan links and a licence.

---

## Top 10, ranked

### 1. README: "Demo video: VIDEO_LINK_TBD". Easy

- **Where:** README, line 17 area, first screen on GitHub.
- **What a judge sees:** a literal placeholder where the video link should be.
- **Fix:** paste the link, or delete the line until there is one.

### 2. Base demo vault: the headline limits sentence is contradicted by its own Permissions tab. Easy (ops), plus a small code fix

- **Where:** `/vault/?vault=0xdaef…dfac` on Base Sepolia. Header, then the Permissions tab.
- **Steps:** open the vault. The header says "Trench Digger can spend up to 100 tUSDC per trade and 500 in total, until Jan 3. It cannot withdraw. … It also cannot change its limits or trade any token except tUSDC and tWBTC." Open Permissions. There are three active limits, not one: the Trench Digger buy, plus two labelled only "Farmhand · limits": WETH to USDC up to 1 WETH per trade and 5 in total, and USDC to WETH up to 100 per trade and 500 in total.
- **Why it matters:** this is the sentence the whole product rests on, on the vault the video shows, and a judge can disprove it in one click. The overview also still shows "An older Farmhand still has live limits on this vault."
- **Fix, ops:** revoke the two stale WETH and USDC limits on the demo vault. That also removes the warning.
- **Fix, code:** build the header sentence from every active limit on the vault, or add "2 more active limits" with a link when there are others. Name the agent on those rows instead of "Farmhand".
- **Shots:** `qa-base-overview-1440.png`, `qa-base-permissions-1440.png`.

### 3. Someone else's vault is presented as "Your vault". Easy

- **Where:** any vault page opened by a wallet that is not its owner. This is every judge who follows a README vault link with their wallet connected.
- **What a judge sees:** "YOUR VAULT", "Back to your vaults", "Only you can withdraw", and a gold "Deposit" button, while the header pill says "0 vaults". The hire page for the same vault does say "The connected account is not this vault's owner."
- **Fix:** when the connected address is not the owner, label it "Vault · view only", change the line to "Only its owner can withdraw", and make Deposit and Withdraw secondary or hidden.
- **Shot:** `qa-hedera-overview-1440.png`.

### 4. The "How vault rules protect you" dialog is the old copy. Easy

- **Where:** header pill "0 vaults · Hedera testnet", every page.
- **What it says:** "Only you hold the keys", "Only your wallet can withdraw tokens, enable adapters, sign permissions, or revoke a Farmhand", "**Price check · Chainlink fair price** … Before any swap settles, your vault checks Chainlink USD feeds", "**Hard caps & energy windows**", "Every permit caps…", "Cancel anytime · Revoking a permit…".
- **Why it matters:** it is the one remaining place that sells Chainlink as the protection, it uses "permit" three times and "energy windows" once, and it opens from a pill that looks like it should show vaults.
- **Fix:** replace with four lines from the final wording sheet: Only you can withdraw. Limits enforced on-chain, with the list. Stop any agent anytime. The price check as an extra layer, last. File: `components/GameModals.tsx`, about line 250.
- **Shot:** `qa-pill-modal-1440.png`.

### 5. Home, connected with no vault: the gold button still leads to the pairing form. Known, lands with #113

- **Where:** Home.
- **What a judge sees:** gold "Bring your own agent" to `/agents/pair/`, where the only button is disabled. "Create your first vault" is a text link. The three cards still read "Pair your agent", "Set its limits", "Watch it trade".
- **Fix:** as in `FIRST-RUN-FLOW-AUDIT.md`. Listed here only so it is not forgotten if #113 slips: it is the first thing a connected judge clicks.
- **Shot:** `qa-home-1440.png`.

### 6. Home trust strip and sub-line are stale against the final wording. Easy

- **Where:** Home, and the same strip on `/farmhands`.
- **Live:** "Your keys, your vault · Limits enforced on-chain · Every action signed · Revoke anytime", and "Your money stays in a vault only you can withdraw from. An agent can only trade inside the limits you sign."
- **Final sheet:** "Only you can withdraw · Limits enforced on-chain · Signed reports you can check · Stop any agent anytime", and "Your money stays in your own on-chain vault. An agent trades it, only inside the limits you sign."
- **Also still live:** "Only your wallet can withdraw" in the footer line on Settings and vault pages, in the deposit card ("only your wallet can withdraw"), and in two docs guides.
- **Fix:** `lib/byoTemplates.ts` `BYO_TRUST_PILLARS`, `lib/homeCopy.ts` `HOME_LEAD`, `components/ui.tsx:550`.

### 7. "Oldest price 18:36 UTC" next to "updated 15 min ago". Easy

- **Where:** vault header and the "Worth today" tile, both demo vaults.
- **What a judge sees:** a blue pill "Oldest price 18:36 UTC", which is more than 14 hours old, directly above "Chainlink BTC / USD testnet feed · tWBTC $45,232.10 · updated 15 min ago". On the Hedera vault a third stamp further down reads "Chainlink · 18:36 UTC". It looks like two answers to "how old is this number".
- **Fix:** say which price is old: "tUSDC price from 18:36 UTC" in the pill's place, or drop the pill and add the tUSDC feed to the feed line.
- **Shot:** `qa-hedera-overview-1440.png`.

### 8. Docs: three guides still put Chainlink first. Easy

- **Where and what:**
  - `/docs/what-frog-farm-is/`: "**Protections** are price checks on every trade. The Chainlink price check runs inside your vault and is on by default for each token."
  - `/docs/safety-and-price-check/` summary: "The Chainlink price check, max slippage, pool safety checks…". The page has no opening paragraph that puts the limits first.
  - `/docs/hiring-an-agent/` example sentence: "…active for 30 days, **protected by the price check**."
  - `/docs/your-vault/`: "The **Protections** tab shows the price checks on every swap."
- **Fix:** the replacements are in the final wording sheet, "Protections framing". For the hiring example use "…active for 30 days. The price check is on."

### 9. Agents section: labels disagree with each other and with the README. Easy

- **Sub-navigation** reads "Overview · Set up · Requests · Farmhands". The Overview page still has a button "Ready-made" and the description "hire a ready-made Farmhand on testnet". The README's step 3 says "Hire Weathervane under **Ready-made**", which is no longer a tab.
- **Badges:** `/agents` shows the badge "Live on Hedera testnet" directly above the sentence "Live on Hedera testnet and Base Sepolia." `/farmhands` shows "Live on Hedera testnet" on Trench Digger, whose demo trade is on Base Sepolia.
- **`/farmhands` primary button** is still "Connect your own agent".
- **Requests page** (`/inbox/`) says "Connect your owner wallet or pick a vault…" with a "Connect wallet" button while a wallet is connected.
- **Fix:** rename the button and README step to "Farmhands". Make the badge follow the selected network or say "Live on 2 testnets". On Requests, when connected with no vault, show the "Create your vault" card instead.
- **Shots:** `qa-agents-1440.png`, `qa-farmhands-1440.png`, `qa-inbox-1440.png`.

### 10. Console error on every page. Easy

- **Where:** every page, in the browser console.
- **What:** the Cloudflare Web Analytics script `static.cloudflareinsights.com/beacon.min.js` is blocked by the site's own Content Security Policy.
- **Why it matters:** a technical judge opens the console. One red error per page looks like something is broken, and it is the only error there.
- **Fix:** turn off Web Analytics injection for the site in Cloudflare, or allow that script origin in the policy.

---

## Further findings, lower priority

| # | Page | Finding | Fix |
|---|---|---|---|
| 11 | Test funds, vault Balances tab, connect dialog | A brand-new address is told "This network connection already received test funds. Come back after Dec 5, 2026 · 19:26 UTC." The limit is per network connection, so a second judge on the same office or VPN address cannot get gas. "Claimed today" also appears twice in the card. | Limit per wallet address during judging. Easy, ops. |
| 12 | Test funds page | "No wallet connection or signature needed" is shown to a connected wallet. | Hide that sentence when connected. Easy. |
| 13 | Vault overview, both vaults | "Buying pauses for the Fed rate decision at 15:00 UTC." No date. Today is a Saturday, and Fed decisions are announced at 19:00 UTC on a Wednesday. A market-literate judge will question it. | Add the date, and say what the time is: "Buying pauses from Dec 9, 15:00 UTC, around the Fed rate decision." Check the calendar entry. Easy. |
| 14 | Hire page | The eyebrow "REPLACE PLAN ·" ends in a dangling separator. The header button reads "Stop permissions". | Remove the separator. "Stop Weathervane". Easy. |
| 15 | Vault chart | "Chainlink round 18446744073709562573" is still shown raw under the chart. | Move to the detail layer, as a link. Easy. |
| 16 | Base vault, Activity | A previous plan row is titled "Settings missing" with "This plan's settings aren't on-chain yet, so its Farmhand holds." | Title it "Earlier plan, never started". Easy. |
| 17 | Connect page | "Your Farmhand only gets the permissions you sign." | "An agent gets only the limits you sign." Easy. |
| 18 | Vault, 390 | The header stacks three pills on three rows before the balance, so "Worth today" starts at y=575. The trades table is wider than the screen and scrolls sideways inside its card. | Put the two status pills on one row; allow the table to drop the "Effective price" column on mobile. Easy. |
| 19 | README | Three `<!-- TODO(owner) … -->` comments at lines 262, 303 and 313. Hidden when rendered, visible in the raw file and in diffs. | Resolve or delete. Easy. |
| 20 | README | The Hedera proof paragraph still links the vaults' "raw data" to the indexer JSON first. The app links are there too, which is good. | Put the app link first. Easy. |
| 21 | Site head | There is an `og:title` and `og:description` but no `og:image`, so a shared link has no picture. | Add the hero art. Easy. |
| 22 | Vault links | Links carry no network. The README's three vault links are all Hedera, which is the default, so they work. A Base vault link opened on Hedera still shows "There is no contract at this address." | Add the network to the link. Bigger. |
| 23 | Proof dialog | Reporter and operator addresses are shortened and not linked, and nothing shows where the reporter was authorised. | Link both to the explorer and to the authorising transaction. Easy. |
| 24 | Header | "Sign in" sits beside a connected address on every page. | Hide until it serves a purpose. Easy. Lands with #113 if that covers the header. |

---

## The five things a judge notices first

1. The README's video link is a placeholder.
2. Connected, the big gold button on Home leads to a form they cannot use.
3. The demo vault is called "Your vault" and offers them a Deposit button.
4. On the Base vault, the top sentence says tUSDC and tWBTC only, and the Permissions tab shows active WETH and USDC limits.
5. "Oldest price 18:36 UTC" beside "updated 15 min ago".

Items 1, 3 and 5 are copy or a one-line condition. Item 4 is two revoke transactions on the demo vault. Item 2 is #113.
