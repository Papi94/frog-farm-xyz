# Indexer read API

These are JSON Schema 2020-12 documents for the indexer's public read endpoints (PLAN 2.7). Every endpoint is `GET`, sends `Cache-Control: no-cache`, and returns codes and numbers only. The indexer never writes prose: the UI renders every sentence from [../reports/catalog.json](../reports/catalog.json).

| Schema | Endpoint | Built in |
| --- | --- | --- |
| [heartbeat.v1.schema.json](heartbeat.v1.schema.json) | `/v1/vaults/{v}/heartbeat`: liveness, the newest `report-record.v1` per plan grant, and the latest execution | B3 |
| [activity.v1.schema.json](activity.v1.schema.json) | `/v1/vaults/{v}/activity?limit=&cursor=`: items of kind `checks`, `trade`, `hire`, `deposit`, `withdraw`, `stop`, `settings-update`, or `owner-call` | B3 (B4 adds deposit and withdraw) |
| [summary.v1.schema.json](summary.v1.schema.json) | `/v1/vaults/{v}/summary`: money, the plan and its state machine, previous plans, overlap | B5 |
| [history.v1.schema.json](history.v1.schema.json) | `/v1/vaults/{v}/history?range=24h\|7d\|30d\|all`: up to 240 points and the markers | B5 |
| [plan-state-vectors.json](plan-state-vectors.json) | Case list for the plan state machine and liveness. B3 fills `input` and `want`. | S0 lists, B3 fills |

`/v1/vaults/{v}/fills` from #36 is unchanged and is not redefined here.

Value conventions:

- Addresses and hashes are lowercase hex.
- Unix times, raw token amounts, USD E6, prices E8, bps, round IDs, sequences, and grant IDs are decimal strings. Signed values (`int`) may start with `-`.
- `chainId`, block numbers, `logIndex`, token `decimals`, `book.fills`, and the small config integers (`window.max`, `window.seconds`, `window.usedNow`, `exit.upPct`, `exit.sellSharePct`, `takeProfit.upPct`, `feeds[].maxStaleness`) are JSON integers, as in PLAN's examples.
- The heartbeat and activity embed `report-record.v1` through its `$id`. Validators register every schema under `schemas/` by `$id`. `backend/internal/schemas` does this in `compileID`.

`activity` `raw[].args` values are data, never text: decimal integers, lowercase whole-byte `0x` hex (addresses, hashes, selectors, bytes), lowercase kebab-case codes, booleans, or arrays of these. A hosted `hire` item has both `farmhand` and `settingsHash`; a BYO hire has both null. In `summary`, a `byo` plan has `farmhand`, `settings`, `settingsStatus`, and `settingsInvalidCode` all null. A `hosted` plan always has a `settingsStatus`:

- `verified`: `farmhand` and `settings` are set.
- `missing` (no settings suffix on-chain) or `invalid`: `farmhand` and `settings` are null, and the Farmhand holds.
- `settingsInvalidCode` is set exactly when the status is `invalid`. It names the settings verifier code (`backend/internal/settings/codes.go`), such as `schema-invalid` or `buy-not-granted`.

The UI renders the catalog's plan entries `settings-missing` or `settings-invalid`, plus the plan entry for the code in the fine print. Every verifier code has one. The schemas enforce these pairings.

The valid fixtures form one coherent story. Embedded `report-record.v1` objects are really signed with anvil's public development keys, the same ones `schemas/reports/vectors.json` uses. They match their fixture's vault, grant, transaction, tokens, amounts, strategy, state, and times. Money and book numbers follow from balances and prices. `backend/internal/schemas` checks all of this (`TestIndexerFixtureConsistency`).

Plan states follow PLAN 2.2: `starting`, `running` (with `activity`), `parked`, and `finished` (with `endReason`). `activity` is set only while `running`, and `endReason` only when `finished`. `replaced` appears only in `previousPlans[]`. `liveness.status` is one of `first-check-pending`, `live` (now ≤ nextCheckAt + 120), `late` (≤ + 900), or `quiet`.

Fixtures are in [../examples/indexer](../examples/indexer). Run the checks with:

```sh
cd backend && go test ./internal/schemas/
```
