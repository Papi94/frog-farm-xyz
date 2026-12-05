# Farmhands: what they do (synthesized draft, 2026-12-04)

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.
>
> **Superseded: Blue Chip, the mainnet stock trader, was removed; hosted Farmhands are testnet-only. Hosting moved to a VPS behind Cloudflare Tunnel plus Cloudflare Pages; the CapRover and shared-agent-host plans here were dropped. The shipped roster is Weathervane (`regime-switch-2.0.0`) and Trench Digger; Hopper became an SDK example.**

Status: draft for the owner. It merges three independent designs (scored in section 7). Nothing described here runs anywhere today. Section 4 explains how to make it real on Hedera testnet.

## 1. The one-sentence answer

**A Farmhand is a small automated helper you hire for one plain job, such as "buy a little BTC every 6 hours" or "keep my field about half BTC, half cash". It can only act inside the permit you sign, and it writes down every check and trade in a journal you can verify against the chain.**

Two rules sit under every card:
- **The Promise** (shown with a lock) is the set of permit limits the vault enforces on-chain. These are exact numbers read from `getGrant`.
- **The Routine** (labelled "habit, not a limit") is the Farmhand's own cadence, target or threshold. A Farmhand may do *less* than its Routine but never *more* than its Promise. Where the permit can carry part of the Routine, it does: the per-trade cap equals the trade size, and the rate window matches the cadence.

## 2. The roster

Farmhands are chosen **by job**. Each card lists the chains where that job works. Choosing a job never switches the network.

### Hopper, the Steady Buyer (rules, no AI). Ships first.
- **Job:** Buys a small, fixed amount of one asset with your stable coin on a schedule (dollar-cost averaging). It never sells.
- **How it decides:** It follows a fixed rule (`rules`, model id `dca-1.0.0`) and checks every 5 min. It buys if the next buy is due (`cooldownSeconds` = 21600, so every 6 h), the price feeds are fresh, the permit has room and simulation succeeds. Size = `tradeSize`, shrunk to fit the cap, the remaining budget and the balance. A missed buy is never made up with a double buy.
- **Holds when:** not due yet (it says the next time), a price is stale, the oracle floor fails, the budget or balance is empty, or the window is used up.
- **Default permit ("Planter"):** buy grant only, tUSDC to tWBTC. **10 tUSDC per trade, 200 tUSDC total, 14 days, 1 execution per 6 h window**, Chainlink floor 2.00% (100 + 100 bps), token-pair route only, no sell grant.
- **Chains:** *Now (after the build plan):* Hedera testnet tUSDC to tWBTC through the OracleSwapAdapter, which holds about 1 tWBTC, so buys fill. *Not here:* Base Sepolia, because its pools price ETH 1.6 to 2.6x above Chainlink and every buy fails the floor. *Later:* Base mainnet USDC to WETH/cbBTC, and USDC to NVDAc during market hours.
- **Card:** "Hopper buys 10 tUSDC of BTC every 6 hours, whatever the price. Fixed rule, no AI. It never sells and never times the market. You can lose money if BTC falls. Next buy around 18:00 UTC."

### The Balancer (rules, no AI). Day 2 stretch.
- **Job:** Keeps your vault close to a mix you choose (50% BTC, 50% stable coin) and trades a small step only when the mix drifts outside a band.
- **How it decides:** It follows a fixed rule (`rules`, `band-1.0.0`) and checks every 15 min. It values both balances at Chainlink prices: share = BTC value ÷ total value. It buys if the share is below target − band, sells if above target + band, and otherwise holds. Each step is `min(gap to target, tradeSize, caps)` and never overshoots the target. It holds if the gap is under $5.
- **Holds when:** the mix is in the band (the normal case), a price is stale, the adapter has no inventory, or any permit check fails.
- **Default permit ("Balancer"):** Buy: **25 tUSDC per trade, 200 total**. Sell: **about $25 per trade and $200 total, converted to tWBTC at the Chainlink price at hire** (the enforced token amount is shown first, with "≈ $25 at hire"). 14 days, 4 per 6 h on each grant, 2.00% floor, token-pair route only. Routine: target 50%, band ±10 points.
- **Chains:** *Now:* Hedera testnet only once the owner mints about 1,000 tUSDC into the adapter, which holds 55 tUSDC today and so caps all sells near $55. *Not here:* Base Sepolia, which can only sell, and selling alone is not rebalancing. *Later:* Base mainnet.
- **Card:** "Keeps your field about half BTC, half cash. Trades $25 steps only when BTC drifts outside 40 to 60%. Most days it does nothing, which is normal. Fixed rule, no AI. Each trade costs about 0.5% on this test market." A live "field level" bar shows the current mix, read from the chain.
- **Art:** a new portrait. Use the resting sprite until it exists, never another Farmhand's face.

### Blue Chip, the Stock Trader (model-assisted). Waits for Base mainnet.
- **Job:** During US market hours it decides whether to buy, sell or hold a small fixed amount of one tokenized stock (NVDAc for USDC).
- **How it decides:** Every 5 min, TypeSafe JEV (`jev-1.14.0`) sees the symbols, the oracle prices and their age, the balances, whether the market is open, and the owner's notes. It sees no addresses or keys. It answers hold, buy or sell with a confidence. Code sets everything else: it holds below `minConfidence` 0.7, when the market is closed, during the 1 h cooldown, or after 4 trades a day. Size is a fixed 25 USDC, and the minimum output is always the vault floor. The model is named in the detail layer, with no "AI" badge.
- **Default permit ("Careful", mainnet):** buy 25 USDC per trade, 100 total; sell about $25 per trade and $100 total in NVDAc, converted at hire; 3 days; 2 per 6 h; 2.00% floor.
- **Chains:** *Now:* nowhere. The code is built and its tests pass, but the live JEV API has never been called. *Testnet:* if a TypeSafe key exists, run a **practice run** (`--dry-run`) on Hedera next to Hopper. It is labelled "Practice run, nothing was sent" and is not offered for hire. *Later:* Base mainnet USDC/NVDAc.
- **Card:** "Watches one stock while the US market is open. A decision model suggests buy, sell or hold. Blue Chip acts only when the model is confident and every safety check passes, and always trades a small fixed amount. It can lose money. Expect many holds. Status: Built, waiting for Base mainnet."

### Bring your own (the Mechanic)
- **Job:** Gives a narrow permit to a bot you run yourself, under the same on-chain limits.
- **How it decides:** Frog Farm does not know. The vault still enforces the pair, caps, budget, window, expiry, routes and floor.
- **Default permit:** "Careful" (3 days, 2 per 6 h, small caps entered by the owner, oracle check required). The full operator address is shown with a "Check this address" prompt.
- **Chains:** any deployed vault, today.
- **Card:** "Your own agent (0x12…ab). Not a Frog Farm Farmhand. Your permit still limits it. Its trades show from the chain. Its reasons show only if it sends signed reports." The farm map must never give it a house Farmhand's name or face (bug at FarmMapScreen.tsx:472).

**Deferred:** Lookout (dip buyer and take-profit). Testnet feeds move about 2% in 0.5% steps, so it would almost never fire there. Retire the "Crypto Trader" label, because no such template exists.

## 3. How users understand what a Farmhand did

**Principle:** the chain supplies the facts, signed reports supply the reasons, and neither is ever shown as the other.

**Journal (one per hired Farmhand), in three layers:**
1. **Plain sentence**, built only from allowlisted typed fields, never free text. Examples: "Bought 0.00019 tWBTC for 10 tUSDC. Due; all checks passed." or "Held: BTC is 47% of your field, inside 40 to 60%." Identical holds fold into one line: "Checked 71 times since 12:00: waiting for the next scheduled buy."
2. **Numbers.** "Farmhand says" (from the signed decision) appears next to "Chain says" (from the `Executed` event: amountIn, amountOut, minAmountOut, routeHash). A report that claims a tx with no matching `Executed` event reads "Claimed by the Farmhand, not found on-chain", in warning style. This layer also shows the checks list, plus the model and confidence for Blue Chip only ("buy, 0.78; needs 0.70").
3. **Proof.** The existing "Show proof" layer: digests, recovered reporter, authorization and tx hash.

**Report additions (typed, no free text; Go, the indexer and the UI ship together):** provider enum `rules`; a `signal` object {kind, observedBlock, priceE8s, priceAgeSeconds, shareBps, targetBps, bandBps, nextEligibleAt}; `paramsHash` (keccak of the canonical params, so the UI shows "Running the settings you approved" only on a match); a `sizing` trace (target, then limiting factor, then amountIn); new hold codes `not-due`, `within-band`, `operator-gas-low`, `adapter-inventory`, `price-stale`. **Hold coalescing:** a hold report is signed only when the reason code changes, plus a heartbeat every 30 min with `ticksSinceLast`. Every reason code the backend can emit gets a sentence and an action, so the UI never falls back to "Check reported: <code>".

**Status pill**, derived from the chain and the indexer, never from the Farmhand's own claims:

| State | Rule | Sentence and action |
|---|---|---|
| Working | report < 45 min old and operator gas ≥ 5 trades | "Last check 3 min ago. Next buy ~18:00." |
| Resting (holding) | latest reason is a normal hold (not-due, within-band) | "Nothing to do right now. This is normal." |
| Waiting for window | `executionsRemaining == 0` or rate-limited | "Used this window's trades. Can trade again at 14:10." |
| Blocked by price guard | oracle-floor, stale feed or simulation failure | "The price guard couldn't confirm a fair price, so it didn't trade." |
| Paused | revoked, expired, budget spent, gas low or no adapter inventory | Names the reason and the fix (for example "Renew permit"). |
| Not running | no report for more than 3 heartbeats, or not hosted | "Silent: the runner may be down. Your funds are untouched." |
| Can't trade here | chain or pair not supported (Base Sepolia) | "Test-market prices are off; buys can't pass the price guard." |

**Expectation setting:** each card says how often it should trade ("about 4 buys a day", "most days nothing"), carries a plain "can lose money" line, and labels testnet results "test market: fills at oracle −0.5%". Scorecards use chain and oracle data only, with no APY or forecasts. The Steady Buyer shows buys made against buys scheduled and its average price against the oracle. The Balancer shows time in band and trading cost. Blue Chip shows value against "if it had just held".

## 4. Build plan (Hedera testnet, about 2 days)

Owners: **C** = Claude backend workflow (Go), **X** = Codex data layer (schemas, indexer, decoders), **G** = Gemini presentation (UI, copy), **O** = owner or supervisor (fund moves and grants; never agents).

| # | Step | Who | Effort |
|---|---|---|---|
| 1 | Honest UI states now: real status per Farmhand, Base Sepolia "can't trade here", the custom operator label on the farm map, ConfigureScreen saying "Saved in this browser only; not sent to any Farmhand"; the farmer becomes the logo instead of Blue Chip | G | 0.5 d |
| 2 | Route kinds: add `encoding: v3-path / token-pair / v4-poolkey` per static route; token-pair = exactly 40 bytes; table tests with real chain-296 addresses (route.go:346) | C | 0.5 d |
| 3 | Strategy registry (`jev`, `mock`, `rules.dca`, `rules.band`), still returning only hold, buy or sell; `rules` added to `provider.Answer.Validate`; Steady Buyer and Balancer params schemas | C | 0.5 d |
| 4 | `marketHours.alwaysOpen`; `execution.feeMode: legacy-gasprice` for hashio; tight maxGas (~300k); preflights for operator gas and adapter inventory; refuse to start two processes on one operator | C | 0.5 d |
| 5 | Keystore signer (`OPERATOR_KEYSTORE_FILE` and a password file, 0600, via systemd LoadCredential); a new reporter key per Farmhand | C | 0.25 d |
| 6 | Report schema additions (section 3), indexer validation and UI decoders in one change | X | 0.5 d |
| 7 | `config/hedera-testnet.json` and the instance params; validate with `farmhand --dry-run --interval 0` against hashio | C | 0.25 d |
| 8 | **Owner on Hedera:** a new Steady Buyer operator key; a buy grant on Vault A (10/200 tUSDC, 14 d, 1 per 6 h, routeHash = keccak(tUSDC‖tWBTC)); send the operator **40 HBAR** (it has 4.16, about 0.38 per trade); `authorize-reporter` | O | 30 min |
| 9 | Indexer: Dockerfile and captain-definition, one CapRover app (`frogfarm-indexer-296`), persistent dataDir, public read API with CORS, signature-checked ingest; check that the two historical trades appear | X (O creates the app) | 0.5 d |
| 10 | Runner: systemd `frogfarm-farmhand@<instance>` on the shared agent host, outbound only, with the audit log under `<data-dir>/` (backed up); start Hopper live, and Blue Chip as a practice run if a key exists | C | 0.25 d |
| 11 | Monitor every 10 min: the unit is active, the latest audit record is under 15 min old, the latest report is under 45 min old, the operator has more than 5 HBAR, grant headroom, adapter inventory. Alerts only, no on-chain writes | C | 0.25 d |
| 12 | Journal UI: folded holds, a sentence for every code, Farmhand-says against Chain-says, the status pill, the Promise and Routine boxes, params shown read-only with paramsHash | G (X wires data) | 1 d |
| 13 | **Acceptance:** after 24 h, exactly 4 confirmed buys at least 6 h apart, each 10 tUSDC with amountOut ≥ floor, every hold change signed and readable in the UI | C | n/a |
| 14 | Stretch: the owner mints about 1,000 tUSDC to the adapter and grants the Balancer its own operator; start it on a vault holding 100% tUSDC. Expect about 4 buys of 25, then in-band holds | O, C | 0.5 d |

Later work: read lastTradeAt from on-chain `Executed` history so that losing the audit log doesn't matter; owner-signed params (EIP-712) delivered to the runner; JEV live smoke test with 429 Retry-After support; a v4 route kind; the Base Sepolia decision.

## 5. Risks and safety invariants

**Invariants (must never change):**
1. A strategy returns only hold, buy or sell plus a confidence. Code sets size, minAmountOut (always the vault `priceFloor`, never a quote) and route.
2. Every number shown with a lock is read from the chain. Routine numbers are always styled "habit, not a limit".
3. Reports contain only allowlisted typed fields, with no free text.
4. Default Farmhands only use oracle-checked tokens with spread ≤ 100 bps. Agent-proposed transactions stay behind their flag.
5. Agents never move funds, create grants or hold owner keys. Each running Farmhand has one operator key.

**Risks:**
- **Rules still lose money.** DCA buys into a falling market, and a balancer sells winners. Each card carries a loss line and nothing implies an edge.
- **The test market flatters results.** The adapter fills at oracle −0.5% from owner-minted inventory. Label it so.
- **Silent stop.** The operator runs out of HBAR, the runner crashes or the indexer goes down. The gas preflight, the monitor and the "Not running" state cover this.
- **Hedera fees are untested.** There is no baseFee, and Hedera bills at least 80% of the gas limit. Mitigate with legacy fee mode, a tight maxGas and a dry run first.
- **Audit log loss resets the cooldown.** The on-chain limit of 1 per 6 h makes an early double-buy impossible anyway.
- **Hot key on a shared host.** The grant limits the funds at risk, but not the HBAR spent on gas. This is acceptable for testnet only; mainnet needs KMS or remote signing.
- **Schema skew** between Go, the indexer and the UI breaks strict decoders, so they ship together.
- **JEV's first live contact may fail**, and its "confidence" invites being read as a probability of profit. Keep it to practice runs and the detail layer.

## 6. Decisions needed from the owner

1. **Steady Buyer window: 1 execution per 6 h on-chain**, instead of the house default of 4 per 6 h, so the vault enforces the schedule. *Recommended: yes, for this preset only. Others keep 4 per 6 h.*
2. **Hosting and gas:** the farmhand runs as a systemd service on the shared agent host and the indexer as a CapRover app. We pay operator gas (about 40 HBAR to start), and no fee is charged on testnet. *Recommended: yes. A testnet keystore password is allowed as a 0600 systemd credential.*
3. **Hedera owner actions:** a new operator key per Farmhand, the Hopper buy grant (10/200 tUSDC, 14 d) and 40 HBAR now; 1,000 tUSDC minted to the adapter only when the Balancer is ready. *Recommended: approve the first set now and the mint on day 2.*
4. **Blue Chip on testnet:** a labelled practice run on Hedera if a TypeSafe key is available, otherwise "Built, waiting for Base mainnet". It is never offered as a crypto trader. *Recommended: practice run if a key exists.*
5. **Names and brand:** Hopper becomes the Steady Buyer; the Balancer gets one new portrait; the farmer replaces Blue Chip as the logo; Base Sepolia shows "can't trade here" until an oracle-priced venue exists. *Recommended: all four.*

## 7. Scoring of the three designs (1 to 5)

| Design | Clarity | Credibility / testability | Safety | 1–2 day feasibility | Taken |
|---|---|---|---|---|---|
| A. User clarity first | **5** | 4 | 5 | 2 | Promise against Routine; five-question job card; status pill derived from facts; plain sentence for every hold code; scorecards against the job, not profit; honest "can't trade here" copy; Bring-your-own labelling |
| B. Strategy and product first | 4 | **5** | 4 | 3 | Choosing by job, not chain; making the permit carry the job (cap = size, window = cadence); test tables and an acceptance test; paramsHash; USD-at-hire sell sizing; farmer as brand; on-chain trade history (later); Lookout deferred |
| C. Build and ops first | 3 | 4 | **5** | **5** | The day-ordered plan; route encodings; the cooldown-as-schedule shortcut; feeMode and maxGas for Hedera; gas and inventory preflights; one key per Farmhand; keystore signer; the claimed-but-not-on-chain warning; 30-min heartbeat; monitor; Blue Chip practice run |

**Conflicts resolved:**
- **Cadence:** A used 24 h and B used 1 per 24 h. We chose every 6 h with 1 per 6 h on-chain, so a demo shows 4 buys a day and the existing 6 h window enforces it.
- **Budget:** B's 750 over 30 days became 200 over 14 days.
- **Balancer band:** C's ±5 lost to ±10, because it must exceed the round-trip cost.
- **Balancer art:** C proposed Blue Chip's ledger; we chose a new portrait.
- **Blue Chip on testnet:** A said keep it off and C said run it dry. We chose a practice run that is not offered for hire.
- **Schedule source:** B wanted on-chain history and C wanted the audit log. Day 1 uses the audit log with the on-chain window as the backstop; on-chain history comes later.
