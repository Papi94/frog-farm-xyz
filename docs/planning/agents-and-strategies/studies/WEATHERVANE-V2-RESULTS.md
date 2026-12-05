# Weathervane v2 Strategy Study: Results and Recommendation

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.

## 1. Recommendation

**Replace Weathervane v1.1 with Candidate V2-B (`RegimeSwitch`, a 50-day trend switch with a 3% hysteresis buffer, 60% risk-on target, 0% risk-off cash target, and v2.1 safeguards).**

Do **not** keep v1.1, and do **not** add a hard perpetual-funding or DVOL veto to the deterministic rules.

### Why V2-B wins (honest summary of the evidence)

1. **Out-of-sample timing edge on both assets and both venues.** Frozen before seeing any 2022–2026 data, V2-B turned $250 into **$383.17 (+53.3%) on BTC** and **$334.68 (+33.9%) on ETH** on Base Uniswap 0.05% (10 bps/side) across 2022–2026, a period where BTC gained only +10.4% and ETH fell -58.5%. Its timing edge against holding the exact same average exposure was **+35.3 percentage points on BTC** and **+36.2 percentage points on ETH**. On the harsh 50 bps Hedera test market, V2-B was the **only** candidate that beat same-average-exposure, simple DCA, buy-and-hold, v1.1, and cash on both BTC (+40.9%, +22.9% timing edge) and ETH (+17.8%, +20.2% timing edge).
2. **Fixes v1.1's exact failure mode on the 2024–2026 bear window.** Re-run over Nov 2024 – Dec 2026 (BTC -44.1%, ETH -50.7%) with fixed $25/$150 permits, v1.1 lost -$46.39 to -$31.70 on BTC (Base) and -$36.07 to -$16.98 on ETH. V2-B finished nearly flat on BTC (**-$1.38 / -0.6% on Base, -$9.94 / -4.0% on Hedera**) and gained **+$126.70 (+50.7% on Base, +41.2% on Hedera) on ETH**, with **zero safeguard parks** on Base.
3. **Nothing beat simple.** V2-B uses four round-number parameters (50-day moving average, 3% flip buffer, 60% risk-on share, 10% rebalance band), switches regime about 9 times per year, sits completely quiet in roughly 4 out of every 5 weeks in steady state (78–81% zero-trade weeks), and relies solely on daily candles plus Chainlink rounds so the exact same logic transfers cleanly to BTC, ETH, and tokenized US stocks.
4. **Honest trade-off vs Candidate V2-A (`TrendVol`) and choppy markets.** V2-A (dual 30/90-day trend + 25% volatility target) delivered smaller drawdowns on ETH (26.4% vs 33.8% OOS) and higher in-sample BTC Sharpe (1.79 vs 1.54), making it a credible runner-up if minimum drawdown on volatile altcoins were the only goal. However, V2-A lost decisively to V2-B on OOS BTC (+36.4% vs +53.3% on Base; +16.7% with -0.4% timing edge vs +40.9% with +22.9% edge on Hedera) because volatility rebalancing added turnover without adding OOS return. Candidate V2-C (`UptrendDip`, pullback mean reversion inside uptrends) churned twice as much (~500 trades per 5 years) and tripped the flip-guard 30–39 times per 5-year period.
5. **Crypto-only overlays did not help out-of-sample.** Adding a Hyperliquid funding crowding veto (>= +30% annualized) slightly hurt V2-B on both BTC and ETH across May 2023 – Dec 2026. Adding a Deribit DVOL storm filter (> 1.5x 90-day median) had zero effect on V2-B across Apr 2021 – Dec 2026. Keeping them out of the hard rules makes the strategy both stronger and natively compatible with tokenized US stocks.

### Headline Out-of-Sample Table (2022-01-01 to 2026-12-04, frozen parameters, $250 starting cash)

Benchmarks on the same period:
- **BTC 100% Buy & Hold:** +10.4% (Base) / +9.9% (Hedera), max drawdown ~77%. **BTC $250 Equal DCA:** +20.5% ($301.35 Base) / +20.1% ($300.18 Hedera). **Cash (and model always vetoes):** 0.0% ($250.00).
- **ETH 100% Buy & Hold:** -58.5% (Base) / -58.7% (Hedera), max drawdown ~80%. **ETH $250 Equal DCA:** -28.1% ($179.69 Base) / -28.4% ($178.94 Hedera). **Cash (and model always vetoes):** 0.0% ($250.00).

| Asset | Venue | Strategy | End $ | Return | CAGR | Sharpe | Max DD | Worst 30d | Avg Exp | Const-Exp | Timing Edge | vs DCA | Trades | Fees $ | Parks |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| BTC | Base 0.05% (10 bps) | **V2-B RegimeSwitch (Rec.)** | **$383.17** | **+53.3%** | **+9.1%** | **0.54** | **25.8%** | **-14.1%** | 30.6% | +18.0% | **+35.3%** | **+32.7%** | 265 | $8.15 | G1:2, G6:2 |
| BTC | Base 0.05% (10 bps) | V2-A TrendVol | $341.05 | +36.4% | +6.5% | 0.44 | 28.2% | -19.3% | 28.9% | +17.3% | +19.1% | +15.9% | 297 | $9.19 | G1:1, G3:1, G6:2 |
| BTC | Base 0.05% (10 bps) | V2-C UptrendDip | $355.28 | +42.1% | +7.4% | 0.53 | 21.9% | -10.6% | 24.4% | +15.2% | +26.9% | +21.6% | 507 | $14.55 | G1:1, G3:33 |
| BTC | Base 0.05% (10 bps) | v1.1 (almanac only) | $320.07 | +28.0% | +5.1% | 0.35 | 30.6% | -15.1% | 38.6% | +20.8% | +7.2% | +7.5% | 98 | $1.14 | G1:9, G2:28, G3:3 |
| BTC | Base 0.05% (10 bps) | v1.1 (model agrees) | $307.40 | +23.0% | +4.3% | 0.30 | 33.5% | -18.2% | 41.9% | +21.7% | +1.3% | +2.4% | 496 | $6.04 | G1:7, G2:36, G3:23 |
| BTC | Base 0.05% (10 bps) | Model always vetoes / Cash | $250.00 | 0.0% | 0.0% | 0.00 | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | -20.5% | 0 | $0.00 | - |
| BTC | Hedera (50 bps) | **V2-B RegimeSwitch (Rec.)** | **$352.28** | **+40.9%** | **+7.2%** | **0.44** | 32.4% | **-15.0%** | 31.1% | +18.0% | **+22.9%** | **+20.8%** | 262 | $39.22 | G1:2, G6:3 |
| BTC | Hedera (50 bps) | V2-A TrendVol | $291.77 | +16.7% | +3.2% | 0.26 | 28.9% | -19.5% | 28.8% | +17.1% | -0.4% | -3.4% | 295 | $42.28 | G1:1, G3:1, G6:2 |
| BTC | Hedera (50 bps) | V2-C UptrendDip | $283.21 | +13.3% | +2.6% | 0.24 | 24.7% | -11.0% | 24.3% | +15.1% | -1.8% | -6.8% | 492 | $63.95 | G1:1, G3:33 |
| BTC | Hedera (50 bps) | v1.1 (almanac only) | $309.59 | +23.8% | +4.4% | 0.32 | 30.9% | -15.1% | 38.4% | +20.6% | +3.3% | +3.8% | 96 | $5.49 | G1:10, G2:27, G3:3 |
| BTC | Hedera (50 bps) | v1.1 (model agrees) | $283.63 | +13.4% | +2.6% | 0.23 | 35.3% | -18.4% | 42.0% | +21.5% | -8.1% | -6.6% | 484 | $28.05 | G1:7, G2:36, G3:25 |
| ETH | Base 0.05% (10 bps) | **V2-B RegimeSwitch (Rec.)** | **$334.68** | **+33.9%** | **+6.1%** | 0.36 | 33.8% | -19.4% | 28.7% | -2.3% | **+36.2%** | **+62.0%** | 274 | $7.01 | G1:2, G6:3 |
| ETH | Base 0.05% (10 bps) | V2-A TrendVol | $340.25 | +36.1% | +6.5% | **0.44** | **26.4%** | **-11.0%** | 20.7% | +0.1% | +36.0% | +64.2% | 257 | $6.96 | G1:1 |
| ETH | Base 0.05% (10 bps) | V2-C UptrendDip | $357.38 | +43.0% | +7.5% | 0.45 | 27.4% | -14.7% | 22.9% | -0.4% | +43.4% | +71.1% | 457 | $13.38 | G3:30, G6:1 |
| ETH | Base 0.05% (10 bps) | v1.1 (almanac only) | $266.15 | +6.5% | +1.3% | 0.18 | 35.0% | -19.7% | 38.9% | -7.4% | +13.8% | +34.6% | 140 | $1.45 | G1:8, G2:70, G3:4 |
| ETH | Base 0.05% (10 bps) | v1.1 (model agrees) | $243.55 | -2.6% | -0.5% | 0.12 | 40.0% | -23.9% | 41.6% | -9.0% | +6.4% | +25.6% | 565 | $6.15 | G1:9, G2:70, G3:26 |
| ETH | Hedera (50 bps) | **V2-B RegimeSwitch (Rec.)** | **$294.50** | **+17.8%** | **+3.4%** | 0.26 | 34.9% | -20.1% | 28.6% | -2.4% | **+20.2%** | **+46.2%** | 265 | $32.48 | G1:2, G6:3 |
| ETH | Hedera (50 bps) | V2-A TrendVol | $301.67 | +20.7% | +3.9% | **0.30** | **28.2%** | **-11.7%** | 20.7% | +0.1% | +20.6% | +49.1% | 250 | $32.03 | G1:1 |
| ETH | Hedera (50 bps) | V2-C UptrendDip | $281.08 | +12.4% | +2.4% | 0.22 | 32.5% | -15.3% | 22.6% | -0.4% | +12.8% | +40.9% | 450 | $57.49 | G1:1, G3:30 |
| ETH | Hedera (50 bps) | v1.1 (almanac only) | $263.09 | +5.2% | +1.0% | 0.17 | 35.6% | -19.7% | 39.0% | -7.6% | +12.8% | +33.7% | 139 | $7.22 | G1:8, G2:70, G3:4 |
| ETH | Hedera (50 bps) | v1.1 (model agrees) | $221.28 | -11.5% | -2.5% | 0.06 | 39.5% | -24.0% | 41.4% | -9.0% | -2.5% | +16.9% | 547 | $28.84 | G1:7, G2:73, G3:29 |

*Notes: `Const-Exp` is a daily constant-exposure portfolio holding the strategy's exact time-averaged asset weight (`Avg Exp`) after entry fees. `Timing Edge` = `Return - Const-Exp`. `vs DCA` = `Return - $250 Equal DCA`. All strategies obey the exact on-chain permit constraints (`max 2 trades per 6h`, `10%` per-trade cap, `60%` weekly budget, `7-day` expiry, `150 bps` vault floor). Full metrics including static buy-and-hold same average exposure and matched-spend DCA ROIC are in `results/phase_oos.json`.*

---

## 2. What the Owner Sees on the Weathervane v2 Card

Plain-language copy with no parentheses and no em dashes:

> **Weathervane**
>
> **What it does:** Weathervane watches the 50-day price trend. When the daily close rises more than 3 percent above the 50-day average, it builds up to a 60 percent position and keeps the rest in stablecoins. When the daily close falls more than 3 percent below the 50-day average, it sells back to 100 percent stablecoins until the trend recovers. Before every trade, a risk model checks current market facts and recent news headlines and can hold the trade back.
>
> **How often it trades:** Most weeks it does nothing. In historical testing, roughly 4 out of 5 weeks had zero trades. When a trend changes, it steps in or out over about a day in capped chunks, averaging roughly 9 trend shifts per year.
>
> **Risks:** Weathervane can lose money. In choppy sideways markets, false breakouts can cause repeated small losses and lag simply holding the asset. During sharp crashes, the 50-day trend exits with a delay, so the vault will still absorb part of the drop before reaching cash. Past historical results do not guarantee future performance.

---

## 3. Empirical Research Foundation

Before inspecting any new price history, we reviewed peer-reviewed finance research and long-running practitioner studies relevant to low-turnover, spot-only crypto and equity strategies:

1. **Time-Series Momentum / Trend Following (strongest cross-asset OOS evidence):**
   - **Moskowitz, Ooi, and Pedersen (2012),** *"Time Series Momentum," Journal of Financial Economics*, 104(2), 228–250. Established persistent 1-to-12-month trend continuation across equity indices, currencies, commodities, and bonds.
   - **Hurst, Ooi, and Pedersen (2017),** *"A Century of Evidence on Trend-Following Investing," Journal of Portfolio Management*, 44(1), 15–29. Confirmed positive trend-following performance across every decade since 1880, with primary value coming from convexity during prolonged drawdowns.
   - **Faber (2007),** *"A Quantitative Approach to Tactical Asset Allocation," Journal of Wealth Management*, 9(4), 69–79. Demonstrated that a simple long/cash moving-average switch cuts tail risk and maximum drawdown across asset classes while trading rarely.
   - **Liu and Tsyvinski (2021),** *"Risks and Returns of Cryptocurrency," Review of Financial Studies*, 34(6), 2689–2727. Documented that time-series momentum and attention cycles are the dominant return predictors in BTC and ETH, whereas traditional macro factors have weak explanatory power.
   - **Detzel, Liu, Strauss, Zhou, and Zhu (2021),** *"Learning and Predictability via Technical Analysis: Evidence from Bitcoin and Stocks with Hard-to-Value Fundamentals," Financial Management*, 50(1), 107–137. Directly relevant to Weathervane's roadmap: price-to-moving-average ratios predict returns out-of-sample on **both** Bitcoin and hard-to-value US equities, improving Sharpe ratios and cutting crash losses.
   - **Practitioner caution (Man Institute / Man AHL; RFS crypto momentum replications):** Fast trend horizons suffer severe whipsaws and trading costs in crypto; slower horizons (weeks to a few months) with hysteresis bands survive real fees much better.

2. **Volatility Targeting / Volatility-Managed Sizing (mixed OOS evidence):**
   - **Moreira and Muir (2017),** *"Volatility-Managed Portfolios," Journal of Finance*, 72(4), 1611–1644, and **Baltas and Kosowski (2013/2020)** showed inverse-volatility scaling stabilizes risk budgets across assets of differing volatility.
   - **Cederburg, O'Doherty, Wang, and Yan (2020),** *"Does Portfolio Timing Based on Volatility Signals Outperform Buy and Hold?" Journal of Financial Economics*, 138(1), 95–117. Crucial caveat: pure volatility timing fails to systematically beat unmanaged benchmarks out-of-sample once real-time estimation and trading costs are enforced. Our own OOS results directly echoed this: V2-A cut ETH drawdowns but did not beat simple V2-B on BTC once execution costs were applied.

3. **Perpetual Funding Rates / Crypto Carry:**
   - **Schmeling, Schrimpf, and Todorov (2026),** *"Crypto Carry," Management Science* (earlier BIS Working Paper 2023), and **Ackerer, Hugonnier, and Jermann,** *"Perpetual Futures Pricing," Mathematical Finance*. High crypto carry reflects levered retail long demand and limits to arbitrage. Critically, pure carry requires **shorting perpetuals against long spot**, which a spot-only vault cannot do; moreover, high positive funding frequently coincides with strong spot momentum phases, making naive high-funding sell/veto rules prone to exiting bull trends too early.

4. **On-Chain Stablecoin Liquidity:**
   - Academic VAR studies and BIS analyses find stablecoin supply expansion correlates more with volatility/tail stress and short-horizon liquidity bursts than reliable medium-term directional alpha, and stablecoin supply does not apply to individual tokenized US stocks.

---

## 4. Data and Verified Public APIs

Every data source was verified live against its official public keyless API (`scripts/verify_apis.py`) before fetching (`scripts/fetch_data.py`):

| Source | Verified Keyless Endpoint | Coverage Fetched | Quality Check |
|---|---|---|---|
| **Coinbase Exchange** (candles) | `GET https://api.exchange.coinbase.com/products/{BTC-USD,ETH-USD}/candles` (`granularity=3600`, `86400`; max 300/req, 10 RPS) | 2016-06-01 to 2026-12-04 (92,118 hourly & 3,839 daily bars per asset) | **0 missing hours**, **0.0000 bps** max difference across all 17,880 overlapping hours vs `<tmp>/ff-backtest/` |
| **Coinbase Advanced Trade** (candles) | `GET https://api.coinbase.com/api/v3/brokerage/market/products/{id}/candles` (30 RPS) | Verified `200 OK` live schema | Redundant keyless fallback |
| **Coinbase Exchange** (ticker) | `GET https://api.exchange.coinbase.com/products/{id}/ticker` | Verified `200 OK` live schema | Real-time spot reference `REF` |
| **Chainlink Price Feeds** | `AggregatorV3Interface.latestRoundData()` + Base L2 Sequencer Uptime Feed (`0xBCF85224fc0756B9Fa45aA7892530B47e10b6433`) | Simulated via 0.5% / 24h stepped oracle (exact v1.1 convention) | Verified against Chainlink docs |
| **Hyperliquid Info API** | `POST https://api.hyperliquid.xyz/info` (`metaAndAssetCtxs`, `fundingHistory`) | 2023-05-12 to 2026-12-04 (30,684 hourly funding records each for BTC & ETH) | Used for funding overlay ablation & optional crypto model context |
| **Deribit Public API** | `GET https://www.deribit.com/api/v2/public/get_volatility_index_data` | 2021-03-24 to 2026-12-04 (2,082 daily DVOL bars each for BTC & ETH) | Used for DVOL storm filter ablation |
| **DefiLlama Stablecoins** | `GET https://stablecoins.llama.fi/stablecoincharts/all` | 2017-11-29 to 2026-12-04 (3,293 daily records) | Verified live; not required by V2-B |

---

## 5. Candidates Tested and Discipline Protocol

### Strict Split Discipline
- **Warm-up:** `2016-06-01` to `2016-12-31` (214 days, so all moving averages and volatility windows are warm on day 1).
- **In-Sample Design Period (IS):** `2017-01-01` to `2021-12-31` (5 full years: 2017 mania, 2018 -73%/-82% crash, 2019 chop/rally, 2020 COVID shock + bull, 2021 double-top).
- **Out-of-Sample Test Period (OOS):** `2022-01-01` to `2026-12-04` (nearly 5 years: 2022 Luna/FTX bear, 2023–2024 recovery/bull, 2025 choppy peak, 2026 -41%/-48% crash).
- **Disclosure:** The prompt and `<tmp>/ff-backtest/RESULTS.md` already summarized v1.1's Nov 2024 – Dec 2026 performance before we began. No candidate v2 strategy or parameter was run on any 2022–2026 data until every parameter was locked in `scripts/backtest_v2.py`.

### The Three Frozen Candidates (zero parameter tuning)
1. **V2-A (`TrendVol`):** Dual-horizon trend (`MA30` and `MA90`, each ±2% hysteresis, score in `{-100, 0, +100}`) scaled by inverse 30-day realized volatility (`target_vol = 25%` annualized, capped at `80%` share; half size on `score = 0`; `0%` cash on `score = -100`; `10%` rebalance deadband).
2. **V2-B (`RegimeSwitch`):** Single-horizon trend switch (`MA50` with ±3% hysteresis, score in `{-100, +100}`): `60%` asset share when Risk-On (10% drift deadband -> 50%–70% hold zone), `0%` cash when Risk-Off.
3. **V2-C (`UptrendDip`):** Macro trend gate (`MA60` ±2% hysteresis; `0%` cash when down) + volatility-scaled mean reversion inside uptrends (`MA14` ± `0.5 / 1.0 * sigma7`: `70%` on pullbacks, `50%` core, `30%` on stretched rallies), plus optional Hyperliquid funding crowding overlay.

### Complete Log of Every Variant Tried (including the one IS architectural fix)
Only **one** architectural revision was made during the IS phase before freezing for OOS, and **both** versions are reported in full:
- **`v2.0` guards (`*_v20guards`):** Initial safeguard draft where `G2` (-4% 24h loss) parked the agent after 2 trips in 7 days and `G6` parked at -6% trailing 30-day realized loss. On IS (`2017–2021`), `G2` parked V2-B **32 times on BTC and 43 times on ETH** right at the start of crashes, blocking Risk-Off sells and inflating V2-B's BTC drawdown to 58.3%.
- **`v2.1` guards (`gfix=True`, final):** `G2` pauses **new buys** for 24h only and **never blocks protective Risk-Off sells or parks the agent**; `G6` raised to -10% trailing 30-day realized loss so a single routine 60%-position trend exit does not false-park. On IS, this cut V2-B parks from 45 to 7 on BTC and from 52 to 3–5 on ETH, improved IS BTC return from +1,092% to +1,236%, and cut BTC max drawdown from 57.2% to 49.9%.
- **Signal parameters changed after IS:** **None.** Every moving average length, buffer, target share, vol target, and deadband remained untouched from pre-data specification.

---

## 6. Complete Evidence Tables

### 6.1 In-Sample Design Period (2017-01-01 to 2021-12-31, all variants tried)

Benchmarks: BTC 100% B&H `+4,669.9%`, BTC $250 DCA `+777.1%` (Base) / `+774.1%` (Hedera). ETH 100% B&H `+44,449.8%`, ETH $250 DCA `+2,913.8%` (Base) / `+2,904.3%` (Hedera).

| Asset | Venue | Variant | Return | CAGR | Sharpe | Max DD | Worst 30d | Avg Exp | Timing Edge | vs DCA | Trades | Fees $ | Parks |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| BTC | Base 0.05% | **V2-B RegimeSwitch (v2.1)** | **+1,235.6%** | **+67.9%** | 1.54 | 49.9% | -24.6% | 35.5% | **+744.6%** | **+458.5%** | 263 | $28.18 | G1:1, G6:4 |
| BTC | Base 0.05% | V2-B (v2.0 guards) | +1,092.2% | +64.1% | 1.44 | 57.2% | -30.4% | 37.5% | +546.8% | +315.1% | 253 | $26.59 | G1:1, G2:32, G6:12 |
| BTC | Base 0.05% | V2-A TrendVol (v2.1) | +612.5% | +48.1% | **1.79** | **24.1%** | **-12.8%** | 22.8% | +382.3% | -164.6% | 230 | $17.30 | G3:1 |
| BTC | Base 0.05% | V2-A (v2.0 guards) | +617.7% | +48.3% | 1.79 | 24.1% | -13.4% | 23.0% | +384.8% | -159.4% | 226 | $17.10 | G2:5, G6:1 |
| BTC | Base 0.05% | V2-C UptrendDip (v2.1) | +523.6% | +44.2% | 1.41 | 39.8% | -31.4% | 27.5% | +211.6% | -253.5% | 554 | $42.35 | G1:2, G3:39, G6:1 |
| BTC | Base 0.05% | V2-C (v2.0 guards) | +407.4% | +38.4% | 1.26 | 45.6% | -24.7% | 28.1% | +83.3% | -369.7% | 531 | $35.99 | G2:19, G3:30, G6:8 |
| BTC | Base 0.05% | v1.1 (almanac only) | +681.8% | +50.8% | 1.41 | 47.4% | -24.1% | 39.2% | +87.0% | -95.4% | 212 | $6.77 | G1:13, G2:67, G3:2 |
| BTC | Base 0.05% | v1.1 (model agrees) | +491.1% | +42.6% | 1.24 | 48.0% | -28.9% | 40.8% | -152.5% | -286.1% | 852 | $22.88 | G1:8, G2:76, G3:26 |
| BTC | Hedera 50bp | **V2-B RegimeSwitch (v2.1)** | **+1,260.6%** | **+68.5%** | 1.55 | 51.6% | -25.1% | 36.0% | **+757.1%** | **+486.5%** | 256 | $147.29 | G1:3, G6:4 |
| BTC | Hedera 50bp | V2-A TrendVol (v2.1) | +536.3% | +44.8% | **1.70** | **26.8%** | **-13.2%** | 22.8% | +307.1% | -237.8% | 225 | $79.01 | G3:1 |
| BTC | Hedera 50bp | V2-C UptrendDip (v2.1) | +360.2% | +35.7% | 1.21 | 42.4% | -31.7% | 27.3% | +51.4% | -413.9% | 569 | $182.57 | G1:3, G3:38, G6:2 |
| BTC | Hedera 50bp | v1.1 (almanac / agree) | +655.8% / +421.4% | +49.8% / +39.1% | 1.39 / 1.16 | 47.6% / 48.4% | -24.2% / -28.8% | 39.1% / 40.6% | +64.5% / -214.8% | -118% / -353% | 208 / 827 | $32 / $104 | 82 / 112 parks |
| ETH | Base 0.05% | **V2-B RegimeSwitch (v2.1)** | **+12,248.2%** | **+161.9%** | **1.50** | 54.5% | -25.2% | 37.5% | **+9,635.6%** | **+9,334.4%** | 275 | $234.66 | G6:3 |
| ETH | Base 0.05% | V2-A TrendVol (v2.1) | +1,372.2% | +71.2% | 1.25 | 45.0% | **-21.2%** | 18.0% | +897.6% | -1,541.7% | 168 | $20.81 | **none** |
| ETH | Base 0.05% | V2-C UptrendDip (v2.1) | +1,576.7% | +75.7% | 1.26 | **43.0%** | -40.1% | 29.0% | +240.3% | -1,337.1% | 570 | $95.68 | G1:8, G3:32, G6:7 |
| ETH | Base 0.05% | v1.1 (almanac / agree) | +3,589% / +1,488% | +106% / +74% | 1.31 / 1.23 | 60.5% / 65.4% | -26.9% / -28.9% | 40.1% / 39.5% | +414% / -1,543% | +676% / -1,426% | 267 / 1,043 | $25 / $45 | 117 / 135 parks |

### 6.2 Out-of-Sample All Variants Including v2.0 Guards Comparison (2022–2026)

For full transparency, here are the `v2.0` guard variants on OOS alongside the frozen `v2.1` variants from Section 1 (showing that the safeguard fix was **not** overfit to OOS—`v2.0` guards had nearly identical or slightly higher raw return on OOS due to 1–11 extra G2 parks, while `v2.1` cut BTC max drawdown on Base from 30.4% to 25.8% and eliminated all G2 crash-freeze parks):

| Asset | Venue | Variant | Return | Sharpe | Max DD | Timing Edge | Trades | Fees $ | Parks |
|---|---|---|---:|---:|---:|---:|---:|---:|---|
| BTC | Base 0.05% | V2-B (v2.1 guards) | +53.3% | 0.54 | **25.8%** | +35.3% | 265 | $8.15 | G1:2, G6:2 |
| BTC | Base 0.05% | V2-B (v2.0 guards) | +57.5% | 0.55 | 30.4% | +39.1% | 264 | $8.36 | G1:3, G2:1, G6:6 |
| BTC | Base 0.05% | V2-A (v2.1 guards) | +36.4% | 0.44 | 28.2% | +19.1% | 297 | $9.19 | G1:1, G3:1, G6:2 |
| BTC | Base 0.05% | V2-A (v2.0 guards) | +32.3% | 0.40 | 28.2% | +14.8% | 295 | $9.08 | G1:1, G3:1, G6:5 |
| BTC | Base 0.05% | V2-C (v2.1 guards) | +42.1% | 0.53 | 21.9% | +26.9% | 507 | $14.55 | G1:1, G3:33 |
| BTC | Base 0.05% | V2-C (v2.0 guards) | +42.6% | 0.54 | 22.1% | +27.4% | 507 | $14.58 | G1:1, G3:33, G6:2 |
| ETH | Base 0.05% | V2-B (v2.1 guards) | +33.9% | 0.36 | 33.8% | +36.2% | 274 | $7.01 | G1:2, G6:3 |
| ETH | Base 0.05% | V2-B (v2.0 guards) | +37.0% | 0.37 | 32.2% | +39.6% | 275 | $6.99 | G1:2, G2:10, G6:6 |

### 6.3 Original v1.1 Window Comparison (2024-11-19 to 2026-12-04, fixed $25/$150 permits)

Direct comparison on the exact 2-year bear window from `<tmp>/ff-backtest/RESULTS.md` (BTC -44.1%, ETH -50.7%). Note: because our dataset has 2016–2024 warm-up history, v1.1 starts trading on day 1 here rather than after 32 days of warm-up as in the original single-file run (`v1_1_almanac` BTC Hedera book result -$47.43 vs -$45.82 originally).

| Asset | Venue | Strategy | End $ | Book $ | Return | Max DD | Worst 30d | Avg Exp | Const-Exp | Timing Edge | vs DCA | Trades | Fees $ | Parks |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| BTC | Base 0.05% | **V2-B RegimeSwitch** | **$248.62** | **-$1.38** | **-0.6%** | 20.0% | -13.8% | 29.8% | -12.3% | **+11.7%** | **+38.5%** | 117 | $2.79 | **none** |
| BTC | Base 0.05% | V2-A TrendVol | $221.78 | -$28.22 | -11.3% | 22.7% | -9.8% | 30.7% | -12.7% | +1.4% | +27.8% | 132 | $3.22 | G1:1 |
| BTC | Base 0.05% | V2-C UptrendDip | $290.94 | +$40.94 | +16.4% | 16.7% | -7.6% | 25.3% | -10.3% | +26.7% | +55.5% | 214 | $5.24 | G3:15 |
| BTC | Base 0.05% | v1.1 (almanac only) | $203.61 | -$46.39 | -18.6% | 27.2% | -15.2% | 39.1% | -16.4% | -2.2% | +20.5% | 30 | $0.29 | G1:2, G2:12 |
| BTC | Base 0.05% | v1.1 (model agrees) | $218.30 | -$31.70 | -12.7% | 26.1% | -15.1% | 41.0% | -17.2% | +4.5% | +26.4% | 173 | $1.70 | G1:3, G2:12, G3:10 |
| BTC | Hedera 50bp | **V2-B RegimeSwitch** | **$240.06** | **-$9.94** | **-4.0%** | 22.7% | -14.6% | 30.1% | -12.5% | **+8.5%** | **+35.4%** | 115 | $13.72 | G1:1 |
| BTC | Hedera 50bp | V2-A TrendVol | $211.84 | -$38.16 | -15.3% | 25.1% | -10.4% | 31.0% | -12.9% | -2.4% | +24.1% | 128 | $15.54 | G6:1 |
| BTC | Hedera 50bp | v1.1 (almanac / agree) | $202.57 / $210.01 | -$47.43 / -$39.99 | -19.0% / -16.0% | 27.4% / 28.0% | -15.2% / -16.0% | 39.1% / 41.4% | -16.5% / -17.5% | -2.5% / +1.5% | +20.4% / +23.3% | 30 / 165 | $1.46 / $8.10 | 14 / 28 parks |
| ETH | Base 0.05% | **V2-B RegimeSwitch** | **$376.70** | **+$126.70** | **+50.7%** | 27.8% | -16.5% | 27.2% | -9.3% | **+60.0%** | **+88.3%** | 122 | $2.88 | **none** |
| ETH | Base 0.05% | V2-A TrendVol | $312.89 | +$62.89 | +25.2% | 19.9% | -8.6% | 18.9% | -5.9% | +31.1% | +62.8% | 97 | $2.31 | **none** |
| ETH | Base 0.05% | V2-C UptrendDip | $316.43 | +$66.43 | +26.6% | 17.8% | -11.4% | 22.6% | -7.4% | +33.9% | +64.2% | 175 | $4.27 | G3:9 |
| ETH | Base 0.05% | v1.1 (almanac / agree) | $233.02 / $213.93 | -$16.98 / -$36.07 | -6.8% / -14.4% | 33.2% / 40.0% | -16.7% / -25.4% | 37.4% / 41.3% | -14.2% / -16.2% | +7.4% / +1.8% | +30.8% / +23.2% | 44 / 243 | $0.42 / $2.44 | 37 / 49 parks |
| ETH | Hedera 50bp | **V2-B RegimeSwitch** | **$352.93** | **+$102.93** | **+41.2%** | 29.4% | -17.1% | 27.2% | -9.4% | **+50.6%** | **+79.0%** | 115 | $13.55 | G1:1, G6:1 |
| ETH | Hedera 50bp | v1.1 (almanac / agree) | $231.42 / $205.80 | -$18.58 / -$44.20 | -7.4% / -17.7% | 33.4% / 40.6% | -16.7% / -25.6% | 37.4% / 41.3% | -14.3% / -16.3% | +6.8% / -1.4% | +30.4% / +20.1% | 44 / 244 | $2.10 / $12.32 | 37 / 48 parks |

*Note on V2-C on this window: V2-C outperformed on BTC during 2025's sideways top because range trimming happened to match 2025's chop, but it tripped the `G3` flip-guard 15 times in 2 years, burned $26.13 in Hedera fees, and finished last among v2 candidates over both full 5-year IS and 5-year Hedera OOS.*

### 6.4 Per-Year Results Across All 10 Years (2017–2026, Base 0.05%)

Years 2017–2021 are sliced continuously from the IS run; years 2022–2026 are sliced continuously from the frozen OOS run (`Timing Edge` is each year's return minus holding that year's average exposure).

#### BTC Per-Year (Base 0.05%)

| Year | Phase | BTC Move | V2-B Return (Edge / DD / Trd) | V2-A Return (Edge / DD / Trd) | V2-C Return (Edge / DD / Trd) | v1.1 Almanac (Edge / DD) | v1.1 Agree (Edge / DD) |
|---|---|---:|---|---|---|---|---|
| 2017 | IS | +1,330.8% | +269.7% (-62.3% / 26.7% / 56) | +135.6% (-12.3% / 16.3% / 53) | +178.7% (-47.9% / 23.9% / 158) | +261.4% (+22.5% / 20.4%) | +206.5% (-6.5% / 20.9%) |
| 2018 | IS | -72.8% | -29.7% (-16.5% / 40.1% / 55) | **-17.9%** (-12.0% / 20.7% / 42) | -27.2% (-16.7% / 36.3% / 75) | -35.1% (-4.6% / 42.9%) | -36.9% (-2.8% / 45.1%) |
| 2019 | IS | +94.2% | +34.2% (+2.8% / 37.1% / 62) | **+62.0%** (+41.5% / 13.2% / 38) | +35.0% (+12.1% / 21.9% / 87) | +46.1% (+6.6% / 28.1%) | +35.0% (-7.1% / 25.8%) |
| 2020 | IS | +304.2% | **+129.4%** (+35.1% / 14.2% / 45) | +89.1% (+17.1% / 10.3% / 58) | +71.2% (+7.0% / 10.3% / 112) | +84.4% (-5.8% / 23.7%) | +86.5% (-9.9% / 29.1%) |
| 2021 | IS | +59.8% | **+69.0%** (+39.1% / 20.1% / 45) | +20.6% (+2.5% / 12.6% / 39) | +34.6% (+9.6% / 18.5% / 122) | +24.8% (-5.8% / 25.3%) | +22.1% (-9.7% / 27.8%) |
| 2022 | **OOS** | -64.5% | -24.2% (-13.4% / 25.7% / 54) | -25.4% (-17.8% / 28.2% / 49) | **-19.9%** (-11.5% / 21.9% / 79) | -28.2% (-0.1% / 30.6%) | -29.0% (+1.6% / 33.5%) |
| 2023 | **OOS** | +154.8% | **+48.3%** (-4.0% / 9.4% / 36) | +39.4% (-8.7% / 16.1% / 60) | +33.2% (-7.2% / 9.4% / 100) | +48.3% (-0.6% / 11.0%) | +51.4% (-3.3% / 11.1%) |
| 2024 | **OOS** | +121.0% | +38.0% (-3.1% / 21.4% / 66) | **+49.2%** (+12.8% / 15.5% / 59) | +18.0% (-13.5% / 19.2% / 132) | +44.4% (+2.9% / 13.0%) | +38.3% (-6.7% / 18.7%) |
| 2025 | **OOS** | -7.2% | -2.1% (-2.0% / 10.0% / 60) | -7.4% (-7.0% / 18.4% / 81) | **+4.1%** (+4.2% / 10.2% / 102) | -1.3% (-0.7% / 13.8%) | -3.8% (-3.0% / 16.5%) |
| 2026* | **OOS** | -41.0% | **+1.0%** (+15.5% / 13.8% / 49) | -5.3% (+6.9% / 9.3% / 48) | +7.9% (+19.4% / 9.5% / 94) | -15.9% (+0.8% / 19.0%) | -14.3% (+3.8% / 20.0%) |

#### ETH Per-Year (Base 0.05%)

| Year | Phase | ETH Move | V2-B Return (Edge / DD / Trd) | V2-A Return (Edge / DD / Trd) | V2-C Return (Edge / DD / Trd) | v1.1 Almanac (Edge / DD) | v1.1 Agree (Edge / DD) |
|---|---|---:|---|---|---|---|---|
| 2017 | IS | +8,863.4% | **+1,322.4%** (-19.3% / 54.5% / 61) | +281.0% (+21.1% / 45.0% / 50) | +351.6% (-408.4% / 43.0% / 124) | +862.8% (-122.8% / 51.8%) | +478.9% (-332.8% / 39.7%) |
| 2018 | IS | -82.2% | **+2.5%** (+16.3% / 33.1% / 50) | -1.3% (+3.9% / 16.6% / 23) | -4.5% (+7.2% / 32.1% / 54) | -34.9% (+0.7% / 60.5%) | -45.9% (-6.9% / 65.4%) |
| 2019 | IS | -2.3% | -2.7% (-10.9% / 39.7% / 56) | **+23.4%** (+18.5% / 16.0% / 37) | -3.6% (-10.9% / 32.5% / 114) | +4.2% (-4.5% / 33.5%) | +0.3% (-8.4% / 32.8%) |
| 2020 | IS | +475.2% | **+203.4%** (+34.4% / 21.7% / 35) | +85.4% (+1.3% / 17.8% / 33) | +104.1% (-7.4% / 22.4% / 143) | +150.3% (+13.3% / 27.7%) | +140.6% (+7.6% / 26.5%) |
| 2021 | IS | +398.8% | **+186.9%** (+54.7% / 29.9% / 73) | +71.3% (+18.1% / 14.2% / 25) | +98.5% (-0.8% / 35.2% / 135) | +126.0% (-8.1% / 35.1%) | +110.2% (-14.8% / 31.7%) |
| 2022 | **OOS** | -67.8% | -26.6% (-13.4% / 33.8% / 61) | -11.4% (-4.4% / 14.9% / 35) | **-6.5%** (+3.8% / 17.0% / 74) | -25.1% (+2.2% / 31.6%) | -25.8% (+4.2% / 36.1%) |
| 2023 | **OOS** | +91.2% | **+32.8%** (-2.8% / 16.7% / 45) | +20.8% (-8.6% / 16.3% / 70) | +27.6% (+1.4% / 11.4% / 98) | +33.4% (-1.1% / 12.4%) | +41.2% (+4.8% / 11.9%) |
| 2024 | **OOS** | +45.6% | -0.7% (-18.4% / 32.2% / 86) | +6.4% (-6.7% / 26.4% / 65) | -3.3% (-18.6% / 27.4% / 128) | +19.2% (-3.3% / 22.7%) | +7.2% (-15.7% / 27.1%) |
| 2025 | **OOS** | -11.2% | **+24.4%** (+22.2% / 20.6% / 45) | +11.3% (+9.5% / 13.6% / 41) | +14.8% (+12.8% / 15.2% / 72) | +10.4% (+8.2% / 25.3%) | +4.9% (+3.1% / 28.1%) |
| 2026* | **OOS** | -47.9% | **+10.8%** (+26.0% / 16.4% / 37) | +7.0% (+17.4% / 10.5% / 46) | +7.6% (+19.1% / 9.0% / 85) | -19.1% (+0.7% / 26.3%) | -17.2% (+4.1% / 28.6%) |

*\*2026 runs through 2026-12-04 06:00 UTC.*

**Full 10-Year Continuous (2017–2026, Base 0.05% / Hedera 50 bps):**
- **BTC V2-B:** `+2,026.8%` (`+36.1%` CAGR, Sharpe `1.15`, Timing Edge `+1,487.4%`, 549 trades, 9 parks) on Base; `+1,821.3%` (`+34.7%` CAGR, Sharpe `1.12`) on Hedera. Compare V2-A: `+917.0%` Base (`+26.3%` CAGR, Sharpe `1.23`, MaxDD `31.8%`) / `+686.7%` Hedera. Compare v1.1 agree: `+606.4%` Base / `+475.6%` Hedera (negative timing edge `-212.6%` / `-343.7%`, 188–190 parks).
- **ETH V2-B:** `+16,968.8%` (`+67.8%` CAGR, Sharpe `1.09`, Timing Edge `+15,138.1%`) on Base; `+14,750.0%` on Hedera. Compare V2-A: `+1,898.5%` Base / `+1,559.0%` Hedera (0 parks!). Compare v1.1 agree: `+1,486.8%` Base / `+1,200.4%` Hedera (negative timing edge `-1,443%` / `-1,717%`).

### 6.5 Rolling Window Behavior and Honest Convexity Check (Base 0.05%)

Multi-year compounding hides what a user experiences over shorter horizons. Here are monthly-start rolling 365-day windows and daily-start rolling 7-day single-permit windows:

| Horizon / Period | Asset | Strategy | Windows | Med Ret | Min Ret | Max Ret | Med Edge | Beat Const-Exp | Beat DCA | Med DD | Med Sharpe |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Rolling 365d (Full 10y) | BTC | **V2-B RegimeSwitch** | 109 | **+23.1%** | -37.1% | +316.0% | **+5.1%** | **63.3%** | **52.3%** | 19.4% | 0.96 |
| Rolling 365d (Full 10y) | BTC | V2-A TrendVol | 109 | +22.4% | **-26.0%** | +134.8% | +3.0% | 57.8% | 48.6% | **15.0%** | **1.20** |
| Rolling 365d (Full 10y) | BTC | v1.1 (almanac / agree) | 109 | +20.7% / +21.8% | -40.4% / -39.1% | +258% / +204% | -0.5% / -3.0% | 45.9% / 25.7% | 46.8% / 45.9% | 23.5% / 26.6% | 1.13 / 0.84 |
| Rolling 365d (Full 10y) | ETH | **V2-B RegimeSwitch** | 109 | +18.0% | -26.6% | +1,560.3% | +7.7% | 62.4% | **55.0%** | 29.4% | 0.71 |
| Rolling 365d (Full 10y) | ETH | V2-A TrendVol | 109 | **+18.2%** | **-17.9%** | +288.7% | **+7.9%** | **70.6%** | 48.6% | **15.3%** | **0.92** |
| Rolling 365d (Full 10y) | ETH | v1.1 (almanac / agree) | 109 | +16.3% / +12.7% | -45.9% / -60.4% | +859% / +560% | +1.2% / -2.7% | 56.0% / 33.9% | 51.4% / 43.1% | 30.0% / 32.0% | 0.68 / 0.53 |
| Rolling 365d (OOS 22–26) | BTC | **V2-B RegimeSwitch** | 48 | +13.4% | -24.2% | +64.7% | -0.1% | 50.0% | 39.6% | 16.3% | 0.70 |
| Rolling 365d (OOS 22–26) | BTC | V2-A TrendVol | 48 | +10.4% | -25.4% | +62.8% | -4.3% | 43.8% | 33.3% | 15.9% | 0.61 |
| Rolling 365d (OOS 22–26) | BTC | v1.1 (almanac / agree) | 48 | +17.8% / +15.5% | -28.2% / -29.0% | +52.4% / +51.1% | +0.1% / -2.6% | 50.0% / 27.1% | 35.4% / 27.1% | 13.6% / 18.7% | 0.90 / 0.79 |
| Rolling 365d (OOS 22–26) | ETH | **V2-B RegimeSwitch** | 48 | +9.5% | -26.6% | +47.6% | -1.4% | 41.7% | 45.8% | 23.1% | 0.50 |
| Rolling 365d (OOS 22–26) | ETH | V2-A TrendVol | 48 | +7.2% | **-18.2%** | +33.6% | +1.9% | 56.2% | 43.8% | **15.5%** | 0.49 |

**Why is OOS 5-year timing edge +35% while OOS 1-year median timing edge is ~0%?** That is textbook trend-following convexity (positive skew). In choppy, non-trending 12-month stretches (such as 2024's mid-year range and 2025's sideways chop), a 50-day switch trails a steady allocation by a few percent due to false starts. In large sustained crashes (2018, 2022, 2026) and major breakouts, stepping completely to cash produces +15% to +60% outperformance that dominates multi-year wealth.

**Steady-State Weekly Activity (V2-B, OOS 2022–2026, 255 weekly permits after setup week):**
- **BTC:** 78.4% of weeks have **0 trades**; mean **1.04 trades/week**; during the 21.6% of weeks with a trend switch or drift rebalance, average 4.8 fills (max 12).
- **ETH:** 80.8% of weeks have **0 trades**; mean **1.07 trades/week**; during active weeks (19.2%), average 5.6 fills (max 12).
- **Fresh 7-day single-permit starts (n = 1,792 daily starts, Base):** 41.0% (BTC) / 44.6% (ETH) do zero trades because the market starts Risk-Off; parked in only **0.1% (BTC) / 0.8% (ETH)** of weeks (vs 3.1% / 10.8% for v1.1).

### 6.6 Overlay Ablations: Hyperliquid Funding and Deribit DVOL

| Overlay & Period | Asset (Base 0.05%) | Strategy | Overlay OFF (Ret / Shrp / Edge) | Overlay ON (Ret / Shrp / Edge) | Delta | Verdict |
|---|---|---|---|---|---|---|
| **Hyperliquid funding >= +30% ann. buy-veto** (2023-05 to 2026-12) | BTC | V2-B RegimeSwitch | +74.2% / 0.90 / +39.3% | +72.0% / 0.88 / +36.9% | -2.2% | Slightly hurt (keep out of hard rules) |
| Hyperliquid funding >= +30% (2023-05 to 2026-12) | BTC | V2-A TrendVol | +60.6% / 0.83 / +25.8% | +62.1% / 0.86 / +27.8% | +1.5% | Noise (-0.2% on Hedera) |
| Hyperliquid funding >= +30% (2023-05 to 2026-12) | BTC | V2-C UptrendDip | +54.3% / 0.87 / +26.6% | +62.1% / 0.96 / +34.3% | +7.8% | Helped BTC, but failed on ETH below |
| Hyperliquid funding >= +30% (2023-05 to 2026-12) | ETH | V2-B RegimeSwitch | +61.4% / 0.66 / +50.9% | +59.6% / 0.65 / +49.2% | -1.8% | Slightly hurt |
| Hyperliquid funding >= +30% (2023-05 to 2026-12) | ETH | V2-A TrendVol | +35.4% / 0.56 / +26.4% | +33.5% / 0.54 / +24.5% | -1.9% | Slightly hurt |
| Hyperliquid funding >= +30% (2023-05 to 2026-12) | ETH | V2-C UptrendDip | +36.8% / 0.55 / +27.5% | +29.1% / 0.48 / +20.0% | -7.7% | Hurt badly (-17.4% on Hedera) |
| **Deribit DVOL > 1.5x 90d med storm veto** (2021-04 to 2026-12) | BTC | V2-B RegimeSwitch | +49.6% / 0.44 / +34.7% | +49.6% / 0.44 / +34.7% | 0.0% | Redundant with 24h RV storm rule |
| Deribit DVOL > 1.5x 90d med (2021-04 to 2026-12) | ETH | V2-B RegimeSwitch | +119.0% / 0.61 / +88.9% | +119.0% / 0.61 / +88.9% | 0.0% | Redundant with 24h RV storm rule |
| Deribit DVOL > 1.5x 90d med (2021-04 to 2026-12) | BTC / ETH | V2-A TrendVol | +30.3% / +76.6% | +30.3% / +76.3% | 0.0% / -0.3% | No benefit |

### 6.7 Execution Cost Sensitivity and No-Resume Sensitivity (OOS 2022–2026)

| Cost per Side | BTC V2-B (Ret / Edge / Fees) | BTC V2-A (Ret / Edge / Fees) | BTC v1.1 Alm (Ret / Edge / Fees) | ETH V2-B (Ret / Edge / Fees) | ETH V2-A (Ret / Edge / Fees) |
|---|---|---|---|---|---|
| **5 bps** (Base low impact) | +62.3% / +44.0% / $4.24 | +38.6% / +21.4% / $4.64 | +28.3% / +7.4% / $0.57 | +34.8% / +37.1% / $3.54 | +38.0% / +37.9% / $3.51 |
| **10 bps** (Base 0.05% modeled) | +53.3% / +35.3% / $8.15 | +36.4% / +19.1% / $9.19 | +28.0% / +7.2% / $1.14 | +33.9% / +36.2% / $7.01 | +36.1% / +36.0% / $6.96 |
| **15 bps** (Base higher impact) | +58.9% / +40.8% / $12.63 | +33.9% / +16.7% / $13.66 | +27.8% / +7.0% / $1.71 | +28.2% / +30.6% / $10.28 | +34.3% / +34.2% / $10.38 |
| **50 bps** (Hedera test market) | +40.9% / +22.9% / $39.22 | +16.7% / -0.4% / $42.28 | +23.8% / +3.3% / $5.49 | +17.8% / +20.2% / $32.48 | +20.7% / +20.6% / $32.03 |

*Small non-monotonic jump on BTC V2-B between 10 bps (+53.3%) and 15 bps (+58.9%) is path dependence from whether one marginal G6 safeguard park fires in 2022.*

**No-Resume Sensitivity (`resume=False`, parked permanently on first park):**
When starting right at the January 2022 bear-market top (`2022-01-01`), every strategy hit one `G1`, `G3`, or `G6` park during early 2022's violent false breakouts (`2022-03-06` for BTC V2-B, `2022-03-05` for ETH V2-B). If the owner **never** re-approves a parked agent while it holds the asset, trading stops permanently and the vault becomes a passive holder (BTC V2-B `+6.2%`, 49.2% MaxDD; ETH V2-B `-11.8%`; BTC V2-A `0.0%`; ETH V2-A `-6.4%`). **Operational takeaway:** When Weathervane parks while holding the risky asset, the UI must clearly alert the owner that parking freezes all trades including future Risk-Off sells, so the owner should decide whether to resume, manually exit to stablecoins, or keep holding.

---

## 7. Honest Limitations and Risks

1. **Decision model (`d1.3-ultra`) and news are not backtested.** All v2 numbers use the upper bound (`model_agrees` on every deterministic proposal). The lower bound (`model_never` = always veto) produces 0 trades and 0.0% return (identical to cash). Live Phase C performance will sit between those bounds only if `d1.3-ultra` avoids systematically vetoing good trend entries or delaying Risk-Off exits. In `STRATEGY.md`, Risk-Off exit confirmation thresholds are deliberately kept clean and news can only hold back entries/exits during verified acute anomalies.
2. **No tokenized US stock history was backtested.** BTC and ETH are 24/7 crypto assets with high volatility (50–90% annualized) and survivorship bias. Applying V2-B to ~10 tokenized US stocks (20–45% annualized volatility, NYSE hours, earnings gaps, stock splits, Chainlink equity feed heartbeats) is supported by Detzel et al. (2021) and Faber (2007), but **must be backtested on actual split-adjusted equity + Chainlink equity feed data before live equity launch**, using 50 **trading days** (not 50 calendar days) and verifying whether a 2% vs 3% buffer is preferable on lower-volatility names.
3. **Whipsaw risk in prolonged choppy bear markets.** In 2022, V2-B still lost -24.2% on BTC and -26.6% on ETH because bear-market rallies briefly crossed +3% above MA50 before failing. A 50-day trend switch cuts tail risk compared to buy-and-hold (-65%/-68%), but it does not eliminate bear-market losses.
4. **Oracle and hourly execution emulation.** The stepped Chainlink oracle (0.5% deviation or 24h heartbeat) is emulated from Coinbase hourly closes, not actual historical on-chain Chainlink rounds. Intra-hour spikes, MEV, pool depth shifts during liquidations, gas costs, and failed transactions are not modeled (`floor_reverts` was 0 in all runs because the emulated oracle stays within 50 bps of spot).
5. **Prior knowledge of Nov 2024 – Dec 2026 v1.1 summary.** Although all candidate parameters were fixed from academic priors before fetching 2016–2026 data and tested cleanly on 2017–2021 before touching 2022–2026, knowing in advance that BTC fell 44% in 2024–2026 naturally motivated strategies capable of stepping to 0% cash. The 2017–2021 in-sample period (which rose +4,670% on BTC and +44,450% on ETH) served as an asymmetric check against cash-biased designs.
6. **Parking-while-holding operational hazard.** Because vault parking halts all trades without liquidating, an owner who ignores a park notification during a bull-to-bear transition will remain exposed. Safeguards `G1` and `G6` are calibrated wide enough (-12% total / -10% trailing 30d realized) to fire rarely (~0.8–1.0 times per year), and `G2` never parks, but owner notification UX remains critical.

---

## 8. Reproducibility

All code, raw data, and full JSON artifacts live in `<tmp>/ff-weathervane-v2/`:
- `scripts/verify_apis.py` — live endpoint schema verification.
- `scripts/fetch_data.py` — reproducible fetcher for Coinbase, Hyperliquid, Deribit, and DefiLlama.
- `scripts/backtest_v2.py` — frozen backtest engine (`--phase v1check`, `--phase is`, `--phase oos`, `--phase overlays`).
- `scripts/eval_diagnostics.py` — regime flip counts, full 10-year runs, rolling 365-day & 7-day windows, and 5/10/15/50 bps cost sensitivity.
- `data/*.csv` — 2016–2026 historical datasets.
- `results/*.json` — complete machine-readable outputs (`phase_is.json`, `phase_oos.json`, `phase_overlays.json`, `diagnostics.json`).
