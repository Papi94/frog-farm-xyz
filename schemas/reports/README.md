# Signed Farmhand reports

This directory is the shared specification for signed Farmhand reports. The backend reporter signs against it, the indexer verifies at ingest, and the browser verifies what the indexer serves. The rules and their rationale are in [design.md](../../design.md), under "Indexer and backend reporting". `backend/internal/report` is the Go implementation.

| File | Contents |
| --- | --- |
| [eip712.json](eip712.json) | EIP-712 domains, types in field order, type strings, kinds, and the signature and JSON value encodings. |
| [payloads/decision.v1.schema.json](payloads/decision.v1.schema.json) | Payload for kind `decision`: a swap decision that passed policy, with its simulation outcome. |
| [payloads/hold.v1.schema.json](payloads/hold.v1.schema.json) | Payload for kind `hold`: a reason code, an optional restricted summary, and the policy checks. |
| [payloads/execution-context.v1.schema.json](payloads/execution-context.v1.schema.json) | Payload for kind `execution-context`: the required `txHash`, the advisory `decisionSequence`, and advisory amounts. |
| [payloads/hold.v2.schema.json](payloads/hold.v2.schema.json), [payloads/decision.v2.schema.json](payloads/decision.v2.schema.json), [payloads/execution-context.v2.schema.json](payloads/execution-context.v2.schema.json) | Payload v2 for the same three kinds, chosen by `schemaVersion` "2". No free text: typed reasons, `watch[]`, `state`, `coalesce`, the provider enum. See "Payload v2" below. |
| [catalog.json](catalog.json), [catalog.v1.schema.json](catalog.v1.schema.json) | The one copy catalog: reason code to template plus the typed fields the template needs, generated from the Go journal templates by `backend/cmd/catalog` (package `backend/internal/catalog`), with a `-check` mode. |
| [render-vectors.json](render-vectors.json) | Reason to exact sentence. `cmd/catalog` fills `want` from the Go renderer; the TypeScript renderer must match each byte for byte. |
| [envelopes/report-request.v1.schema.json](envelopes/report-request.v1.schema.json) | Body of `POST /v1/ingest/reports`. |
| [envelopes/report-response.v1.schema.json](envelopes/report-response.v1.schema.json) | Its response. |
| [envelopes/authorization-request.v1.schema.json](envelopes/authorization-request.v1.schema.json) | Body of `POST /v1/ingest/authorizations`, including revocations. The read API serves a grant's current authorization as this whole object, with `schemaVersion`, `chainId`, `authorization`, and `signature` as accepted, and it can be a revocation. |
| [envelopes/authorization-response.v1.schema.json](envelopes/authorization-response.v1.schema.json) | Its response. |
| [envelopes/report-record.v1.schema.json](envelopes/report-record.v1.schema.json) | One report as the read API serves it, with the full authorization and operator signature that covered it. Its `authorization` member holds only the `authorization` message and `signature`, never a revocation; the authorization's chain is the record's `chainId`. |
| [vectors.json](vectors.json) | Deterministic test vectors. |
| [gen/main.go](gen/main.go) | The vector generator. |
| [cast-check.sh](cast-check.sh) | Independent cross-check of the vectors with Foundry's `cast`. |

Fixtures for every schema are in [../examples/reports](../examples/reports). `backend/internal/schemas` validates them and checks that the Go decoder rejects the same malformed requests.

## Payload v2

The EIP-712 envelope, domains, and `kind` strings do not change. Ingest and the browser choose the payload schema by `(kind, payload.schemaVersion)`, and v1 payloads stay valid. v2 removes v1's free text (`summary`, `note`) and the `provider.answer` object. Instead, every explanation is a typed `reason`:

- `reason` is `{code, fields}`. `fields` is required, with 0 to 8 entries.
- `code` matches `^(x-)?[a-z][a-z0-9]*(-[a-z0-9]+)*$` and is at most 48 bytes. `x-` custom codes are allowed only when `provider.name` is `external`. Every other code must be in `catalog.json`. Ingest checks the catalog (B1a); the schema checks only the `x-` rule.
- `field` is `{key, kind, value, decimals?, symbol?}`. `value` is always a string. Only `bps` and `price-e8` may be negative, `prob` runs from 0 to 10000, and `amount` needs `decimals` and `symbol`. No other kind may carry those two members.
- `provider.name` is one of `rules`, `openrouter`, `jev`, `mock`, or `external`, with an optional `model` under the shared model rule. `settingsHash` is required unless the provider is `external`.
- `hold.v2` adds `state` (`starting|waiting|holding|paused|parked|finished`), `reasonCode` equal to `reasons[0].code`, `watch[]` (0 to 3 entries), `position`, `checkedAt`, `nextCheckAt`, and `coalesce {count, sinceAt}`.
- `decision.v2` keeps the v1 swap fields unchanged, including the integer `deadline` and `expiresAt`. It adds `state` (`buying|selling`), `reasons`, `watch`, `position`, `checkedAt`, and `nextCheckAt`. It has no `reasonCode`: the decisive code is `reasons[0].code`.
- `execution-context.v2` is v1 without `note`, plus an optional `settingsHash`.
- New times (`checkedAt`, `nextCheckAt`, `coalesce.sinceAt`) are decimal strings.

JSON Schema cannot express these rules, so the Go and TS checkers enforce them: unique field keys within a reason, `reasons[0].code == reasonCode`, catalog membership, and the 8192-byte payload cap.

In Go, `report.ValidatePayload` reads `schemaVersion` first and checks the payload against that version's checker, then runs `report.CheckPayloadRules` for the rules above. The indexer runs the embedded JSON Schema for `(kind, schemaVersion)` and then the same `CheckPayloadRules`. Catalog membership uses the lookup below: `strategies[strategy.name][code]`, then `shared[code]`. A standard code from another strategy, or a `plan` line, is therefore rejected. `backend/internal/report/catalog.json` is an embedded copy of `catalog.json`. Both are generated from the Go journal templates by `go run ./cmd/catalog` from `backend/`, which also fills every `want` in `render-vectors.json`; `go run ./cmd/catalog -check` fails when any of the three is out of date.

The schemas alone allow a payload of about 21 KB (every array full and every field at its widest), so the 8192-byte cap is what bounds a report. `TestLargestHostedPayloadFits` in `backend/internal/report` builds the largest hold.v2 and decision.v2 that a hosted Farmhand can sign, using the catalog itself. It takes 8 reasons and 3 watch entries of the largest catalog entry for the strategy, every value at its widest, every other string at its schema maximum, and 24 checks of maximum length. The test signs each payload and asserts that the payload is at most 8192 bytes and the ingest request at most 16384 bytes. With the seed catalog, the largest payload is 7567 bytes (a Trench Digger decision). Custom `x-` codes from external agents are bounded only by the cap, which the signer and ingest both enforce.

### Catalog lookup

To render a reason for strategy `S`, look up `strategies[S][code]`, then `shared[code]`. An `x-` code renders `custom`, with `{code}` set to the code in code style, which the plain-text renderer writes in backticks (see the `byo-custom-code` render vector). Anything else, a missing field, or a field of the wrong kind renders `fallback`, never a partial sentence. A `name` field renders as `names[value]` when that entry exists and uses the sentence fallback otherwise. `plan` holds the plan state, activity, end-reason, and liveness lines, and `chain` codes are the values of `summary.chainNote`. Templates follow `sdk.CheckTemplate` and the copy rules. `go test ./internal/schemas/` checks that every placeholder is a declared field and that every standard code in the v2 examples renders.

## Encoding summary

- Both domains are `EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)`. `verifyingContract` is the vault, and `chainId` is the chain the verifier indexes.
- `ReporterAuthorization(address vault,uint256 grantId,address operator,address reporter,uint64 nonce,uint64 expiresAt)` uses the domain "Frog Farm Reporter Authorization", version "1".
- `FarmhandReport(address vault,uint256 grantId,address operator,address reporter,uint64 sequence,uint64 issuedAt,string kind,bytes32 payloadHash)` uses the domain "Frog Farm Report", version "1".
- `kind` is an EIP-712 `string`: `decision`, `hold`, or `execution-context`. EIP-712 hashes it as `keccak256(bytes(kind))`.
- `payloadHash` is `keccak256` of the exact payload bytes. Requests carry them as standard padded base64 (`payloadBase64`), and decoders reject non-canonical padding. A payload is 2 to 8192 bytes of UTF-8 holding one JSON object, without a byte order mark or repeated member names. Whitespace is allowed and hashed as sent; the `report-hold` vector is pretty-printed for that reason.
- In JSON, `grantId`, `nonce`, `expiresAt`, `sequence`, and `issuedAt` are decimal strings, so JavaScript never rounds them. `chainId` is a JSON integer. Addresses are all lowercase or EIP-55 checksummed.
- A signature is 65 bytes, `r || s || v`, as lowercase hex. `v` must be 27 or 28 and `s` at most n/2. Common libraries, including the EVM `ecrecover`, also accept `v` 0 or 1 and high `s`. Verifiers must check both before recovering; the `report-v-zero` and `report-high-s` vectors cover this.
- The provider `model` in `decision` and `hold` payloads is at most 64 bytes of lowercase letters, digits, `.`, `-`, `_`, and `/`, such as `jev-1.15.0-rc1` or `typesafe/jev-1.14`. `/` separates segments, each starting with a letter or digit and containing at least one letter, and a `.` must be followed by a digit. With no `:`, `@`, or whitespace it cannot carry a URL, host:port, or credentials, and the `.` and letter rules keep out dotted hostnames such as `rpc.example.com` and IP addresses such as `10.0.0.1`. The decision (`decisions/decision.v1`) and parameter (`farmhands/stock-trader.v1`) schemas define `provider.model` identically, and the Go validators of all of them share `backend/internal/modelid`; `backend/internal/schemas` checks that the definitions match.
- A revocation is a `ReporterAuthorization` with the zero-address `reporter`. Its `expiresAt` is ignored and signers set it to 0.

## Verification and error codes

The ingest response schemas list the codes. `backend/internal/report` returns the signature and format codes, and the indexer adds the chain-dependent ones.

| Code | Meaning |
| --- | --- |
| `malformed` | The body does not match the envelope: unknown, missing, repeated, or differently cased members, a bad value format, or a `reporter` equal to the `operator`. |
| `bad-signature` | The signature has `v` other than 27 or 28, a high or out-of-range `s` or `r`, or does not recover. |
| `signer-mismatch` | The signature recovers to an address other than the operator (authorization) or the reporter (report). A wrong chain, vault, grant, kind, or field always ends here. |
| `payload-hash-mismatch` | `keccak256(payload)` differs from `payloadHash`. |
| `payload-invalid` | The report payload breaks the byte rules or the kind's schema. |
| `payload-too-large` | A request body on either ingest endpoint exceeds 16384 bytes and is rejected before it is decoded, or a report payload exceeds 8192 bytes. It is the only payload code an authorization response can carry. |
| `reporter-not-authorized` | The stored highest-nonce authorization is a revocation or names another reporter, or none is stored. |
| `authorization-expired` | The report's `issuedAt` is after the authorization's `expiresAt`, or a new non-revocation authorization has already expired. |
| `stale-nonce` | An authorization's nonce is not above the stored highest nonce. |
| `sequence-not-increasing` | The report's `sequence` is not above the last stored sequence for its chain, vault, grant, and operator, or its `issuedAt` is before that stored report's `issuedAt`. |
| `unsupported-chain`, `unknown-vault`, `operator-mismatch`, `grant-revoked`, `clock-skew` | Chain checks from design.md. |
| `rate-limited`, `unavailable` | Retry later, after `retryAfterSeconds` when given. |

## Test vectors

`vectors.json` uses chain 8453 and the fixed vault `0x5FbDB2315678afecb367f032d93F642f64180aa3`. The keys are anvil's public development accounts from anvil's published test mnemonic:

| Role | anvil index | Address |
| --- | --- | --- |
| operator | 1 | `0x70997970C51812dc3A010C7d01b50e0d17dc79C8` |
| reporter | 2 | `0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC` |

These keys are public and protect nothing. Never fund them on a live network.

The file holds the type hashes and domain separators, then:

- `authorizations`: an authorization (nonce 1) and a revocation (nonce 2, zero-address reporter);
- `reports`: one payload v1 report for each kind, with sequences 1 to 3;
- `reportsV2`: payload v2 reports with sequences 4 to 7: a Trench Digger `decision.v2` and its `execution-context.v2`, a `hold.v2` with three watch lines, and a bring-your-own `hold.v2` with provider `external`, no `settingsHash`, and `x-` codes. They are a separate list so that a v1-only verifier still passes on `reports`;
- `negativeV2`: correctly signed `hold.v2` reports, covered by the nonce-1 authorization, whose payload breaks one v2 rule and must be rejected with `payload-invalid`. The broken rules are an `x-` code from provider `rules`, a code missing from the catalog, another strategy's code, a standard code from an external agent that is not in the catalog, `reasonCode` differing from `reasons[0].code`, a repeated field key, and a missing `settingsHash`;
- `negative`: requests that must be rejected with `expectedError`. They cover a wrong chain, grant, kind, or vault, an altered payload, a report signed by the operator, an authorization signed by the reporter, high-s and `v` 0 signatures, a report issued after the authorization expired, and a report checked against a revocation. All negative requests are schema-valid, so a schema check alone never catches them.

Each vector includes the typed data in `eth_signTypedData_v4` form, the struct hash, the digest, the signature (`r`, `s`, `v`, and hex), and the full ingest request. Report vectors also hold the payload text, its base64 form, and `payloadHash`. Negative vectors that fail at signature recovery list the digest a verifier rebuilds and the address that plain `ecrecover` returns.

### Regenerate

The generator does not use `backend/internal/report`. It reads the types from `eip712.json` and hashes through go-ethereum's `signer/core/apitypes`. Run it from `backend/`, whose `go.mod` provides go-ethereum:

```sh
cd backend
go run ../schemas/reports/gen/main.go          # rewrite ../schemas/reports/vectors.json
go run ../schemas/reports/gen/main.go -check   # fail if vectors.json is out of date
go vet ../schemas/reports/gen/main.go
```

`go test ./internal/report/` then reproduces every hash, signature, and request in the file byte for byte, and checks each negative vector's error code.

### Cross-check with cast

`cast-check.sh` recomputes the vectors with Foundry's `cast` and `jq`, independently of Go. It checks the type hashes, domain separators, struct hashes, and digests with `cast keccak` and `cast abi-encode`. It recomputes each payload hash from the base64-decoded bytes. It re-signs every typed-data vector with `cast wallet sign --data` and anvil's test mnemonic, and checks each negative digest and its recovered address. Recovery uses `cast wallet verify --no-hash` where the installed cast has that flag, and otherwise the ecrecover precompile through `chisel eval`, which runs locally. The `reportsV2` and `negativeV2` vectors get the same payload-hash, struct-hash, digest, and signature checks as `reports`.

```sh
CAST=/path/to/foundry/cast schemas/reports/cast-check.sh   # from the repository root; prints "all cast checks passed"
```

To check one vector by hand:

```sh
cast wallet sign --data "$(jq -c '.reports[0].typedData' schemas/reports/vectors.json)" \
  --mnemonic 'test test test test test test test test test test test junk' --mnemonic-index 2
jq -r '.reports[0].signature.hex' schemas/reports/vectors.json   # the two lines must match
```

## Browser verifier notes

- Hash `uint64` and `uint256` fields as `bigint`, parsed from the decimal strings.
- Decode `payloadBase64` to a `Uint8Array` and hash those bytes. Do not hash a re-serialized object or a JavaScript string.
- A served record's `payloadBase64` is `""` when the indexer withholds the payload (`auth.gate` `reports`, design.md "Sign in with your wallet"). A real payload is never empty. Verify the report signature as usual, then show the record as withheld (`withheld` in the web verifier), never as a hash mismatch.
- Check `v` and low `s` before recovering, as above.
- Reproduce `vectors.json` in the verifier's own tests.
- Show executed amounts only from the on-chain `Executed` event. An `execution-context` report's `decisionSequence` is advisory and is not cross-checked at ingest: a verifier may link it to the `decision` report with that sequence for the same chain, vault, grant, and operator, but a missing or mismatched decision report must not change how the execution is shown.
