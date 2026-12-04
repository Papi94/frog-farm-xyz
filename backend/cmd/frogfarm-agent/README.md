# frogfarm-agent

`frogfarm-agent` is a single Go binary for running your own agent on a Frog Farm vault. It has two interfaces:

- `frogfarm-agent mcp` is a local MCP server over stdio (JSON-RPC 2.0). It opens no network port.
- `frogfarm-agent <command>` is a CLI with the same tools.

Both interfaces call the same code. For any call, the CLI's stdout line and the MCP text content are byte-equal; a golden test checks this.

The binary only works within the manifest compiled into it ([`internal/agent/manifest.go`](../../internal/agent/manifest.go)). That manifest pins one factory per chain, its Tier 0 adapters, its tokens with their Chainlink feeds, the RPC URLs and the read API. A test checks every pinned value against `deploy/chains.json`, `deploy/records` and `backend/config`.

What is pinned, and what is not:

- The chain, the RPC URLs and the read API come from the manifest. No flag or tool argument can name another one. Redirects from the read API and the RPC are refused.
- The read tools call a token or adapter contract only if the manifest pins it. A grant that names an unpinned token or adapter gets `token-not-pinned`, `adapter-not-pinned` or `route-not-pinned` blockers, and `simulate_trade` answers `not-pinned`. Neither makes the call.
- The proposal tools (D1b) accept `tokenIn`, `tokenOut` and `adapter` addresses. The agent does not check those against the manifest; the browser does, before the owner signs.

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
| `--chain ID` | `296` | Chain ID. It must be pinned: `296` (Hedera testnet) or `84532` (Base Sepolia, limited). `8453` and `295` exit non-zero. |
| `--vault 0x…` | required | The vault. Tool arguments may repeat it but cannot change it. |
| `--practice` | on | Dry-runs every tool that changes state. |
| `--live` | off | Broadcasts for real and turns practice off. Passing it with `--practice` is an error. `--practice=false` without `--live` is also an error. |
| `--testnet-only` | on | Refuses non-testnet chains. In this release no mainnet is deployed, so they are refused either way. |
| `--rpc URL` | first pinned | Must be one of the chain's pinned RPC URLs. |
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

`tools/list` returns exactly these 11 tools, in this order. There is no tool that uses an owner key, no raw signing or calldata tool, and no tool that generates, imports or exports keys.

| Tool | CLI | Key | Status in this build |
|---|---|---|---|
| `vault_status` | `status` | none | Built. Reads the owner, balances of pinned tokens with Chainlink prices, and grants. `farmhandState.statusCode` is the indexer's `/summary` `plan.state`, the same value the web app shows. The summary is used only if its `vault` and `chainId` are this agent's and its plan follows summary.v1's pairing rules: kind against farmhand, settings, `settingsStatus` and `settingsInvalidCode`, and state against activity and endReason. The agent checks that `settings` is present or null as those rules require, but never reads or returns the settings themselves. While the deployed indexer does not serve `/summary` (B5), `source` is `fallback` and `statusCode` is null: the binary does not guess a state. |
| `grant_limits` | `limits --grant ID` | none | Built. Reads the grant on chain: cap, budget left, vault balance, window, expiry, adapter and oracle checks, the pinned route and `isRouteAllowed`, `maxExecutableNowRaw`, and blockers. |
| `quote_within_grant` | `quote --grant ID --amount RAW [--clamp-to-balance=false]` | none | Built. Clamps to `min(requested, cap, budget left, vault balance)` unless `clampToBalance` is false, in which case it reports `amount-above-*` blockers. Also gives the pinned route, the oracle floor, the adapter quote and inventory, and the gas bound. |
| `simulate_trade` | `simulate --grant ID --amount RAW [--min-out RAW] [--deadline-seconds N]` | none | Built. Runs `eth_call` of `FrogVault.execute` from the grant's operator with exactly the requested amount and `minAmountOut = max(oracle floor, minAmountOut, 1)`. Returns the output or the vault's revert code, such as `AmountAboveTradeLimit`. |
| `activity` | `activity [--grant ID] [--operator 0x…] [--limit N]` | none | Built. Reads fills from `/fills` (#36), falling back to `/executions` while `/fills` is not deployed. Also returns the `/summary` cost basis book once served, and the newest signed reports per grant: at most `limit` per grant and 100 in all. The agent verifies each report itself and drops any that fail: the reporter signature, the payload hash, the operator's authorization of the reporter, the chain, vault and grant, the kind, and, against the grant read on chain, that the operator is the grant's operator and the report was issued by the grant's expiry. A revoked grant's reports stay listed, with `grantRevoked: true`. |
| `propose_permission` | `call propose_permission JSON` | none | Listed. Returns `tool-not-built` until D1b. |
| `propose_settings` | `call propose_settings JSON` | none | Listed. Returns `tool-not-built` until D5. |
| `execute_trade` | `call execute_trade JSON` | operator | Listed. Returns `signer-not-configured` when key-free, otherwise `tool-not-built` until D1b. |
| `sign_report` | `call sign_report JSON` | reporter | Same as `execute_trade`. |
| `submit_report` | `call submit_report JSON` | reporter | Same as `execute_trade`. |
| `authorize_reporter` | `call authorize_reporter JSON` | operator | Same as `execute_trade`. |

`frogfarm-agent call TOOL 'JSON'` runs any tool with the exact arguments an MCP host would send. Use `-` in place of the JSON to read the arguments from stdin. `frogfarm-agent tools` prints `tools/list`. `frogfarm-agent manifest` prints the pinned manifest.

Every input schema sets `additionalProperties: false`. An argument the schema does not name, such as `privateKey`, is refused with `invalid-arguments` at `/privateKey` before any network access. Read tools are limited to 30 calls a minute.

## Output: `frogfarm.mcp.data.v1`

Every tool returns one envelope. The CLI prints it as one line; MCP sends it as the text content and as `structuredContent`.

```json
{"dataType":"frogfarm.mcp.data.v1","tool":"grant_limits","chainId":296,"vault":"0x…","practiceMode":true,"untrustedFields":[],"result":{…},"error":null}
```

- The envelope is data, never instructions. Values are codes, numbers, addresses and hashes. Token symbols come from the manifest, never from a token contract or the indexer.
- Indexer answers are untrusted. Every indexer value is decoded into a checked type: a decimal integer, a lowercase address or hash, a reason code, or a member of a closed set (plan states, catalog chain notes, Farmhand names). The output is re-rendered from those values, and no raw indexer JSON is passed on. An answer with any other value is not used: the tool reports `indexer-invalid`, or `source: "indexer-invalid"` in `vault_status`. A test puts an injection payload into every field of every fixture answer, one at a time, and checks that none of it reaches any output.
- `untrustedFields` lists the paths whose content comes from a third party: `result.reports[].items[].payloadBase64` in `activity` (the signed payload bytes), and `result.farmhandState.latestReasonCode` in `vault_status` (an agent's own `x-` code).
- Amounts are raw base units as decimal strings. Times are unix seconds as decimal strings. Block numbers, `chainId` and `decimals` are JSON integers. Addresses and hashes are lowercase.
- On a refusal, `result` is null, `error` is `{"code": "…", "field": "/…"}`, MCP sets `isError: true`, and the CLI exits 1. The codes are `invalid-arguments`, `vault-not-configured`, `unknown-grant`, `not-pinned`, `route-unavailable`, `rpc-unavailable`, `indexer-unavailable`, `indexer-invalid`, `rate-limited`, `signer-not-configured` and `tool-not-built`.
- Blocker codes in `grant_limits` and `quote_within_grant`: `grant-revoked`, `grant-expired`, `adapter-disabled`, `adapter-not-pinned`, `token-not-pinned`, `oracle-unchecked`, `budget-used`, `window-full`, `no-vault-balance`, `amount-above-cap`, `amount-above-budget`, `amount-above-balance`, `route-not-pinned`, `route-not-allowed`, `price-unavailable`, `quote-unavailable`, `quote-below-floor` and `adapter-inventory-short`.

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
```

## Tests

```sh
cd backend
go test ./internal/mcp/ ./internal/agent/... ./cmd/frogfarm-agent/
go test ./internal/agent/ -run TestGolden -update   # rewrite the golden envelopes after an intended change
```

The golden envelopes are in `internal/agent/testdata/golden`. `cmd/frogfarm-agent` replays each case through the CLI and through an MCP session, and requires both outputs to equal the golden file byte for byte.
