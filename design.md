# Frog Farm design

Frog Farm is a DeFi smart vault that lets users delegate specific on-chain actions while keeping ownership of their funds. A user deploys a vault, enables approved functions, and assigns a Farmhand to run a strategy within limits the vault enforces.

## Vault and permissions

- The vault owner controls withdrawals, enabled adapters, the token whitelist, grants, and revocation. The operator can request only the actions granted for that vault. It has no generic execution capability or access to owner functions.
- The owner can grant multiple permissions in one transaction. Each grant binds an operator to an approved adapter, action, token pair, allowed routes, spend limits, and expiry. Each trade's requested input must fit the per-trade cap and the remaining total budget. After the swap, only the input actually consumed, measured from the vault's balance change, is charged to the budget.
- Each grant also carries an owner-set rate limit: at most a set number of successful executions per window. The recommended default is 4 executions per 6-hour window. A window opens at the first execution after the previous window ends. Up to twice the limit can therefore land around a window boundary. Reverted executions do not count. The owner sets the limit when granting and can revoke and re-grant to change it. The orchestrator and UI read the remaining executions and the reset time from the vault. The UI previews the exact grants before signing. Revoking a grant takes effect for subsequent execution even when an action was proposed earlier. The owner can batch adapter, token, and grant setup into one transaction.
- Use typed adapters with explicitly approved deployments and actions. The vault enforces authorization at execution time, even if the orchestrator or its signer is compromised. Adapter changes require owner approval.
- Emit events for token settings, grants, revocations, executed actions, and owner calls so owners can inspect activity and compare it with submitted decisions.

### Token whitelist and price bound

- Grants can only use tokens the owner whitelists. When the owner whitelists a token, they set its Chainlink USD feed, a maximum feed age, and a maximum spread. The spread is how far below the Chainlink value a fill may land for that token.
- At execution, the vault computes the expected output from both tokens' feeds and subtracts the sum of both tokens' spreads. The result is the oracle floor. The vault enforces the larger of the floor and the operator's minimum, never less than one raw unit, and checks the actual balance change against it. On L2s the vault also requires the sequencer uptime feed to be up and past its grace period.
- The recommended default spread is 100 bps per token. The default maximum feed age is the feed's heartbeat plus one hour. The contract caps one token's spread at 2,500 bps. Feeds that stop updating outside market hours make trades revert until a fresh update arrives.
- An owner can explicitly disable the oracle check for a token so the vault can hold and trade tokens without a Chainlink feed. Swaps involving that token then have no oracle floor and require a non-zero minimum output from the operator. This is an advanced, unsafe option. The UI hides it by default and requires the owner to tick an explicit confirmation before signing. Re-enabling the check applies to every later execution.
- For launch we recommend only oracle-checked tokens. Default Farmhands act only on grants whose tokens have the oracle check enabled and a spread at or below the recommended default. Other configurations remain possible on-chain so integrations can extend the vault later.

### Owner execution

- The owner can execute arbitrary calls from the vault, with native value, in one atomic batch. This keeps funds recoverable whatever adapters, grants, or tokens the vault holds. Calls with data require contract code at the target. Plain native transfers can go to any address.
- Only the owner can reach owner execution. Operators, adapters, and agents cannot call it, including by reentering during a swap. Each call emits its target, value, and selector.

### Agent-proposed transactions (feature-flagged)

A later feature lets an agent propose a transaction for the owner to review and sign through owner execution. Build it behind a backend and UI feature flag that is off by default. It needs these guardrails before release:

- The backend renders proposals from typed, versioned proposal schemas. It decodes calldata only against verified ABIs for allowlisted targets and selectors, and always shows the raw target, value, and calldata alongside the decoded view.
- Every proposal is simulated against current state before display. The UI shows the expected balance and approval changes and flags transfers or approvals to any address other than the vault, unlimited approvals, unknown selectors, and failed simulations.
- Proposals expire, bind the chain, vault, and nonce, and are recorded in the audit log with the strategy, provider, and model versions. The owner's wallet signs. Agents never hold owner keys.
- Alerts notify the owner when a proposal is created, when owner execution or token settings change, when an oracle check is disabled, and when an operator execution fails. Configure alert channels before enabling the flag.

## Base and Uniswap

The first trading integration is a Uniswap adapter on Base. The adapter uses a configured router, fixes the swap recipient to the originating vault, and enforces allowed routes, token pairs, spend limits, and a deadline. Enforce a minimum received amount from the owner's per-token oracle bound, which is independent of the model's proposal. Scope token approvals to each trade and verify the vault receives the expected output.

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

## Indexer and backend reporting

The web UI reads from an indexer, never from the backend. The backend never accepts inbound connections.

### Components

- **Backend orchestrator (private).** It runs on a host with no inbound ports. It makes only outbound connections: to its RPC, its decision provider, and the indexer ingest endpoint.
- **Indexer (public read API).** It follows the chain itself for every on-chain fact: `VaultCreated`, `TokenSet`, `GrantCreated`, `GrantRateLimitSet`, `GrantRevoked`, `Executed`, `OwnerCallExecuted`, balances and grant state. It also accepts signed Farmhand reports, which carry off-chain context: decisions, holds, policy results, and simulation outcomes. It serves the web UI.
- **On-chain facts always come from the chain.** A report can point to a transaction hash, but the indexer and the UI show executions, balances, and grant state only from chain data.

### Keeping the backend's address private

- The backend pushes reports to the indexer over the private Tailscale network. The ingest endpoint listens only on the indexer's tailnet interface. The public interface serves the read API only, so the ingest endpoint is not reachable or discoverable from the internet.
- The indexer never stores, logs to the public API, or returns the network address of a report sender. Reports contain no hostnames, RPC URLs, keys, or provider credentials; the audit redaction rules apply.
- Without a tailnet, the fallback is a public HTTPS ingest endpoint behind the indexer's reverse proxy. The backend's address is then visible only to the indexer host, and the signature rules below still apply.

### Report authenticity

- **Keys.** Each Farmhand has a dedicated reporter key, separate from the operator key that submits transactions. The report signer can therefore run in a process with no transaction key. It signs only the report domain below, never arbitrary payloads.
- **Reporter authorization.** The operator authorizes a reporter with EIP-712 typed data:
  - domain: `name` "Frog Farm Reporter Authorization", `version` "1", `chainId`, `verifyingContract` = the vault;
  - message `ReporterAuthorization`: `vault`, `grantId`, `operator`, `reporter`, `nonce`, `expiresAt`.

  Verifiers rebuild this struct from the report's own `vault`, `grantId`, `operator`, and `reporter` and from the report's chain. An authorization for another chain, vault, or grant therefore never verifies. The indexer accepts only the highest `nonce` it has seen for a chain, vault, grant, and operator. To rotate or revoke a reporter, the operator signs a new authorization with a higher nonce, using the zero address as `reporter` to revoke, without revoking the grant.
- **Report signature.** Each report is EIP-712 typed data signed by the reporter key. Domain: `name` "Frog Farm Report", `version` "1", `chainId`, `verifyingContract` = the vault. Message: `vault`, `grantId`, `operator`, `reporter`, `sequence`, `issuedAt` (unix seconds), `kind`, and `payloadHash`. EIP-712 signatures cannot be replayed as transactions.
- **Payload hashing.** `payloadHash` is the keccak256 of the exact UTF-8 payload bytes sent in the request. The indexer stores and serves those bytes verbatim, and verifiers hash the same bytes. Because no re-serialization is involved, Go and browser implementations cannot disagree about canonical JSON.
- **Sequences.** `sequence` strictly increases per chain, vault, grant, and operator, so each grant has its own counter. The backend stores the counter durably per grant, next to its audit log, so restarts and reporter key rotations continue from the last value.
- **Kinds.** `decision`, `hold`, and `execution-context`. An `execution-context` report is non-authoritative: it must name a transaction hash, and the indexer and UI show it only next to the matching on-chain `Executed` event.
- **Indexer checks.** The indexer stores a report only if all of these hold:
  - the report signature recovers to `reporter`;
  - the `ReporterAuthorization` rebuilt from the report's chain, vault, grant, operator, and reporter recovers to `operator`, carries the highest nonce seen for that grant, and `issuedAt` is not after its `expiresAt`;
  - `getGrant(grantId).operator` equals `operator` on-chain;
  - the grant was not revoked before `issuedAt`. Revocation sets a flag and leaves `operator` unchanged, so reports issued before the `GrantRevoked` block time stay as history, and later ones are rejected;
  - `issuedAt` is within five minutes of the indexer's clock;
  - `sequence` is greater than the last stored sequence for that chain, vault, grant, and operator;
  - the payload bytes match `payloadHash`, fit the versioned schema for `kind`, and stay under the size limit.

  It also rate-limits ingest per reporter.
- **Browser checks.** The indexer serves reports with both signatures and the raw payload bytes. Before marking a report verified, the UI:
  - recomputes the payload hash;
  - verifies both signatures;
  - checks the operator and revocation time on-chain;
  - checks that sequences for each grant strictly increase with no duplicates, and that `issuedAt` follows the same order and is not in the future;
  - checks the authorization's nonce and expiry the same way the indexer does;
  - marks the newest report for a grant as stale, showing its age, when it is older than the Farmhand's expected reporting interval. The default is twice the tick interval, at least 15 minutes.

  A compromised indexer cannot forge or alter reports. It can withhold them or serve old ones, but the UI makes withheld or stale data visible instead of presenting it as current.
- **Trust boundary.** "Verified" means the operator's authorized reporter signed the report. It does not mean the content is accurate. A compromised reporter or operator key can sign misleading reports, but it cannot move funds beyond its grants, because the vault enforces those on-chain. On-chain facts always override reports, and the UI labels reports as Farmhand claims.
- **Report content.** Payloads use a versioned schema with an explicit field allowlist and length limits. They must not contain RPC URLs, hostnames, IP addresses, file paths, API keys, private keys, or provider credentials. The backend passes every payload through the same redactor it uses for audit records, which removes the configured RPC URL and its embedded key parts and the provider API keys. The indexer rejects payloads with fields outside the schema.

## Farmhands and interface

A Farmhand is a predefined strategy template with versioned JSON parameter definitions. The GUI renders inputs for tokens, sizing, limits, and other strategy-specific parameters. Keep the operating parameters distinct from the permissions the owner signs and the vault enforces.

Use a Pepe Farmer art direction inspired by the DeFi farming meme. Display vaults as fields and assigned Farmhands as characters in a farm-map overview. Use a detail panel for balances, permissions, assignment, activity, and revocation. Start with mockups, then create website artwork with ImageGen.

### Approvals experience

- Start with one work permit covering the selected directions. Careful, Standard and Busy fill safe editable defaults. Adjust exposes the per-direction budget, per-trade cap and rate window, plus expiry and per-token spread. The draft reuses the same amount and rate parsers as the transaction builder. After review, the permit uses the exact grants and UTC expiry in the batch.
- Review builds and simulates the exact owner transaction. The receipt exposes the calls, raw values, routes, available oracle-floor readings and copyable calldata. Signing still requires a successful simulation and explicit acknowledgement. Editing a value invalidates the review.
- Advanced holds adapter setup, routes, token whitelisting, feed overrides and the explicit oracle opt-out. An unprotected permit stays marked after signing. Default Farmhands refuse tokens without price protection or above the recommended spread.
- Existing permits show usage and reset times. The work-permit editor, selected field and vault share the same stamp, with separate labels for drafts and on-chain grant IDs. Pause revokes a grant for every later trade. Changing limits replaces one grant in an atomic revoke-and-grant batch, preserving its operator, adapter, pair and routes. The review shows the old and new limits and explains that the replacement starts a new budget and rate window.

## Repository map

| Path | Responsibility |
| --- | --- |
| `contracts/` | Vault, permissions, typed on-chain adapters, and contract tests |
| `backend/` | Go orchestrator, provider integration, simulations, execution audit, and signed reports |
| `indexer/` | Chain indexer, signed-report ingest, and the read API for the web UI |
| `apps/web/` | Vault setup, Farmhand assignment, permissions, and activity |
| `schemas/` | Versioned Farmhand parameter and provider decision schemas |
| `deploy/` | Chain configuration, deployment tooling, and deployment records |

## First demo acceptance

- Deploy a user-owned vault and approve the Stock Trader Farmhand with one bounded grant transaction.
- Execute a permitted Uniswap swap on Base and verify that proceeds arrive in the originating vault.
- Verify rejection of a changed recipient, an amount above the grant, an invalid minimum-output policy, and an otherwise valid swap after revocation.
- Deploy on Hedera testnet and verify the permission and revocation flow with test assets.

Open decisions include the demo token pair and market-data source and whether to support additional adapters during the hackathon.
