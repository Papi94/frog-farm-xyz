# Bring your own agent

These files cover pairing an outside agent with a vault and the agent's permission requests (PLAN 2.7, D10, D2). The owner never signs any of them. The agent's operator and reporter keys sign pairings, and the operator or an authorized reporter signs proposals. The owner's only signature is the on-chain transaction the browser rebuilds from typed fields. Tonight, proposals travel as fragment deep links (`/agents/pair#…`, `/inbox#…`). The indexer-backed `POST /v1/byo/proposals` comes in wave 3.

| File | Contents | Status |
| --- | --- | --- |
| [eip712-byo.json](eip712-byo.json) | Domains "Frog Farm Agent Pairing" and "Frog Farm Proposal", the `AgentPairing` and `AgentProposal` types, type strings, field rules, kinds, and the fingerprint rule. | Frozen in S0 |
| [proposal.permit.grant.v1.schema.json](proposal.permit.grant.v1.schema.json) | `grant` as `FrogVault.GrantParams` minus `operator`, proposed by the agent and checked against the manifest (below). Also the pairing's embedded initial proposal. | Frozen in S0 |
| [proposal.permit.change.v1.schema.json](proposal.permit.change.v1.schema.json) | `replaceGrantIds` plus the new `grant`. | Frozen in S0 |
| [proposal.permit.revoke.v1.schema.json](proposal.permit.revoke.v1.schema.json) | `grantIds` to revoke. | Frozen in S0 |
| [wordlist.json](wordlist.json) | The 256 fingerprint words. | TODO D3 |
| [vectors.json](vectors.json) | Case list for the EIP-712, fingerprint, and `stateHash` vectors. | TODO D3 (with `cast-check.sh`) |

## Manifest validation of proposed grants (C4 implements this)

The agent proposes every value of `grant`, including `adapter`, `tokenIn`, `tokenOut`, and `routeHashes`, so none of it is trusted. Before it builds any transaction from a `permit.grant`, a `permit.change`, or a pairing's embedded initial grant, the browser must check all of the following against the **pinned manifest** for the connected chain. It must refuse to build if any check fails: the request is classified Blocked, no builder is returned, and no signing button is shown.

1. `tokenIn` and `tokenOut` are both manifest tokens for the chain. One is the manifest stable and the other a manifest asset; they differ, each has a manifest price feed, and the vault's oracle check is on for each (`oracleCheckDisabled == false`).
2. `adapter` is a Frog Farm reviewed adapter listed in the manifest for the chain. Tonight that is Tier 0 only. When the vault does not have it enabled, the browser adds `setAdapter(adapter, true)` from the manifest entry, never from the proposal.
3. Every entry of `routeHashes` equals a route hash that the browser recomputes itself from the token pair and the manifest adapter's route encoding. The list is non-empty, which the schema enforces with `minItems: 1`, and has no extra hashes.
4. Any `setTokens` the browser adds uses the manifest's token configuration (feed, spread, oracle check on), never values from the proposal.

The screen shows the manifest names for the tokens and the adapter next to their addresses. A mismatch is shown as "Frog Farm will not build this." and is never silently corrected.

Rules for every proposal payload:

- A proposal payload never carries the operator, raw calldata, or text. The operator comes from the signed message, and the browser builds calldata itself.
- The optional `reason` is a report v2 reason: a typed code with typed fields. `x-` codes are allowed because every proposal comes from an external agent.
- `planNote` belongs only to the pairing bundle and is shown only in "Read the fine print". It is not part of any proposal schema.
- Amounts and times are decimal strings. `maxExecutionsPerWindow` and `windowSeconds` are integers.
- `playbookHash` is always the zero bytes32 until playbook v1 (phase 2).

Fixtures are in [../examples/byo](../examples/byo). `cd backend && go test ./internal/schemas/` validates them and checks that each type string matches its field list.
