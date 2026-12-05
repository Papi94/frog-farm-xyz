# Design approval sheet — 2026-12-04

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.
>
> **Partly superseded: Blue Chip, the mainnet stock trader, was removed; hosted Farmhands are testnet-only. The shipped roster is Weathervane (`regime-switch-2.0.0`) and Trench Digger; Hopper became an SDK example.**

**APPROVED, 2026-12-04, by owner delegation.** The owner said: "I trust that you make the best judgment here. If you have questions, ask them directly." Every item is approved as recommended. Exceptions:
- #24: the SEC EDGAR feeds wait until there is a role contact address, so Tier A launches without SEC.
- #2: hosting is a VPS behind Cloudflare Tunnel, plus Cloudflare Pages for the web app, on `frogfarm.xyz`.

Building starts now.

Full specs:
- `FARMHANDS-DESIGN-DRAFT.md`: the roster (Hopper the Steady Buyer, Balancer, Blue Chip, Bring your own).
- `FARMHANDS-DECISION-MODEL-SPEC.md`: how Farmhands decide; guide rules; the almanac; the decision model; journal wording; P&L; loss safeguards.
- `FARMHANDS-STRATEGIES.md` (new, final): the exact strategy for each default Farmhand, the review fixes, the backtest, the OpenRouter decision-model provider and the news feed. It wins over the other specs on any per-Farmhand detail.
- `BYO-AGENT-SPEC.md`: bring your own agent (skill, user-provided wallets, pairing, requests inbox, custom adapters).

## Roster and running live

| # | Decision | Recommended |
|---|---|---|
| 1 | Hopper (Steady Buyer: 10 tUSDC of BTC every 6 h, rules only) ships first. Its permit is 1 trade per 6 h on-chain, so the vault enforces the schedule. | Yes |
| 2 | Hosting (**updated 2026-12-04, owner decision**): Farmhand runners, Hopper included, go on a dedicated VPS later, **not the shared agent host**. Nothing runs live until that VPS exists. The indexer (with the public report route, #11) runs on that same VPS behind an outbound-only **Cloudflare Tunnel**, so the VPS has no public IP or open ports. The web app, the BYO skill and manifest, the news fetcher and uptime checks go on the **Cloudflare free tier**. **Owner decision 2026-12-04: Cloudflare preferred; no CapRover.** Frog Farm pays testnet gas (about 40 HBAR to start). | Yes |
| 3 | Hedera setup: a dedicated Hopper operator key, a buy permit (10/200 tUSDC, 14 d) and 40 HBAR now. Mint 1,000 tUSDC into the test market later, for the Balancer. | Yes |
| 4 | Names: Hopper becomes the Steady Buyer; the Balancer gets a new portrait; the farmer becomes the logo; Base Sepolia says "can't trade here" until it has a fairly priced market. | Yes |

## How Farmhands decide

| # | Decision | Recommended |
|---|---|---|
| 5 | Pipeline: guide rules decide what's allowed; the almanac (a published signal score) proposes a direction; the decision model confirms or says wait. The model alone can never trade, change a number or unblock a rule. | Yes, for v1 |
| 6 | Loss safeguards (defaults): park at −8% of budget; a daily −3% pause; park after 3 losing round trips; park if fees reach 3% while losing; park if clearly worse than holding. Owners can tighten freely; loosening needs their signature. **Revised by #21.** | Approve #21 instead |
| 7 | P&L comes only from the chain: on-chain trades valued at Chainlink prices, compared with "just held". No APY or projections. | Yes |
| 8 | First model-driven Farmhand ("Weathervane", the name is yours to pick) on Hedera after Hopper: almanac-only first, then the model in shadow mode, then the model on. | Yes |
| 9 | Decision model (**decided by the owner 2026-12-04**): the OpenRouter LFM decision model, `liquid/d1.3-ultra` from Liquid AI. It ranks #1 of 27 on Artificial Analysis's decision index (76; Jev 1.14 scores 66). It is called at `POST openrouter.ai/api/alpha/decisions` (an alpha endpoint) and pinned to the dated id `liquid/d1.3-ultra-20261130`. Our probe measured bit-identical repeats, about 0.7 s and about $0.00002 per ask. TypeSafe JEV stays an alternative behind the same interface. Remaining sub-decisions: **9a key provisioning:** a dedicated OpenRouter key used only by Frog Farm, stored in the OS secret store and as a systemd credential on the runner VPS, never printed; one key for both the trading asks and the news classifier. **9b privacy (ZDR):** every request sends `provider: {only:["liquid"], allow_fallbacks:false, zdr:true, data_collection:"deny"}`. OpenRouter lists this endpoint as true zero data retention, and the request fails closed if that changes. The detail layer says "Your notes and the situation labels are sent to OpenRouter and Liquid for the decision model, with zero data retention requested." **9c monthly budget:** a credit cap on the key of $5 a month with an alert at $2. Estimated use is at most about $0.26 a month per Farmhand plus about $0.45 for the news classifier. Hitting the cap fails safe: Farmhands hold with "Decision model unavailable". | 9a: yes. 9b: yes, as written. 9c: $5 a month cap |
| 10 | Vault v2 with on-chain park, flip spacing and a cost cap. Until then, cards say "Parking is the Farmhand's promise; to be sure, revoke the permit". | Specify now; ship with the mainnet vault |

## Bring your own agent

| # | Decision | Recommended |
|---|---|---|
| 11 | A public, signature-gated route for agents' signed reports (for example `POST /v1/reports`) on **our own indexer service** on the VPS, exposed through Cloudflare Tunnel with Cloudflare's free rate limiting and bot protection in front. It is not a separate service and not on the shared agent host. This changes the rule that intake stays on the private network. That rule exists to hide the backend IP; the backend IP stays hidden behind the Tunnel, and the route accepts only reports whose signature checks against an authorized reporter. | Yes, testnet first |
| 12 | The owner never signs off-chain messages for agents in v1. Every approval is a normal owner transaction. | Yes |
| 13 | Agent playbooks may carry up to 600 characters of the agent's own explanation, labelled "Written by the agent. Frog Farm did not check this." | Yes |
| 14 | Bind the approved playbook by appending its hash to the owner's hire transaction, if the Hedera relay test passes. Otherwise show "not verified". | Yes |
| 15 | Bring-your-own defaults to the Careful preset. Only Frog Farm-reviewed adapters in v1; custom-adapter tiers in phase 2. | Yes |
| 16 | You hold the skill and CLI release-signing key (hardware). The no-liability notice wording is fine for testnet and gets a legal review before mainnet. | Yes |

## Strategy parameters and news (added 2026-12-04)

Details and evidence are in `FARMHANDS-STRATEGIES.md`. The backtest covers Coinbase BTC hourly closes from Nov 2024 to Dec 2026, a period in which BTC fell 44%, with a simulated Chainlink feed and fills at oracle −0.5%. No decision model was run in it. Losses in every result come from BTC's fall, not from trading. Fees were small but not zero.

| # | Decision | Recommended | Evidence |
|---|---|---|---|
| 17 | Default roster: Hopper, Balancer and Weathervane. **Blue Chip moves off the default roster** to "candidate". It returns only after a backtest on the Chainlink NVDA feed history, the oracle-registry address, a confirmed cross-check price, keyless VIX, Nasdaq RSS terms and a measured pool cost of at most 30 bps per side. If it ever ships, its expiry is 7 days, not 3, and it starts almanac-only. Its old "act at confidence 0.7" path is retired. | Yes | Not backtested; several fail-closed inputs are unresolved |
| 18 | Hopper keeps 10 tUSDC every 6 h with a 200 budget, so the budget runs out after **20 buys over about 5 days**, and the card says so. Options: raise the budget to 560 (buys across all 14 days), or set a 16.8 h cadence (20 buys spread over 14 days). Its optional drawdown stop (G1) is removed. On testnet it has no news dependency. | Keep 200 and 6 h for testnet | 14-day windows: median −$1.77, worst −$54.20, best +$53.36, negative in 57%. Over 2 years it trails buying each permit's spend at the start by $2.25, so it behaves like holding. With G1 on, it parked 30 times; without resume it stopped for good after 61 buys |
| 19 | Balancer: band **±5** (was ±10), 1 step an hour, R8 dropped, **seed at 50/50**. Setup buys from cash count as seed for the daily-loss guard. Labelled "passive 50/50 with rare rebalances". | Yes | 8 trades in 2 years, +$0.26 against never rebalancing, fees $0.39, no trade in 91.5% of 14-day windows. ±10 traded once; ±3 lost $0.93 to churn. The band was chosen on this same history, so these figures are optimistic |
| 20 | Weathervane rules v1.1: trades only on **firm** almanac leans (score of ±40 or more) that come from the market itself (score without the field-mix term at +10 or more), in every phase. Phase A is almanac-only at small size. The model is switched on (Phase C) only after shadow evidence that model-confirmed ticks beat model-vetoed ones by at least one round trip (100 bps). Seed 250 tUSDC of cash. Name: "rules-led, model-checked". | Yes | v1.1 Phase A over 2 years: −$50.19 while BTC fell 44%, a timing result of only +$1.63 against holding the same average BTC, 46 trades, $2.24 fees, no trade in 51% of weeks, worst week −$13.33. The old version with the model always agreeing made 163 trades and paid $8.13 in fees for no gain. The model's edge is unproven |
| 21 | Safeguards v1.1, replacing #6 for Weathervane and Blue Chip. **G1:** park when its *own trading* (result minus holding the same average BTC) has lost $6 (4% of budget). **G2:** pause 24 h on a $2.25 daily strategy loss; a second trip within 7 days parks it. **G3:** 3 losing trims pause *buys* for 72 h; trims are still allowed. **G5:** park when fees over 30 days reach 2% of the field, counted across renewals. **G6** is dropped. **New:** an owner alert at −8% of budget, with no trade effect. Parking never sells, and parking does not trim back to target in v1. | Yes | The old guards fired on ordinary 3–4.5% BTC days: 32 G2 pauses and 11 parks. v1.1: 2 pauses and 1 park over 2 years. On ETH, weeks parked fell from 10–25% to 3–4% |
| 22 | When the news check is down (unknown), Weathervane and Blue Chip **hold fully**; Weathervane previously allowed small trims. The trading model never sees news. | Full hold | Review: news in the model's state could supply the second "sell" check, and a feed outage could permit trims |
| 23 | **News feed** (new; the approved spec excluded news). News may only hold back: it blocks, freezes or shrinks, and never enables a trade. Phase N-A at launch uses official and structured sources with no model: severe-event freeze (R18), macro quiet windows (R20), news storm (R24) and news health (R25). Phase N-C comes after about 200 hand-labelled headlines and this owner's further approval: a headline classifier on the same pinned model, used only for R19 (no buying into a hack), R23 (enforcement) and the T6 penalty. A classifier can never produce a "severe" flag. Headlines are shown only as quoted, cited third-party text, never in reports or model input. | Approve N-A now; N-C later | Not backtested: there is no news history. Restrict-only means a spoofed headline can at worst cause holds |
| 24 | News sources. **Tier A (approve):** Nasdaq Trade Halt RSS, SEC EDGAR 8-K and enforcement feeds, Federal Reserve RSS plus the hashed 2027 FOMC calendar, the BLS release calendar, the Coinbase and Hedera status pages, DefiLlama hacks and on-chain USDC peg. **Tier B (shadow only until N-C):** GDELT. **Excluded:** CryptoPanic, CoinDesk, Reuters, social sentiment and vote counts. SEC requires a User-Agent with a contact email: please supply a role address. | Approve Tier A; GDELT in shadow; supply an SEC contact address | SEC, Fed and BLS material is public domain. Nasdaq and GDELT display terms are only partly read, so legal review comes before mainnet |
| 25 | Before launch: replay the real Hedera testnet Chainlink price history to measure how often the price-sanity rules skip trades. Before any "beats holding" wording: an out-of-sample 2017–2024 backtest with frozen parameters, plus a cheap (under $1) replay of the decision model on historical states. | Yes | The emulated feed never triggered R7/R1h. All results come from one 2-year path |
