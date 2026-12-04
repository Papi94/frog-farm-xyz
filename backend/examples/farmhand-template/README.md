# Farmhand template

This directory is a complete, minimal Farmhand you can copy. It is **Price Line**: it buys a fixed amount whenever the market price is at or below a line the owner sets, at most once per cooldown, and it never sells.

| File | What it is |
| --- | --- |
| [strategy.go](strategy.go) | The strategy, its settings decoder, its reason codes and journal lines, and its registration |
| [settings.schema.json](settings.schema.json) | A stub JSON schema for the settings |
| [strategy_test.go](strategy_test.go) | Tests built with `sdktest`, including the runner's guarantees and a schema check |

The SDK itself is documented in [../../farmhand/sdk/README.md](../../farmhand/sdk/README.md). Trench Digger, in [../../farmhands/trenchdigger](../../farmhands/trenchdigger), is the full reference Farmhand.

## Build your own Farmhand in 10 minutes

1. **Copy the directory.** Put it under `backend/farmhands/<yourname>` and rename the package.
2. **Name it.** Change `Name`, `Version`, `Rulebook`, and `SettingsSchema` at the top of `strategy.go`. The name is lowercase words joined by hyphens, such as `moon-watcher`. The rulebook is the name plus the version.
3. **Define the settings.** Edit the `Settings` struct, `DecodeSettings`, and `settings.schema.json` together. Keep the decoder strict: `sdk.DecodeStrict` already refuses unknown fields, repeated fields, and trailing data. Settings are the owner's routine. They can only make your Farmhand do less than its permit.
4. **Name your reasons.** Every hold and every trade carries a typed code, such as `above-line`, and typed fields, such as a price or a percentage. There is no free text. Add a code constant for each reason and one plain-language journal line for each code, without parentheses or em dashes.
5. **Declare what you read.** List the signal roles in `Spec().Signals`. The built-in roles are the Coinbase ticker, hourly and daily candles, and the Chainlink round. Mark a signal `Required` if the Farmhand must not decide without it.
6. **Write `Decide`.** Read the snapshot, return `sdk.Hold()` or `sdk.Buy(asset, amount)` and at least one reason. Use `snap.Now`, never the wall clock. Do no I/O.
7. **Test it.** `sdktest.New(now, price)` gives you a healthy snapshot to change one thing at a time, and `sdktest.Evaluate` runs your Farmhand through the same engine the runner uses:

   ```sh
   cd backend
   go test ./farmhands/<yourname>/
   ```

8. **Register it.** Add a blank import of your package to [../../cmd/farmhand/plugins.go](../../cmd/farmhand/plugins.go) and rebuild. Registration happens at compile time; nothing is loaded at run time.
9. **Dry-run it** on Hedera testnet, as shown below.

## The interfaces

All of them are in `backend/farmhand/sdk`.

| Interface | You write | What it does |
| --- | --- | --- |
| `Strategy` | `Name`, `Version`, `Decide(ctx, Snapshot) (Intent, []Reason)` | The decision rule. It returns hold, buy, or sell with a size request. |
| `Snapshot` | nothing; you read it | The tick's time, chain and vault, the stable and the focus asset with their balances, vault oracle prices and spreads, the buy and sell grants with their caps, budgets, expiry, and rate window, the signal readings, your decoded settings, and your Farmhand's own trade book with a P&L helper. Each call gets its own copy. |
| `Intent` | `sdk.Hold()`, `sdk.Buy(...)`, `sdk.Sell(...)` | What you want. The size is a request. |
| `Reason` | `sdk.R(code, fields...)` | A typed code plus typed fields: `Bps`, `Count`, `Seconds`, `At`, `PriceE8`, `Amount`, `Symbol`, `Name`. |
| `Guard` | `Pre` and `Post` checks | Runs before and after your strategy. It can veto or lower a size, never raise it. Reusable guards live in `sdk/guards`: cooldown, daily limit, and a readable book. |
| `Sizer` | optional | Turns an intent into an amount. It can only lower the request. |
| `SignalSource[T]` | optional | `Name` plus `Fetch(ctx)` returning a typed `Reading[T]` with its source, time, and maximum age. Built-ins are in `sdk/sources`. |
| `SettingsCodec` | `sdk.CodecFunc(schema, decode)` | Strict decoding of your settings schema. |
| `Spec` and `Register` | one `init` function | The registry entry: names, settings codec, signals, whether it sells, codes and journal lines, and how to build the parts. |

## What the runner guarantees

Your strategy only expresses intent. The runner owns everything that touches funds, and nothing your code returns can skip it:

- **Permit and budget.** Before your strategy runs, the grant must be live, unexpired, with budget and a trade left in its rate window. The policy reads the grant again on-chain before any order.
- **Size.** Your request is clamped to the grant's per-trade cap, its remaining budget, and the vault's balance, and lowered by any guard. If you set `OverCap: sdk.OverCapHold`, an oversized request holds instead. The policy clamps once more with fresh chain reads.
- **Price floor.** The minimum output is always the vault's oracle floor for the exact amount, read on-chain. You never set it.
- **Safe tokens and fresh inputs.** A token with the vault's oracle check off, or a spread above the recommended 100 bps, holds the tick before your strategy runs. So does a required signal that is missing or stale, or a vault price feed that is not usable.
- **Misbehaviour.** A panic, a malformed reason, a trade for another asset, a sell from a buy-only Farmhand, or a non-positive size holds with a typed code.
- **Preflights, simulation, and signing.** The order is simulated from the operator address, and only a passing simulation is signed, by the scoped operator key, outside your code. `--dry-run` never signs.
- **Audit and reports.** Every tick is written to the audit log with your outcome, reasons, and journal line, and signed reports go to the indexer through the reporter, which uses its own key.

## Run it in `--dry-run` against Hedera testnet

A dry run reads the chain and the signal sources, decides, and simulates the swap from the grant's operator. It never signs, so it needs no operator key. Register your Farmhand in `plugins.go` first (step 8); the template itself is not linked into the binary.

1. Get a chain config for Hedera testnet (chain 296), such as `config/hedera-testnet.json` from the testnet execution work.
2. Write a Stock Trader parameter file that names your vault, your buy grant, and the two tokens. With `--strategy`, the provider it names is never asked; use `{"name": "mock", "model": "mock-1"}`.
3. Write your settings document, for example:

   ```json
   {"schemaVersion": "1", "farmhand": "price-line", "buyBelowUsd": "60000", "buySize": "10", "cooldownHours": 12}
   ```

4. Build and run one tick:

   ```sh
   cd backend
   go build -o bin/farmhand ./cmd/farmhand
   ./bin/farmhand --dry-run \
     --chain-config config/hedera-testnet.json \
     --params /path/to/params.json \
     --audit-log /tmp/price-line-audit.jsonl \
     --strategy price-line --settings /path/to/settings.json
   ```

   The runner maps `tWBTC` to the `BTC-USD` market. For other tokens, add `--market`, such as `--market ETH-USD`. Add `--interval 5m` to keep ticking.

5. Read the result. The log line names the decision and its reason, and the audit log holds the full outcome under `sdk`: the intent, the reasons, the sized order, the journal line, and how each signal fetch went.

## How it fits bring-your-own agents

Frog Farm runs built-in Farmhands, and owners can also bring their own agent. Both kinds work inside the same on-chain permits: the owner grants an operator a scoped, capped, expiring permission on the vault, and the vault enforces it at execution whatever the agent decides. Both kinds report the same way: each report is signed by a reporter key that the operator authorized, the indexer checks it, and the journal shows the claim next to the chain's own record.

A Farmhand built on this SDK is the most direct way to be such an agent. It reuses this runner, so it gets the floor, the simulation, the audit log, and signed reports without writing them. An agent that runs elsewhere still uses the same permits and the same report format; it just has to provide those guarantees itself, and the vault and the indexer check what they can.

## Before you ship

- Every code you emit is in `Spec().Codes` with a journal line. `Spec().Validate()` and `go test` check this.
- Your settings schema and decoder agree on valid and invalid documents.
- Your tests cover each hold reason and the clamp.
- `gofmt -l`, `go vet ./...`, and `go test -race ./...` are clean.
