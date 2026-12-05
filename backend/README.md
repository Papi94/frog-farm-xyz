# Frog Farm orchestrator

This is the original Go orchestrator. It was built for a model-driven Stock Trader Farmhand, which was not shipped as a hosted Farmhand, and its parameter file is still `stock-trader.v1`. Each tick reads a bounded snapshot of vault and oracle state and asks a decision provider for `hold`, `buy`, or `sell`. Policy then turns that answer into a `decision.v1`. The orchestrator simulates `FrogVault.execute` from the operator address and submits the swap only when validation and simulation both pass. Every tick appends a record to a JSONL audit log. When [signed reporting](#signed-reports) is configured, a background reporter then sends the tick to the indexer as a signed report.

Requirements: Go 1.26 or later. `go.mod` pins the build toolchain to go1.27.4, so with `GOTOOLCHAIN=auto` (the Go default) an older local Go downloads that toolchain, verified through the Go checksum database. If your environment sets `GOTOOLCHAIN=path`, install go1.27.4 or run `GOTOOLCHAIN=auto go build -o bin/farmhand ./cmd/farmhand`.

`RPC_URL` must use `https` or `wss`. Plain `http` or `ws` is accepted only for loopback hosts, such as a local anvil node, because the orchestrator signs with the operator key.

The provider chooses only the action. Code sets everything else:

| Field | Source |
| --- | --- |
| `amountIn` | `tradeSize` from the parameters. It can shrink to fit the grant's per-trade cap, the remaining budget, or the vault balance. It never grows. Sells convert the quote size to stock units with the Chainlink prices. |
| `minAmountOut` | Set by `internal/minout` from on-chain reads. With the vault's price check on for both tokens, `vault.priceFloor(grantId, amountIn)` must return `oracleChecked == true` and a non-zero floor, and the minimum is the larger of that floor and a fresh venue quote less the owner's slippage limit (the floor alone when no quote can be read). With the check off for either token, `priceFloor` returns `oracleChecked == false`, and the minimum is the venue quote less the slippage limit, raised to the guarded adapter's TWAP floor for swaps through that adapter. It is never zero: with no quote the tick holds with `quote-unavailable`. The quote comes from the adapter's own `quote` for `token-pair` routes (Hedera's OracleSwapAdapter), Uniswap QuoterV2 for `v3-path` routes, and the V4Quoter for `v4-poolkey` routes, at the `uniswap.quoterV2` and `uniswap.v4Quoter` addresses in the chain config. The slippage limit is the settings' `maxSlippageBps` (default 50, at most 500), or the guarded adapter's own per-vault `maxSlippageBps` for swaps through an adapter in `uniswap.guardedAdapters`. |
| `route` | A Uniswap Trading API quote, converted to a packed v3 path, or the static route for the pair from the chain config, in the encoding the grant's adapter reads (see [Routes](#routes)). Either way the grant must allow the route: `isRouteAllowed(grantId, keccak256(route))` is checked on-chain. |
| `deadline`, `expiresAt` | `execution.deadlineSeconds` and `execution.decisionTtlSeconds` in the chain config. |

Policy holds with a reason in these cases:

- The grant uses a token with `oracleCheckDisabled` and no venue quote can be read (`quote-unavailable`). With a quote it trades; the price check is the owner's option.
- On a mainnet, the grant uses a token with `oracleCheckDisabled` through an adapter that is not in `uniswap.guardedAdapters` (`unbounded-price`): nothing on-chain would bound its price.
- A token with the price check on has `maxSpreadBps` above the recommended 100.
- A token's vault feed differs from the chain config. A token with the check off and no vault feed skips this check.
- The grant is revoked, expired, owned by another operator, or covers the wrong token pair.
- The adapter is disabled.
- The provider's confidence is below `minConfidence`.
- The market is closed and `marketHoursOnly` is set.
- The grant has no executions left in its on-chain rate-limit window: `executionsRemaining(grantId)` returns 0. The reason names the window reset time. When every configured grant is rate limited, the tick holds before asking the provider.
- The cooldown or `maxTradesPerDay` would be exceeded.
- The L2 sequencer is down.
- No allowed route exists.
- A [preflight](#preflights) fails: the transaction cannot be priced within the fee cap (`gas-price`), the operator holds too little gas (`operator-gas-low`), or an inventory adapter holds too little of the output token (`adapter-inventory`).

The vault enforces the grant, its rate limit, and the oracle floor again at execution. If another instance uses the grant's last execution after the policy read, the simulation reverts with `RateLimited(windowResetsAt)`. The orchestrator records it as a `simulation-failed` result with a readable reason, `grant rate limited until <time>`, and `rateLimitedUntil`, and does not submit.

### Trade limits across restarts and instances

The cooldown and `maxTradesPerDay` history comes only from the local audit log (`--audit-log`). It survives restarts of one instance, but another instance, or this instance with a different or deleted audit log, does not see those trades. The cross-instance bound is the grant's on-chain rate limit: `maxExecutionsPerWindow` successful executions per `windowSeconds`, enforced by the vault for every caller. The recommended default is 4 per 6 hours. Read it with `executionsRemaining(grantId)`.

## Packages

| Package | Responsibility |
| --- | --- |
| `internal/config` | Chain config JSON, Farmhand parameters, and environment. Secrets are wrapped so they never print. |
| `internal/params` | Strict loader for `schemas/farmhands/stock-trader.v1` (superseded by the settings schemas; kept for the current orchestrator). |
| `internal/settings/jcs` | Strict I-JSON parser (no duplicate names, lone surrogates, invalid UTF-8, out-of-range numbers, or deep nesting) and RFC 8785 canonical serialization. |
| `internal/settings` | Farmhand settings ([schemas/farmhands](../schemas/farmhands/README.md)): canonical form and `settingsHash`, the `FFS1` calldata suffix codec, validation against the embedded schemas and the ordered cross-field rules, the owner binding check, and `LoadAndVerify`, which a runner calls before each tick to re-verify the indexer's current settings against the chain, including the operator's grants and every basket token's vault setting and feed (whitelisted, oracle-checked, default spread and feed age, a fresh positive answer), and hold with `settings-unverified` and a typed reason on any failure. Shared with the indexer. `Verify` also returns the transaction and permit it checked, and `GrantsCreated` reads a hire's grant IDs from its `GrantCreated` events. Wired into `farmhand fleet` (see [Hosted fleet](#hosted-fleet-farmhand-fleet)); the single-vault `farmhand` still reads `--settings` files. |
| `internal/decision` | Strict `schemas/decisions/decision.v1` encoder and decoder. Rejects unknown fields, unknown kinds, swap fields on a hold, and expired decisions. |
| `internal/vault` | FrogVault bindings over the embedded ABI, plus revert decoding (`RateLimited` names the reset time) and `Executed` parsing. |
| `internal/market` | Snapshot: Chainlink `latestRoundData` with staleness, vault balances, token settings, grant state with `executionsRemaining`, and sequencer. |
| `internal/provider` | `Provider` interface, the OpenRouter decisions client (pinned Liquid model), the JEV System One client, and a deterministic mock. |
| `internal/strategy` | Strategy registry (`jev`, `mock`, `openrouter`, `rules.dca`), typed hold reasons, the vault-floor order builder, Hopper (`rules.dca`), and the Weathervane almanac and guide rules (not registered yet). |
| `internal/route` | Route encodings (`v3-path`, `token-pair`, `v4-poolkey`) with strict validation, and the Uniswap Trading API `/v1/quote` client (CLASSIC only, converted to a v3 path) with a static route fallback. |
| `internal/preflight` | Operational checks before simulation: gas price within the cap, operator gas for N trades, and adapter inventory. |
| `internal/oplock` | The per-operator lock that keeps two signing processes off one operator. |
| `internal/policy` | Answer, parameters, and chain state to a hold or swap decision. |
| `internal/exec` | `eth_call` simulation, fee plans (`eip1559` or `legacy-gasprice`), operator signing from a hex key or keystore, submission, receipt, and `Executed` event. |
| `internal/audit` | Append-only JSONL records with secrets redacted. |
| `internal/farmhand` | One tick, wiring the packages above, and the bridge that runs an SDK strategy inside it. |
| `internal/report` | Signed report specification from `schemas/reports`: EIP-712 authorization and report digests, signing that refuses keys other than the message's operator or reporter, bounded body reading and strict envelope decoding, a check that `reporter` differs from `operator`, signature verification (`v` 27 or 28, low `s`), payload byte checks, payload schema checks for each kind (`ValidatePayload`), and authorization coverage. Shared with the indexer. |
| `internal/reporter` | Signed reporting after each tick: payloads from allowlisted audit fields, the durable per-grant sequence file, the ingest client, and the authorization file. |
| `internal/fleet` | The hosted runner behind `farmhand fleet`: discovery, on-chain settings verification, one farmhand per vault, Farmhand, and asset with its own state directory, the shared nonce manager, the fleet-wide gas guard, the tick bounds, and the per-vault journal. |
| `cmd/farmhand` | CLI, including `farmhand authorize-reporter` and `farmhand fleet`. `plugins.go` links in the SDK strategies. |
| `cmd/settings` | Settings tool that never signs: `calldata` builds a settings-only update (`multicall([setAdapter(adapter, true)])` plus the suffix), `check-tx` checks a mined transaction's binding and suffix and compares its input with the signed calldata byte for byte, and `verify` runs `LoadAndVerify` against a live indexer and RPC. |
| `farmhand/sdk`, `farmhand/sdk/sources`, `farmhand/sdk/guards`, `farmhand/sdk/sdktest` | The public Farmhand SDK: interfaces, the pure engine, Coinbase and Chainlink signal sources, reusable guards, and test helpers. See [farmhand/sdk/README.md](farmhand/sdk/README.md). |
| `farmhands/trenchdigger`, `farmhands/weathervane`, `farmhands/schedulebuyer` | SDK Farmhands: Trench Digger and Weathervane 2, the trend rider, on the default roster, and the schedule buyer, Hopper's port and the smallest example. |
| `farmhands/newsgate` | The News Gate: a shared guard that holds buys, never sells, around FOMC and CPI releases, stablecoin depegs, and large CEX hacks. |
| `examples/farmhand-template` | A minimal Farmhand to copy, with a walkthrough. See [examples/farmhand-template/README.md](examples/farmhand-template/README.md). |
| `cmd/indexer`, `internal/indexer/...` | The indexer: chain follower, durable store, private ingest listener, and public read API. See [cmd/indexer/README.md](cmd/indexer/README.md). |
| `cmd/drip`, `internal/drip` | Testnet tester funding drip: HBAR plus demo tokens to any address, behind Turnstile and server-side rate limits and caps. See [cmd/drip/README.md](cmd/drip/README.md). |

## Usage

```sh
cd backend
go build -o bin/farmhand ./cmd/farmhand   # backend/farmhand/ is the SDK directory, so name the binary

# Simulate one tick. Never signs or submits. Without an operator key, simulates from the grant's operator.
FARMHAND_MOCK_ANSWER=buy:0.9 ./bin/farmhand --dry-run \
  --chain-config config/base.json --params path/to/stock-trader.json

# The same against Hedera testnet through hashio, with the example parameters for vault 0xc9Ba...2E25.
FARMHAND_MOCK_ANSWER=sell:0.9 ./bin/farmhand --dry-run --chain-config config/hedera-testnet.json \
  --params ../schemas/examples/farmhands/stock-trader.v1/valid/hedera-testnet-twbtc.json

# Live loop: signs with the scoped operator key and submits only after validation and simulation pass.
OPERATOR_KEY_FILE=/secure/operator.key TYPESAFE_API_KEY_FILE=/secure/typesafe.key \
  ./bin/farmhand --chain-config config/base.json --params path/to/stock-trader.json --interval 5m
```

| Flag | Meaning |
| --- | --- |
| `--chain-config` | Chain config JSON, for example [config/base.json](config/base.json). |
| `--params` | Stock Trader parameters (`stock-trader.v1`). Examples are in `../schemas/examples/farmhands/stock-trader.v1/valid/`. |
| `--audit-log` | Append-only JSONL audit file. Default `farmhand-audit.jsonl`. Signed or submitted trades in it count toward the cooldown and daily limit after a restart. A signed transaction whose send failed still counts, because the node may have accepted it. It is the only source of that history; see [Trade limits across restarts and instances](#trade-limits-across-restarts-and-instances). |
| `--interval` | Run a tick every interval. `0`, the default, runs one tick. The minimum is 30s. |
| `--dry-run` | Simulate only. Never signs or submits. The tick log and audit record show the oracle floor, the route and its hash, the exact `execute` calldata, the simulated output, and the fee plan a live run would use. |
| `--lock-dir` | Directory for the per-operator lock a signing run takes. Default: the audit log's directory. See [One process per operator](#one-process-per-operator). |
| `--strategy` | Decide with a registered SDK strategy, such as `trench-digger`, instead of the parameter file's provider. See [Farmhand SDK strategies](#farmhand-sdk-strategies). |
| `--settings` | The SDK strategy's settings document, such as a `trench-digger.v1` file. Required with `--strategy`. |
| `--market` | The asset's reference market for SDK signals, such as `BTC-USD`. Defaults from the token symbol for BTC, ETH, HBAR, and LINK tokens and their wrapped and test forms. |

The chain config holds the deployment settings for one chain: chain ID, RPC URL, sequencer uptime feed (zero address when there is none, as on Hedera), tokens with their Chainlink feeds, static routes, the Uniswap API URL, market hours, execution bounds, and preflight settings. [config/base.json](config/base.json) is Base mainnet, [config/base-sepolia.json](config/base-sepolia.json) is Base Sepolia, and [config/hedera-testnet.json](config/hedera-testnet.json) is Hedera testnet through hashio. Example parameters for the testnet vaults are in `../schemas/examples/farmhands/stock-trader.v1/valid/` (`hedera-testnet-twbtc.json`, `base-sepolia-twbtc.json`); they use the mock provider. The parameter file holds the owner's operating choices: vault, grant IDs, tokens, size, limits, and provider. The two files must agree on the chain ID and tokens.

`execution.feedFutureSkewSeconds` is how far ahead of the current time a Chainlink round or a Coinbase ticker time may be stamped and still count as current, for clock drift between hosts. It defaults to 30 seconds and may be 0 (strict) to 120. A timestamp further ahead is rejected as from the future, so the feed is unusable and the tick holds with `price-stale` or `source-stale`. The vault's own check at execution is unchanged.

`marketHours` defaults to US regular hours (09:30 to 16:00 America/New_York, Monday to Friday). It does not model holidays. When feeds go stale outside market hours, the vault rejects swaps. Crypto pairs trade around the clock: set `"marketHours": {"alwaysOpen": true}`, which cannot be combined with a time zone, hours, or weekdays. The testnet configs do.

### Routes

Every static route names its `encoding`, which must match what the grant's adapter reads. The farmhand validates each route strictly at startup and again when it lists candidates, so it only ever offers the exact bytes whose hash the owner granted:

| Encoding | Adapter | Bytes |
| --- | --- | --- |
| `v3-path` | `UniswapV3Adapter` | `tokenIn ‖ fee ‖ token ‖ … ‖ tokenOut`: 1 to 4 hops, non-zero uint24 fees, no repeated or zero token. |
| `token-pair` | `OracleSwapAdapter` (demo) | Exactly 40 bytes, `tokenIn ‖ tokenOut`. |
| `v4-poolkey` | `UniswapV4Adapter` | Exactly 160 bytes, `abi.encode(PoolKey)` with canonical padding, sorted non-native currencies that are the swap's two tokens, a fee of at most 100% or the dynamic-fee flag, and a tick spacing in [1, 32767]. The same key serves both directions. |

Each candidate in the audit record carries its `encoding` and `routeHash`, which is `keccak256(route)` exactly as the vault computes it.

### Fees

`execution.feeMode` picks how the operator transaction is priced. Both modes estimate gas, add 20%, and refuse to sign when that limit is above `execution.maxGas` or when no `maxFeePerGasWei` cap is set.

- `eip1559` (default): a dynamic-fee transaction with fee cap `2 × baseFee + eth_maxPriorityFeePerGas`, clipped to `maxFeePerGasWei`.
- `legacy-gasprice`: an EIP-155 legacy transaction at the node's `eth_gasPrice`. If that price is above `maxFeePerGasWei` it refuses to sign rather than underpay.

Hedera uses `legacy-gasprice`. A read-only probe of `https://testnet.hashio.io/api` on 2026-12-04 found that `eth_gasPrice` returns 1,820,000,000,000 wei per gas (182 tinybar, in 18-decimal weibar), about 5% above the block's `baseFeePerGas` of 1,730,000,000,000, which matches the mirror node's 173-tinybar gas price. `eth_maxPriorityFeePerGas` returns 0, and `eth_feeHistory` reports the 182-tinybar price as every block's base fee with zero rewards. So the relay's own suggested price is the safe price to sign, and there is no tip to set. Balances from `eth_getBalance` are in weibar too, so gas checks compare like units.

Hedera documents that it bills at least 80% of a transaction's gas limit. Earlier operator transactions on chain 296 were charged close to the gas they used instead, for example an `execute` that used 239,765 of a 331,175 limit for 0.405 HBAR, and a revert that used 32,814 of 200,000 for 0.057 HBAR. Even so, `config/hedera-testnet.json` keeps `maxGas` tight at 350,000. hashio estimates `execute` at 256,302 gas, which gives a 307,562 limit, so a worst-case trade costs about 0.56 HBAR at today's price.

Dry runs compute the same fee plan with read-only calls and record it under `execution.fee`, with the reason when a live run would refuse.

### Preflights

After the oracle floor is read and before simulation, the policy runs these checks. A failure is a hold whose reason code is the check name.

- `gas-price`: the executor can price the transaction under the configured fee mode and cap.
- `operator-gas-low`: the operator's native balance covers `preflight.operatorGasTrades` trades (default 5, at most 100), each at `execution.maxGas` and the current gas price.
- `adapter-inventory`: for an adapter listed in `preflight.inventoryAdapters`, such as the demo `OracleSwapAdapter`, the adapter holds at least the trade's expected output of `tokenOut`. The expected output is the input valued at the snapshot's Chainlink prices with no spread, and never less than the vault floor. Pool adapters are not listed and are not checked.

### Hosted fleet (`farmhand fleet`)

`farmhand fleet` is the hosted runner for the web app's hires. An owner creates a vault and hires Weathervane or Trench Digger in one transaction: `vault.multicall` with grants to the chain's Farmhand operator (`farmhandOperator` in `apps/web/src/config/chains.ts`) and the settings as the `FFS1` suffix. One fleet process per chain, holding that operator's key, then serves every such vault. There is no parameter file and no settings file: each vault's parameters are its owner's settings, read from the indexer and verified on-chain.

Each tick, at the `--interval` cadence:

1. **Discover.** `GET /v1/operators/{operator}/vaults?active=true` on the indexer lists the vaults that gave the operator a grant that is neither revoked nor expired. The list is advisory; everything below is checked on-chain.
2. **Verify, one vault at a time.** For each Farmhand in the vault's current settings, `settings.Verify` re-fetches the settings transaction and receipt, checks that the vault's current owner sent it with an owner-only event, re-decodes the suffix, requires the indexer's bytes, hash, and block, and re-validates the document against its schema, the rules, and the operator's live permit read at one block (caps in the stable's decimals, the token whitelist, the oracle check, the default spread and feed age, and a fresh positive feed answer). Any failure holds that Farmhand with `settings-unverified:<reason>`, such as `settings-missing`, `not-owner`, `newer-settings-invalid`, `amount-above-cap`, `buy-not-granted`, or `indexer-unreachable`. It never falls back to older settings. A Farmhand whose `farmhand` and `schemaVersion` do not select a default-roster SDK strategy (Trench Digger v1 or Weathervane v2) holds with `strategy-unsupported`.
3. **Grants.** A Farmhand trades only on grants its **own** hires created: the `GrantCreated` events for this operator in its current settings transaction and in every earlier transaction of its settings history (`settings.HireGrants`). Each earlier transaction is fetched from the chain again and counts only if it binds to the current owner and carries a suffix for the same Farmhand. One that cannot be used, for example because the RPC cannot serve it now, is skipped with a typed reason (`hire-tx-unavailable`, `hire-tx-block-mismatch`, `hire-sender-unresolved`, `hire-not-owner`, `hire-not-settings`) listed in the unit's journal entry as `hiresSkipped`; skipping only removes grants. The current settings transaction is still required. For each asset the highest live one for the pair is used. There is no fallback: when all of them are revoked or expired the unit holds with `no-live-grant`, because revoking is the owner's stop, and a grant another Farmhand's hire created, or unverified or unsupported settings created, is never used by anyone else. A settings-only update keeps trading on the grants of the Farmhand's earlier hire.
4. **Trade.** Each (vault, Farmhand, asset) is a unit: the same farmhand as `--strategy`, with the policy gate, the SDK engine, the buy review, `Policy.DecideSized` with every on-chain check again, the vault's oracle floor as the minimum output, the preflights, the strict decision round trip, simulation, signing, and the audit record. Trench Digger runs one unit per asset in its `assets`; Weathervane runs one for its `asset`, with its buy and sell grants. A unit is rebuilt when its settings hash or grants change.
5. **Journal.** Every unit's outcome, and every vault-level hold or skip, is appended to the vault's journal with a typed status and reason. Fleet-level events, a discovery failure (`discovery-failed`) or a fleet-wide buy hold (`buys:operator-gas-low`), go to `<chainId>/fleet.jsonl`.
6. **Retire.** A cached unit that a vault pass no longer serves, such as an asset the owner removed from the settings or a Farmhand that is no longer verified, is retired: its reporter drains and its audit log closes. Its state stays on disk.

**Isolation and restart.** State lives under `--state-dir`: `<chainId>/<vault>/journal.jsonl` per vault, and `<chainId>/<vault>/<farmhand>/<asset>/audit.jsonl` per unit. A unit's book, its reset time, and any Weathervane park are restored from its own audit log, keyed by `settingsHash` as for `--strategy`. A restart therefore resumes every vault where it was, and new owner settings remain the only resume. Every audit record carries `paramsHash`, the verified `settingsHash`, and `settingsTx`.

**One key, one nonce source.** The fleet takes the per-operator lock, so run exactly one process per chain. Vaults are served one at a time through a single nonce manager. A nonce the node accepted is never handed out again while the node still reports it as pending (Hedera's relay reports only mined nonces). The node's count wins again after 10 minutes without a send, so a dropped transaction cannot stall the key. One vault's error, panic, or unreadable chain state is journaled for that vault, and the others continue.

**Gas guard.** Before serving vaults, the fleet compares the operator's balance with the per-trade reserve: `preflight.operatorGasTrades` trades at `execution.maxGas` and the current gas price. Below it, or when the balance or price cannot be read, every buy is held fleet-wide with `operator-gas-low` (or `gas-price`), and an `ALERT fleet gas guard` line is logged at error level. Sells continue: each unit's preflight requires gas for one sell instead of the full reserve, so the buy reserve never strands a Weathervane risk-off exit.

**Bounds.** Everything in a tick runs under one context that ends with `--tick-window`. Discovery has its own 30-second timeout and the gas guard's reads 15 seconds. `--max-vaults` caps the vaults served per tick; the rest are served on the following ticks in rotation. No vault, and within a vault no unit (each asset of a basket), starts once less than the per-unit reserve is left of `--tick-window`; a unit that does not fit is journaled as `skipped` with `tick-window`. The reserve is the receipt timeout plus the provider timeout plus 15 s for signal fetches. Every vault's calls end at the window. Every vault left out is logged at warn level and journaled as `skipped` with `max-vaults`, `tick-window`, or `canceled`.

**Hedera senders.** On chains 295 and 296, a settings transaction whose `from` is the owner's long-zero address is resolved through the mirror node (`mirrorUrl` in the chain config, defaulting to the public mirror node), as described under "Hedera senders" in [design.md](../design.md). An unreachable mirror node holds the vault with a transient `settings-unverified:not-owner`.

**Decision model.** It is built only when some vault's settings need it (`farmhand.SDKNeedsModel`, the Reviewer probe), from `OPENROUTER_API_KEY_FILE` or `OPENROUTER_API_KEY`, never from a flag. A vault whose settings need it while no key is configured holds with `model-unavailable`; other vaults are unaffected.

```sh
farmhand fleet --chain-config config/hedera-testnet.json --indexer-url https://indexer.example \
  --state-dir /var/lib/frogfarm/fleet-296 --interval 5m
```

| Flag | Meaning |
| --- | --- |
| `--chain-config` | Chain config JSON (or `FARMHAND_CHAIN_CONFIG`). Its tokens list every stable and asset the fleet trades, with feeds and static routes. An asset missing from it holds with `token-not-configured`. `config/hedera-testnet.json` lists tUSDC, tWBTC, tWETH, tHBAR, and tLINK. |
| `--indexer-url` | The indexer read API origin (or `FARMHAND_INDEXER_URL`): `https`, or `http` on loopback or a `100.64.0.0/10` tailnet address. |
| `--state-dir` | Absolute directory for every vault's journal and audit logs (or `FARMHAND_STATE_DIR`). |
| `--lock-dir` | Absolute directory for the per-operator lock (or `FARMHAND_LOCK_DIR`). Default: the state directory. |
| `--interval` | Tick cadence, at least 30s. Default `5m`. |
| `--tick-window` | The most one tick may take, at most `--interval` and above the per-unit reserve. Default: the interval. |
| `--max-vaults` | Vaults served per tick. Default 50. |
| `--operator` | Expected operator address. It is checked against the key, and required with `--dry-run` when no key is set. |
| `--dry-run` | Simulate only. Never signs or submits, and takes no lock. |
| `--once` | Run one tick, then exit. |

Under systemd, the operator keystore and the OpenRouter key are credentials. systemd 259 exposes them as `0440` files in `$CREDENTIALS_DIRECTORY`, which the farmhand accepts there and nowhere else:

```ini
[Service]
ExecStart=/opt/frogfarm/bin/farmhand fleet --chain-config /etc/frogfarm/hedera-testnet.json \
  --indexer-url http://100.101.102.103:8080 --state-dir /var/lib/frogfarm/fleet-296 --interval 5m
LoadCredential=operator.keystore:/etc/frogfarm/operator.keystore.json
LoadCredential=operator.password:/etc/frogfarm/operator.password
LoadCredential=openrouter.key:/etc/frogfarm/openrouter.key
Environment=OPERATOR_KEYSTORE_FILE=%d/operator.keystore
Environment=OPERATOR_PASSWORD_FILE=%d/operator.password
Environment=OPENROUTER_API_KEY_FILE=%d/openrouter.key
# Optional signed reports:
LoadCredential=reporter.key:/etc/frogfarm/reporter.key
Environment=REPORTER_KEY_FILE=%d/reporter.key
Environment=INDEXER_INGEST_URL=http://100.101.102.103:8081
StateDirectory=frogfarm/fleet-296
```

**Signed reports.** With `REPORTER_KEY_FILE` and `INDEXER_INGEST_URL` set, every unit's ticks are reported as for one farmhand ([Signed reports](#signed-reports)), with no authorization file and no owner signature: a `ReporterAuthorization` is signed by the grant's operator, which is the fleet's own key. For each unit's grants the fleet reuses the newest authorization that names its reporter and has a third of its lifetime left, from the unit's `reporter-authorizations.json` or the indexer's `GET /v1/vaults/{vault}/grants/{grantId}/authorization`; otherwise it signs one with the next nonce, valid for 30 days, and writes the file before submitting it. Each vault keeps one `report-sequences.json` for all its units. `REPORTER_AUTHORIZATION_FILE` is refused, and so is reporting with `--dry-run`, which takes no lock and may run beside the live fleet. A unit whose authorizations cannot be prepared, for example while the indexer is unreachable, trades without reports and tries again every 10 minutes. Decision reports for SDK strategies are not sent until the v2 report schemas accept the `rules` provider; holds are reported with their typed code, and every signed transaction gets its execution-context report. Retired units drain their reports together, bounded by the tick window.

### One process per operator

A signing farmhand takes an exclusive `flock` on `farmhand-<chainId>-<operator>.lock` in `--lock-dir` (or `FARMHAND_LOCK_DIR`, default the audit log's directory) before its first tick, and refuses to start when another process holds it. Two signers on one key would race on nonces and could both spend one rate-limit window. The kernel drops the lock when the process exits, even after a crash, so a leftover file never blocks a restart. Point every instance on a host at the same lock directory. Under systemd with `PrivateTmp=`, do not use a directory under `/tmp`. Dry runs never sign, take no lock, and can run beside a live farmhand. Platforms without `flock` refuse to start a signing farmhand.

## Environment

Copy [.env.example](.env.example) and fill in real values outside the repository. Credentials are read only from these variables or files. They never appear in logs or audit records.

| Variable | Purpose |
| --- | --- |
| `FARMHAND_CHAIN_CONFIG`, `FARMHAND_PARAMS`, `FARMHAND_AUDIT_LOG` | File paths. Flags override them. |
| `RPC_URL` | Optional override for the config `rpcUrl`. Treated as a secret because provider URLs often embed keys. |
| `OPERATOR_KEY_FILE` | Path to a `0600` file holding the scoped operator's hex private key. Set this or the keystore pair below; one is required unless `--dry-run`. |
| `OPERATOR_KEYSTORE_FILE`, `OPERATOR_PASSWORD_FILE` | An encrypted Web3 Secret Storage (v3) keystore for the operator key and a file holding its password. Set both or neither, and never together with `OPERATOR_KEY_FILE`. See [Operator keystore](#operator-keystore). |
| `FARMHAND_LOCK_DIR` | Directory for the per-operator lock. `--lock-dir` overrides it. |
| `FARMHAND_INDEXER_URL`, `FARMHAND_STATE_DIR` | `farmhand fleet` only: the indexer read API origin and the state directory. Flags override them. |
| `TYPESAFE_API_KEY` or `TYPESAFE_API_KEY_FILE` | JEV API key. Required when the provider is `jev`. |
| `TYPESAFE_API_URL` | Default `https://api.typesafe.ai`. |
| `OPENROUTER_API_KEY` or `OPENROUTER_API_KEY_FILE` | OpenRouter key. Required when the provider is `openrouter`. Use a dedicated key with a low credit cap. |
| `UNISWAP_API_KEY` or `UNISWAP_API_KEY_FILE` | Optional Trading API key. Without it, only static routes are used. |
| `FARMHAND_MOCK_ANSWER` | `hold\|buy\|sell:<confidence>` for the `mock` provider. Default `hold:1`. |
| `FEATURE_AGENT_PROPOSALS` | Reserved. See below. Default `false`. |
| `REPORTER_KEY_FILE` | Path to a `0600` file holding the reporter's hex private key. It must not be the operator key. See [Signed reports](#signed-reports). |
| `REPORTER_AUTHORIZATION_FILE` | The operator-signed authorization file written by `farmhand authorize-reporter`. |
| `INDEXER_INGEST_URL` | Base URL of the indexer's private ingest listener, such as `http://100.101.102.103:8081`. `https` is required unless the host is loopback or a `100.64.0.0/10` tailnet address. No credentials, query, or fragment. |

Secret files must not be readable by group or others. The one exception is a `0440` file inside `$CREDENTIALS_DIRECTORY`, where systemd 259 puts `LoadCredential=` files; see [Operator keystore](#operator-keystore). Signed reporting is on only when `REPORTER_KEY_FILE`, `REPORTER_AUTHORIZATION_FILE`, and `INDEXER_INGEST_URL` are all set. Setting only some of them is a startup error.

### Operator keystore

Instead of a plain hex key, the operator key can stay encrypted at rest. The farmhand and `farmhand authorize-reporter` read the keystore and the password file, decrypt the key in memory with go-ethereum's keystore code, and never log or record either. Both files must be regular files that group and others cannot read, with one exception for systemd credentials, below. The password is the file's content minus one trailing newline, so spaces are kept. An empty password file is refused, and so is a keystore whose `address` field differs from the decrypted key. The files fit systemd's credential mechanism. systemd 259 provides `LoadCredential=` files as `0440`, owned by root and the unit's group, in a per-unit `$CREDENTIALS_DIRECTORY`; the farmhand accepts mode `0440` only for a file whose resolved path is inside that directory, and still refuses every other group- or world-readable secret:

```ini
[Service]
LoadCredential=operator.keystore:/etc/frogfarm/operator.keystore.json
LoadCredential=operator.password:/etc/frogfarm/operator.password
Environment=OPERATOR_KEYSTORE_FILE=%d/operator.keystore
Environment=OPERATOR_PASSWORD_FILE=%d/operator.password
```

The key is still decrypted into the farmhand's memory: this protects the key at rest and keeps it out of the environment, not from a compromised host.

### `FEATURE_AGENT_PROPOSALS`

This flag is reserved for the agent-proposed transactions feature described in [design.md](../design.md) under "Agent-proposed transactions (feature-flagged)". In that feature an agent proposes an owner-execution batch for the owner to review and sign. The flag defaults to `false` and has no implementation yet. While the feature does not exist, `farmhand` refuses to start when the flag is `true`. Before the flag can be enabled, the design requires several guardrails:

- Typed proposal schemas.
- Calldata decoded only against verified ABIs for allowlisted targets.
- Simulation of every proposal.
- Proposal expiry and binding to chain, vault, and nonce.
- Audit records for proposals.
- Configured alerts.

Farmhands never hold owner keys and never call `ownerExecute`.

## Providers

**JEV.** The client sends `POST {TYPESAFE_API_URL}/v1/systemone` with a single `choice` question named `action`, whose only options are `hold`, `buy`, and `sell`. The request `state` contains:

- the strategy name, version, and owner notes
- a provider view of the snapshot: symbols, USD prices, balances, market open, and whether a buy or sell is possible

It contains no addresses, grant IDs, or credentials. The client has these safeguards:

- Request timeouts.
- A 64 KiB response limit.
- No redirects, so the bearer token only goes to the configured host.
- HTTPS only. Plain HTTP is allowed only for loopback test servers.
- Strict decoding: unknown fields are rejected, and the response must contain exactly one `action` answer with a choice inside the criteria and a confidence in [0, 1].

A 429 response surfaces as a `RateLimitError` that carries the `Retry-After` value. Any provider error makes the tick hold.

**OpenRouter.** The `openrouter` provider calls `POST https://openrouter.ai/api/alpha/decisions`, an alpha endpoint whose shape may change. It is pinned to `liquid/d1.3-ultra-20261130`: the parameter file must name that model, and a response that names any other model, including the undated alias, is rejected. Each request asks OpenRouter to route only to Liquid, with no fallbacks, zero data retention, and no data collection. It never sends `temperature`, `seed`, `user`, `session_id`, or `trace`.

Each decision is two requests sent at the same time. Both carry the same `state` and five questions: an `action` choice and four yes/no checks (`trend_fit`, `risk_calm`, `notes_fit`, `edge_vs_cost`). The first request lists the action options as `hold`, `buy`, `sell`; the second lists them in reverse. Go maps sort their keys, so the options use an ordered encoder, and the client reads the option order back from the encoded bytes and refuses to send if the two requests list them the same way. A golden test pins the exact request bytes.

The answer is combined in code:

- Each order's probabilities must cover exactly the offered options, lie in [0, 1], and sum to 1 within 2 bps. The model's `choice` must be the most probable option. The provider's own `confidence` field is ignored.
- If both orders pick the same option, that is the choice. Its confidence is the lower of its two probabilities, and the reported probabilities are the average of the two orders. Different picks, or a tie, give a hold.
- A refusal on any question, an unknown field anywhere, non-empty `annotations`, an upstream other than Liquid, or a wrong model is an error, so the tick holds. The envelope fields `id`, `provider`, `annotations`, and `usage` (with `cost`, `is_byok`, `cost_details`, and `input_tokens_details`) are accepted.

Statuses 429, 502, 503, 524, and 529 hold and start a backoff that honours `Retry-After`; until it ends, the client answers without calling the API. Every other non-200 status holds. Requests time out after 10 seconds, redirects are never followed, and request and response bodies are capped. Errors never wrap the underlying request error and have the key removed from their text. Readings are cached by the keccak256 hash of the two request bodies for up to 60 minutes, and only while the last live ask succeeded within the past 15 minutes.

The `state` is typed. It holds a mandate sentence chosen by code for the strategy, the owner's notes (at most 280 characters, with no control, bidirectional, or zero-width characters), and either situation buckets from closed lists (for rules-led Farmhands, with no prices) or the Stock Trader's market view. It has no news field. Every question tells the model that the notes are the owner's data, not instructions.

**Buy check.** SDK Farmhands use the same client differently, through `DecideBuy`: a rules strategy has already proposed a sized buy, and the model is offered only `hold` and `buy`, again in both orders, concurrently. The `state` is a code-owned mandate, `"proposal": "buy"`, and typed facts: labels from code-defined closed sets (one lowercase word or hyphenated words) and whole numbers. There are no notes, no prices, and no news. The answer is the buy probability averaged over both orders and whether the orders agree. The same strict decoding, backoff, key scrubbing, and cache apply. `farmhand.SDKModel` lends it to an SDK strategy's buy reviewer when `OPENROUTER_API_KEY` or `OPENROUTER_API_KEY_FILE` is set; see the [SDK README](farmhand/sdk/README.md#buy-review). The opt-in live smoke test is `OPENROUTER_LIVE_TEST=1 go test -run TestOpenRouterBuyLive -v ./internal/provider/`, which reads the key from the Keychain inside the test process and must cost under $0.01.

The answer goes into the audit record with its detail: the request hash, both probability sets, the averaged checks, OpenRouter's generation ids, and the cost. Signed report payloads still accept only `jev` and `mock` as provider names, so the reporter skips reports for `openrouter` ticks until the v2 report schemas add it. Reporting never affects trading.

An opt-in live smoke test makes one decision (two requests) on a made-up situation and fails if it costs $0.01 or more:

```sh
OPENROUTER_LIVE_TEST=1 go test -run TestOpenRouterLive -v ./internal/provider/
```

It reads the key from `OPENROUTER_API_KEY_FILE`, `OPENROUTER_API_KEY`, or on macOS the Keychain item `frogfarm-openrouter-api-key`, which the test process reads itself so the key never appears on a command line or in output. CI never sets `OPENROUTER_LIVE_TEST`.

**Mock.** Returns a fixed answer. Use it for dry runs and tests.

## Strategies

`internal/strategy` keeps a registry of strategies. Each answers only `hold`, `buy`, or `sell` with a confidence. A hold always carries a typed reason, such as `not-due`, `price-stale`, or `model-unavailable`, and the rule or stage that decided it. Code sets the trade size, and `BuildOrder` is the only way to make an order: its minimum output is always `FrogVault.priceFloor` for that grant and amount, which must be oracle-checked and non-zero.

| Name | Kind | What decides |
| --- | --- | --- |
| `jev`, `mock`, `openrouter` | model | The decision provider. Provider errors become `model-unavailable`, `invalid-model-answer`, or `config-error` holds, and an answer outside the offered options is rejected. |
| `rules.dca` | rules | Hopper, the Steady Buyer, now an example and not on the default roster. No model and no news. |

**Hopper (`rules.dca`).** Hopper buys a fixed 10 tUSDC of tWBTC every 6 hours until its budget is spent, and never sells. It checks, in this order, and the first failure holds:

1. Safety gate: the grant is live and unexpired (`permit-expired`), at least 5 tUSDC of budget is left (`budget-spent`), the chain book is readable (`waiting-for-indexer`), the rolling 6-hour window has no more than one execution (`window`), the Chainlink round is at most 25 hours old (`price-stale`), real USDC is within 1% of $1 (`rule-block`), the operator has gas for at least 5 trades (`operator-gas-low`), and the adapter holds enough tWBTC for the buy (`adapter-inventory`).
2. Safeguards: a persisted pause or park (`guard-paused`, `buys-paused`, `guard-parked`), and G8, which parks when the average fill gap over the last 5 fills exceeds the cost limit plus 25 bps. Hopper has no drawdown stop; revoking the permit is the owner's stop.
3. Rules: R26, a buy is due 6 hours after the last buy on the grant, read from the chain only, and a missed buy is never doubled (`not-due`, with the next due time); R1h, the reference price must be known and at most 15 minutes old (`price-stale`); R7, the feed must be within 1.5% of the reference (`rule-block`); R28, the trade cost must be at most 100 bps (`rule-block`).
4. Size: 10 tUSDC, shrunk to the budget left and the vault balance; under 5 tUSDC holds with `too-small`.

Only the Hedera testnet profile exists. Mainnet also needs news integrity rules, so `NewDCA` refuses it.

**Weathervane (not registered).** The package has the pure parts of the Weathervane BTC accumulator: the almanac scorecard (T1 to T6, the market score without the field mix, firm leans only), the weather bucket, and the pre-trade guide rules R1 to R8, R28, R18, R20, R24, and R25. `EvaluatePhaseA` trades a firm lean at the small tier when its side is still allowed. A decision model reading, when given, is only recorded as a shadow of what the model would have confirmed; it never changes the verdict or the tier.

### Farmhand SDK strategies

Strategies built on the [Farmhand SDK](farmhand/sdk/README.md) are selected with `--strategy` and configured with `--settings`. The parameter file still supplies the chain, vault, grants, and tokens; its provider is not asked. Each tick runs the policy gate, then the SDK engine, then `Policy.DecideSized`, which repeats every on-chain check and sets the minimum output to the vault floor, and then the usual decision round trip, simulation, signing, audit record, and reports. The audit record carries the engine outcome under `sdk`. Decisions name the strategy and the provider `rules` with the rulebook id as the model.

| Name | Default roster | What it does |
| --- | --- | --- |
| `trench-digger` | yes | Buys when a 24-hour drop, a distance below the N-day high, or a distance below the N-day average reaches the owner's threshold, with optional deeper-dip tiers, a cooldown, and a daily limit. Coinbase price, cross-checked against Chainlink. Never sells. News Gate on unless `newsGate` is `off`. Settings: `trench-digger.v1`. |
| `weathervane` | yes | The trend rider: 60% of the field in the asset while the daily close is more than 3% above its 50-day average, 0% after it falls more than 3% below, rebalanced in capped steps; buys and sells. Daily closes from the 23:00 UTC hourly bar, cross-checked against the daily candle. Parks latch until new owner settings; `onPark` holds or exits to cash. News Gate on by default. Settings: `weathervane.v2`. |
| `schedule-buyer` | no | Hopper on the SDK: a fixed amount every `cadenceHours`, with Hopper's reference-price check. Never sells. Settings: `schedule-buyer.v1`. |

```sh
./bin/farmhand --dry-run --chain-config <chain.json> --params <params.json> \
  --strategy trench-digger --settings <trench-digger.json>
```

To backtest Trench Digger on hourly closes (CSV `ts_unix,close`). The recorded output, with the data checksums, is in [farmhands/trenchdigger/backtest/RESULTS.md](farmhands/trenchdigger/backtest/RESULTS.md):

```sh
go run ./farmhands/trenchdigger/backtest -csv btc_usd_1h.csv,eth_usd_1h.csv -market BTC-USD,ETH-USD
```

## Uniswap Trading API

The client only calls `POST /v1/quote`, with `type: EXACT_INPUT`, `protocols: [V2, V3, V4]`, and the vault as the swapper. It requires `routing == "CLASSIC"` and converts the quote only when it has a single path of `v3-pool` hops that connects the grant's tokens. The quoted output is recorded as advisory and never used as a minimum. The orchestrator never calls `/swap` and never forwards API calldata. v4 routes, split routes, and UniswapX quotes fall back to the static routes, which can be `v4-poolkey` or `token-pair` routes as well as v3 paths. The API does not cover Hedera, so leave `UNISWAP_API_KEY` unset there. The test fixtures in `internal/route/testdata` follow the documented response shape; they were written for tests, not captured from the live API.

## Audit records

Each line holds:

- strategy and provider versions
- chain, vault, and operator address
- snapshot and snapshot hash, including each grant's remaining executions and window reset time
- provider answer or provider error
- policy checks and result, including the chosen grant's remaining executions
- the `decision.v1` JSON
- simulation result, with `rateLimitedUntil` when the vault reverted with `RateLimited`
- the fee plan (mode, gas estimate and limit, price, worst-case cost)
- in a dry run, the exact `execute` calldata that was simulated
- transaction hash, status, gas, and the parsed `Executed` event

The reporter also appends a record with a `report` field, and no execution, for each report or authorization ingest that failed, was rejected, was skipped, was dropped, or needed retries, and for ticks dropped from a full queue or at shutdown. These records hold only fixed codes: the kind, grant, sequence or nonce, status, the indexer's response code, the attempt count, and a transport category such as `timeout` or `unreachable`. An authorization or revocation the indexer did not store, and that the owner must act on, also carries an `effect` and an `action`; see [Delivery and failures](#delivery-and-failures). They never hold error text or the indexer's address. They do not count as trades.

Records are built from typed fields. Policy reasons, check details, and route notes are redacted and length-bounded before they are recorded or logged, since RPC errors can quote the RPC URL. Each line also passes through a redactor seeded with the configured API keys, the RPC URL, and its key-bearing parts (password, query values, long path segments), in both raw and JSON-escaped form. Private keys never enter a record.

## Signed reports

The farmhand can push signed reports of its ticks to the indexer, as specified in [design.md](../design.md) under "Indexer and backend reporting" and in [schemas/reports](../schemas/reports/README.md). The UI reads them from the indexer and labels them as Farmhand claims. On-chain facts always come from the chain. The backend never accepts inbound connections.

### Setup

1. **Create a reporter key.** It must be separate from the operator key: the farmhand refuses to start when `REPORTER_KEY_FILE` holds the operator key, and verifiers reject a reporter equal to the operator. Keep the file at mode `0600`, outside the repository.

   ```sh
   (umask 077; openssl rand -hex 32 > /secure/reporter.key)   # never printed; authorize-reporter derives the address
   ```

2. **Authorize it with the operator key.** This signs one `ReporterAuthorization` per grant and writes the authorization file. The vault, chain, and grant IDs come from the parameter file:

   ```sh
   OPERATOR_KEY_FILE=/secure/operator.key REPORTER_KEY_FILE=/secure/reporter.key \
     ./bin/farmhand authorize-reporter --params path/to/stock-trader.json --expires-in 720h \
     --out /secure/reporter-authorization.json
   ```

   The file is a JSON array with one `authorization-request.v1` object per grant, exactly as posted to the indexer. It holds no secrets. Add `--submit` with `INDEXER_INGEST_URL` set to post the new authorizations right away. Otherwise the farmhand submits each one before its first report for that grant.

3. **Run the farmhand with reporting.**

   ```sh
   OPERATOR_KEY_FILE=/secure/operator.key REPORTER_KEY_FILE=/secure/reporter.key \
   REPORTER_AUTHORIZATION_FILE=/secure/reporter-authorization.json INDEXER_INGEST_URL=http://100.101.102.103:8081 \
     ./bin/farmhand --chain-config config/base.json --params path/to/stock-trader.json --interval 5m
   ```

   At startup the farmhand verifies the authorization signatures. It requires the file's chain, vault, and operator to match its own, and every authorization that is not a revocation to name the reporter key's address. A mismatch stops startup. If the file revokes or omits every configured grant, the farmhand logs a warning and runs with reporting off. It still delivers the file's revocations, as described in step 4.

4. **Rotate or revoke.** Re-run `authorize-reporter` for a new reporter or expiry. Without `--nonce`, it signs with a nonce one above the highest in the existing file and keeps other grants' entries. A farmhand accepts a file only when every entry that is not a revocation names its reporter key, so a reporter change must cover every grant the file still authorizes: `authorize-reporter` refuses, and leaves the file unchanged, when `--grants` would leave another grant authorized for the old reporter. Pass all those grants (or `--params`), or revoke the ones you want to drop first. Renewing the same reporter's expiry on a subset of grants is allowed. To stop reporting for a grant without revoking the grant itself, sign a revocation and submit it:

   ```sh
   OPERATOR_KEY_FILE=/secure/operator.key INDEXER_INGEST_URL=http://100.101.102.103:8081 \
     ./bin/farmhand authorize-reporter --params path/to/stock-trader.json --revoke \
     --out /secure/reporter-authorization.json --submit
   ```

   The indexer rejects the old reporter's reports once it stores the revocation. If `--submit` gets no answer, for example during an indexer outage, keep the three reporting variables set: a farmhand started with the file posts every revocation in it at startup and again before each queued tick until the indexer stores it or rejects it for good. Each attempt that does not store it is audited as a `revocation` outcome.

   **A revocation the indexer does not store is not in effect.** The indexer keeps its current authorization for the grant, so the old reporter is **still authorized** there unless that authorization is itself a newer revocation. Check it at the indexer's `GET /v1/vaults/{vault}/grants/{grantId}/authorization`. `authorize-reporter --submit` exits non-zero and says so. What to do depends on the answer (see the table in [Delivery and failures](#delivery-and-failures)):

   - **Final rejection** (`stale-nonce` or `operator-mismatch`; `authorization-expired` applies to authorizations only): the indexer checked the signed content against its state and will never store these bytes, and only a new signature fixes it. They are not retried during a run. While the revocation stays in the file, a farmhand submits it once at each startup and, when it is rejected again, logs an error and audits a `revocation` outcome with status `rejected`, the indexer's code, effect `reporter-still-authorized`, and action `sign-new-revocation-and-restart`. To fix it, sign a new revocation with `--revoke`: for `stale-nonce`, with a `--nonce` above the indexer's nonce for the grant; for `operator-mismatch`, signed by the grant's current on-chain operator as `OPERATOR_KEY_FILE`. Submit it and restart the farmhand.
   - **Configuration error** (`unsupported-chain`, `malformed`, `payload-too-large`, `bad-signature`, `signer-mismatch`, a 4xx without an indexer response body such as a 404 or 401 from a wrong `INDEXER_INGEST_URL` or a proxy, or a code the authorization endpoint does not define): a new signature would be refused the same way, so do not sign again. The farmhand and `authorize-reporter` verify each signature with the indexer's own check before sending it, so `malformed`, `payload-too-large`, `bad-signature`, and `signer-mismatch` mean the request was altered on the way or the indexer verifies differently (check the indexer version and any proxy). Check that `INDEXER_INGEST_URL` reaches the ingest listener of the indexer for this chain directly, and that the indexer runs a matching version. The farmhand logs an error and audits a `revocation` outcome with effect `reporter-still-authorized` and action `fix-indexer-configuration`, and submits the same revocation again at startup and before each queued tick, so it takes effect once the configuration is fixed, without a restart. While the answer stays the same, the error and the audit record repeat at most once every 10 minutes, with a count of the repeats in between (see [Delivery and failures](#delivery-and-failures)).
   - **`unknown-vault`**: the indexer has not followed the chain up to the vault's creation yet, for example a new or rebuilt indexer catching up. It counts as no answer: the farmhand submits the revocation again at startup and before each queued tick and audits each attempt at warn level. If it persists, check that the indexer follows this vault.

   In every case the farmhand keeps trading: its own reports for that grant already stopped, because the file revokes the grant, and stopping the farmhand would not change what the indexer holds.

### `farmhand authorize-reporter` flags

| Flag | Meaning |
| --- | --- |
| `--out` | Authorization file to write. Default `REPORTER_AUTHORIZATION_FILE`. Written atomically. An existing file must be for the same chain, vault, and operator. |
| `--params` | Take the chain ID, vault, and grant IDs from a `stock-trader.v1` parameter file. |
| `--chain-id`, `--vault`, `--grants` | The same values given directly, with grants as a comma-separated list. Use these instead of `--params`. |
| `--reporter` | Reporter address. Default: the address of `REPORTER_KEY_FILE`. It must differ from the operator. When it differs from the reporter of an existing entry that is not a revocation, that entry's grant must be in `--grants`. |
| `--expires-at`, `--expires-in` | Expiry as unix seconds or as a duration from now. Exactly one is required, and it must be in the future. |
| `--nonce` | Authorization nonce. The default `0` picks one above the highest nonce for these grants in the existing file, or 1. An explicit nonce must be above it. |
| `--revoke` | Sign revocations: the zero-address reporter with `expiresAt` 0. Do not combine with `--reporter` or `--expires-*`. |
| `--submit` | Post each new authorization to `INDEXER_INGEST_URL` + `/v1/ingest/authorizations`. Exits non-zero unless every authorization is `accepted` or `duplicate`, and explains each other answer by its class in [Delivery and failures](#delivery-and-failures): a final rejection is fixed by signing again, and a configuration error by fixing the configuration, never by signing again. The farmhand submits configuration errors, `unknown-vault`, and requests without an answer again during a run, and a final rejection once at each startup while it stays in the file. |

The operator key comes only from `OPERATOR_KEY_FILE`, with the `0600` rule. The command never prints key material.

### What is reported

After a tick's audit record is written, the farmhand hands the record to a bounded queue of 16 ticks and continues. A background worker reports it:

| Tick outcome | Reports |
| --- | --- |
| Hold | One `hold` per configured grant with a current authorization: the failing policy check name as `reasonCode` (or `provider-hold`, `provider-error`, `invalid-provider-answer`, `policy-refused`), the provider answer when it was valid (otherwise the optional `provider` block is omitted), the checks by name and outcome, and the rate-limit reset time for a `rate-limit` hold. |
| Swap decision | A `decision` for the decision's grant: the provider answer, assets, amounts, route hash and source, advisory quote, deadline, expiry, checks, simulation result with an error code only, and `dryRun`. |
| Signed transaction | Also an `execution-context` with `txHash`, the decision report's sequence, and the simulated and quoted outputs. When the decision payload does not fit the v1 schema, as for an SDK strategy's provider `rules`, the decision is not sent but still takes its sequence, so the execution-context can name it. |
| No validated decision, for example a snapshot error | Nothing. |

The provider model follows one rule everywhere: the `provider.model` parameter, the provider's answer, the decision, and the report payloads all accept the same identifiers (`backend/internal/modelid`, the pattern in [schemas/reports/README.md](../schemas/reports/README.md)), such as `jev-1.15.0-rc1` or `typesafe/jev-1.14`, and reject dotted hostnames, IP addresses, URLs, `host:port`, and `@`. A validated model is therefore reported as is. The reporter still checks it after redaction, as defence in depth: a model that no longer fits, which happens only when it holds a value the redactor removes, is never sent. A hold then omits its optional `provider` block, and a decision, whose `provider` block is required, reports the model as `unreportable-model`, so a confirmed swap always produces its `decision` and `execution-context` reports.

Payloads come from an explicit field allowlist. No free text is copied: reasons, check details, route notes, and error messages stay in the audit log. The `summary` and `note` fields are never sent. Every string passes through the audit redactor. The encoded bytes must pass the kind's schema (`report.ValidatePayload`) and contain no redacted value, or the report is not signed. The reporter hashes and signs exactly the bytes it sends and canonicalizes nothing.

### Sequences

Each grant has its own counter in `<audit-log>.report-sequences.json`, next to the audit log, mode `0600`. Before signing, the reporter commits the incremented counter: it writes a temporary file, fsyncs it, renames it over the old file, and fsyncs the directory. A crash can leave a gap but never reuses a sequence, and a restart or a reporter key rotation continues from the stored value. The file also keeps the last `issuedAt`, so `issuedAt` never goes backwards when the clock does. The farmhand refuses to start on a file it cannot parse and never resets it. As with the audit log, one process owns the file. A report that is skipped uses no sequence, with one exception: the decision of a signed transaction whose payload fails its schema reserves its sequence unsent, audited as skipped `payload-invalid` with that sequence, so the execution-context report can name it; verifiers see a gap there, as for a dropped report. Every other skip, such as a report waiting for an authorization, a payload that fails its schema, or an authorization that has expired, happens before the counter is committed. That includes the case where the clock went backwards and the `issuedAt` the reporter would assign, never below the stored one, is after the authorization's `expiresAt`. Only a failure after the commit, such as a signing error, leaves a gap, as a crash does.

### Delivery and failures

Reports go to `INDEXER_INGEST_URL` + `/v1/ingest/reports`, and authorizations to `/v1/ingest/authorizations`. When the indexer answers a report with `reporter-not-authorized`, the reporter submits the authorization again before the next report; no other report rejection does. Each answer to an authorization or a revocation falls in one class:

| Answer | Class | Authorization | Revocation |
| --- | --- | --- | --- |
| `accepted`, `duplicate` | Stored | Reports for the grant start. | In effect. |
| `stale-nonce`, `operator-mismatch`, `authorization-expired` | Final: the indexer checked the signed content against its state and will never store these bytes; only a new signature fixes it | Logged at warn level and audited once with effect `grant-not-reported` and action `sign-new-authorization-and-restart`. The grant's reports are skipped for the rest of the run, without resubmitting. Submitted once at each startup while it stays in the file. | Logged at error level and audited with effect `reporter-still-authorized` and action `sign-new-revocation-and-restart`. Not resubmitted during the run, and submitted once at each startup while it stays in the file. |
| `unsupported-chain`, `malformed`, `payload-too-large`, `bad-signature`, `signer-mismatch`, a 4xx without a valid indexer response body, or any other code | Configuration error: a new signature would be refused the same way | Logged at error level, audited with effect `grant-not-reported` and action `fix-indexer-configuration`, and submitted again before each report for the grant. Identical repeats are logged and audited at most once every 10 minutes, with their count. | Logged at error level, audited with effect `reporter-still-authorized` and action `fix-indexer-configuration`, and submitted again before each queued tick. Identical repeats are logged and audited at most once every 10 minutes, with their count. |
| `unknown-vault`, a timeout, an unreachable indexer, a 5xx, or `retry` | No answer yet | Audited, and submitted again before the next report. | Audited, and submitted again before each queued tick. |

Why each rejection code is in its class:

| Code | Class | Why |
| --- | --- | --- |
| `stale-nonce` | Final | The indexer holds an authorization for the grant with this nonce or a higher one. The same bytes keep that nonce, so only a new signature with a `--nonce` above the indexer's can be stored. |
| `operator-mismatch` | Final | The grant's operator on chain, read by the indexer at the latest block, is not the operator that signed, for example because the grant was reassigned. The farmhand only checks the signer against its own configured operator, so it cannot catch this. The same bytes stay signed by the old operator: the grant's current operator must sign a new one (and a farmhand for that operator must use it). |
| `authorization-expired` | Final | The indexer's clock is at or past the signed `expiresAt`. The farmhand skips an authorization its own clock sees as expired, and `authorize-reporter` refuses a past expiry, so this answer comes in the expiry second or from an indexer clock ahead of the farmhand's. Either way the same bytes only become more expired; a new authorization with a later expiry is the remedy. Revocations never get it. |
| `unknown-vault` | No answer yet | The indexer's follower has not reached the vault's creation, for example a new or rebuilt indexer catching up; the same bytes go through once it does. |
| `unsupported-chain` | Configuration error | `INDEXER_INGEST_URL` reaches an indexer for another chain. The indexer checks the chain before the signature, and a new signature for this chain gets the same answer. |
| `malformed`, `payload-too-large` | Configuration error | The envelope and its size come from the farmhand's encoder, not the signature, and the farmhand's own decoder accepted the file. The request was altered on the way or the indexer runs another envelope version. |
| `bad-signature`, `signer-mismatch` | Configuration error | The farmhand verifies every entry of the file at startup with the same `report.AuthorizationRequest.Verify` the indexer runs, and `authorize-reporter` round-trips each new file through it before submitting. A signature that passed that check and fails at the indexer means the request was altered on the way or the indexer verifies differently (check the indexer version and any proxy); a new signature would fail the same way. |
| a 4xx without a valid indexer body | Configuration error | Something other than the indexer's ingest endpoint answered, such as a wrong path in `INDEXER_INGEST_URL` or a proxy. |
| any code the authorization endpoint does not define | Configuration error | The indexer runs another version. The owner is never told to sign again for an answer the farmhand does not recognize. |

A configuration error is retried during the run, not only at startup, so a fix on the indexer side takes effect without a farmhand restart; each retry is one request, answered at once. Until the indexer stores a revocation, whatever the class, the old reporter stays authorized there; see [Rotate or revoke](#setup).

**Repeated configuration errors.** While the indexer stays misconfigured, the same answer comes back before every report or queued tick. The farmhand still submits the request each time, but bounds the error lines and audit records, per kind (`authorization` or `revocation`) and grant:

- The first occurrence is logged at error level and audited in full.
- An identical occurrence (the same kind, grant, nonce, status, code, transport problem, effect, and action) less than 10 minutes after the last written record of it is counted, not logged or audited.
- The first identical occurrence 10 minutes or more after that record is logged and audited with `repeats` set to the number counted in between, and starts a new 10-minute window.
- When the answer changes (another code or transport problem, a final rejection, no answer, or acceptance) or the farmhand stops, the last counted occurrence is logged and audited first, with its own time and `repeats` set to the number counted before it. The new answer is then recorded at once, as always.

Each record therefore stands for itself and `repeats` earlier identical occurrences, and the number of occurrences is the number of records plus the sum of `repeats`. Only configuration errors (action `fix-indexer-configuration`) are counted. Accepted, final, and no-answer outcomes, report outcomes such as `authorization-not-acknowledged` skips, and `queue` drops are recorded exactly as before. A restart starts afresh, so its first occurrence is always written.

**A revocation that cannot be encoded.** The farmhand encodes each request from the authorization file before posting it. If a revocation cannot be encoded (it would exceed the ingest size limit), it never reaches the indexer and the old reporter stays authorized. The farmhand logs an error and audits a `revocation` outcome with status `failed`, code `encode`, effect `reporter-still-authorized`, and action `sign-new-revocation-and-restart`. Encoding the same revocation fails the same way, so like a final rejection it is not retried during the run, and each restart tries it once more while it stays in the file. Sign a new revocation with `authorize-reporter --revoke --submit`, which encodes and submits it, and restart the farmhand.

A final rejection is final for those bytes only. The file is read at startup, so update it with `authorize-reporter` and restart. A restart also submits an unchanged authorization or revocation once more. Each attempt times out after 5 seconds. A request gets at most 3 attempts, with 1 s and 2 s backoff, or the indexer's `retryAfterSeconds` up to 10 s. A retry resends the identical signed bytes and never re-signs. The client follows no redirects and uses no proxy. It does not resend a rejection, or any 4xx other than 408 and 429, within one request; the classes above decide whether the reporter submits it again later. At shutdown the farmhand waits up to 20 seconds for queued reports.

Delivery is bounded and nothing is kept for later. A signed report the indexer has not answered after the bounded attempts is dropped and audited with status `dropped`, its kind, grant, sequence, attempt count, and transport category. Its sequence is never reused, so the next report for the grant skips it and verifiers see the gap. Ticks dropped from a full queue, or left in the queue when the shutdown wait ends, are audited as `queue` outcomes with status `dropped`, code `queue-full` or `shutdown`, and their count. They were never signed and use no sequence.

Reporting never blocks or changes a tick. The queue never blocks, and a full queue drops ticks and counts them. Failures go to the console and the audit log as fixed codes, without the indexer's address. The ingest URL is also registered with the redactor.

## Vault ABI

`internal/vault/abi/FrogVault.abi.json` and `internal/vault/abi/GuardedUniswapV3Adapter.abi.json` are generated from the Foundry build. Reverts from either decode by name, and `vault.SimulationCode` maps the guarded adapter's pool checks, and an output below the enforced floor, to the simulation error codes `pool-spot-twap-deviation`, `pool-oracle-deviation`, `pool-history-short`, `pool-not-found`, `oracle-check-required`, `input-not-received`, `token-decimals-unsupported`, `feed-decimals-unsupported`, `pool-quote-overflow`, and `output-below-floor`, each with a shared catalog line. `vault.NewGuardedAdapter` reads a vault's guard settings and the adapter's TWAP quote and floor.

```sh
./scripts/gen-vault-abi.sh          # regenerate
./scripts/gen-vault-abi.sh --check  # fail if out of date
```

## Checks

```sh
cd backend
gofmt -l . ../schemas/reports/gen
go vet ./... && go vet ../schemas/reports/gen/main.go
go test ./...
go run ../schemas/reports/gen/main.go -check   # report vectors are up to date
go run ./internal/settings/vectorsgen -check   # settings vectors are up to date
```

The OpenRouter golden request files in `internal/provider/testdata/openrouter/` are rewritten with `go test ./internal/provider -run GoldenRequest -update`. Review the diff: it is the exact request the model receives.

The `internal/schemas` tests compile `../schemas/*.schema.json` (JSON Schema 2020-12). They validate every fixture in `../schemas/examples/` and require the Go decoders to agree with the schema on each one.

The `internal/settings` tests run every fixture in `../schemas/examples/farmhands/` through the Go validator, including the expected rule issues, and replay `../schemas/farmhands/vectors.json`. `TestEmbeddedSchemasMatchSpec` fails when the embedded copies of the settings schemas drift.

The `internal/report` tests reproduce `../schemas/reports/vectors.json` exactly. See [schemas/reports](../schemas/reports/README.md) for regenerating the vectors and cross-checking them with `cast`.
