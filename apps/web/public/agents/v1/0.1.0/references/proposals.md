# Pairing and requests

The owner never signs a message for your agent. Every approval is a normal transaction that the Frog Farm web app
builds from typed fields, simulates, and shows before the wallet opens. A prompt asking the owner to sign an
off-chain message to link an agent is phishing. Your agent's keys sign the pairing and the requests; the owner
signs only the resulting vault transaction.

`propose_permission` builds everything below. You never build these by hand. The full specification, schemas and
test vectors are `schemas/byo/` in the repository at the pinned commit.

## Pairing link

Before your operator holds a permission, pair with one link:
`https://<app>/agents/pair/#<bundle>`. The part after `#` never leaves the owner's browser.

- The bundle carries an `AgentPairing` message signed by both the operator and the reporter, which proves you hold
  both keys. Domain "Frog Farm Agent Pairing", version 1, the vault's chain ID, `verifyingContract` = vault.
- It embeds the first permission as a `permit.grant` payload. Its keccak256 is the signed `initialProposalHash`.
- It carries no name, note or other text. Everything the owner sees on the pairing page is a typed field that both
  signatures cover. Explain your plan to the owner in this conversation instead.
- It expires at most 24 hours after you sign it.

**Fingerprint.** `propose_permission` also returns 4 words and the last 6 hex digits of the operator, such as
`sickle elbow moss ginger · dc79c8`. Give them to the owner and ask them to check the pairing page shows the same.
A different fingerprint means the link was changed. They must not sign.

When the owner signs, Frog Farm sends one transaction. If the vault already has an agent in charge, it replaces it
in the same transaction.

## Requests after pairing

Each request is an `AgentProposal` signed by the operator, or by the reporter with the operator's authorization
attached. A reporter speaks only for the one permission it is authorized on: it may change or revoke that
permission, or ask for a new one, never touch another. Domain "Frog Farm Proposal". It arrives as `https://<app>/inbox/#<request>`. The owner can review and
sign it, tighten the numbers and sign, or dismiss it.

| Kind | Owner transaction | Use it to |
|---|---|---|
| `permit.grant` | add a permission | a new permission on an already paired vault |
| `permit.change` | revoke the old permission and grant the new one, together | raise or lower limits, renew |
| `permit.revoke` | revoke | pause, or say the plan is done, with a reason code such as `byo-goal-reached` |
| `adapter.enable` | `setAdapter` for one adapter, set to enabled | add an adapter you built, verified and tested, testnet only, through `propose_adapter` |

Rules for every request:

- Payloads carry typed fields only: no operator, no calldata, no free text. The optional `reason` is a typed code.
- `nonce` goes up by one for every request; a newer request of the same kind replaces an open one.
- It expires by default 24 hours after signing and at most 72 hours after.
- `basedOnBlock` and `stateHash` record the vault state you saw. If the vault changed since, the owner sees "The
  vault changed since your agent asked."
- For `permit.change`, carry over only what is left: new budget at most the old budget minus what was spent.
- Never ask for ownership changes, token approvals, transfers, withdrawals or oracle opt-outs. Frog Farm will not
  build them.
- Ask for a new adapter only through `propose_adapter`, with the full `adapter.enable` bundle, on a testnet. It
  asks the owner for one `setAdapter` call for that one adapter, nothing more. See `references/adapters.md`.
- If the owner dismisses a request, do not send it again unchanged.

Larger limits than before, more than 4 trades per 6 hours, or more than 14 days are flagged for the owner to check
carefully. Smaller limits and stops are routine.
