# frogfarm-agent

`frogfarm-agent` is a single Go binary for running your own agent on a Frog Farm vault. It has two interfaces:

- `frogfarm-agent mcp` is a local MCP server over stdio (JSON-RPC 2.0). It opens no network port.
- `frogfarm-agent <command>` is a CLI with the same tools.

Both interfaces call the same code. For any call, the CLI's stdout line and the MCP text content are byte-equal; a golden test checks this.

The binary only works within the manifest compiled into it ([`internal/agent/manifest.go`](../../internal/agent/manifest.go)). That manifest pins one factory per chain, its Tier 0 adapters, its tokens with their Chainlink feeds, the RPC URLs and the read API. A test checks every pinned value against `deploy/chains.json`, `deploy/records` and `backend/config`.

What is pinned, and what is not:

- The chain, the RPC URLs and the read API come from the manifest. No flag or tool argument can name another one. Redirects from the read API and the RPC are refused.
- The read tools call a token or adapter contract only if the manifest pins it. A grant that names an unpinned token or adapter gets `token-not-pinned`, `adapter-not-pinned` or `route-not-pinned` blockers, and `simulate_trade` answers `not-pinned`. Neither makes the call.
- `propose_permission` builds a grant only from pinned tokens (one of them the pinned stable), a pinned Tier 0 adapter, and the route hash it derives from the manifest. The browser checks the same against its own manifest before the owner signs. Base Sepolia pins two adapters on the same pool and route: `UniswapV3Adapter` and `GuardedUniswapV3Adapter` (oracle-optional profile). With no `adapter` argument, a `permit.change` keeps the adapter of the grants it replaces while it is pinned and enabled. Otherwise the grant uses the guarded adapter when the vault has it enabled at the proposal's block, and the plain one if not, enabled or not (the owner's review then enables it as setup). A failed enabled read refuses with `rpc-unavailable`. A chain with one pinned adapter uses it. On a testnet it may also name an owner-enabled agent-built adapter. In that case all of these must hold:
  - this agent's own `propose_adapter` request for the vault and adapter is saved in the same state directory (otherwise `adapter-not-pinned`, as before);
  - `tokenIn`/`tokenOut` is one of its pairs (`pair-not-proposed`), and the tokens need not be pinned;
  - the route is one of its `routeVectors` (`route-not-proposed`). It is the `route` argument, or else the only vector that fits the pair (`route-required` when several do). It is never derived;
  - the vault has the adapter enabled (`adapter-disabled`), with code that still hashes to the request's codehash (`adapter-changed`);
  - both tokens are allowed on the vault (`token-not-allowed`) with the price check on (`oracle-unchecked`), a feed, a staleness bound and a spread of at most 100 bps (`oracle-policy`).

  The grant's route hash is keccak256 of the vector bytes, which the owner's review matches against the same request. The stable-side rule does not apply. On a mainnet nothing changes.
- `execute_trade` trades only within a grant whose operator is the agent's own operator key, and only through a pinned adapter, pinned tokens and the pinned route, with one testnet exception below.
- **Owner-enabled custom adapters (testnets only).** `grant_limits`, `quote_within_grant`, `simulate_trade`, `execute_trade` and `sign_report` `fromQuote` also accept a grant whose adapter the manifest does not pin, when every one of these holds at the latest block:
  - the chain is a testnet;
  - the vault's `isAdapterEnabled(adapter)` is true;
  - keccak256 of the adapter's runtime code equals the `codehash` of this agent's own `propose_adapter` request for the vault (kept in `<state-dir>/adapters/`, verified on load), or else the indexer's `/v1/vaults/{v}/adapters` lists it `ok` with that codehash;
  - the route is the `route` argument (`--route` on `quote` and `simulate`) or one of the proposal's `routeVectors`, never derived, and the vault allows its hash on the grant;
  - the vault allows both tokens with the price check on.

  There is no venue quoter for such an adapter, so the minimum output is the vault's own oracle floor (Chainlink less the spreads), and `execute_trade` never sends without an `eth_call` simulation of `vault.execute` that meets it. The tokens need not be pinned: the vault's own token settings stand in for the manifest, and `tokenIn`'s vault balance is read. `grant_limits` shows `adapterKind: custom-adapter-owner-enabled` and `adapterCodehash`. Decision reports built with `fromQuote` add the checks `custom-adapter-owner-enabled` and `adapter-codehash-match`. The report names the adapter through its grant, because report v2 has no address field. Refusals are `adapter-not-pinned` (mainnet, or not enabled), `adapter-codehash-unverified`, `adapter-changed`, `route-required`, `route-not-allowed` and `unbounded-price`. Mainnets never use an unpinned adapter.

## Build

```sh
cd backend
CGO_ENABLED=0 go build -trimpath -ldflags='-s -w -buildid=' -o frogfarm-agent ./cmd/frogfarm-agent
./frogfarm-agent version
```

The binary adds no Go module dependencies.

## Flags

| Flag | Default | Meaning |
|---|---|---|
| `--chain ID` | `296` | Chain ID. It must be pinned: `296` (Hedera testnet) or `84532` (Base Sepolia). `8453` and `295` exit non-zero. |
| `--vault 0x…` | required | The vault. Tool arguments may repeat it but cannot change it. |
| `--practice` | on | Dry-runs every tool that changes state. |
| `--live` | off | Broadcasts for real and turns practice off. Passing it with `--practice` is an error. `--practice=false` without `--live` is also an error. |
| `--testnet-only` | on | Refuses non-testnet chains. In this release no mainnet is deployed, so they are refused either way. |
| `--rpc URL` | first pinned | Must be one of the chain's pinned RPC URLs. |
| `--app-url URL` | first pinned | The Frog Farm app that pairing and inbox links open. Must be one of the chain's pinned `appBaseUrls`. On both testnets the default is `https://frogfarm.xyz`; the preview deployment `https://ui-game-preview.frogfarm.pages.dev` is also pinned. |
| `--state-dir DIR` | `$FROGFARM_AGENT_STATE_DIR`, else `~/.frogfarm-agent` | The operator lock, the revert breaker, report sequences, nonces, the latest reporter authorization per grant, and `sent/`, the signed executes not yet resolved. Created `0700` on first use by a signing tool. |
| `--max-fee-per-gas-wei N` | `$FROGFARM_AGENT_MAX_FEE_PER_GAS_WEI`, else pinned | Lowers the pinned `execute_trade` fee cap per gas: 4,000 gwei (4e12 weibar) on Hedera testnet, 1 gwei on Base Sepolia. A value above the pinned cap, zero, or not a decimal integer exits 2. |
| `--max-trade-fee-wei N` | `$FROGFARM_AGENT_MAX_TRADE_FEE_WEI`, else pinned | Lowers the pinned per-trade gas budget: 1.28 HBAR on Hedera testnet (gas limit × fee cap), 0.0006 ETH on Base Sepolia, where it bounds gas limit × fee cap plus the L1 data fee estimate. Never above the pinned value. |
| `--json` | on | Accepted for compatibility. Output is always JSON. |

At startup the binary checks three things:

- the RPC endpoint serves the chosen chain ID;
- with keys configured, neither key is the vault's `owner()`, the vault itself, or a Frog Farm house operator;
- each JSON-RPC request has a 20 s timeout, and each tool call has 60 s in all.

## Keys

Keys come only from files named by environment variables. No flag or tool argument ever carries a key, a password or a key path. With no variables set, the binary runs key-free.

| Key | Variables |
|---|---|
| Operator (trades, holds a small gas float) | `OPERATOR_KEY_FILE`, or `OPERATOR_KEYSTORE_FILE` with `OPERATOR_PASSWORD_FILE` |
| Reporter (signs reports, holds no funds) | `REPORTER_KEY_FILE`, or `REPORTER_KEYSTORE_FILE` with `REPORTER_PASSWORD_FILE` |

Each file must be a regular file that only you can read (`0600`). The checks are those of `internal/config/operatorkey.go`. The operator and reporter keys must be different. Use new, dedicated, low-balance addresses, and never your owner wallet.

## Tools

`tools/list` returns exactly these 12 tools, in this order. There is no tool that uses an owner key, no raw signing or calldata tool, and no tool that generates, imports or exports keys.

| Tool | CLI | Key | Status in this build |
|---|---|---|---|
| `vault_status` | `status` | none | Built. Reads the owner, balances of pinned tokens with Chainlink prices, and grants. `farmhandState.statusCode` is the indexer's `/summary` `plan.state`, the same value the web app shows. The summary is used only if its `vault` and `chainId` are this agent's and its plan follows summary.v1's pairing rules: kind against farmhand, settings, `settingsStatus` and `settingsInvalidCode`, and state against activity and endReason. The agent checks that `settings` is present or null as those rules require, but never reads or returns the settings themselves. While the deployed indexer does not serve `/summary` (B5), `source` is `fallback` and `statusCode` is null: the binary does not guess a state. |
| `grant_limits` | `limits --grant ID` | none | Built. Reads the grant on chain: cap, budget left, vault balance, window, expiry, adapter and oracle checks, the pinned route and `isRouteAllowed`, `maxExecutableNowRaw`, and blockers. `priceCheck` is `on` when the vault's price check is on for both tokens and `off` otherwise. `priceBound` is what bounds the price on-chain: `vault-floor`, `guard-twap` (check off through a guarded adapter), or `unbounded` (check off through a plain adapter); `unbounded` is the blocker `unbounded-price` on mainnets and only reported on testnets. |
| `quote_within_grant` | `quote --grant ID --amount RAW [--clamp-to-balance=false]` | none | Built. Clamps to `min(requested, cap, budget left, vault balance)` unless `clampToBalance` is false, in which case it reports `amount-above-*` blockers. Also gives the pinned route, the oracle floor, the adapter quote and inventory, and the gas bound. `minAmountOut` is the minimum an execute should carry: the larger of the oracle floor and the venue quote less `maxSlippageBps`, or with the price check off the quote bound alone. `maxSlippageBps` is a guarded adapter's own per-vault on-chain limit, or else 50 tightened to the owner's lower `maxSlippageBps` from the vault's verified hosted settings in `/summary` (the indexer is untrusted, so it can only tighten); a BYO plan or a vault without a plan has no owner settings, so 50 applies. When the limit cannot be established (an unreadable summary, or a hosted plan whose settings are missing or invalid), a price-check-off swap blocks with `slippage-unknown` instead of using a possibly looser default; with the check on, the vault floor alone stays the minimum; `minOutBasis` names which set it. The quote is the OracleSwapAdapter's own `quote` on Hedera and Uniswap QuoterV2 on Base Sepolia. With the check off and no quote it blocks with `quote-unavailable`. |
| `simulate_trade` | `simulate --grant ID --amount RAW [--min-out RAW] [--deadline-seconds N]` | none | Built. Runs `eth_call` of `FrogVault.execute` from the grant's operator with exactly the requested amount and `minAmountOut = max(oracle floor, venue quote less 50 bps, minAmountOut, 1)`. Returns the output or the vault's revert code, such as `AmountAboveTradeLimit`. With the price check off and no venue quote it does not run the call and sets `blocker` to `quote-unavailable`. |
| `activity` | `activity [--grant ID] [--operator 0x…] [--limit N]` | none | Built. Reads fills from `/fills` (#36), falling back to `/executions` while `/fills` is not deployed. Also returns the `/summary` cost basis book once served, and the newest signed reports per grant: at most `limit` per grant and 100 in all. The agent verifies each report itself and drops any that fail: the reporter signature, the payload hash, the operator's authorization of the reporter, the chain, vault and grant, the kind, and, against the grant read on chain, that the operator is the grant's operator and the report was issued by the grant's expiry. A revoked grant's reports stay listed, with `grantRevoked: true`. |
| `propose_permission` | `call propose_permission JSON` | operator and reporter (pairing); operator (`permit.grant`); operator, or reporter with a saved authorization (change, revoke) | Built. `pair_and_grant` returns an `/agents/pair/#…` link signed by both agent keys with an embedded `permit.grant`, plus the 4-word fingerprint. `permit.grant` asks for one more grant for the agent's own operator, as an operator-signed `/inbox/#…` link (it replaces nothing). The testnet agent-built adapter rule above applies to every kind that carries a grant, with the optional `route`. `permit.change` and `permit.revoke` return an `/inbox/#…` link committing to the vault state at the latest block (`basedOnBlock`, `stateHash`). The owner opens the link and signs one ordinary transaction in the Frog Farm app. Nothing is sent to any server: `delivery` is `deep-link-only`. |
| `propose_adapter` | `propose adapter --adapter 0x… --source URL --route-encoding uniswap-v3-path\|custom --pair IN:OUT [--pair …] [--route-vector 0x… …] --purpose TEXT`, or `call propose_adapter JSON` | operator | Built. Asks the owner to enable an adapter the agent built and deployed: an `adapter.enable` request ([schemas/byo](../../../schemas/byo/README.md#agent-built-adapters-adapterenable)). The binary reads the adapter's runtime code at the latest block and computes `codehash` itself. It refuses an address with no code (`adapter-no-code`), the vault (`adapter-is-vault`), a pinned token (`adapter-is-token`), the agent's own keys or a house operator (`adapter-is-agent`), and an adapter the vault already has enabled (`adapter-enabled`). Pairs (1 to 4) use pinned tokens or, on a testnet, any deployed token contract (`token-not-pinned` otherwise); `uniswap-v3-path` route vectors must run from a pair's `tokenIn` to its `tokenOut`; `custom` needs at least one vector; `sourceUrl` is https and `purpose` is at most 140 characters of plain text. `stateHash` covers the adapter's `isAdapterEnabled` at `basedOnBlock`. It keeps the signed request in `<state-dir>/adapters/` for the custom-adapter rules above. Returns the `/inbox/#…` link like `propose_permission`, with the codehash and code size but not the purpose or URL. Practice sends nothing (`submission.status` `practice-skipped`); `--live` also posts the request to `<byoIngestUrl>/v1/byo/proposals`, which reads the code again, and `delivery` is `deep-link-and-inbox` once it is accepted. The owner's browser re-runs every adapter check before it offers `setAdapter(adapter, true)`; a grant that uses the adapter is a separate `propose_permission`. |
| `propose_settings` | `call propose_settings JSON` | none | Listed. Returns `tool-not-built` until D5. |
| `execute_trade` | `call execute_trade JSON` | operator | Built. In order: the revert breaker, the operator lock, own grant only, pinned adapter, tokens and route, no trade in the grant's last 10 minutes, clamp to `min(requested, cap, budget left, vault balance)`, `minAmountOut = max(priceFloor, venue quote less 50 bps, minAmountOut, 1)` (with the vault's price check off, the quote bound and `minAmountOut` only; no quote holds with `quote-unavailable`), `eth_call` from the operator with gas limit 320,000 on Hedera, then the operator's gas balance. Practice returns `dry-run-ok` and never broadcasts. `--live` signs a legacy gas price transaction on Hedera (EIP-1559 on Base Sepolia), sends it, and reads the fill from the receipt. Two consecutive on-chain reverts latch the breaker until `frogfarm-agent reset-breaker`. A refusal is `status: held` with a `holdReason` code, such as `GrantRevokedError` from the simulation. Fee guard: a legacy gas price (or an EIP-1559 base fee) above the fee cap holds with `gas-price-above-cap`, an EIP-1559 fee cap and tip are clipped to it, and gas limit × fee cap above the budget holds with `gas-cost-above-budget`. On Base Sepolia (an OP-stack chain) the L1 data fee is in the budget too: before signing, an `eth_call` to the GasPriceOracle predeploy `0x420000000000000000000000000000000000000F` prices the unsigned execute with `getL1Fee(bytes)` (the oracle adds its own 68-byte signature allowance), and the agent adds 25%, rounded up, for L1 fee drift until inclusion. Gas limit × fee cap plus that estimate above the budget holds with `gas-cost-above-budget`, the operator's balance must cover both or it holds with `operator-gas-low`, and an oracle that fails or returns empty, malformed or zero data holds with `l1-fee-unavailable`. The estimate is in `l1FeeWei` and `l1FeeNative` (null on Hedera). Before signing, each execute is written and synced to `sent/` with its signed bytes. The next `execute_trade` first reconciles: a receipt resolves it and counts toward the breaker, a mined nonce past it or a block past its deadline resolves it, and otherwise it is sent again byte for byte and the trade holds with `pending-tx-unresolved`. |
| `sign_report` | `call sign_report JSON` | reporter | Built. Signs a report v2 (`hold`, `decision`, `execution-context`) for the agent's own grant with a durable per-grant sequence. `hold` and `decision` must name `provider: external`, a non-Farmhand `strategy.name`, and only shared catalog codes with their declared fields or `x-` codes. No free text. For `decision`, `fromQuote` takes a `quote_within_grant` or `execute_trade` result: only its `grantId` and `effectiveAmountIn` are used, and every trade field (assets, amount, `minAmountOut` as `execute_trade` sets it, route hash, quote, deadline, simulation) is read again from the chain; `payload` then carries only the agent's own members. For `execution-context`, `fromExecute` takes the execute's tx hash: the receipt must hold the vault's `Executed` event for this grant, and `decisionSequence` is the last decision this agent signed. `issuedAt` is read from the clock after the payload is built, so a `checkedAt` the binary fills in is never later; a payload `checkedAt` later than that is refused with `checked-at-after-issued-at` at `/payload/checkedAt` (re-run the check), never rewritten, because verifiers reject it as `clock-skew`. Sends nothing. |
| `submit_report` | `call submit_report JSON` | reporter | Built. Takes exactly one of `signedRequest`, `retryPending: true`, or `grantId` and `kind` with `payload`, `fromQuote` or `fromExecute`; the schema is a plain object and the either-or is checked in code. Posts to `<byoIngestUrl>/v1/byo/reports` with the existing `report-request.v1` body. In live mode it first needs an authorization the ingest accepted for the grant (`reporter-not-authorized` otherwise). An ingest that does not answer is the error `ingest-unreachable` (`ingest-bad-response` for an answer of the wrong shape) and the signed request is kept in the state directory; `retryPending: true` sends every kept request again, authorizations first. Practice returns `practice-skipped`. The answer is the ingest's status and code only. |
| `authorize_reporter` | `call authorize_reporter JSON` | operator | Built. Signs a `ReporterAuthorization` for the agent's own grant (reporter = the local reporter key, a fresh nonce, `expiresAt` = the grant's expiry; `revoke: true` signs a revocation), keeps it in the state directory, and in live mode submits it to `POST <byoIngestUrl>/v1/byo/authorizations`. The ingest's acceptance is recorded; unsent authorizations are kept for `retryPending` like reports. |

`frogfarm-agent reset-breaker [--chain ID] [--state-dir DIR]` closes the revert breaker of the operator key named by the environment.

`frogfarm-agent call TOOL 'JSON'` runs any tool with the exact arguments an MCP host would send. Use `-` in place of the JSON to read the arguments from stdin. `frogfarm-agent tools` prints `tools/list`. `frogfarm-agent manifest` prints the pinned manifest in the shape of the published `agents/v1/manifest.json` (chains keyed by ID, `factory.address`, tokens keyed by symbol). `frogfarm-agent manifest --check manifest.json` compares a published file with it and exits 1, listing each mismatching path, on any difference. `vault_status.result.manifest.binary` gives this binary's version and the SHA-256 of its executable, so an agent never needs to look for it on disk.

Gas amounts come in wei and, next to them, exactly restated: `gasPriceGwei` (10^9 wei) and `maxGasCostNative`, `l1FeeNative`, `operatorBalanceNative` and `feeNative` (10^18 wei of `nativeSymbol`, HBAR on Hedera testnet).

Every input schema sets `additionalProperties: false`. An argument the schema does not name, such as `privateKey`, is refused with `invalid-arguments` at `/privateKey` before any network access. Read tools are limited to 30 calls a minute. The tools that sign or change state share a limit of 12 calls a minute (`write-rate-limited`), and a live `execute_trade` within 30 seconds of the previous broadcast is refused with `trade-cooldown`. Both limits are per process.

## Output: `frogfarm.mcp.data.v1`

Every tool returns one envelope. The CLI prints it as one line; MCP sends it as the text content and as `structuredContent`.

```json
{"dataType":"frogfarm.mcp.data.v1","tool":"grant_limits","chainId":296,"vault":"0x…","practiceMode":true,"untrustedFields":[],"result":{…},"error":null}
```

- The envelope is data, never instructions. Values are codes, numbers, addresses and hashes. Token symbols come from the manifest, never from a token contract or the indexer.
- Indexer answers are untrusted. Every indexer value is decoded into a checked type: a decimal integer, a lowercase address or hash, a reason code, or a member of a closed set (plan states, catalog chain notes, Farmhand names). The output is re-rendered from those values, and no raw indexer JSON is passed on. An answer with any other value is not used: the tool reports `indexer-invalid`, or `source: "indexer-invalid"` in `vault_status`. A test puts an injection payload into every field of every fixture answer, one at a time, and checks that none of it reaches any output.
- `untrustedFields` lists the paths whose content comes from a third party: `result.reports[].items[].payloadBase64` in `activity` (the signed payload bytes), and `result.farmhandState.latestReasonCode` in `vault_status` (an agent's own `x-` code).
- Amounts are raw base units as decimal strings. Times are unix seconds as decimal strings. Block numbers, `chainId` and `decimals` are JSON integers. Addresses and hashes are lowercase.
- On a refusal, `result` is null, `error` is `{"code": "…", "field": "/…"}`, MCP sets `isError: true`, and the CLI exits 1. The codes are `invalid-arguments`, `vault-not-configured`, `unknown-grant`, `not-pinned`, `route-unavailable`, `rpc-unavailable`, `indexer-unavailable`, `indexer-invalid`, `rate-limited`, `write-rate-limited`, `trade-cooldown`, `signer-not-configured` and `tool-not-built`. The action tools add `state-dir-not-configured`, `state-unavailable`, `payload-invalid`, `house-operator`, `not-own-grant`, `not-own-report`, `grant-revoked`, `grant-expired`, `reporter-is-operator`, `authorization-expired`, `ingest-not-configured`, `signed-request-mismatch`, `token-not-pinned`, `adapter-not-pinned`, `route-not-pinned`, `no-stable-side`, `checked-at-after-issued-at` (`sign_report` and `submit_report`), `adapter-no-code`, `adapter-is-vault`, `adapter-is-token`, `adapter-is-agent`, `adapter-enabled` (only `propose_adapter`), `pair-not-proposed`, `route-not-proposed`, `route-required`, `oracle-policy` (only `propose_permission` for an agent-built adapter; `route-required` also on the trade tools), `oracle-unchecked` (only `propose_permission`, for a proposed grant on a token whose price check is off), `quote-unavailable` (`sign_report` `fromQuote` with the price check off and no venue quote), `operators-differ`, `app-not-configured`, `reporter-not-authorized`, `ingest-unreachable`, `ingest-bad-response`, `no-decision-report`, `tx-not-found`, `tx-reverted` and `tx-not-execute`.
- Blocker codes in `grant_limits` and `quote_within_grant`: `grant-revoked`, `grant-expired`, `adapter-disabled`, `adapter-not-pinned`, `token-not-pinned`, `token-not-allowed`, `unbounded-price`, `oracle-check-required` (a guarded adapter in its production profile, which refuses swaps with the price check off), `budget-used`, `window-full`, `no-vault-balance`, `amount-above-cap`, `amount-above-budget`, `amount-above-balance`, `route-not-pinned`, `route-not-allowed`, `price-unavailable`, `quote-unavailable`, `quote-below-floor` and `adapter-inventory-short`. `oracle-unchecked` is no longer listed: a token whose price check is off trades with the quote bound, and `quote-unavailable` blocks when there is none.

CLI exit codes: `0` for success, `1` for a tool error or runtime failure, `2` for a refused command line, chain, vault, RPC or key setup.

## Host configuration

Replace the binary path and the vault. To run key-free, omit `env`. Change `--practice` to `--live` only once you are ready to broadcast testnet swaps.

### Claude Code: `.mcp.json` in the project

```json
{
  "mcpServers": {
    "frogfarm": {
      "command": "/usr/local/bin/frogfarm-agent",
      "args": ["mcp", "--chain", "296", "--vault", "0xYOUR_VAULT", "--practice"],
      "env": {
        "OPERATOR_KEYSTORE_FILE": "/Users/you/.config/frogfarm/keys/operator.json",
        "OPERATOR_PASSWORD_FILE": "/Users/you/.config/frogfarm/keys/operator.pass",
        "REPORTER_KEYSTORE_FILE": "/Users/you/.config/frogfarm/keys/reporter.json",
        "REPORTER_PASSWORD_FILE": "/Users/you/.config/frogfarm/keys/reporter.pass"
      }
    }
  }
}
```

Or add it from the command line:

```sh
claude mcp add frogfarm -- /usr/local/bin/frogfarm-agent mcp --chain 296 --vault 0xYOUR_VAULT --practice
```

### OpenAI Codex: `~/.codex/config.toml`

```toml
[mcp_servers.frogfarm]
command = "/usr/local/bin/frogfarm-agent"
args = ["mcp", "--chain", "296", "--vault", "0xYOUR_VAULT", "--practice"]

[mcp_servers.frogfarm.env]
OPERATOR_KEYSTORE_FILE = "/Users/you/.config/frogfarm/keys/operator.json"
OPERATOR_PASSWORD_FILE = "/Users/you/.config/frogfarm/keys/operator.pass"
REPORTER_KEYSTORE_FILE = "/Users/you/.config/frogfarm/keys/reporter.json"
REPORTER_PASSWORD_FILE = "/Users/you/.config/frogfarm/keys/reporter.pass"
```

### Cursor: `.cursor/mcp.json`

```json
{
  "mcpServers": {
    "frogfarm": {
      "command": "/usr/local/bin/frogfarm-agent",
      "args": ["mcp", "--chain", "296", "--vault", "0xYOUR_VAULT", "--practice"],
      "env": {
        "OPERATOR_KEYSTORE_FILE": "/Users/you/.config/frogfarm/keys/operator.json",
        "OPERATOR_PASSWORD_FILE": "/Users/you/.config/frogfarm/keys/operator.pass",
        "REPORTER_KEYSTORE_FILE": "/Users/you/.config/frogfarm/keys/reporter.json",
        "REPORTER_PASSWORD_FILE": "/Users/you/.config/frogfarm/keys/reporter.pass"
      }
    }
  }
}
```

## CLI examples

```sh
frogfarm-agent status   --chain 296 --vault 0xYOUR_VAULT
frogfarm-agent limits   --chain 296 --vault 0xYOUR_VAULT --grant 7
frogfarm-agent quote    --chain 296 --vault 0xYOUR_VAULT --grant 7 --amount 10000000
frogfarm-agent simulate --chain 296 --vault 0xYOUR_VAULT --grant 7 --amount 10000000
frogfarm-agent activity --chain 296 --vault 0xYOUR_VAULT --limit 10
frogfarm-agent call grant_limits '{"grantId":"7"}' --chain 296 --vault 0xYOUR_VAULT
frogfarm-agent propose adapter --chain 84532 --vault 0xYOUR_VAULT --adapter 0xYOUR_ADAPTER \
  --source https://repo.sourcify.dev/contracts/full_match/84532/0xYOUR_ADAPTER/ \
  --route-encoding uniswap-v3-path --pair 0xTOKEN_IN:0xTOKEN_OUT --purpose "Swap USDC for WETH through my adapter."
```

## Tests

```sh
cd backend
go test ./internal/mcp/ ./internal/agent/... ./cmd/frogfarm-agent/
go test ./internal/agent/ -run TestGolden -update   # rewrite the golden envelopes after an intended change
```

The golden envelopes are in `internal/agent/testdata/golden`. `cmd/frogfarm-agent` replays each case through the CLI and through an MCP session, and requires both outputs to equal the golden file byte for byte.
