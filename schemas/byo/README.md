# Bring your own agent

These files cover pairing an outside agent with a vault and the agent's permission requests (PLAN 2.7, D10, D2). The owner never signs any of them. The agent's operator and reporter keys sign pairings, and the operator or an authorized reporter signs proposals. The owner's only signature is the on-chain transaction the browser rebuilds from typed fields. Tonight, proposals travel as fragment deep links (`/agents/pair/#…`, `/inbox/#…`). The indexer-backed `POST /v1/byo/proposals` (D4) takes the same `proposal-request.v1` body and answers with `proposal-response.v1`; the owner's inbox reads them back from `GET /v1/vaults/{v}/proposals` ([../indexer/proposals.v1.schema.json](../indexer/proposals.v1.schema.json)).

| File | Contents | Status |
| --- | --- | --- |
| [eip712-byo.json](eip712-byo.json) | Domains "Frog Farm Agent Pairing" and "Frog Farm Proposal", the `AgentPairing` and `AgentProposal` types, type strings, field rules, kinds, and the fingerprint rule. | Frozen in S0 |
| [proposal.permit.grant.v1.schema.json](proposal.permit.grant.v1.schema.json) | `grant` as `FrogVault.GrantParams` minus `operator`, proposed by the agent and checked against the manifest (below). Also the pairing's embedded initial proposal. | Frozen in S0. D3 added `minItems: 1` to `routeHashes`. |
| [proposal.permit.change.v1.schema.json](proposal.permit.change.v1.schema.json) | `replaceGrantIds` plus the new `grant`. | Frozen in S0. D3 added `minItems: 1` to `routeHashes`. |
| [proposal.permit.revoke.v1.schema.json](proposal.permit.revoke.v1.schema.json) | `grantIds` to revoke. | Frozen in S0 |
| [proposal.adapter.enable.v1.schema.json](proposal.adapter.enable.v1.schema.json) | An adapter the agent built: `chainId`, `vault`, `adapter`, `codehash`, `sourceUrl`, `routeEncoding`, optional `routeVectors`, 1 to 4 `pairs`, and a plain-text `purpose` of at most 140 characters. The browser builds `setAdapter(adapter, true)` only after its own checks ([Agent-built adapters](#agent-built-adapters-adapterenable)). | Agent-built adapters |
| [pairing-bundle.v1.schema.json](pairing-bundle.v1.schema.json) | The JSON a pairing link carries. | D3 |
| [proposal-request.v1.schema.json](proposal-request.v1.schema.json) | The JSON an inbox link carries, and the wave 3 ingest body. | D3 |
| [tighten-vectors.json](tighten-vectors.json) | The "Tighten and sign" rule as vectors: which built grants match a proposed one. `byo.Tightens` (the indexer's executed matching) and the browser's `tighten` both run them. | D4 |
| [proposal-response.v1.schema.json](proposal-response.v1.schema.json) | The answer of `POST /v1/byo/proposals`: a status and a code, never an echo of the request. | D4 |
| [wordlist.json](wordlist.json) | The 256 fingerprint words. Never reorder or edit them. | D3 |
| [vectors.json](vectors.json) | Shared vectors: EIP-712 hashes and signatures, bundles, links, rejection codes, fingerprints, `stateHash`. | D3 |
| [custom-grant-vectors.json](custom-grant-vectors.json) | An operator-signed `adapter.enable` for an agent-built adapter on Base Sepolia, and two operator-signed `permit.grant` requests through it, whose route hashes are keccak256 of the request's vectors. The chain, vault, operator, adapter, code and routes match the web's agent-built adapter fixtures (the tokens are placeholders): Go checks `frogfarm-agent`'s encoders produce these bytes (`backend/internal/agent`), and the browser's grant review runs on them (`apps/web/src/lib/byo/customGrantVectors.test.ts`). | Agent-built adapters |
| [adapter-vectors.json](adapter-vectors.json) | The same for `adapter.enable` requests, in the same format: one valid operator-signed request; rejections for a reporter proposer (`reporter-not-authorized`), the payload rules a schema cannot state (wrong vault or chain, adapter is the vault or a pair token, oversized or markup purpose: `payload-invalid`) and a codehash swapped after signing (`payload-hash-mismatch`); and the `stateHash`. | Agent-built adapters |
| [gen/main.go](gen/main.go) | Writes `vectors.json` with go-ethereum's `apitypes` and ABI packer, independently of `backend/internal/byo`. | D3 |
| [cast-check.sh](cast-check.sh) | Cross-checks `vectors.json` with Foundry's `cast`. | D3 |

Go implementation: [`backend/internal/byo`](../../backend/internal/byo). It passes every case in `vectors.json`. The TS port (`apps/web/src/lib/byo`, C4) must too.

```sh
cd backend && go test ./internal/byo/ ./internal/schemas/   # Go: vectors, fixtures, bundle schemas
cd backend && go run ../schemas/byo/gen/main.go -check       # vectors.json is up to date
schemas/byo/cast-check.sh                                    # cast: hashes, signatures, links, fingerprints, stateHash
```

## Manifest validation of proposed grants (C4 implements this)

The agent proposes every value of `grant`, including `adapter`, `tokenIn`, `tokenOut`, and `routeHashes`, so none of it is trusted. Before it builds any transaction from a `permit.grant`, a `permit.change`, or a pairing's embedded initial grant, the browser must check all of the following against the **pinned manifest** for the connected chain. It must refuse to build if any check fails: the request is classified Blocked, no builder is returned, and no signing button is shown.

1. `tokenIn` and `tokenOut` are both manifest tokens for the chain. One is the manifest stable and the other a manifest asset; they differ, and each has a manifest price feed. The grant needs an on-chain price bound: the vault's oracle check is on for each (`oracleCheckDisabled == false`), or the grant's adapter is a manifest guarded adapter, which enforces the owner's slippage limit against its TWAP quote. Otherwise the grant is `unbounded-price`: Blocked on mainnet chains (any chain but 296, 84532, 31337); on those testnets the browser may build it only after showing a plain warning that nothing on-chain bounds its price. frogfarm-agent itself never proposes such a grant (`oracle-unchecked`).
2. `adapter` is a Frog Farm reviewed adapter listed in the manifest for the chain. Tonight that is Tier 0 only. For a new grant or a pairing's initial grant, the browser can enable that adapter from the manifest entry. A `permit.change` requires the adapter to be enabled already.
3. Every entry of `routeHashes` equals a route hash that the browser recomputes itself from the token pair and the manifest adapter's route encoding. The list must be non-empty and have no extra hashes.
4. Any `setTokens` the browser adds uses the manifest's token configuration (feed, spread, oracle check on), never values from the proposal.

The screen shows the manifest names for the tokens and the adapter next to their addresses. A mismatch is shown as "Frog Farm will not build this." and is never silently corrected.

## Rules for every proposal payload

- A proposal payload never carries the operator, raw calldata, or text. The operator comes from the signed message, and the browser builds calldata itself.
- The optional `reason` is a report v2 reason: a typed code with typed fields, each key used once. `x-` codes are allowed because every proposal comes from an external agent.
- No bundle or payload carries agent prose (PLAN D2): there is no name, note, or summary field anywhere. The pairing page shows only typed fields.
- Amounts and times are decimal strings. `maxExecutionsPerWindow` and `windowSeconds` are integers.
- `playbookHash` is always the zero bytes32 until playbook v1 (phase 2).
- Beyond the schema, verifiers reject what `FrogVault` would reject at grant time: a zero adapter or token, `tokenIn == tokenOut`, and `maxAmountPerTrade > totalBudget`.

Fixtures are in [../examples/byo](../examples/byo). `go test ./internal/schemas/ ./internal/byo/` checks them against both the schemas and the Go checker.

## Links

A link is `<appBaseUrl><path>#<fragment>`, where the fragment is the **unpadded base64url** encoding of the bundle's exact JSON bytes:

- pairing: path `/agents/pair/`, bundle `pairing-bundle.v1`;
- request: path `/inbox/`, bundle `proposal-request.v1`.

Fragments never reach a server. A decoded bundle is at most 16384 bytes. Payloads inside a bundle are standard padded base64 of their exact bytes, at most 8192 bytes, and their hashes are keccak256 of those bytes.

## Verification order

Verifiers return the first failing check's code. The vectors pin these codes.

**Pairing bundle:**

1. Strict JSON: one object, no unknown, differently cased, or repeated member names → `malformed`.
2. `schemaVersion` "1" (`malformed`); `chainId` equals the verifier's chain → `chain-mismatch`.
3. Field formats, and canonical 65-byte signatures → `malformed`.
4. `operator != reporter` → `operator-equals-reporter`. Vault, operator, and reporter are non-zero → `malformed`.
5. `playbookHash` is zero → `nonzero-playbook`.
6. `issuedAt < expiresAt <= issuedAt + 24 h` → `bad-expiry`.
7. `initialProposalBase64` is present exactly when `initialProposalHash` is non-zero, and hashes to it → `payload-hash-mismatch`; the payload passes the permit.grant rules → `payload-invalid` or `payload-too-large`.
8. The operator signature, then the reporter signature: low-s with `v` 27 or 28 (`bad-signature`), recovering to the named address (`signer-mismatch`).

**Proposal request:**

1. Strict JSON → `malformed`.
2. `schemaVersion` (`malformed`); `chainId` → `chain-mismatch`.
3. Field formats and signature format → `malformed`; non-zero addresses → `malformed`.
4. `kind` is `permit.grant`, `permit.change`, `permit.revoke`, or `adapter.enable` → `unknown-kind`. An `adapter.enable` whose `proposer` is not the `operator` → `reporter-not-authorized`.
5. `playbookHash` is zero → `nonzero-playbook`.
6. `nonce >= 1` → `malformed`.
7. `issuedAt < expiresAt <= issuedAt + 72 h` → `bad-expiry`.
8. Payload size (`payload-too-large`), hash (`payload-hash-mismatch`), then the kind's rules (`payload-invalid`). For `adapter.enable` these include the payload's `chainId` and `vault` equal to the request's.
9. The signature recovers to `proposer` → `bad-signature`, `signer-mismatch`.
10. If `proposer == operator`, `authorization` must be absent (`malformed`). Otherwise it must be present and verify, for the same chain, vault, and operator, naming `proposer` as reporter, with the proposal's `issuedAt` not after its `expiresAt`; and every grant the payload names, `replaceGrantIds` or `grantIds`, must be the authorization's `grantId`. A reporter speaks only for its own grant. It may propose a `permit.grant`, which names no existing grant → `reporter-not-authorized`.

**Then, outside the bundle:** time against the verifier's clock (`issuedAt` at most 5 minutes ahead → `clock-skew`, now after `expiresAt` → `expired`); and chain state. The pairing page checks that the operator is not the owner, the vault, a house operator, or an address with code. The inbox checks on chain that the authorization's grant is live and belongs to the operator, that no higher-nonce authorization replaced it, and recomputes `stateHash`.

## Fingerprint

`keccak256(abi.encodePacked(uint256 chainId, address vault, address operator, address reporter))`. Bytes 0 to 3 index `wordlist.json`. The display form is the 4 words, a space, a middle dot, a space, and the last 6 lowercase hex digits of the operator: `sickle elbow moss ginger · dc79c8`.

## stateHash

`stateHash = keccak256(preimage)`. Every item is a static ABI tuple, so the preimage is a run of 32-byte words:

```text
keccak256("frogfarm.byo.state.v1"), len(grants), len(tokens), len(adapters)
for each grant:   grantId,  then FrogVault.getGrant(grantId) return data      (13 words)
for each token:   token,    then FrogVault.getToken(token) return data        (5 words)
for each adapter: adapter,  then FrogVault.isAdapterEnabled(adapter) return data (1 word)
```

All reads are at `basedOnBlock`. Which items, in order:

| Kind | Grants | Tokens | Adapters |
| --- | --- | --- | --- |
| `permit.grant` | none | the new grant's `tokenIn`, `tokenOut` | the new grant's `adapter` |
| `permit.change` | `replaceGrantIds` | the new grant's `tokenIn`, `tokenOut` | the new grant's `adapter` |
| `permit.revoke` | `grantIds` | none | none |
| `adapter.enable` | none | none | the proposed `adapter` |

The browser rebuilds the preimage by prepending each id or address to the raw `eth_call` return data at the latest block. A different hash means "The vault changed since your agent asked." It is a warning, because any trade on a replaced grant changes `spent` and the window counters.

## Agent-built adapters (`adapter.enable`)

An agent that built its own `ISwapAdapter` asks the owner to enable it with an `adapter.enable` proposal (BYO scope 7). The envelope, signer rules, nonces, quotas, and expiry are those of every proposal. The payload is evidence, never trust:

- `codehash` is keccak256 of the adapter's runtime code, which `frogfarm-agent propose adapter` reads from the chain itself. The indexer reads the code again at ingest and refuses `adapter-no-code` or `adapter-codehash-mismatch`. Afterwards it re-reads the code every few minutes. The first difference latches `adapter-changed`, on the proposal's `adapterWatch` and on `GET /v1/vaults/{v}/adapters` for adapters the vault has enabled. The flag stays set if the code changes back.
- **Operator only.** A reporter speaks only for the grant it is authorized on, and `adapter.enable` is a vault-level request that names no grant. So only the operator may sign it; any other proposer is `reporter-not-authorized` (step 4), even with a valid authorization.
- Payload rules beyond the schema (`payload-invalid`): `chainId` and `vault` equal the request's; `adapter` is not the vault and not a pair token; pair tokens are not the vault; addresses are lowercase or EIP-55; `sourceUrl` is an https URL with a host and no credentials; `purpose` is one plain-text line: no control characters (Unicode Cc), no format characters (Cf, which include every bidirectional mark, embedding, override and isolate such as U+061C, U+200E, U+200F, U+202A–U+202E and U+2066–U+2069, zero-width characters and the BOM), no line or paragraph separators (U+2028, U+2029) and no angle brackets. The schema's pattern is a subset that lists only the Basic Multilingual Plane's Cf characters; the verifiers (Go `backend/internal/byo`, the browser's `lib/byo`) are authoritative and reject every Cf character.
- The browser re-runs every check itself (code and codehash, verified source, no proxy, no DELEGATECALL, CALLCODE, or SELFDESTRUCT, no owner or upgrade functions, the exact `swap` selector, and a simulated swap where the chain allows it) and builds `setAdapter(adapter, true)` only when they pass. A grant that uses the adapter is a separate `permit.grant` proposal.
- Executed: the first indexed `AdapterSet(adapter, true)` on the vault after `basedOnBlock` and no later than `expiresAt`.
