# Quant Study: Should Frog Farm's Weathervane Use Range Orders Instead of Swaps?

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.

Generated `2026-12-04 08:32:01 UTC` by `<tmp>/ff-rangeorders-gemini/run_study.py` and `generate_report.py` (`python3 -I`, stdlib only). Every number in this report comes directly from `<tmp>/ff-rangeorders-gemini/results.json` (`4400` coupled Weathervane runs, `4400` fixed-tape counterfactuals, `528` passive concentrated-LP simulations, plus sensitivity sweeps). Zero parameters were tuned to the data; every variant tested is reported.

## Plain Answers & Product Recommendation

1. **Do range orders beat swaps on net, and when?**
   **No — not against Base's liquid 0.05% Uniswap v3 pools.** On pure execution quality (Implementation Shortfall vs submission mid at order settlement, which is immune to the 2-year bear drift), a **0.05% swap costs `-5.2` to `-6.1 bps`** at `$1,000` trades (`-7.8` to `-8.2 bps` at `$10` trades including normal Base gas) with **100% fill rate**. Across all 48 range-order variants (2 tiers × 3 widths × 4 offsets × 2 time limits):
   - **Exposure-matched (`RO + fallback swap on expiry`)**: **0 / 192** variants beat a 0.05% swap across the four high-turnover Weathervane decision streams (`model_agrees`, 1,224 total trades). On Phase A (`almanac_only`), **0 / 48** beat it on BTC cash, **1 / 48** on BTC 40%-seed, **0 / 48** on ETH 40%-seed, and **26 / 48** on ETH cash (fixed tape only — on coupled ETH cash `vs just held`, **0 / 48** beat Swap 0.05%).
   - **Coupled stateful Weathervane (`cancel on expiry`)**: **0 / 48** variants beat a 0.05% swap on `vs just held` for BTC cash, **0 / 48** for BTC 40%-seed, **0 / 48** for ETH cash, and only **4 / 48** for ETH 40%-seed.
   - **Why range orders lose:** Adverse selection is severe on Weathervane's mean-reversion pullback signals. Orders that fill earn `+10` to `+50 bps` in limit price improvement + maker fees, but the 15%–70% of orders that expire unfilled are disproportionately the ones where price immediately moves `+150` to `+440 bps` in Weathervane's intended direction. Three live Base mainnet frictions compound this: **(i)** Uniswap v3's **active protocol fee switch** on Base (`slot0.feeProtocol`: 25% cut on 0.05% pools → LPs keep only **3.75 bps**, 16.67% cut on 0.30% pools → LPs keep **25.0 bps**), **(ii)** **1-hour withdrawal un-fill risk** (intra-hour V-shaped wicks that cross and bounce back before withdrawal), and **(iii)** **4.5× higher Base gas** (`660k` gas for mint+withdraw vs `145k` for swap), which alone adds `~12 bps` at normal gas (`89 bps` during `0.05 gwei` spikes) on Weathervane's `$10` default trades.
   - **When range orders *do* beat swaps:** Only **(a)** against a **0.30% swap** (`-30` to `-64 bps` taker cost — which is avoidable on Base simply by routing to the 0.05% pool), or **(b)** at **multi-million-dollar vault sizes** (`>$100k` single-tranche swaps on one pool where price impact exceeds 40–90 bps, though swap splitting / DEX aggregation still beats range orders there), or **(c)** only if you simultaneously achieve a sub-minute keeper (no un-fills), zero protocol fee (Uniswap v4), AND capture substantial two-way in-range oscillation volume.

2. **Does passive concentrated LP beat holding after loss-versus-rebalancing (LVR)?**
   **No under realistic normal-market pool competition, and never during crashes (`worst30d`) or on `WETH/USDC 0.30%`.**
   - On **`WETH/USDC 0.30%`** (`$97.6M` TVL, measured on-chain concentration `15.49×` vs breakeven `11.79×`), passive LP loses across every band: **`-79.1%` (±5%), `-53.1%` (±10%), `-26.8%` (±20%)** vs **`-25.3%`** for 50/50 hold and **`0.0%`** for USDC.
   - On **`WETH/USDC 0.05%`**, **`cbBTC/USDC 0.05%`**, and **`cbBTC/USDC 0.30%`**, a naive calibration using the Dec 4, 2026 raw snapshot `κ_raw = L√P / (TVL/2)` (`4.85×`, `6.39×`, `5.17×`) makes LP appear profitable (`+14%` to `+180%`) **only because 74%–78% of pool TVL on Dec 4, 2026 was stranded out-of-range in ETH/BTC after the -44%/-51% crash** (leaving only 11%–13% USDC). On active two-sided capital (`V_L / min(USDC, Asset)`), live on-chain concentration is **`22.1×`** (WETH 0.05%) and **`24.3×`** (cbBTC 0.05%) — well above the exact 2-year fee-switch breakeven `κ*` (`6.8×` WETH 0.05%, `9.8×` cbBTC 0.05%). Under even a conservative **2× competition adjustment** (`9.7×` / `12.8×`, still much looser than live in-range LPs), **11 of 12 bands across all four pools lose to 50/50 hold (`-6.1%` to `-70.8%` vs 50/50) and all 12 lose to USDC (`-16.1%` to `-96.1%`)**; the lone exception vs 50/50 (`cbBTC 0.30% ±20%` at `2×`: `+6.0%` vs 50/50, `-16.1%` vs USDC) still has negative net fees after Parkinson LVR (`-$230`).
   - In **`worst30d`** (`-33.9%` BTC / `-44.7%` ETH), even under the optimistic `1×` crash-trough snapshot, **every single passive LP band on every pool underperforms both 50/50 hold (by `-3.1%` to `-8.8%` at `1×`, `-7.5%` to `-14.7%` at `2×`) and USDC (by `-20.0%` to `-31.1%` at `1×`, `-24.4%` to `-37.0%` at `2×`)** because re-centering locks in impermanent loss down every leg.

3. **Recommendation (product defaults):**
   - **Do NOT ship range orders (or passive LP) as Weathervane's execution default.**
   - **Default execution:** Use **Swaps routed to Base Uniswap v3 `0.05%` pools** (`cbBTC/USDC 0.05%` `0xfBB6...43ef` and `WETH/USDC 0.05%` `0xd0b5...f224`; add multi-pool aggregation/splitting only when single-order size exceeds `~$25k`). Moving from 0.30% swaps to 0.05% swaps captures ~80–90% of the potential execution savings immediately with zero adverse selection, 100% fill certainty, 4.5× lower gas, no withdrawal keeper, and clean Chainlink price-floor enforcement.
   - **If range orders are ever offered as an opt-in advanced mode** (only justified for large tranches or if forced onto a 0.30% pool): require a **sub-minute keeper** (never a 1h loop), prefer Uniswap v4 (0% protocol fee, free tick spacing) or v3 `0.05%` (`tickSpacing=10`, NOT `0.30%` where `tickSpacing=60` forbids `0.25%`/`0.50%` bands), and use **`offset = 0.00%`**, **`width = 0.25%–0.50%`** (`1.0%` on 0.30% v3), **`TTL = 24h` with fallback swap** (or `6h` if willing to drop trades).

## Headline Comparison (Full 2-Year Window, Nov 2024 – Dec 2026)

Shown at both **Scale 1× (`$250` cash / `$10` Phase A trade, exact `backtest.py` capital)** and **Scale 100× (`$25,000` cash / `$1,000` trade, removing `$10` gas distortion)**, for both `wv_cash` (0% seed) and `wv_40pct` (40% seed). `IS (bps)` is pure Fixed-Tape Implementation Shortfall vs frictionless mid at order settlement (negative = execution cost; invariant to the -44%/-51% bear drift). `FB IS` adds a fallback market swap on unfilled remainder at expiry.

| Asset | Seed | Strategy / Execution | Coupled Result (1×) | vs Held (1×) | Max DD (1×) | Fill% (vol) | Fees Net (1×) | Gas (1×) | Fixed-Tape IS (100×) | Fallback IS (100×) | Miss IS$ (100×) |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| BTC | wv_cash | Swap 0.05% (recommended) | -47.89 | +9.20 | 75.47 | 100.0% | -0.16 | 0.09 | -6.1 bps | -6.1 bps | +0.00 |
| BTC | wv_cash | Swap 0.30% | -45.33 | +12.75 | 72.45 | 100.0% | -1.01 | 0.10 | -63.6 bps | -63.6 bps | +0.00 |
| BTC | wv_cash | RO 0.05% w=0.25% off=0% 6h | -46.99 | +4.04 | 75.03 | 57.6% | +0.29 | 0.50 | -42.5 bps | -45.5 bps | -180.13 |
| BTC | wv_cash | RO 0.05% w=0.25% off=0% 24h | -48.32 | +3.93 | 76.85 | 70.6% | +0.33 | 0.29 | -54.1 bps | -55.6 bps | -241.83 |
| BTC | wv_cash | RO 0.05% w=0.50% off=0% 6h | -48.32 | +2.45 | 75.86 | 53.1% | +0.23 | 0.40 | -38.8 bps | -41.9 bps | -178.73 |
| BTC | wv_cash | RO 0.05% w=0.50% off=0% 24h | -46.49 | +4.57 | 74.51 | 69.6% | +0.25 | 0.26 | -46.3 bps | -47.8 bps | -241.83 |
| BTC | wv_cash | RO 0.05% w=1.00% off=0% 24h | -49.97 | +2.17 | 78.85 | 56.4% | +0.30 | 0.29 | -49.7 bps | -52.0 bps | -291.64 |
| BTC | wv_cash | RO 0.30% w=1.00% off=0% 6h (v3 ok) | -46.87 | +1.07 | 76.17 | 38.5% | +0.64 | 0.41 | -22.6 bps | -61.4 bps | -186.95 |
| BTC | wv_cash | RO 0.30% w=1.00% off=0% 24h (v3 ok) | -49.54 | +2.65 | 79.13 | 56.6% | +1.03 | 0.29 | -20.4 bps | -44.7 bps | -292.29 |
| BTC | wv_cash | RO 0.30% w=1.00% off=0.5% 24h (v3 ok) | -48.05 | +4.45 | 76.88 | 44.7% | +0.92 | 0.34 | -5.0 bps | -37.4 bps | -288.55 |
| BTC | wv_40pct | Swap 0.05% (recommended) | +1.36 | +17.55 | 11.82 | 100.0% | -0.25 | 0.14 | -5.7 bps | -5.7 bps | +0.00 |
| BTC | wv_40pct | Swap 0.30% | +0.12 | +16.87 | 11.74 | 100.0% | -1.49 | 0.14 | -62.3 bps | -62.3 bps | +0.00 |
| BTC | wv_40pct | RO 0.05% w=0.25% off=0% 6h | +0.62 | +9.45 | 9.65 | 50.9% | +0.42 | 0.61 | -20.4 bps | -23.0 bps | -177.17 |
| BTC | wv_40pct | RO 0.05% w=0.25% off=0% 24h | -2.48 | +7.14 | 13.47 | 62.2% | +0.47 | 0.45 | -92.4 bps | -94.5 bps | -549.78 |
| BTC | wv_40pct | RO 0.05% w=0.50% off=0% 6h | +2.33 | +14.20 | 13.53 | 47.6% | +0.37 | 0.59 | -16.1 bps | -19.0 bps | -176.14 |
| BTC | wv_40pct | RO 0.05% w=0.50% off=0% 24h | -2.18 | +7.34 | 13.55 | 63.8% | +0.41 | 0.44 | -89.8 bps | -92.2 bps | -561.24 |
| BTC | wv_40pct | RO 0.05% w=1.00% off=0% 24h | +0.16 | +8.90 | 13.96 | 49.3% | +0.33 | 0.38 | -105.9 bps | -109.1 bps | -683.15 |
| BTC | wv_40pct | RO 0.30% w=1.00% off=0% 6h (v3 ok) | +1.78 | +12.95 | 12.89 | 32.3% | +1.26 | 0.65 | +1.3 bps | -36.8 bps | -207.30 |
| BTC | wv_40pct | RO 0.30% w=1.00% off=0% 24h (v3 ok) | +0.79 | +9.40 | 14.09 | 48.4% | +1.15 | 0.40 | -79.6 bps | -114.5 bps | -682.13 |
| BTC | wv_40pct | RO 0.30% w=1.00% off=0.5% 24h (v3 ok) | +1.10 | +10.33 | 15.34 | 35.1% | +1.20 | 0.48 | -77.3 bps | -118.2 bps | -711.56 |
| ETH | wv_cash | Swap 0.05% (recommended) | -18.07 | +46.84 | 102.59 | 100.0% | -0.22 | 0.14 | -5.3 bps | -5.3 bps | +0.00 |
| ETH | wv_cash | Swap 0.30% | -19.07 | +46.09 | 102.76 | 100.0% | -1.33 | 0.14 | -30.3 bps | -30.3 bps | +0.00 |
| ETH | wv_cash | RO 0.05% w=0.25% off=0% 6h | -36.50 | +30.22 | 111.55 | 58.5% | +0.41 | 0.71 | -19.5 bps | -21.1 bps | -158.53 |
| ETH | wv_cash | RO 0.05% w=0.25% off=0% 24h | -35.38 | +32.34 | 114.10 | 83.2% | +0.53 | 0.59 | -28.7 bps | -29.5 bps | -213.60 |
| ETH | wv_cash | RO 0.05% w=0.50% off=0% 6h | -37.35 | +25.45 | 108.28 | 45.3% | +0.46 | 0.82 | -21.7 bps | -23.9 bps | -195.72 |
| ETH | wv_cash | RO 0.05% w=0.50% off=0% 24h | -38.51 | +29.40 | 111.50 | 79.3% | +0.55 | 0.53 | -44.4 bps | -45.6 bps | -329.99 |
| ETH | wv_cash | RO 0.05% w=1.00% off=0% 24h | -24.35 | +36.56 | 110.20 | 69.1% | +0.71 | 0.66 | -32.3 bps | -33.6 bps | -364.61 |
| ETH | wv_cash | RO 0.30% w=1.00% off=0% 6h (v3 ok) | -29.10 | +36.54 | 101.73 | 35.8% | +2.66 | 1.13 | +13.5 bps | -1.6 bps | -187.42 |
| ETH | wv_cash | RO 0.30% w=1.00% off=0% 24h (v3 ok) | -18.24 | +42.73 | 105.17 | 63.6% | +2.43 | 0.65 | +0.8 bps | -6.9 bps | -364.61 |
| ETH | wv_cash | RO 0.30% w=1.00% off=0.5% 24h (v3 ok) | -20.46 | +38.16 | 106.12 | 48.0% | +2.07 | 0.68 | +10.2 bps | -0.3 bps | -457.95 |
| ETH | wv_40pct | Swap 0.05% (recommended) | +46.36 | +81.63 | 45.14 | 100.0% | -0.79 | 0.50 | -5.2 bps | -5.2 bps | +0.00 |
| ETH | wv_40pct | Swap 0.30% | +42.02 | +76.17 | 45.62 | 100.0% | -4.73 | 0.50 | -30.2 bps | -30.2 bps | +0.00 |
| ETH | wv_40pct | RO 0.05% w=0.25% off=0% 6h | +54.34 | +84.56 | 26.11 | 60.0% | +1.13 | 2.01 | -37.0 bps | -38.9 bps | -839.36 |
| ETH | wv_40pct | RO 0.05% w=0.25% off=0% 24h | +45.74 | +74.88 | 24.06 | 84.6% | +1.16 | 1.60 | -31.1 bps | -32.0 bps | -805.40 |
| ETH | wv_40pct | RO 0.05% w=0.50% off=0% 6h | +52.34 | +81.47 | 29.12 | 57.0% | +1.28 | 2.22 | -37.4 bps | -39.6 bps | -941.13 |
| ETH | wv_40pct | RO 0.05% w=0.50% off=0% 24h | +45.37 | +72.36 | 34.10 | 81.3% | +1.21 | 1.47 | -31.5 bps | -32.6 bps | -966.44 |
| ETH | wv_40pct | RO 0.05% w=1.00% off=0% 24h | +47.79 | +67.99 | 27.15 | 60.7% | +1.37 | 1.37 | -49.0 bps | -51.0 bps | -1473.36 |
| ETH | wv_40pct | RO 0.30% w=1.00% off=0% 6h (v3 ok) | +52.23 | +75.09 | 26.45 | 41.3% | +4.58 | 2.48 | -19.7 bps | -38.2 bps | -1058.09 |
| ETH | wv_40pct | RO 0.30% w=1.00% off=0% 24h (v3 ok) | +45.29 | +66.22 | 26.71 | 63.7% | +5.29 | 1.48 | -18.7 bps | -30.3 bps | -1548.85 |
| ETH | wv_40pct | RO 0.30% w=1.00% off=0.5% 24h (v3 ok) | +38.65 | +54.21 | 21.60 | 44.7% | +3.67 | 1.26 | -17.0 bps | -32.7 bps | -1759.72 |


## 6. Limitations (Read Before Making Product Decisions)

1. **Modelling approximations:**
   - *Swap price impact* uses single-tick active virtual liquidity `V_L(d) = (TVL(d)/2) × κ_now`, validated to within ~1 bps against live Base `QuoterV2` up to `$10k–$50k` trades. Above `$50k` on 0.05% pools, crossing multiple ticks slightly increases real impact (~1.1–1.2×).
   - *Range-order arbitrage deadband* assumes Uniswap v3 pool price is driven solely by CEX arbitrageurs within `[P_CEX(1-f), P_CEX/(1-f)]`. Retail/noise flow on Base can occasionally clear a narrow range order slightly before CEX crosses `P_l(1-f)`, though `no_arb_deadband` sensitivity shows this barely helps 0.05% pools (`-89.8 → -87.4 bps` BTC, `-31.5 → -35.0 bps` ETH).
   - *Passive LP active concentration (`κ_pool`)* was measured on-chain at a single snapshot (Dec 4, 2026) when 73%–78% of TVL in three of four pools was stranded above spot. Because historical tick-by-tick Base LP liquidity distributions are not available from free public APIs, passive LP fees depend strongly on `κ_pool`; our `1×` vs `2×` bracket and breakeven `κ*` analysis bound this honestly.
   - *cbBTC early DefiLlama fee gap:* DefiLlama reports `apyBase = 0` for `cbBTC_USDC_500` and `cbBTC_USDC_3000` prior to `2025-03-26`; volatility-scaled imputation was used for those early months, and the strictly observed post-`2025-03-26` subsample is reported separately (same conclusions).
   - *Vault Chainlink price floor (`FLOOR_BPS = 200`):* Enforced at submission (and on swaps), matching `backtest.py`. On-chain, a range order mints single-sided liquidity rather than executing an atomic swap against a Chainlink check; implementing a Chainlink-guarded LP permit requires custom vault contract validation of tick bounds and withdrawal slippage.
   - *Weathervane Phase A emulation:* Inherited directly from `<tmp>/ff-backtest/backtest.py` (stepped 0.5%/24h Chainlink emulation, no news/crowding/DVOL signals, 7d permit renewals and 7d resume after park). Phase C with an AI decision model could trade more frequently (tested via our 1,224-trade `model_agrees` sensitivity).
2. **One 2-year historical path (Nov 2024 – Dec 2026):**
   - This period includes a rally to `$126k` BTC / `$4.9k` ETH followed by a `-59%` / `-71%` peak-to-trough drawdown (ending `-44.1%` BTC / `-50.7%` ETH). Quarters and `worst30d` overlap and are not independent samples.
   - Critically, in a strong bear path, cancel-on-expiry range orders that fail to fill buys artificially appear to lose less raw USD simply by holding more cash. Our Fixed-Tape Implementation Shortfall and Fallback-Swap benchmarks eliminate this bias.
3. **No queue position, MEV, or JIT liquidity:**
   - Uniswap v3/v4 allocates fees pro-rata across active liquidity (there is no FIFO order-book queue), so partial fills are proportional rather than queue-blocked — **however**, professional Just-In-Time (JIT) LPs on Base can inject massive single-block liquidity right before large swaps, diluting passive LP and range-order oscillation fees far below pool-average `V_L`.
   - Sandwich attacks / MEV on swaps are not explicitly added beyond pool fee + price impact (though Weathervane's `200 bps` Chainlink floor and tight `5–10 bps` slippage limits on `0.05%` Base swaps cap sandwichability).
4. **Data granularity (hourly OHLCV vs block-level Base logs):**
   - Using hourly Coinbase OHLCV candles (`open, high, low, close, volume`) instead of 2-second Base Uniswap v3 swap logs cannot resolve exact sub-hourly ordering of highs and lows or exact withdrawal latency within the hour. We bracketed this explicitly with our **conservative 1-hour withdrawal model** (primary: intra-hour crosses that bounce back before candle close un-fill; minimum forced OHLC path fees) and our **instant-keeper upper bound** (`fast_instant`, zero un-fills). Because even the impossible 0-second keeper still loses to 0.05% swaps (`-9` to `-21 bps` vs `-5.2` to `-5.7 bps`), our core recommendation is robust to sub-hourly granularity.

*Excerpt: the full variant grid, quarterly breakdowns, sensitivities and LP baseline tables (sections 1 to 5 of the original report) are omitted here as raw data.*
