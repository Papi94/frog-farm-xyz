# Blue Chip v2 (Tokenized US Stocks on Base) — Backtest Results & Evidence

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.
>
> **Superseded: Blue Chip, the mainnet stock trader, was removed; hosted Farmhands are testnet-only.**

**Date:** 2026-12-04  
**Workspace:** `<tmp>/ff-strat-stocks/`  
**Engine:** Python 3.14 standard library only (`python3 -I`). Every number below comes directly from saved artifacts (`base_onchain_verified.json`, `base_pool_fees_verified.json`, `is_results.json`, `oos_and_full_results.json`, `deep_dive_results.json`, `decision_model_eval.json`, `decision_model_edge_eval.json`).

---

## 1. Executive Recommendation

**Recommendation: Ship "Blue Chip v2" on Base as a low-turnover, monthly stock-level Cross-Sectional Momentum + Volatility-Targeted Farmhand across the 10 verified Chainlink-backed Coinbase B20 equities (`NVDA, GOOGL, AMZN, META, AAPL, MSFT, TSLA, AMD, ORCL, NFLX`), routing swaps through Aerodrome Slipstream rather than Uniswap v3.**

Be completely clear-eyed about what the evidence does — and does not — support:

1. **Where a real out-of-sample edge exists (Base, 10 bps/side):**
   - Pre-registered **`V2_xsmom_top4_vol15`** (top 4 stocks by 12-1 month momentum, inverse-20d-vol sized to 15% target portfolio vol, monthly rebalance, no binary market switch) ranked **#1 in Sharpe on In-Sample (2015–2021: 1.66)** and **held up untouched on held-out Out-of-Sample (2022–2026: +12.81% CAGR, 0.78 Sharpe, 18.3% MaxDD)** — beating its **Same Average Exposure ("Timing Test")** benchmark in **CAGR (+1.60%), Sharpe (+0.06), and MaxDD (-9.1%)** on `BASE_10`, AND beating Same Average Exposure OOS on two independent counterfactual universes (`DIVERSIFIED_10`: +1.53% CAGR, +0.07 Sharpe; `SECTORS_8`: +0.39% CAGR, +0.02 Sharpe).
   - Pre-registered **`V1a_tsmom_vol15`** (stock-level time-series momentum `Close > SMA200` and `Ret120 > 0`, 15% vol target) and **`V4b_filter_stock200_ew`** (per-stock `Close > SMA200`, 10% slot each) also beat Same Average Exposure OOS (`+2.89%` CAGR / `1.01` Sharpe / `15.2%` MaxDD, and `+0.99%` CAGR / `0.81` Sharpe / `22.4%` MaxDD, respectively), cutting MaxDD to **one-third to one-half of Equal-Weight Buy & Hold (46.3%)**.
   - **Post-OOS diagnostic refinement (clearly labelled — NOT uncontaminated OOS):** Adding per-stock `Close > SMA200` + positive 12-1m momentum + a 2-day pre-earnings no-new-buy blackout to `V2` (`DIAG_xsmom_stock200_vol15`) cut 2022 bear-market loss from -15.3% to -9.1%, lifted OOS Sharpe to **0.91** (+0.18 vs Same Exp), lifted OOS Timing-Test alpha to **+4.02% CAGR**, cut OOS MaxDD to **15.6%**, and stayed positive vs Same Exp even at Hedera 50 bps (+2.57% CAGR, 0.81 Sharpe) with only **218 trades in 5 years (~44/yr)**. Because removing the binary SPY switch was motivated by inspecting OOS failures, we report `V2_xsmom_top4_vol15` as the primary uncontaminated OOS anchor and recommend forward-validating the per-stock `SMA200` gate before widening caps.

2. **Where the evidence shows NO edge (reported plainly):**
   - **Binary market-level `SPY > SMA200` switches FAILED OOS (2022–2026).** Our pre-OOS binary candidate (`BC2_Core_spy200_ew_nonew`, +46% CAGR IS) collapsed to **7.45% CAGR, 0.41 Sharpe, -5.56% below Same Average Exposure** OOS; `V4am_filter_spy200_monthly` fell to **4.98% CAGR, 45.6% MaxDD, -9.99% below Same Exp**. V-shaped whipsaws in 2022, April 2025, and 2026 punished all-in/all-out index timing. Our automated expanding Walk-Forward (which selected binary-switch variants from IS) likewise lagged Same Average Exposure (+682% vs +1,169%). **Do not use a binary index on/off switch.**
   - **Force-exiting through earnings (`V7a`), standalone PEAD (`V6a`), and standalone Quality Dips (`V5a`)** showed **no reliable net edge** on mega-cap US tech stocks after costs. Force-exiting before earnings doubled turnover and destroyed -6% to -8% CAGR IS without reducing drawdown. By contrast, a **2-day no-new-buys blackout before earnings (`V7b`)** reduced trades and event risk at near-zero return cost.
   - **Hedera test-market cost (50 bps/side) erodes active timing alpha.** At 50 bps/side, pre-registered `V2`, `V1a`, and `V4b` trail Same Average Exposure slightly in CAGR (-0.02% to -0.82%), though they still cut MaxDD by 7.8–12.6% (`V1a` keeps +0.10 Sharpe). Only low-turnover monthly `DIAG_xsmom_stock200_vol15` (+2.57%) and passive monthly rebalancing `V0` (+0.91%) stayed CAGR-positive vs Same Exp at 50 bps.
   - **Raw return vs drawdown trade-off:** In raw dollars, passive monthly Equal-Weight Rebalancing (`V0_ew_rebal_monthly`, ~16 trades/yr, $39 fees over 5 years) returned **19.71% CAGR OOS** (beating EW Buy & Hold 16.02% by +3.69%/yr via volatility-harvesting rebalancing bonus), but suffered a **44.7% MaxDD**. Blue Chip v2's true value proposition is **risk control (15–19% MaxDD instead of 45–58% with ~0.8–1.0 OOS Sharpe)**, not out-earning 100%-invested mega-cap tech in a bull run.

3. **Critical infrastructure & honesty alerts before deployment:**
   - **Aerodrome Slipstream, not Uniswap v3:** On-chain verification at Base block `65,917,462` proves 90%+ of Base tokenized-stock liquidity ($259k–$2.41M TVL, $1.6M–$46.2M 24h volume, 2.02–5.25 bps dynamic fees) lives on **Aerodrome Slipstream**, while Uniswap v3/v4 direct USDC pools hold only $0–$45k. Frog Farm's Base swap adapter must support Aerodrome Slipstream (or an aggregator routing into it).
   - **No ETFs & heavy tech concentration:** Zero US equity ETFs (`SPY`, `QQQ`, sector ETFs) currently have Chainlink Data Feeds or liquid Base pools. All 10 liquid Chainlink-backed Base equities are Tech / Comm Services / Consumer Discretionary.
   - **Survivorship / selection bias:** The 10 equities tokenized with deep liquidity on Base in late 2026 are ex-post mega-cap winners. Historical CAGRs (+22% to +52%) are inflated by listing selection and **must not** be projected forward; evaluate strategies strictly on **Same-Average-Exposure alpha, Sharpe difference, and drawdown reduction**.

---

## 2. Headline Summary Table (Held-Out OOS: 2022-01-03 to 2026-12-03, $10,000 Vault)

All simulations use strictly causal signals evaluated at Day $t$ close and filled at **Day $t+1$ open** (`adj_open`, capturing real overnight/weekend gaps), with vault permits enforced (15% per-trade cap, 40% 30-day per-asset budget, 2% deadband) and total-return split/dividend-adjusted prices matching Coinbase B20's dividend-reinvesting multiplier.

| Strategy / Benchmark | Status / Tier | Cost | Result ($) | CAGR | Sharpe | MaxDD | Worst 30d | Avg Exp | Trades | Fees ($) | vs Same Exp (CAGR / Sh / DD) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **Cash (USDC in vault)** | Benchmark | — | +$0 | 0.00% | 0.00 | 0.0% | 0.0% | 0.0% | 0 | $0 | — |
| **SPY Buy & Hold** | Benchmark | 10 bps | +$6,518 | 10.75% | 0.67 | 24.5% | -13.1% | 100.0% | 1 | $10 | — |
| **QQQ Buy & Hold** | Benchmark | 10 bps | +$7,316 | 11.82% | 0.59 | 34.8% | -16.4% | 100.0% | 1 | $10 | — |
| **BASE_10 EW Buy & Hold** | Benchmark | 10 bps | +$10,752 | 16.02% | 0.62 | 46.3% | -23.8% | 100.0% | 10 | $10 | — |
| **BASE_10 Monthly DCA** | Benchmark | 10 bps | +$9,391 | 14.43% | 0.80 | 26.1% | -21.4% | 56.9% | 600 | $10 | — |
| **V0 EW Monthly Rebal** | Pre-reg passive | 10 bps | +$14,207 | 19.71% | 0.75 | 44.7% | -21.4% | 98.4% | 82 | $39 | +0.90% / +0.02 / -0.1% |
| **V2 XSMOM Top-4 Vol15** | **Pre-reg (Primary)** | **10 bps** | **+$8,083** | **12.81%** | **0.78** | **18.3%** | **-12.0%** | **55.9%** | **283** | **$315** | **+1.60% / +0.06 / -9.1%** |
| **V1a TSMOM Vol15 (Wkly)** | Pre-reg | 10 bps | +$9,041 | 14.00% | 1.01 | 15.2% | -11.8% | 55.3% | 592 | $461 | +2.89% / +0.29 / -11.9% |
| **V4b Stock SMA200 EW** | Pre-reg | 10 bps | +$8,999 | 13.95% | 0.81 | 22.4% | -15.5% | 64.3% | 215 | $258 | +0.99% / +0.08 / -9.0% |
| **BC2_Core (SPY200 bin)** | Pre-reg (Failed) | 10 bps | +$4,242 | 7.45% | 0.41 | 27.5% | -22.3% | 64.1% | 218 | $302 | -5.56% / -0.32 / -3.8% |
| **DIAG XSMOM+Stock200 Vol15** | Post-OOS diag* | 10 bps | +$8,524 | 13.36% | 0.91 | 15.6% | -13.1% | 45.6% | 218 | $263 | +4.02% / +0.18 / -7.0% |
| **V2 XSMOM Top-4 Vol15** | Pre-reg (Hedera) | 50 bps | +$6,472 | 10.69% | 0.68 | 19.7% | -12.1% | 55.9% | 277 | $1,488 | -0.35% / -0.04 / -7.8% |
| **DIAG XSMOM+Stock200 Vol15** | Post-OOS diag* | 50 bps | +$7,302 | 11.80% | 0.81 | 15.8% | -13.2% | 45.7% | 216 | $1,264 | +2.57% / +0.09 / -6.9% |
| **Model Always Veto** | Lower bound | 10 bps | +$0 | 0.00% | 0.00 | 0.0% | 0.0% | 0.0% | 0 | $0 | — |

*\*Post-OOS diagnostic: constructed after observing OOS binary-SPY whipsaws by keeping per-stock `SMA200` + `Mom12-1 > 0` + 2-day no-new-buy earnings blackout while removing the binary SPY switch. Requires live/paper forward validation.*

---

## 3. On-Chain Base Verification (Verified with `cast`, Block `65,917,462`)

Verified on **2026-12-04 08:44 UTC** against public Base RPC `https://mainnet.base.org` using `<workspace>/tools/foundry-v1.10.1/cast` plus Chainlink's Base manifest (`reference-data-directory.vercel.app/feeds-ethereum-mainnet-base-1.json`) and Coinbase's keyless tokenized-stocks registry (`api.coinbase.com/v1/tokenized-stocks`, 478 B20 tokens).

- **Base L2 Sequencer Uptime Feed:** `0xBCF85224fc0756B9Fa45aA7892530B47e10b6433` — verified live (`answer = 0`, sequencer UP).
- **Token standard:** Coinbase B20 (native Base system precompile ERC-20s prefixed `0xb200...`, 8 decimals, backed 1:1 via ADGM SPV custody with on-chain `multiplier` reinvesting dividends net of withholding tax).
- **Chainlink equity feeds:** Exactly **19 US equities** have live Chainlink Data Feeds on Base (`us_equities_24/5`, 8 decimals, 0.5% deviation threshold, 86,400s heartbeat; 3 — `NVDA, GOOGL, TSLA` — also have experimental `24/7` feeds). Chainlink equity feeds report **Total Return Value** (underlying market price × B20 dividend multiplier).
- **Zero US equity ETFs (`SPY`, `QQQ`, sector ETFs)** exist on Chainlink Base Data Feeds or in Coinbase's B20 catalog. Third-party issuers (`Ondo`, `Backed`, `Dinari`) had **0 Base DEX pairs > $10k liquidity**.

### 3.1 Selected 10-Stock Live Base Universe (`BASE_10`)

| Ticker | B20 Token Address (Verified `cast`) | Chainlink `24/5` Proxy (Verified `cast`) | CL Price (UTC) | On-Chain Supply | Top Aerodrome Pool (Verified Fee) | Total DEX Liq | 24h Vol | Off-Hours Dev vs CL |
|---|---|---|---:|---:|---|---:|---:|---:|
| **NVDA** | `0xb20000000000000000000078ee7ce2fE4908108C` | `0x04689a41629776563E6822F76f2e57D148d28513` | $143.41 | 77,761.3 | `0xF668...C8EC` (2.18 bps) | $3,629,794 | $46,184,130 | -2.0 bps |
| **GOOGL** | `0xb2000000000000000000002D0BA3164cc74f58B7` | `0x5bF49E0ffA937CE2FfF033c739aD7C634c4D34F2` | $284.19 | 37,798.1 | `0x16c7...47C3` (2.02 bps) | $2,523,317 | $15,529,025 | +17.9 bps |
| **AMZN** | `0xb200000000000000000000d9192b6B456483C2E8` | `0x06A8E4b3aBB3B7543d8396FB2B763d22820cB295` | $253.33 | 9,939.5 | `0x532e...DDf6` (2.70 bps) | $1,584,475 | $11,962,759 | +39.1 bps |
| **META** | `0xb2000000000000000000008bC8786B856E61707C` | `0x6526aE6797A76123638b863AeE4dD27Ba4E4b27D` | $618.27 | 9,705.3 | `0xd072...DC96` (2.13 bps) | $1,469,918 | $9,851,545 | +16.7 bps |
| **AAPL** | `0xb200000000000000000000C2e324d24d7eEcd1fb` | `0x787f13dEa48Db0897CbCDD985de77809D837F988` | $346.30 | 6,261.0 | `0xF5FC...6BA6` (2.75 bps) | $714,178 | $6,295,237 | +11.3 bps |
| **MSFT** | `0xB200000000000000000000Ab99cFa739E253872B` | `0xeB10A6c9aa7E537aEd766C08c35Dae35B321b18c` | $460.11 | 2,713.8 | `0x2740...1ee7` (4.13 bps) | $469,276 | $4,730,248 | -27.1 bps |
| **TSLA** | `0xb2000000000000000000001e800a7f5189430cD0` | `0xFaf869185383a24F8cb00e27BdA6b63B9905DCb4` | $414.04 | 6,233.1 | `0x7A33...F920` (3.42 bps) | $401,596 | $5,704,388 | +3.1 bps |
| **AMD** | `0xB2000000000000000000000d8Ce462E99ee7A47B` | `0xCF5fc199F6Fd382c06268Eb68205C134E533baF1` | $462.70 | 1,133.5 | `0x138C...7642` (5.25 bps) | $325,545 | $4,833,673 | -17.0 bps |
| **ORCL** | `0xb200000000000000000000347AFbA223D7B6b63C` | `0xA38eE6B67F266FdAcAcf7555226C792c75104687` | $102.37 | 3,009.7 | `0x62B5...8eB5` (5.25 bps) | $283,289 | $3,894,932 | -5.4 bps |
| **NFLX** | `0xb20000000000000000000058B8c947e44011dFE6` | `0x47B87f45bD4b579c39384BfDEc9B22aF43946E23` | $59.62 | 8,230.1 | `0x67Ba...C756` (5.25 bps) | $270,047 | $1,620,435 | +27.3 bps |

### 3.2 Excluded Chainlink-Backed Base Equities (9 Assets)

| Ticker | Chainlink Proxy (Verified) | Total DEX Liq | Reason Excluded from `BASE_10` |
|---|---|---:|---|
| **ANT** (`ANTc`) | `0xeEDc...60dA` | $1,136,773 | Private company (Anthropic, PBC); no public exchange history or SEC 10-K/8-K filings. |
| **SPCX** (`SPCXc`) | `0x6A63...Fa68` | $1,546,747 | Private company (SpaceX); no public exchange history or SEC filings. |
| **SNDK** (`SNDKc`) | `0x388b...e2eA` | $1,116,411 | 2025 corporate spin-off; <2y trading history. |
| **CRCL** (`CRCLc`) | `0x0231...1f33` | $256,998 | 2025 IPO (Circle Internet Group); <2y history. |
| **MSTR** (`MSTRc`) | `0xB3cE...202a` | $998,605 | Leveraged BTC treasury proxy; duplicates Frog Farm's BTC Farmhands rather than equity beta. |
| **COIN** | `0x408e...8aa7` | $0 | Chainlink feed exists, but **no B20 token or DEX pool exists on Base** (a web-cited `0xb200...4529` address verified on-chain via `cast` to be an unrelated token `SYNC`). |
| **PLTR** (`PLTRc`) | `0xe4A7...0a5` | $347,649 | Sep 2020 IPO (missing 2015–2020 IS history). Eligible as an 11th live slot once backtest parity is not required. |
| **INTC** (`INTCc`) | `0xAB65...EECB` | $241,780 | Lowest liquidity of established stocks AND showed **+303.6 bps off-hours DEX depeg vs Chainlink** during live verification. |
| **NOW** (`NOWc`) | `0x5DC1...1269` | $4,347 | Illiquid ($3.6k 24h volume). |

---

## 4. Free Public Data Audit & Gap Risk Between US Markets and 24/7 Base DEXs

### 4.1 Data Source Verification & Terms
- **Stooq CSV (`stooq.com/q/d/l/`)**: Tested first; returned an anti-bot HTML challenge (`<noscript>`). Rejected without bypass; also restricted to personal non-commercial use.
- **Yahoo Finance v8 chart JSON (`query1.finance.yahoo.com/v8/finance/chart/{TK}?interval=1d&range=15y&includeAdjustedClose=true`)**: Clean keyless JSON returning 3,771 daily bars (`2011-12-05` to `2026-12-03`, 2,998 aligned trading days from `2015-01-02`) with both split-adjusted OHLC and dividend-reinvested `adjclose` (matching Coinbase B20's dividend-reinvesting multiplier). Research/backtest only; live production must use on-chain Chainlink rounds + licensed equity reference quotes.
- **SEC EDGAR (`data.sec.gov/submissions/CIK*.json`)**: Free, keyless, official US government data (with compliant generic `User-Agent` and `<= 5 req/s`). Extracted **536 Item 2.02 earnings releases** across `BASE_10` (`2015–2026`) using exact `acceptanceDateTime` UTC timestamps. Alignment validation confirmed pinpoint accuracy: mean `|open gap|` jumps from **0.7–1.5%** on day `E-1` and `E+1` to **3.7–7.8%** on exact earnings day `E` across all 10 stocks.
- **Nasdaq Trade Halts RSS (`nasdaqtrader.com/rss.aspx?feed=tradehalts`)**: Verified live XML returning 22 active/recent halts with exact typed fields (`IssueSymbol`, `Market`, `ReasonCode` e.g. `T1`, `LUDP`, `HaltDate`, `HaltTime`, `ResumptionTradeTime`).
- **Federal Reserve FOMC Calendar (`federalreserve.gov/monetarypolicy/fomccalendars.htm`)**: Verified live (166 KB HTML).
- **BLS Release Schedules (`bls.gov/schedule/news_release/cpi.htm`, `empsit.htm`)**: Returned `403 Forbidden` to non-browser clients. Production should read macro dates from a yearly signed static FOMC/BLS calendar manifest (published each autumn by Fed/BLS) plus the official keyless BLS Public API v1 (`api.bls.gov/publicAPI/v1/timeseries/data/`) for post-release confirmation.

### 4.2 Empirical Overnight, Weekend & Earnings Gap Risk (`BASE_10`, 2015–2026)

Base DEX pools trade 24/7 while US cash equities close 17.5 hours/weekday and **65.5 hours over weekends** (and Chainlink `us_equities_24/5` feeds pause completely over weekends!). Even on weekday overnight hours (`2026-12-04 08:44 UTC`), our live on-chain check caught `NVDA` -4.8% and `AMD` -5.7% below prior close AND `INTCc` depegged **+303.6 bps** from Chainlink — which would trigger vault floor reverts (150–200 bps).

| Ticker | Weekday `\|Gap\|` Med / p95 | Weekend `\|Gap\|` Med / p95 (`>=2%` rate) | Earnings `\|Gap\|` Med / p95 / Max |
|---|---:|---:|---:|
| **NVDA** | 0.75% / 3.04% | 0.84% / 3.43% (17.2%) | 4.20% / 17.32% / 26.1% |
| **GOOGL** | 0.44% / 1.86% | 0.48% / 2.28% (7.1%) | 4.54% / 10.12% / 11.8% |
| **AMZN** | 0.48% / 2.11% | 0.54% / 2.30% (6.8%) | 6.29% / 12.53% / 20.1% |
| **META** | 0.49% / 2.28% | 0.58% / 2.29% (8.2%) | 7.00% / 19.76% / 24.5% |
| **AAPL** | 0.41% / 1.87% | 0.51% / 2.43% (7.7%) | 3.39% / 8.00% / 8.8% |
| **MSFT** | 0.41% / 1.80% | 0.44% / 1.90% (4.3%) | 3.56% / 8.89% / 12.1% |
| **TSLA** | 0.78% / 3.62% | 1.12% / 4.54% (25.2%) | 4.10% / 12.11% / 17.1% |
| **AMD** | 0.90% / 3.63% | 0.99% / 4.02% (19.6%) | 5.60% / 17.41% / 21.8% |
| **ORCL** | 0.41% / 2.05% | 0.46% / 2.62% (7.6%) | 4.84% / 14.52% / 32.2% |
| **NFLX** | 0.48% / 2.24% | 0.53% / 2.16% (6.4%) | 6.82% / 18.88% / 29.7% |

**Design consequence:** Blue Chip v2 trades **strictly inside US Regular Market Hours (`09:40–15:50 ET`, NYSE calendar)**, skipping the first/last 10 minutes of opening/closing auction volatility, and enforces a hard deterministic DEX-to-Chainlink deviation rule (`R7 <= 75 bps`).

---

## 5. Complete Backtest Results — Every Variant Reported Honestly

### 5.1 Pre-Registered Variants on `BASE_10` — In-Sample (2015–2021) vs Out-of-Sample (2022–2026) at Base 10 bps

*Design discipline:* All 24 pre-registered variants used fixed round-number parameters from academic literature, evaluated first on IS (`2015-01-02` to `2021-12-31`), then run untouched on OOS (`2022-01-03` to `2026-12-03`).

| Variant | IS CAGR | IS Sh | IS DD | IS vsSameExp | OOS CAGR | OOS Sh | OOS DD | OOS W30d | OOS Exp | OOS Trd | OOS Fees | OOS vsSameExp (CAGR / Sh / DD) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| *BENCH: EW Buy & Hold* | *52.13%* | *1.52* | *40.7%* | *—* | *16.02%* | *0.62* | *46.3%* | *-23.8%* | *100.0%* | *10* | *$10* | *—* |
| *BENCH: QQQ Buy & Hold* | *22.16%* | *1.07* | *28.6%* | *—* | *11.82%* | *0.59* | *34.8%* | *-16.4%* | *100.0%* | *1* | *$10* | *—* |
| *BENCH: SPY Buy & Hold* | *14.76%* | *0.87* | *33.7%* | *—* | *10.75%* | *0.67* | *24.5%* | *-13.1%* | *100.0%* | *1* | *$10* | *—* |
| *BENCH: Monthly DCA* | *32.47%* | *1.32* | *29.8%* | *—* | *14.43%* | *0.80* | *26.1%* | *-21.4%* | *56.9%* | *600* | *$10* | *—* |
| `V0_ew_rebal_monthly` | 46.25% | 1.63 | 30.7% | +1.15% | 19.71% | 0.75 | 44.7% | -21.4% | 98.4% | 82 | $39 | +0.90% / +0.02 / -0.1% |
| `V1a_tsmom_vol15` | 26.70% | 1.56 | 20.6% | -7.39% | **14.00%** | **1.01** | **15.2%** | **-11.8%** | 55.3% | 592 | $461 | **+2.89% / +0.29 / -11.9%** |
| `V1b_tsmom_vol20` | 31.39% | 1.53 | 24.0% | -7.98% | **16.42%** | **0.95** | **19.6%** | -15.5% | 68.9% | 663 | $579 | **+2.56% / +0.22 / -13.9%** |
| **`V2_xsmom_top4_vol15`** | **30.15%** | **1.66** | **18.6%** | **+1.51%** | **12.81%** | **0.78** | **18.3%** | **-12.0%** | **55.9%** | **283** | **$315** | **+1.60% / +0.06 / -9.1%** |
| `V3a_dual_mom_spy200_vol15` | 25.93% | 1.64 | 16.1% | +1.80% | 4.50% | 0.38 | 16.9% | -11.5% | 39.9% | 241 | $250 | -3.63% / -0.34 / -3.0% |
| `V3b_dual_mom_breadth_vol15` | 27.77% | 1.65 | 16.6% | +1.75% | 7.95% | 0.62 | 14.6% | -11.5% | 39.4% | 267 | $303 | -0.09% / -0.10 / -5.1% |
| `V3c_dual_mom_spy200_vol20` | 30.86% | 1.63 | 20.3% | +3.07% | 5.11% | 0.36 | 20.9% | -14.9% | 49.8% | 259 | $309 | -4.83% / -0.35 / -3.8% |
| `V3d_dual_mom_spy200_ew` | 45.96% | 1.59 | 23.3% | +9.05% | 4.87% | 0.30 | 29.7% | -22.4% | 66.0% | 241 | $308 | -8.43% / -0.43 / -2.5% |
| `V3e_dual_mom_weekly_vol20` | 30.57% | 1.60 | 15.4% | +1.27% | 9.47% | 0.59 | 17.5% | -15.3% | 52.4% | 585 | $679 | -1.16% / -0.13 / -8.4% |
| `V3f_dual_mom_volcap25_hyst` | 37.23% | 1.49 | 34.2% | +3.09% | 10.27% | 0.54 | 23.8% | -19.8% | 58.2% | 245 | $337 | -1.66% / -0.19 / -4.8% |
| `V3g_dual_mom_volcap20_hyst` | 34.00% | 1.54 | 28.4% | +3.56% | 9.25% | 0.55 | 20.3% | -17.0% | 49.8% | 237 | $299 | -0.69% / -0.16 / -4.4% |
| `V3h_dual_mom_breadth_vc25` | 42.99% | 1.61 | 28.8% | +6.03% | 12.02% | 0.63 | 24.8% | -21.0% | 57.6% | 267 | $385 | +0.19% / -0.11 / -3.4% |
| `V4a_filter_spy200_ew` | 34.95% | 1.58 | 25.1% | -4.33% | 12.87% | 0.66 | 29.4% | -19.5% | 76.3% | 371 | $343 | -2.25% / -0.06 / -7.6% |
| `V4am_filter_spy200_monthly` | 33.93% | 1.51 | 32.6% | -4.53% | 4.98% | 0.32 | 45.6% | -22.9% | 76.0% | 170 | $126 | -9.99% / -0.40 / +8.7% |
| `V4b_filter_stock200_ew` | 35.58% | 1.57 | 27.9% | -1.26% | **13.95%** | **0.81** | **22.4%** | -15.5% | 64.3% | 215 | $258 | **+0.99% / +0.08 / -9.0%** |
| `V4c_filter_stock200_vol15` | 26.68% | 1.56 | 18.1% | -7.82% | 12.87% | 0.92 | 17.2% | -11.2% | 56.8% | 610 | $450 | +1.14% / +0.18 / -10.7% |
| `V4d_filter_stock200_vol20` | 30.94% | 1.50 | 21.5% | -9.28% | 14.65% | 0.85 | 22.0% | -14.7% | 71.4% | 682 | $567 | +0.12% / +0.12 / -12.8% |
| `V5a_quality_dips_standalone` | 10.26% | 0.86 | 19.7% | +2.62% | 2.33% | 0.25 | 17.6% | -14.4% | 20.0% | 586 | $565 | -2.53% / -0.59 / +8.4% |
| `V5b_trend_plus_dips` | 21.35% | 1.46 | 19.9% | -1.12% | 8.00% | 0.63 | 15.7% | -13.7% | 44.2% | 593 | $514 | -1.07% / -0.10 / -6.2% |
| `V6a_pead_standalone` | 8.95% | 0.62 | 30.1% | -9.48% | 10.15% | 0.81 | 20.2% | -10.3% | 34.6% | 248 | $335 | +2.78% / +0.07 / +3.1% |
| `V6b_dual_mom_plus_pead` | 27.26% | 1.51 | 18.6% | -0.99% | 4.03% | 0.31 | 23.1% | -14.9% | 49.5% | 307 | $379 | -5.86% / -0.41 / -1.5% |
| `V7a_dual_mom_avoid_earn_exit` | 22.18% | 1.35 | 20.1% | -4.87% | 5.74% | 0.44 | 18.6% | -14.5% | 48.4% | 417 | $509 | -3.97% / -0.28 / -5.5% |
| `V7b_dual_mom_avoid_earn_nonew` | 30.34% | 1.63 | 20.3% | +2.84% | 6.75% | 0.46 | 20.6% | -14.9% | 48.2% | 243 | $309 | -2.93% / -0.25 / -3.4% |
| `BC2_Core_spy200_ew_nonew` | 46.51% | 1.62 | 23.3% | +9.85% | 7.45% | 0.41 | 27.5% | -22.3% | 64.1% | 218 | $302 | -5.56% / -0.32 / -3.8% |
| `BC2_Breadth_ew_nonew` | 53.88% | 1.65 | 29.7% | +13.29% | 13.20% | 0.63 | 23.6% | -19.6% | 63.6% | 252 | $429 | +0.17% / -0.11 / -7.5% |
| `V8a_subsector_rotation` | 28.54% | 1.55 | 19.3% | +0.85% | 5.61% | 0.39 | 23.9% | -16.6% | 50.8% | 328 | $357 | -4.55% / -0.32 / -1.3% |

### 5.2 Post-OOS Diagnostic Refinement (Removing Binary SPY Switch While Keeping Stock-Level `SMA200`)

*Clearly labelled as post-OOS diagnostic:* Once OOS revealed that every binary SPY switch whipsawed while stock-level `SMA200` and monthly XSMOM worked, we tested combining `V2_xsmom_top4_vol15` with per-stock `Close > SMA200` + `Mom12-1 > 0` + 2-day no-new-buy earnings blackout (`DIAG_xsmom_stock200_vol15`) and monthly `V1a` (`DIAG_tsmom_monthly_vol15`).

| Diagnostic Variant | Period | Cost | CAGR | Sharpe | MaxDD | W30d | Exp | Trades | Fees ($) | vs Same Exp (CAGR / Sh / DD) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `DIAG_xsmom_stock200_vol15` | IS (2015–21) | 10 bps | 28.93% | 1.66 | 19.4% | -17.0% | 61.2% | 337 | $674 | +1.46% / +0.02 / -0.6% |
| `DIAG_xsmom_stock200_vol15` | OOS (2022–26) | 10 bps | 13.36% | 0.91 | 15.6% | -13.1% | 45.6% | 218 | $263 | +4.02% / +0.18 / -7.0% |
| `DIAG_xsmom_stock200_vol15` | OOS (2022–26) | 50 bps | 11.80% | 0.81 | 15.8% | -13.2% | 45.7% | 216 | $1,264 | +2.57% / +0.09 / -6.9% |
| `DIAG_xsmom_stock200_vol15` | Full (2015–26) | 10 bps | 22.41% | 1.37 | 19.4% | -17.0% | 54.8% | 558 | $2,256 | +3.62% / +0.14 / -8.2% |
| `DIAG_tsmom_monthly_vol15` | OOS (2022–26) | 10 bps | 12.99% | 0.94 | 15.0% | -11.8% | 53.9% | 271 | $237 | +2.14% / +0.22 / -11.6% |
| `DIAG_tsmom_monthly_vol15` | OOS (2022–26) | 50 bps | 11.60% | 0.86 | 15.6% | -11.9% | 54.0% | 270 | $1,143 | +0.88% / +0.14 / -11.3% |

### 5.3 Per-Year Returns (Full 2015–2026, `BASE_10`, Base 10 bps)

| Year | `V2_XS15` (Pre-reg) | `V1a_TS15` (Pre-reg) | `V4b_200` (Pre-reg) | `DIAG_XS200_15` | `V0_EW_Mon` | `EW_BH` | `QQQ_BH` | `SPY_BH` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **2015** | +30.6% | +32.7% | +25.4% | +33.5% | +38.9% | +41.8% | +9.8% | +1.3% |
| **2016** | +28.7% | +19.2% | +29.5% | +30.9% | +41.7% | +55.2% | +7.1% | +12.0% |
| **2017** | +25.2% | +41.5% | +39.2% | +20.0% | +41.3% | +44.9% | +32.7% | +21.7% |
| **2018** | +28.2% | +2.5% | +8.3% | +23.5% | +12.8% | +7.6% | -0.1% | -4.6% |
| **2019** | +24.2% | +20.6% | +30.7% | +21.6% | +54.4% | +66.2% | +39.0% | +31.2% |
| **2020** | +45.1% | +38.4% | +87.2% | +44.7% | +103.4% | +107.2% | +48.4% | +18.3% |
| **2021** | +30.7% | +37.4% | +41.0% | +30.5% | +45.9% | +60.4% | +27.4% | +28.7% |
| **2022 (OOS)** | **-15.3%** | **-12.4%** | **-19.5%** | **-9.1%** | -40.9% | **-51.1%** | -32.6% | -18.2% |
| **2023 (OOS)** | +50.1% | +39.1% | +48.0% | +33.8% | +96.5% | +142.6% | +54.9% | +26.2% |
| **2024 (OOS)** | +30.6% | +34.3% | +47.9% | +36.0% | +54.1% | +88.8% | +25.6% | +24.9% |
| **2025 (OOS)** | +10.9% | +13.7% | +13.0% | +10.5% | +28.4% | +37.2% | +20.8% | +17.7% |
| **2026 (OOS)** | -1.3% | +3.4% | -3.0% | +3.0% | +3.1% | +4.0% | +9.8% | +9.2% |

### 5.4 Counterfactual Universes (OOS 2022–2026, 10 bps): Value of Non-Tech & ETF Chainlink Feeds

| Universe | EW B&H CAGR / Sh / DD | `V2_xsmom_top4_vol15` CAGR / Sh / DD (vsSameExp) | `V4b_stock200_ew` CAGR / Sh / DD | `DIAG_xsmom_stock200_vol15` CAGR / Sh / DD |
|---|---|---|---|---|
| `BASE_10` (Live Base Tech) | 16.02% / 0.62 / 46.3% | 12.81% / 0.78 / 18.3% (+1.60% / +0.06) | 13.95% / 0.81 / 22.4% | 13.36% / 0.91 / 15.6% (+4.02%) |
| `DIVERSIFIED_10` (+`JPM,LLY,XOM,WMT`) | 22.78% / 1.10 / 22.4% | **18.69% / 1.26 / 16.7% (+1.53% / +0.07)** | 17.39% / 1.34 / 15.9% | 16.75% / 1.17 / 19.5% (+0.79%) |
| `SECTORS_8` (SPDR ETFs) | 10.98% / 0.79 / 15.7% | **11.13% / 0.85 / 13.8% (+0.39% / +0.02)** | 3.37% / 0.41 / 13.8% | 6.77% / 0.62 / 14.7% (-2.28%) |

**Product insight for Frog Farm:** Adding Chainlink feeds for just 4 existing non-tech Coinbase B20 blue chips (`JPMc`, `LLYc`, `XOMc`, `WMTc`) cut equal-weight OOS MaxDD in **half** (46.3% -> 22.4%) and lifted `V2` OOS Sharpe from **0.78 to 1.26**. Prioritizing non-tech Chainlink feeds is the highest-leverage universe upgrade available on Base.

### 5.5 Sensitivity: Costs, Execution Timing (`next_open` vs `same_close`), Permits, and Safeguards (OOS 2022–2026)

| Variant | Configuration | CAGR | Sharpe | MaxDD | Trades | Fees ($) | Parks / G2 Pauses |
|---|---|---:|---:|---:|---:|---:|---:|
| `V2_xsmom_top4_vol15` | 5 bps, `next_open` | 13.07% | 0.80 | 18.1% | 283 | $158 | 0 / 0 |
| `V2_xsmom_top4_vol15` | **10 bps, `next_open` (base)** | **12.81%** | **0.78** | **18.3%** | **283** | **$315** | **0 / 0** |
| `V2_xsmom_top4_vol15` | 10 bps, `same_close` (15:45 ET) | 12.27% | 0.77 | 19.2% | 281 | $309 | 0 / 0 |
| `V2_xsmom_top4_vol15` | 20 bps, `next_open` | 12.17% | 0.75 | 18.9% | 279 | $618 | 0 / 0 |
| `V2_xsmom_top4_vol15` | 50 bps, `next_open` (Hedera) | 10.69% | 0.68 | 19.7% | 277 | $1,488 | 0 / 0 |
| `DIAG_xsmom_stock200_vol15` | 10 bps, `next_open` | 13.36% | 0.91 | 15.6% | 218 | $263 | 0 / 0 |
| `DIAG_xsmom_stock200_vol15` | 10 bps, `same_close` | 12.38% | 0.85 | 15.8% | 222 | $260 | 0 / 0 |
| `DIAG_xsmom_stock200_vol15` | 10 bps, Guards `G1=15%, G2=4%` | 13.50% | 0.91 | 15.6% | 213 | $254 | 2 / 0 |
| `DIAG_xsmom_stock200_vol15` | **10 bps, Guards `G1=20%, G2=5%`** | **13.36%** | **0.91** | **15.6%** | **218** | **$263** | **0 / 0** |
| `DIAG_xsmom_stock200_vol15` | 10 bps, No permit caps | 13.36% | 0.91 | 15.6% | 218 | $263 | 0 / 0 |

Key takeaways:
- **Zero permit drag:** Properly scaled 30-day vault permits (15% per-trade cap, 40% per-asset budget, max 2 trades/6h) produced **0.00% drag** vs unconstrained execution on both `V2` and `DIAG_xsmom_stock200_vol15`.
- **Overnight gap sensitivity:** Evaluating at day $t$ close and executing at day $t+1$ open (`next_open`) actually performed slightly *better* than `same_close` (+54 to +98 bps/yr OOS), confirming zero hidden lookahead fragility.
- **Safeguard calibration:** Equity-calibrated safeguards (`G1 = -20%` DD park, `G2 = -5%` daily loss pause) never false-tripped during normal 2022–2026 volatility (0 parks on `DIAG_xsmom_stock200_vol15`), whereas tighter `G1 = -15% / G2 = -4%` parked `BC2_Core` 8 times and paused it 15 times.

### 5.6 Expanding Walk-Forward Validation (2017–2026, Base 10 bps)

Each year $Y \in [2017, 2026]$, an automated selector picked the highest-Sharpe variant strictly on years `< Y` from a 6-strategy menu (`BC2_Core`, `V7b`, `BC2_Breadth`, `V3a`, `V4am`, `V8a`) and traded year $Y$ untouched:
- **Result:** Chained 2017–2026 return = **+682.4%** vs **Same Average Exposure +1,169.3%**, EW B&H +1,763.0%, SPY +275.1%.
- **Honest diagnosis:** Because the walk-forward menu was dominated by binary-switch variants that looked great in 2015–2021 (`BC2_Breadth` / `BC2_Core`), it kept selecting binary-switch variants in 2022–2026 and lost to Same Average Exposure in 4 of 5 OOS years. This reinforces our main conclusion: **do not chase highest IS Sharpe with binary switches; rely on simple, smooth stock-level rules.**

---

## 6. Decision Model Evaluation (`liquid/d1.3-ultra-20261130` via OpenRouter Decisions API)

We ran **48 live API calls** to `POST https://openrouter.ai/api/alpha/decisions` using `liquid/d1.3-ultra-20261130` with `"provider": {"only": ["liquid"], "allow_fallbacks": false, "zdr": true, "data_collection": "deny"}`. **Total spend: `$0.000726`** (cap `$1.00`; average `$0.000015/call`). All inputs were **anonymized structured typed-fact objects** (no ticker names, no raw headlines as instructions).

| Evaluation Task | Cases | Metric | Result | Notes |
|---|---:|---|---|---|
| **A. Event Taxonomy Classification** (8 classes: earnings beat/miss, guidance raise/cut, enforcement/restatement, halt, macro shock, routine) | 16 | Accuracy (`choice`) | **16 / 16 (100.0%)** | `p_true` range `0.953–0.992` |
| **B. Dip Fundamental vs Noise** (prototypical uptrend pullbacks) | 16 | `choice` / `noul` Acc & Brier | **16/16 & 16/16 (Brier 0.0004)** | Clean separation (`p >= 0.98` noise vs `p <= 0.05` fundamental) |
| **C. Option-Order Invariance** (reversed `criteria` keys) | 4 | Max `\|p_fwd - p_rev\|` | **0.0049** (mean `0.0034`) | Negligible ordering bias |
| **D. Hard / Conflicting Edge-Case Stress Test** (mixed beat+guide-cut, sudden vs planned exec exit, unexplained -9% drop, pre-earnings 1d, LUDP resumed, DOJ inquiry, broken SMA200, DEX depeg) | 12 | Accuracy (`bar >= 0.80`) | **11 / 12 (91.7%)** | **1 miss: `edge07` (`dex_vs_chainlink_bps = 185`)** |

**Critical engineering finding from `edge07`:** `d1.3-ultra` excelled at semantic/corporate judgment — accurately vetoing a beat-with-guidance-cut (`p=0.054`), sudden CFO exit (`p=0.047`), unexplained idiosyncratic crash (`p=0.147`), and DOJ antitrust inquiry (`p=0.052`), while confirming a planned 12-month CEO retirement (`p=0.987`) and peer-sympathy sector dip (`p=0.996`). However, it **missed a pure numeric execution-spread violation (`dex_vs_chainlink_bps: 185`, confirming at `p=0.984`)**. Therefore:
1. **All numeric invariants** (DEX-vs-Chainlink spread `R7`, `SMA200` `R9`, earnings proximity `R4`, active halts `R3`, sequencer uptime `R1`) **must be enforced by deterministic hard guide rules BEFORE calling the decision model.**
2. **Lookahead / Contamination Warning:** Because `liquid/d1.3-ultra-20261130` was trained on data through late 2026, any historical replay of the model on real past stock tickers would be **contaminated and optimistic**. We did NOT run a contaminated historical replay; our backtest evidence rests strictly on deterministic layers with **`model_always_confirm`** (the strategy rows above) and **`model_always_veto`** (0 trades, 0.00% return, 0.0% DD) as exact bounds.

---

## 7. Key Limitations & Risks

1. **Survivorship / listing selection bias:** Coinbase tokenized mega-cap winners on Base in 2026. Expect future absolute CAGRs to resemble broad US large-cap equities (~8–12% long-run), NOT 25–45%.
2. **Sector concentration:** Until Base gains Chainlink feeds for Financials, Healthcare, Energy, Staples, and broad ETFs (`SPY`/`QQQ`), `BASE_10` remains ~95% correlated to `QQQ`.
3. **24/7 DEX vs 24/5 oracle gap risk:** Over weekends (65.5 hours) and earnings announcements (gaps up to 32%), a vault holding tokens cannot exit until Monday `09:40 ET`, and Chainlink `us_equities_24/5` feeds pause on weekends.
4. **Daily bar backtest vs intraday execution:** Backtests use daily `adj_open` / `adj_close` rather than historical Base Aerodrome Slipstream tick logs (which only began in August 2026). Slippage during volatile opens could exceed 10 bps if trade size exceeds ~2% of pool TVL ($5k–$48k depending on ticker).
5. **Corporate actions & geo-restrictions:** Coinbase B20 tokens adjust via an on-chain `multiplier` for dividends/splits and are restricted to eligible non-US persons under Reg S.
6. **Zero yield on idle USDC:** Cash held during vol-target reductions or bear markets earns 0% in the vault, creating cash drag in straight bull markets.
