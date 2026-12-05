# Frog Farm indexer

The indexer implements the components in [design.md](../../../design.md) under "Indexer and backend reporting". It runs as one process with three parts:

- **Chain follower.** It follows `VaultCreated` from the configured `FrogVaultFactory`. For every vault the factory created, it also follows `TokenSet`, `GrantCreated`, `GrantRateLimitSet`, `GrantRevoked`, `Executed`, `OwnerCallExecuted`, and `OwnershipTransferred`. The last one keeps "vaults by owner" correct after an `Ownable2Step` transfer. On-chain facts come only from the follower.
- **Ingest listener.** This private `http.Server` should listen on the tailnet address only. It serves `POST /v1/ingest/authorizations` and `POST /v1/ingest/reports`, as specified in [schemas/reports](../../../schemas/reports/README.md).
- **Read API listener.** This public `http.Server` is read-only and serves the web UI.

The code lives in the backend Go module, not in a separate `indexer/` module. Go's `internal` rule allows only packages inside `backend/` to import `backend/internal/report`, the shared report implementation. The same rule covers the `FrogVault` ABI bindings in `internal/vault` and the RPC URL rules in `internal/config`. A separate module would have to copy or re-export them, and it would bring a second dependency set to verify. The indexer adds no new Go modules. Storage uses only the standard library, and the payload schemas are checked with `santhosh-tekuri/jsonschema/v6`, which the backend already requires.

| Package | Responsibility |
| --- | --- |
| `cmd/indexer` | Command: configuration, listeners, timeouts, and shutdown. |
| `internal/indexer/config` | Strict config file loader, `INDEXER_RPC_URL` override, and the ingest bind-address check. |
| `internal/indexer/follow` | Chain follower: bounded `eth_getLogs` ranges, confirmations, reorg checks, and a restart-safe cursor. |
| `internal/indexer/store` | Durable append-only store, replayed into memory at startup. |
| `internal/indexer/ingest` | Ingest handlers and every check from design.md, plus per-signer and global rate limits. |
| `internal/indexer/api` | Read API with pagination, a CORS allowlist, and the owner-only gates (`gate.go`). |
| `internal/indexer/auth` | Wallet sign-in: EIP-4361 parsing, nonces, EOA and ERC-1271 checks, sessions, rate limits, and the vault-owner cache. |
| `internal/indexer/indexertest` | Test helpers: anvil's public development keys, log builders, and a fake grant reader. |

## Run

```sh
cd backend
go build ./cmd/indexer
./indexer --config config/indexer.example.json
```

| Flag or variable | Meaning |
| --- | --- |
| `--config` or `INDEXER_CONFIG` | Config file path. |
| `INDEXER_RPC_URL` | Overrides `rpcUrl`. Treat it as a secret: provider URLs often embed keys. The indexer redacts it from errors and logs. |
| `--allow-public-ingest` | Allows the ingest listener on a wildcard or public address. Use it only for the public HTTPS fallback; see [Deployment](#deployment). Off by default. |

At startup the indexer checks that the RPC reports the configured chain ID. It then opens the data directory, which holds a lock so only one indexer uses it. It binds both listeners before it starts the follower. It stops on `SIGINT` or `SIGTERM`, and also when a listener fails or the follower detects a reorg deeper than its confirmations.

## Configuration

[config/indexer.example.json](../../config/indexer.example.json) is a minimal example for a local anvil chain. Unknown fields are rejected. [config/indexer.hedera-testnet.json](../../config/indexer.hedera-testnet.json) and [config/indexer.base-sepolia.json](../../config/indexer.base-sepolia.json) follow the live testnet deployments, and `config/hosted/` holds their container variants.

| Field | Default | Meaning |
| --- | --- | --- |
| `chainId` | required | The chain to index. The RPC must report the same ID, and ingest rejects any other chain with `unsupported-chain`. |
| `rpcUrl` | required unless `INDEXER_RPC_URL` is set | Must use `https` or `wss`. Plain `http` or `ws` is accepted only for loopback hosts, the same rule as the orchestrator. |
| `factory` | required | The `FrogVaultFactory` address. Only vaults it created are indexed and accepted at ingest. |
| `startBlock` | `0` | The first block to scan. Use the factory's deployment block. |
| `confirmations` | `0` | The follower reads only up to `head - confirmations`. Use at least 2 on an L2 and more on L1. |
| `maxBlockRange` | `2000` | The largest `eth_getLogs` range, at most 100000. A failed query halves the range, which then grows back. |
| `addressesPerQuery` | `200` | The most vault addresses in one `eth_getLogs` filter. |
| `pollIntervalSeconds` | `5` | Wait between polls once the follower has caught up. |
| `dataDir` | required | Directory for the store. It is created with mode `0700` and the log file with `0600`. |
| `mirrorUrl` | Hedera default | Hedera chains (295, 296) only: the mirror node origin that resolves a settings transaction's long-zero sender to its EVM address (see "Hedera senders" in [design.md](../../../design.md)). Defaults to `https://testnet.mirrornode.hedera.com` on 296 and `https://mainnet-public.mirrornode.hedera.com` on 295. While it cannot be reached, the follower retries the block range instead of recording the transaction. A store indexed before this rule must be rebuilt from `startBlock` (a fresh `dataDir`) for existing records to be re-validated. The gas fetcher reads each trade's charged fee from the same mirror node (see "Gas per trade"). |
| `ingest.listen` | required | `ip:port` on the tailnet interface. |
| `ingest.reporterPerMinute`, `ingest.reporterBurst` | `60`, `20` | Token bucket per verified signer: the reporter for reports, the operator for authorizations. |
| `ingest.globalPerMinute`, `ingest.globalBurst` | `600`, `100` | Token bucket for all ingest requests, checked before decoding. |
| `readApi.listen` | required | `host:port` of the public read API. It must differ from `ingest.listen`. |
| `readApi.corsOrigins` | `[]` | Exact browser origins, such as `https://app.example`. Wildcards and paths are rejected, and plain `http` is allowed only for `localhost`. |
| `auth` | absent (off) | "Sign in with your wallet" ([design.md](../../../design.md#sign-in-with-your-wallet)). Absent means no `/v1/auth/` routes and every read public, exactly as before. |
| `auth.origins` | required with `auth` | 1 to 8 exact web origins allowed to sign in, each also in `readApi.corsOrigins`. A message's domain and URI must match the request's `Origin`. |
| `auth.gate` | `[]` | Owner-only data groups: `reports` (withholds `payloadBase64` on `/grants/{id}/reports`, `/heartbeat`, `/activity` unless the caller holds a session for the vault's current owner), `proposals` (`/proposals`: `401`/`403` without an owner session), `agent-config` (reserved; gates nothing yet). Empty gates nothing. |
| `auth.cookieDomain` | `""` | Empty for a host-only `__Host-ff_session_<chainId>` cookie on the indexer's hostname (recommended), or a parent domain such as `.frogfarm.xyz` for `__Secure-ff_session_<chainId>`. |
| `auth.clientIpHeader` | `""` | `CF-Connecting-IP` behind a Cloudflare Tunnel, so sign-in rate limits key on the visitor, not the tunnel. Refused with a public `readApi.listen`. |
| `auth.sessionTtlSeconds`, `auth.maxSessionsPerAddress`, `auth.ownerCacheSeconds` | `86400`, `5`, `30` | Session lifetime (at most 24 h), live sessions per wallet (the oldest ends past it), and how long an `owner()` read is reused (at most 300 s). |
| `auth.disableErc1271` | `false` | Accept only EOA signatures; contract wallets cannot sign in. |

## Deployment

[DEPLOY.md](DEPLOY.md) covers the container image, storage, ports, and the health check.

- **Run ingest on the tailnet only.** Set `ingest.listen` to the indexer host's Tailscale address, such as `100.101.102.103:8081`. The indexer refuses to start when `ingest.listen` is `0.0.0.0`, `[::]`, has an empty host, is a hostname, or is a public IP. Loopback, private (RFC 1918 and IPv6 ULA, which includes Tailscale's `fd7a:115c:a1e0::/48`), and `100.64.0.0/10` addresses are accepted. Restrict the ingest port to the backend host with Tailscale ACLs.
- **Public fallback.** Without a tailnet, put ingest behind an HTTPS reverse proxy and start the indexer with `--allow-public-ingest`. The backend's address is then visible to the proxy host. Turn off access logging for the ingest routes on the proxy, because the indexer itself never logs or stores remote addresses.
- **Read API.** Expose `readApi.listen` through a TLS-terminating reverse proxy or the platform's HTTPS ingress, and list the web UI's origin in `readApi.corsOrigins`. The read API has no write endpoints except, with an `auth` section, the two sign-in POSTs (`/v1/auth/verify` and `/v1/auth/logout`), which change only sessions. It answers any other method than `GET`, `HEAD`, or a CORS preflight with `405`.
- **Remote addresses.** No handler reads `RemoteAddr` or forwarding headers, except the optional sign-in endpoints (`auth`), which key their per-client rate limits on an HMAC of the client address under a per-process random key (`RemoteAddr`, or `CF-Connecting-IP` with `auth.clientIpHeader`). The address itself is never stored, logged, or echoed. Responses never echo a request. Both servers discard `net/http`'s internal error log, which can contain client addresses in TLS and panic messages. The tests check that the read API, the store file, and the log never contain a sender's address.
- **Backups.** The store is one append-only file, `indexer.log`. Back it up while the indexer is stopped, or copy it and let the next start drop a torn final line.
- **Upgrading to gas per trade (B9), and rolling back.** The new binary appends `gas` records to `indexer.log`, and an older binary refuses to open a log that holds one (the record decoder is strict). So:
  1. Before the upgrade, stop the indexer and back up the data directory: `cp -a <dataDir> <dataDir>.pre-b9`.
  2. Start the new binary on the same `dataDir`. No migration or manual backfill is needed: the gas fetcher works through the existing executions, 20 per 30 s, and logs `gas fees stored` with `stored` and `pending` counts.
  3. To roll back, stop the indexer, then either restore the backup (`<dataDir>.pre-b9`; the old binary re-reads the blocks after it), or keep the current log and strip only the gas records, which the new binary fetches again if it returns: `grep -v '^[0-9a-f]\{8\} {"t":"gas"' <dataDir>/indexer.log > indexer.log.nogas && chmod 600 indexer.log.nogas && mv indexer.log.nogas <dataDir>/indexer.log`. Every line has its own checksum, so removing whole lines leaves the others valid. Then start the old binary.

## Ingest

Both endpoints read at most 16 KiB of the body and reject a larger one with `payload-too-large` before decoding. They accept `Content-Type: application/json` or no content type. Requests are decoded strictly: unknown, missing, repeated, or differently cased members are `malformed`. Responses follow `authorization-response.v1` and `report-response.v1`. They carry only `schemaVersion`, `status`, `code`, and, for `retry`, `retryAfterSeconds` with a matching `Retry-After` header.

An **authorization** is accepted when:

1. its signature recovers to `operator` for the configured chain (`report.AuthorizationRequest.Verify`), and the request names the configured chain;
2. the factory created the vault (`unknown-vault` otherwise);
3. `getGrant(grantId).operator` equals `operator`, read with `eth_call` at the latest block (`operator-mismatch`). A failed read returns `retry` with `unavailable`;
4. `nonce` is above the stored highest nonce for the vault, grant, and operator (`stale-nonce`). Resubmitting the stored authorization with the same signature returns `duplicate`;
5. for a non-zero `reporter`, `expiresAt` is in the future (`authorization-expired`). A revocation is accepted whatever its `expiresAt`.

The new highest-nonce authorization is written and synced to disk before the indexer responds.

A **report** is accepted when:

1. its signature recovers to `reporter`, `keccak256(payload)` equals `payloadHash`, and the payload passes the byte rules and its kind's JSON Schema (`payload-invalid`);
2. the factory created the vault;
3. the stored highest-nonce authorization for the vault, grant, and operator names this reporter. A revocation or another reporter returns `reporter-not-authorized`. Its signature must also recover to `operator` over the authorization rebuilt from the report's chain, vault, grant, operator, and reporter, and `issuedAt` must not be after its `expiresAt` (`authorization-expired`);
4. `getGrant(grantId).operator` equals `operator` on-chain;
5. the grant was not revoked at or before `issuedAt`. The revocation time is the `GrantRevoked` block time from the follower. Reports issued earlier are kept as history. If `getGrant` shows the grant revoked but the follower has not yet confirmed the revocation block, the indexer cannot know the revocation time, so it answers `retry` with `unavailable`;
6. `issuedAt` is within five minutes of the indexer's clock (`clock-skew`);
7. `sequence` is above the last stored sequence for the vault, grant, and operator, and `issuedAt` is not before that report's `issuedAt` (`sequence-not-increasing`).

A resubmission with the same sequence and signature returns `duplicate`. The indexer checks for it before any chain read, so the backend can retry after a lost response even during an RPC outage. Steps 3, 5, and 7 run again under the store lock, so two concurrent submissions cannot both take one sequence, and a revocation stored meanwhile applies.

The factory must create a vault, and the follower must confirm that creation, before any ingest for the vault succeeds. Until then the indexer answers `unknown-vault`.

| HTTP status | Codes |
| --- | --- |
| 200 | `accepted`, `duplicate` |
| 400 | `malformed`, `unsupported-chain`, `payload-hash-mismatch`, `payload-invalid`, `clock-skew` |
| 403 | `bad-signature`, `signer-mismatch`, `reporter-not-authorized`, `authorization-expired`, `operator-mismatch`, `grant-revoked` |
| 404 | `unknown-vault` |
| 409 | `stale-nonce`, `sequence-not-increasing` |
| 413 | `payload-too-large` |
| 429 | `rate-limited` (retry) |
| 503 | `unavailable` (retry) |

## Read API

All endpoints are `GET`, except the optional sign-in routes below. Lists take `offset`, default 0, and `limit`, default 50 and at most 200. They return `{"items": [...], "total": n, "nextOffset": n|null}`. These lists only grow at the end, so offsets stay valid between pages.

Vaults by owner and vaults by operator are the exception, because a transfer removes a vault from one owner's list and adds it to another's, which would shift offsets. It takes `cursor`, default 0, and `limit`, refuses `offset`, and returns `{"items": [...], "total": n, "nextCursor": n|null}`. Pass `nextCursor` as the next request's `cursor`. The cursor is a position in the creation order of all the factory's vaults, which never changes, so a vault the owner keeps is never skipped or repeated when other vaults are transferred between page requests. A vault transferred to the owner meanwhile appears if it was created after the cursor. Addresses in paths are 40 hex digits in any case. Large integers are decimal strings.

| Path | Returns |
| --- | --- |
| `/v1/status` | Chain ID, factory, start block, last indexed block, and vault count. |
| `/v1/owners/{owner}/vaults` | Vaults the owner currently owns, in creation order, paged with `cursor`. |
| `/v1/operators/{operator}/vaults` | Vaults that gave the operator at least one grant, in creation order, paged with `cursor` like the owner list. Each item is the vault with `grants`: only that operator's grants, in the `/grants` shape. With `?active=true`, only grants that are not revoked and expire after the indexer's clock are kept, and vaults left without one are dropped. The hosted Farmhand runner (`farmhand fleet`) discovers its vaults here; the list is advisory, and the runner re-reads every grant and the settings on-chain before it trades. |
| `/v1/vaults/{vault}` | One vault: owner, creator, and creation block, time, and transaction. |
| `/v1/vaults/{vault}/tokens` | The latest `TokenSet` for each token. |
| `/v1/vaults/{vault}/grants` | Grants with their limits, routes, and rate limit. Each includes `spent` (the sum of `Executed` `amountIn`), execution count, revocation block, time, and transaction, and `currentAuthorization` (the stored highest-nonce authorization in the `authorization-request.v1` shape, possibly a revocation). |
| `/v1/vaults/{vault}/grants/{grantId}` | One grant. This and the grant's `authorization` and `reports` endpoints answer `404` with `unknown-grant` until the follower has indexed the grant's `GrantCreated`, and with `unknown-vault` for a vault the factory did not create. |
| `/v1/vaults/{vault}/grants/{grantId}/authorization` | The grant's current authorization with the operator's signature. |
| `/v1/vaults/{vault}/grants/{grantId}/reports` | Accepted reports in sequence order. Each follows [report-record.v1](../../../schemas/reports/envelopes/report-record.v1.schema.json): the signed message, the reporter signature, the exact payload bytes as base64, the full authorization message and operator signature it was accepted under, and the indexer's `receivedAt`. |
| `/v1/vaults/{vault}/executions` | `Executed` events in chain order, optionally filtered with `?grantId=`. Each includes `contextReports`: the sequences of `execution-context` reports that name the event's transaction and match its vault, grant, and operator. The UI shows such a report only next to that event. Each also includes `gas` (see "Gas per trade"): `status` (`exact`, `pending`, or `unavailable`), `reason` (null when exact; `gas-pending`, `gas-mismatch`, `gas-fee-unsupported`, `gas-l1-fee-missing`, or `gas-payer-unresolved`), `feeRaw` (the whole transaction's fee in 18-decimal native units, only when exact), `decimals` (18), `payer` and `paidBy` (`platform` for a house operator, `agent` otherwise; null while pending), `source` (`receipt` or `mirror`), and `txExecutions` (how many executions share the transaction and its fee). |
| `/v1/vaults/{vault}/fills?grants=1,2` | A grant set's fills as a `costbasis.Ledger`, built from the indexed `Executed` events without chain reads: `grants` (1 to 16 distinct decimal IDs, sorted ascending in the response; otherwise `400` with `bad-grants`), `indexedBlock`, `fromBlock` (the lowest creation block of the known listed grants, or 0), `count`, `lastBlock`, `fingerprint` (the keccak chain over the fills' transaction hashes), `byGrant` with exact decimal `amountIn` and `amountOut` sums for every listed grant, and one page of the fills in chain order (`offset` and `limit`, default 50 and at most 200, with `nextOffset` for the next page or `null` on the last; follow `nextOffset` to read them all), or none with `fills=none` (`400` with `bad-fills` for any other `fills` value or `fills=none` with `offset` or `limit`). `count`, the sums, and the fingerprint always cover every fill. A Farmhand runner reconciles against the totals (`fills=none`) before a take-profit sell. |
| `/v1/vaults/{vault}/proposals` | BYO agent proposals ([proposals.v1](../../../schemas/indexer/proposals.v1.schema.json)), newest first. `adapter.enable` items carry `adapterWatch` (see "Adapter codehash watch"); other kinds carry `null`. |
| `/v1/vaults/{vault}/adapters` | The adapters the vault has enabled ([adapters.v1](../../../schemas/indexer/adapters.v1.schema.json)), with the codehash recorded at enable time, the latest read, and `status` `unchecked`, `ok`, or `adapter-changed`. Strong ETag. |
| `/v1/vaults/{vault}/owner-calls` | `OwnerCallExecuted` events: target, value, and selector. |
| `/v1/vaults/{vault}/settings` | Farmhand settings ([schemas/farmhands](../../../schemas/farmhands/README.md)): `current`, the latest valid record per Farmhand (served on every page), and a page of `history`, every settings transaction in chain order, paged with `offset` and `limit` (default 50, at most 200) with `historyTotal`, `historyOffset`, and `nextOffset`. A record has `index` (its position in the history, so a runner can read only the records after the current one), `farmhand`, `status` (`valid` or `invalid`), `error` (the first failure's code) and `issues`, `settingsHash`, `settingsJson` (the canonical JSON exactly as carried, as a string), `settings` (the same as an object), `txHash`, `block`, `blockTime`, `txIndex`, and `from`. The status is **advisory**: it checks the binding, the schema, the rules, every operator's grants, and the vault's token settings as of the transaction, but not the Farmhand operator's own grants, amounts in token decimals, or live feeds. A runner re-verifies a record against the chain before using it. |

**Sign-in routes** (only with an `auth` section; [design.md](../../../design.md#sign-in-with-your-wallet)). `GET /v1/auth/nonce` (allowlisted `Origin` only), `POST /v1/auth/verify` with `{"message","signature"}`, `GET /v1/auth/session`, and `POST /v1/auth/logout` (optional `{"all": true}`). The POSTs need an allowlisted `Origin` and `X-Frogfarm-Auth: 1`; logout also needs `X-Frogfarm-CSRF` with the session's `csrfToken`. Errors are `{"error": code}`: `origin-not-allowed`, `csrf-header-missing`, `csrf-token-mismatch`, `rate-limited` (with `Retry-After`), `bad-content-type`, `bad-request`, `bad-message`, `bad-signature-encoding`, `wrong-domain`, `wrong-uri`, `wrong-chain`, `wrong-statement`, `unsupported-field`, `missing-expiration`, `expired`, `expiration-too-far`, `bad-issued-at`, `not-yet-valid`, `bad-nonce`, `bad-signature`, `signature-check-unavailable`, `busy`. Gated reads answer with `X-Frogfarm-View: owner` or `public`; a denied read answers `401 sign-in-required`, `403 not-vault-owner`, or `503 owner-check-unavailable`.

Token balances are not indexed or served, a deliberate deferral in this first version of the indexer. The browser reads each vault's token balances directly from the chain, for example with `balanceOf` on the tokens listed by `/v1/vaults/{vault}/tokens`. Balances change with every transfer, including plain ERC-20 transfers into the vault that emit no vault event, so following them would mean following every token's `Transfer` logs or polling `balanceOf`. design.md records the same deferral.

## Storage

The store is a single append-only file, `<dataDir>/indexer.log`. Each line is `<crc32c> <JSON record>`. Its first record binds the directory to the chain ID, factory, and start block; a different configuration refuses to open it. Records are:

- **chain batch**: the raw logs of a block range, verbatim with block hash, block time, transaction hash, and log index, the new cursor (last block and its hash), and the settings transactions in the range (sender, target, status, and the calldata after the vault call);
- **authorization**: the message and signature exactly as received, with `receivedAt`;
- **report**: the message, signature, and payload base64 exactly as received, with the covering authorization and `receivedAt`;
- **money records** (token metadata, Chainlink rounds, transfer backfills; see `store/money.go`);
- **gas**: a batch of fetched transaction fees (see "Gas per trade"). An older indexer binary cannot read a log that holds gas records; see "Deployment" for the upgrade backup and rollback.
- **adapterCode** and **adapterChange**: the codehash recorded for an adapter enable, and a read that latched `adapter-changed` (see "Adapter codehash watch"). An older indexer binary cannot read a log that holds either.

Settings records are derived on apply and on replay from the stored settings transactions and the vault state as of each transaction. Data directories written before settings indexing replay unchanged, but they hold no settings for the blocks they had already processed; start a new data directory to index those. An older indexer binary cannot read a log that holds settings transactions.

Every append is synced before the indexer acknowledges it. On start, the indexer replays the file into memory and decodes the logs with the same code it uses live. It drops a torn final line from a crash during an append. It refuses to start if any other line is damaged. To bound writes, a range without logs is written at most once a minute. After a restart, the follower re-reads those empty blocks.

Limitations: the whole state is held in memory, and the file is never compacted. That suits the hackathon's scale. A reorg deeper than `confirmations` stops the follower, because it found that the stored cursor block is no longer canonical: its hash changed, the node reports it as not found, or the canonical head is below it. To recover, start with a new data directory, raise `confirmations`, and have the backend resubmit its authorizations.

## Gas per trade

The gas fetcher (`follow.GasFetcher`, PLAN B9) records the fee each transaction with an `Executed` event actually paid, once. Every 30 s it takes up to 20 transactions the store has no fee for, oldest first, and stores what it learned in one `gas` record. A stored fee is never asked for again, also after a restart, so the cost is one receipt per trade (on Hedera, plus two mirror reads), ever. Existing executions are backfilled the same way after an upgrade, 20 per 30 s; no migration is needed.

- **EVM chains**: `eth_getTransactionReceipt`, which must name the transaction, the indexed block and block hash, status 1, and a sender. The fee is `gasUsed × effectiveGasPrice`, plus `l1Fee` on the OP-stack chains (Optimism 10, Base 8453, Base Sepolia 84532, OP Sepolia 11155420). An OP-stack receipt without `l1Fee` is `gas-l1-fee-missing`, never an L2-only fee. A blob transaction, a non-zero OP-stack operator fee, or no `effectiveGasPrice` is `gas-fee-unsupported`. Addresses compare as bytes, so the hex case of `from` never matters.
- **Hedera (295, 296)**: the fee comes from the mirror node (`mirrorUrl`), because Hedera charges at least 80% of the gas limit, so `gasUsed × effectiveGasPrice` under-reports. `GET /api/v1/contracts/results/{txHash}` must name the same hash, block, and block hash (its first 32 bytes) with result `SUCCESS`, and gives the consensus timestamp, the value sent (`amount`, tinybar), and the sender's account; `GET /api/v1/transactions?timestamp=` gives `charged_tx_fee` and the parent record's HBAR transfers, which hold each account's net change (fee, value, and anything the call moved). The fee is `charged_tx_fee`, attributed to the sender only when the sender's net debit is exactly `charged_tx_fee + amount`. Any other debit (the relay paid part of the fee, the call paid HBAR to or from the sender) cannot be split exactly and is `gas-payer-unresolved`. The fee is stored in weibar (tinybar × 10^10), the unit `eth_getBalance` uses on Hedera.
- **Hedera payer**: Hedera names an account either by its EVM alias or by its long-zero address (`0x00…` + account number). The receipt's `from` must belong to the mirror's sender account (an alias is resolved with `GET /api/v1/accounts/{address}`). A long-zero `from` is replaced by the `Executed` operator whose account it is, else by the account's alias (`GET /api/v1/accounts/0.0.N`). The fact keeps both the EVM payer and `payerAccount`, and `paidBy` is `platform` when `houseOperators` lists the payer in either form.

Fees are in the native coin's 18-decimal units. Unknown is never 0: a transaction without a record is `pending`. RPC and mirror failures, a mirror 404 (it lags consensus), 429, and 5xx are retried with exponential backoff from 1 minute up to 1 hour (in memory, so a restart retries at once). An answer that contradicts the execution is asked again 3 times and then stored as `unavailable` with its reason; it is never retried after that.

`/summary` serves `plan.assets[].book.gasPaidByPlatform` (summary.v1): `symbol`, `decimals` (18), and `amountRaw`, the sum of the fees of the book's fill transactions (each once) that a house operator paid. `amountRaw` is null with `reason` `gas-pending` (some fee not fetched yet), `gas-unavailable`, or `gas-shared-tx` (a fill's transaction also traded outside the book). A BYO plan's agent pays its own gas, so its `amountRaw` is `"0"` once every fee is known. `/fills` is unchanged.

## Adapter codehash watch

Agent-built adapters (BYO scope 7) can change behaviour if their code changes, for example through a `SELFDESTRUCT` and redeploy at the same address. The adapter watcher (`follow.AdapterWatcher`) flags that as `adapter-changed`:

- The store keeps each vault's adapter flags from `AdapterSet`. When an adapter is enabled (after being disabled or never set), its baseline codehash is, in order of preference:
  - the codehash of the `adapter.enable` proposal that this `AdapterSet` executed: the code the owner approved, which the ingest checked against the chain;
  - else keccak256 of its runtime code at the enabling block, read by the watcher and kept in an `adapterCode` record so a restart never moves it. A successful read of no code records keccak256 of empty code, so code deployed after the enable is a change and never becomes the baseline;
  - else, only when the node cannot serve the enabling block at all (an RPC error), the code at the latest block, which `codehashBlock` shows.

  A repeated enable keeps the baseline. Disabling drops it, and enabling again sets a new one.
- An `adapter.enable` proposal's baseline is its signed `codehash`, which the ingest checked against the chain when it accepted the proposal.
- Every 5 minutes the watcher re-reads the code (`eth_getCode` at the latest block) of every watched adapter, each address once however many vaults use it: the adapters enabled on any vault and the adapters of open `adapter.enable` proposals. At most 100 reads per sync, round-robin. The latest reads are held in memory.
- **The flag latches.** The first read that differs from a baseline is written as an `adapterChange` record and sets `adapter-changed` for that baseline. After a restart the latched watch serves that record's read as `observedCodehash` and `checkedAt` until the next read. A read that started before the adapter was last enabled or disabled on any vault (the store's adapter generation moved during the read) is ignored, so it cannot flag a new baseline. The flag stays set if the code changes back (A → B → A), and survives restarts. The indexer logs `adapter code changed since it was enabled or proposed` once. Only a new baseline clears it: the owner disables the adapter (`setAdapter(adapter, false)`) and, to accept the new code, enables it again. A proposal's flag never clears.
- `adapter.enable` proposals are `executed` by the first indexed `AdapterSet(adapter, true)` on the vault after `basedOnBlock` and no later than `expiresAt`.

The watch is advisory, like every indexer status: the browser re-reads the code itself before it shows any adapter as safe.

## Follower details

Each step reads the head, checks that the stored cursor's block hash is still canonical, and processes the next range up to `head - confirmations`. First it queries `VaultCreated` from the factory. Then it queries the followed vault events for all known vaults and the vaults created in that range, in chunks of `addressesPerQuery`. A vault's own logs from its creation block are applied after its `VaultCreated`. Every log's block hash must match the node's block at that height, and the range's last block must keep the hash it had before the cursor check, or the range is retried. The second rule catches a reorg that lands while the range is read, even one that replaces only blocks without followed logs; the next step's cursor check then stops the follower if the reorg reached a processed block. A head below the stored cursor block, or a cursor block the node reports as not found (a `null` block), is a deep reorg and stops the follower, also when the head is below `confirmations`. For each transaction in which a vault emitted `GrantCreated` or `AdapterSet`, the follower also reads the transaction and its receipt, requires them to be from the logs' block, and keeps the calldata after the vault call's canonical ABI encoding when it is not empty, keeping at most one byte more than the largest valid suffix so a huge tail is never stored (the decode result is the same). Calldata that does not split cleanly but contains the suffix magic is kept as a `calldata-malformed` record. The store then checks the binding (status, target, owner-only event, sender equal to the indexed owner), decodes the suffix, and validates the settings against the vault's grants at that point. A transaction the node cannot return consistently stops the follower like any other RPC error and is retried, so a missing settings record is never silently skipped. Other RPC errors are transient: they are logged with the RPC URL redacted and retried with backoff. Point `rpcUrl` at one node or at a provider with a consistent view of the chain, because a load balancer that answers from a node lagging behind the cursor makes the follower stop.

## Tests

```sh
cd backend
go test ./internal/indexer/...
INDEXER_ANVIL_TEST=1 FOUNDRY_BIN=/path/to/foundry go test -run Anvil -v ./internal/indexer/follow/
```

- `ingest` tests every rejection path, run through the HTTP handler: wrong signer, foreign grant, revoked before `issuedAt`, stale or future `issuedAt`, replayed or lower sequence, altered payload, schema violation, oversized body or payload, superseded nonce, zero-address revocation, expired authorization, unknown vault, unsupported chain, malformed body, RPC outage, rate limits, and concurrent submissions of one sequence. It also tests the happy path and every negative case from `schemas/reports/vectors.json`, with a restart in between. Every response is validated against its response schema. `TestEmbeddedPayloadSchemasMatchSpec` fails when the embedded payload schemas drift from `schemas/reports/payloads`.
- `api` checks that no read endpoint, response header, store file, or log line contains a sender's address or forwarding header. It also checks that served records match `report-record.v1` and re-verify like the browser does, and it tests pagination, including the vaults-by-owner cursor across a transfer between pages, the CORS allowlist, and that no write method is served.
- `follow` `TestFollowerIndexesSettings` runs a hire, a non-canonical update, an owner transaction without settings, a rule failure, a non-owner sender, a relayed transaction, and a valid settings-only update through the fake chain, the store, a replay, the read API, and the runner's client.
- `store` tests event decoding, replay, durable nonces, torn-line recovery, corruption and configuration mismatch, and the directory lock.
- `follow` tests confirmations, bounded ranges, restart, deep reorgs (a replaced cursor block, a reorg during a range, a canonical chain shorter than the cursor, and a cursor block that is no longer found), transient cursor lookup errors, inconsistent logs, and range shrinking against a fake RPC, and the `null`-block mapping against a JSON-RPC server. `TestFollowerAgainstAnvil` starts anvil and runs `contracts/script/HederaDemo.s.sol` against it. It finally reverts anvil to a snapshot below the cursor and checks that the follower stops with a deep reorg. The script deploys the factory and a vault, sets tokens, creates a rate-limited grant, swaps, and revokes. The test then adds an owner call with `eth_sendTransaction` from an unlocked anvil account, follows the chain, and checks every indexed fact. It also checks the on-chain `getGrant` read and revocation-time ingest against that chain. The script's broadcast files and the `deploy/records/31337/` record are gitignored.
