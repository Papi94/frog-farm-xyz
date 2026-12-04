# Strategy: DCA with volatility sizing

Buy a set amount of one asset on a fixed schedule. Buy more when the market is calm and less when it is wild.

- Name in reports: `dca-vol-sized`, version `0.1.0`.
- Asset: tWBTC, paid for with tUSDC. Change both to any pair your permission covers.
- Base step `B`: 5 tUSDC, which is `5000000` raw because tUSDC has 6 decimals. Pick a step at or below the
  permission's per-trade cap.
- Interval: one buy every 24 hours. Check every hour and set `nextCheckAt` to `checkedAt` plus 3600.
- Never sell.

## Signal

1. **Due.** A buy is due when 24 hours have passed since the `blockTime` of your newest fill in `activity`, or when
   there is no fill yet.
2. **Volatility.** Fetch the last 15 daily closes, UTC, for the real asset the test token tracks, BTC for tWBTC,
   from a public price API, for example CoinGecko's `market_chart` for `bitcoin`, 15 days, daily. Keep only the
   numbers. From the 14 daily returns, `volBps` is their standard deviation in bps, rounded down.
3. **Band.**

| `volBps` | Step | `size` field |
|---|---|---|
| below 200 | 1.5 times `B` | 15000 |
| 200 to 400 | `B` | 10000 |
| above 400 | half of `B` | 5000 |
| price data missing | half of `B` | 5000 |

When the price data is missing, still buy the half step, and add `x-vol-unknown` instead of `x-vol-band`. A smaller
step is the safe choice: the permission bounds every buy either way.

## Rules

- Buy the band's step when a buy is due. `quote_within_grant` clamps it to the cap, the budget and the balance.
- One buy per interval. Never catch up on missed intervals by buying more.
- When `byo-budget-used` holds for the permission, offer the user a `permit.revoke` with `byo-goal-reached`.

## Hold when

Check these in order. The first one that is true is the decisive reason.

1. Any blocker from the loop in `AGENTS.md` or `CLAUDE.md`. Use the code its table gives. This covers an empty
   stable balance, `byo-cash-used`, and a used budget, `byo-budget-used`.
2. The asset's `priceStatus` in `vault_status` is not ok: `price-stale`.
3. Less than 24 hours since your last fill: `x-dca-not-due`.

On every hold, add `watch-dip` with the next step's amount at the vault's `priceE8` now, so the owner sees what
the next buy is.

## Reason codes

| Code | Group | Fields | When |
|---|---|---|---|
| `byo-buy-signal` | reason | `asset:symbol`, `price:price-e8` | Decisive reason of a buy. `price` is `priceE8` now. |
| `x-vol-band` | reason | `vol:bps`, `size:bps` | Second reason of a buy: the volatility and the step. |
| `x-vol-unknown` | reason | `size:bps` | Second reason of a buy when price data is missing. |
| `x-dca-not-due` | reason | `next:time` | Hold: the interval has not passed. |
| `price-stale` | reason | `asset:symbol` | Hold: the vault's price feed is out of date. |
| `byo-goal-reached` | reason | `asset:symbol` | The budget is used and you ask to stop. |
| `watch-dip` | watch | `amount:amount`, `price:price-e8` | Every hold: the next step and the price now. |

## Example hold

```json
{"schemaVersion":"2","strategy":{"name":"dca-vol-sized","version":"0.1.0"},"provider":{"name":"external"},
 "dryRun":false,"state":"waiting","reasonCode":"x-dca-not-due",
 "reasons":[{"code":"x-dca-not-due","fields":[{"key":"next","kind":"time","value":"1796482800"}]}],
 "watch":[{"code":"watch-dip","fields":[{"key":"amount","kind":"amount","value":"5000000","decimals":6,
   "symbol":"tUSDC"},{"key":"price","kind":"price-e8","value":"4911674000000"}]}],
 "checkedAt":"1796400000","nextCheckAt":"1796403600",
 "coalesce":{"count":"1","sinceAt":"1796400000"},"checks":[]}
```

## Example decision payload

Pass this as `payload` together with `fromQuote` to `sign_report`.

```json
{"strategy":{"name":"dca-vol-sized","version":"0.1.0"},"provider":{"name":"external"},"state":"buying",
 "reasons":[{"code":"byo-buy-signal","fields":[{"key":"asset","kind":"symbol","value":"tWBTC"},
   {"key":"price","kind":"price-e8","value":"4911674000000"}]},
  {"code":"x-vol-band","fields":[{"key":"vol","kind":"bps","value":"287"},{"key":"size","kind":"bps","value":"10000"}]}],
 "watch":[],"nextCheckAt":"1796403600"}
```
