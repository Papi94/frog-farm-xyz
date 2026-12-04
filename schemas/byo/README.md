# Bring your own agent

These files cover pairing an outside agent with a vault and the agent's permission requests (PLAN 2.7, D10, D2). The owner never signs any of them. The agent's operator and reporter keys sign pairings, and the operator or an authorized reporter signs proposals. The owner's only signature is the on-chain transaction the browser rebuilds from typed fields. Tonight, proposals travel as fragment deep links (`/agents/pair#…`, `/inbox#…`). The indexer-backed `POST /v1/byo/proposals` comes in wave 3.

| File | Contents | Status |
| --- | --- | --- |
| [eip712-byo.json](eip712-byo.json) | Domains "Frog Farm Agent Pairing" and "Frog Farm Proposal", the `AgentPairing` and `AgentProposal` types, type strings, field rules, kinds, and the fingerprint rule. | Frozen in S0 |
| [proposal.permit.grant.v1.schema.json](proposal.permit.grant.v1.schema.json) | `grant` as `FrogVault.GrantParams` minus `operator`. Also the pairing's embedded initial proposal. | Frozen in S0 |
| [proposal.permit.change.v1.schema.json](proposal.permit.change.v1.schema.json) | `replaceGrantIds` plus the new `grant`. | Frozen in S0 |
| [proposal.permit.revoke.v1.schema.json](proposal.permit.revoke.v1.schema.json) | `grantIds` to revoke. | Frozen in S0 |
| [wordlist.json](wordlist.json) | The 256 fingerprint words. | TODO D3 |
| [vectors.json](vectors.json) | Case list for the EIP-712, fingerprint, and `stateHash` vectors. | TODO D3 (with `cast-check.sh`) |

Rules for every proposal payload:

- A proposal payload never carries the operator, raw calldata, or text. The operator comes from the signed message, and the browser builds calldata itself.
- The optional `reason` is a report v2 reason: a typed code with typed fields. `x-` codes are allowed because every proposal comes from an external agent.
- `planNote` belongs only to the pairing bundle and is shown only in "Read the fine print". It is not part of any proposal schema.
- Amounts and times are decimal strings. `maxExecutionsPerWindow` and `windowSeconds` are integers.
- `playbookHash` is always the zero bytes32 until playbook v1 (phase 2).

Fixtures are in [../examples/byo](../examples/byo). `cd backend && go test ./internal/schemas/` validates them and checks that each type string matches its field list.
