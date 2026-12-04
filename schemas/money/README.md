# Vault money vectors

[vectors.json](vectors.json) holds the shared cases for vault-level money math (PLAN D3 and 2.9): cashflows with swap legs subtracted, the holding comparison with cross-token withdrawals, partial pricing, and the oversell-safe result since hire. These are separate from the plan cost basis, which stays in `backend/farmhand/costbasis` and `schemas/farmhands/costbasis-vectors.json` (#36).

| Side | Code |
| --- | --- |
| Go | `backend/internal/indexer/money` (B4) |
| TS | `lib/money/verify.ts` (C5, wave 3) |

S0 ships only the case list. Each case's `input` and `want` are `null` until B4 fills them. The output field names are those of `money` in [../indexer/summary.v1.schema.json](../indexer/summary.v1.schema.json). `backend/internal/schemas` checks that the file parses and that case names are unique.
