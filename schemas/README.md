# Schemas

These are JSON Schema 2020-12 documents. The version number is part of each filename, and a breaking change gets a new file.

| Schema | Purpose |
| --- | --- |
| [farmhands/stock-trader.v1.schema.json](farmhands/stock-trader.v1.schema.json) | Operating parameters for the Stock Trader Farmhand: vault, grant IDs, tokens, trade size, cooldown, daily limit, minimum confidence, market-hours flag, provider, and notes. The vault enforces the grants separately. These parameters can only narrow what a grant allows. |
| [decisions/decision.v1.schema.json](decisions/decision.v1.schema.json) | The validated decision the orchestrator acts on. A `hold` carries no swap fields. A `swap` maps to `FrogVault.execute(grantId, amountIn, minAmountOut, route, deadline)` and is bound to `chainId` and `vault`. |
| [reports/](reports/README.md) | Signed Farmhand reports: EIP-712 domains and types, payload schemas for each report kind, ingest request and response envelopes, the served report record, and test vectors with their generator and `cast` cross-check. |

`examples/<group>/<schema>/valid/` and `examples/<group>/<schema>/invalid/` hold the fixtures. Valid report requests come from `reports/vectors.json`, so `examples/reports/*-request.v1/` holds only invalid ones. `backend/internal/schemas` validates every fixture against its schema and checks that the Go decoders accept and reject the same documents:

```sh
cd backend && go test ./internal/schemas/
```

Some rules depend on the current time, such as expiry, deadline windows, and `deadline >= expiresAt`. JSON Schema cannot express these, so the Go decoder in `backend/internal/decision` enforces them.
