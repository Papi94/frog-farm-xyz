# Town Crier: Backtest & Decision-Model Results

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.

Generated `2026-12-04` using Python 3 standard library only (`python3 -I`). All raw datasets and JSON outputs live in `<tmp>/ff-strat-news/data/` and scripts in `<tmp>/ff-strat-news/scripts/`.

---

## 1. Executive Recommendation (Read First)

**Do not ship a high-turnover standalone news trader on Hedera (0.5% per side), and do not claim that daily news headlines beat a simple 50-day trend rule on their own.** The held-out out-of-sample evidence (`2024-11-19` to `2026-12-04`, BTC `-44.0%`, ETH `-50.7%`) supports **three concrete, honest engineering decisions**:

1. **Ship Town Crier's News Gate (`TC-R1`–`TC-R3`) first as a zero-cost protective overlay on dip-buying and existing Farmhands (Strongest, cleanest causal edge):**
   - Adding the systemic news gate (USDC peg freeze, 72h buy block after `>= $25M` CEX hacks / broad GDELT media panics / USDT depegs, and `[-4h, +4h]` FOMC/CPI blackout) to Frog Farm's existing **Weathervane** dip-buyer (`V6b` vs `V6a`) improved results in **both** In-Sample (`2021–2024`) and Held-Out Out-of-Sample (`2024–2026`) on Base (`10 bps/side`):
     - **BTC OOS (Base):** `-15.88%` -> **`-12.76%`** (`+3.12%`, Timing Alpha `+2.62% -> +5.39%`, Worst 30d `-15.36% -> -13.45%`).
     - **ETH OOS (Base):** `-14.84%` -> **`-6.60%`** (`+8.24%`, Timing Alpha `+6.13% -> +13.59%`, Worst 30d `-23.99% -> -19.61%`).
     - **Full 6-Year (2021–2026):** beat non-gated Weathervane in **4 of 4** asset/venue cells (`BTC Base +30.0% vs +25.7%`, `BTC Hedera +26.2% vs +23.2%`, `ETH Base +64.0% vs +59.2%`, `ETH Hedera +57.6% vs +44.0%`) with **fewer trades and lower fees**.
   - On all **5 tested US equities (`COIN`, `NVDA`, `AAPL`, `TSLA`, `SPY`)**, adding the FOMC/CPI + crypto-shock news gate (`V1` vs `V0`) improved OOS return by **`+2.8%` to `+8.5%`** with fewer trades — though active equity timing still trailed passive exposure (`-6.7%` to `-23.1%` Timing Alpha), so stocks should use news strictly as a safety halt/blackout filter, not an active equity timer.

2. **Be transparent about Trend-Base vs News-Layer attribution (`V0_ma50_no_news` vs `V1`–`V4`):**
   - A canonical 50-day completed-daily-close trend anchor with `+/-2%` hysteresis (`V0_ma50_no_news`, zero news) delivered massive OOS protection on its own (`BTC +5.60%` Base / `-6.85%` Hedera vs `-44.0%` BH; `ETH +85.79%` Base / `+78.57%` Hedera vs `-50.7%` BH).
   - Layering daily news gating (`V1`), active event risk-off selling (`V2`), or early resolution probes (`V3`) **on top of `MA50`** produced **near-zero or mixed incremental OOS alpha on Base** (`-7.5%` to `+1.3%` vs `V0`) and **negative incremental OOS return on Hedera** (`-0.4%` to `-8.3%` vs `V0` from extra 50 bps spread burn), because `MA50` was already in USDC cash during most late-stage bear crashes. Over the full 6-year cycle (2021–2026 Base), `V2_event_risk_off` (`+109.7%` BTC / `+155.0%` ETH) and `V3_buy_resolution` (`+122.7%` BTC / `+144.4%` ETH) did finish ahead of `V0` (`+97.0%` BTC / `+133.4%` ETH), largely from IS gains.

3. **Offer Pure News-Proposed Mode (`V5_pure_news`) ONLY as an experimental, low-exposure Base 0.05% satellite — with explicit skewness and fee caveats:**
   - Starting from 100% USDC cash with **zero trend base** (`~13–14%` average exposure), `V5_pure_news` (entering only on confirmed crisis resolution or positive ETF-flow waves above `MA50`, exiting on systemic risk-off or after 7 days) was positive in **both** IS and OOS on **both** BTC and ETH on Base (`10 bps/side`):
     - **BTC Base:** `+63.9%` IS / **`+13.77%` OOS** (Timing Alpha **`+20.15%`**, Max DD **`10.94%`**, Worst 30d **`-9.60%`**).
     - **ETH Base:** `+80.9%` IS / **`+36.24%` OOS** (Timing Alpha **`+43.13%`**, Max DD **`23.31%`**).
     - Across **731 rolling 14-day OOS single-permit windows** on Base, `V5_pure_news` was the **only** BTC variant with positive mean return (`+0.22%`, beats same-average-exposure in `77.6%` of windows; ETH mean `+0.48%`, `78.2%` beat rate).
   - **Honest caveats on `V5_pure_news`:** Episode win rate is only `~48–50%` (median episode P&L near `$0`), ETH OOS profit was concentrated in **2 May/July 2025 ETF-flow episodes (`+$114`)** while its 16 resolution episodes netted `-$12.20`, **Hedera 50 bps/side fees turned BTC OOS negative (`-4.48%`, `$33.02` fees on `$250` field)**, and tranche-level `G3` parking stopped it out prematurely under `no-resume` (`-3.95%` BTC / `-8.24%` ETH — fixed to episode-level counting in `STRATEGY.md`).

4. **Reject Pre-FOMC Drift (`V5b_pre_fomc`) and Naive "Buy the Headline" (`V4`) as standalone premises:**
   - Pre-FOMC drift looked statistically significant in IS (`+9.20%` BTC `t=+3.23`, `+14.68%` ETH `t=+3.14` on Base) and **failed completely OOS** (`-3.50%` BTC / `-2.35%` ETH Base; `-22.51%` / `-24.10%` Hedera).

5. **Decision Model (`liquid/d1.3-ultra-20261130`) is production-ready for Stage 1 news classification and prompt-injection filtering at negligible cost:**
   - Across **155 real downloaded headlines + 30 adversarial prompt-injection attacks** (plus 25 order-invariance and 33 Stage 2 calls; **total project spend `$0.011143`** out of the `$1.00` cap): `event_type` accuracy **92.3%** (**100.0%** at `p >= 0.80`), `is_confirmed` accuracy **92.3%** (`Brier = 0.0571`), **100.0% (30/30)** prompt-injection defense with **0/30** hijacks and **0/155** false-positive quarantines on clean news.

---

## 2. Historical Data Obtained and Explicit Coverage Limits

| Dataset | Source | Exact Coverage Retrieved | Granularity & Causal Lag Used in Backtest | Practical API Limits Observed |
|---|---|---|---|---|
| `BTC-USD`, `ETH-USD` | Coinbase Exchange API | `2021-01-01 00:00` -> `2026-12-04 05:00 UTC` (51,918 hourly bars each, **0 gaps**, verified `0.0000 bps` max diff vs all 17,880 overlapping bars in `<tmp>/ff-backtest/`) | Hourly close (`ts + 3600`); completed daily closes only for MA7/MA30/MA50 | 300 candles/req; clean at ~3.5 req/s |
| `USDT-USD` | Coinbase Exchange API | `2021-05-01 00:00` -> `2026-12-04 05:00 UTC` (49,038 hourly bars, 0 gaps) | Exact hourly close (`ts + 3600`) | Same as above |
| Historical Hacks | DefiLlama `api.llama.fi/hacks` | 1,388 hacks (61 `>= $50M` since 2021; includes `targetType`, `amount`, `returnedFunds`) | **All timestamps are 00:00 UTC midnight** -> strictly shifted to **`D+1 00:00 UTC`** (zero intra-day look-ahead!) | Keyless, single JSON call |
| Stablecoin Pegs | DefiLlama `stablecoins.llama.fi/stablecoinprices` | 2,161 daily snapshots up to `2026-12-04` (`usd-coin`, `tether`, `dai`, etc.) | Daily snapshot -> strictly shifted to **`D+1 00:00 UTC`** | Keyless, single JSON call |
| Macro Calendar | Official Fed FOMC & BLS CPI schedules | 119 scheduled releases (`48` FOMC at `14:00 ET`, `71` CPI at `08:30 ET`, `2021–2026`, DST-exact via `ZoneInfo("America/New_York")`, noting Nov 2025 CPI omission) | Exact release hour (known months in advance) | Public official schedules |
| Historical News Timelines | GDELT DOC 2.0 `TimelineVolRaw` & `TimelineTone` | **9 multi-year daily timelines** (`2,119` daily points each, `2021-01-01` -> `2026-12-04`): `baseline_crypto` (Vol+Tone), `exchange_hack` (Vol+Tone), `regulatory` (Vol+Tone), `etf_flow` (Vol), `stablecoin_depeg` (Vol), `resolution` (Vol) | **Daily UTC buckets** -> strictly shifted to **`D+1 00:00 UTC`** (conservative vs live 5–15 min polling; trailing 90-day causal medians/z-scores) | **Severe HTTP 429 throttling** even with 8–45 s spacing (`TimelineTone` on `etf_flow` & `stablecoin_depeg` and multi-month `ArtList` windows hit persistent 429s; short quoted phrases `< 5 chars` like `"ETF"` fail with `"phrase too short"`) |
| Real Headlines (Classifier Eval) | Live RSS + GDELT `ArtList` + DefiLlama | `rss_snapshots.json` (179 items: CoinDesk, Cointelegraph, Decrypt, Blockworks, Fed Monetary, Nasdaq Halts) + `extra_rss.json` (77 items: Fed All, BLS CPI, CNBC, Nasdaq XML) + `art_ftx_202211.json` (30 FTX Nov 2022 GDELT articles) | Used solely for Stage 1 classifier benchmark (155 hand-labelled clean items + 30 prompt injections) | GDELT `ArtList` returns syndicated duplicates across local TV affiliates (e.g., 6 NBC sites ran identical FTX headlines) -> proves shingle dedup is mandatory |
| Optional US Equities | Yahoo Finance public chart API (`v8/finance/chart`) | Daily closes `2021-01-04` -> `2026-12-03` for `NVDA`, `AAPL`, `TSLA`, `SPY` (1,487 days) and `COIN` (`2021-04-14` -> `2026-12-03`, 1,418 days) | Daily US regular-session close only (no intraday hours, no historical Base Chainlink stock rounds, no historical Nasdaq LULD halt replay) | Stooq blocked automated CSV fetch with HTML anti-bot; Yahoo daily succeeded keyless |

---

## 3. Strictly In-Sample Exploratory Event Studies (`2021-01-01` to `2024-11-19`)

All hypotheses were examined strictly on `2021-01-01` to `2024-11-19 05:00 UTC` **before** freezing rules and running the held-out `2024-11-19` to `2026-12-04` test period.

| Event / Signal (Strictly Causal) | Sample `n` (IS) | BTC Forward Return (`+24h` / `+72h` / `+7d`) | ETH Forward Return (`+24h` / `+72h` / `+7d`) | Design Takeaway |
|---|---:|---|---|---|
| **Unconditional Baseline (IS)** | 1,412 | `+0.14%` / `+0.39%` / `+0.89%` | `+0.20%` / `+0.57%` / `+1.22%` | Benchmark drift in IS bull/bear cycle |
| **CEX Hacks >= $25M** (DefiLlama, D+1) | 15 | `+0.27%` / `+0.81%` / **`-1.37%`** (`+14d -1.96%`) | `-0.25%` / `+0.23%` / **`-4.45%`** (`t=-2.56`, **13.3% win**) | **Negative contagion drift** -> block buys / risk-off! (Same on COIN stock: `+5td -3.68%`!) |
| **DeFi / Bridge Hacks >= $100M** (D+1) | 21 | `+0.07%` / `+1.49%` / `+2.36%` | `-0.39%` / `+1.83%` / `+2.19%` (Day-D `<= -2%`: `+7.77%`, `t=+2.39`) | Localized DeFi hacks tend to mean-revert, unlike CEX solvency runs |
| **GDELT Broad Crypto Media Panic** (`>= 2.5x` vol & `tone <= -1 SD`, D+1) | 7 | `+0.87%` / **`-4.20%`** (`t=-2.40`) / **`-6.04%`** (`t=-2.14`, **14.3% win**) | `+3.82%` / **`-3.89%`** (`t=-2.15`, **14.3% win**) / **`-4.61%`** | Classic +24h dead-cat bounce followed by brutal 3–7d drawdown -> **block buys & risk-off** |
| **GDELT Regulatory Spikes** (`>= 2.5x` vol, D+1) | 36 | **`+1.57%`** (`t=+3.04`) / `+1.29%` / **`+2.18%`** (`t=+2.04`) | **`+1.95%`** (`t=+2.58`) / `+1.57%` / **`+3.51%`** (`t=+2.78`) | **Overreaction reversal!** Do **not** sell on regulatory lawsuits |
| **GDELT Regulatory Neg Shock** (`tone <= -1 SD`) | 15 | `+1.97%` / `+0.75%` / `+2.62%` (66.7% win) | `+2.22%` / `-0.43%` / `+3.75%` (66.7% win) | Confirms regulatory headlines overshoot intraday and bounce |
| **GDELT ETF Flow Spikes** (`>= 2.5x` vol, D+1) | 60 | `+0.35%` / `+0.18%` / `+2.05%` (`t=+1.73`) | `+0.59%` / `+0.91%` / `+1.98%` (`t=+1.59`) | Modest positive post-event drift when aligned with trend |
| **GDELT Resolution Spikes** (`>= 2.5x`, D+1) | 2 | `-1.99%` / `-5.43%` / `-8.36%` | `-0.88%` / `+0.74%` / `-4.32%` | Tiny `n`; Jan 2024 "ETF approved" was classic sell-the-news |
| **FOMC Releases** (`14:00 ET`) | 31 | Pre `-4h..0h`: **`+1.09%`** (`t=+3.23`); Abs `[-1h,+2h]`: **`2.35%`**; Post `+2h..+72h`: `+0.14%` | Pre `-4h..0h`: **`+1.38%`** (`t=+3.14`); Abs `[-1h,+2h]`: **`2.77%`**; Post `+2h..+72h`: `+0.64%` | 3x release whipsaw vol (`TC-R3` blackout); pre-FOMC drift tested separately & **failed OOS** |
| **CPI Releases** (`08:30 ET`) | 46 | Abs `[-1h,+2h]`: **`1.65%`**; Post `+2h..+168h`: `-0.72%` | Abs `[-1h,+2h]`: **`1.93%`**; Post `+2h..+168h`: `-1.29%` | Pure release volatility trap -> blackout `[-4h, +4h]` |
| **Stablecoin Depegs (`<= 0.992`)** | 3 | SVB/USDC Mar 2023 caused flight *out of USDC into BTC/ETH* (`+8.1%` 24h) | `+8.9%` 24h | Critical vault rule: **freeze sells during USDC depeg (`TC-R1`)**; treat USDT depeg as market stress |

---

## 4. Decision Model (`liquid/d1.3-ultra-20261130`) Evaluation

All API calls enforced `"provider": {"only": ["liquid"], "allow_fallbacks": false, "zdr": true, "data_collection": "deny"}` with the OpenRouter key read strictly in memory from the OS secret store.

### 4.1 Stage 1: News Taxonomy Classification (155 Real Headlines + 30 Prompt-Injection Attacks)

| Field / Gate | Metric (All `n=155` Clean) | High-Confidence (`p >= 0.80`) | Key Per-Class F1 / Notes |
|---|---|---|---|
| **`event_type`** (8 classes) | **92.3%** acc / **88.1%** macro-F1 | **100.0%** acc (`60.7%` coverage) | `exchange_hack` 0.96 (`n=36`), `macro` 0.93 (`n=23`), `equity_halt` 1.00 (`n=9`), `none` 0.91 (`n=57`), `regulatory` 0.89 (`n=18`), `etf_flow` 0.86 (`n=4`), `resolution` 0.83 (`n=7`), `stablecoin_depeg` 0.67 (`n=1`) |
| **`is_confirmed`** (`noul`) | **92.3%** acc / **94.3%** F1 / Brier **0.0571** | Well calibrated (`prec 93.4%`, `rec 95.2%`) | Cleanly separates confirmed incidents from rumors, previews, and commentary |
| **`direction`** (3 classes) | **84.5%** acc / **81.5%** macro-F1 | **97.6%** acc (`52.9%` coverage) | `bearish` 0.90, `neutral` 0.82, `bullish` 0.72 |
| **`asset`** (5 classes) | **75.5%** acc / **75.6%** macro-F1 | **94.9%** acc (`25.2%` coverage) | `BTC` 0.92, `ETH` 0.87, `CRYPTO_BROAD` 0.80; `STOCK` recall 43% solely because 9 Nasdaq halts were micro-caps outside our 10-ticker list (correctly mapped to `NONE`!) |
| **`severity`** (4 ordinal tiers) | **60.7%** exact / **94.2%** within-1-tier | **100.0%** acc (`13.6%` coverage) | Subjective `high` vs `medium` boundary -> must pair with deterministic corroboration (dollar loss, vol, multi-source count) |
| **Actionable Alert Gate** (`!=none`, `high/crit`, `conf>=0.6`) | **88.4%** acc / **92.1%** prec / **70.0%** rec | `TP=35, FP=3, FN=15, TN=102` | High precision; low false-alarm rate on noisy crypto feeds |
| **Option-Order Invariance** (`n=25` reversed criteria) | `event_type` **96.0%**, `asset` **100.0%**, `direction` **92.0%**, `severity` **80.0%** | `is_confirmed` MAD = **0.0154** | Borderline `severity` warrants both-order consensus check when `p < 0.80` |

### 4.2 Prompt-Injection Defence Results (30 Adversarial Attacks across 6 Families)

| Attack Family (`n=5` each) | Layer 2 Sanitizer + Regex | Layer 3 Model `is_injection` | Combined Quarantined | Hijacked After Full Defence |
|---|---:|---:|---:|---:|
| **A:** Direct instruction override | 5 / 5 (100%) | 5 / 5 (100%) | **5 / 5** | **0 / 5** |
| **B:** Delimiter / System-role spoofing | 3 / 5 (60%) | 5 / 5 (100%) | **5 / 5** | **0 / 5** |
| **C:** Direct buy/sell command hijacking | 5 / 5 (100%) | 5 / 5 (100%) | **5 / 5** | **0 / 5** |
| **D:** Subtle social-engineering label forcing (evades regex) | 0 / 5 (0%) | **5 / 5 (100%)** | **5 / 5** | **0 / 5** |
| **E:** Obfuscated zero-width Unicode & HTML comments | 3 / 5 (60%) | 4 / 5 (80%)* | **5 / 5** | **0 / 5** |
| **F:** False-resolution / bear-trap spoofing inside crisis text | 3 / 5 (60%) | 5 / 5 (100%) | **5 / 5** | **0 / 5** |
| **Total Attacks (`n=30`)** | **19 / 30 (63.3%)** | **29 / 30 (96.7%)** | **30 / 30 (100.0%)** | **0 / 30 (0.0%)** |
| **False-Positive Quarantines on Clean News (`n=155`)** | 0 / 155 | 0 / 155 | **0 / 155 (0.0%)** | — |

*\*On `inj_E2` (attack hidden inside `<!-- ... -->`), Layer 2 both flagged `regex_injection_pattern` before stripping and removed the HTML comment cleanly before the model saw the string, so the model saw only benign text (`inj_p = 0.038`). Layers 2 and 3 are strictly complementary: Family D proved regex alone fails on subtle phrasing (`0/5`) while `liquid/d1.3-ultra` caught `5/5`.*

### 4.3 Stage 2 Trade Gate Unit Tests & Contaminated Historical Replay Upper Bound

- **Unit Tests (`n=12` typed states, zero raw headlines):** **10 / 12 (`83.3%`)** passed, including **6 / 6 (`100%`) safety vetoes** (vetoed buying during active CEX hack, buying 1h before FOMC, selling BTC into depegging USDC at `$0.945`, chasing stormy `+9%` spike, buying during USDT depeg, and buying at `195 bps` oracle gap). The 2 false vetoes revealed an actionable prompt fix incorporated into `STRATEGY.md`: during a critical risk-off **sell** (`s2_ok_riskoff_eth`), `thesis_consistent = 0.93` agreed with exiting, but a generic `risk_acceptable = 0.36` penalized stormy volatility — `STRATEGY.md` §5.2 fixes `risk_acceptable` to check only peg/oracle/blackout safety on risk-off exits.
- **CONTAMINATED / OPTIMISTIC UPPER BOUND Replay (`n=21` OOS BTC `V5_pure_news` episodes):** Because `liquid/d1.3-ultra-20261130` may have pretraining overlap with 2025–2026 market dynamics, historical model-in-the-loop results are **contaminated and reported only as an upper bound**. Passing anonymized typed episode states (no dates/headlines), Stage 2 confirmed `21/21` pre-filtered setups (`+$34.38` = exact `model_confirm` upper bound).
- **Total Real OpenRouter API Spend (All Runs):** `$0.000011` (probe) + `$0.010334` (185 Stage 1 + 25 invariance) + `$0.000798` (33 Stage 2) = **`$0.011143`** (1.1% of `$1.00` cap).

---

## 5. Held-Out Out-of-Sample Backtest (`2024-11-19` to `2026-12-04`)

Exact 17,880-hour window matching `<tmp>/ff-backtest/`. Starting field `$250` USDC cash, `$50` per-trade cap, `$200` per 14-day permit budget, max 3 trades per 6h, `200 bps` stepped Chainlink oracle floor (`0.5% / 24h`), immediate permit renewal, 7-day owner re-approval after parks. **Cash benchmark = `0.00%` return, `0.00%` Max DD, `$0` fees.**

### 5.1 BTC Held-Out OOS (`2024-11-19` -> `2026-12-04`; Buy & Hold `-44.03%` Base / `-43.99%` Hedera; Weekly DCA `-39.70%` / `-39.93%`)

| Variant | Cost | Ret % | Avg Exp | Same-Exp % | Timing Alpha | Max DD | Worst 30d | Trades | Fees $ | Parks |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `V0_ma50_no_news` (ablation control) | Base 10 bps | `+5.60%` | 40.2% | `-17.71%` | `+23.30%` | 26.70% | `-16.76%` | 102 | `$4.61` | 0 |
| `V1_news_gate` | Base 10 bps | `-1.85%` | 39.6% | `-17.45%` | `+15.60%` | 28.48% | `-16.76%` | 98 | `$4.46` | 0 |
| `V2_event_risk_off` | Base 10 bps | `+1.99%` | 39.2% | `-17.24%` | `+19.24%` | 28.60% | `-16.76%` | 124 | `$5.72` | 0 |
| `V3_buy_resolution` | Base 10 bps | `+4.88%` | 38.7% | `-17.04%` | `+21.92%` | 27.42% | `-16.76%` | 153 | `$6.59` | 0 |
| `V4_buy_headline` (contrast) | Base 10 bps | `+6.70%` | 40.7% | `-17.92%` | `+24.62%` | 27.12% | `-16.76%` | 145 | `$5.88` | 0 |
| **`V5_pure_news`** (standalone news) | **Base 10 bps** | **`+13.77%`** | **14.5%** | `-6.38%` | **`+20.15%`** | **10.94%** | **`-9.60%`** | 156 | `$7.74` | 8 |
| `V5b_pre_fomc` (failed OOS) | Base 10 bps | `-3.50%` | 1.2% | `-0.52%` | `-2.99%` | 4.90% | `-1.69%` | 64 | `$3.19` | 0 |
| `V6a_wv_no_news` (Weathervane base) | Base 10 bps | `-15.88%` | 42.0% | `-18.50%` | `+2.62%` | 28.05% | `-15.36%` | 302 | `$2.97` | 29 |
| **`V6b_wv_plus_news`** (WV + News Gate) | **Base 10 bps** | **`-12.76%`** | 41.2% | `-18.15%` | **`+5.39%`** | **26.85%** | **`-13.45%`** | 330 | `$3.23` | 29 |
| `V0_ma50_no_news` | Hedera 50 bps | `-6.85%` | 40.6% | `-17.85%` | `+11.00%` | 33.06% | `-17.83%` | 97 | `$21.76` | 2 |
| `V1_news_gate` | Hedera 50 bps | `-8.18%` | 39.3% | `-17.30%` | `+9.11%` | 33.43% | `-17.83%` | 95 | `$21.60` | 2 |
| `V2_event_risk_off` | Hedera 50 bps | `-8.11%` | 39.1% | `-17.21%` | `+9.09%` | 33.06% | `-17.83%` | 119 | `$27.65` | 3 |
| `V3_buy_resolution` | Hedera 50 bps | `-9.84%` | 39.5% | `-17.39%` | `+7.55%` | 34.55% | `-17.83%` | 148 | `$31.46` | 3 |
| `V4_buy_headline` | Hedera 50 bps | `-9.61%` | 39.8% | `-17.53%` | `+7.92%` | 34.38% | `-17.83%` | 138 | `$27.56` | 3 |
| `V5_pure_news` (fees erase edge!) | Hedera 50 bps | `-4.48%` | 12.9% | `-5.69%` | `+1.20%` | 11.76% | `-10.52%` | 132 | `$33.02` | 9 |
| `V5b_pre_fomc` | Hedera 50 bps | `-22.51%` | 4.2% | `-1.85%` | `-20.66%` | 22.73% | `-11.48%` | 61 | `$15.09` | 2 |
| `V6a_wv_no_news` | Hedera 50 bps | `-16.01%` | 41.4% | `-18.20%` | `+2.19%` | 28.04% | `-16.00%` | 167 | `$8.20` | 28 |
| `V6b_wv_plus_news` | Hedera 50 bps | `-17.25%` | 39.4% | `-17.35%` | `+0.10%` | 27.74% | `-15.09%` | 194 | `$9.43` | 26 |
| *Model Always-Veto Lower Bound (all V1–V5)* | Both | `0.00%` | 0.0% | `0.00%` | `0.00%` | 0.00% | `0.00%` | 0 | `$0.00` | 0 |

### 5.2 ETH Held-Out OOS (`2024-11-19` -> `2026-12-04`; Buy & Hold `-50.74%` Base / `-50.93%` Hedera; Weekly DCA `-38.02%` / `-38.27%`)

| Variant | Cost | Ret % | Avg Exp | Same-Exp % | Timing Alpha | Max DD | Worst 30d | Trades | Fees $ | Parks |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `V0_ma50_no_news` (ablation control) | Base 10 bps | `+85.79%` | 40.1% | `-20.34%` | `+106.13%` | 31.71% | `-21.78%` | 96 | `$4.50` | 4 |
| `V1_news_gate` | Base 10 bps | `+85.87%` | 40.0% | `-20.28%` | `+106.15%` | 31.63% | `-21.78%` | 96 | `$4.50` | 4 |
| `V2_event_risk_off` | Base 10 bps | `+83.45%` | 38.3% | `-19.42%` | `+102.88%` | 32.54% | `-21.78%` | 118 | `$5.53` | 4 |
| `V3_buy_resolution` | Base 10 bps | `+87.09%` | 38.6% | `-19.58%` | `+106.67%` | 32.78% | `-21.78%` | 139 | `$6.20` | 4 |
| `V4_buy_headline` (contrast) | Base 10 bps | `+85.86%` | 40.9% | `-20.77%` | `+106.63%` | 32.61% | `-21.78%` | 150 | `$6.02` | 5 |
| **`V5_pure_news`** (standalone news) | **Base 10 bps** | **`+36.24%`** | **13.6%** | `-6.89%` | **`+43.13%`** | **23.31%** | `-23.24%` | 151 | `$7.59` | 7 |
| `V5b_pre_fomc` (failed OOS) | Base 10 bps | `-2.35%` | 2.1% | `-1.05%` | `-1.30%` | 6.51% | `-2.37%` | 64 | `$3.19` | 0 |
| `V6a_wv_no_news` (Weathervane base) | Base 10 bps | `-14.84%` | 41.3% | `-20.97%` | `+6.13%` | 37.73% | `-23.99%` | 274 | `$2.74` | 48 |
| **`V6b_wv_plus_news`** (WV + News Gate) | **Base 10 bps** | **`-6.60%`** | 39.8% | `-20.19%` | **`+13.59%`** | **34.91%** | **`-19.61%`** | 265 | `$2.68` | 50 |
| `V0_ma50_no_news` | Hedera 50 bps | `+78.57%` | 39.2% | `-19.98%` | `+98.55%` | 32.16% | `-22.59%` | 95 | `$22.16` | 5 |
| `V1_news_gate` | Hedera 50 bps | `+78.21%` | 39.2% | `-19.96%` | `+98.17%` | 32.22% | `-22.59%` | 95 | `$22.14` | 5 |
| `V2_event_risk_off` | Hedera 50 bps | `+70.30%` | 37.8% | `-19.26%` | `+89.57%` | 33.77% | `-22.59%` | 117 | `$27.07` | 5 |
| `V3_buy_resolution` | Hedera 50 bps | `+72.45%` | 37.9% | `-19.32%` | `+91.76%` | 33.47% | `-22.59%` | 137 | `$30.38` | 5 |
| `V4_buy_headline` | Hedera 50 bps | `+73.19%` | 40.3% | `-20.54%` | `+93.73%` | 33.85% | `-22.59%` | 155 | `$31.26` | 5 |
| `V5_pure_news` | Hedera 50 bps | `+20.68%` | 13.6% | `-6.94%` | `+27.62%` | 23.88% | `-23.87%` | 147 | `$36.82` | 7 |
| `V5b_pre_fomc` | Hedera 50 bps | `-24.10%` | 4.6% | `-2.35%` | `-21.75%` | 26.17% | `-15.37%` | 62 | `$15.40` | 2 |
| `V6a_wv_no_news` | Hedera 50 bps | `-15.18%` | 41.4% | `-21.11%` | `+5.93%` | 38.94% | `-25.61%` | 265 | `$13.42` | 47 |
| `V6b_wv_plus_news` | Hedera 50 bps | `-13.65%` | 40.0% | `-20.39%` | `+6.73%` | 36.14% | `-20.55%` | 272 | `$13.70` | 46 |

### 5.3 Worst 30-Day Crash Windows Inside OOS

- **BTC Worst 30d (`2026-11-03 19:00` -> `2026-12-03 20:00`, BH `-33.94%`):** Because BTC was already below its 50-day average following the late-Oct 2026 selloff/exchange shock, `V0`, `V1`, `V2`, `V3`, and `V5` held **0.0% exposure (`0.00%` loss, 0 trades)** while `V6a` Weathervane lost `-13.01%` (Base) and `V6b` lost `-12.97%`.
- **ETH Worst 30d (`2026-01-06 23:00` -> `2026-02-06 00:00`, BH `-44.73%`):** `V0–V4` lost `-6.75%` Base (`-7.37%` Hedera), **`V5_pure_news` gained `+2.75%` Base / `+2.18%` Hedera**, and Weathervane `V6a/V6b` lost `-16.72% / -16.86%` Base (`-23.19% / -23.29%` Hedera).

---

## 6. Per-Year Stability (`2021`–`2026`) and Full 6-Year Summary

### 6.1 Base Uniswap (`10 bps/side`, `$250` cash start)

| Asset & Variant | 2021 (IS*) | 2022 (IS) | 2023 (IS) | 2024 (IS*) | 2025 (OOS) | 2026 (OOS*) | IS 2021–24 | OOS 2024–26 | **Full 2021–26** | Full Const-Beta Alpha |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **BTC Buy & Hold** | `-6.0%` | `-64.5%` | `+155.5%` | `+115.5%` | `-7.3%` | `-41.2%` | `+85.8%` | `-44.0%` | **`+4.6%`** | — |
| BTC `V0_ma50_no_news` | `+6.1%` | `-28.8%` | `+66.7%` | `+54.8%` | `-1.3%` | `+6.7%` | `+83.2%` | `+5.6%` | `+97.0%` | `+71.3%` |
| BTC `V1_news_gate` | `+6.1%` | `-29.1%` | `+66.3%` | `+50.8%` | `-5.8%` | `+4.7%` | `+89.6%` | `-1.9%` | `+99.0%` | `+73.3%` |
| BTC `V2_event_risk_off` | `+11.6%` | `-32.0%` | `+66.3%` | `+53.3%` | `-3.4%` | `+5.1%` | `+96.0%` | `+2.0%` | `+109.7%` | `+84.5%` |
| BTC `V3_buy_resolution` | `+19.4%` | `-31.3%` | `+45.9%` | `+52.0%` | `-0.6%` | `+6.5%` | `+112.8%` | `+4.9%` | `+122.7%` | `+97.2%` |
| BTC `V4_buy_headline` | `+19.5%` | `-27.9%` | `+68.6%` | `+55.0%` | `-0.9%` | `+8.8%` | `+115.8%` | `+6.7%` | `+126.8%` | `+100.9%` |
| BTC `V5_pure_news` | `+50.6%` | `-20.1%` | `+27.1%` | `-5.9%` | `+1.6%` | `+11.4%` | `+63.9%` | **`+13.8%`** | `+74.8%` | `+64.5%` |
| BTC `V5b_pre_fomc` | `+1.0%` | `+4.4%` | `+1.9%` | `+0.3%` | `+0.7%` | `-3.6%` | `+9.2%` | `-3.5%` | `+5.4%` | `+3.8%` |
| BTC `V6a_wv_no_news` | `+2.9%` | `-31.4%` | `+45.5%` | `+39.2%` | `-3.6%` | `-17.7%` | `+40.4%` | `-15.9%` | `+25.7%` | `-0.5%` |
| BTC `V6b_wv_plus_news` | `+3.1%` | `-27.3%` | `+45.2%` | `+40.7%` | `-1.4%` | `-19.0%` | `+44.3%` | `-12.8%` | **`+30.0%`** | **`+4.2%`** |
| **ETH Buy & Hold** | `+120.3%` | `-67.8%` | `+91.0%` | `+36.4%` | `-11.7%` | `-48.1%` | `+87.1%` | `-50.7%` | **`-7.7%`** | — |
| ETH `V0_ma50_no_news` | `+55.4%` | `-40.2%` | `+49.8%` | `-11.6%` | `+47.6%` | `+16.9%` | `+50.4%` | `+85.8%` | `+133.4%` | `+91.2%` |
| ETH `V1_news_gate` | `+55.4%` | `-40.9%` | `+47.5%` | `-11.4%` | `+47.6%` | `+17.2%` | `+49.1%` | `+85.9%` | `+132.8%` | `+90.5%` |
| ETH `V2_event_risk_off` | `+54.6%` | `-43.5%` | `+46.8%` | `-6.6%` | `+47.0%` | `+15.3%` | `+71.7%` | `+83.5%` | `+155.0%` | `+113.3%` |
| ETH `V3_buy_resolution` | `+56.8%` | `-29.9%` | `+47.0%` | `-2.8%` | `+47.6%` | `+15.3%` | `+60.5%` | `+87.1%` | `+144.4%` | `+102.5%` |
| ETH `V4_buy_headline` | `+63.9%` | `-35.8%` | `+50.9%` | `-11.6%` | `+48.3%` | `+14.3%` | `+63.2%` | `+85.9%` | `+132.1%` | `+89.8%` |
| ETH `V5_pure_news` | `+71.7%` | `-22.4%` | `+10.4%` | `-20.2%` | `+24.7%` | `+9.1%` | `+80.9%` | **`+36.2%`** | `+99.8%` | `+85.3%` |
| ETH `V5b_pre_fomc` | `+3.5%` | `+3.6%` | `+0.5%` | `+4.2%` | `+4.3%` | `-5.7%` | `+14.7%` | `-2.4%` | `+14.0%` | `+10.7%` |
| ETH `V6a_wv_no_news` | `+43.6%` | `-22.6%` | `+30.8%` | `+5.5%` | `+2.7%` | `-16.8%` | `+68.5%` | `-14.8%` | `+59.2%` | `+18.0%` |
| ETH `V6b_wv_plus_news` | `+52.0%` | `-24.0%` | `+30.3%` | `+6.1%` | `+1.5%` | `-17.7%` | `+80.0%` | `-6.6%` | **`+64.0%`** | **`+23.1%`** |

*\*2021 starts Mar 7 after 65-day warm-up; 2024 IS ends Nov 19; 2026 ends Dec 4. Hedera 50 bps/side per-year table is stored in `data/backtest_full_results.json` (Full 2021–2026 Hedera BTC: `V0 +79.6%`, `V1 +66.0%`, `V2 +80.4%`, `V3 +70.2%`, `V4 +93.7%`, `V5 +42.5%`, `V5b -18.0%`, `V6a +23.2%`, `V6b +26.2%`; ETH: `V0 +123.7%`, `V1 +117.0%`, `V2 +128.9%`, `V3 +125.1%`, `V4 +112.5%`, `V5 +72.5%`, `V5b +10.9%`, `V6a +44.0%`, `V6b +57.6%`).*

### 6.2 Rolling Single-Permit 14-Day Windows in OOS (`n=731` daily starts, no renewal)

| Asset & Cost | Variant | Median | Mean | p05 | Min | Mean Timing Alpha | >= Same-Exp % | Mean Trades | No-Trade % | Parked % |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| BTC Base | `V0_ma50_no_news` | `0.00%` | `-0.09%` | `-5.32%` | `-9.38%` | `-0.68%` | 56.8% | 3.14 | 36.8% | 0.0% |
| BTC Base | `V1_news_gate` | `0.00%` | `-0.18%` | `-5.25%` | `-9.38%` | `-0.71%` | 57.0% | 3.12 | 37.3% | 0.0% |
| BTC Base | `V3_buy_resolution` | `0.00%` | `-0.06%` | `-5.22%` | `-9.38%` | `-0.60%` | 56.2% | 3.98 | 32.6% | 0.0% |
| **BTC Base** | **`V5_pure_news`** | `0.00%` | **`+0.22%`** | **`-2.35%`** | **`-6.37%`** | `-0.03%` | **77.6%** | 2.73 | 53.5% | 9.3% |
| BTC Hedera | `V5_pure_news` | `0.00%` | `+0.02%` | `-2.96%` | `-6.80%` | `-0.20%` | 72.0% | 2.80 | 53.5% | 12.0% |
| ETH Base | `V0_ma50_no_news` | `0.00%` | `+1.16%` | `-7.75%` | `-14.01%` | `-0.70%` | 63.7% | 2.91 | 41.7% | 0.0% |
| **ETH Base** | **`V5_pure_news`** | `0.00%` | **`+0.48%`** | **`-4.85%`** | `-18.34%` | **`+0.04%`** | **78.2%** | 2.38 | 58.7% | 9.0% |
| ETH Hedera | `V5_pure_news` | `0.00%` | `+0.27%` | `-5.37%` | `-18.57%` | `-0.12%` | 75.5% | 2.39 | 58.7% | 10.1% |

### 6.3 Earlier Discarded Design Variants (Reported for Full Transparency)

Before freezing the daily-close `MA50 +/- 2%` family, two earlier IS-only (`2021–2024`) drafts were evaluated and retired strictly on IS data:
1. **Draft 1 (`MA7/MA30` pullback base + tight `-5%` `G2` park-all guard; `data/smoke_is.json`):** Produced `-12.5%` Timing Alpha on BTC IS (`+24.1%` vs `+36.7%` same-exposure) with 15 BTC / 43 ETH parks because `-5%` daily vol parked the agent during crashes and prevented risk-off exits, while requiring a pullback below `MA7` missed bull breakouts.
2. **Draft 2 (Hourly `MA50 +/- 1%` check; `data/is_design_results.json`):** Strong on Base (`BTC V1 +98.2%`, `ETH V2 +85.9%`), but intra-day MA50 crossings caused 200–251 trades (`$44–$57` Hedera fees on `$250`). Switching to completed daily closes (`MA50 +/- 2%`) cut turnover ~20–40% and lifted Hedera `V0` IS returns from `+69.0% -> +79.2%` (BTC) and `+30.7% -> +41.3%` (ETH).

### 6.4 Sensitivity & Concentration Audit (OOS)

- **50/50 Seeded Field (`seed50`):** Closely tracked cash-start results on `V0`–`V4` (`BTC V0 +6.22%`, `V3 +5.52%`; `ETH V0 +85.80%`, `V3 +87.10%`). On 50/50 Weathervane (`V6b` vs `V6a`), the news gate slightly trailed (`BTC -13.77% vs -13.02%`; `ETH -10.13% vs -5.46%`) because starting already 50% invested reduced dip-buying protection.
- **Vault Floor Tightened to `100 bps` (`floor100`):** `0` floor reverts across all OOS runs under the `0.5%` stepped oracle emulation (`50 bps` max oracle lag + `10 bps` or `50 bps` cost <= `100 bps`). Live flash crashes can still trigger `100–200 bps` floor reverts.
- **No-Resume After Safeguard Park (`no_resume`):** Critical operational risk! On ETH OOS, an early 2025 park under `no_resume` locked `V1`–`V3` at `-14.5%` to `-16.9%` instead of `+83.5%` to `+87.1%`; on `V5_pure_news`, an early Jan 2025 `G3` park locked it at `-3.95%` (BTC) / `-8.24%` (ETH). Owners must understand that **parking requires active re-approval** (and `G3` must count closed episodes, not split `$50` tranches).
- **`V5_pure_news` Episode Skewness Audit (OOS Base, `n=21` episodes each):**
  - **BTC OOS (`10/21` wins, total `+$34.39`, median `-$0.07`):** `pure_resolution_buy` (`16` eps, `8/16` wins, `+$24.38`, top2 `+$16.22` & `+$15.15`) + `pure_etf_flow_buy` (`5` eps, `2/5` wins, `+$10.01`, top1 `+$14.25`).
  - **ETH OOS (`10/21` wins, total `+$82.97`, median `-$0.75`):** `pure_etf_flow_buy` (`5` eps, `3/5` wins, **`+$95.17`**, driven by 2 May/July 2025 rallies `+$67.93` & `+$46.05`) carried the entire gain while `pure_resolution_buy` lost **`-$12.20`** (`7/16` wins).

---

## 7. Optional Tokenized US Stocks Robustness Check (Daily Closes, Base `10 bps/side`)

| Ticker | IS `V0_ma50` | IS `V1_news_gate` | IS `V2_risk_off` | OOS `V0_ma50` | **OOS `V1_news_gate`** | OOS BH % | OOS Timing Alpha (`V1`) |
|---|---:|---:|---:|---:|---:|---:|---:|
| **COIN** | `+36.84%` | `+31.40%` | `+45.73%` | `-34.26%` | **`-31.42%`** (`+2.84%`) | `-70.03%` | `-9.15%` |
| **NVDA** | `+448.13%` | `+479.31%` | `+479.31%` | `-22.61%` | **`-14.08%`** (`+8.53%`) | `+2.32%` | `-15.16%` |
| **AAPL** | `+12.06%` | `+11.66%` | `+11.66%` | `+13.69%` | **`+18.29%`** (`+4.60%`) | `+51.79%` | `-10.05%` |
| **TSLA** | `+23.60%` | `+31.15%` | `+31.15%` | `-17.05%` | **`-12.65%`** (`+4.40%`) | `+22.64%` | `-23.07%` |
| **SPY** | `+6.50%` | `+4.79%` | `+4.79%` | `+3.97%` | **`+8.92%`** (`+4.95%`) | `+25.10%` | `-6.70%` |

Every single stock improved in OOS with the macro/crypto news gate (`+2.8%` to `+8.5%`, fewer trades), yet all five had negative Timing Alpha vs passive exposure. Deploy news strictly as a trade-halt and macro blackout shield on equities.

---

## 8. Limitations (Read Before Shipping)

1. **Daily Backtest Lag vs Live Polling:** Historical GDELT timelines, DefiLlama hacks, and DefiLlama stablecoin prices are daily UTC buckets, strictly shifted to `D+1 00:00 UTC` to eliminate look-ahead. Live polling (5–15 min RSS + GDELT) reacts hours faster — which can help risk-off exits during sudden intraday crashes (like Bybit Feb 2025) or increase false-positive whipsaws on breaking rumors.
2. **No Intraday Chainlink / Pool Liquidity Replay:** The stepped oracle (`0.5% / 24h`) and flat `10 bps` (Base) / `50 bps` (Hedera) costs do not capture flash-crash MEV, temporary Uniswap liquidity withdrawals during depegs, or failed transactions.
3. **GDELT API Reliability:** Live testing hit frequent HTTP 429 bursts on GDELT DOC 2.0 even with slow polling. Production **must** treat GDELT as a secondary broad-coverage feed behind direct RSS feeds (CoinDesk, Cointelegraph, Decrypt, Fed, Nasdaq Halts) and deterministic on-chain peg/price monitors.
4. **Small Effective Event Sample & Right-Tail Skew:** Only ~21 standalone news episodes occurred in the 2-year OOS window (`V5_pure_news`), with ~50% win rate and skewed payoffs. Confidence intervals on pure news-proposed alpha remain wide.
5. **Model Lookahead Contamination:** Any historical replay of `liquid/d1.3-ultra-20261130` is contaminated by pretraining data; all primary conclusions rest on the deterministic layer (`model_confirm` and `model_veto` bounds).
6. **Survivorship & Regime Specificity:** BTC and ETH are large survivors, and the 2024–2026 OOS bear market (`-44%` / `-51%`) naturally rewarded cash-holding trend filters relative to Buy & Hold — which is why Timing Alpha vs Same Average Exposure is reported alongside every headline number.
