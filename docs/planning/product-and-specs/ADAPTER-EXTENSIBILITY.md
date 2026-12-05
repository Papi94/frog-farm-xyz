# Agent-built adapters: design for owner approval (2026-12-05)

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.

Owner: "the extensibility of our vault contract, where you can create new actions with these adapters. Include in the skill how an agent can build and add an adapter, and work out the approval process and the UI."

## What already exists (no contract change needed)
- `FrogVault.setAdapter(adapter, enabled)` is owner-only (FrogVault.sol:188). Enabling an adapter grants nothing by itself; a grant must also name it. Disabling it stops every grant that uses it at once.
- The vault's own invariants hold for ANY adapter, even a hostile one:
  - the approval is exactly amountIn and is reset to 0;
  - `OverSpent` rejects any extra tokenIn;
  - the output must be at least the Chainlink floor, i.e. Chainlink minus the per-token spread;
  - the output must land in the vault (recipient == msg.sender);
  - the per-trade cap, budget, rate window, expiry and route hashes all apply;
  - nonReentrant.

  So the worst a bad adapter can do inside a grant is keep the gap between the real price and the floor, about the spread, on volume up to the budget. It can never withdraw.
- BYO-AGENT-SPEC §7 already designs the checks and trust tiers. Today the skill forbids agents from asking for new adapters (references/proposals.md:51).

## The flow
1. **Agent builds.** The skill gains `references/adapters.md`, which covers:
   - the `ISwapAdapter.swap` interface and the rules an adapter must follow (pay `msg.sender`; pull exactly amountIn; refund anything unused; validate the route; no owner functions, upgrades, proxies, DELEGATECALL or SELFDESTRUCT);
   - a template to copy: `examples/adapters/template/` with a Forge project, the interface, a minimal Uniswap-style adapter and a test harness that exercises the vault invariants;
   - `forge test` locally, deploying on a testnet, and verifying the source on Sourcify (HashScan on Hedera, Sourcify or Blockscout on Base Sepolia).
2. **Agent proposes.**
   - It sends a new MCP tool and CLI command, `propose_adapter`, with a signed bundle: the adapter address, its expected codehash, the Sourcify link, the route encoding with test vectors, the token pairs it wants to trade, and a short purpose line.
   - It goes through the existing signed-proposal pipeline (EIP-712, indexer ingest) as a new proposal kind, `adapter.enable.v1`.
   - Optionally, it is followed by the normal `propose_permission` for a grant that uses it.
3. **The owner reviews in the app, under Requests.**
   - The card reads: "Your agent wants to add a new way to trade: <purpose>."
   - The browser re-runs the checks itself, trusting nothing the agent says:
     - a. code exists at the address and its codehash matches;
     - b. the source is verified on Sourcify, with a link to read it;
     - c. it is not a proxy (EIP-1967, EIP-1822, beacon and 1167 checks) and has no DELEGATECALL, CALLCODE or SELFDESTRUCT opcodes;
     - d. it has no owner, upgrade, set* or pause functions (heuristic, labelled as such);
     - e. it has the exact `swap` selector;
     - f. on Base Sepolia, a simulated swap through a vault-shaped `eth_call` pays the caller and meets the floor. On Hedera, f is skipped and labelled.
   - A tier badge follows from the checks:
     - **Reviewed by Frog Farm:** the adapter is in the signed manifest.
     - **Not reviewed: checks passed:** the card is amber and shows the risk line below.
     - **Blocked:** any check failed, so there is no sign button.
   - Risk line, shown in numbers: "It can keep up to about <spread>% of every trade, at most <budget> in total. It can never withdraw."
   - Approving signs ONE owner transaction to the owner's own vault: `setAdapter(adapter, true)`. Testnet-only for unreviewed adapters, with a typed confirmation of the adapter's short address.
   - The grant that uses the adapter is a separate approval with its normal limits. The Careful preset is the default for unreviewed adapters, with expiry ≤ 7 days.
4. **Watch and undo.**
   - The Adapters screen lists every enabled adapter with its tier and codehash.
   - If the codehash ever changes, the indexer flags `adapter-changed`, the agent holds, and the inbox offers "Disable adapter" in one click (`setAdapter(adapter, false)`).

## Build plan, in parallel
- **Skill:** adapters.md, the proposals.md change, and the example template. Then re-sign the release, since the skill files and SHA256SUMS change.
- **Backend (Go):** the `propose_adapter` MCP tool and CLI, plus the `adapter.enable.v1` schema, ingest, indexer kind and codehash watch.
- **Web:** the Requests adapter card with in-browser checks a–e, f on Base Sepolia, the tier badge, the risk line and the `setAdapter` signing; plus the Adapters screen list. Nan owns the design.
- **Demo:** a template adapter deployed on Base Sepolia by the agent, proposed, and approved in the app. A short beat in the video if it's ready in time.

## Risks and guardrails
- Unreviewed adapters are testnet-only for now; mainnet would need audits.
- Every claim on the card comes from the browser's own checks, never from the agent's bundle.
- Owner-approved adapters never weaken the vault invariants above.
