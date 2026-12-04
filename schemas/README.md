# Schemas

These are JSON Schema 2020-12 documents. The version number is part of each filename, and a breaking change gets a new file.

| Schema | Purpose |
| --- | --- |
| [farmhands/](farmhands/README.md) `trench-digger.v1`, `trench-digger.v2`, `balancer.v1`, `weathervane.v1`, `weathervane.v2` | Farmhand settings: the owner's routine for each Farmhand, bound to the hire transaction as an `FFS1` calldata suffix and identified by `settingsHash`. The format, the cross-field rule codes, the suffix codec, and the vectors are in [farmhands/README.md](farmhands/README.md). |
| [farmhands/stock-trader.v1.schema.json](farmhands/stock-trader.v1.schema.json) | **Superseded** by the settings schemas above, and kept unchanged for the existing orchestrator. Operating parameters for the Stock Trader Farmhand: vault, grant IDs, tokens, trade size, cooldown, daily limit, minimum confidence, market-hours flag, provider, and notes. The vault enforces the grants separately. These parameters can only narrow what a grant allows. |
| [decisions/decision.v1.schema.json](decisions/decision.v1.schema.json) | The validated decision the orchestrator acts on. A `hold` carries no swap fields. A `swap` maps to `FrogVault.execute(grantId, amountIn, minAmountOut, route, deadline)` and is bound to `chainId` and `vault`. |
| [indexer/](indexer/README.md) | Indexer read API payloads: `heartbeat`, `activity`, `summary`, `history`, `proposals`, and the plan state vector case list. |
| [money/](money/README.md) | Vault money vectors, shared by `backend/internal/indexer/money` and the TS re-verifier. |
| [byo/](byo/README.md) | Bring-your-own agent: the EIP-712 pairing and proposal types, the proposal payloads, the pairing bundle and proposal request envelopes, the fingerprint wordlist, and the shared vectors with `cast-check.sh`. |
| [auth/siwe-vectors.json](auth/siwe-vectors.json) | Wallet sign-in (EIP-4361) vectors shared by `backend/internal/indexer/auth` and `apps/web/src/lib/auth`: the EIP's own examples, messages the web builder produces, `personal_sign` signatures by a test key derived from a fixed phrase, and malformed messages the strict parser refuses. See design.md, "Sign in with your wallet". |
| [reports/](reports/README.md) | Signed Farmhand reports: EIP-712 domains and types, payload schemas for each report kind (v1 and v2), the reason catalog, ingest request and response envelopes, the served report record, and test vectors with their generator and `cast` cross-check. |

`examples/<group>/<schema>/valid/` and `examples/<group>/<schema>/invalid/` hold the fixtures. The settings schemas also have `rules/` cases for their cross-field rules; see [farmhands/README.md](farmhands/README.md). Valid report requests come from `reports/vectors.json`, so `examples/reports/*-request.v1/` holds only invalid ones. `backend/internal/schemas` validates every fixture against its schema and checks that the Go decoders accept and reject the same documents:

```sh
cd backend && go test ./internal/schemas/
```

The provider `model` follows one rule in every schema that carries it (the v1 settings schemas carry none): `farmhands/stock-trader.v1`, `decisions/decision.v1`, and the `decision` and `hold` report payloads define it identically (the pattern, the rule that every `/` segment contains a letter, and the 64-byte cap; see [reports](reports/README.md)), and the Go validators share `backend/internal/modelid`. So a model the parameters, the provider, and the decision accept can always be reported, and none of them accepts a dotted hostname, IP address, URL, or `host:port`. `TestModelPatternInEverySchema` checks that the definitions stay identical.

Some rules depend on the current time, such as expiry, deadline windows, and `deadline >= expiresAt`. JSON Schema cannot express these, so the Go decoder in `backend/internal/decision` enforces them.
