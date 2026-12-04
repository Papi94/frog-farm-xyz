# Vault money vectors

[vectors.json](vectors.json) holds the shared cases for vault-level money math (PLAN D3 and 2.9): cashflows with swap legs subtracted, the holding comparison with cross-token withdrawals, partial pricing, and the oversell-safe result since hire. These are separate from the plan cost basis, which stays in `backend/farmhand/costbasis` and `schemas/farmhands/costbasis-vectors.json` (#36).

| Side | Code |
| --- | --- |
| Go | `backend/internal/indexer/money` (B4) |
| TS | `lib/money/verify.ts` (C5, wave 3) |

B4 filled every case and added six: `owner-call-outflow`, `value-series`, `swap-and-owner-call-same-tx`, `hold-unpriced`, `value-series-history-incomplete` and `value-series-negative-balance`. The `format` member of the file describes `input` and `want`. `want.money` is a `money` object of [../indexer/summary.v1.schema.json](../indexer/summary.v1.schema.json), and `want.points` are points of [../indexer/history.v1.schema.json](../indexer/history.v1.schema.json), with `want.pointsPartialReasons` the series' reasons. The Go test validates both against those schemas.

```sh
cd backend && go test ./internal/indexer/money/            # check
cd backend && go test ./internal/indexer/money/ -update    # rewrite want after a deliberate rule change
```

The rules, all on integers and rounded toward zero:

- **Cashflows.** Each `Withdrawn` event is one withdrawal (`vault-withdraw`). A transaction's logs split into segments, each ending at a vault event; a token's `Transfer` inside a vault call precedes the event the call emits. When every segment ending at `Executed` moves exactly the swap's amounts, and every segment ending at `Withdrawn` moves exactly the withdrawal, those transfers are legs. `Executed` amounts are the vault's own balance deltas, so refunds are included. Every other transfer is one gross cashflow: inbound ones are deposits (`erc20-transfer`), and outbound ones are `owner-call` in a segment ending at `OwnerCallExecuted`, else `transfer-out`. A swap output is never a deposit, and a swap input is never an owner-call outflow. If a segment does not balance, the transaction falls back to netting per token: `residual = in − out − swapOut + swapIn + withdrawn`.
- **Prices.** The price at time t is the newest round with a positive answer and `updatedAt ≤ t`. It is fresh when `t − updatedAt ≤ maxStaleness`. USD E6 is `raw × priceE8 / 10^(decimals + 2)`, per token and per flow.
- **Totals.** `gainLossBps = gainLoss × 10000 / netDeposited`, and it is null unless `netDeposited > 0`. `holdDepositsNow` is the pro-rata shadow portfolio (GROWTH section 2). It and the two comparison fields are null when pricing is partial, or when the shadow needs a price that is not fresh, which adds `hold-unpriced`. They are also null when the shadow is negative: the owner took out more than the held deposits were worth. That is the only case where they are null while pricing is not partial.
- **Partial reasons.** The money package adds `price-missing`, `price-stale`, `flow-unpriced`, `balance-replay-mismatch`, `balance-unread` and `hold-unpriced`. A value series is partial at every point when the input carries the store's reasons; a negative replayed balance makes a point partial with a null value. The indexer store adds `history-incomplete` and `token-meta-missing`.


[summary-replay.json](summary-replay.json) records the seeded Go indexer responses from `/summary?verify=1` for a hosted plan, an oversold BYO plan, and an overlap. Go checks that the API still emits these responses, and Vitest replays the same bodies through the browser verifier. Regenerate the file after an intentional response change:

```sh
cd backend
go test ./internal/indexer/api -run '^TestSummaryReplayFixture$' -update-summary-replay
```
