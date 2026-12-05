# Indexer read API

These are JSON Schema 2020-12 documents for the indexer's public read endpoints (PLAN 2.7). Every endpoint is `GET`, sends `Cache-Control: no-cache`, and returns codes and numbers only. The indexer never writes prose: the UI renders every sentence from [../reports/catalog.json](../reports/catalog.json).

| Schema | Endpoint | Built in |
| --- | --- | --- |
| [heartbeat.v1.schema.json](heartbeat.v1.schema.json) | `/v1/vaults/{v}/heartbeat`: liveness, the newest `report-record.v1` per plan grant, and the latest execution | B3 |
| [activity.v1.schema.json](activity.v1.schema.json) | `/v1/vaults/{v}/activity?limit=&cursor=`: items of kind `checks`, `trade`, `hire`, `deposit`, `withdraw`, `stop`, `settings-update`, or `owner-call` | B3 (B4 adds deposit and withdraw) |
| [summary.v1.schema.json](summary.v1.schema.json) | `/v1/vaults/{v}/summary`: money, the plan and its state machine, previous plans, overlap | B5 (B9 adds the optional `book.gasPaidByPlatform`) |
| [history.v1.schema.json](history.v1.schema.json) | `/v1/vaults/{v}/history?range=24h\|7d\|30d\|all`: up to 240 points and the markers | B5 |
| [proposals.v1.schema.json](proposals.v1.schema.json) | `/v1/vaults/{v}/proposals?status=pending\|all&limit=&cursor=`: BYO agent proposals, newest first, each with its status and the signed `proposal-request.v1` as received; `adapter.enable` items carry `adapterWatch` | D4 |
| [adapters.v1.schema.json](adapters.v1.schema.json) | `/v1/vaults/{v}/adapters`: the adapters the vault has enabled, each with the codehash recorded at enable time and the indexer's latest read (`status` `unchecked`, `ok`, or `adapter-changed`) | Agent-built adapters |
| [read-error.v1.schema.json](read-error.v1.schema.json) | JSON errors from the read API, including HTTP 503 for `summary-busy` and `summary-too-large` | C5 |
| [plan-state-vectors.json](plan-state-vectors.json) | Case list for the plan state machine and liveness. B3 fills `input` and `want`. | S0 lists, B3 fills |

`/v1/vaults/{v}/fills` from #36 is unchanged and is not redefined here.

`/v1/status` publishes `houseOperators`, the complete configured set of hosted operators for the chain. Heartbeat verification checks each plan grant's on-chain operator against that set and retains the web app's configured house operator if the response omits it. Older indexers without the status list cannot verify hosted reports. Deploy the web and indexer together when introducing this status list and the required activity page scope.

`book.gasPaidByPlatform` (B9) is optional, so payloads from an indexer before B9 still validate. It is an object with `symbol`, `decimals` (always 18: wei, or weibar on Hedera), `amountRaw`, and `reason`: exactly one of `amountRaw` and `reason` is null. Unknown gas is `amountRaw: null` with `gas-pending`, `gas-unavailable`, or `gas-shared-tx`, never `"0"` and never an estimate. On Hedera the amount is the mirror node's charged fee. See "Gas per trade" in [backend/cmd/indexer/README.md](../../backend/cmd/indexer/README.md).

Value conventions:

- Addresses and hashes are lowercase hex.
- Unix times, raw token amounts, USD E6, prices E8, bps, round IDs, sequences, and grant IDs are decimal strings. Signed values (`int`) may start with `-`.
- `chainId`, block numbers, `logIndex`, token `decimals`, `book.fills`, and the small config integers (`window.max`, `window.seconds`, `window.usedNow`, `exit.upPct`, `exit.sellSharePct`, `takeProfit.upPct`, `feeds[].maxStaleness`) are JSON integers, as in PLAN's examples.
- The heartbeat and activity embed `report-record.v1` through its `$id`. Validators register every schema under `schemas/` by `$id`. `backend/internal/schemas` does this in `compileID`.

`activity` `raw[].args` values are data, never text: decimal integers, lowercase whole-byte `0x` hex (addresses, hashes, selectors, bytes), lowercase kebab-case codes, booleans, or arrays of these.
Every activity page includes its `chainId` and `vault`, including empty and cursor-paginated pages.

## Plan identity: one rule everywhere

A plan is **hosted** when its grants are for an operator in the indexer config's `houseOperators`, and **byo** otherwise. Only verified settings name the Farmhand. So:

| Kind | `settingsStatus` | `farmhand` | settings (`settings` or `settingsHash`) | `settingsInvalidCode` |
| --- | --- | --- | --- | --- |
| byo | null | null | null | null |
| hosted | `verified` | set | set | null |
| hosted | `missing` (no settings suffix on-chain) | null | null | null |
| hosted | `invalid` (the settings failed a check) | null | null | a settings verifier code from `backend/internal/settings/codes.go` |

A hosted plan whose settings are missing or invalid is still hosted, and its Farmhand holds. The members by payload are as follows; the schemas enforce the rule on each:

- **summary `plan`:** `kind`, `farmhand`, `settingsStatus`, `settingsInvalidCode`, `settings`.
- **summary `previousPlans[]` and `overlap.plans[]`:** `kind`, `farmhand`, `settingsStatus`.
- **heartbeat:** `planKind`, `settingsStatus`, `settingsInvalidCode`, `settingsHash`. All four are null when `planId` is null.
- **activity `hire`:** `planKind`, `farmhand`, `settingsStatus`, `settingsInvalidCode`, `settingsHash`. The name is `planKind`, because `kind` is the item kind.
- **history markers:** carry `farmhand` only for a hosted plan with verified settings.

The UI renders the catalog plan entries `settings-missing` or `settings-invalid`, and the plan entry for the code in the fine print. Every settings verifier code has one.

## Fixtures

The valid fixtures tell one story. Vault 1 (`0xc27e…1272`) runs a hosted Trench Digger plan for the house operator, anvil account 1. BYO fixtures use their own vault (`0xb100…0006`) and an external operator, anvil account 3.

- Embedded `report-record.v1` objects are really signed with anvil's public development keys, the same ones `schemas/reports/vectors.json` uses.
- Money and book numbers follow from balances and prices.

`backend/internal/schemas` checks this in three tests:

- `TestIndexerFixtureConsistency`: signatures; each record against its item; the identity rule and house operators; the state rules, catalog codes, money identities, and the replay of each balance from cashflows and the book.
- `TestIndexerHistoryFixtures`: points and markers are in order and in range.
- `TestIndexerFixtureStory`: history `seven-days`, activity `every-kind`, summary `trench-digger-take-profit`, and heartbeat `live-plan` agree.
  - Every marker is an activity item with the same transaction, time, block, and amounts.
  - Replaying the markers reproduces each point's net deposits, each marker's vault value, and the summary's balances.
  - Grant spend, bought units, the hire, and the latest execution match.

Plan states follow PLAN 2.2: `starting`, `running` (with `activity`), `parked`, and `finished` (with `endReason`). `activity` is set only while `running`, and `endReason` only when `finished`. `replaced` appears only in `previousPlans[]`. `liveness.status` is one of `first-check-pending`, `live` (now ≤ nextCheckAt + 120), `late` (≤ + 900), or `quiet`.

## Proposals

`proposals.v1` serves what `POST /v1/byo/proposals` stored. The status is derived from the store and the indexer clock, so it is advisory: the browser verifies each embedded request and rebuilds the transaction itself.

- `executed`: an indexed on-chain change after the proposal's `basedOnBlock`, and no later than its `expiresAt`, satisfies it. A `permit.revoke` needs a `GrantRevoked` for every grant in `grantIds`. A `permit.grant` needs a `GrantCreated` for the proposal's operator that the browser's "Tighten and sign" can build from the proposed grant. That means the same adapter, tokens, and route hashes in the same order, with `maxAmountPerTrade`, `totalBudget`, `expiry`, and `maxExecutionsPerWindow` no higher, `windowSeconds` no lower, and `totalBudget` at least `maxAmountPerTrade`. [../byo/tighten-vectors.json](../byo/tighten-vectors.json) pins the rule for `byo.Tightens` and the browser. A `permit.change` needs both, for `replaceGrantIds` and a new grant. A superseded proposal still matches, so an execution indexed after the supersede shows as `executed`. One new grant executes one proposal: changes are matched before grants, each newest first. `executed.txHash` is the transaction that completed the match: the later of the new grant and the last revocation.
- `superseded`: a higher nonce of the same kind from the same operator on the same vault arrived while it was open, and nothing executed it. `supersededBy` is that proposal's `id`.
- `expired`: the indexer clock is past `expiresAt`.
- `pending`: none of these. `status=pending`, the default, lists only these.

The valid fixtures are generated from the read API handler by `TestProposalsRoute` (regenerate with `FF_UPDATE_FIXTURES=1 go test ./internal/indexer/api -run TestProposalsRoute`). `TestIndexerProposalFixtures` verifies every embedded request and checks each item's summary fields against it.

Fixtures are in [../examples/indexer](../examples/indexer). Run the checks with:

```sh
cd backend && go test ./internal/schemas/
```

Hardened vaults emit `TokenProtectionWeakened` with a token and the first grant ID still valid for that token. The indexer marks older affected permissions final. Summary grants carry `revoked: true` and `invalidated: true`, the current heartbeat can carry `invalidatedGrants`, and activity uses `permission-invalidated`. The activity row lists up to 32 IDs and carries the full count. The older vault ABI continues to use the explicit revocation event.
