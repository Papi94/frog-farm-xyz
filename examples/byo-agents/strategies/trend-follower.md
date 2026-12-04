# Strategy: trend follower

Hold the asset while its daily close is in an uptrend against the 50-day average, and hold cash when it is not.

This is a simplified 50-day trend rule. It borrows the core of Frog Farm's Weathervane, the 50-day average with a
3% band and a 60% target, but it is not Weathervane and it can trade when Weathervane would hold. It leaves out:

- the News Gate, which pauses buys around Fed and CPI releases, exchange hacks, USDT depegs and news panics;
- the buy pauses after a large daily drop, a price spike, stormy short-term volatility or repeated direction changes;
- the park and resume safeguards, which stop trading after large losses, realized losses, fill costs or fill gaps
  until the owner reviews;
- the fill-cost alert and the one hour spacing between trades on the same side;
- the check of the daily close against hourly data;
- the decision-model check that can veto a buy.

Add any of these to your copy as more hold conditions with your own `x-` codes.

- Name in reports: `trend-follower-50d`, version `0.1.0`. Never use `weathervane`: that name belongs to the hosted
  Farmhand, and `sign_report` refuses it.
- Asset: tWBTC against tUSDC. Change both to any pair your permissions cover.
- Check once a day, 10 minutes after 00:00 UTC. Set `nextCheckAt` to the next 00:10 UTC.
- Buying needs a permission from tUSDC to tWBTC. Selling needs a second permission from tWBTC to tUSDC.

## Signal

1. **Closes.** The last 50 complete daily closes, UTC, for the real asset the test token tracks, BTC for tWBTC.
   Fetch them from a public price API, for example CoinGecko's `market_chart` for `bitcoin`, 60 days, daily. Keep
   only the numbers.
2. **Average.** `ma` is the mean of those 50 closes. `close` is the newest one.
3. **Distance.** `distBps = (close - ma) * 10000 / ma`, which can be negative.
4. **Trend.**
   - `on` when `distBps` is above 300;
   - `off` when `distBps` is below -300;
   - inside the band from -300 to 300, the trend keeps its last state. The last state is `on` when the asset is
     worth at least 30% of the vault's asset plus stable value, using `worthUsdE6` from `vault_status`, and `off`
     otherwise.
5. **Share.** `shareBps` is the asset's `worthUsdE6` times 10000, divided by the asset plus stable `worthUsdE6`.

## Rules

- Target: 6000 bps of the vault value in the asset while the trend is `on`, and 0 while it is `off`.
- Buy when the trend is `on` and `shareBps` is below 5500. Amount: the tUSDC needed to reach 6000 bps, in raw
  units. `quote_within_grant` clamps it to the cap, the budget and the balance.
- Sell when the trend is `off` and the vault holds any of the asset. Amount: all of it, in raw units, through the
  sell permission. `quote_within_grant` clamps it.
- No trade within 12 hours of the last trade the other way, using the `blockTime` of its fill in `activity`.
- One trade per check. The next check continues the move if the permission still has room.

## Hold when

Check these in order. The first one that is true is the decisive reason.

1. Any blocker from the loop in `AGENTS.md` or `CLAUDE.md`. Use the code its table gives.
2. The price fetch failed, or fewer than 50 complete daily closes came back: `x-history-short`.
3. The web price now and the vault's `priceE8` differ by more than 200 bps: `x-oracle-gap`.
4. The trend is `on` and `shareBps` is 5500 or more: `x-trend-on-target`.
5. The trend is `off` and the vault holds none of the asset: `x-trend-off-in-cash`.
6. A sell is due but there is no live permission from the asset to the stable: `no-permit`.
7. The last trade the other way was less than 12 hours ago: `x-cooldown`.

On every hold, add `watch-buy-line` at `ma` times 1.03, `watch-cash-line` at `ma` times 0.97, and `watch-close-at`
at the next 00:00 UTC.

## Reason codes

| Code | Group | Fields | When |
|---|---|---|---|
| `byo-buy-signal` | reason | `asset:symbol`, `price:price-e8` | Decisive reason of a buy. `price` is `priceE8` now. |
| `byo-sell-signal` | reason | `asset:symbol`, `price:price-e8` | Decisive reason of a sell. |
| `x-trend` | reason | `days:count`, `dist:bps`, `share:bps` | Second reason of every buy, sell and hold. |
| `x-trend-on-target` | reason | `share:bps` | Hold: the trend is on and the vault is near its target. |
| `x-trend-off-in-cash` | reason | none | Hold: the trend is off and the vault is all cash. |
| `x-history-short` | reason | `have:count`, `need:count` | Hold: not enough daily closes. |
| `x-oracle-gap` | reason | `gap:bps` | Hold: web price and vault price disagree. |
| `x-cooldown` | reason | `next:time` | Hold: a trade the other way was less than 12 hours ago. |
| `no-permit` | reason | `asset:symbol` | Hold: a sell is due but there is no sell permission. |
| `watch-buy-line` | watch | `price:price-e8` | Every hold: the close that turns the trend on. |
| `watch-cash-line` | watch | `price:price-e8` | Every hold: the close that turns the trend off. |
| `watch-close-at` | watch | `at:time` | Every hold: when the next daily close is checked. |

## Example hold

```json
{"schemaVersion":"2","strategy":{"name":"trend-follower-50d","version":"0.1.0"},"provider":{"name":"external"},
 "dryRun":false,"state":"holding","reasonCode":"x-trend-on-target",
 "reasons":[{"code":"x-trend-on-target","fields":[{"key":"share","kind":"bps","value":"5940"}]},
  {"code":"x-trend","fields":[{"key":"days","kind":"count","value":"50"},{"key":"dist","kind":"bps","value":"812"},
   {"key":"share","kind":"bps","value":"5940"}]}],
 "watch":[{"code":"watch-buy-line","fields":[{"key":"price","kind":"price-e8","value":"4730000000000"}]},
  {"code":"watch-cash-line","fields":[{"key":"price","kind":"price-e8","value":"4454000000000"}]},
  {"code":"watch-close-at","fields":[{"key":"at","kind":"time","value":"1796515200"}]}],
 "checkedAt":"1796429400","nextCheckAt":"1796515800",
 "coalesce":{"count":"1","sinceAt":"1796429400"},"checks":[]}
```

## Example decision payload

Pass this as `payload` together with `fromQuote` to `sign_report`.

```json
{"strategy":{"name":"trend-follower-50d","version":"0.1.0"},"provider":{"name":"external"},"state":"selling",
 "reasons":[{"code":"byo-sell-signal","fields":[{"key":"asset","kind":"symbol","value":"tWBTC"},
   {"key":"price","kind":"price-e8","value":"4310000000000"}]},
  {"code":"x-trend","fields":[{"key":"days","kind":"count","value":"50"},{"key":"dist","kind":"bps","value":"-344"},
   {"key":"share","kind":"bps","value":"6010"}]}],
 "watch":[{"code":"watch-buy-line","fields":[{"key":"price","kind":"price-e8","value":"4611000000000"}]}],
 "nextCheckAt":"1796515800"}
```
