# Vault money vectors

[vectors.json](vectors.json) holds the shared cases for vault-level money math (PLAN D3 and 2.9): cashflows with swap legs subtracted, the holding comparison with cross-token withdrawals, partial pricing, and the oversell-safe result since hire. These are separate from the plan cost basis, which stays in `backend/farmhand/costbasis` and `schemas/farmhands/costbasis-vectors.json` (#36).

| Side | Code |
| --- | --- |
| Go | `backend/internal/indexer/money` (B4) |
| TS | `lib/money/verify.ts` (C5, wave 3) |

B4 filled every case and added two: `owner-call-outflow` and `value-series`. The `format` member of the file describes `input` and `want`. `want.money` is a `money` object of [../indexer/summary.v1.schema.json](../indexer/summary.v1.schema.json), and `want.points` are points of [../indexer/history.v1.schema.json](../indexer/history.v1.schema.json). The Go test validates both against those schemas.

```sh
cd backend && go test ./internal/indexer/money/            # check
cd backend && go test ./internal/indexer/money/ -update    # rewrite want after a deliberate rule change
```

The rules, all on integers and rounded toward zero:

- **Cashflows.** For each transaction and token, the residual is `in − out − swapOut + swapIn + withdrawn`. `Executed` amounts are the vault's own balance deltas, so swap legs and refunds cancel exactly, and a swap output is never a deposit. Each `Withdrawn` event is one withdrawal (`vault-withdraw`). A positive residual is deposited by the inbound transfers (`erc20-transfer`), and a negative one is withdrawn by the outbound transfers (`owner-call` when the transaction has an `OwnerCallExecuted`, else `transfer-out`).
- **Prices.** The price at time t is the newest round with a positive answer and `updatedAt ≤ t`. It is fresh when `t − updatedAt ≤ maxStaleness`. USD E6 is `raw × priceE8 / 10^(decimals + 2)`, per token and per flow.
- **Totals.** `gainLossBps = gainLoss × 10000 / netDeposited`, and it is null unless `netDeposited > 0`. `holdDepositsNow` is the pro-rata shadow portfolio (GROWTH section 2). It and the two comparison fields are null when pricing is partial or the shadow is negative.
- **Partial reasons.** The money package adds `price-missing`, `price-stale`, `flow-unpriced`, `balance-replay-mismatch` and `balance-unread`. The indexer store adds `history-incomplete` and `token-meta-missing`.
