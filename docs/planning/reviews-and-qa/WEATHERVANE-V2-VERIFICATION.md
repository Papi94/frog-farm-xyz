# Independent verification: Weathervane v2-B RegimeSwitch (MA50, ±3% hysteresis, 60/0)

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.

Verifier work dir: `<tmp>/ff-wx2-verify/` (stdlib Python, `python3 -I`, nothing installed, claim repo untouched).

- `wx.py`: independent simulator written from STRATEGY.md only. It covers hourly ticks, MA/hysteresis, the 10% band, cap = 10% of the field at each 7-day renewal, the 60% per-direction budget, 2 trades per 6h per direction, 1h same-direction spacing, the 12h opposite cooldown (full exits bypass it), $5 minimum, clean full exit, G1/G2/G3/G5/G6 and R2/R3. It also has benchmarks and an idealized instant daily switch.
- `check_data.py`, `fetch_sample.py`, `compare_dl.py`: data integrity checks and a fresh Coinbase cross-check (downloads in `dl/`).
- `run_all.py`, `run_robust.py`, `run_robust2.py`, `run_cost.py`: every table below; raw output is in `out_*.json`.

## Verdict: CONFIRMED WITH CAVEATS

The numbers reproduce, I found no lookahead, and the timing edge over a risk-matched constant-exposure portfolio sits on a broad parameter plateau and survives start shifts and costs up to about 100 bps per side. However, the "beats buy-and-hold and DCA" framing depends on where the window ends. The OOS evidence is statistically weak: a few large trends drive it, and the result is only at the ~89th percentile against placebos. The result is also quite sensitive to which UTC hour defines the "daily close" and to execution delay. Finally, it assumes the owner re-approves every park within 7 days.

## 1. Reproduced headline (OOS 2022-01-01 to 2026-12-04 06:00 UTC, $250 start)

| Asset | Cost/side | Claimed | Mine: full guards, their timing, 7-day resume | Mine: core rule only | Mine: guards, NO resume | B&H | DCA (weekly) | Const-exposure (same avg exp) |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| BTC | 10 bps | +53.3% (265 trades) | **+56.0%** (278 trades, MDD 25.4%) | +58.5% | +4.3% | +11.2% | +20.0% | +18.1% |
| BTC | 50 bps | +40.9% | **+43.4%** | +40.7% | +3.6% | +10.7% | +19.5% | +14.2% (costed) |
| ETH | 10 bps | +33.9% (274 trades) | **+38.8%** (305 trades, MDD 33.8%) | +41.6% | -17.2% | -58.0% | -28.8% | -1.6% |
| ETH | 50 bps | +17.8% | **+22.9%** | +24.9% | -17.9% | -58.2% | -29.1% | -6.1% (costed) |

My figures come out 2 to 5 pp above theirs. The likely causes are their stepped-oracle valuation and small differences in how the guards were implemented. Their `results/phase_oos.json` matches RESULTS.md exactly. Using a fixed $25/$150 permit instead of scaling it changes little (BTC +62.6%, ETH +42.5%).

## 2. Data integrity

- **Hourly and daily CSVs:** 2016-06-01 to 2026-12-04, with 0 gaps, 0 duplicates and every bar aligned to a UTC boundary. Their daily close matches the 23:00 hourly close.
- **Fresh Coinbase download:** 1,600 daily candles per product across six windows from 2021-12 to 2026-12, plus 219 hourly candles. They are **identical (0.0 bps)** in open, high, low and close, except for the still-forming 2026-12-04 bar.
- **Bad Coinbase daily candle, BTC 2026-11-13:** close = low = 64,113.26, against an hourly 23:00 close of 68,236.54 (604 to 643 bps off). The next day's daily open is 68,236.54. Coinbase's own API still returns this bad candle. Their engine derives daily closes from hourly bars, so the backtest is unaffected; swapping in the 1d CSV changes nothing here. **A live build that reads `granularity=86400` would ingest it, though.** It should derive the daily close from the hourly 23:00 bar or cross-check the two.
- **Partial last candle:** the last 1d bar (2026-12-04) is partial. The engine ignores it, and live code must too (spec item 10.4).
- **Bad prints:** there are 2017 hourly bad prints (BTC 2017-04-15 23:00 with a near-zero low, and ETH 2017-03-01 with +216% then -68%). They fall only in IS data and do not affect OOS.
- **No splits apply (crypto).** BTC and ETH data both start in 2016-06, so there are 214 warm-up days before IS.

## 3. Lookahead audit

- **Regime on day D:** it uses closes up to D-1 only. I checked this in my code by tripling every close from day D onward; the regime for D did not change. In their code, `day_sig[d_prev+1]` is looked up with `d = ts[i]//DAY`.
- **Execution timing in their code:** tick i is labelled by the start of its hourly bar and uses that bar's close. The first fill after a daily close is therefore at the **01:00 UTC close, one hour after the signal close**. They do **not** trade at the signal close itself, so there is no lookahead. The stepped oracle, rv24 and r24 all use data available at fill time.
- **Spec unit tests:** the hysteresis test vectors from STRATEGY.md §10.2 pass.
- **Sensitivity to fill timing** (mine, 10 / 50 bps; core rule, with guarded results in brackets):

| Delay after the daily close | BTC | ETH |
|---|---|---|
| 0h (fill at the signal close) | +60.3 / +42.0 | +45.8 / +27.0 |
| 1h (their timing) | +58.5 / +40.7 | +41.6 / +24.9 |
| 3h | +58.5 / +40.4 | +41.5 / +25.3 |
| 6h | +56.8 / +39.1 | +32.2 / +16.7 |
| 12h | +47.8 / +31.3 | +21.5 / +7.8 |
| 24h (next day's close) | **+35.2 / +19.9** [+31.6] | **+16.2 / +2.9** [+21.9] |

  The idealized instant switch gives the same picture. Filling at the next open is identical to filling at the signal close, because for 24/7 markets the open and the prior close differ by a median of 0.04 bps. Filling at the next close drops BTC from +65.5% to +47.8% and ETH from +50.4% to +17.9%. **A large share of the edge, about half for ETH, is earned in the first ~6h after 00:00 UTC.** That is legitimate, but it is fragile.

## 4. Robustness

- **Grid** (core rule, their timing, OOS, 112 cells per asset):
  - BTC, 10 bps: 111/112 cells positive, median +55.8%. At 60% share all 28 MA×hysteresis cells are positive (range +11.6% to +106.6%, median +65.4%), and **50/3% ranks 16th of 28**.
  - ETH, 10 bps: 103/112 positive, median +31.8%. At 60% share 26/28 are positive (range -4.3% to +112%), and 50/3% ranks 14th of 28. MA 80 to 200 is weak on ETH (-4% to +29%).
  - At 50 bps, BTC is positive in 105/112 cells and ETH in 92/112.
- **Timing edge versus constant exposure at each cell's own average exposure:** positive in **103/112 (BTC)** and **106/112 (ETH)** cells, with medians of +38.8 pp and +36.3 pp. 50/3/60 gives +40.3 pp and +43.1 pp, mid-plateau. **This is not a lucky spike.** Cells next to each other are noisy, though: BTC MA50 at 5% hysteresis gives +11.6%, against +58.5% at 3%.
- **In-sample (2017 to 2021):** 50/3 was also mid-pack, so it was not cherry-picked from IS.
- **Risk-on share:** return rises and drawdown rises with share, as expected. At MA50/3%, 40/60/80/100% share gives BTC +35/+59/+71/+79% (MDD 19/27/35/41%) and ETH +31/+42/+47/+65%.
- **Start date** shifted from 0 to +90 days in 5-day steps: BTC core ranges +57.9% to +88.0% (guarded +55% to +88%), and its edge over constant exposure is at least +34 pp. ETH ranges +41.5% to +66.9% (guarded +29% to +59%), with edge at least +33 pp. **Robust.**
- **Hour that defines the "daily close"** (0 to 22 UTC; core, 10 bps):
  - BTC: +22% to +66%, **median +41%**. 00 UTC is the second-best of 12 hours.
  - ETH: +29% to +79%, median +43%. 00 UTC (+42%) is typical.
  - At 50 bps the BTC minimum is +9%, which falls below costed constant exposure (+14%).
  - **The true BTC expectation is lower than the headline suggests.**
- **Per year** (guarded, sliced from the continuous run; edge is measured against that year's constant exposure):

| Year | BTC asset | BTC strategy | BTC edge (pp) | ETH asset | ETH strategy | ETH edge (pp) |
|---|---:|---:|---:|---:|---:|---:|
| 2022 | -64.2% | -24.8% | -13.6 | -67.5% | -27.8% | -14.3 |
| 2023 | +155.8% | +50.7% | +0.6 | +90.8% | +32.7% | -3.2 |
| 2024 | +120.8% | +39.4% | -1.7 | +46.0% | +2.3% | -16.0 |
| 2025 | -6.3% | -2.1% | -2.2 | -10.9% | +27.9% | +25.6 |
| 2026* | -39.7% | +0.9% | +14.7 | -45.7% | +10.8% | +24.8 |

  Within a year, the strategy rarely beats holding that year's average exposure. The 5-year edge comes mostly from varying exposure *across* years (about 14% in 2022, about 40% in 2023 and 2024) and from the 2025-26 declines. The edge rests on a handful of big trends.
- **Placebo** (regime sequence circularly shifted in time, 249 shifts): the actual result beats **89% (BTC)** and **89% (ETH)** of placebos, roughly p ≈ 0.11. **That is not statistically significant on 5 years of OOS data alone.** The support comes from the long literature on trend-following plus consistency across the grid, IS and both assets.

## 5. Benchmarks and fairness

- **Constant exposure** (the timing hurdle) is the right comparison. Theirs uses frictionless daily rebalancing with only an entry fee, which is fair to slightly generous to the benchmark. With rebalancing costs the benchmark gets worse, so their edge is not overstated. A static hold of the same average weight is weaker still (BTC +3.4%, ETH -17%).
- **Buy-and-hold and DCA are endpoint artefacts.** The OOS window ends just after a -40% to -46% 2026 crash. Ending at 2025-12-31 instead, BTC gives strategy +54.7% vs B&H +89.2% vs DCA +123%, and ETH gives +25.3% vs -19.4% vs +36.2%. The constant-exposure edge stays positive, but smaller: BTC +19.6 pp and ETH +10.4 pp over 2022 to 2025. **Don't market "beat buy-and-hold."**
- **Costs:** the edge over costed constant exposure survives to about 100 bps per side for both assets. At 150 bps BTC is about at par (+9.9% vs +6.1%) and ETH is negative (-15.1%). The 10-vs-15 bps non-monotonicity they footnote is guard path noise, about ±8 pp in my runs (BTC guarded +56.0% at 10 bps vs +64.7% at 15 bps).

## 6. Issues found

1. **Parks must be resumed.** The model assumes the owner re-approves 7 days after every park (`RESUME_H`; the spec leaves this undefined), with about 4 to 5 parks in 5 years. Without a resume, BTC returns +4% and ETH -17%: the agent parks early in 2022 while holding the asset and rides the crash. This is the largest gap between the backtest and reality.
2. **Daily-close hour and fill latency:** a material part of the return depends on trading in the first hours after 00:00 UTC. Also, BTC's 00 UTC result is near the top of the distribution across close hours.
3. **Statistical weight:** the placebo result is only at the ~89th percentile, and within any single year the edge rarely beats constant exposure. The result depends on a few large trends (the 2022 bear and the 2025-26 decline).
4. **Reporting errors in RESULTS.md:** B&H max drawdown is given as "~77%" for BTC; it is actually 67.0% (hourly 67.4%). ETH is given as "~80%"; it is actually 74.0% daily and 76.7% hourly. Both overstate the benchmark's pain.
5. **Not modeled:** Base gas (about $0.005 to $0.05 per swap, roughly 2 to 20 bps on a $25 fill); MEV or slippage down to the 150 bps floor (the floor lets each fill lose up to 1.5%); real Chainlink rounds; and decision-model vetoes (the backtest assumes the model always agrees). The 50 bps case partly covers the first two.
6. **Live data hazard:** the bad Coinbase 1d candle on 2026-11-13 and the partial current-day bar (see §2).
7. **Process caveats:** the designers knew the 2024-26 bear outcome beforehand, and V2-B was chosen over V2-A after seeing OOS. Mitigating this, V2-B also led IS on return, and 50/3/60 sits mid-plateau.

## 7. Recommendation

**Adopt, with conditions.** The core rule is sound, simple, free of lookahead, and it holds across a broad plateau, start dates and costs. Conditions:

1. Present expectations with a risk-matched benchmark. Do not quote "+53%" or "beats buy-and-hold." Tell users it gives up much of the upside in bull years (2023-24: about +40-50% vs +120-155% for BTC).
2. Compute the daily close from hourly 23:00 UTC bars and cross-validate against the 1d candle; never use the forming bar. Execute promptly after 00:00 UTC.
3. Treat park and resume as a first-class UX flow: alert the owner, offer a one-tap resume, or offer an automatic exit to cash. Without resumes the backtest does not hold.
4. Watch fill cost against the 150 bps floor. Consider a tighter floor or a cost alert well below 100 bps.

**One-line risk statement for users:** "Weathervane follows the 50-day trend: it can lose money, it lags simply holding during strong rallies, choppy markets cause repeated small losses, and its past edge came from a few large trend moves that may not repeat."
