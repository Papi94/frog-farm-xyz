# Prize audit: Hedera "Smartest DeFi Agent" and Uniswap Foundation "Build with Uniswap"

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.

Audited 2026-12-05, about 14:15 to 15:00 UTC. The audit was read-only: nothing in `repo/` was edited or committed. Code was read from `origin/main` at `bf17464a` (930 commits). The local checkout is 807 commits behind, so it was not used. Chain facts come from the Hedera testnet mirror node, the public Base Sepolia RPC (`https://sepolia.base.org`), the Sourcify v2 API and the live indexers.

Deadline: "Sunday, December 6th 2026 at 12:00 pm EST" (= 17:00 UTC), from https://ethglobal.com/events/agenticmarkets/info/details.

Status key: PASS = met with evidence. PARTIAL = partly met or weak. FAIL = not met. OWNER-ACTION = only the owner can do it.

---

## 0. General ETHGlobal rules (apply to both prizes)

Source: https://ethglobal.com/events/agenticmarkets/info/details, quoted verbatim.

| Requirement (verbatim) | Status | Evidence |
| --- | --- | --- |
| "You are required to submit a 2-4 minute demo video showcasing your project." / "Must be between 2 and 4 minutes: Videos under 2 minutes or over 4 minutes will be automatically rejected during upload." | PARTIAL (final cut not rendered) | `demo-kit/out/frog-farm-demo-PREVIEW.mp4` is 228.4 s (3:48), 1920x1080 (ffprobe). `frog-farm-demo-final.mp4` does not exist yet. |
| "DO NOT export the video in any resolution less than 720p" | PASS (preview) | Preview is 1080p. |
| "DO NOT speed up the video to fit under the time limit" | PASS per tracker, confirm on the final cut | TRACKER.md: VHS capture sped up 3-4%, so capture moved to a real-time recorder; tightening uses "jump cuts OK, no speed change". |
| "DO NOT use a text to speech synthesizer / AI Voiceover" | PASS per tracker | TRACKER.md: "OWNER: narrates in their own voice"; 16 kept takes recorded by the owner. |
| "DO NOT play music with text on the video describing your project (instead of talking)" / "DO NOT use mobile phones to record" | PASS per tracker | Voice-led and screen-captured. |
| "On the last step of the submission form, you can select up to 3 Partner Prizes ... If a partner has multiple tracks, you can be eligible for all of them while only counting as 1 Partner Prize." | OWNER-ACTION | Selecting Hedera and Uniswap uses 2 of the 3 slots. |
| "Partner Prizes Only: ... For each partner prize, you'll need to explain how you've used or integrated their tools, provide feedback, and share relevant comments." | PARTIAL | SUBMISSION.md has integration text for both. It has **no Hedera feedback text** (see gap H-1). For Uniswap, FEEDBACK.md covers it. |
| "Start Fresh (Classic Track): ... all work on your project must begin after the hackathon officially starts." | PASS | First commit `cb578f78` at 2026-12-04 00:32 +0700 (2026-12-03 17:32 UTC). TRACKER.md: "our first commit came 32 minutes after hacking began". All 930 commits are dated 4-5 Dec. |
| "Version Control: ... Submissions with large single commits or missing histories may be disqualified" | PASS (low risk) | 930 commits through PRs. The largest commits are mostly generated or lockfile content: `301bf563` +21,739 (schemas and test vectors), `3805e0fb` +13,259 (9,280 of it is `pnpm-lock.yaml`). |
| "Include Everything: ... Clearly distinguish between what's new and what's reused." | PARTIAL | README "What's new and what's reused" exists (README.md L278+). It still contains `<!-- TODO(owner): confirm what existed before hacking began ... -->` (L282). |
| "Attribution: Clearly document in your submission where and how AI tools were used ..." | PASS (counts stale) | README "AI usage" (L306+). The commit counts are from `2da43d9` (350 non-merge). Current `main` has 613 non-merge: Claude Opus 5.5 402, Gemini 113, GPT 92, 1 shared, 5 with no trailer. |
| "Involvement: AI tools should be used to assist your development process, not to create the entire project. Submissions that rely entirely on AI without meaningful contributions from team members may not be eligible for partner prizes or finalist consideration." | **RISK / OWNER-ACTION** | README L333: `<!-- TODO(owner): add a "### The owner's contributions" heading and write this section yourself ... -->`. As published, the README says the project "was built by its owner directing AI coding agents" and lists no human contribution. This is the main eligibility risk for **both** partner prizes. |
| "Spec-Driven Development: ... If you use one, you must include all spec files, prompts, and planning artifacts in your submission repository." | RISK / OWNER-ACTION | README L323: `<!-- TODO(owner): add the redacted planning specs, prompts and agent briefs under docs/planning/ ... -->`. PLAN.md, TRACKER.md and the agent briefs live outside the repo. The rule names formal tools (OpenSpec, Kiro, spec-kit), but judges may read it broadly. |

---

## 1. Hedera: "🧠 Smartest DeFi Agent ⸺ $7,000"

Source: https://ethglobal.com/events/agenticmarkets/prizes (Hedera section). Framing, verbatim: "Most DeFi apps follow rules. We want ones that make decisions. Build an AI agent that thinks for itself on Hedera. ... We're judging how smart and useful your agent is, not how much it makes."

### Qualification requirements

| Requirement (verbatim) | Status | Evidence |
| --- | --- | --- |
| "An AI agent that decides on and executes at least one DeFi action on Hedera testnet or mainnet, such as a trade, order, deposit, repayment or vote." | **PASS** | A bring-your-own LLM agent (OpenCode; the model, DeepSeek V4.1 Flash, is self-reported and cannot be checked on-chain) made three `FrogVault.execute` buys (selector `0x0bb0162c`), all `SUCCESS` on the mirror node and all sent by the same operator `0xd24f…92f2` (0.0.11732390):<br>• `0x0d8bd2142aa6a270d0d5187f96fa7ab20f121eebcf63003ee2b4c441254c607e`, vault `0x9c32…0f09`, 2026-12-05 13:04:26 UTC, 10 tUSDC → 0.00023898 tWBTC (min 0.00023779). The indexer holds a signed `decision.v2` report: provider `external`, strategy `news-dip-buyer` 0.1.0, reasons `byo-buy-signal` (price 41,774.34) and `x-dip` 3033 bps. **This is the video's trade, and it is cited nowhere in README or SUBMISSION.**<br>• `0xa9156155…c734`, vault `0xeA9B…Fa57`, 2026-12-04 19:07 UTC, signed report provider `external`, `byo-buy-signal`.<br>• `0x314e3eb3…aa90`, same vault, 2026-12-04 18:29 UTC, no report (README says so).<br>The agent's own judgment step is real: the strategy (`examples/byo-agents/strategies/news-dip-buyer.md`) has the LLM run a web search, sort the news into `rate-event`/`hack`/`usdt-depeg`/`none`, and compute the dip from fetched prices. |
| "Public GitHub repo with a README covering setup, architecture and how the agent makes its decisions." | PASS | `gh repo view`: PUBLIC, MIT. README: "How the agents decide" (L137, 8-step pipeline plus Farmhands plus BYO), "Architecture and setup" (L248, diagram, per-component READMEs, quick start). |
| "Demo video of five minutes or less showing the agent making a decision and acting on it." | PARTIAL / OWNER-ACTION | The preview is 3:48. In `demo-kit/VOICEOVER.md`, "Go live" (signal BUY, pre-checks, trade executed) and "Dashboard" show the decision and the trade. The final file is not rendered or uploaded, and the link is `VIDEO_LINK_TBD` in README L17 and SUBMISSION.md. |

### Extra points (verbatim)

| Extra point | Status | Evidence |
| --- | --- | --- |
| "Reacts to live data such as oracle prices, news or onchain events" | PASS | Chainlink on Hedera testnet sets the floor (the floor is in every trade). The BYO strategy does its own web news search. Farmhands use Coinbase plus the News Gate (`backend/farmhands/newsgate`), and `engine.go#L293-L540` is verified. |
| "Guardrails like spending limits or human approval for large moves" | PASS | `FrogVault.execute` (`FrogVault.sol#L289-L320`, verified at `e7e41a1`): caps, budget, rate window, expiry, route hash. Owner-signed pairing `0xb4fb6dae…6017` (`SUCCESS`, multicall `0xac9650d8`, vault `0xeA9B…`). |
| "Useful decision audit trail on HCS" | FAIL (by design) | The audit trail is EIP-712 reports on the indexer. HCS is not used (stated honestly in SUBMISSION and README). |
| "Multiple agents coordinating or competing" | PARTIAL | Weathervane `0x38e12c…a64b` (`trend-off`, provider `rules`), Trench Digger `0x412002…c818` (`below-high`, `rules`) and the BYO agent all traded, one after another. They did not coordinate or compete. |
| "Pays for its own data via x402" | FAIL | Not built. |
| "On-chain agent identity using ERC-8004 or HCS-14" | FAIL | Not built. |

### Hedera services actually used
- Hedera EVM through the **Hashio JSON-RPC relay** (`https://testnet.hashio.io/api` in `backend/config/hedera-testnet.json`, the indexer configs and `internal/agent/manifest.go#L138`).
- **Mirror node**, used by the indexer to resolve long-zero accounts (`backend/cmd/indexer/README.md#L53`).
- Chainlink feeds deployed on Hedera testnet.
- **No HTS, HCS, Hedera SDK or Hedera Agent Kit.** The grep for `@hashgraph`, `hedera-agent-kit`, `hiero` and `TopicMessage` finds nothing in code. Tokens are ERC-20 contracts.

### Judging fit (opinion)
The prize text pits "rules" against "decisions". The Farmhands are explicitly rule-based, which is weak for this prize, so the pitch must lead with the BYO LLM agent: an owner-chosen model reads the news, decides, and acts inside on-chain limits it cannot widen. SUBMISSION.md currently leads its Hedera table with the 4 Dec trades and adds Farmhand rule trades as "also", which is fine. It should cite the video's 5 Dec trade, whose report carries both reasons.

---

## 2. Uniswap Foundation: "🦄 Build with Uniswap ⸺ $3,000" (Classic track; the $2,000 track is Continuity only)

Source: https://ethglobal.com/events/agenticmarkets/prizes (Uniswap Foundation section). Scope, verbatim: "Build on or integrate any part of the Uniswap stack, including the Uniswap API, the Uniswap AMM (v2, v3, or v4), CCA, or any other Uniswap protocol."

### Qualification requirements (verbatim, split into parts)

| Requirement | Status | Evidence |
| --- | --- | --- |
| "A public GitHub repository with open-source code" | PASS | Papi94/frog-farm-xyz is PUBLIC with an MIT LICENSE. |
| "a FEEDBACK.md file" | PASS (has stale lines) | `FEEDBACK.md` is at the repo root on `main` (80 lines, 5 numbered requests). It is stale in three places: "Our own tUSDC/tWBTC pool and the swaps through it are in PR #71, which is not merged yet" (table row), "(PR #71, not merged yet)" and "(in PR #71)". **PR #71 was MERGED 2026-12-04 21:51 UTC** (`gh pr view 71`). |
| "and a completed submission to the Uniswap Developer Feedback Form (https://developers.uniswap.org/hackathon-feedback) that includes the link to your FEEDBACK.md file." | **OWNER-ACTION** | Not done. The form (read live) has required fields: first name, email, **Telegram handle**, hackathon, completed?, what did you build, agentic?, integrated?, time to first integration, docs rating, support rating, continue building?, support types used, ToS checkbox, plus a Cloudflare Turnstile. **There is no field just for the FEEDBACK.md link**, so paste `https://github.com/Papi94/frog-farm-xyz/blob/main/FEEDBACK.md` into "What did you build?" and again into "Any additional feedback?". |
| "Submissions without it will be reviewed and audited before winners are finalized." | (consequence) | The form is the only hard blocker on the Uniswap side. |
| "Make sure your README clearly points to the relevant contracts and lines of code so we can verify your integration." | PASS | README "Uniswap integration" (L195-L216) has 15 line-anchored rows. Every anchor was spot-checked against `origin/main` and lands on the right code: `UniswapV3Adapter.sol` L8-18 / L46-77 / L54 / L55-57 / L60-71, `FrogVault.sol` L308-309 / L408-410 / L476-536 / L488, `PriceFloor.sol` L37-58, `route.go` L120-160 / L221-287, `encoding.go`, `policy.go` L282-496 / L405-453, `routeAvailability.ts` L42-107, `route.ts` L42-95, `basket.ts`, `FrogVault.t.sol` L480/511/518, `BaseUniswapV3.fork.t.sol` L113-213. SUBMISSION.md permalinks at `e7e41a1` and `e5f7754` were also checked; both commits are on `main`. |

### What the code uses (exact)
- **Direct v3 contracts, no Uniswap SDK.** There is no `@uniswap/*` package in `apps/web/package.json`. The v3 path encoder is hand-written (`apps/web/src/lib/route.ts#L42-L95`, `backend/internal/route/encoding.go`).
  - **SwapRouter02 `exactInput`** through `UniswapV3Adapter` (hand-written interface, L8-18). The on-chain `router()` of `0x9a65…71E1` is `0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4` (eth_call).
  - **GuardedUniswapV3Adapter** `0x21f1…D470` also uses router `0x94cC…2bc4` (eth_call) and reads the pool's TWAP. It is deployed (tx `0x2cb5d34f…b1d8`, status 1) and is a Sourcify exact match.
  - **QuoterV2 `quoteExactInput`** in the browser via raw `eth_call` (`routeAvailability.ts#L55-L60`, QuoterV2 `0xC529…5E27` in `chains.ts#L437`).
  - **v3 factory / NonfungiblePositionManager** to create the pool. Pool `0x4561…2321`: `factory()` = `0x4752ba5d…ad24` (the Uniswap v3 factory on Base Sepolia), `fee()` = 500, token0 = tUSDC `0x3d69…72C4`, token1 = tWBTC `0xa69F…F6B5`.
- **v4 PoolManager `unlock`/`swap`** in `UniswapV4Adapter.sol#L66-L154`. It is fork-tested on Base mainnet only and **not deployed**.
- **Trading API `POST /v1/quote`** client in `backend/internal/route/route.go#L221-L287`, with `tradingApiUrl` set in `backend/config/base.json`. It is optional, the key is unset by default (`backend/.env.example`), and **it was never run against the live API**: FEEDBACK.md item 2 says "we never ran it with a live key during the event", and the fixtures were written by hand (`backend/internal/route/testdata/README.md`).

### On-chain evidence (Base Sepolia, public RPC)

| Item | Result |
| --- | --- |
| Trench Digger Uniswap buy `0x7ba9ea63…ada9` | status 1, from house operator `0x8959…d05b` to vault `0xdaef…dfac`. Logs come from the vault, tUSDC, tWBTC and pool `0x4561…2321`, and the v3 `Swap` topic is emitted by the pool. |
| Demo buy `0x7181143a…9fc2` and sell `0x64f04f4d…9ba9` | Both status 1, from deployer `0x53aa…92c9` to demo vault `0xe0Af…7345`, with a pool `Swap` in each. |
| Guarded adapter `0x21f1…D470` | Code present (25.5 KB hex). Deploy tx status 1. Sourcify `exact_match` (creation plus runtime). |
| Aave vault `0x2263c96f…09b7` | Code present. Indexer `/adapters`: **guarded adapter enabled** by `0x92aab699…df22` (status 1, from owner `0x48Ff…ba70`), plain v3 adapter enabled `0x2f08bba6…744b`, **Aave adapter enabled** `0xe6453e14…4ba6` (status 1). **Aave supply trade** `0xddc904d2…70b7`: status 1, operator `0xd24f…92f2`, 10 USDC → 9.999999 aUSDC, no report. No swap has gone through the guarded adapter yet. |
| Sourcify spot-check | Exact match for the Base factory `0x725A…7B16`, `UniswapV3Adapter`, guarded adapter, Aave adapter, the Hedera factory and `OracleSwapAdapter`. The "29 of 29" figure was not fully re-checked. |

### Judging fit (opinion)
The integration is a real AMM integration with sensible safety work (fixed recipient, routes as hashes, an oracle floor, a TWAP guard), and FEEDBACK.md is detailed and specific. Weak spots: three live swaps in total, only one of them agent-decided, and none through the guarded adapter. The Trading API has never been called live, and v4 is fork-only. The prize lists "Uniswap API" first, so do not overstate the API part.

---

## 3. GAPS (smallest fix, estimate, label)

### Both prizes
| # | Gap | Smallest fix | Est. | Label |
| --- | --- | --- | --- | --- |
| G-1 | **"The owner's contributions" section is missing.** The ETHGlobal "Involvement" rule says entries that rely entirely on AI "may not be eligible for partner prizes". The README currently reads as all-AI. | The owner writes 5-10 lines in their own words (product idea, design calls, rejected options, art direction, manual wallet testing, PR approvals, video plus own voiceover), then deletes the TODO comment at README L333. | 15 min | OWNER-ACTION + DOCS |
| G-2 | The final video is not rendered or uploaded, and `VIDEO_LINK_TBD` appears in README L17 and SUBMISSION.md (twice). | Render `frog-farm-demo-final.mp4`, keep it at 2:00-4:00 and ≥720p with no speed-up, upload it, and replace the placeholders. | depends on video-fix, then 10 min | OWNER-ACTION + DOCS |
| G-3 | Planning artifacts are absent (README L323 TODO). | Either add redacted PLAN/TRACKER/briefs under `docs/planning/`, or replace the TODO with one line saying no spec-driven tool was used and planning was done in chat with agent briefs. | 10 min (line) / 45 min (redacted dump) | OWNER-ACTION + DOCS |
| G-4 | README L282 TODO "confirm what existed before hacking began". | The owner confirms; replace the TODO with one sentence. | 5 min | OWNER-ACTION + DOCS |
| G-5 | The submission form needs per-partner "how you used it" plus **feedback**. | Paste the integration text; for feedback see H-1 and U-1. | 10 min | SUBMISSION-TEXT / OWNER-ACTION |

### Hedera, Smartest DeFi Agent
| # | Gap | Smallest fix | Est. | Label |
| --- | --- | --- | --- | --- |
| H-1 | **No Hedera feedback text** for the form's partner-feedback step. | Write 4-6 bullets from what the code already records: Hashio `eth_getLogs` block-range limit (`fleet/watch.go#L59`); `eth_gasPrice` in weibars and Hashio rejecting fees under the price (`exec.go#L114`, `feecap.go#L40`); resolving long-zero addresses via the mirror node; MetaMask showing tUSDC as "Unknown" on chain 296; no BTC liquidity we control on testnet. | 15 min | SUBMISSION-TEXT |
| H-2 | The video's trade `0x0d8bd214…607e` (vault `0x9c32…0f09`, signed `decision.v2`, provider `external`, `byo-buy-signal` plus `x-dip` 3033 bps, strategy `news-dip-buyer`) is the best proof that the AI decided, and it is in neither README nor SUBMISSION. | Add one row to the README "Proof on testnet / Hedera" table and to the SUBMISSION Hedera requirement row and key-transactions table. | 15 min | DOCS + SUBMISSION-TEXT |
| H-3 | The pitch for "smartest" undersells the LLM's judgment. The agent runs a web news search, sorts it into rate-event/hack/depeg/none and holds on risk, and the reports carry typed reasons. | One short paragraph at the top of the Hedera section: what the model decides (news risk, dip and price cross-check, hold reasons) and what the vault enforces. | 10 min | SUBMISSION-TEXT |
| H-4 | No HCS audit trail, x402, or ERC-8004/HCS-14 (extra points only). | Optional: mirror each signed report hash to an HCS topic via `@hashgraph/sdk` (new code and deploy). Not recommended this late. | 3-5 h | CODE (optional, skip) |
| H-5 | "Multiple agents coordinating or competing" is weak (sequential only). | Wording only: state it as is (already honest). | 0 | — |

### Uniswap, Build with Uniswap
| # | Gap | Smallest fix | Est. | Label |
| --- | --- | --- | --- | --- |
| U-1 | **Uniswap Developer Feedback Form not submitted.** This is the hard qualification item. | The owner fills it in (needs email plus **Telegram handle**). Put the FEEDBACK.md URL in "What did you build?" and "Any additional feedback?", since there is no dedicated link field. Suggested answers: completed = Yes; agentic = "Yes: a bot / agent that executes onchain actions"; integrated = Yes. | 10 min | OWNER-ACTION |
| U-2 | FEEDBACK.md says PR #71 is "not merged yet" (3 places); it merged 4 Dec 21:51 UTC. | Change these to "merged in PR #71" and link the pool and swap txs. | 10 min | DOCS |
| U-3 | The SUBMISSION and README wording "The Trading API `/v1/quote` is used for quotes only" suggests live use, but it never ran with a key (FEEDBACK.md item 2). | Reword: "a `/v1/quote` client is built and unit-tested against the documented shape; optional, not run live during the event". | 5 min | SUBMISSION-TEXT + DOCS |
| U-4 | The guarded adapter is enabled on vault `0x2263…09b7` (tx `0x92aab699…df22`), but no swap has gone through it. README and SUBMISSION still say "No vault has enabled it yet". | Fix the text now (5 min). Optional: one live swap through `0x21f1…D470` on `0x2263` with an owner grant, which strengthens Uniswap a lot (30-45 min, needs the testnet signer and Base Sepolia gas). | 5 min / 45 min | DOCS + (optional) CODE/ops |
| U-5 | Only one agent-decided Uniswap swap (`0x7ba9ea…ada9`), and no BYO agent Uniswap swap. | Optional: one BYO or Farmhand swap through the guarded adapter (combine with U-4). | (with U-4) | optional |

---

## 4. SUBMISSION.md claims that are wrong, stale or unverifiable

| Claim in SUBMISSION.md | Finding |
| --- | --- |
| Aave adapter: "No live vault has traded through it yet." | **Wrong (stale).** Vault `0x2263…09b7` enabled it (`0xe6453e14…4ba6`) and supplied 10 USDC → 9.999999 aUSDC in `0xddc904d2…70b7` (status 1, operator `0xd24f…`). README L193 has the same stale line. |
| Guarded adapter: "No vault has enabled it yet." | **Wrong (stale).** Enabled on `0x2263…09b7` by `0x92aab699…df22` (status 1). It has not swapped yet. README L246 ("No live vault uses it yet") is borderline: enabled, but no grant has traded through it. |
| Signed release "pins the source commit, currently `6f54f5a`" | **Wrong (stale).** The live manifest pins `adfef5950362…` (signature verified with `ssh-keygen -Y verify`, fingerprint `SHA256:YASAMx3d…wXcQ` matches). The video shows `6f54f5a`, which is fine, but the text says "currently". |
| "The Trading API `/v1/quote` is used for quotes only." | **Misleading.** Never called live (FEEDBACK.md item 2, `route/testdata/README.md`). |
| "Of the 350 non-merge commits counted on 5 December: ... 236 ... 58 ... 50 ... 5" | **Stale.** `main` now has 613 non-merge commits: Claude 402, Gemini 113, GPT 92, 1 shared, 5 no trailer. Either refresh or say "at `2da43d9`" as the README does. |
| "There are 260 contract tests at `main`. 253 pass, and 7 fork tests skip" | **Unverifiable / likely stale.** A static count of `function test…` gives 288 at `e7e41a1` and 295 at `main`. Re-run `forge test` (outside this audit's read-only scope) and update. |
| "Web app ... with 212 tests" | **Unverifiable here.** 22 test files and roughly 135-150 `it(`/`test(` calls statically (`.each` may expand them). TRACKER mentions "web 1694"/"web 1873" for other checks. Re-run and update, or drop the number. |
| Description: "Every trade comes with a signed report explaining the decision" | **Overclaim.** `0x314e3eb3…aa90` (BYO, Hedera) and the Aave supply `0xddc904d2…70b7` have no report. Change it to "Hosted Farmhand trades and agent trades that send reports come with a signed report". |
| "All 29 deployed testnet contracts ... are exact matches" | 6 of 6 spot-checked are exact matches (creation plus runtime). The full count of 29 was not re-checked. |
| "DeepSeek V4.1 Flash ... was the bring-your-own agent in the Hedera proof" | **Unverifiable on-chain.** Reports only say provider `external`. Fine as a self-report. |
| Hedera table cites only the 4 Dec buys | Correct, but it misses the stronger 5 Dec video trade `0x0d8bd214…607e` (see H-2). |
| "Pick the two partner prizes" | Correct, though up to 3 are allowed. None of ENS, Tachi or ParticleCS fits (agreed). |
| Uniswap table row "A FEEDBACK.md file": PASS | True, but the file has stale "PR #71 not merged" lines (U-2). |
| Hedera prize: Farmhand trades `0x38e12c…a64b` (`trend-off`), `0x412002…c818` (`below-high`), pairing `0xb4fb6d…6017` | **Verified:** all `SUCCESS` on the mirror node. Reasons and provider `rules` match indexer reports. |
| Uniswap: pool `0x4561…2321` 0.05%, adapter `router()` = SwapRouter02 `0x94cC…2bc4`, Trench Digger `0x7ba9ea…ada9` with `Executed` plus `Swap` | **Verified** over RPC. |
| Code permalinks (`e7e41a1`, `e5f7754`) | **Verified:** both commits are on `main` and every cited line range starts at the named function. |
| frogfarm.xyz and the indexers served through Cloudflare | **Verified** (`server: cloudflare`). frogfarm.xyz returns 200. Indexers are current: Hedera at 43965525 with 11 vaults, Base at 67792432 against head 67792504, 5 vaults. |

---

## 5. Priority order before the deadline

1. U-1: Uniswap feedback form (owner, 10 min). This is the hard qualifier.
2. G-1: owner-contributions paragraph (owner, 15 min). This is the AI-involvement eligibility risk for both prizes.
3. G-2: final video at 2:00-4:00, uploaded, link in README and SUBMISSION.
4. H-2, H-3, U-2, U-3, U-4 text plus the stale claims in section 4: one docs PR and one SUBMISSION.md pass (about 45 min total).
5. H-1: Hedera feedback bullets for the form (15 min).
6. Optional: one live swap through the guarded adapter on `0x2263` (U-4/U-5).
