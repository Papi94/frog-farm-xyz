# Trench Digger backtest results

This file is the verbatim output of the harness in this directory. Every figure quoted elsewhere (design.md, the PR) comes from it.

```sh
cd backend
go run ./farmhands/trenchdigger/backtest -csv btc_usd_1h.csv,eth_usd_1h.csv -market BTC-USD,ETH-USD
```

**Data.** Hourly closes (`ts_unix,close`), 17,880 rows per asset, 2024-11-19 to 2026-12-04. The files are not in the repository. To reproduce, use files with these SHA-256 sums:

| File | SHA-256 |
| --- | --- |
| `btc_usd_1h.csv` | `90ae86e4b053a174f663362100eeb902c9f9f0104ea3f3395ad8951cfc4598f4` |
| `eth_usd_1h.csv` | `6b8339117defaa31d63b0f8e1e6b8d340331f8da5d0f9c61d9466f77fd79d438` |

**Method.** The first 91 days are warm-up for the 90-day look-backs, so every window starts on 2025-02-18. The real strategy runs through `sdk.Engine` once per hour. Every buy fills at the close less 0.5%, and DCA and the lump sum pay the same. The budget and rate window do not bind, so each variant spends what its triggers ask for, and the comparisons use that same spend. "Plain DCA" spreads it in equal weekly buys; "lump sum" spends it at the first hour. "Avg cost vs nearby random timing" moves each buy to a random hour within 15 days of when it happened (500 seeded draws). This keeps the spending schedule and removes the dip timing. The eight variants were fixed before the first run, and all are reported.

**Summary.**
- **Recommended defaults, V6:** triggers `drop24hPct 5`, `belowHighPct 30d 15`, `belowAvgPct 20d 7`; `buySize 10`, `cooldownHours 12`, `maxBuysPerDay 2`; `deeperDipMultiplier` off.
- **V6 over the full window:** average cost 12.3% below weekly DCA for BTC and 8.3% for ETH. Against nearby random timing, 2.3% below for BTC and 1.5% for ETH.
- **What that means:** most of the gap to DCA comes from spending more while prices fell. The timing itself is worth about 1 to 2.5% for V6.
- **All eight variants, full window:** 1.7% to 13.1% below DCA, and 0.8% to 4.6% below nearby random timing.
- **Losses:** every variant lost money in the falling windows, as any buyer does.

## Output

### BTC-USD, full: 2025-02-18 to 2026-12-04, price -46.1%

| Variant | Buys | Spend $ | Result | Plain DCA, same spend | Lump sum at start | Avg cost vs DCA | Avg cost vs nearby random timing | Longest wait, days |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| V1 24h -3% | 176 | 1760 | -34.5% | -38.8% | -46.3% | -6.5% | -2.5% | 43 |
| V2 24h -5% | 55 | 550 | -31.3% | -38.8% | -46.3% | -10.9% | -4.6% | 185 |
| V3 30d high -10% | 463 | 4630 | -34.7% | -38.8% | -46.3% | -6.2% | -1.3% | 120 |
| V4 90d high -20% | 565 | 5650 | -30.2% | -38.8% | -46.3% | -12.3% | -1.1% | 198 |
| V5 20d avg -7% | 165 | 1650 | -29.9% | -38.8% | -46.3% | -12.7% | -3.8% | 190 |
| V6 combo | 289 | 2890 | -30.2% | -38.8% | -46.3% | -12.3% | -2.3% | 185 |
| V7 combo, tiers x1.5 | 289 | 3095 | -29.6% | -38.8% | -46.3% | -13.1% | -2.7% | 185 |
| V8 combo, 24h cooldown, 1/day | 151 | 1510 | -30.7% | -38.8% | -46.3% | -11.6% | -2.2% | 185 |

### BTC-USD, first half: 2025-02-18 to 2026-01-11, price -4.9%

| Variant | Buys | Spend $ | Result | Plain DCA, same spend | Lump sum at start | Avg cost vs DCA | Avg cost vs nearby random timing | Longest wait, days |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| V1 24h -3% | 81 | 810 | -4.2% | -9.5% | -5.4% | -5.5% | -2.6% | 43 |
| V2 24h -5% | 24 | 240 | +3.2% | -9.5% | -5.4% | -12.3% | -4.7% | 185 |
| V3 30d high -10% | 235 | 2350 | -4.0% | -9.5% | -5.4% | -5.7% | -1.0% | 64 |
| V4 90d high -20% | 208 | 2080 | +3.6% | -9.5% | -5.4% | -12.7% | -1.2% | 198 |
| V5 20d avg -7% | 63 | 630 | +0.9% | -9.5% | -5.4% | -10.3% | -4.1% | 190 |
| V6 combo | 117 | 1170 | +0.3% | -9.5% | -5.4% | -9.8% | -2.3% | 185 |
| V7 combo, tiers x1.5 | 117 | 1185 | +0.5% | -9.5% | -5.4% | -9.9% | -2.4% | 185 |
| V8 combo, 24h cooldown, 1/day | 63 | 630 | -0.1% | -9.5% | -5.4% | -9.4% | -2.0% | 185 |

### BTC-USD, second half: 2026-01-11 to 2026-12-04, price -43.3%

| Variant | Buys | Spend $ | Result | Plain DCA, same spend | Lump sum at start | Avg cost vs DCA | Avg cost vs nearby random timing | Longest wait, days |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| V1 24h -3% | 95 | 950 | -25.0% | -28.7% | -43.5% | -4.9% | -2.5% | 33 |
| V2 24h -5% | 31 | 310 | -23.4% | -28.7% | -43.5% | -6.9% | -4.7% | 134 |
| V3 30d high -10% | 228 | 2280 | -23.6% | -28.7% | -43.5% | -6.7% | -1.6% | 120 |
| V4 90d high -20% | 357 | 3570 | -23.8% | -28.7% | -43.5% | -6.4% | -1.0% | 90 |
| V5 20d avg -7% | 102 | 1020 | -21.9% | -28.7% | -43.5% | -8.7% | -3.6% | 133 |
| V6 combo | 172 | 1720 | -21.4% | -28.7% | -43.5% | -9.3% | -2.4% | 120 |
| V7 combo, tiers x1.5 | 172 | 1910 | -21.3% | -28.7% | -43.5% | -9.4% | -2.9% | 120 |
| V8 combo, 24h cooldown, 1/day | 88 | 880 | -21.7% | -28.7% | -43.5% | -8.9% | -2.2% | 121 |

### ETH-USD, full: 2025-02-18 to 2026-12-04, price -42.0%

| Variant | Buys | Spend $ | Result | Plain DCA, same spend | Lump sum at start | Avg cost vs DCA | Avg cost vs nearby random timing | Longest wait, days |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| V1 24h -3% | 309 | 3090 | -34.7% | -35.9% | -42.3% | -1.7% | -1.8% | 22 |
| V2 24h -5% | 138 | 1380 | -33.8% | -35.9% | -42.3% | -3.1% | -3.3% | 51 |
| V3 30d high -10% | 725 | 7250 | -33.7% | -35.9% | -42.3% | -3.3% | -1.2% | 98 |
| V4 90d high -20% | 711 | 7110 | -29.2% | -35.9% | -42.3% | -9.4% | -0.8% | 94 |
| V5 20d avg -7% | 302 | 3020 | -28.2% | -35.9% | -42.3% | -10.7% | -3.6% | 100 |
| V6 combo | 534 | 5340 | -30.1% | -35.9% | -42.3% | -8.3% | -1.5% | 37 |
| V7 combo, tiers x1.5 | 534 | 6295 | -28.7% | -35.9% | -42.3% | -10.1% | -2.2% | 37 |
| V8 combo, 24h cooldown, 1/day | 288 | 2880 | -30.9% | -35.9% | -42.3% | -7.1% | -1.3% | 37 |

### ETH-USD, first half: 2025-02-18 to 2026-01-11, price +16.2%

| Variant | Buys | Spend $ | Result | Plain DCA, same spend | Lump sum at start | Avg cost vs DCA | Avg cost vs nearby random timing | Longest wait, days |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| V1 24h -3% | 165 | 1650 | +13.8% | +11.8% | +15.7% | -1.8% | -1.5% | 13 |
| V2 24h -5% | 77 | 770 | +15.6% | +11.8% | +15.7% | -3.3% | -2.7% | 40 |
| V3 30d high -10% | 408 | 4080 | +16.8% | +11.8% | +15.7% | -4.3% | -1.2% | 24 |
| V4 90d high -20% | 324 | 3240 | +27.5% | +11.8% | +15.7% | -12.3% | -1.0% | 94 |
| V5 20d avg -7% | 148 | 1480 | +28.4% | +11.8% | +15.7% | -12.9% | -3.9% | 93 |
| V6 combo | 285 | 2850 | +24.1% | +11.8% | +15.7% | -9.9% | -1.1% | 30 |
| V7 combo, tiers x1.5 | 285 | 3172 | +26.6% | +11.8% | +15.7% | -11.7% | -1.8% | 30 |
| V8 combo, 24h cooldown, 1/day | 153 | 1530 | +22.4% | +11.8% | +15.7% | -8.7% | -1.1% | 31 |

### ETH-USD, second half: 2026-01-11 to 2026-12-04, price -50.1%

| Variant | Buys | Spend $ | Result | Plain DCA, same spend | Lump sum at start | Avg cost vs DCA | Avg cost vs nearby random timing | Longest wait, days |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| V1 24h -3% | 144 | 1440 | -25.0% | -27.2% | -50.3% | -2.9% | -1.9% | 22 |
| V2 24h -5% | 61 | 610 | -23.1% | -27.2% | -50.3% | -5.4% | -3.7% | 51 |
| V3 30d high -10% | 317 | 3170 | -23.3% | -27.2% | -50.3% | -5.1% | -1.2% | 98 |
| V4 90d high -20% | 388 | 3880 | -23.2% | -27.2% | -50.3% | -5.2% | -0.6% | 84 |
| V5 20d avg -7% | 154 | 1540 | -20.7% | -27.2% | -50.3% | -8.3% | -3.3% | 100 |
| V6 combo | 249 | 2490 | -20.9% | -27.2% | -50.3% | -8.0% | -1.8% | 37 |
| V7 combo, tiers x1.5 | 249 | 3122 | -20.4% | -27.2% | -50.3% | -8.6% | -2.6% | 37 |
| V8 combo, 24h cooldown, 1/day | 135 | 1350 | -21.9% | -27.2% | -50.3% | -6.8% | -1.5% | 37 |
