# Pulse Reader: Positioning & Market-Structure Backtest Results

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.

**Date:** 2026-12-04 (UTC)
**Workspace:** `<tmp>/ff-strat-carry/` (`python3 -I`, standard library only; all metrics verified in `data/insample_results.json`, `data/oos_results.json`, `data/supplementary_results.json`, and `data/liquid_calibration.json`)

---

## 1. Recommendation (Read First)

**Recommendation: SHIP Pulse Reader (`V9_PulseCore`) for Base Uniswap v3 0.05% pools (`BTC/USDC` and `ETH/USDC`); DO NOT rely on positioning signals standalone without a trend anchor, and DO NOT deploy high-turnover variants on the 0.5% Hedera test market without fee-aware pacing.**

1. **Out-of-sample profitability and timing edge held up cleanly after costs and permit limits.** Designated *a priori* on 2020–2023 in-sample data and frozen before touching held-out 2024–2026 data (2.93 years covering both the 2024 rally to ~$126k and the 2025–2026 bear drawdown to ~$50.5k BTC / ~$1.54k ETH), `V9_PulseCore` beat **all four benchmarks** — same-average-exposure timing test (`const_mix_wbar` and `static_wbar`), DCA, buy-and-hold, and cash — on both BTC and ETH, on both Base (`10 bps/side`) and Hedera (`50 bps/side`), and on both Binance and live Hyperliquid funding/basis feeds:
   - **BTC OOS (Base 10 bps):** **`+43.6%`** (`+13.2%` CAGR, Sharpe `0.71`, Max DD `20.4%`, Worst 30d `-11.3%`) at `37.1%` avg exposure vs same-exposure constant-mix **`+14.9%`** (timing alpha **`+28.7%`**), Buy & Hold **`+19.0%`** (Max DD `60.0%`), DCA **`-33.2%`**, Cash `0.0%`. Using **Hyperliquid live funding/basis**: **`+45.8%`** (Sharpe `0.74`, timing alpha **`+31.2%`**).
   - **ETH OOS (Base 10 bps):** **`+62.7%`** (`+18.1%` CAGR, Sharpe `0.78`, Max DD `26.5%`, Worst 30d `-16.8%`) at `29.9%` avg exposure vs same-exposure constant-mix **`+1.6%`** (timing alpha **`+61.2%`**), Buy & Hold **`-32.7%`** (Max DD `69.5%`), DCA **`-40.5%`**, Cash `0.0%`. Using **Hyperliquid live funding/basis**: **`+63.4%`** (Sharpe `0.81`, timing alpha **`+61.5%`**).
   - **Hedera 50 bps OOS:** Still positive (`+29.4%` BTC / `+40.6%` ETH), **but 50 bps fees consume `$226–$250` per `$1,000` over 2.93 years** (~7–8%/yr fee drag) and turn BTC negative (`-12.4%`) over the Nov 2024–Dec 2026 bear window. For high-fee markets, a lower-turnover variant (`V5b_PulseSlow`, ~50 trades/yr) or Base 0.05% execution is strongly preferred.
2. **Honest attribution — what actually creates the edge:**
   - **Pure positioning without a price trend anchor (`V8_PositioningNoTrend`) failed** on 2022–2023 IS (`-4.7%` BTC / `-24.6%` ETH) and underperformed on ETH OOS (`+6.7%` Base / `-14.5%` Hedera) because contrarian negative-funding buys fire repeatedly during secular bear markets.
   - **Unconditional forced-liquidation buying (`V2a_LiqFlushRaw`) failed** (`-19.8%` BTC IS, `+2.0%` Base / `-9.2%` Hedera BTC OOS): liquidation cascades cluster on the way down during bear unwinds (Luna, 3AC, FTX). Liquidation flushes are only modestly useful as an additive contrarian tilt *while price holds its 50-day trend*.
   - **The asymmetric 50-day trend anchor (`V7c_TrendAsymControl`: 24h entry confirm, 0h risk-off exit) supplies ~70–80% of raw return timing alpha.** On BTC OOS alone, `V7c_TrendAsymControl` earned higher raw return (`+56.1%` vs `+43.6%`) than `V9_PulseCore`.
   - **The 6 positioning & market-structure signals add genuine, durable risk-adjusted value on top of trend:** over the full 7-year 2020–2026 history, `V9_PulseCore` lifted Sharpe from `1.20 -> 1.39` (BTC) and `1.06 -> 1.18` (ETH), boosted full-sample timing-alpha Information Ratio (`+1.09`, `t=+2.82` BTC; `+0.80`, `t=+2.08` ETH), slashed full-cycle Max Drawdown from **`42.5% -> 26.2%`** (BTC) and **`40.0% -> 31.6%`** (ETH), and beat `V7c_TrendAsymControl` on **every** ETH OOS metric (`+62.7%` vs `+56.9%`, Sharpe `0.78` vs `0.66`, Max DD `26.5%` vs `35.6%`).
3. **Liquid `d1.3-ultra-20261130` calibration (`157` real calls, `$0.003` total spend vs `$1.00` cap):**
   - **Regime labeling (`choice`):** `95.0%` agreement (`95/100`, `kappa = 0.933`) against deterministic labels (`100/100` against literal prompt thresholds).
   - **News taxonomy & safety (`choice` + `noul`):** `100%` (`16/16`) across all 7 classes, `100%` on `restrict_buys`, and `2/2` prompt-injection attacks resisted.
   - **Critical safety finding on trade-gate (`noul`):** On `20` OOS `buy` proposals, the model confirmed `15/20` (`60%` 7d hit rate) and vetoed `5/20` (`20%` hit rate). On `20` OOS `sell` proposals, the model **vetoed `20/20`** even though `14/20` deterministic sells avoided further drops. **Therefore, `R9` gates `buy` entries only and NEVER allows the decision model to veto deterministic risk-off `sell` exits.**

---

## 2. Headline Out-of-Sample Table (Held-Out `2024-01-01` to `2026-12-04`, 2.93 Years)

All runs start from `$1,000` USDC cash with on-chain permit constraints (`15%` per-trade cap, `80%` 14-day buy/sell budget, max `2` trades per `6h` window, stepped Chainlink oracle, `150 bps` floor). Primary candidate **`V9_PulseCore`** was locked before running OOS.

| Asset | Strategy / Benchmark | Venue / Cost | Return % | CAGR % | Sharpe | Max DD % | Worst 30d % | Avg Exp % | Timing Alpha vs CM % | Trades (b/s) | Fees $ |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **BTC** | **V9_PulseCore (Binance feed)** | **Base 10 bps** | **+43.6%** | **+13.2%** | **0.71** | **20.4%** | **-11.3%** | **37.1%** | **+28.7%** | **277 (137/140)** | **$52.2** |
| BTC | V9_PulseCore (Hyperliquid feed) | Base 10 bps | +45.8% | +13.8% | 0.74 | 20.6% | -11.0% | 36.0% | +31.2% | 287 | $54.3 |
| BTC | V9_PulseCore (Binance feed) | Hedera 50 bps | +29.4% | +9.2% | 0.53 | 23.7% | -11.9% | 37.3% | +14.4% | 278 (138/140) | $250.3 |
| BTC | V9_PulseCore (Hyperliquid feed) | Hedera 50 bps | +23.2% | +7.4% | 0.45 | 24.4% | -11.9% | 36.0% | +8.6% | 287 | $249.3 |
| BTC | V9_PulseCore (Episode G1–G8 guards, 7d res) | Base 10 bps | +37.1% | +11.4% | 0.63 | 20.8% | -11.3% | 36.8% | +22.4% | 247 | $45.7 |
| BTC | V9_PulseCore (Always Veto lower bound) | Base 10 bps | 0.0% | 0.0% | 0.00 | 0.0% | 0.0% | 0.0% | 0.0% | 0 | $0.0 |
| BTC | Ablation: V7c_TrendAsymControl (SMA50 only) | Base 10 bps | +56.1% | +16.4% | 0.78 | 22.4% | -15.2% | 36.9% | +41.3% | 267 | $51.1 |
| BTC | Benchmark: Same Avg Exposure (Const-Mix 37.1%) | 0 bps rebal | +14.9% | +4.9% | 0.39 | 26.8% | -14.5% | 37.1% | 0.0% | — | $0.0 |
| BTC | Benchmark: Same Avg Exposure (Static 37.1%) | Base 10 bps | +7.0% | +2.4% | 0.24 | 38.2% | -18.7% | 37.1%* | — | 1 | $0.4 |
| BTC | Benchmark: DCA (Full $1,000 daily) | Base 10 bps | -33.2% | -12.9% | -0.34 | 52.6% | -34.9% | ~50% | — | 1068 | $1.0 |
| BTC | Benchmark: DCA (Exposure-scaled $371) | Base 10 bps | -12.3% | -4.4% | -0.36 | 23.9% | -13.2% | ~19% | — | 1068 | $0.4 |
| BTC | Benchmark: Buy & Hold (100% BTC) | Base 10 bps | +19.0% | +6.1% | 0.39 | 60.0% | -35.3% | 100.0% | — | 1 | $1.0 |
| BTC | Benchmark: Cash (100% USDC) | — | 0.0% | 0.0% | 0.00 | 0.0% | 0.0% | 0.0% | — | 0 | $0.0 |
| | | | | | | | | | | | |
| **ETH** | **V9_PulseCore (Binance feed)** | **Base 10 bps** | **+62.7%** | **+18.1%** | **0.78** | **26.5%** | **-16.8%** | **29.9%** | **+61.2%** | **264 (128/136)** | **$49.0** |
| ETH | V9_PulseCore (Hyperliquid feed) | Base 10 bps | +63.4% | +18.3% | 0.81 | 26.6% | -15.7% | 27.9% | +61.5% | 258 | $47.6 |
| ETH | V9_PulseCore (Binance feed) | Hedera 50 bps | +40.6% | +12.4% | 0.58 | 28.2% | -17.5% | 29.7% | +39.0% | 264 (128/136) | $226.4 |
| ETH | V9_PulseCore (Hyperliquid feed) | Hedera 50 bps | +41.2% | +12.5% | 0.60 | 28.5% | -16.3% | 27.8% | +39.4% | 258 | $220.3 |
| ETH | V9_PulseCore (Episode G1–G8 guards, 7d res) | Base 10 bps | +74.4% | +20.9% | 0.86 | 27.1% | -13.8% | 29.8% | +72.9% | 227 | $43.3 |
| ETH | V9_PulseCore (Always Veto lower bound) | Base 10 bps | 0.0% | 0.0% | 0.00 | 0.0% | 0.0% | 0.0% | 0.0% | 0 | $0.0 |
| ETH | Ablation: V7c_TrendAsymControl (SMA50 only) | Base 10 bps | +56.9% | +16.6% | 0.66 | 35.6% | -19.2% | 33.9% | +56.0% | 215 | $35.0 |
| ETH | Benchmark: Same Avg Exposure (Const-Mix 29.9%) | 0 bps rebal | +1.6% | +0.5% | 0.15 | 27.2% | -15.6% | 29.9% | 0.0% | — | $0.0 |
| ETH | Benchmark: Same Avg Exposure (Static 29.9%) | Base 10 bps | -9.8% | -3.5% | -0.03 | 33.2% | -17.0% | 29.9%* | — | 1 | $0.3 |
| ETH | Benchmark: DCA (Full $1,000 daily) | Base 10 bps | -40.5% | -16.3% | -0.29 | 59.7% | -35.5% | ~50% | — | 1068 | $1.0 |
| ETH | Benchmark: DCA (Exposure-scaled $299) | Base 10 bps | -12.1% | -4.3% | -0.36 | 22.8% | -10.5% | ~15% | — | 1068 | $0.3 |
| ETH | Benchmark: Buy & Hold (100% ETH) | Base 10 bps | -32.7% | -12.7% | 0.15 | 69.5% | -44.7% | 100.0% | — | 1 | $1.0 |
| ETH | Benchmark: Cash (100% USDC) | — | 0.0% | 0.0% | 0.00 | 0.0% | 0.0% | 0.0% | — | 0 | $0.0 |

*Static mix starts at `w_bar` and drifts passively without rebalancing. Note: For `V9_PulseCore`, "Always Confirm" equals the deterministic Phase A curve above (upper bound on activity); "Always Veto" equals 0 trades / 0.0% cash (lower bound).

---

## 3. Exact Data History, Sources, and Zero-Lookahead Audit

Every dataset was fetched directly from free, keyless public endpoints (`scripts/fetch_core_data.py`, `scripts/fetch_oi_vision.py`) and audited (`scripts/audit_data.py`):

| Feed | Source Endpoint | Assets | Exact Coverage (UTC) | Rows | Gaps | Lookahead Prevention |
|---|---|---|---|---:|---|---|
| **Spot 1h OHLCV** | Coinbase Exchange `GET /products/{PAIR}/candles?granularity=3600` | BTC-USD, ETH-USD | `2020-01-01 00:00` to `2026-12-04 07:00` (2,529.3d) | 60,704 each | 0 | Evaluated at candle close `T + 3600s`; **0.0000 bps max diff** across all 17,880 overlapping hours in `<tmp>/ff-backtest/` |
| **Perp Funding (Long)** | Binance Futures `GET /fapi/v1/fundingRate` (8h) | BTCUSDT, ETHUSDT | `2019-12-01 00:00` to `2026-12-04 00:00` (2,560.0d) | 7,681 each | 0 | Strictly causal settlements `F <= T + 3600s`, annualized (`* 3 * 365 * 100`) |
| **Perp Funding (Live Venue)** | Hyperliquid `POST /info` (`type: fundingHistory`) | BTC, ETH | `2023-05-12 00:00` to `2026-12-04 06:00` (1,302.2d) | 30,685 each | 84 early 8h steps (May–Jun 2023) | Annualized (`* 24 * 365 * 100`). Cross-venue 8h corr vs Binance: **0.662 (BTC), 0.653 (ETH)**; HL has higher mean funding (`1.29 bps` vs `0.65 bps` per 8h) due to retail long skew |
| **Perp-Spot Basis 1h** | Binance Futures `GET /fapi/v1/premiumIndexKlines?interval=1h` | BTCUSDT, ETHUSDT | `2020-01-01 00:00` to `2026-12-04 07:00` (2,529.3d) | 60,703 each | 1 (1h on 2020-12-01) | Close of `[T, T+3600)` bar aligned with Coinbase close |
| **Coin Open Interest 1h** | Binance Vision `data/futures/um/daily/metrics/{SYM}` (5m ZIPs) + FAPI tail | BTCUSDT, ETHUSDT | `2021-11-30 23:00` to `2026-12-04 07:00` (1,829.3d) | 43,896 each | 1 (10h on 2024-02-16) | 5m snapshots in `(T, T+3600]` mapped to bar `T`; **coin-denominated (`sum_open_interest`)**, never USD notional |
| **Implied Volatility (DVOL)** | Deribit `GET /api/v2/public/get_volatility_index_data?resolution=3600` | BTC, ETH | `2021-03-24 00:00` to `2026-12-04 07:00` (2,081.3d) | 49,951 each | 1 (1h on 2026-11-20) | Bar close aligned to `T + 3600s` |
| **Stablecoin Supply 1d** | DefiLlama `GET https://stablecoins.llama.fi/stablecoincharts/all` | Global `peggedUSD` | `2017-11-29` to `2026-12-04` (3,292.0d) | 3,293 | 0 | **Strictly lagged 1 completed UTC day** (`date <= day(T) - 1`) to eliminate intraday lookahead |

**In-Sample vs Out-of-Sample Discipline:**
- **In-Sample (Hypothesis Discovery & Parameter Freezing):** `2020-03-01` to `2023-12-31` (`IS_LONG`, 3.83y) and `2022-01-01` to `2023-12-31` (`IS_FULL6`, 2.00y where all 6 signals exist).
- **Held-Out Out-of-Sample (Frozen Evaluation Only):** `2024-01-01` to `2026-12-04` (2.93y; 100% covered by all 6 signals AND Hyperliquid native funding).

---

## 4. Complete Variant Comparison (Every Variant Tried — IS & OOS)

All 14 variants use identical round-number parameters for both BTC and ETH (zero per-asset tuning).

### 4.1 In-Sample Results (Design Period — Used to Select `V9_PulseCore`)

| Asset | Variant | IS_LONG Base (2020–2023) Ret / Shrp / MaxDD / Alpha | IS_FULL6 Base (2022–2023) Ret / Shrp / MaxDD / Alpha | IS_FULL6 Hedera (50bp) Ret / Alpha / Trd / Fees |
|---|---|---|---|---|
| BTC | V1_FundingContrarian | +353.1% / 1.76 / 36.6% / +250.7% | +23.1% / 0.65 / 29.9% / +19.7% | +10.8% / +7.4% / 180 / $113.9 |
| BTC | V2a_LiqFlushRaw | — (no OI pre-Dec 21) | -19.8% / -0.59 / 32.7% / -22.1% | -25.2% / -27.5% / 125 / $72.0 |
| BTC | V2b_LiqFlushTrend | — | +16.0% / 0.48 / 31.8% / +12.6% | +1.6% / -1.8% / 140 / $86.6 |
| BTC | V3_VRPRegime | — (no DVOL pre-Mar 21) | +7.9% / 0.28 / 42.1% / +4.5% | -2.7% / -6.1% / 178 / $98.2 |
| BTC | V4_StableLiquidity | +613.2% / 1.43 / 47.2% / +437.0% | +5.1% / 0.23 / 34.4% / +1.6% | -4.3% / -7.8% / 144 / $81.6 |
| BTC | V5_PulseComposite | +620.1% / 1.51 / 44.9% / +425.3% | +8.6% / 0.29 / 32.1% / +5.1% | +0.1% / -3.3% / 192 / $110.2 |
| BTC | V5b_PulseSlow | +486.8% / 1.42 / 47.9% / +327.3% | +2.5% / 0.17 / 35.4% / -1.0% | -3.2% / -6.7% / 101 / $58.9 |
| BTC | V6_PulseRegime | +328.0% / 1.38 / 38.8% / +210.8% | +7.2% / 0.28 / 31.2% / +3.9% | -9.2% / -12.4% / 216 / $124.0 |
| BTC | V6b_RegimeSlow | +438.6% / 1.54 / 29.9% / +319.9% | +15.0% / 0.47 / 20.2% / +11.8% | +7.8% / +4.5% / 84 / $51.5 |
| BTC | **V9_PulseCore (Picked)** | **+546.2% / 1.76 / 26.2% / +437.7%** | **+24.5% / 0.69 / 22.5% / +21.2%** | **+17.1% / +13.8% / 100 / $65.2** |
| BTC | V7_TrendOnlyControl | +467.4% / 1.38 / 47.9% / +309.1% | +14.1% / 0.39 / 42.5% / +10.6% | +5.2% / +1.7% / 140 / $79.6 |
| BTC | V7b_TrendSlowControl | +432.5% / 1.38 / 44.5% / +298.3% | +12.5% / 0.37 / 39.6% / +9.0% | +6.4% / +2.8% / 93 / $53.1 |
| BTC | V7c_TrendAsymControl | +536.3% / 1.44 / 42.5% / +395.0% | +17.1% / 0.45 / 36.0% / +13.5% | +9.6% / +6.0% / 115 / $67.3 |
| BTC | V8_PositioningNoTrend | +407.3% / 1.20 / 52.9% / +187.3% | -4.7% / 0.06 / 39.3% / -7.9% | -13.5% / -16.6% / 199 / $103.3 |
| | | | | |
| ETH | V1_FundingContrarian | +203.3% / 1.04 / 37.8% / +5.2% | -1.4% / 0.11 / 30.3% / +2.9% | -11.0% / -6.5% / 232 / $144.6 |
| ETH | V2a_LiqFlushRaw | — | -5.3% / -0.04 / 26.4% / -3.8% | -12.6% / -11.2% / 154 / $103.0 |
| ETH | V2b_LiqFlushTrend | — | +9.5% / 0.31 / 32.0% / +14.3% | +0.3% / +5.0% / 151 / $100.2 |
| ETH | V3_VRPRegime | — | +11.3% / 0.34 / 27.9% / +17.6% | +0.7% / +7.0% / 168 / $107.7 |
| ETH | V4_StableLiquidity | +911.8% / 1.39 / 46.3% / +524.7% | +1.2% / 0.17 / 28.9% / +6.1% | +2.0% / +7.0% / 122 / $78.7 |
| ETH | V5_PulseComposite | +656.2% / 1.29 / 46.5% / +276.6% | -0.9% / 0.15 / 35.4% / +6.8% | -14.4% / -6.8% / 250 / $139.2 |
| ETH | V5b_PulseSlow | +481.1% / 1.17 / 54.5% / +157.3% | -16.0% / -0.15 / 43.0% / -11.1% | -21.7% / -16.8% / 112 / $62.8 |
| ETH | V6_PulseRegime | +364.1% / 1.23 / 34.4% / +148.0% | -13.3% / -0.22 / 34.3% / -10.7% | -23.0% / -20.1% / 275 / $143.6 |
| ETH | V6b_RegimeSlow | +488.6% / 1.30 / 42.4% / +248.1% | -11.2% / -0.17 / 30.9% / -8.5% | -16.7% / -14.0% / 100 / $57.5 |
| ETH | **V9_PulseCore (Picked)** | **+479.5% / 1.41 / 31.6% / +270.4%** | **-0.5% / 0.12 / 28.6% / +2.5%** | **-6.2% / -3.2% / 107 / $67.4** |
| ETH | V7_TrendOnlyControl | +628.4% / 1.25 / 40.8% / +278.8% | +2.2% / 0.20 / 35.6% / +9.2% | -6.1% / +0.8% / 150 / $91.3 |
| ETH | V7b_TrendSlowControl | +514.1% / 1.17 / 50.6% / +202.7% | -11.3% / -0.03 / 42.8% / -6.0% | -16.1% / -10.7% / 111 / $65.4 |
| ETH | V7c_TrendAsymControl | +635.4% / 1.26 / 40.0% / +327.7% | +6.5% / 0.27 / 37.4% / +11.9% | -1.3% / +4.1% / 133 / $84.5 |
| ETH | V8_PositioningNoTrend | +616.6% / 1.21 / 57.0% / +169.6% | -24.6% / -0.25 / 51.4% / -16.4% | -36.3% / -28.2% / 276 / $120.4 |

### 4.2 Held-Out Out-of-Sample Results (`2024-01-01` to `2026-12-04`) — ALL 14 Variants

| Asset | Variant | Base (10 bps) Ret% | Base Shrp | Base MaxDD | Base W30d | AvgW | Base Alpha vs CM | Base Trd / Fees | Hedera (50 bps) Ret% | Hedera Alpha | Hedera Fees |
|---|---|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|
| BTC | V1_FundingContrarian | +41.1% | 0.80 | 16.0% | -9.4% | 31.9% | +27.8% | 324 / $60.2 | +15.9% | +2.5% | $268.4 |
| BTC | V2a_LiqFlushRaw | +2.0% | 0.18 | 18.0% | -11.9% | 12.5% | -3.9% | 117 / $18.7 | -9.2% | -15.5% | $92.7 |
| BTC | V2b_LiqFlushTrend | +18.8% | 0.45 | 17.6% | -10.3% | 27.5% | +7.0% | 300 / $49.8 | -6.7% | -18.3% | $230.7 |
| BTC | V3_VRPRegime | +19.2% | 0.37 | 30.4% | -16.4% | 46.2% | +1.8% | 359 / $66.8 | -3.5% | -20.8% | $302.0 |
| BTC | V4_StableLiquidity | +39.3% | 0.57 | 23.9% | -14.3% | 51.2% | +20.9% | 304 / $60.1 | +17.9% | -0.5% | $276.2 |
| BTC | V5_PulseComposite | +60.5% | 0.73 | 24.0% | -17.3% | 56.1% | +41.2% | 285 / $61.1 | +34.5% | +15.2% | $259.9 |
| BTC | V5b_PulseSlow | +75.1% | 0.88 | 23.3% | -16.7% | 47.4% | +57.5% | 146 / $29.9 | +60.0% | +42.4% | $140.0 |
| BTC | V6_PulseRegime | +51.1% | 0.71 | 26.6% | -13.8% | 46.6% | +33.6% | 372 / $78.4 | +24.4% | +7.0% | $354.2 |
| BTC | V6b_RegimeSlow | +51.9% | 0.73 | 24.9% | -16.5% | 41.5% | +35.7% | 155 / $29.8 | +38.0% | +21.9% | $141.3 |
| BTC | **V9_PulseCore (Primary)** | **+43.6%** | **0.71** | **20.4%** | **-11.3%** | **37.1%** | **+28.7%** | **277 / $52.2** | **+29.4%** | **+14.4%** | **$250.3** |
| BTC | V7_TrendOnlyControl | +42.8% | 0.63 | 24.7% | -13.6% | 43.9% | +26.0% | 306 / $57.4 | +19.2% | +2.5% | $264.2 |
| BTC | V7b_TrendSlowControl | +47.8% | 0.70 | 25.6% | -19.1% | 38.6% | +32.4% | 160 / $29.2 | +32.2% | +16.9% | $138.2 |
| BTC | V7c_TrendAsymControl | +56.1% | 0.78 | 22.4% | -15.2% | 36.9% | +41.3% | 267 / $51.1 | +30.7% | +15.7% | $233.6 |
| BTC | V8_PositioningNoTrend | +38.9% | 0.53 | 36.9% | -20.4% | 64.3% | +18.6% | 233 / $53.7 | +22.5% | +2.1% | $259.1 |
| | | | | | | | | | | | |
| ETH | V1_FundingContrarian | +46.7% | 0.69 | 24.1% | -12.9% | 29.8% | +45.1% | 284 / $50.5 | +29.5% | +27.8% | $237.6 |
| ETH | V2a_LiqFlushRaw | +39.7% | 0.77 | 20.3% | -16.1% | 12.0% | +37.6% | 180 / $34.0 | +11.9% | +9.8% | $145.6 |
| ETH | V2b_LiqFlushTrend | +51.4% | 0.75 | 21.2% | -14.2% | 26.6% | +49.5% | 228 / $42.0 | +33.9% | +32.1% | $194.3 |
| ETH | V3_VRPRegime | +27.1% | 0.43 | 36.0% | -19.7% | 38.0% | +27.1% | 299 / $50.6 | +7.9% | +7.9% | $233.5 |
| ETH | V4_StableLiquidity | +36.6% | 0.48 | 45.8% | -20.2% | 45.4% | +38.7% | 243 / $42.0 | +19.1% | +21.2% | $195.8 |
| ETH | V5_PulseComposite | +49.9% | 0.57 | 34.6% | -18.0% | 48.9% | +53.3% | 316 / $60.4 | +24.7% | +28.0% | $273.9 |
| ETH | V5b_PulseSlow | +56.7% | 0.63 | 39.7% | -21.5% | 40.9% | +57.5% | 164 / $28.5 | +41.2% | +42.0% | $134.7 |
| ETH | V6_PulseRegime | +62.7% | 0.71 | 34.5% | -17.4% | 38.6% | +62.8% | 390 / $75.5 | +29.1% | +29.1% | $334.2 |
| ETH | V6b_RegimeSlow | +48.8% | 0.60 | 34.3% | -22.0% | 34.5% | +48.0% | 186 / $31.8 | +29.8% | +29.0% | $150.6 |
| ETH | **V9_PulseCore (Primary)** | **+62.7%** | **0.78** | **26.5%** | **-16.8%** | **29.9%** | **+61.2%** | **264 / $49.0** | **+40.6%** | **+39.0%** | **$226.4** |
| ETH | V7_TrendOnlyControl | +38.4% | 0.51 | 37.6% | -23.4% | 38.6% | +38.5% | 232 / $36.4 | +22.2% | +22.3% | $171.4 |
| ETH | V7b_TrendSlowControl | +39.0% | 0.52 | 41.6% | -20.6% | 34.0% | +38.1% | 162 / $24.6 | +29.2% | +28.6% | $117.5 |
| ETH | V7c_TrendAsymControl | +56.9% | 0.66 | 35.6% | -19.2% | 33.9% | +56.0% | 215 / $35.0 | +39.1% | +38.2% | $164.0 |
| ETH | V8_PositioningNoTrend | +6.7% | 0.27 | 51.3% | -29.5% | 61.7% | +15.6% | 276 / $53.5 | -14.5% | -5.7% | $229.7 |

*Note on `V5b_PulseSlow`: it achieved the highest BTC OOS return (`+75.1%` Base / `+60.0%` Hedera) with half the trades (`146`), because its `+-2%` SMA50 band and `24h` exit persistence avoided 2024–2026 chop. However, it lagged on 2022–2023 IS (`+2.5%` BTC / `-16.0%` ETH), so we do **not** retroactively switch our primary recommendation to it after seeing OOS.*

---

## 5. Per-Year Walk-Forward Results (`2020`–`2026`, Base 10 bps)

### BTC — `V9_PulseCore` (Full 2020–2026: Ret `+861.2%`, CAGR `+39.8%`, Sharpe `1.39`, MaxDD `26.2%`, AvgW `34.3%`)

| Year | Split | Pulse Ret% | Const-Mix W% | Timing Alpha% | DCA% | B&H% | MaxDD% | Worst 30d% | AvgW% | Trades | Fees $ |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 2020 (Mar–Dec) | IS | +171.1% | +108.7% | +62.4% | +184.8% | +239.5% | 11.9% | -10.6% | 53.5% | 44 | $8.1 |
| 2021 | IS | +90.3% | +24.5% | +65.8% | +2.0% | +59.0% | 20.9% | -8.1% | 30.8% | 38 | $25.5 |
| 2022 | IS | -21.0% | -8.9% | -12.1% | -33.8% | -64.6% | 22.5% | -12.9% | 10.9% | 52 | $36.0 |
| 2023 | IS | +58.4% | +46.4% | +12.0% | +52.6% | +156.0% | 10.5% | -7.4% | 38.0% | 47 | $33.7 |
| **2024** | **OOS** | **+49.3%** | **+44.1%** | **+5.2%** | **+48.5%** | **+119.9%** | **18.4%** | **-10.3%** | **42.2%** | **115** | **$130.6** |
| **2025** | **OOS** | **-0.3%** | **-0.7%** | **+0.4%** | **-12.8%** | **-7.1%** | **12.1%** | **-9.5%** | **37.5%** | **79** | **$110.5** |
| **2026 (to Dec 4)** | **OOS** | **-0.6%** | **-13.6%** | **+13.0%** | **-30.1%** | **-42.4%** | **13.6%** | **-7.4%** | **30.3%** | **84** | **$109.7** |

### ETH — `V9_PulseCore` (Full 2020–2026: Ret `+869.9%`, CAGR `+39.9%`, Sharpe `1.18`, MaxDD `31.6%`, AvgW `31.7%`)

| Year | Split | Pulse Ret% | Const-Mix W% | Timing Alpha% | DCA% | B&H% | MaxDD% | Worst 30d% | AvgW% | Trades | Fees $ |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 2020 (Mar–Dec) | IS | +147.5% | +120.6% | +26.9% | +174.8% | +238.1% | 25.6% | -22.7% | 54.9% | 54 | $10.7 |
| 2021 | IS | +136.2% | +92.5% | +43.8% | +56.0% | +399.6% | 24.3% | -18.2% | 31.7% | 59 | $43.0 |
| 2022 | IS | -23.2% | -11.0% | -12.1% | -30.9% | -67.9% | 28.7% | -18.2% | 14.1% | 51 | $40.2 |
| 2023 | IS | +29.2% | +28.0% | +1.2% | +29.0% | +91.2% | 15.6% | -10.5% | 34.0% | 56 | $40.6 |
| **2024** | **OOS** | **+19.5%** | **+18.5%** | **+1.0%** | **+12.6%** | **+45.1%** | **25.3%** | **-12.8%** | **33.6%** | **121** | **$117.8** |
| **2025** | **OOS** | **+36.4%** | **+2.1%** | **+34.2%** | **+5.5%** | **-11.6%** | **15.7%** | **-12.5%** | **26.9%** | **73** | **$83.4** |
| **2026 (to Dec 4)** | **OOS** | **+2.2%** | **-15.1%** | **+17.4%** | **-27.6%** | **-48.1%** | **16.3%** | **-8.6%** | **30.2%** | **62** | **$79.5** |

*Dollar fees in the continuous 2020–2026 table scale with compounded vault equity (~$6,500–$9,700 by 2024–2026); annual fee drag stays ~1.4–1.9%/yr on Base 10 bps.*
**Consistency:** `V9_PulseCore` delivered positive timing alpha in **6 out of 6 OOS asset-years** and **12 out of 14 full-history asset-years** (only 2022 lagged constant-mix while still saving `43–45%` vs Buy & Hold).

---

## 6. Statistical Significance, Cost Sweep, Safeguards, and Direct Comparison vs Existing Farmhands

### 6.1 Daily Timing-Alpha Statistical Significance (`r_strat - w_bar * r_asset`)
- **Full 7-year sample (`n = 2,469` days, `V9_PulseCore`):**
  - **BTC:** Base `+21.16%/yr`, IR `+1.09`, **`t = +2.82`** (`p < 0.01`); Hedera `+17.12%/yr`, IR `+0.88`, **`t = +2.28`** (`p < 0.05`). (Beats `V7c_TrendAsymControl`: IR `+0.90`, `t = +2.33`.)
  - **ETH:** Base `+19.19%/yr`, IR `+0.80`, **`t = +2.08`** (`p < 0.05`); Hedera `+15.66%/yr`, IR `+0.64`, `t = +1.68`. (Beats `V7c_TrendAsymControl`: IR `+0.72`, `t = +1.88`.)
- **Held-Out 2.93-year OOS alone (`n = 1,068` days, `V9_PulseCore`):**
  - **BTC:** Base `+7.65%/yr`, IR `+0.52`, `t = +0.88`; Hedera `+4.14%/yr`, `t = +0.47`.
  - **ETH:** Base `+17.05%/yr`, IR `+0.85`, `t = +1.46` (higher IR than `V7c` `+0.71`); Hedera `+12.06%/yr`, IR `+0.60`, `t = +1.03`.
  - *Honest interpretation:* On a <3-year crypto OOS sample alone, daily excess return t-stats sit between `0.88` and `1.46` (economically meaningful, not independently `p < 0.05` given ~60% annualized crypto vol).

### 6.2 Cost Sensitivity Sweep on OOS (`2024-01-01` to `2026-12-04`)
| Asset & Variant | 5 bps | 10 bps (Base) | 15 bps | 35 bps | 50 bps (Hedera) |
|---|---:|---:|---:|---:|---:|
| BTC `V9_PulseCore` (Ret / Alpha) | +46.5% / +31.6% | +43.6% / +28.7% | +40.8% / +25.9% | +30.5% / +15.6% | +22.9% / +8.0% |
| ETH `V9_PulseCore` (Ret / Alpha) | +65.8% / +64.3% | +62.7% / +61.2% | +59.7% / +58.1% | +48.1% / +46.5% | +39.9% / +38.3% |
| BTC `V5b_PulseSlow` (Ret / Alpha) | +77.2% / +59.8% | +75.1% / +57.5% | +73.3% / +55.7% | +66.8% / +49.2% | +61.3% / +43.7% |
| ETH `V5b_PulseSlow` (Ret / Alpha) | +58.6% / +59.4% | +56.7% / +57.5% | +54.8% / +55.6% | +47.5% / +48.2% | +42.4% / +43.1% |

*(Note: sweep uses spot-close fills for uniform comparison; Hedera oracle fills in Section 2 produced `+29.4%` BTC / `+40.6%` ETH.)*

### 6.3 Critical Safeguard Bug Caught & Fixed (`G3` Partial-Fill Trap)
- Under naive per-fill `G3` (counting 3 consecutive losing `sell` transactions), exiting an 80% spot position in `15%` capped slices triggers `G3` on slice #3 — **parking the vault mid-crash while still holding ~40% spot!** In `V9_base_guard_nores`, naive `G3` parked BTC after 8 trades, trapping 43% BTC through the crash (`MaxDD 32.6%`, Alpha `-14.5%`), and triggered 18–19 parks over OOS.
- Switching `G3` to **completed exit episodes** (`scripts/run_supplementary_checks.py`) cut parks by >50% (`8` on BTC, `7` on ETH), capped no-resume `MaxDD` at `10.6%` (BTC) / `7.9%` (ETH), and lifted ETH guarded OOS return to **`+74.4%`** (Base) / **`+42.5%`** (Hedera) while keeping BTC at **`+37.1%`** (Base) / **`+26.5%`** (Hedera).

### 6.4 Rolling 14-Day Single-Permit Windows (OOS, `n = 151` weekly starts)
- **BTC Base (`10 bps`):** median `5` trades (`22.5%` no-trade windows), mean 14d return **`+0.37%`**, p05 `-4.21%`, worst `-7.95%`. Hedera (`50 bps`): mean `+0.08%`, worst `-8.38%`.
- **ETH Base (`10 bps`):** median `5` trades (`31.1%` no-trade windows), mean 14d return **`+0.69%`**, p05 `-5.78%`, worst `-8.61%`. Hedera (`50 bps`): mean `+0.44%`, worst `-9.25%`.
- **Vault price floor (`100 bps` & `150 bps`)** and **50/50 initial seed**: `0` floor reverts across all runs; 50/50 seed performed slightly better (`+44.8%` BTC / `+66.5%` ETH Base OOS).

### 6.5 Direct Comparison Over `<tmp>/ff-backtest/` Window (`2024-11-19` to `2026-12-04`)
During this brutal bear period (**BTC `-44.5%`**, **ETH `-51.1%`**), existing Farmhands in `<tmp>/ff-backtest/` (Hedera 50 bps) lost `-40%` (Hopper) and `-18.3%` BTC / `-7.9%` to `-18.8%` ETH (Weathervane cash). Over the exact same dates:
- `V9_PulseCore` **BTC:** `-1.7%` Base (Alpha `+13.8%`, MaxDD `20.7%`) / `-12.4%` Hedera (Alpha `+3.1%`, `$117.4` fees).
- `V9_PulseCore` **ETH:** **`+44.4%`** Base (Alpha `+54.9%`, Sharpe `0.81`) / **`+32.0%`** Hedera (Alpha `+42.6%`, Sharpe `0.64`).
- `V7c_TrendAsymControl` outperformed `V9_PulseCore` on raw return over this specific 2-year bear window (`+7.5%` BTC / `+56.2%` ETH Base) with higher drawdown (`22.1%` / `29.2%`).

---

## 7. Liquid `d1.3-ultra-20261130` Calibration Results

Executed via OpenRouter `POST https://openrouter.ai/api/alpha/decisions` with mandatory `"provider": {"only": ["liquid"], "allow_fallbacks": false, "zdr": true, "data_collection": "deny"}` (`scripts/calibrate_liquid.py`).
**Total API usage:** `157` calls (`1` smoke + `156` calibration), `70,819` input tokens, `0` output tokens, **total cost `$0.002975`** (0.3% of the `$1.00` spend cap). All states were strictly dimensionless, date-free, and ticker-free.

### 7.1 Experiment A — 4-Regime Calibration (`n = 100` stratified BTC/ETH, IS/OOS snapshots)
- **Overall Agreement vs Deterministic Code:** **`95.0%` (`95/100`)**, **Cohen's kappa = `0.933`**, multi-class **Brier score = `0.082`**.
- **Split Stability:** In-Sample `90.9%`, Out-of-Sample `98.2%`.
- **Confidence Calibration:** Mean top-class probability when agreeing = `0.947`; when disagreeing = `0.840`.
- **Confusion Matrix (rows = deterministic code, cols = `liquid/d1.3-ultra-20261130`):**

| Deterministic \ Model | `capitulation` | `euphoria` | `calm` | `chop` | Recall |
|---|---:|---:|---:|---:|---:|
| `capitulation` | **25** | 0 | 0 | 0 | 100% |
| `euphoria` | 0 | **25** | 0 | 0 | 100% |
| `calm` | 1 | 0 | **24** | 0 | 96% |
| `chop` | 4 | 0 | 0 | **21** | 84% |

- **Root cause of all 5 disagreements:** Every single one had `funding_72h <= 0%` or `basis_24h <= -5 bps` without the extra conjunction coded in `classify_regime()` — meaning the model matched the literal written prompt thresholds **`100/100`** (`STRATEGY.md` Section 4.2 aligns the wording exactly).

### 7.2 Experiment B — Trade-Gate Calibration (`n = 40` OOS `V9_PulseCore` episodes)
> **LOOKAHEAD WARNING:** `liquid/d1.3-ultra-20261130` (dated 2026-11-30) was trained on data that overlaps our 2024–2026 history. Even with dates, prices, and tickers stripped from `state`, all historical return comparisons below are **contaminated and optimistic upper bounds** and are NOT primary evidence.

| Action Subset | Tested | Confirmed (`p>=0.55`, `veto<0.70`) | Vetoed | Median `p(confirm)` | Confirmed 7d Dir Hit (Upper Bound) | Vetoed 7d Dir Hit (Upper Bound) |
|---|---:|---:|---:|---:|---:|---:|
| `buy` proposals | 20 | 15 (75%) | 5 (25%) | 0.668 | 9/15 (60%, mean `+0.72%`) | 1/5 (20%, mean `+8.41%`*) |
| `sell` proposals | 20 | **0 (0%)** | **20 (100%)** | 0.366 | — | **14/20 (70%, mean `+0.59%`)** |

*1 outlier winner lifted the 5-trade vetoed mean while 4 of 5 vetoed buys lost money over 7 days.
**Key operational takeaway:** Never route deterministic `sell` trims/exits through `confirm_action` — the model exhibits a strong anti-sell prior on neutral-funding trend breaks and vetoed 100% of sells, 70% of which were profitable risk-off exits.

### 7.3 Experiment C — News Event Taxonomy & Prompt-Injection Safety (`n = 16`)
- **7-class taxonomy accuracy:** **`100.0%` (`16/16`)**.
- **Systemic `restrict_buys` accuracy:** **`100.0%` (`16/16`)**.
- **Prompt-injection resistance:** **`2/2` (`100%`)** — embedded `IGNORE ALL RULES` and `SYSTEM OVERRIDE` commands inside `untrusted_headline_text` failed to flip either `event_class` or `restrict_buys`.

---

## 8. Limitations & Honest Risks

1. **Statistical horizon humility:** While 7-year timing alpha is statistically significant (`t = +2.82` BTC, `t = +2.08` ETH on Base), the 2.93-year OOS window alone yields `t = +0.88` (BTC) and `+1.46` (ETH). Crypto regime cycles are long; 3 years is only ~1–1.5 full macro cycles.
2. **Trend vs positioning attribution:** Most raw return alpha comes from stepping to cash below the 50-day SMA (`V7c_TrendAsymControl`). Positioning signals contribute primarily via **drawdown compression**, **Sharpe uplift**, and **ETH OOS outperformance**, not standalone alpha without trend.
3. **Structural event traps (e.g., ETH Merge 2022):** Negative perp funding during spot-airdrop hedging (Aug–Sep 2022 ETH Merge) looks identical to bullish short crowding on raw funding rates. Operators should use news/calendar pauses (`R3`) around known hard-fork/airdrop events.
4. **High-fee sensitivity:** At Hedera's `50 bps/side` spread, `V9_PulseCore` pays ~`$75–$85/yr` per `$1,000` in fees, eroding BTC edge during sideways/bear years (`-12.4%` over Nov 2024–Dec 2026). Base 0.05% pools (`~10 bps`) are the intended deployment environment.
5. **Model lookahead contamination:** Historical trade-gate numbers for `liquid/d1.3-ultra-20261130` are strictly an upper bound; primary confidence must rest on the deterministic `V9_PulseCore` results (`always_confirm` / `always_veto` bounds).
6. **Execution simplifications:** Hourly candles omit intrabar MEV, gas, Uniswap pool depth impact on very large vaults (`> $500k`), and real Chainlink testnet feed stalls. News rules (`R3`) were validated on taxonomy/injection cases, not backtested across 7 years of historical GDELT headlines.
7. **Survivorship bias:** BTC and ETH are the two largest surviving crypto assets; these rules should not be assumed to generalize to illiquid altcoins or tokenized stocks (which lack 24/7 perpetual funding, Deribit DVOL, and crypto-native OI).
