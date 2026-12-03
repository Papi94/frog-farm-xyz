# Frog Farm design

Frog Farm is a DeFi smart vault that lets users delegate specific on-chain actions while keeping ownership of their funds. A user deploys a vault, enables approved functions, and assigns a Farmhand to run a strategy within limits the vault enforces.

## Vault and permissions

- The vault owner controls withdrawals, enabled adapters, grants, and revocation. The operator can request only the actions granted for that vault. It has no generic execution capability or access to owner functions.
- The owner can grant multiple permissions in one transaction. Each grant binds an operator to an approved adapter, action, token pair, spend limits, and expiry. The UI previews the exact grants before signing. Revoking a grant takes effect for subsequent execution even when an action was proposed earlier.
- Use typed adapters with explicitly approved deployments and actions. The vault enforces authorization at execution time, even if the orchestrator or its signer is compromised. Adapter changes require owner approval.
- Emit events for grants, revocations, and executed actions so owners can inspect activity and compare it with submitted decisions.

## Base and Uniswap

The first trading integration is a Uniswap adapter on Base. The adapter uses a configured router, fixes the swap recipient to the originating vault, and enforces allowed routes, token pairs, spend limits, and a deadline. Enforce a minimum received amount from a policy bound that is independent of the model's proposal. Scope token approvals to each trade and verify the vault receives the expected output.

The Stock Trader Farmhand is the first strategy template. Choose demo assets and liquidity during integration. The demo needs a route whose output can be verified from the vault's token balance.

KyberSwap and other aggregators are follow-on integrations. Before enabling one, review how each supported route sets the recipient, uses allowances, and constructs calldata. Enable a route only if the adapter can enforce the vault's recipient, input bounds, and output floor for that route.

## Hedera

Share the vault permission logic across Base and Hedera. Keep deployed addresses, chain IDs, and token handling in explicit chain-specific configuration. Prove vault deployment, grant enforcement, and revocation on Hedera testnet. The first trading demo uses the Base integration.

## Go orchestrator

1. Gather bounded, typed market data and vault state for the selected Farmhand.
2. Supply a versioned strategy template, validated user parameters, and the bounded snapshot to the configured decision provider. JEV is a candidate provider.
3. Decode a strict JSON decision into either a hold or a supported typed action. Reject malformed responses, unknown actions, expired decisions, and parameters outside policy. Set input, output, and request time limits.
4. Simulate the typed request against current chain state. Submit through the scoped operator signer only when validation and simulation pass. The contract enforces grants and trade limits again at execution.
5. Record the strategy and provider versions, validated decision, policy result, and transaction outcome. Exclude credentials and signing material from logs.

The provider receives only the input required for its decision. It has no filesystem, shell, browsing, posting, arbitrary network, or signing tools. Use validated form parameters for the first release. Evaluate free-form prompts separately with explicit input boundaries and an audit policy.

A later release can ask independent providers to approve the same canonical action by quorum. Bind approvals to the chain, vault, action, limits, expiry, and nonce. Keep on-chain authorization and risk checks in place for quorum-approved actions.

## Farmhands and interface

A Farmhand is a predefined strategy template with versioned JSON parameter definitions. The GUI renders inputs for tokens, sizing, limits, and other strategy-specific parameters. Keep the operating parameters distinct from the permissions the owner signs and the vault enforces.

Use a Pepe Farmer art direction inspired by the DeFi farming meme. Display vaults as fields and assigned Farmhands as characters in a farm-map overview. Use a detail panel for balances, permissions, assignment, activity, and revocation. Start with mockups, then create website artwork with ImageGen.

## Repository map

| Path | Responsibility |
| --- | --- |
| `contracts/` | Vault, permissions, typed on-chain adapters, and contract tests |
| `backend/` | Go orchestrator, provider integration, simulations, and execution audit |
| `apps/web/` | Vault setup, Farmhand assignment, permissions, and activity |
| `schemas/` | Versioned Farmhand parameter and provider decision schemas |
| `deploy/` | Chain configuration, deployment tooling, and deployment records |

## First demo acceptance

- Deploy a user-owned vault and approve the Stock Trader Farmhand with one bounded grant transaction.
- Execute a permitted Uniswap swap on Base and verify that proceeds arrive in the originating vault.
- Verify rejection of a changed recipient, an amount above the grant, an invalid minimum-output policy, and an otherwise valid swap after revocation.
- Deploy on Hedera testnet and verify the permission and revocation flow with test assets.

Open decisions include the demo token pair and market-data source, how to measure spend across multiple trades, the independent price-bound mechanism, and whether to support additional adapters during the hackathon.
