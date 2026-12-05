# PR #106 independent review, round 1

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.

Base SHA: **0849fe818523e038780974e6f9e6b897424336a3**
Head SHA: **bf07d5442517df1a00339b76ce7f92ba5afe5b8f**
Verdict: **Changes required**

## Findings (ordered)

1. **Blocking — `apps/web/src/lib/adapterChecks.ts:105` (`stripMetadata` / `scanOpcodes`).** `stripMetadata` removes the trailing `length+2` bytes whenever the suffix's two-byte length points at a byte in `0xa1..0xa7`. The agent controls the adapter's runtime code, so it can append a fake CBOR section containing a reachable `DELEGATECALL`, `CALLCODE`, or `SELFDESTRUCT` and `JUMP` into it; `scanOpcodes` then never sees it and check c reports "Not a proxy", allowing the testnet sign button for an adapter with forbidden code. Smallest fix: only strip a suffix that parses as a known solc/vyper metadata map (`solc`/`ipfs`/`bzzr0`/`bzzr1`) with a matching length; otherwise scan the whole code (or report check c as not-run/heuristic).

2. **Blocking — `apps/web/src/lib/adapterChecks.ts:~330` (`lookupSourcify`).** A 200 with an unrecognized `match`/`runtimeMatch` (or a non-object body) is returned as `{status:"none"}` and mapped to check b `fail`/Blocked, not "not run", while a 200 with no `address`/`chainId` is accepted as `full`/`partial` and passes check b. The first violates the stated "unknown result is not run"; the second lets an unknown or wrong-contract reply pass. Smallest fix: return `unavailable` for an unrecognized shape, require `address` and `chainId` to match, and return `none` only for 404/`match:null`; add fixtures.

3. **Blocking pending the manifest — `apps/web/src/lib/adapterChecks.ts:~302,312` (`inSignedManifest` / `adapterTier`).** `inSignedManifest` matches only `tier===0` and the address, and `adapterTier` returns `reviewed` on check a alone, skipping the proxy/delegatecall gate. If the signed manifest records the reviewed codehash, the live code is never compared with it, so a changed or proxied implementation at a manifest address is still shown as "Reviewed by Frog Farm". Smallest fix: compare the live codehash to the manifest's reviewed hash (or require check c for reviewed adapters); the manifest adapter entry is needed to confirm whether a codehash is pinned.

4. **Non-blocking — `apps/web/src/lib/byo/adapterProposal.ts:~115` (`parseAdapterEnablePayload`).** The web parser does not reject a `tokenIn`/`tokenOut` equal to the vault, while `backend/internal/byo/adapter.go` `parseAdapterEnable` and the schema description do. A link payload the browser reviews can be rejected by the indexer and shows a misleading pair; add the check and a test.

5. **Non-blocking — `apps/web/src/lib/adapterChecks.ts:~188` (`sourcifyLink`).** The link is `https://repo.sourcify.dev/{chainId}/{adapter}`, but the schema examples and Sourcify's repository use `/contracts/{full|partial}_match/{chainId}/{address}/`; the "Read the source on Sourcify" link can 404. Use the match-specific path or the Sourcify UI and update the test.

6. **Non-blocking — `apps/web/src/components/EnabledAdapters.tsx:~45-120`.** When the AdapterSet scan is partial and the indexer is absent, the section shows both the "recent blocks only" notice and "No adapters are on for this vault", which can hide an old adapter. A failed per-row `runAdapterChecks` query also leaves the row at "Checking" with no error/retry; show "Checks not finished" with a retry and gate the "No adapters" copy on `!partial`.

## Verification evidence considered

The packet's check results at the reviewed head show a clean tree and pass: gen-hire and gen-indexer `--check`, `tsc --noEmit`, `eslint --max-warnings 0`, `vitest` (101 files/1764 tests passed, 1 file/2 tests skipped), `pnpm build`, `go vet`, `go test -race -count=1 ./...` (50 packages), `catalog -check`, and secret scanning (no leaks). I treat those as the supplied results; I did not rerun them.

The tests establish: checks a–f, tiers and Sourcify matching with mocked RPC/Sourcify; proxy-slot and opcode fixtures including PUSH data and metadata; the adapter payload parser, signed round trip, simulation, owner/block paths, and every Go adapter vector/schema fixture; the card tiers, risk line, typed confirmation, mainnet suppression, blocked/incomplete states, exact call, inbox, and EnabledAdapters on-chain confirmation; and the existing proposal vectors around the shared verifier refactor.

The tests do **not** exercise the live Sourcify API, the manifest's signature/codehash, the separate backend `/v1/vaults/{v}/adapters` handler or codehash watcher, `InboxScreen.signAdapter`'s re-check-and-send path, or a reporter-signed adapter through `reviewAdapterProposal` (the state passed to `reporterStillAuthorized` has `grants: []`).

Material checks still needed:
- A live Sourcify v2 response for the fixture adapter on 84532 (`0x9a65dcb03d3e1fbf2d4608f35fb126d8d98171e1`), confirming the endpoint, `fields=abi`, response shape, and the repository link.
- The `apps/web/public/agents/v1/manifest.json` adapter entry (and whether the manifest signature is verified) for the Reviewed tier.
- The separate backend PR's `GET /v1/vaults/{v}/adapters` handler and watcher, and the proposals `adapterWatch` update; the supplied diff adds only the schema and a store type.
- A test for `signAdapter`'s unchanged/changed/account-or-chain-change and wallet-rejection paths.
- A test of `proposal-adapter-enable-by-reporter` through `reviewAdapterProposal` with a current-authorization mock, to confirm the empty-grants state is allowed by `reporterStillAuthorized`.
