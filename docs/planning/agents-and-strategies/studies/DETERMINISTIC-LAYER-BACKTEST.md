# Frog Farm Farmhands: deterministic-layer backtest

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.
>
> **Partly superseded: this backtest covers the first roster (Hopper, Weathervane 1.1). The shipped roster is Weathervane (`regime-switch-2.0.0`) and Trench Digger; Hopper became an SDK example.**

Generated 2026-12-04 07:08 UTC by `<tmp>/ff-backtest/backtest.py` (python3 -I, stdlib only). Every number below is in `results.json`.

## Data

- **BTC**: 17880 hourly Coinbase closes, 2024-11-19 06:00 to 2026-12-04 06:00 UTC, 92025.45 -> 51420.03 (min 51261.12, max 126099.22). Stepped feed: 4228 rounds, max gap to the close 50.2 bps. Weathervane signals available from 2024-12-21 01:00.
- **ETH**: 17880 hourly Coinbase closes, 2024-11-19 06:00 to 2026-12-04 06:00 UTC, 3132.29 -> 1544.64 (min 1417.44, max 4932.77). Stepped feed: 6184 rounds, max gap to the close 50.3 bps. Weathervane signals available from 2024-12-21 01:00.
- Worst 30-day BTC window (lowest close-to-close return over 720 h): 2026-11-03 19:00 to 2026-12-03 20:00. It lies inside 2026Q4, so those two rows overlap. ETH uses its own worst window.

## What was simulated

- Ticks are hourly at each candle close; live Farmhands tick every 5 min (Hopper, Weathervane) or 15 min (Balancer).
- Oracle "stepped": a new round when the hourly close moves >= 0.5% from the last answer or after 24 h. Oracle "close": the hourly close itself.
- Cost "hedera": fills at oracle -0.5% each side (OracleSwapAdapter spreadBps 50); valuation, guards and floor use the oracle.
- Cost "mainnet": fills at the market (hourly close) -0.35% each side (0.30% pool fee + 0.05% slippage), floor and guards use the oracle. R28 limit 60 bps, G8 limit 85 bps. Owner gas 0.
- Vault floor: every fill must return >= oracle fair value -200 bps, else the transaction reverts (counted as floor_reverts).
- REF (real-market price) = the same Coinbase hourly close; there is no second venue, so REF never goes stale and R1/R1h only fire on missing history.
- News is assumed absent and healthy: R18/R18i/R19/R20/R23/R24/R25/R25h never fire and T6 = 0. Crowding T5 = 0 and DVOL unknown. This makes activity an upper bound.
- Decision model replaced by bounds: model_agrees (always confirms the almanac lean at p >= 0.92 with 4 strong checks, so R12 gives full size when firm and calm) and model_never (never confirms -> holds). almanac_only = Phase A. G7 is not modelled.
- Permits renew immediately at expiry with the same terms (fresh budget; sell-grant token caps reconverted at the oracle). Hopper: the owner tops the vault back up to 200 at each renewal. Balancer/Weathervane: the field is not topped up.
- Parking: trading stops, nothing is sold. "resume" variant: the owner re-approves 7 days later and all guard baselines (G1/G5/G6 reference value, G2 trips, G3 streak, G8 fill list) restart from that moment. "no-resume": parked until the end of the period.
- Book result = own trades only: net cash + units x oracle price at the end (spec definition). For Balancer this equals the field value minus the never-rebalanced seed. result_at_market values units at the market close.
- just_held (spec) = peak net deployed, bought at the hire price at the same cost, valued at the end. With renewals over long periods this compares against one lump sum at hire, which is a harsh benchmark for Hopper.
- max_drawdown_usd = largest peak-to-trough fall of the book result. churn_fees = 2 x cost x min(buy volume, sell volume). churn_burn = churn fees > 3% of all budget granted in the period. fees_turned_gain_into_loss = result < 0 but result + fees >= 0.
- Periods start a fresh hire at the period start; signals may use earlier data (warm-up). Weathervane cannot trade until 32 completed days of history exist (first possible tick in late Dec 2024), so 2024Q4 is mostly warm-up for it.
- Daily close = close of the 23:00 UTC candle; MA7/MA30/typ use completed days only (no look-ahead).
- **Blue Chip is not backtested.** No NVDA price history was supplied, and its rules depend on the NYSE session calendar, halts, earnings dates and a Base Chainlink feed history. Substituting BTC or ETH would test a different strategy. Its listed backtest plan (walk the Chainlink Coinbase NVDA feed via getRoundData) remains open.

Primary configuration: **BTC, Hedera adapter cost (oracle -0.5%), stepped oracle, permits renewed at expiry, parks resume after 7 days.** Other configurations are in the sensitivity tables and in results.json.

## Key findings (primary configuration unless stated)

1. **Nobody burned money on churn.** churn_burn (round-trip fees > 3% of budget granted) fired in 0 of 1800 period runs and in at most 0.0% of rolling windows; the highest fee bill in any single-permit window was 0.97% of that permit's budget. Fees are 0.5% (Hedera) or 0.35% (mainnet) of traded volume and volume is small. The losses below are BTC price exposure, not trading cost.
2. **Hopper behaves like holding BTC.** Full range with renewals: 1072 buys, 10720 deployed, result -4250.51 (BTC -44.1%). Against each permit's spend bought as a lump sum at that permit's start it differs by -2.25. 14-day windows: median -1.77, 5th percentile -29.19, worst -54.20, negative in 57.2%. It never parks (G1 is off; G8 cannot fire with a constant 50 bps spread). With the optional G1 on (-$30 since hire) and renewals, G1 parked it 30 times over 2 years; without resume it stops for good after 61 buys.
3. **Balancer (+-5) almost never trades.** From 50/50: 8 trades in 2 years, +0.26 vs never rebalancing, fees 0.39; 91.5% of 14-day windows have no trade. From 100% cash it makes its 4 setup buys and then carries ~$100 of BTC, and G2 (24 h book loss <= -$6, i.e. a ~6% BTC day) parks it in 12.6% of 14-day windows.
4. **Weathervane is a slow BTC accumulator; its result is mostly the BTC move.** From 250 cash over the full range (BTC -44.1%): almanac-only -45.82 (35 trades), model-always-agrees -46.79 (163 trades); just-held -58.34 / -73.52. In 7-day windows almanac-only trades in 49.0% of weeks, always-agrees in 71.8%; worst week -13.33 / -21.00.
5. **Weathervane's G2 (daily loss -$4.50) is the guard that fires most** once the position is built: at a 40-60% share of a $250 field the book holds $100-150 of BTC, so an ordinary 3-4.5% BTC day trips it. Full range almanac-only: 32 G2 pauses, parks: G2 9, G1 2. With the model always agreeing, G3 (3 losing trims in a row) adds parks: G3 11, G2 7, G1 3. Parking does not sell, so the book keeps tracking BTC while parked.
6. **Positive full-range book results (own trades vs the untraded seed) in the primary configuration: balancer_5050 +0.26, wv_40pct_model_agrees +12.24.** All others were negative or zero. The 40%-seeded Weathervane gain (258 trades) needs a model that always agrees and comes from one in-sample path; the almanac-only version of the same seed made -0.57.
7. **Some rules never fired in this emulation:** R1h/R7 (feed always within 50 bps of REF by construction), R28 (50 < 100, 35 < 60), G8 (0 parks in all runs), the vault floor (0 reverts), and every news rule (no news data). Their value cannot be measured with these inputs.
8. **Cost model (mainnet 0.35% vs Hedera 0.5%) and oracle model (stepped vs raw close) are second-order.** Largest full-range BTC spread across the four cost/oracle combinations: Hopper 45.98 (on ~10,700 deployed), Balancer 0.49, Weathervane 11.18. The Weathervane spread is path dependence: a different oracle shifts which hours trade and which guards trip, not fees. No Hopper or Balancer full-range result changes sign; the 40%-seeded almanac-only Weathervane sits near zero and does (-0.57 Hedera, +0.25 mainnet).
9. **ETH (same parameters, not a planned Weathervane market) is noisier:** 40%-seeded almanac-only +40.00 over 2 years, but from cash with the model always agreeing -46.96 with 71 G2 pauses, and 25.2% of 7-day windows include a park. The G2/G1 lines are sized for BTC volatility.
10. **The design note's backtest numbers reproduce** with this independent implementation (table below), with one exception: the Balancer full-range figure, because this run applies permit budgets, guards and starts at the first data hour rather than day 33.

### Design-note claims vs this run (BTC, Hedera cost, stepped oracle)

| Claim | Design note | This run |
|---|---|---|
| Hopper 14 d: median / p05 / worst / best / negative % | -1.77 / -29.33 / -54.20 / +53.36 / 57% | -1.77 / -29.19 / -54.20 / +53.36 / 57.2% |
| Hopper lump-sum "just held" median | -1.53 | -1.54 |
| Balancer +-5 from 50/50: 2-year trades / vs no-rebalance / cost | 11 / +1.12 / 0.52 | 8 / +0.26 / 0.39 (budgets + guards, from first hour) |
| Balancer 14 d trades median / max | 0 / 1 | 0 / 1 |
| WV almanac-only cash: trades med/mean/max, no-trade % | 0 / 3.1 / 12, 51% | 0 / 3.14 / 12, 51.0% |
| WV almanac-only cash: mean / p05 / worst, parked % | -0.23 / -3.71 / -13.33, 1.4% | -0.23 / -3.62 / -13.33, 1.4% |
| WV always-agrees cash: trades med/mean/max, no-trade % | 7 / 6.7 / 18, 28% | 7 / 6.63 / 18, 28.2% |
| WV always-agrees cash: mean / p05 / worst, >= held %, parked % | -0.42 / -7.24 / -21.00, 77%, 6% (G1 17, G2 21, G3 4) | -0.42 / -7.18 / -21.00, 77.4%, 6.0% (G1 17, G2 21, G3 4) |
| WV 40% seed always-agrees: trades med/mean, none %, p05, worst | 2.5 / 3.4, 37%, -1.94, -4.96 | 2 / 3.39, 36.7%, -1.89, -4.96 |
| WV 40% seed almanac-only: weeks with no trade | 77% | 77.1% |

Percentiles here interpolate linearly; small p05 differences come from that. The design note also says "G1 parks in 2.4% of weeks"; that is G1 alone (17 of 698), while 6% is any guard.

## Hopper (10 tUSDC every 6 h, 200 per 14-day permit, never sells)

Over the full range with renewals Hopper ran 54 permits, bought 1072 times and deployed 10720 tUSDC. Result -4250.51 vs a lump sum of the same peak deployment at hire -4744.12. Hopper never sells, so churn is zero by construction; its only cost is 0.5% per buy (53.60 in total).

| Period | BTC move | Result | Just held | vs held | Trades (b/s) | Fees | Max DD | Parks (guard) | G2 pauses | Churn burn |
|---|---:|---:|---:|---:|---:|---:|---:|---|---:|---|
| full | -44.1% | -4250.51 | -4744.12 | +493.61 | 1072 (1072/0) | 53.60 | 5441.17 | - | 0 | no |
| 2024Q4 (partial) | +1.4% | -33.38 | +6.15 | -39.53 | 63 (63/0) | 3.15 | 86.92 | - | 0 | no |
| 2025Q1 | -12.4% | -156.93 | -180.96 | +24.03 | 140 (140/0) | 7.00 | 232.00 | - | 0 | no |
| 2025Q2 | +29.7% | +140.54 | +418.17 | -277.63 | 140 (140/0) | 7.00 | 145.25 | - | 0 | no |
| 2025Q3 | +6.2% | -0.74 | +80.65 | -81.39 | 140 (140/0) | 7.00 | 117.88 | - | 0 | no |
| 2025Q4 | -23.4% | -178.62 | -335.68 | +157.05 | 140 (140/0) | 7.00 | 220.59 | - | 0 | no |
| 2026Q1 | -22.2% | -146.43 | -312.94 | +166.51 | 140 (140/0) | 7.00 | 210.95 | - | 0 | no |
| 2026Q2 | -14.3% | -239.28 | -203.45 | -35.83 | 140 (140/0) | 7.00 | 319.99 | - | 0 | no |
| 2026Q3 | +42.9% | +275.55 | +587.03 | -311.48 | 140 (140/0) | 7.00 | 97.16 | - | 0 | no |
| 2026Q4 (partial) | -38.4% | -299.46 | -386.08 | +86.62 | 100 (100/0) | 5.00 | 306.96 | - | 0 | no |
| worst30d | -33.9% | -112.04 | -167.84 | +55.80 | 49 (49/0) | 2.45 | 113.27 | - | 0 | no |

| Period | Result | Lump sum per permit (each permit's spend bought at that permit's start) | DCA minus lump |
|---|---:|---:|---:|
| full | -4250.51 | -4248.26 | -2.25 |
| 2024Q4 (partial) | -33.38 | -29.00 | -4.39 |
| 2025Q1 | -156.93 | -149.99 | -6.94 |
| 2025Q2 | +140.54 | +139.45 | +1.08 |
| 2025Q3 | -0.74 | -0.07 | -0.67 |
| 2025Q4 | -178.62 | -183.69 | +5.06 |
| 2026Q1 | -146.43 | -169.43 | +23.01 |
| 2026Q2 | -239.28 | -246.29 | +7.00 |
| 2026Q3 | +275.55 | +277.81 | -2.26 |
| 2026Q4 (partial) | -299.46 | -315.85 | +16.39 |
| worst30d | -112.04 | -122.61 | +10.58 |

"Just held" for Hopper (spec definition) is the whole peak deployment bought at hire. Over multi-permit periods that is a much larger lump sum on day 1, so the "vs held" column compares DCA with buying everything at the start, not with holding the same 200.

## Balancer (+-5 band, 25 step, field $200 at 50/50)

Result = field value minus the same seed never rebalanced (identical to the book result of its own trades).

| Period | BTC move | Result | Just held | vs held | Trades (b/s) | Fees | Max DD | Parks (guard) | G2 pauses | Churn burn |
|---|---:|---:|---:|---:|---:|---:|---:|---|---:|---|
| full | -44.1% | +0.26 | -7.60 | +7.86 | 8 (5/3) | 0.39 | 7.65 | - | 0 | no |
| 2024Q4 (partial) | +1.4% | +0.00 | +0.00 | +0.00 | 0 (0/0) | 0.00 | 0.00 | - | 0 | no |
| 2025Q1 | -12.4% | +0.00 | +0.00 | +0.00 | 0 (0/0) | 0.00 | 0.00 | - | 0 | no |
| 2025Q2 | +29.7% | -0.81 | +0.00 | -0.81 | 1 (0/1) | 0.06 | 1.27 | - | 0 | no |
| 2025Q3 | +6.2% | +0.00 | +0.00 | +0.00 | 0 (0/0) | 0.00 | 0.00 | - | 0 | no |
| 2025Q4 | -23.4% | -0.64 | -2.20 | +1.56 | 1 (1/0) | 0.05 | 1.30 | - | 0 | no |
| 2026Q1 | -22.2% | -0.44 | -2.06 | +1.61 | 1 (1/0) | 0.05 | 1.25 | - | 0 | no |
| 2026Q2 | -14.3% | +0.00 | +0.00 | +0.00 | 0 (0/0) | 0.00 | 0.00 | - | 0 | no |
| 2026Q3 | +42.9% | -1.90 | +0.00 | -1.90 | 1 (0/1) | 0.06 | 2.47 | - | 0 | no |
| 2026Q4 (partial) | -38.4% | -2.94 | -6.77 | +3.83 | 2 (2/0) | 0.09 | 3.54 | - | 0 | no |
| worst30d | -33.9% | -1.84 | -6.11 | +4.27 | 2 (2/0) | 0.09 | 2.10 | - | 0 | no |

Full range: time inside the 45-55% band 100.0%, field 200.00 -> 156.29 (never rebalanced: 156.03), field max drawdown 34.5%.

## Weathervane, Phase A almanac-only, seed 250 tUSDC cash

| Period | BTC move | Result | Just held | vs held | Trades (b/s) | Fees | Max DD | Parks (guard) | G2 pauses | Churn burn |
|---|---:|---:|---:|---:|---:|---:|---:|---|---:|---|
| full | -44.1% | -45.82 | -58.34 | +12.52 | 35 (22/13) | 1.66 | 72.54 | G2 9, G1 2 | 32 | no |
| 2024Q4 (partial) | +1.4% | -4.50 | +1.17 | -5.67 | 12 (12/0) | 0.60 | 8.99 | - | 0 | no |
| 2025Q1 | -12.4% | -14.07 | -13.43 | -0.63 | 13 (11/2) | 0.62 | 31.83 | G2 3, G1 1 | 7 | no |
| 2025Q2 | +29.7% | +29.44 | +29.87 | -0.43 | 12 (10/2) | 0.60 | 13.12 | G2 1 | 5 | no |
| 2025Q3 | +6.2% | +2.66 | +2.88 | -0.22 | 5 (5/0) | 0.25 | 6.18 | - | 0 | no |
| 2025Q4 | -23.4% | -26.26 | -28.77 | +2.51 | 17 (13/4) | 0.83 | 31.23 | G1 2, G3 1 | 4 | no |
| 2026Q1 | -22.2% | -16.47 | -26.82 | +10.35 | 12 (12/0) | 0.60 | 21.45 | G1 1 | 3 | no |
| 2026Q2 | -14.3% | -17.69 | -14.53 | -3.16 | 10 (10/0) | 0.50 | 30.35 | G1 1 | 1 | no |
| 2026Q3 | +42.9% | +28.67 | +37.74 | -9.07 | 9 (9/0) | 0.45 | 8.48 | - | 2 | no |
| 2026Q4 (partial) | -38.4% | -1.70 | -7.72 | +6.02 | 2 (2/0) | 0.10 | 1.80 | - | 0 | no |
| worst30d | -33.9% | -1.80 | -6.85 | +5.05 | 2 (2/0) | 0.10 | 1.80 | - | 0 | no |

## Weathervane, model ALWAYS agrees (upper bound), seed 250 tUSDC cash

| Period | BTC move | Result | Just held | vs held | Trades (b/s) | Fees | Max DD | Parks (guard) | G2 pauses | Churn burn |
|---|---:|---:|---:|---:|---:|---:|---:|---|---:|---|
| full | -44.1% | -46.79 | -73.52 | +26.74 | 163 (84/79) | 8.13 | 74.51 | G3 11, G2 7, G1 3 | 31 | no |
| 2024Q4 (partial) | +1.4% | -4.76 | +1.46 | -6.23 | 17 (12/5) | 1.00 | 8.43 | - | 1 | no |
| 2025Q1 | -12.4% | -15.53 | -19.39 | +3.86 | 36 (24/12) | 1.78 | 36.27 | G3 2, G2 2, G1 2 | 6 | no |
| 2025Q2 | +29.7% | +25.74 | +38.65 | -12.91 | 25 (16/9) | 1.38 | 16.21 | G2 3 | 6 | no |
| 2025Q3 | +6.2% | +3.72 | +5.18 | -1.47 | 10 (9/1) | 0.48 | 13.47 | - | 1 | no |
| 2025Q4 | -23.4% | -36.20 | -33.64 | -2.56 | 26 (19/7) | 1.32 | 41.66 | G1 3, G3 2 | 3 | no |
| 2026Q1 | -22.2% | -20.81 | -33.57 | +12.76 | 28 (19/9) | 1.45 | 30.02 | G1 1, G3 3 | 3 | no |
| 2026Q2 | -14.3% | -15.54 | -20.38 | +4.84 | 31 (21/10) | 1.53 | 37.36 | G2 2 | 6 | no |
| 2026Q3 | +42.9% | +45.75 | +60.42 | -14.67 | 27 (17/10) | 1.37 | 12.92 | G2 1 | 4 | no |
| 2026Q4 (partial) | -38.4% | -11.71 | -27.03 | +15.31 | 7 (7/0) | 0.35 | 14.16 | G1 1 | 2 | no |
| worst30d | -33.9% | -12.05 | -23.98 | +11.93 | 7 (7/0) | 0.35 | 14.16 | G1 1 | 2 | no |

Weathervane with the model NEVER agreeing (lower bound) makes 0 trades in every period and configuration (result 0.00): with the S5b gate and R9-R11 nothing else can open a trade. Verified in results.json (`wv_*_model_never`).

## Sensitivity: full range, BTC, every configuration

| Strategy | Cost | Oracle | Resume | Result | vs held | Trades | Fees | Max DD | Parks | Floor reverts | Churn burn |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| hopper | hedera | stepped | 7d | -4250.51 | +493.61 | 1072 | 53.60 | 5441.17 | - | 0 | no |
| hopper | hedera | stepped | never | -4250.51 | +493.61 | 1072 | 53.60 | 5441.17 | - | 0 | no |
| hopper | hedera | close | 7d | -4267.77 | +492.29 | 1072 | 53.60 | 5440.73 | - | 0 | no |
| hopper | hedera | close | never | -4267.77 | +492.29 | 1072 | 53.60 | 5440.73 | - | 0 | no |
| hopper | mainnet | stepped | 7d | -4240.76 | +494.35 | 1072 | 37.52 | 5439.72 | - | 0 | no |
| hopper | mainnet | stepped | never | -4240.76 | +494.35 | 1072 | 37.52 | 5439.72 | - | 0 | no |
| hopper | mainnet | close | 7d | -4258.04 | +493.03 | 1072 | 37.52 | 5439.72 | - | 0 | no |
| hopper | mainnet | close | never | -4258.04 | +493.03 | 1072 | 37.52 | 5439.72 | - | 0 | no |
| hopper_G1on | hedera | stepped | 7d | -3776.72 | +254.90 | 911 | 45.55 | 4810.60 | G1 30 | 0 | no |
| hopper_G1on | hedera | stepped | never | -291.52 | -21.57 | 61 | 3.05 | 462.29 | G1 1 | 0 | no |
| hopper_G1on | hedera | close | 7d | -3814.76 | +230.40 | 911 | 45.55 | 4834.12 | G1 28 | 0 | no |
| hopper_G1on | hedera | close | never | -292.41 | -21.55 | 61 | 3.05 | 462.23 | G1 1 | 0 | no |
| hopper_G1on | mainnet | stepped | 7d | -3768.78 | +255.18 | 911 | 31.89 | 4810.46 | G1 30 | 0 | no |
| hopper_G1on | mainnet | stepped | never | -291.08 | -21.64 | 61 | 2.13 | 462.92 | G1 1 | 0 | no |
| hopper_G1on | mainnet | close | 7d | -3806.78 | +230.75 | 911 | 31.89 | 4834.14 | G1 28 | 0 | no |
| hopper_G1on | mainnet | close | never | -291.93 | -21.58 | 61 | 2.13 | 462.92 | G1 1 | 0 | no |
| balancer_5050 | hedera | stepped | 7d | +0.26 | +7.86 | 8 | 0.39 | 7.65 | - | 0 | no |
| balancer_5050 | hedera | stepped | never | +0.26 | +7.86 | 8 | 0.39 | 7.65 | - | 0 | no |
| balancer_5050 | hedera | close | 7d | +0.22 | +7.84 | 8 | 0.39 | 7.65 | - | 0 | no |
| balancer_5050 | hedera | close | never | +0.22 | +7.84 | 8 | 0.39 | 7.65 | - | 0 | no |
| balancer_5050 | mainnet | stepped | 7d | +0.36 | +7.93 | 8 | 0.27 | 7.66 | - | 0 | no |
| balancer_5050 | mainnet | stepped | never | +0.36 | +7.93 | 8 | 0.27 | 7.66 | - | 0 | no |
| balancer_5050 | mainnet | close | 7d | +0.32 | +7.91 | 8 | 0.27 | 7.66 | - | 0 | no |
| balancer_5050 | mainnet | close | never | +0.32 | +7.91 | 8 | 0.27 | 7.66 | - | 0 | no |
| balancer_cash | hedera | stepped | 7d | -43.63 | +8.82 | 12 | 0.91 | 81.37 | G2 7 | 0 | no |
| balancer_cash | hedera | stepped | never | -44.25 | +0.00 | 4 | 0.50 | 80.92 | G2 1 | 0 | no |
| balancer_cash | hedera | close | 7d | -43.54 | +9.02 | 12 | 0.91 | 81.52 | G2 8 | 0 | no |
| balancer_cash | hedera | close | never | -44.28 | +0.13 | 4 | 0.50 | 81.10 | G2 1 | 0 | no |
| balancer_cash | mainnet | stepped | 7d | -43.14 | +9.11 | 12 | 0.64 | 81.53 | G2 7 | 0 | no |
| balancer_cash | mainnet | stepped | never | -44.04 | +0.13 | 4 | 0.35 | 81.22 | G2 1 | 0 | no |
| balancer_cash | mainnet | close | 7d | -43.34 | +9.08 | 12 | 0.64 | 81.53 | G2 8 | 0 | no |
| balancer_cash | mainnet | close | never | -44.19 | +0.13 | 4 | 0.35 | 81.22 | G2 1 | 0 | no |
| wv_cash_almanac_only | hedera | stepped | 7d | -45.82 | +12.52 | 35 | 1.66 | 72.54 | G2 9, G1 2 | 0 | no |
| wv_cash_almanac_only | hedera | stepped | never | -48.30 | +4.80 | 20 | 0.98 | 81.29 | G2 1 | 0 | no |
| wv_cash_almanac_only | hedera | close | 7d | -46.35 | +7.75 | 33 | 1.56 | 72.90 | G2 9, G1 2 | 0 | no |
| wv_cash_almanac_only | hedera | close | never | -48.47 | +4.82 | 20 | 0.98 | 81.29 | G2 1 | 0 | no |
| wv_cash_almanac_only | mainnet | stepped | 7d | -45.38 | +12.74 | 35 | 1.17 | 72.47 | G2 9, G1 2 | 0 | no |
| wv_cash_almanac_only | mainnet | stepped | never | -48.07 | +4.93 | 20 | 0.69 | 81.38 | G2 1 | 0 | no |
| wv_cash_almanac_only | mainnet | close | 7d | -45.95 | +7.94 | 33 | 1.09 | 72.85 | G2 9, G1 2 | 0 | no |
| wv_cash_almanac_only | mainnet | close | never | -48.22 | +4.96 | 20 | 0.69 | 81.38 | G2 1 | 0 | no |
| wv_cash_model_agrees | hedera | stepped | 7d | -46.79 | +26.74 | 163 | 8.13 | 74.51 | G3 11, G2 7, G1 3 | 0 | no |
| wv_cash_model_agrees | hedera | stepped | never | -54.00 | +12.38 | 28 | 1.53 | 89.04 | G3 1 | 0 | no |
| wv_cash_model_agrees | hedera | close | 7d | -47.82 | +26.25 | 158 | 7.93 | 74.11 | G3 11, G2 7, G1 3 | 0 | no |
| wv_cash_model_agrees | hedera | close | never | -43.14 | +23.47 | 18 | 1.05 | 68.64 | G3 1 | 0 | no |
| wv_cash_model_agrees | mainnet | stepped | 7d | -45.34 | +27.72 | 158 | 5.55 | 73.12 | G3 11, G2 7, G1 3 | 0 | no |
| wv_cash_model_agrees | mainnet | stepped | never | -42.82 | +23.43 | 18 | 0.73 | 68.85 | G3 1 | 0 | no |
| wv_cash_model_agrees | mainnet | close | 7d | -44.28 | +29.10 | 158 | 5.55 | 73.21 | G3 11, G2 7, G1 5 | 0 | no |
| wv_cash_model_agrees | mainnet | close | never | -42.93 | +23.55 | 18 | 0.74 | 68.82 | G3 1 | 0 | no |
| wv_cash_model_never | hedera | stepped | 7d | +0.00 | +0.00 | 0 | 0.00 | 0.00 | - | 0 | no |
| wv_cash_model_never | hedera | stepped | never | +0.00 | +0.00 | 0 | 0.00 | 0.00 | - | 0 | no |
| wv_cash_model_never | hedera | close | 7d | +0.00 | +0.00 | 0 | 0.00 | 0.00 | - | 0 | no |
| wv_cash_model_never | hedera | close | never | +0.00 | +0.00 | 0 | 0.00 | 0.00 | - | 0 | no |
| wv_cash_model_never | mainnet | stepped | 7d | +0.00 | +0.00 | 0 | 0.00 | 0.00 | - | 0 | no |
| wv_cash_model_never | mainnet | stepped | never | +0.00 | +0.00 | 0 | 0.00 | 0.00 | - | 0 | no |
| wv_cash_model_never | mainnet | close | 7d | +0.00 | +0.00 | 0 | 0.00 | 0.00 | - | 0 | no |
| wv_cash_model_never | mainnet | close | never | +0.00 | +0.00 | 0 | 0.00 | 0.00 | - | 0 | no |
| wv_40pct_almanac_only | hedera | stepped | 7d | -0.57 | +16.26 | 51 | 2.45 | 11.55 | G3 2, G6 1 | 0 | no |
| wv_40pct_almanac_only | hedera | stepped | never | +0.93 | +14.20 | 21 | 1.03 | 8.69 | G3 1 | 0 | no |
| wv_40pct_almanac_only | hedera | close | 7d | -0.59 | +16.44 | 51 | 2.45 | 11.65 | G3 2, G6 1 | 0 | no |
| wv_40pct_almanac_only | hedera | close | never | +1.02 | +14.34 | 21 | 1.03 | 8.66 | G3 1 | 0 | no |
| wv_40pct_almanac_only | mainnet | stepped | 7d | +0.25 | +16.80 | 51 | 1.72 | 11.67 | G3 2, G6 1 | 0 | no |
| wv_40pct_almanac_only | mainnet | stepped | never | +1.31 | +14.56 | 21 | 0.72 | 8.44 | G3 1 | 0 | no |
| wv_40pct_almanac_only | mainnet | close | 7d | +0.20 | +16.89 | 51 | 1.72 | 11.71 | G3 2, G6 1 | 0 | no |
| wv_40pct_almanac_only | mainnet | close | never | +1.31 | +14.61 | 21 | 0.72 | 8.45 | G3 1 | 0 | no |
| wv_40pct_model_agrees | hedera | stepped | 7d | +12.24 | +54.78 | 258 | 12.95 | 14.44 | G6 2, G3 16, G2 1 | 0 | no |
| wv_40pct_model_agrees | hedera | stepped | never | +12.43 | +47.84 | 19 | 0.93 | 13.74 | G6 1 | 0 | no |
| wv_40pct_model_agrees | hedera | close | 7d | +13.47 | +55.79 | 257 | 12.95 | 12.96 | G6 2, G3 17 | 0 | no |
| wv_40pct_model_agrees | hedera | close | never | +12.47 | +47.99 | 19 | 0.93 | 13.74 | G6 1 | 0 | no |
| wv_40pct_model_agrees | mainnet | stepped | 7d | +16.65 | +57.88 | 257 | 9.07 | 12.46 | G6 2, G3 16 | 0 | no |
| wv_40pct_model_agrees | mainnet | stepped | never | +12.70 | +48.04 | 19 | 0.65 | 13.68 | G6 1 | 0 | no |
| wv_40pct_model_agrees | mainnet | close | 7d | +16.81 | +58.12 | 257 | 9.07 | 12.56 | G6 2, G3 16 | 0 | no |
| wv_40pct_model_agrees | mainnet | close | never | +12.74 | +48.20 | 19 | 0.65 | 13.68 | G6 1 | 0 | no |
| wv_40pct_model_never | hedera | stepped | 7d | +0.00 | +0.00 | 0 | 0.00 | 0.00 | - | 0 | no |
| wv_40pct_model_never | hedera | stepped | never | +0.00 | +0.00 | 0 | 0.00 | 0.00 | - | 0 | no |
| wv_40pct_model_never | hedera | close | 7d | +0.00 | +0.00 | 0 | 0.00 | 0.00 | - | 0 | no |
| wv_40pct_model_never | hedera | close | never | +0.00 | +0.00 | 0 | 0.00 | 0.00 | - | 0 | no |
| wv_40pct_model_never | mainnet | stepped | 7d | +0.00 | +0.00 | 0 | 0.00 | 0.00 | - | 0 | no |
| wv_40pct_model_never | mainnet | stepped | never | +0.00 | +0.00 | 0 | 0.00 | 0.00 | - | 0 | no |
| wv_40pct_model_never | mainnet | close | 7d | +0.00 | +0.00 | 0 | 0.00 | 0.00 | - | 0 | no |
| wv_40pct_model_never | mainnet | close | never | +0.00 | +0.00 | 0 | 0.00 | 0.00 | - | 0 | no |

### Single permit, no renewal (hired at the first data hour, stepped oracle)

One permit, then idle until Dec 2026. Weathervane shows 0 trades because its 7-day permit expires before its 32-day signal warm-up ends; Balancer 50/50 never leaves the band in its 14 days. The rolling-window table below is the informative single-permit view.

| Strategy | Cost | Result | Trades | Fees | Parks |
|---|---|---:|---:|---:|---|
| hopper | hedera | -93.31 | 20 | 1.00 | - |
| hopper | mainnet | -93.20 | 20 | 0.70 | - |
| hopper_G1on | hedera | -93.31 | 20 | 1.00 | - |
| hopper_G1on | mainnet | -93.20 | 20 | 0.70 | - |
| balancer_5050 | hedera | +0.00 | 0 | 0.00 | - |
| balancer_5050 | mainnet | +0.00 | 0 | 0.00 | - |
| balancer_cash | hedera | -44.25 | 4 | 0.50 | - |
| balancer_cash | mainnet | -44.04 | 4 | 0.35 | - |
| wv_cash_almanac_only | hedera | +0.00 | 0 | 0.00 | - |
| wv_cash_almanac_only | mainnet | +0.00 | 0 | 0.00 | - |
| wv_cash_model_agrees | hedera | +0.00 | 0 | 0.00 | - |
| wv_cash_model_agrees | mainnet | +0.00 | 0 | 0.00 | - |
| wv_cash_model_never | hedera | +0.00 | 0 | 0.00 | - |
| wv_cash_model_never | mainnet | +0.00 | 0 | 0.00 | - |
| wv_40pct_almanac_only | hedera | +0.00 | 0 | 0.00 | - |
| wv_40pct_almanac_only | mainnet | +0.00 | 0 | 0.00 | - |
| wv_40pct_model_agrees | hedera | +0.00 | 0 | 0.00 | - |
| wv_40pct_model_agrees | mainnet | +0.00 | 0 | 0.00 | - |
| wv_40pct_model_never | hedera | +0.00 | 0 | 0.00 | - |
| wv_40pct_model_never | mainnet | +0.00 | 0 | 0.00 | - |

## ETH (robustness check with unchanged parameters; Hopper/Balancer WETH variants are planned for Base)

| Strategy | Cost | Period | ETH move | Result | vs held | Trades | Fees | Max DD | Parks |
|---|---|---|---:|---:|---:|---:|---:|---:|---|
| hopper | hedera | full | -50.7% | -4075.19 | +1384.85 | 1072 | 53.60 | 7753.54 | - |
| hopper | hedera | worst30d | -44.7% | -173.39 | +46.89 | 49 | 2.45 | 187.71 | - |
| hopper | mainnet | full | -50.7% | -4064.96 | +1387.14 | 1072 | 37.52 | 7754.67 | - |
| hopper | mainnet | worst30d | -44.7% | -172.92 | +46.95 | 49 | 1.71 | 187.44 | - |
| balancer_5050 | hedera | full | -50.7% | +8.26 | +21.57 | 21 | 1.06 | 12.60 | - |
| balancer_5050 | hedera | worst30d | -44.7% | -4.39 | +4.09 | 2 | 0.09 | 4.42 | - |
| balancer_5050 | mainnet | full | -50.7% | +8.52 | +21.79 | 21 | 0.74 | 12.65 | - |
| balancer_5050 | mainnet | worst30d | -44.7% | -4.36 | +4.10 | 2 | 0.07 | 4.42 | - |
| balancer_cash | hedera | full | -50.7% | -41.18 | +23.83 | 24 | 1.58 | 111.68 | G2 18 |
| balancer_cash | hedera | worst30d | -44.7% | -47.43 | +1.68 | 5 | 0.55 | 50.11 | G2 1 |
| balancer_cash | mainnet | full | -50.7% | -40.60 | +24.23 | 24 | 1.11 | 111.88 | G2 18 |
| balancer_cash | mainnet | worst30d | -44.7% | -47.31 | +1.67 | 5 | 0.38 | 50.15 | G2 1 |
| wv_cash_almanac_only | hedera | full | -50.7% | -19.81 | +45.53 | 47 | 2.21 | 102.97 | G2 27, G1 5, G3 1 |
| wv_cash_almanac_only | hedera | worst30d | -44.7% | -45.54 | +3.91 | 11 | 0.55 | 51.91 | G2 2 |
| wv_cash_almanac_only | mainnet | full | -50.7% | -19.15 | +46.04 | 47 | 1.55 | 102.76 | G2 27, G1 5, G3 1 |
| wv_cash_almanac_only | mainnet | worst30d | -44.7% | -45.44 | +3.92 | 11 | 0.39 | 51.96 | G2 2 |
| wv_cash_model_agrees | hedera | full | -50.7% | -46.96 | +36.23 | 236 | 12.08 | 124.60 | G2 29, G3 14, G1 1 |
| wv_cash_model_agrees | hedera | worst30d | -44.7% | -57.97 | +6.18 | 20 | 1.11 | 64.18 | G2 2 |
| wv_cash_model_agrees | mainnet | full | -50.7% | -43.29 | +39.60 | 238 | 8.53 | 123.62 | G2 29, G3 14, G1 1 |
| wv_cash_model_agrees | mainnet | worst30d | -44.7% | -57.65 | +6.32 | 20 | 0.78 | 64.28 | G2 2 |
| wv_40pct_almanac_only | hedera | full | -50.7% | +40.00 | +77.22 | 161 | 7.88 | 44.58 | G3 6, G1 2, G2 2 |
| wv_40pct_almanac_only | hedera | worst30d | -44.7% | -7.67 | +1.32 | 2 | 0.10 | 8.10 | - |
| wv_40pct_almanac_only | mainnet | full | -50.7% | +41.81 | +76.00 | 161 | 5.51 | 45.56 | G3 4, G1 2, G2 3 |
| wv_40pct_almanac_only | mainnet | worst30d | -44.7% | -7.66 | +1.32 | 2 | 0.07 | 8.11 | - |
| wv_40pct_model_agrees | hedera | full | -50.7% | +6.72 | +60.81 | 553 | 28.05 | 28.79 | G6 4, G3 32, G2 2, G1 1 |
| wv_40pct_model_agrees | hedera | worst30d | -44.7% | -13.10 | +19.17 | 25 | 1.42 | 18.05 | G3 1 |
| wv_40pct_model_agrees | mainnet | full | -50.7% | +16.61 | +68.32 | 569 | 20.18 | 30.24 | G6 4, G3 30, G2 3, G1 1 |
| wv_40pct_model_agrees | mainnet | worst30d | -44.7% | -9.03 | +23.13 | 26 | 1.03 | 14.30 | G3 1 |

## Rolling single-permit windows (daily starts, one permit term each, stepped oracle)

Hopper and Balancer: 14-day windows. Weathervane: 7-day windows. Same start set as the design note (from day 33).

| Asset | Strategy | Cost | Windows | Trades med/mean/max | No-trade % | Result med | mean | p05 | min | max | Neg % | >= held % | Parked % (by guard) | Churn burn % |
|---|---|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|
| BTC | hopper | hedera | 698 | 20 / 20.00 / 20 | 0.0 | -1.77 | -1.99 | -29.19 | -54.20 | +53.36 | 57.2 | 51.4 | 0.0 | 0.0 |
| BTC | hopper | mainnet | 698 | 20 / 20.00 / 20 | 0.0 | -1.51 | -1.71 | -28.96 | -54.06 | +53.63 | 56.4 | 51.7 | 0.0 | 0.0 |
| BTC | hopper_G1on | hedera | 698 | 20 / 20.00 / 20 | 0.0 | -1.77 | -1.99 | -29.19 | -54.20 | +53.36 | 57.2 | 51.4 | 0.1 (G1 1) | 0.0 |
| BTC | hopper_G1on | mainnet | 698 | 20 / 20.00 / 20 | 0.0 | -1.51 | -1.71 | -28.96 | -54.06 | +53.63 | 56.4 | 51.7 | 0.1 (G1 1) | 0.0 |
| BTC | balancer_5050 | hedera | 698 | 0 / 0.08 / 1 | 91.5 | +0.00 | +0.01 | +0.00 | -1.06 | +1.44 | 3.0 | 99.6 | 0.0 | 0.0 |
| BTC | balancer_5050 | mainnet | 698 | 0 / 0.08 / 1 | 91.5 | +0.00 | +0.01 | +0.00 | -1.05 | +1.46 | 2.7 | 99.7 | 0.0 | 0.0 |
| BTC | balancer_cash | hedera | 698 | 4 / 4.04 / 5 | 0.0 | -0.78 | -1.09 | -16.23 | -27.69 | +25.86 | 56.2 | 76.5 | 12.6 (G2 88) | 0.0 |
| BTC | balancer_cash | mainnet | 698 | 4 / 4.04 / 5 | 0.0 | -0.74 | -0.96 | -16.12 | -27.49 | +26.20 | 55.0 | 52.7 | 12.6 (G2 88) | 0.0 |
| BTC | wv_cash_almanac_only | hedera | 698 | 0 / 3.14 / 12 | 51.0 | +0.00 | -0.23 | -3.62 | -13.33 | +7.67 | 27.9 | 89.1 | 1.4 (G2 9, G1 1) | 0.0 |
| BTC | wv_cash_almanac_only | mainnet | 698 | 0 / 3.14 / 12 | 51.0 | +0.00 | -0.17 | -3.51 | -13.28 | +7.80 | 26.1 | 89.4 | 1.4 (G2 9, G1 1) | 0.0 |
| BTC | wv_cash_model_agrees | hedera | 698 | 7 / 6.63 / 18 | 28.2 | +0.00 | -0.42 | -7.18 | -21.00 | +10.91 | 37.7 | 77.4 | 6.0 (G3 4, G1 17, G2 21) | 0.0 |
| BTC | wv_cash_model_agrees | mainnet | 698 | 7 / 6.64 / 18 | 28.2 | +0.00 | -0.29 | -6.83 | -20.99 | +10.97 | 36.2 | 77.7 | 5.9 (G3 4, G1 17, G2 20) | 0.0 |
| BTC | wv_cash_model_never | hedera | 698 | 0 / 0.00 / 0 | 100.0 | +0.00 | +0.00 | +0.00 | +0.00 | +0.00 | 0.0 | 100.0 | 0.0 | 0.0 |
| BTC | wv_cash_model_never | mainnet | 698 | 0 / 0.00 / 0 | 100.0 | +0.00 | +0.00 | +0.00 | +0.00 | +0.00 | 0.0 | 100.0 | 0.0 | 0.0 |
| BTC | wv_40pct_almanac_only | hedera | 698 | 0 / 0.58 / 7 | 77.1 | +0.00 | +0.04 | -0.39 | -1.74 | +2.29 | 9.6 | 93.0 | 0.0 | 0.0 |
| BTC | wv_40pct_almanac_only | mainnet | 698 | 0 / 0.58 / 7 | 77.1 | +0.00 | +0.05 | -0.34 | -1.68 | +2.37 | 8.9 | 93.7 | 0.0 | 0.0 |
| BTC | wv_40pct_model_agrees | hedera | 698 | 2 / 3.39 / 17 | 36.7 | +0.00 | -0.15 | -1.89 | -4.96 | +2.93 | 34.0 | 77.2 | 2.4 (G3 17) | 0.0 |
| BTC | wv_40pct_model_agrees | mainnet | 698 | 2 / 3.40 / 17 | 36.7 | +0.00 | -0.09 | -1.74 | -4.86 | +3.23 | 32.2 | 78.4 | 2.3 (G3 16) | 0.0 |
| BTC | wv_40pct_model_never | hedera | 698 | 0 / 0.00 / 0 | 100.0 | +0.00 | +0.00 | +0.00 | +0.00 | +0.00 | 0.0 | 100.0 | 0.0 | 0.0 |
| BTC | wv_40pct_model_never | mainnet | 698 | 0 / 0.00 / 0 | 100.0 | +0.00 | +0.00 | +0.00 | +0.00 | +0.00 | 0.0 | 100.0 | 0.0 | 0.0 |
| ETH | hopper | hedera | 698 | 20 / 20.00 / 20 | 0.0 | -2.65 | -1.86 | -38.33 | -70.64 | +91.42 | 56.3 | 52.1 | 0.0 | 0.0 |
| ETH | hopper | mainnet | 698 | 20 / 20.00 / 20 | 0.0 | -2.28 | -1.58 | -38.09 | -70.43 | +91.88 | 55.6 | 52.0 | 0.0 | 0.0 |
| ETH | hopper_G1on | hedera | 698 | 20 / 20.00 / 20 | 0.0 | -2.65 | -1.87 | -38.33 | -70.64 | +91.42 | 56.3 | 52.1 | 0.7 (G1 5) | 0.0 |
| ETH | hopper_G1on | mainnet | 698 | 20 / 20.00 / 20 | 0.0 | -2.28 | -1.58 | -38.09 | -70.43 | +91.88 | 55.6 | 52.0 | 0.6 (G1 4) | 0.0 |
| ETH | balancer_5050 | hedera | 698 | 0 / 0.25 / 2 | 76.1 | +0.00 | -0.05 | -0.85 | -2.37 | +1.61 | 13.5 | 93.4 | 0.0 | 0.0 |
| ETH | balancer_5050 | mainnet | 698 | 0 / 0.25 / 2 | 76.1 | +0.00 | -0.04 | -0.84 | -2.35 | +1.63 | 13.2 | 93.4 | 0.0 | 0.0 |
| ETH | balancer_cash | hedera | 698 | 4 / 4.16 / 6 | 0.0 | -1.88 | -1.08 | -21.48 | -36.08 | +45.35 | 55.7 | 62.0 | 34.8 (G2 243) | 0.0 |
| ETH | balancer_cash | mainnet | 698 | 4 / 4.16 / 6 | 0.0 | -1.70 | -0.93 | -21.44 | -36.00 | +45.63 | 55.0 | 51.6 | 35.1 (G2 245) | 0.0 |
| ETH | wv_cash_almanac_only | hedera | 698 | 7 / 5.74 / 17 | 24.4 | +0.00 | -0.31 | -8.33 | -20.85 | +35.00 | 40.0 | 84.1 | 10.2 (G1 17, G2 54) | 0.0 |
| ETH | wv_cash_almanac_only | mainnet | 698 | 7 / 5.73 / 15 | 24.4 | +0.00 | -0.22 | -8.20 | -20.69 | +34.99 | 38.4 | 84.5 | 9.5 (G1 20, G2 46) | 0.0 |
| ETH | wv_cash_model_agrees | hedera | 698 | 10 / 9.55 / 19 | 3.6 | -0.03 | -0.64 | -12.85 | -30.82 | +36.99 | 50.1 | 70.8 | 25.2 (G3 18, G2 107, G1 51) | 0.0 |
| ETH | wv_cash_model_agrees | mainnet | 698 | 10 / 9.56 / 19 | 3.6 | +0.00 | -0.45 | -12.59 | -30.55 | +37.29 | 48.3 | 71.6 | 24.6 (G3 16, G2 109, G1 47) | 0.0 |
| ETH | wv_cash_model_never | hedera | 698 | 0 / 0.00 / 0 | 100.0 | +0.00 | +0.00 | +0.00 | +0.00 | +0.00 | 0.0 | 100.0 | 0.0 | 0.0 |
| ETH | wv_cash_model_never | mainnet | 698 | 0 / 0.00 / 0 | 100.0 | +0.00 | +0.00 | +0.00 | +0.00 | +0.00 | 0.0 | 100.0 | 0.0 | 0.0 |
| ETH | wv_40pct_almanac_only | hedera | 698 | 1 / 1.92 / 15 | 46.6 | +0.00 | +0.27 | -1.53 | -3.36 | +9.45 | 20.1 | 84.2 | 0.0 | 0.0 |
| ETH | wv_40pct_almanac_only | mainnet | 698 | 1 / 1.92 / 15 | 46.6 | +0.00 | +0.30 | -1.48 | -3.21 | +9.60 | 19.1 | 84.8 | 0.0 | 0.0 |
| ETH | wv_40pct_model_agrees | hedera | 698 | 8 / 7.72 / 26 | 2.6 | +0.12 | -0.04 | -4.46 | -14.73 | +10.69 | 44.1 | 69.9 | 9.7 (G3 56, G6 8, G2 3, G1 1) | 0.0 |
| ETH | wv_40pct_model_agrees | mainnet | 698 | 8 / 7.76 / 26 | 2.6 | +0.24 | +0.10 | -4.39 | -14.61 | +10.93 | 41.3 | 70.8 | 8.5 (G3 47, G6 8, G2 3, G1 1) | 0.0 |
| ETH | wv_40pct_model_never | hedera | 698 | 0 / 0.00 / 0 | 100.0 | +0.00 | +0.00 | +0.00 | +0.00 | +0.00 | 0.0 | 100.0 | 0.0 | 0.0 |
| ETH | wv_40pct_model_never | mainnet | 698 | 0 / 0.00 / 0 | 100.0 | +0.00 | +0.00 | +0.00 | +0.00 | +0.00 | 0.0 | 100.0 | 0.0 | 0.0 |

Oracle "close" (unstepped) rolling results are in results.json (`rolling`, oracle = close).

## Limitations (read before quoting any number)

- No decision model was run. "Model agrees" and "model never" are bounds, not estimates; the real Phase C result lies between them only if the model is consistent, and nothing here measures d1.3-ultra.
- Oracle emulation: the stepped feed is a 0.5%/24 h rule applied to hourly closes, not the real Hedera testnet Chainlink round history. Real rounds can lag more, and testnet feeds can stall; R1h/R7 never fired here because the emulated feed is updated whenever it drifts 0.5% from the hourly close (so the gap is always < 50 bps at a tick) and REF is the same series.
- Hourly granularity: intra-hour spikes, 5-minute ticks, gas, failed transactions, adapter inventory and operator-gas holds are not modelled. Mainnet slippage is a flat 5 bps on tiny trades; real pool depth, MEV and quote/oracle divergence are not modelled.
- No news, crowding (T5) or DVOL data: every news rule is assumed silent and healthy, so activity is an upper bound and any protection that news rules might provide is not credited.
- One asset path, about 2 years: Nov 2024 to Dec 2026 includes a run to ~126k and a ~59% fall to ~51k. It is one sample of market history; quarterly and rolling results overlap and are not independent. Survivorship: BTC and ETH are chosen because they survived and are large; a long-only accumulation strategy on them looks better than it would on an arbitrary token.
- Parameters were taken from the specs and not tuned here. Some spec parameters (Balancer +-5 band, R8 drop) were chosen by the earlier design pass after looking at this same data set, so their results on this data are in-sample and optimistic.
- Parking/resume conventions (resume after 7 days, guard baselines reset on resume, immediate permit renewal, Hopper vault top-up) are backtest conventions, not spec rules; both resume and no-resume are reported.
- Results are in tUSDC/USD on small budgets (150-200 per permit); a few dollars of difference is within the noise of these assumptions.
