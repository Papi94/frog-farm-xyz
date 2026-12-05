# Farmhand SDK

`backend/farmhand/sdk` is the surface a Farmhand strategy is written against. It sits outside `internal/`, so other modules can import it. A strategy reads a snapshot and returns an intent with typed reasons; the runner does everything that touches funds. To build one, start from the [template](../../examples/farmhand-template/README.md). [Trench Digger](../../farmhands/trenchdigger) is the reference Farmhand and [the schedule buyer](../../farmhands/schedulebuyer) the smallest one.

## Architecture

```
                       owner's settings (strict JSON, schema id)      on-chain permit (vault grants)
                                       |                                         |
  signal sources                       v                                         v
  sdk/sources                 +-----------------+     chain snapshot   +------------------------+
  Coinbase ticker  --+        | SettingsCodec   |     market.Reader    | internal/market        |
  Coinbase candles --+--> Gather (timeouts) --> sdk.Snapshot <---------| balances, oracle,      |
  Chainlink round  --+        |  + book (own trades from the audit log) |  grants, rate window   |
                              +-----------------+                      +------------------------+
                                       |
                 +---------------------v----------------------------------------------+
                 | sdk.Engine.Evaluate  (pure, in this package)                       |
                 |   1 input  2 permit  3 oracle  4 required signals fresh            |
                 |   5 guards Pre (veto or cap)                                       |
                 |   6 Strategy.Decide  ->  Intent{hold|buy|sell, size request}       |
                 |   7 intent checks (asset, side, grant)  8 Sizer (only lowers)      |
                 |   9 clamp: min(request, per-trade cap, budget, balance, caps)      |
                 |  10 minimum trade  11 guards Post (veto or cap)                    |
                 |   -> Outcome{hold reason | Order, reasons, journal line}           |
                 +---------------------|----------------------------------------------+
                                       | Order.AmountIn
                 +---------------------v----------------------------------------------+
                 | runner (internal/farmhand, internal/policy, internal/exec)         |
                 |   policy gate -> Policy.DecideSized: grant, tokens, rate limit,    |
                 |   size again from chain, route, minAmountOut = vault oracle floor, |
                 |   preflights -> decision.v1 strict round trip -> eth_call simulate |
                 |   -> sign with the scoped operator key (never in --dry-run)        |
                 +---------------------|----------------------------------------------+
                                       v
                 audit log (outcome, reasons, journal, fetch statuses) -> signed reports
```

Everything above the runner box is code a strategy author can read and test. The runner box is the backend's internal path, which every Farmhand shares and none can bypass.

## Interfaces

| Type | Purpose |
| --- | --- |
| `Strategy` | `Name()`, `Version()`, `Decide(ctx, Snapshot) (Intent, []Reason)`. Pure: no I/O, no clock, no randomness. |
| `Intent` | `Hold()`, `Buy(asset, amountIn)`, `Sell(asset, amountIn)`. The amount is a request in raw units of the token spent. |
| `Reason`, `Code`, `Field` | A typed code (`no-dip`) and typed fields (`Bps`, `Count`, `Seconds`, `At`, `PriceE8`, `Amount`, `Symbol`, `Name`). No free text: values are integers, amounts, symbols, or code-defined names without spaces. |
| `Guard` | `Pre(ctx, Snapshot) Check` and `Post(ctx, Snapshot, Order) Check`. A `Check` passes, vetoes with a reason, or caps the size. |
| `Sizer` | `Size(ctx, Snapshot, Intent)`. The engine keeps the smaller of its amount and the request. |
| `SignalSource[T]` | `Name()` and `Fetch(ctx) (Reading[T], error)`. `Erase` turns one into an `AnySource`; `Gather` fetches many with a timeout each; `SignalAs` and `FreshSignal` read them back typed. |
| `Reading[T]` | `Source`, `At` (the time the data describes), `FetchedAt`, `MaxAge`, `Value`, and `Fresh(now)`. |
| `Snapshot` | Time, chain and block, the stable, the focus asset and every asset in scope, balances, vault oracle prices and spreads (`FloorBps`), grants with caps, budgets, expiry, and rate window, signals, settings, and the book with `Last`, `CountSince`, and `PnL`. |
| `SettingsCodec` | `Schema()` and `Decode(raw)`; `CodecFunc` adapts a typed decoder and `DecodeStrict` refuses unknown or repeated members, a byte order mark, and trailing data. A `VersionedCodec` also reads earlier schema versions (`Schemas()`, `SchemaOf(raw)`), so settings signed before a new version keep running; `CodecReads` checks one. |
| `Spec`, `Register`, `Lookup`, `Names`, `Roster` | Compile-time registration with validation: names and versions, a template for every code, no parentheses or em dashes in templates. `Sells` with `SellsWhen` lets the settings decide whether the strategy may sell at all (Trench Digger sells only with its take-profit exit); `VerifyBasis` makes the runner reconcile the book's fills with on-chain `Executed` events before every sell and hold with `basis-unverified` when they differ. |
| `Engine`, `Outcome`, `Order` | `NewEngine(spec, settings, opts)` and `Evaluate(ctx, Snapshot)`. |
| `Reviewer`, `Review`, `DecisionModel` | The buy review: `Spec.Reviewer` builds one from the settings and the runner's decision model; `Engine.ReviewBuy` runs it after `Evaluate`. See [Buy review](#buy-review). |

Built-ins: `sdk/sources` (Coinbase Exchange public ticker and candles, Chainlink rounds over any RPC, and `RegisterRole` for new source roles), `sdk/guards` (cooldown, daily limit, readable book; the pacing guards can check only orders of one side with `OrdersOnly`), and `sdk/sdktest` (a snapshot builder and an `Evaluate` helper for tests). `farmhand/costbasis` is the deterministic weighted-average cost basis of a Farmhand's own fills, shared with the indexer and the web app. A book `Trade` is `Filled` only when its amounts are a confirmed receipt's `Executed` event, and carries its `TxHash` and `Block`.

## Safety invariants

1. A strategy's only output is an intent and typed reasons. It cannot set a minimum output, a route, a deadline, a grant, or a recipient.
2. The traded size is never above the strategy's request, the grant's per-trade cap, the grant's remaining budget, the vault's balance, or any guard cap. The engine enforces this, and the policy enforces it again with fresh chain reads.
3. Guards and sizers can only veto or lower.
4. The minimum output is the vault's oracle floor for the exact amount, read on-chain at decision time.
5. A token with the vault's oracle check off or a spread above 100 bps (the recommended default; never more for a default-roster strategy), a required signal that is missing or stale, an unusable vault price feed, an expired, revoked, spent, or rate-limited grant, or a disabled adapter holds before the strategy runs.
6. A panic, a malformed reason, or an intent for another asset, a forbidden side, or a non-positive size holds with a typed code.
7. Each strategy, guard, and sizer call gets its own deep copy of the snapshot.
8. Signal sources bound time and size, parse strictly, retry transient failures with backoff, and never put URLs or response bodies in errors.
9. Every tick, hold or trade, is audited with its outcome; reports are signed by the reporter key, outside the trade path.
10. A buy review, such as a decision model, sees only sized buys and can only veto or lower them. It never sees a sell or a hold, and anything malformed it returns, including a panic, holds the buy.

## Signal sources

| Role | Source | Value | Max age |
| --- | --- | --- | --- |
| `coinbase.ticker` | `GET /products/{id}/ticker` | `Price` (last trade, 8 decimals) | 5 minutes after the trade time |
| `coinbase.candles.1h` | `GET /products/{id}/candles?granularity=3600` | `Candles`, completed bars only | 2 hours after the newest bar closes |
| `coinbase.candles.1d` | `GET /products/{id}/candles?granularity=86400` | `Candles`, completed bars only | 48 hours |
| `chainlink.round` | `latestRoundData()` and `decimals()` by `eth_call` | `Round` (answer at 8 decimals) | 25 hours after `updatedAt` |

Coinbase's public market data needs no key. Coinbase allows 10 requests per second per IP on public endpoints, with bursts to 15, and at most 300 candles per request; the client pages at 300 and makes at most 10 pages. Responses must be `application/json`, at most 1 MiB, and parse strictly. Transport errors, 429, and 5xx are retried twice with backoff, honouring `Retry-After` up to 5 seconds; other statuses fail at once. Redirects are never followed, and only allowlisted hosts are called.

Chainlink rounds are accepted only with a positive answer, a non-zero round, `answeredInRound` at or after the round, and an update time that is set and at most 30 seconds ahead of the local clock. That tolerance, `FutureSkew`, also applies to Coinbase ticker times and to every freshness check; set it per engine with `Options.FutureSkew` and per source with `Env.ClockSkew`. Anything further ahead is rejected as from the future. Return data must be exactly the expected length.

Tests use responses recorded from the live endpoints. To read the live sources once:

```sh
cd backend
SDK_LIVE_TEST=1 go test -run TestLiveSources -v ./farmhand/sdk/sources/
```

It reads Coinbase BTC-USD and Chainlink BTC/USD on Ethereum mainnet through a public RPC (or `SDK_LIVE_RPC_URL`) and checks freshness and a gap under 2%.

## Running a strategy

```sh
cd backend
go build -o bin/farmhand ./cmd/farmhand
./bin/farmhand --dry-run --chain-config <chain.json> --params <params.json> \
  --strategy trench-digger --settings <trench-digger.json>
```

The parameter file still supplies the chain, vault, grants, and tokens; the settings document supplies the strategy's routine. When owner settings are read from the hire transaction, the same codec decodes those bytes.

## Buy review

A decision model never runs inside `Strategy.Decide`, which stays pure, or inside `Engine.Evaluate`. It runs as the spec's buy reviewer, which the runner calls after `Evaluate`:

```
Evaluate (pure) -> Outcome -> Engine.ReviewBuy(ctx, snapshot, outcome) -> policy -> floor, simulation, signing
                                 | only when Action is buy; holds and sells pass through untouched
                                 v
                              Reviewer.ReviewBuy -> Review{Veto | CapIn | Note, Detail}
```

- `Spec.Reviewer(settings, model)` builds the reviewer at startup from the decoded settings and the runner's `DecisionModel`, or returns nil for none. When the settings need a model the runner does not have, it returns an error and the Farmhand refuses to start.
- `ReviewBuy` calls the reviewer only for a buy with an order, with its own copies of the snapshot and outcome, bounded by the runner's provider timeout. A veto holds with `DecidedBy` `review:<name>`. A cap applies only when it is lower, and must still clear the minimum trade. A note changes nothing and is added to the decision's reasons; `Outcome.Review` records the effect, the reasons, and a bounded JSON detail for the audit log.
- A `DecisionModel` takes a `BuyQuestion`: a code-owned mandate key and typed facts, of which only `Name` and `Count` fields are allowed, so no free text, price, or headline can reach the model. It answers `BuyAnswer{PBuy, Consistent, Detail}`. The runner's implementation is the pinned OpenRouter buy check (`farmhand.SDKModel`).
- `KindProb` fields render probabilities as decimals, rounded down: 4100 is "0.41".

## Weathervane

[Weathervane 2](../../farmhands/weathervane) (rulebook `regime-switch-2.0.0`) is the SDK's first Farmhand that sells. It holds 60% of the field in the asset while the completed daily close is more than 3% above its 50-day average, and 0% after it falls more than 3% below; in between the trend keeps its state. Settings are `weathervane.v2` (`schemas/farmhands/weathervane.v2.schema.json`).

- **Signals.** The Coinbase ticker, plus two roles it registers: `coinbase.candles.1h.124d` and `coinbase.candles.1d.400d`, the same candles over longer look-backs. The daily close is the 23:00 UTC hourly bar's close, cross-checked against the daily candle (`close-mismatch` beyond 1%); the forming day is never used.
- **State without storage.** The trend is replayed from the candles each tick. `Spec.Parks` and `Book.Parked` latch a park; `Book.ResetAt` is when the current settings took effect, and the runner restores both from the audit log. New owner settings, for example a raised `resumeNonce`, are the resume. Re-applying the same document, or any earlier one, is not: the runner keys the reset and the park on `settingsHash`, so the resume UI must raise `resumeNonce` above every value used before.
- **Fill cost.** `Order.OracleE8` and `Trade.OracleE8` carry the oracle price at decision time, so the book measures each fill against Chainlink.
- **Sells are protected.** Only parks hold a risk-off exit. `onPark: exit-to-cash` sells to 0% within the permit before stopping.
- **Decision model, buy veto only.** `decisionModel` is `off` (default), `shadow`, or `on`, with `modelThresholdPct` 50 to 80 (default 55). It is Weathervane's buy reviewer and is never asked about a sell: an earlier strategy study found the model agreed with deterministic regime labels 95% of the time but vetoed 20 of 20 deterministic risk-off sells. The model sees four typed facts: the trend distance bucket, the volatility bucket, the regime's age in days, and the share held in percent; there is no typed funding source yet, so no funding context. In `shadow` the reading is recorded in the audit log and as a `model-shadow-*` note on the decision and changes nothing. With `on`, a buy is skipped when the averaged buy probability is below the threshold (`model-veto`, "Skipped a buy. The decision model judged this entry weak, 0.41 against the 0.55 bar."), when an ask's top two options tie exactly (`model-tie`), when the two option orders disagree (`model-disagree`), or when anything fails (`model-fallback`); a passing buy carries `model-confirm`. Shadow and on need `OPENROUTER_API_KEY` or `OPENROUTER_API_KEY_FILE`.
- **Backtest.** `go run ./farmhands/weathervane/backtest -data <dir> -asset btc`, where the required `-data` directory holds `btc_usd_1h.csv` and `btc_usd_1d.csv` Coinbase candles, drives the real engine hourly over historical candles with a simulated vault and weekly permits.

Run it:

```sh
./bin/farmhand --dry-run --chain-config config/hedera-testnet.json --params <params.json> \
  --strategy weathervane --settings <weathervane.v2.json>
```

Risk line for the card: "Weathervane follows the 50-day trend. It can lose money, it lags simply holding during strong rallies, choppy markets cause repeated small losses, and its past edge came from a few large trend moves that may not repeat."

## News Gate

[`farmhands/newsgate`](../../farmhands/newsgate) is a shared guard. A Farmhand declares its codes and journal templates with `newsgate.AddTo(&spec)`, and its `Build` calls `newsgate.Enable(&parts)` when the settings turn the gate on. That adds the guard and its signals to the parts, so a Farmhand with `newsGate: off` never fetches news. The runner fetches `Engine.Signals()`: the spec's signals plus any the parts add. `Pre` always passes; `Post` vetoes buy orders only, so it can never hold a sell. Its signals (`news.calendar`, `news.hacks`, `news.usdt`, `news.gdelt`) are optional to the engine, and the guard itself fails closed for buys with `news-unavailable`. `newsgatetest.Calm` gives strategy tests quiet, healthy news.
