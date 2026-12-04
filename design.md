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

### Range orders and position grants (FrogVault v2, feature-flagged)

A range order carries out a Farmhand's buy or trim decision as one-sided Uniswap liquidity in a narrow band just below the price (to buy) or just above it (to trim). It fills only if the market trades through the band, and it earns the pool fee instead of paying it. The backend and UI keep range orders behind a `rangeOrders` flag that is off by default. On-chain, nothing happens until the owner enables a venue, whitelists both pool tokens with oracle checks, and creates a position grant.

**Contract layout.** `FrogVaultV2` inherits `FrogVault` and adds the module `FrogPositions`. `FrogVault.sol` and v1 deployments are unchanged. V2 appends its storage after v1's, and its test suite runs the unchanged v1 `FrogVault.t.sol` against v2 bytecode. Inheritance was chosen over a separate vault file for three reasons:
- it keeps one copy of the owner, token whitelist, sequencer check, grant counter, revocation, rate window, reentrancy guard and `ownerExecute`;
- swap grants behave exactly as before;
- a second copy would drift.

The range-order logic lives in the linked `PositionLogic` library, which keeps the vault under the 24 KiB limit. That library is deployed once per chain and fixed at deployment. `FrogVaultV2Factory` deploys vaults with the chain's sequencer feed and position drivers. It emits the same `VaultCreated` event as the v1 factory.

**Drivers.** Venue code sits behind `IPositionDriver`. `UniswapV3PositionDriver` targets the v3 NonfungiblePositionManager. The v4 driver targets the v4 PositionManager and is described under Base and Uniswap. The vault DELEGATECALLs the driver to mint, collect and burn. The vault is therefore the position manager's caller, the owner of every position NFT and the recipient of every token. Each venue's driver address is an immutable, and the owner can only enable or disable the venue. Drivers hold no storage and refuse direct calls.

**Position grants.** A grant pins one pool and one side for one operator: buy deposits the quote token, and sell deposits the asset. It sets:
- the value that may be posted at once;
- a lifetime budget;
- the nearest and farthest distance a band may sit from the Chainlink price;
- the widest band;
- the largest pool-to-Chainlink gap at which an order may open;
- the oldest an order may get;
- opens per window;
- an expiry;
- how many orders may be open at once.

All the economic numbers are grant parameters, chosen from the quant study; the contract only enforces loose hard caps:
- offset at most 25%;
- width at most 20%;
- pool gap at most 5%;
- at most 8 open orders.

Both tokens must be whitelisted with the oracle check enabled, and position grants have no oracle opt-out. Only pools without hooks and with a static fee are accepted. Native ETH, written `address(0)` in v4 pool keys, uses the token setting stored under `0xEeee…EEeE`.

Position grants share ids with swap grants. Each one also writes a swap-grant record with no adapter. As a result:
- `revoke`, `getGrant(id).operator` and `executionsRemaining` work for both kinds;
- `execute` always reverts for a position grant;
- the indexer and reporter checks keep working.

**Placing an order.** Distances and widths are measured in ticks, where one tick is a 0.01% price step, so a limit written as `n` bps means `n` ticks. Each open goes through these steps:
1. The vault converts both Chainlink feeds into the pool's own price units and rounds down to a tick. The feeds must be fresh and the sequencer must be up.
2. It checks the band against that tick: the band lies wholly on the grant's side, its near edge is at least the minimum distance away, its far edge is within the maximum distance, it is no wider than allowed, and it is aligned to the pool's tick spacing. The oracle tick is only known to lie between two ticks, so each rule uses whichever end is stricter. The rules are written once in "asset price" terms, so they hold whether the asset is token0 (WETH/USDC) or token1 (cbBTC/USDC).
3. It refuses the open if the pool's tick is further from the oracle tick than the grant's limit.
4. It requires the pool to sit on the deposit side of the band. Because the minimum distance is at least the gap limit, a band that passes these checks can never be in range when it opens.

The band is anchored to Chainlink, not to the pool. A manipulated pool can only make an open revert, never move where the order sits.

**One-sided deposit, verified three ways.**
1. The other token's maximum is zero, so a pool price inside or past the band makes the mint revert.
2. The vault's balance of the other token must not change.
3. The deposit must match the amount the minted liquidity implies, within 1 wei.

There is one exception to the third check. A native-ETH deposit in v4 may cost less, or even return ETH, because the driver sweeps stray ETH back to the vault. The vault then charges the implied amount.

The budget is charged the larger of the measured and implied amount, valued at the Chainlink price with no spread. Spending is cumulative and never refunded, so repeatedly cancelling and re-posting uses up the budget. After the mint, the vault checks four things:
- it owns the NFT;
- the NFT has no approval;
- the position is in the granted pool with the requested range;
- no allowance is left over.

**Exits favour liveness.** No exit reads an oracle, so a stale feed, a down sequencer, a disabled venue or a removed token never traps an order. Every exit sends all tokens to the vault:
- The grant's operator may close or collect fees at any time, including after revocation or expiry.
- The owner may close or collect fees at any time, close every order at once, or use `ownerExecute`.
- Anyone may close an order that is fully crossed, meaning it holds none of its deposit token.
- Anyone may unwind an order once its grant is revoked or expired, the order is older than the grant allows, its venue is disabled, or one of its tokens is no longer whitelisted.

A close runs in a fixed order:
1. The vault reads the pool price and the live liquidity, and computes the exact principal.
2. It collects fees and emits `FeesCollected`.
3. It removes the liquidity with that principal as the minimum and burns the NFT.
4. It checks that the vault received at least the principal.
5. It frees the order's open value and emits `PositionClosed` with the principal, the share filled and the pool tick.

An exit has no price gate, by design. Anyone who moves the price through the band trades against the order at band prices, so a front-run can complete or reverse part of the fill but cannot take value. A price gate would only trap a filled order when it most needs collecting.

**Custody.** No vault function approves, transfers or permits a position NFT, and nothing subscribes a v4 notifier. The vault has no `isValidSignature`, so the v3 manager's `permit` cannot accept a contract signature from it. It also has no ERC721 receiver, so NFTs cannot be pushed into it with a safe transfer. Only `ownerExecute` can move a position out. After that, anyone may call `reconcile`, which records the order as removed by the owner and frees its open value.

**Residual risks.**
- A token that blocks transfers, for example through an issuer pause, blocks that order's close until it resumes. The owner keeps `ownerExecute`.
- The owner's close-all reverts if any single close reverts. The owner can then close orders one by one.
- Adverse selection is the main economic risk: buy orders fill while the price is falling. The quant study must show range orders beat swaps before any Farmhand uses them.
- Just-in-time liquidity can dilute the fee share. Fees are reported as earned, never forecast.
- Swap and position grants for the same side add up, so the permit card shows their sum.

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

### Uniswap v4 position driver (range orders, feature-flagged)

Range orders ship in FrogVault v2 behind the off-by-default `rangeOrders` flag. The vault owns every position NFT and delegates venue mechanics to fixed driver contracts through the internal `IPositionDriver` boundary. `UniswapV4PositionDriver` is the driver for the Uniswap v4 PositionManager (PosM) on Base.

- **Execution model.** The vault DELEGATECALLs `mint`, `collectFees` and `burn`, so the vault is the PosM caller, the NFT owner and the recipient of every token. A direct call reverts. The driver holds no storage. Its PosM, PoolManager and Permit2 addresses are immutables, and the constructor reverts unless PosM reports the same PoolManager and Permit2. The views (`validatePool`, `poolPrice`, `positionInfo`, `custody`, `allowancesClear`, `owedFees`) are plain calls.
- **Pool policy.** Only hookless, static-fee pools are accepted: `hooks == address(0)`, the fee is not the dynamic-fee flag and is at most 100%, the currencies are sorted, the tick spacing is valid, and the pool is initialised. Native ETH is accepted as `currency0 == address(0)`. `validatePool` returns the v4 PoolId, `keccak256(abi.encode(PoolKey))`.
- **Open.** The vault passes exactly one non-zero amount. The driver reads slot0 from the PoolManager and refuses unless the pool tick is on the deposit side of the range (below it for token0, at or above it for token1). It then computes the liquidity and the exact amount the PoolManager will charge, rounded as the PoolManager rounds. It sends `MINT_POSITION` with `owner = vault`, that amount as the deposit maximum and 0 as the other token's maximum, followed by `SETTLE_PAIR`. A pool price moved into or through the band therefore makes the open revert instead of depositing at a manipulated ratio. The oracle-anchored band rules and the pool-to-oracle deviation gate belong to the vault's position policy, which runs against the same slot0.
- **Payment.** An ERC20 deposit gets an exact ERC20 approval to Permit2 and an exact Permit2 allowance to PosM that expires in the same block. Both are reset to 0 before the call returns. A native deposit is sent as exactly that value, followed by `SWEEP(native, vault)`, so no ETH stays in PosM. The sweep is sent only when native ETH is the deposit currency. A sweep can also return ETH that someone else left in PosM, so a native deposit can cost the vault less than computed, or even leave it with a net gain, but never more. The driver checks that an ERC20 deposit costs exactly the computed amount and that the other token's balance is unchanged.
- **Collect and close.** `collectFees` sends `DECREASE_LIQUIDITY(0)` and `TAKE_PAIR(vault)`. On an empty position it returns zero without calling PosM, because v4 pays fees out on every liquidity change. `burn` requires the live liquidity, then sends `BURN_POSITION` with the vault's exact principal minimums and `TAKE_PAIR(vault)`. Native ETH goes straight from the PoolManager to the vault's `receive`. Closing never reads an oracle.
- **Custody.** The driver never calls `approve`, `setApprovalForAll`, `transferFrom`, `permit` or `subscribe` on PosM. `custody` reports the owner, or `address(0)` once the position is burned, and flags any token approval or subscribed notifier. `allowancesClear` reports any remaining ERC20 or Permit2 allowance. The vault checks both after every call.
- **Re-entry.** Native ETH reaches the vault's `receive` in the middle of a PosM call, during `TAKE_PAIR` or the sweep. The vault's single reentrancy guard covers every entry point, and PosM rejects nested `modifyLiquidities` calls while it is locked. The mutating driver functions are non-payable, so the vault must not delegatecall them from a frame that carries `msg.value`.

## Hedera

Share the vault permission logic across Base and Hedera. Keep deployed addresses, chain IDs, and token handling in explicit chain-specific configuration. Prove vault deployment, grant enforcement, and revocation on Hedera testnet. The first trading demo uses the Base integration.

## Go orchestrator

1. Gather bounded, typed market data and vault state for the selected Farmhand.
2. Run the configured strategy. A model strategy supplies a versioned strategy template, validated user parameters, and the bounded snapshot to its decision provider; a rules strategy evaluates typed chain and market facts and asks no model.
3. Decode a strict JSON decision into either a hold or a supported typed action. Reject malformed responses, unknown actions, expired decisions, and parameters outside policy. Set input, output, and request time limits.
4. Simulate the typed request against current chain state. Submit through the scoped operator signer only when validation and simulation pass. The contract enforces grants and trade limits again at execution.
5. Record the strategy and provider versions, validated decision, policy result, and transaction outcome. Exclude credentials and signing material from logs.

The provider receives only the input required for its decision. It has no filesystem, shell, browsing, posting, arbitrary network, or signing tools. Use validated form parameters for the first release. Evaluate free-form prompts separately with explicit input boundaries and an audit policy.

### Decision providers

The default decision provider is Liquid's `d1.3-ultra` decision model, reached through OpenRouter's alpha Decisions API. TypeSafe JEV stays available behind the same interface, and a mock serves dry runs and tests.

- The client pins the dated model id `liquid/d1.3-ultra-20261130` and rejects any answer from another model. Changing the pin is a code change that needs a new stability test.
- Requests go only to Liquid, with fallbacks off, zero data retention required, and data collection denied. The provider receives a code-owned mandate, the owner's notes (at most 280 characters, with no hidden characters), and either closed-set situation labels or the Stock Trader's market view. It never receives addresses, grant ids, keys, or news text.
- Every decision asks the same questions twice, at the same time, with the action options in opposite orders, so a preference for the first-listed option cannot decide a trade. The client checks the encoded bytes to confirm the orders differ before sending. The choice stands only when both orders agree; its confidence is the lower of the two probabilities. Disagreement, a tie, a refusal, a malformed answer, or any transport or HTTP failure holds.
- Answers are decoded strictly, and the model's own `confidence` field is ignored because its meaning is undocumented. Readings are cached by request hash for at most an hour, and only while live asks keep succeeding.

### Strategies

A strategy returns only hold, buy, or sell with a confidence, and every hold carries a typed reason and the rule that decided it. Code sizes each trade within the grant, and the minimum output is always the vault's oracle floor for that amount. Strategies are selected from a registry: the model strategies `jev`, `mock`, and `openrouter`, and rules strategies.

- **Hopper, the Steady Buyer (`rules.dca`).** It buys a fixed amount on a fixed schedule until its budget is spent and never sells. It skips a buy only when the permit, the budget, its own records, prices, the stablecoin peg, the trade cost, gas, or adapter inventory look wrong. It uses no model and no news, and it has no drawdown stop, because stopping a buy-only strategy after a fall would only stop it buying when it is meant to. The owner's stop is revoking the permit. Only the testnet profile exists; mainnet waits for news integrity checks.
- **Weathervane (in progress).** Rules decide what is allowed, a published almanac of market signals proposes a direction, and the decision model may later confirm it. The first phase trades only firm almanac leans at a small size, with the model running in shadow: its reading is recorded and never changes the action. Unknown inputs are scored in the direction that blocks a trade, and news can only remove actions.

A later release can ask independent providers to approve the same canonical action by quorum. Bind approvals to the chain, vault, action, limits, expiry, and nonce. Keep on-chain authorization and risk checks in place for quorum-approved actions.

## Indexer and backend reporting

The web UI reads from an indexer, never from the backend. The backend never accepts inbound connections.

### Components

- **Backend orchestrator (private).** It runs on a host with no inbound ports. It makes only outbound connections: to its RPC, its decision provider, and the indexer ingest endpoints.
- **Indexer (public read API).** It follows the chain itself for every on-chain fact: `VaultCreated`, `TokenSet`, `GrantCreated`, `GrantRateLimitSet`, `GrantRevoked`, `Executed`, `OwnerCallExecuted`, and grant state. It also accepts signed Farmhand reports, which carry off-chain context: decisions, holds, policy results, and simulation outcomes. It serves the web UI. Token balances are deliberately deferred in the first indexer: it does not index or serve them, and the browser reads each vault's token balances directly from the chain through its own RPC.
- **On-chain facts always come from the chain.** A report can point to a transaction hash, but the indexer and the UI show executions, balances, and grant state only from chain data.

### Keeping the backend's address private

- The backend pushes reports and reporter authorizations to the indexer over the private Tailscale network. The ingest endpoints, `POST /v1/ingest/reports` and `POST /v1/ingest/authorizations`, listen only on the indexer's tailnet interface. The public interface serves the read API only, so the ingest endpoints are not reachable or discoverable from the internet. By default the indexer binds the ingest listener only to its configured tailnet address, separate from the public read listener, and refuses to start ingest on a wildcard or public address unless the public fallback below is explicitly enabled. It reads at most 16 KiB of an ingest request body and rejects anything larger before decoding, with code `payload-too-large` on both ingest endpoints.
- The indexer never stores, logs to the public API, or returns the network address of a report sender. Reports contain no hostnames, RPC URLs, keys, or provider credentials; the audit redaction rules apply.
- Without a tailnet, the fallback is public HTTPS ingest endpoints behind the indexer's reverse proxy. The backend's address is then visible only to the indexer host, and the signature rules below still apply.

### Report authenticity

The shared specification is in [schemas/reports](schemas/reports/README.md): the exact EIP-712 domains and types, the payload and envelope schemas, and test vectors. The Go package `backend/internal/report` implements it for the backend reporter and the indexer, and the browser verifier must reproduce the same vectors.

- **Keys.** Each Farmhand has a dedicated reporter key, separate from the operator key that submits transactions. The report signer can therefore run in a process with no transaction key. It signs only the report domain below, never arbitrary payloads. Verifiers reject an authorization or report whose `reporter` equals its `operator`, so the two keys stay distinct.
- **Reporter authorization.** The operator authorizes a reporter with EIP-712 typed data:
  - domain: `name` "Frog Farm Reporter Authorization", `version` "1", `chainId`, `verifyingContract` = the vault;
  - message `ReporterAuthorization`: `vault` (address), `grantId` (uint256), `operator` (address), `reporter` (address), `nonce` (uint64), `expiresAt` (uint64, unix seconds).

  Verifiers rebuild this struct from the report's own `vault`, `grantId`, `operator`, and `reporter` and from the report's chain. An authorization for another chain, vault, or grant therefore never verifies. To rotate or revoke a reporter, the operator signs a new authorization with a higher nonce, using the zero address as `reporter` to revoke, without revoking the grant. A revocation's `expiresAt` is ignored; signers set it to 0.
- **Authorization ingest.** The backend submits each operator-signed authorization on its own, including a revocation, to the authorization ingest endpoint `POST /v1/ingest/authorizations`, next to the report endpoint and on the same private listener. It submits an authorization before the first report that relies on it. The indexer accepts an authorization only if:
  - the signature recovers to `operator` for the request's chain, with `verifyingContract` equal to the message's `vault`;
  - the vault was created by the indexed factory and `getGrant(grantId).operator` equals `operator` on-chain;
  - `nonce` is greater than the highest nonce stored for that chain, vault, grant, and operator. Resubmitting the stored authorization with the same signature is an idempotent `duplicate`; any other authorization at or below the stored nonce is rejected as `stale-nonce`;
  - for a non-zero `reporter`, `expiresAt` is in the future. A revocation is accepted whatever its `expiresAt`.

  The indexer persists the highest nonce together with its full authorization message and signature, per chain, vault, grant, and operator, in durable storage. It commits the new record before it acknowledges the request, so a restart never accepts a lower nonce again. A revocation therefore takes effect as soon as it is stored, before the earlier authorization's `expiresAt`: from then on the indexer rejects every report from the revoked reporter. Reports it stored earlier stay as history. A rotation works the same way for the old reporter.
- **Report signature.** Each report is EIP-712 typed data signed by the reporter key. Domain: `name` "Frog Farm Report", `version` "1", `chainId`, `verifyingContract` = the vault. Message `FarmhandReport`: `vault` (address), `grantId` (uint256), `operator` (address), `reporter` (address), `sequence` (uint64), `issuedAt` (uint64, unix seconds), `kind` (string), and `payloadHash` (bytes32). EIP-712 signatures cannot be replayed as transactions. Signatures are 65 bytes, `r || s || v`, with `v` 27 or 28 and a low `s`; verifiers reject any other encoding.
- **Payload hashing.** `payloadHash` is the keccak256 of the exact UTF-8 payload bytes sent in the request. The request carries those bytes as base64, and the indexer stores and serves them verbatim, so verifiers hash the same bytes. Because no re-serialization is involved, Go and browser implementations cannot disagree about canonical JSON. A payload is one JSON object of at most 8192 bytes, without a byte order mark or repeated member names, because JSON parsers disagree on which repeated value wins.
- **Sequences.** `sequence` strictly increases per chain, vault, grant, and operator, so each grant has its own counter shared by all kinds. The backend stores the counter durably per grant, next to its audit log, so restarts and reporter key rotations continue from the last value. It reserves each sequence by committing the incremented counter to durable storage before it signs, so a crash after signing can leave a gap but never signs two different reports with one sequence. Delivery is bounded: the backend retries a signed request a few times, always by resending the identical bytes, never by re-signing. A report the indexer has not answered after those retries is dropped and recorded in the audit log. Its sequence is never reused, so the dropped report leaves a gap that verifiers can see. Gaps are allowed and do not by themselves fail verification.
- **Kinds.** `decision`, `hold`, and `execution-context`, signed as the EIP-712 `string` `kind`. Each has a versioned payload schema. An `execution-context` report is non-authoritative: it must name a transaction hash, and the indexer and UI show it only next to the matching on-chain `Executed` event, from that transaction, with the report's vault, grant, and operator. Its `decisionSequence` is advisory and is not cross-checked at ingest. Verifiers may link it to the decision report with that sequence for the same chain, vault, grant, and operator, but executed amounts come only from the chain event, and a missing or mismatched decision report must not change how the execution is shown.
- **Indexer checks.** The indexer stores a report only if all of these hold:
  - the report signature recovers to `reporter`;
  - the stored highest-nonce authorization for the report's chain, vault, grant, and operator names the report's `reporter`, not the zero address. Its signature recovers to `operator` over the `ReporterAuthorization` rebuilt from the report's chain, vault, grant, operator, and reporter, and the report's `issuedAt` is not after the authorization's `expiresAt`;
  - `getGrant(grantId).operator` equals `operator` on-chain;
  - the grant was not revoked before `issuedAt`. Revocation sets a flag and leaves `operator` unchanged, so reports issued before the `GrantRevoked` block time stay as history, and later ones are rejected;
  - `issuedAt` is within five minutes of the indexer's clock;
  - `sequence` is greater than the last stored sequence for that chain, vault, grant, and operator, and `issuedAt` is not before that stored report's `issuedAt`, the same order the browser checks. Either failure is `sequence-not-increasing`;
  - the payload bytes match `payloadHash`, fit the versioned schema for `kind`, and stay under the size limit.

  It also rate-limits ingest per reporter. Ingest responses carry only a status and a code from the response schemas. They never echo the request or a network address. An identical resubmission of a stored report is an idempotent `duplicate`, so the backend can retry after a lost response.
- **Reporting never affects trading.** The reporter runs after a tick's audit record is written and outside the trade path. Signing, ingest, and retries use bounded timeouts and a bounded queue. A failed, rejected, slow, or unreachable ingest is recorded in the audit log, without the indexer's address, and never delays, blocks, or changes a decision, simulation, submission, or hold.
- **Browser checks.** The indexer serves each report with its signature, the raw payload bytes, and the full `ReporterAuthorization` message and operator signature under which it accepted the report. It also serves each grant's current authorization, which can be a revocation, as the accepted authorization ingest request with its chain and signature. Before marking a report verified, the UI:
  - recomputes the payload hash;
  - verifies both signatures, rebuilding the authorization's domain from the report's chain and vault;
  - checks that the authorization names the report's vault, grant, operator, and reporter, and that the report's `issuedAt` is not after the authorization's `expiresAt`;
  - checks the operator and revocation time on-chain;
  - checks that sequences for each grant strictly increase with no duplicates, and that `issuedAt` follows the same order and is not in the future;
  - checks nonce monotonicity among the authorizations it is served for each grant: nonces never decrease as sequences increase, one nonce always maps to the same authorization, and no report's authorization nonce exceeds the grant's current authorization. A current authorization that revokes, or names another reporter, ends the old reporter's reports;
  - marks the newest report for a grant as stale, showing its age, when it is older than the Farmhand's expected reporting interval. The default is twice the tick interval, at least 15 minutes.

  A compromised indexer cannot forge or alter reports. It can withhold them or serve old ones, but the UI makes withheld or stale data visible instead of presenting it as current. The browser sees only the authorizations the indexer serves. A withheld authorization, such as a newer revocation, falls under the same limitation: the UI cannot detect it, but staleness still shows once the revoked reporter stops reporting.
- **Trust boundary.** "Verified" means the operator's authorized reporter signed the report. It does not mean the content is accurate. A compromised reporter or operator key can sign misleading reports, but it cannot move funds beyond its grants, because the vault enforces those on-chain. On-chain facts always override reports, and the UI labels reports as Farmhand claims.
- **Report content.** Payloads use a versioned schema with an explicit field allowlist and length limits. They must not contain RPC URLs, hostnames, IP addresses, file paths, API keys, private keys, or provider credentials. Policy checks are reported by name and outcome only, without their detail text. The only free text is a short summary or note, restricted to characters and word lengths that cannot form a URL, hostname, IP address, or path, or hold a key in one word. The provider `model` is a bounded identifier, such as `jev-1.15.0-rc1` or `typesafe/jev-1.14`, of at most 64 lowercase letters, digits, `.`, `-`, `_`, and `/`. It has no `:`, `@`, or whitespace, a `.` is always followed by a digit, and each `/`-separated segment contains a letter, so it cannot form a URL, host:port, dotted hostname, or IP address. The parameter file, the provider's answer, and the decision schema use the same model rule, so every model the farmhand accepts can be reported. The redactor, not the pattern, is what keeps secrets out. The backend passes every payload through the same redactor it uses for audit records, which removes the configured RPC URL and its embedded key parts and the provider API keys. It then validates the payload against the schema and does not sign one that fails. The indexer rejects payloads with fields outside the schema.

## Farmhands and interface

A Farmhand is a predefined strategy template with versioned JSON parameter definitions. The GUI renders inputs for tokens, sizing, limits, and other strategy-specific parameters. Keep the operating parameters distinct from the permissions the owner signs and the vault enforces.

Use a Pepe Farmer art direction inspired by the DeFi farming meme. Display vaults as fields and assigned Farmhands as characters in a farm-map overview. Use a detail panel for balances, permissions, assignment, activity, and revocation. Start with mockups, then create website artwork with ImageGen.

## Repository map

| Path | Responsibility |
| --- | --- |
| `contracts/` | Vault, permissions, typed on-chain adapters, and contract tests |
| `backend/` | Go orchestrator, provider integration, simulations, execution audit, and signed reports |
| `backend/cmd/indexer/`, `backend/internal/indexer/` | Chain indexer, signed-report ingest, and the read API for the web UI. It shares the backend module to import `internal/report` and the vault bindings |
| `apps/web/` | Vault setup, Farmhand assignment, permissions, and activity |
| `schemas/` | Versioned Farmhand parameter, provider decision, and signed report schemas, with report test vectors |
| `deploy/` | Chain configuration, deployment tooling, and deployment records |

## First demo acceptance

- Deploy a user-owned vault and approve the Stock Trader Farmhand with one bounded grant transaction.
- Execute a permitted Uniswap swap on Base and verify that proceeds arrive in the originating vault.
- Verify rejection of a changed recipient, an amount above the grant, an invalid minimum-output policy, and an otherwise valid swap after revocation.
- Deploy on Hedera testnet and verify the permission and revocation flow with test assets.

Open decisions include the demo token pair and market-data source and whether to support additional adapters during the hackathon.
