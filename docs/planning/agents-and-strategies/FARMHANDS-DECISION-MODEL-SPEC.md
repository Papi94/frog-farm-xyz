# Farmhands decision model: spec v1.1 (2026-12-04)

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.
>
> **Partly superseded: The decision model shipped as optional and off by default, and may only veto a Weathervane buy. Blue Chip, the mainnet stock trader, was removed; hosted Farmhands are testnet-only. The shipped roster is Weathervane (`regime-switch-2.0.0`) and Trench Digger; Hopper became an SDK example.**

**v1.1 changes (2026-12-04, owner decisions):** (1) the decision provider is now the **OpenRouter LFM decision model**, `liquid/d1.3-ultra-20261130` (Liquid AI's d1 family), via `POST https://openrouter.ai/api/alpha/decisions`. TypeSafe JEV stays an alternative provider behind the same interface. (2) News signals are added (X14, rules R18–R25, invariant N0: news only removes actions). (3) The final per-Farmhand strategies (Hopper, Balancer, Weathervane, Blue Chip as a candidate), the review fixes, the revised safeguards and the backtest are in **`FARMHANDS-STRATEGIES.md`**, which wins over this file on any per-Farmhand detail. Runners go on a VPS later, not the shared agent host. Sections 0 and 1 below are kept as the original judging record.

Status: spec for the owner. Nothing here runs yet. It builds on `FARMHANDS-DESIGN-DRAFT.md`, and assumes its plan steps 1 to 10 are done: Hopper live on Hedera testnet, the indexer on CapRover, the runner on a VPS (v1.1: not the shared agent host), and the v2 schema pipeline. I checked three repo facts. `farmhand.go:103` calls `Policy.Gate` before the provider call at line 109, but stale feed, budget, floor and min-confidence run in `Policy.Decide` after it (line 120). Grants are one-directional (`FrogVault.sol` `Grant`), so a trading Farmhand holds a buy grant and a sell grant. Report payloads are capped at 8192 bytes (`schemas/reports/README.md`).

## 0. Judge's verdict

**This is a hybrid.** The skeleton comes from **Architecture 1 (Rulebook + Rubric Judge)**: the fixed precedence order, the rubric-judged decision form, the verification tiers, and parking with owner-signed resume. Four parts come from **Architecture 2 (Almanac)**: its integer scorecard (the deterministic "almanac" that proposes a direction), its almanac-only mode, its phased rollout, and two of its safeguards. Its "safeguards that can only say less" principle survives as the same precedence rule.

| Criterion | Arch 1 | Arch 2 | Winner and why |
|---|---|---|---|
| Clarity for a non-crypto user | 4 | 3 | **Arch 1.** "3 of 4 checks leaned buy, strongest: matches your note" reads plainly. "Model picked the dip-buy profile, ×1.5 on stretch" does not. Arch 2's points tally is clear, so the hybrid keeps it for the rules part. |
| Honesty (no invented reasons) | 5 | 4 | **Arch 1.** The model's readings are shown exactly as they fed the decision. Arch 2's profile multipliers act indirectly, which invites after-the-fact stories. Arch 2 also falls back silently to trading on the rulebook alone when the model fails. |
| Reproducibility and verifiability | 4 | 5 | **Arch 2.** More of the decision is pure arithmetic. The model's power is bounded, and the "rulebook only" switch makes the whole decision replayable bit for bit. |
| Feels "advanced" | 4 | 4 | **Tie, so hybridize.** Arch 1 uses the model more richly (rubric plus action); Arch 2 reads data more richly (5-signal almanac). The hybrid has both. |
| Robust to bad data | 5 | 4 | **Arch 1.** If any essential input is unknown, it blocks new trades. Arch 2 scores an unknown input as 0 and lets one of five be missing, which quietly shifts the score. |
| Cost and latency | 5 | 5 | **Tie.** Both make one Jev request of about 100 ms, costing under $0.03 per Farmhand per day. Arch 2 skips the model when the score is far from the line, which is marginally cheaper. |
| Buildable on Hedera in 2–3 days | 3 | 4 | **Arch 2.** The almanac-only mode goes live with no TypeSafe key; the model is added in shadow mode later. |

**Conflicts resolved:**
- **Who proposes and who decides.** In Arch 1 the model chooses; in Arch 2 the score decides and the model nudges it by ±15. **Hybrid: the almanac proposes, the model confirms or vetoes, and the rules can always say no.** The model never changes a number. Its agreement sets the size.
- **When the model fails.** Arch 2 trades on the rulebook alone; Arch 1 holds. **Arch 1 wins** (hold, `model-unavailable`). Switching a Farmhand to almanac-only is an owner choice that changes `paramsHash`, never a silent fallback.
- **Thresholds.** Chase cap 4% (Arch 1). Exposure band 20 to 60% BTC with trims only above 35% (Arch 1). Flip spacing 12 h (Arch 1). Drawdown stop −8% of a 150 budget (Arch 1). From Arch 2: a second daily-loss trip within 7 days parks, and "worse than just holding" parks. Arch 2's 24 h hysteresis is dropped because R6 and G4 already cover it.
- **Edge vs cost.** Arch 2's "typical daily swing ≥ 2× round trip" would block most days, because BTC's median daily move is often under 2%. **Adopted:** the typical 2-day move must be at least 1.5× the round-trip cost (one signal, one sentence).
- **Anti-wobble.** Arch 1 asks for the same answer two ticks in a row. **Replaced by** a reading cache keyed by `requestHash` plus asking both option orders in the same tick. It is just as stable, faster, and easier to explain ("same situation as 12:05").

## 1. The answer in two sentences

**A Farmhand follows a playbook you approve before hiring it. Its exact rules decide what it may do. A scored almanac of market signals says which way things lean, and a decision model checks that lean against your notes. It trades only when the rules allow it and the almanac and the model agree, and it trades bigger only when they agree more strongly.** **Every check, rule firing and safeguard becomes a signed journal entry written in fixed plain sentences, and every dollar result is counted from the chain, never taken from what the Farmhand says.**

## 2. Pipeline

```
S0 Snapshot @ block B   chain: grants, balances, Chainlink rounds, spreadBps, gas, adapter inventory
                        market: Coinbase/Kraken/Deribit/Hyperliquid with exact candle windows; failure → "unknown"
S1 Book (chain only)    Executed events × Chainlink round current at each block → P&L, streaks, last trade
S2 Safety gate (facts)  grant live, window, budget, fresh oracle, peg, gas, inventory, hours → fail = hold, model not asked
S3 Safeguards G1–G7     from the S1 book → PAUSED or PARKED, signed guard.v1
S4 Signals → Almanac    buckets + integer points T1–T5 → score and lean (always computed: "would have bought")
S5 PRE guide rules      R1–R8 shrink allowed ⊆ {hold,buy,sell}; {hold} → stop, model not asked
S6 Decision model       liquid/d1.3-ultra-20261130 via OpenRouter (JEV alternative), one request: rubric C1–C4 + action asked in both option orders
S7 Decision form        strict validation; code derives verdicts from probabilities
S8 POST guide rules     R9–R12: reading bar, checks agree, almanac agrees, size tier
S9 Sizing (code)        cap × tier, shrunk to budget, balance, band; < $5 → hold
S10 Final gate          re-read grant, simulate; minAmountOut = vault priceFloor, always
S11 Execute             vault.execute → Executed event (the only source of amounts)
S12 Signed report       decision.v2 | hold.v2 | guard.v1 | execution-context.v2 (typed EIP-712, no free text)
Journal (browser)       catalog sentences from typed fields; re-checks arithmetic, chain inputs and P&L
```

**Which wins.** The order is fixed and the first "no" settles it: Permit (chain) > Safety gate > Safeguards > Pre-rules > Model > Post-rules > Sizing > Vault floor (chain). Rules only remove actions or shrink sizes, and never force a trade. The model chooses only from the allowed set and can never unblock a rule. **Hold always wins.** Everything except S6 is a pure, versioned function, written in Go with a TypeScript twin:

- `Assess(inputs, rulebook, form) → Outcome`
- `Book(executions, rounds) → Ledger`

## 3a. Guide-rules catalog v1

Every rule lives in the rulebook JSON with an id, a type enum, a stage and exact parameters, all covered by `paramsHash`. The copy catalog renders each rule's sentence, so the owner approves at hire **the same sentence** the journal later shows.

**Weathervane** is the working name. It is model-led and trades tUSDC/tWBTC on Hedera testnet with the mandate *accumulate with trims*.

| Id | Stage | Plain sentence | Exact threshold | Effect |
|---|---|---|---|---|
| R1 | pre | No trades when key market data is missing or old. | Any of exec price, ref price, trend or weather is `unknown`, or ref price is older than 15 min or candles are older than 2 h | allowed = {hold} |
| R2 | pre | No new buys in stormy markets. | 24 h realised vol > 2× its 30-day median, or DVOL > 70 | no buy |
| R3 | pre | Don't buy when BTC is more than 4% above its 7-day average. | ref price vs the average of 7 Coinbase daily closes > +400 bps | no buy |
| R4 | pre | Sell only to trim. | sell only if share ≥ 3500 bps and (almanac leans sell or share > 6000) | no sell |
| R5 | pre | Keep BTC between 20% and 60% of the field. | buy blocked at share ≥ 6000 bps; sell blocked at share ≤ 2000 | no buy / no sell |
| R6 | pre | Wait 12 hours before trading the other way. | last opposite Executed event (from chain) < 43200 s ago | blocks that side |
| R7 | pre | Don't trade when the test market is out of line with real prices. | \|Chainlink − median(Coinbase, Kraken)\| > 150 bps | {hold} |
| R8 | pre | Trade only when BTC usually moves at least 1.5× what a round trip costs. | median \|2-day return\| over 30 d ≥ 1.5 × (2 × spreadBps + owner-paid gas) = 150 bps today | {hold} |
| R9 | post | Act only on a strong reading. | p(choice) ≥ 0.80 in **both** option orders (the probability, never the provider's `confidence`) | hold |
| R10 | post | At least two checks must agree. | ≥ 2 of C1 to C4 lean the chosen way at moderate or stronger, and none strongly against | hold |
| R11 | post | The almanac and the model must agree. | almanac leans the chosen way: score ≥ +20 for a buy, ≤ −20 for a sell | hold |
| R12 | post | Bigger sizes need more agreement. | small 40% = lean 20–39; medium 70% = firm (≥ 40); full 100% = firm + p ≥ 0.92 in both orders + ≥ 3 checks agree + calm weather. Almanac-only mode: firm → small only | tier cap |

Tiers are shares of the per-trade cap: small is 10 tUSDC, full is 25 tUSDC.

**How the rules and the model compose, in one line for the card:** "Rules decide what's allowed. The almanac proposes. The decision model confirms or says wait. It starts small."

**Other Farmhands** (v1.1: the exact per-Farmhand rule sets, including R18–R28 and the Weathervane changes, are in `FARMHANDS-STRATEGIES.md`):
- **Hopper:** R1 plus its schedule rule.
- **Balancer:** R1, R7, R8 plus its band rule.
- **Blue Chip** (later) adds:
  - R13: regular market hours only, from the rulebook calendar.
  - R14: a trading halt or a paused oracle registry.
  - R15: a reopen gap above 2% against the last feed value means waiting 30 min.
  - R16: an NVDAc DEX premium above 2%.
  - R17: the owner's quiet days around earnings.

**In the journal:** a blocking rule is the headline, for example "Rule R3 blocked a buy: BTC is 6.0% above its 7-day average (limit 4%)". Layer 2 lists every rule as a row (id, sentence, observed, limit, result), including rules that passed. The card shows a **"blocked N times this week"** counter per rule, so an over-strict playbook is visible. Coalesced holds read "R3 blocked buys 14 times between 09:05 and 13:10".

## 3. Signal catalog v1

Each signal is verifiable in one of three ways:
- **Chain** (lock): re-read on chain by round or block.
- **Re-check** (circle): the browser fetches the same candle window again. CORS is open on Coinbase, Kraken, Deribit and Hyperliquid.
- **Says** (speech bubble): the Farmhand's snapshot. It cannot be reproduced.

**Crypto starter set (Hedera testnet, BTC):**

| Id | Plain name | Source | Cadence | Verify | Template |
|---|---|---|---|---|---|
| X1 | Test-market price | Chainlink BTC/USD Hedera testnet `0x058fE79C…9ABd`, `getRoundData` | 0.5% move or 24 h | Chain | "BTC $93,000 (updated 14 min ago)" |
| X2 | Cash on peg | Chainlink USDC/USD (Hedera testnet); gate > 100 bps off | 0.5% / 24 h | Chain | "Real USDC is on its $1 peg (tUSDC counted as $1)" |
| X3 | Real-market price | median of Coinbase BTC-USD and Kraken XBTUSD 1-min closes | 1 min | Re-check | "Real markets $93,080: test market in line" |
| X4 | Trend (T1) | Coinbase daily: 7-day vs 30-day average close | daily | Re-check | "Rising slowly" |
| X5 | Stretch (T2) | X3 vs the 7-day average close | 1 min | Re-check | "3.1% below its 7-day average" |
| X6 | Field mix (T3) | vault tWBTC and tUSDC at block B, valued at X1 | tick | Chain | "Your field is 38% BTC (range 20–60%)" |
| X7 | Day move (T4) | Coinbase hourly, 24 h return | hourly | Re-check | "Down 2.1% today" |
| X8 | Crowding (T5) | Hyperliquid `fundingHistory`, 24 h average | hourly | Re-check | "Traders aren't crowded" |
| X9 | Weather | realised vol from Coinbase hourly + Deribit DVOL | hourly | Re-check | "Markets are calm" |
| X10 | Trading cost | adapter `spreadBps` (50) × 2, + gas if the owner pays | tick | Chain | "A round trip costs about 1.0%" |
| X11 | Typical move | median \|2-day return\|, 30 Coinbase daily closes | daily | Re-check | "BTC usually moves 2.4% in two days" |
| X12 | Own book | Executed events on its grants × X1 rounds | tick | Chain | "Down $1.45 since hire" |
| X13 | Model health | errors and order disagreements, last 20 asks | per ask | Says | "Decision model answered 20 of 20" |
| X14 | News flags (v1.1) | indexer-signed `newsSnapshot.v1`: typed flags {category, asset, direction, severity, sources, itemIds} from Tier A official/structured feeds (Nasdaq halts, SEC EDGAR, Fed, BLS, Statuspage, DefiLlama) and, in a later phase, classified Tier B headlines (GDELT). Bucket none/watch/alert/severe/unknown | poll 1–5 min | Archived | "No news holds" / "Rule R18: a severe event was reported 2 h ago" |
| X15 | News storm (v1.1) | GDELT DOC 2.0 volume z-score and average tone for the asset query (no model) | 15 min | Re-check | "News volume normal" |
| X16 | Macro calendar (v1.1) | hashed FOMC table + BLS iCalendar (CPI, Employment Situation) | daily | Chain (hashed) | "Next US data release 08:30 ET" |

**Almanac points** (integers, published in the rulebook):

| Signal | Points by band |
|---|---|
| T1 trend | falling fast −20, falling −10, flat 0, rising +10, rising fast +15 (capped low so it doesn't chase) |
| T2 stretch | ≤ −6% +30, −6 to −2% +15, ±2% 0, +2 to +6% −15, ≥ +6% −30 |
| T3 field mix vs a 40% target | light (≤ −15 pts) +25, a bit light (−15 to −5) +10, on target 0, a bit heavy −10, heavy −25 |
| T4 day move | ≤ −4% +10, ≤ −1.5% +5, flat 0, ≥ +1.5% −5, ≥ +4% −10 |
| T5 crowding | crowded short +10, neutral 0, busy −10, crowded long −20; unknown scores 0, since it can never enable a trade (v1.1: unknown scores −20 for a buy test and +10 for a sell test, see `FARMHANDS-STRATEGIES.md` §0.5) |
| T6 news (v1.1) | watch −10, alert −20, only against a positive score, never below 0 |

The score is the sum of the points. Lean: under 20 in either direction is no lean, 20 to 39 leans, 40 or more is firm, and the same cut-points apply on the sell side. The bucketers are shared Go and TS code with common test vectors.

**Stock starter set (Blue Chip, Base mainnet, later):**
- S1: Chainlink "Coinbase NVDA" `0x04689a41…8513` for price, age, and a zero or jump sanity check (Chain).
- S2: L2 sequencer feed `0xBCF85224…6433`, used as a gate with a 1 h grace period (Chain).
- S3: session calendar in the rulebook (Chain in effect, because the table is hashed).
- S4: Coinbase oracle registry paused or MultiplierUpdated, used as a gate. The address is still to be found.
- S5: Nasdaq halts RSS, fetched by the indexer (Says, "as reported").
- S6: `xyz:NVDA` reopen gap from Hyperliquid (Re-check).
- S7: VIX close plus the `xyz:SP500` change, used as weather.
- S8: NVDAc DEX price vs the feed (Chain at a block).
- S9: QuoterV2 cost for the real trade size, which feeds R8 (Chain).

**Excluded:**
- Pyth: Hermes now needs a paid key.
- Binance: returns 451 to US IPs.
- Social sentiment, vote counts and "panic scores": manipulable. (v1.1: *news* is no longer excluded. It enters only as typed, restrict-only flags (X14–X16); headline text never enters reports or the trading model's state. Sources, taxonomy and injection defences: `FARMHANDS-STRATEGIES.md` §8.)
- Uniswap TWAP on testnets.

## 4. The decision form, validation, determinism

**State sent to the model.** It contains only buckets: no prices, times, addresses, permission flags, or almanac score. Leaving out the score keeps the model's readings independent, which is what makes "agreement" meaningful.
`{mandate, notes (owner text ≤ 280 chars, in paramsHash), situation: {trend, vs_7d_avg, day_move, weather, crowding, ref_gap}, position: {share, band, last_trade}}`. News never enters the state (v1.1, invariant N0).

**Questions (one request):**
- **C1 notes fit:** does the situation match what the owner's notes describe as a time to add or trim?
- **C2 setup:** is this a pullback in a rise, a breakdown, or neither?
- **C3 risk:** weather, crowding and the reference gap.
- **C4 position:** grow, stay or shrink given the band.

C1 to C4 are each a Score question on one 5-level scale, from 1 (clearly trim) to 5 (clearly add). The request also carries `action`, a Choice over the allowed set in the order [hold, buy, sell], and `action_rev`, the same Choice in reverse order, which cancels any first-option bias. Go maps sort keys, so criteria need an ordered encoder (v1.1, `FARMHANDS-STRATEGIES.md` §7).

```jsonc
// schemas/decisions/decision-form.v1.schema.json — Go decodes strictly; code fills derived fields
{
  "formVersion": "1",
  "rubric":   {"id": "weathervane-btc", "version": "1.0.0", "hash": "0x…"},
  "allowed":  ["hold", "buy"],                                   // from S5; always contains hold
  "almanac":  {"score": 30, "lean": "buy", "points": {"T1": 10, "T2": 15, "T3": 0, "T4": 5, "T5": 0}},
  "action":   {"choice": "buy", "pBps": 8600, "pRevBps": 8400, "agree": true, "distBps": {"hold": 1400, "buy": 8600}},
  "criteria": [{"id": "C1", "levelBps": [100, 300, 1200, 3900, 4500], "expectedX100": 438,
                "verdict": "lean-buy", "strength": "strong"} /* C2..C4 */],
  "model":    {"provider": "openrouter", "id": "liquid/d1.3-ultra-20261130", "servedSlug": "liquid/d1.3-ultra-20261130", "requestHash": "0x…", "cached": false}
}
```

**How code derives verdicts.** E is the expected level. A criterion is **lean-buy** if E ≥ 3.50 and levels 4 and 5 hold ≥ 55% of the probability mass. **Lean-sell** is the mirror. Otherwise it is **neutral**. Strength is set by \|E − 3\|: under 0.50 is weak, 0.50 to 1.24 is moderate, and 1.25 or more is strong.

**Validation rejects the answer and holds with `invalid-model-answer` when:**
- the choice is not in `allowed`;
- a criterion is missing or unknown;
- a level array is not 5 long;
- a distribution is off 10000 by more than 2 bps;
- `model.id` is not the pin;
- the rubric hash is not the rulebook's `rubricHash`.

**Transport handling (v1.1, OpenRouter).** `POST https://openrouter.ai/api/alpha/decisions` (alpha endpoint) with `provider: {only:["liquid"], allow_fallbacks:false, zdr:true, data_collection:"deny"}`; no temperature, seed, user, session_id or trace. Answers are decoded strictly, tolerating `id`, `provider`, `usage.cost`, `is_byok` and `cost_details`; non-empty `annotations` or any `refusal` → `invalid-model-answer`. 429, 502, 503, 524 and 529 retry with backoff and honour Retry-After; 402/403 (credit cap) and 400/401/404/413 (config) hold with `model-unavailable` plus an owner alert. Full mapping: `FARMHANDS-STRATEGIES.md` §7. The JEV client (`https://api.typesafe.ai/v1/systemone`, pin `jev-1.14.0`) stays selectable as `DECISION_PROVIDER=jev`.

**Determinism and reproducibility:**
- **Hashes in every report:** `paramsHash` (the whole rulebook), `rubricHash`, `inputsHash` (keccak of the canonical inputs with their refs), `requestHash` (keccak of the canonical provider request bytes), and the model id that answered.
- **Replay:** `farmhand replay <audit-record>` recomputes S2 to S5 and S7 to S10 bit for bit from the inputs, the rulebook and the recorded probabilities. CI fails if Go and TS disagree on any vector in `schemas/farmhands/vectors.json`. The model call itself is **recorded, not reproduced**, because the decision model has no seed or temperature (measured: d1.3-ultra returned bit-identical answers to 5 identical requests, but that is not guaranteed). The private audit log on the runner host keeps the request bytes and the full response.
- **Caching:** the state holds only buckets, so the same situation produces the same request bytes. The runner caches readings by `requestHash` for 60 min, which makes the decision a pure function of the situation within that window. A cached reading is marked `cached: true`, and the journal says "same situation as 12:05". OpenRouter response caching does not cover the Decisions endpoint. v1.1: a cached reading is used only while the last live ask (≤ 15 min) succeeded with the same served slug, and the cache is cleared on any slug or rulebook change.
- **Controls:**
  - Pin the dated slug `liquid/d1.3-ultra-20261130` in the request and in paramsHash, and require the response's `model` field to equal it (any other slug → `invalid-model-answer`, hold, owner alert).
  - Ask in both option orders.
  - Before turning the model on, run a stability test: about 200 recorded states, each asked 15 times in both orders. A criterion that flips more than 10% of the time near its cut-points is rewritten or dropped.
  - Every day, re-ask 20 frozen anchor states and alert on any change.
  - Moving the pin means re-running the stability test and publishing a new rulebook version.

## 5. Explanation design

**The explanation is the decision's own data.** The decision model cannot write text, and v2 removes `summary` and `note`, so reports carry no free text. Every sentence comes from the UI copy catalog, keyed by rule, guard, criterion, bucket and outcome code. CI fails if any code lacks copy. An unknown code renders as "Held for a reason this app version doesn't describe yet".

The **decisive reason** is the first "no" in precedence order. For a trade, the reasons are the agreeing checks, ranked by strength, plus the almanac. Layer 1 shows at most 3 reasons plus "and N other checks passed". Layer 2 lists everything, including what pushed the other way. Holds use contrastive framing ("Held instead of buying…").

**Journal card, three worked examples (final wording):**

> **Bought a little BTC** · 12:05 · *Signed by your Farmhand*
> Bought 0.00010699 tWBTC for 10 tUSDC (small size).
> **Why:** BTC is 3.1% below its 7-day average and markets are calm, so the almanac leans buy (+30). The decision model agreed on 3 of 4 checks (strongest: matches your note "add on dips"), and its buy reading was strong both ways we asked.
> **Why small:** the almanac leans but isn't firm. Bigger sizes need +40.
> **What would change its mind:** it stops buying if BTC rises above $99,840 (rule R3) or your field reaches 60% BTC (rule R5; now 38%). Next look 12:10.
> *Notebook:* Chain says: paid 10.000000 tUSDC, got 0.00010699 tWBTC, minimum allowed 0.00010538 🔒. Farmhand says: expected 0.00010699. Test-market fee $0.05. Gas 0.38 HBAR, paid by Frog Farm. 6 of 11 inputs checked on chain · Rules add up ✓

> **Waited** · 12:35 · checked 6 times since 12:05
> Held instead of buying: the almanac leans buy (+32), but the decision model didn't agree strongly enough. Its buy reading was moderate (66; your playbook needs 80). Only the trend check leaned buy.
> **What would change its mind:** a strong buy reading with 2 checks agreeing. Next look 12:40.
> *Notebook:* Decision model (Farmhand says): buy 66 / hold 34, asked both ways, same answer, liquid/d1.3-ultra. "How strongly it leaned, not a chance of profit."

> **Parked: needs your OK** · Dec 9, 09:40
> Down $12.40 since hire, past your $12.00 stop (8% of the 150 tUSDC budget). It won't trade again until you say so. Just holding would be down $9.80.
> Your permit is still active. Parking is the Farmhand's promise; to be sure, revoke the permit.
> **[Let it continue] [Change the stop] [Revoke permit]**
> *Notebook:* Chain says −$12.40 from 11 trades 🔒 (tap to list them). Farmhand says −$12.38.

Other lines:
- "Rule R3 blocked a buy: BTC is 6.0% above its 7-day average (limit 4%). The decision model wasn't asked."
- "The price guard couldn't confirm a fair price, so it didn't trade."
- "Decision model unavailable: holding."

**Playbook card (before hiring):**
- **The Promise** (lock): cap, budget, expiry, window and floor, all from `getGrant`.
- **The Playbook** ("habit, not a limit"): R1 to R12 and G1 to G7 as the catalog sentences with their numbers.
- **How it decides:** the three-line composition above.
- **What to expect:** "Most days it does nothing. It can lose money. Test market: fills at oracle −0.5%; the BTC price moves in 0.5% steps."
- The rulebook version and fingerprint. "Running the playbook you approved" appears only when `paramsHash` matches.

**What would change its mind.** Code computes at most 2 items, cheapest first:
1. A time unlock: "Can sell again after 22:05".
2. A price taken exactly from rule params: "below $99,840".
3. A field-mix crossing.
4. An almanac gap: "needs the almanac at +20 (now +12)".
5. A model gap.
6. A parked state: "Waits for your OK".

It always ends with "Next look HH:MM".

**Confidence wording:**
- Layer 1 shows only weak, moderate or strong, next to the bar the playbook needs.
- Layer 2 shows "buy reading 86 (needs 80): how strongly it leaned, not a chance of profit".
- The provider's `confidence` field never reaches the UI.
- The detail layer calls it "decision model". The word "AI" never appears, and layer 1 has no model badge.
- The seal reads "Signed by your Farmhand", with the tooltip: "It came from your Farmhand unchanged. That doesn't mean it was right; trades are checked against the chain."

**Track record vs holding:** the Harvest ledger (§8b), on the card and in the journal header.

**Farm metaphor, plain words first.** An **Almanac board** hangs on the barn wall:
- weather (calm / normal / stormy);
- wind (the trend);
- a field gauge for the BTC share, with the 20–60% band painted on;
- a lean dial from "trim" to "add", with marks at ±20 and ±40.

Beside it are the decision model's **notebook ticks** ("agrees" or "doesn't agree"). Every icon carries its sentence, and the art never replaces the words.

## 6. Signed report v2 additions

The EIP-712 envelope stays as it is (it signs `kind` plus `payloadHash`). New kinds go in `eip712.json`. Integers are decimal strings: prices in E8, USD in E6, ratios in bps. There is no free text.

**decision.v2 and hold.v2** are v1 minus `summary`, with `provider` replaced by `model {name: openrouter|jev|mock|rules, id, servedSlug?, requestHash?, cached?}`, plus an `assessment` object:

```
assessment: {
  rulebook {id, version, paramsHash, rubricHash, mode: almanac|almanac+model},
  block, inputsHash,
  inputs[≤13] {sig, src, val, bucket, ageS, ref: {feed, roundId} | {block} | {venue, candleStart, intervalS, count}},
  almanac {score, points {T1..T5}},
  rules[] {id, type, stage, res: pass|block-buy|block-sell|hold|tier-cap|n-a, obs, lim, unit},
  guards[] {id, state: ok|paused|parked, obs, lim},
  allowed[],
  judge {asked, choice, pBps, pRevBps, criteria [{id, lv[5]}]},
  outcome {choice, decidedBy, tier},
  sizing {capIn, tierBps, target, limitedBy, amountIn},
  nearestFlip[≤2],
  bookClaim {sinceHireE6, last24hE6, costE6, losingStreak, throughBlock},
  nextLookAt
}
```

`bookClaim` is what the Farmhand says about its own P&L. hold.v2 adds the `reasonCode` enum: rule-block, guard-paused, guard-parked, model-below-bar, model-orders-disagree, checks-disagree, almanac-disagrees, model-unavailable, invalid-model-answer, too-small. It also adds `coalesce {ticksSinceLast, sameSituation, ruleFireCounts[]}`. A hold is signed when (reasonCode, decidedBy) changes, plus a 30-minute heartbeat. The worst case is about 4.8 KB, and a CI test enforces the 8192-byte cap.

The other new and changed types:
- **guard.v1**: `{paramsHash, guardId, type, event: tripped|cleared|paused|parked|resume-accepted, obs, lim, unit, basis {fromBlock, toBlock, executions, lastTx}, resume: owner|time, resumeAt?, ownerApprovalDigest?}`.
- **execution-context.v2**: v1 minus `note`.
- **Owner approval** (new domain "Frog Farm Owner Approval" v1): `FarmhandResume(address vault, address operator, uint256 buyGrantId, uint256 sellGrantId, uint64 parkedSequence, bytes32 paramsHash, uint64 expiresAt)`. The indexer accepts it only if the signer is `vault.owner()` on chain, and the runner and the browser check again.
- **Rulebook doc** (served by the indexer; its keccak is `paramsHash`): mode, rules, guards, almanac points and cut-points, rubric, tiers and the gas constant.

**What the browser re-verifies:**
1. **Chain (lock):**
   - Executed amounts, `minAmountOut` and `routeHash`, and the grant limits.
   - Each price, via `getRoundData(roundId)`, including whether that round was current at the block: `updatedAt` ≤ block time, and the next round is absent or later. This needs no archive node, which matters because Hedera's relay may not serve historical `eth_call`.
   - The adapter spread and gas from receipts.
   - The **entire P&L ledger**, recomputed with the shared TS `Book`.
2. **Re-check (circle):** it fetches the candle windows again and re-buckets them. A difference within one band step reads "differs slightly"; anything larger is a warning.
3. **Arithmetic ("Rules add up"):** it re-runs the almanac points, every rule against its limit, the allowed set, the verdicts from `lv`, R9 to R12 on the signed probabilities, the tier, the sizing (from `getGrant` and balances) and nearestFlip. Any mismatch shows "The Farmhand's numbers don't add up".
4. **Rule audit over time:** using chain data only, at every Executed event it evaluates G1 to G6 and R5 and R6. A trade that a safeguard should have stopped, or one made after a parked report without a valid FarmhandResume, shows **"Chain says it traded after its stop"** in warning style, with a prompt to revoke.
5. **Farmhand says (speech bubble):** the model's answer (only requestHash, model id and probabilities), the open-interest snapshot and model health. **Honest limit:** the model's answer is recorded, not provable.

## 7. Mapping onto the roster

| Farmhand | Engine path | Model | Safeguards | Status |
|---|---|---|---|---|
| **Hopper** (Steady Buyer) | schedule rule + R1; no almanac gate (it buys regardless of price, by design) | No | G1 as an owner option, **off by default** (DCA buys dips on purpose; the card says so) | Ships first (draft plan) |
| **Balancer** | band rule + R1, R7, R8 | No | G2, G4, G5 | Day 2 stretch |
| **Weathervane** (new) | full pipeline; Phase A runs almanac-only, Phase C adds the model | Yes, the first model-led Farmhand | G1 to G7 | §8 |
| **Blue Chip** (NVDAc) | full pipeline + stock signals and R13 to R17; replaces its single-Choice v1 | Yes | G1 to G7 | Waits for Base mainnet |
| **Mechanic** (bring your own) | unknown | n/a | The chain-counted Harvest ledger and the rule audit for G1 to G3 still apply, read-only | Today |

Rule-led Farmhands run the same engine with S6 skipped, and their own rule is `decidedBy`. **v1.1:** Blue Chip is a candidate only and is not on the default roster until its launch blockers clear (`FARMHANDS-STRATEGIES.md` §5). **Lookout** stays retired, because Weathervane covers dip buys and trims, with guard rails.

## 8. Build plan

Owners: **C** = Claude backend (Go) · **X** = Codex data layer (schemas, indexer, TS twins) · **G** = Gemini UI · **O** = owner (keys, grants, funds; never agents). **Key** marks steps that need the OpenRouter API key (v1.1; dedicated, credit-capped), which is kept in the OS secret store or a systemd credential and never printed. Every other step runs on the `mock` provider.

| # | Step | Who | Effort | Key |
|---|---|---|---|---|
| 1 | `signals` package: X1 to X13 fetchers with refs, bucketers, almanac points, the round-at-block helper; TS twin + shared vectors | X (fetchers), C (bucketers) | 1 d | |
| 2 | Rulebook schema, Weathervane v1 defaults, `paramsHash`; copy catalog for every rule, guard, criterion, bucket and code (CI-enforced) | X + G | 0.5 d | |
| 3 | Engine `Assess` (S2 to S10, precedence, allowed set, R9 to R12, tiers, nearestFlip, decisive reason); safeguards and pre-rules **before** the provider; `farmhand replay`; boundary table tests | C | 1 d | |
| 4 | `Book` in Go (indexer `/v1/pnl`) and TS: average cost, realized/unrealized, cost split, baselines, periods; golden vectors (partial fills, pre-hire inventory) | X | 1 d | |
| 5 | Safeguards G1 to G7, guard.v1, PAUSED/PARKED state machine with fail-closed restart, FarmhandResume type + vectors + cast check + ingest | C (+X ingest) | 1 d | |
| 6 | decision.v2, hold.v2, guard.v1 and execution-context.v2 schemas, indexer validation and UI decoders in one change; payload-size CI test | X | 0.5 d | |
| 7 | Journal layers, Almanac board (a text table first), Harvest ledger, playbook card, pills (Parked / Paused / Model unavailable), "Rules add up", rule audit, blocked-N counters | G (X wires data) | 1.5 d | |
| 8 | Decision client v2 (v1.1: new `openrouter` provider modelled on the Jev client; Jev kept): ordered criteria encoder + reversed ask, multi-answer decoding, tolerant `usage`, 429/529 backoff, pin check, act on p(choice), fix the impossible fixture (confidence 0.83 with p 0.83), bucket-only state, reading cache | C | 0.5 d | |
| 9 | **Owner:** Weathervane operator key; buy grant tUSDC→tWBTC (25 per trade, 150 total, 7 d, 2 per 6 h, 2% floor, token-pair route); sell grant (≈ $25 per trade, ≈ $150 total at the hire price); 40 HBAR; ≥ 1,000 tUSDC + some tWBTC in the adapter; authorize-reporter | O | 30 min | |
| 10 | **Phase A:** `frogfarm-farmhand@weathervane` almanac-only, 24 h `--dry-run`, then live; monitor report age, guard state and error rate (alerts only) | C | 0.25 d | |
| 11 | **Phase B:** live OpenRouter d1.3-ultra smoke test (score type, `provider.only`, both orders in one request), then shadow mode for 48–72 h (computes and signs the model path, acts on the almanac); ~200 states; 15× stability test; 20 anchor states; tune once and freeze rulebook 1.0.0 | C | 0.5 d + wall clock | **Key** |
| 12 | **Phase C:** switch to almanac+model (new paramsHash, journaled); daily drift check | C | 0.1 d | **Key** |

**Timing:** steps 1 to 8 take about 3 days across the three lanes, so Phase A goes live around day 3 and the model goes live after shadow mode, around day 6. **If something must be cut:** crowding (T5 = 0), DVOL (realised vol only), G6, and the Almanac art.

**Acceptance:**
- Every Executed event has a decision.v2 that the browser recomputes with "Rules add up".
- Browser P&L equals `/v1/pnl` and an independent script to the cent.
- On anvil with a mock feed: a forced price drop parks the Farmhand via G1, it stays parked across a restart, FarmhandResume resumes it, and an injected trade after the stop is flagged.

## 8b. P&L and loss safeguards

**Accounting.** It comes only from the chain; the Farmhand's own figures are cross-checks.
- **Book:** the Executed events on its buy and sell grants. Each leg is valued at the Chainlink round current at its block, and tUSDC counts as $1. Owner deposits and withdrawals never enter, because they aren't Executed events.
- **Result since hire** (the headline) = net cash from its trades + net units held × price now. This is exactly "your field now minus your field had you never hired it", so "never hired" needs no extra line.
- **Periods** (24 h, 7 d) = book value now − book value at the period-start block.
- **Split** (layer 2), using average cost with fees included:
  - Realized = sell proceeds − average cost of the units sold.
  - Unrealized = units held × price now − their cost.
  - BTC sold that the Farmhand didn't buy uses the hire-block price as its basis, shown on a reconciliation line ("selling BTC you already had").
- **Costs:**
  - Fee and price gap = oracle fair output − amountOut. On Hedera this is exactly 0.5%; on Uniswap it is the fee tier plus price impact.
  - Gas = gasUsed × gasPrice from receipts, shown in HBAR as "paid by Frog Farm" and kept out of the owner's result while Frog Farm pays it.
- **Just held:** at hire, buy the most it ever had in at once (peak net USD deployed) at the same 0.5% cost, then hold. The definition is published on the card.
- Never shown: APY, annualising, projections or backtests. "Profit" is used only for realized gains.

**Worked numbers (hire at $95,000):**
1. Buy 25 tUSDC at $95,000 → 0.00026184 tWBTC.
2. Buy 25 at $92,000 → 0.00027038. Average cost is now $93,946.
3. Sell 0.00010000 at $97,000 → $9.65. Realized **+$0.26**.
4. Price now $90,000. Holding 0.00043222, worth $38.90. Unrealized **−$1.71**.

Result = 9.65 + 38.90 − 50 = **−$1.45**. Just held: $50 at $95,000 less 0.5% is worth $47.13 now, which is **−$2.87**. Fees came to $0.30. Gas was 1.14 HBAR, paid by Frog Farm.

**UI (the Harvest ledger):**
- **Layer 1:** "**Down $1.45 since hire** (3 trades over 4 days). Just holding would be down $2.87." Period chips: Since hire | 24 h | 7 d.
- **Layer 2:** "Sold once: 1 gain (+$0.26). Still holding 0.00043 tWBTC, average cost $93,946, price now $90,000 (−$1.71). Fees $0.30. Gas 1.14 HBAR, paid by Frog Farm."
- Every figure carries the lock "From the chain", and tapping it lists the Executed events behind it.
- "Farmhand says −$1.44" sits beside the chain figure, in warning style if the gap is above $0.10 or 1%.
- Safeguard meters are labelled "Farmhand's own stops", not locks, for example "Drawdown stop: −$1.45 of −$12.00 allowed".
- With fewer than 5 sells it shows "Too few trades to judge yet".
- Up and down are words in neutral colours. Testnet tag: "Test market: fills at oracle −0.5%."

**Safeguards (Weathervane defaults, 150 tUSDC budget, all computed from the chain book):**

| Id | Sentence | Threshold | On trip |
|---|---|---|---|
| G1 | Stop if it's down too much. | result since hire ≤ −8% of budget (−$12.00) | **Parked** |
| G2 | Daily loss limit. | 24 h result ≤ −3% (−$4.50) | paused 24 h; a 2nd trip within 7 d → **Parked** |
| G3 | Stop after 3 losing round trips. | 3 sells in a row with realized result < 0 after costs | **Parked** |
| G4 | No flip-flopping. | ≥ 3 direction changes in 7 d | opposite trades paused 48 h |
| G5 | Stop if fees eat the budget. | fees + price gap ≥ 3% of budget ($4.50) while the result is negative | **Parked** |
| G6 | Stop if it's clearly worse than holding. | after ≥ 10 sells, trails "just held" by > 5% of budget ($7.50) | **Parked** |
| G7 | Model health. | errors or order disagreement on > 30% of the last 20 asks | model trades hold; "Model unavailable: holding" |

The minimum edge over cost is rule R8, and churn spacing is R6. Both make it hold; neither parks it.

**v1.1 (review fix):** these defaults are superseded for Weathervane and Blue Chip. G1 and G2 measure the *timing result* (result minus the same-average-holding benchmark), not raw mark-to-market; G3 pauses buys only; G5 is cumulative over a rolling 30 days against the field; G6 is dropped; a −8% market-loss line alerts the owner without parking. See `FARMHANDS-STRATEGIES.md` §0.3 and §4.6.

**When it parks:**
- The Farmhand signs guard.v1 `parked`, stops submitting trades, and keeps sending heartbeats.
- Only an owner-signed FarmhandResume resumes it. The owner may raise the stop at the same time, which means a new rulebook and `paramsHash`.
- On restart it rebuilds the book from the chain and reads its last guard report. If the indexer is unreachable, it starts parked (fail closed).

**Where each limit is enforced, stated honestly:**
- **Today the Farmhand enforces G1 to G7 and R1 to R12 off-chain.** The proof is its signed reports plus the browser's rule audit over chain data.
- The chain enforces only the permit (pair, route, per-trade cap, budget, expiry, executions per window) and the oracle floor. That caps the worst case at the permit.
- Card copy: "Parking is the Farmhand's promise. To be sure, revoke the permit."
- **Later, each a small vault change:**
  - (a) An operator-callable `park(grantId)` with owner-only unpark, which makes parking binding on chain.
  - (b) `minSecondsBetween` per grant (R6 and G4).
  - (c) A per-grant cumulative cost cap in oracle terms (G5). The vault already prices both sides for the floor.
  - (d) Linked buy and sell grants with a no-reverse window.
- An on-chain drawdown stop (G1, G2) would need cost basis across linked grants. It is not planned.

## 9. Risks, invariants, owner questions

**Invariants:**
1. A strategy returns only hold, buy or sell plus a confidence, defined as p(choice), the lower of the two orders. Code sets size and route. `minAmountOut` is always the vault floor.
2. Every number with a lock comes from the chain. The Farmhand's figures are always labelled "Farmhand says".
3. Reports are typed, with no free text, and every sentence comes from the catalog.
4. The model never sees prices or permissions, never changes a number, never trades alone and never unblocks a rule.
5. Agents never move funds, create grants or hold owner keys.

**Top risks:**
- **No proven edge.** The decision model is calibrated on general judgment, not prices. The ledger against "just held" makes this visible, and the copy says "reads the situation against your notes".
- **It will rarely trade on Hedera.** The 0.5% / 24 h feed means R7 and R8 block often, so the card says "most days nothing".
- **Safeguards can be bypassed.** They run off-chain, so a runner bug could skip them. The permit bounds the damage and the rule audit flags it.
- **Owner notes are read by every question** (v1.1 correction). They can't widen the allowed set or change sizes.
- **"Signed" read as "right".** The seal's tooltip says otherwise.

**Questions for the owner:**
1. **Should the model ever trade without the almanac's lean?** *Recommended: no for v1.* Requiring agreement is what makes every trade explainable in two lines. Revisit after 2 weeks of shadow data.
2. **Safeguard defaults** (−8% park, −3% daily, 3-loss streak, 3% cost burn, 5% worse than holding). *Recommended: approve.* At hire the owner can tighten them freely. Loosening one needs a new rulebook version and the owner's signature.
3. **Weathervane on Hedera** (you pick the name; grants of 150 / ≈150 over 7 days; almanac-only first, model after shadow mode). *Recommended: yes, once Hopper is live.*
4. **An OpenRouter API key** (v1.1, replaces the TypeSafe key; measured about $0.00002 per ask, at most about $0.26 a month per Farmhand). *Recommended: a dedicated key with a $5 monthly credit cap, stored in Keychain or a systemd credential.*
5. **Vault v2 with on-chain park, flip spacing and a cost cap.** *Recommended: specify it now and ship it with the Base mainnet vault. Until then, every card keeps "Parking is the Farmhand's promise".*
