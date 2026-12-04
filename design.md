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

- **Trench Digger (`trench-digger`, SDK).** On the default roster; see [Farmhand SDK](#farmhand-sdk).
- **Hopper, the Steady Buyer (`rules.dca`).** Now an example, not on the default roster; the SDK port is the schedule buyer. It buys a fixed amount on a fixed schedule until its budget is spent and never sells. It skips a buy only when the permit, the budget, its own records, prices, the stablecoin peg, the trade cost, gas, or adapter inventory look wrong. It uses no model and no news, and it has no drawdown stop, because stopping a buy-only strategy after a fall would only stop it buying when it is meant to. The owner's stop is revoking the permit. Only the testnet profile exists; mainnet waits for news integrity checks.
- **Weathervane (`weathervane`, SDK, rulebook `regime-switch-2.0.0`).** On the default roster; it replaces Weathervane 1.1, the almanac accumulator. It holds 60% of the field in one asset while the daily close is in a confirmed uptrend against its 50-day average, and 0% after the close falls more than 3% below it; inside the ±3% buffer the trend keeps its last state. It rebalances in capped steps inside the permit, buying and selling. See [Farmhand SDK](#farmhand-sdk).

A later release can ask independent providers to approve the same canonical action by quorum. Bind approvals to the chain, vault, action, limits, expiry, and nonce. Keep on-chain authorization and risk checks in place for quorum-approved actions.

### Execution safeguards

- **Routes are typed.** Each configured route states how its adapter reads it: a packed Uniswap v3 path, a 40-byte token pair for the demo oracle adapter, or a 160-byte Uniswap v4 pool key. The orchestrator validates the bytes strictly for the swap's tokens and offers only routes whose keccak256 hash the grant allows, so it never guesses an encoding or sends a route the vault would reject.
- **Fees match the chain.** Chains with a working fee market use EIP-1559 pricing. Relays without one, such as Hedera's, use a legacy gas price taken from the relay. In both modes a configured fee cap and a per-chain gas cap bound what one transaction can cost. When the chain needs more than either cap allows, the signer refuses instead of sending an underpriced or oversized transaction.
- **Preflights hold before simulation.** The orchestrator holds, with the failing check as the reason, when it cannot price gas within the cap, when the operator's balance would not cover several trades at the gas cap, or when an adapter that pays from its own inventory holds less than the trade's expected output. These are operational holds: they keep a Farmhand from wasting gas on a trade that cannot land, and the vault's on-chain checks still apply.
- **One signer per operator.** A signing process takes an exclusive per-operator lock and refuses to start when another process holds it, so two instances never race on nonces or share a rate-limit window. Dry runs never sign and take no lock.
- **Keys stay encrypted at rest.** The operator key can be an encrypted keystore with its password in a separate owner-only file, which fits a service manager's credential store. It is decrypted only in the orchestrator's memory, and neither the key nor the password reaches logs, audit records, reports, or the provider.
- **Market hours follow the asset.** Stock pairs keep the exchange session. Crypto pairs are configured as always open, so they are never held for being outside stock hours.

### Farmhand SDK

New Farmhands are written against a public SDK, `backend/farmhand/sdk`, and registered at compile time. The SDK splits a Farmhand into the part that decides and the part that acts, and gives strategy authors only the first.

- **What a strategy writes.** A strategy reads a snapshot and returns an intent: hold, buy, or sell the focus asset, with a size request. It also returns typed reasons: a code such as `no-dip` and typed fields such as a percentage, a price, or an amount, never free text. Each code has a plain-language journal template. A strategy declares the signal sources it reads, its settings schema, whether it may sell, and optional guards and a sizer.
- **What the snapshot holds.** The tick time, the chain and block, the vault's balances, the vault's oracle prices and token spreads, the buy and sell grants with their caps, budgets, expiry, and rate windows, the fetched signal readings with their freshness, the decoded settings, and the Farmhand's own trade book. Each strategy, guard, and sizer call receives its own copy.
- **Signal sources.** A source has a name and a fetch that returns a typed reading stamped with its source, the time the data describes, and its maximum age. The built-in sources read Coinbase Exchange's keyless public market data and Chainlink rounds over any RPC. They bound time and response size, parse strictly, retry transient failures with backoff, and keep URLs out of errors. New source roles are registered the same way strategies are.
- **The engine.** A pure evaluation, in the SDK so authors can test against it, applies a fixed order and the first stage that says no settles the tick: the input, the permit (live, unexpired, budget left, a trade left in the window), the vault's price feeds, the freshness of required signals, guards before the strategy, the strategy, checks on its intent, the sizer, the clamp, a minimum trade size, and guards after sizing.
- **What the runner keeps.** The runner turns an engine order into a decision through the same policy the Stock Trader uses. The policy re-reads the grant, the token settings, the rate limit, the route, and the balance on-chain, takes the smaller of the engine's amount and the grant's limits again, and sets the minimum output to the vault's oracle floor for that amount. Then come the preflights, the strict decision round trip, simulation, signing with the scoped operator key, the audit record, and signed reports.

**Invariants.** These hold for every SDK strategy, and tests cover each:

1. A strategy cannot set a minimum output, route, deadline, grant, or recipient. Its only outputs are an intent and typed reasons.
2. A trade's size never exceeds the request, the per-trade cap, the remaining budget, the vault balance, or any guard cap. A strategy that asks for more is clamped, or holds when its spec asks for all or nothing. The policy applies the same limits again from the chain.
3. Guards and sizers can only veto or lower a size.
4. The minimum output is always the vault's oracle floor for the exact amount.
5. A token with the vault's oracle check off or a spread above the recommended 100 bps, missing or stale required signals, unusable price feeds, and unusable grants hold before the strategy runs. Default-roster strategies can never be given a wider spread ceiling. A panic, a malformed reason, or an intent for another asset, a forbidden side, or a non-positive amount holds with a typed code.
6. Holds and trades are audited with the engine's outcome and journal line. Holds are reported with their code. Swap decisions from SDK strategies carry the provider name `rules` and the rulebook id; the v1 report schemas do not list `rules`, so those decision reports are skipped until the v2 schemas add it, while execution-context reports still go out.

**Trench Digger.** Trench Digger replaces Hopper on the default roster. It buys when the market dips by the amounts the owner sets and never sells: a 24-hour drop, a distance below the N-day high, or a distance below the N-day average, any one of which can fire. Optional size tiers ask for more on deeper dips, always clamped to the permit. A cooldown and a daily limit pace it. Its current price comes from Coinbase by default and is always cross-checked against the asset's Chainlink round; when the two differ by the owner's limit or more, it holds. Its history comes from Coinbase candles, and a trigger whose history is missing never fires. In a backtest on hourly BTC and ETH closes from 18 February 2025 to 4 December 2026, the default triggers bought at an average cost 12.3 percent below weekly DCA for BTC and 8.3 percent for ETH, at the same spend. Most of that came from spending more while prices fell: against the same buys moved to random hours within 15 days, the timing itself was worth 2.3 percent for BTC and 1.5 percent for ETH. It lost money whenever the market fell, like any buyer. The harness output, with every variant tried, is in [backend/farmhands/trenchdigger/backtest/RESULTS.md](backend/farmhands/trenchdigger/backtest/RESULTS.md).

**Weathervane.** The trend rider follows a published strategy and an independent verification, whose conditions it implements:

- *Daily closes.* The completed daily close is the close of the 23:00 UTC hourly bar, cross-checked against Coinbase's daily candle; more than 1% apart, it holds with `close-mismatch`. Coinbase served a bad BTC daily candle for 2026-11-13, a close 6% under the hourly one, and the replay held for that day. The still-forming day is never used.
- *Trend state.* The hysteresis state is rebuilt from the candles on every tick, so it survives restarts without storage. After any close outside the buffer the state depends only on the newest such close, so it does not depend on where the candle window starts.
- *Prompt execution.* A new trend is acted on from the first tick after 00:00 UTC. About half of ETH's historical edge came in the first six hours after the close.
- *Risk-off exits are protected.* Volatility storms, 24-hour spikes, the 24-hour and 48-hour buy pauses, the fill cost alert, and the News Gate hold buys and trims only. A full exit also skips the 12-hour opposite-direction cooldown, keeping the 1-hour spacing and the 6-hour window.
- *Parks and resume.* A large loss since approval, five direction changes in 30 days, fill costs while the book is down, realized losses on sells, or a high average fill gap parks Weathervane with a typed `parked` hold (or `parked-holding`, which warns that protective sells are stopped too) and a typed cause. The park latches: the runner restores it from the audit log. Any new owner-signed settings document is the resume: it clears the park and restarts the safeguards' baselines from that moment; `resumeNonce` lets the owner send one that changes nothing else. Re-applying the identical settings document is not a resume: it has the same `settingsHash`, and the runner restores the park and baselines recorded under that hash, so the park stays latched. Returning to any earlier document does the same. The resume UI must raise `resumeNonce` above every value used before, so the document and its hash are new. With `onPark: exit-to-cash`, a parked Weathervane first sells to 0% within the permit, then stops. The default, `hold`, stops at once. The verification found that the backtest depends on parks being resumed: without resumes BTC returned about +4% instead of +56%, so the app should alert the owner and offer a one-tap resume.
- *Fill cost alert.* A fill landing at or beyond the alert line below its Chainlink value, 40 bps on Base and 90 bps on the Hedera test market whose adapter charges a fixed 50, holds buys and trims for 24 hours from that fill, well inside the vault's 150 bps floor. A later normal fill, a full exit included, does not end the hold early.
- *Decision model.* The pinned `d1.3-ultra` model may only veto a buy, never a sell: in the Pulse Reader study it agreed with deterministic regime labels 95% of the time but vetoed 20 of 20 deterministic risk-off sells. It runs as the SDK's buy reviewer, after the pure strategy, so it can never start, enlarge, or hold back a sell. `decisionModel` is off by default. In shadow, every buy proposal is asked and the reading is only recorded. When on, a buy is skipped when the buy probability averaged over both option orders is below the owner's threshold, 55% by default, when an ask's top options tie exactly, when the orders disagree, or when the call fails. The model sees four typed facts, with no free text, prices, or headlines. Each failed or invalid call already skips the buy with `model-fallback`, so the spec's G7, a fail-safe hold after three failed calls in a row, would add only an operator alert, which is not implemented.
- *Not implemented: R28.* The spec's pre-trade quote cost check (35 bps on Base, 100 on Hedera) is a cost refinement, not a bound. Every fill is already bounded on-chain by the vault's oracle floor as `minAmountOut`, which the runner's simulation checks before signing, and measured fills feed the fill cost alert and the G8 park. The spec numbers no G4.
- *Expectations.* Over 2022 to 2026 the verification measured about +56% for BTC and +39% for ETH at 10 bps, with edge over a risk-matched constant exposure on a broad parameter plateau but only at the 89th percentile against placebos. The Go backtest reproduces it within a few points. Do not market it as beating buy-and-hold: that depends on where the window ends.

The card's risk line: "Weathervane follows the 50-day trend. It can lose money, it lags simply holding during strong rallies, choppy markets cause repeated small losses, and its past edge came from a few large trend moves that may not repeat."

**News Gate.** A shared, restrict-only guard that Weathervane and Trench Digger use, on by default with a `newsGate` setting. It holds new buys while the vault stable's Chainlink feed reads at or below $0.992, from 4 hours before to 4 hours after an FOMC statement or CPI release (a built-in official calendar through December 2027), and for 72 hours after a CEX hack of at least $25M on DefiLlama, a USDT hourly close at or below $0.995, or a broad GDELT news panic. Regulatory lawsuits are not shocks: in the study they overreacted and bounced. It never holds a sell and never starts or enlarges a trade. It fails closed for buys only: with the calendar, the hack list, or the USDT candles missing, buys hold with `news-unavailable`; GDELT is optional because it rate-limits. No headline reaches a decision or a report: sources keep only dates, amounts, categories, and prices. With `newsGate: off` the gate is not built and its sources are not fetched.

**Hopper as an example.** Hopper is ported onto the SDK as the schedule buyer, the smallest example Farmhand. It stays registered so builders can read and run it but is no longer on the default roster. The original `rules.dca` strategy is unchanged.

**Bring your own agent.** Owners can bring an outside agent. It works inside the same on-chain permits and reports through the same signed-report path, with a reporter key its operator authorizes. A Farmhand built on this SDK and linked into this runner gets the floor, simulation, audit log, and reports without writing them.

## Indexer and backend reporting

The web UI reads from an indexer, never from the backend. The backend never accepts inbound connections.

### Components

- **Backend orchestrator (private).** It runs on a host with no inbound ports. It makes only outbound connections: to its RPC, its decision provider, and the indexer ingest endpoints.
- **Indexer (public read API).** It follows the chain itself for every on-chain fact: `VaultCreated`, `TokenSet`, `AdapterSet`, `GrantCreated`, `GrantRateLimitSet`, `GrantRevoked`, `Executed`, `OwnerCallExecuted`, grant state, and the Farmhand settings carried by owner transactions (see [Farmhand settings](#farmhand-settings)). It also accepts signed Farmhand reports, which carry off-chain context: decisions, holds, policy results, and simulation outcomes. It serves the web UI. Token balances are deliberately deferred in the first indexer: it does not index or serve them, and the browser reads each vault's token balances directly from the chain through its own RPC.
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

### Farmhand settings

A hire has two halves that the owner signs in one transaction:

- **The permit** is on-chain and unchanged: `setTokens` for each basket token and the stable coin, `setAdapter`, and a buy grant and a sell grant per asset. The vault enforces it.
- **The settings** are the Farmhand's routine: a typed JSON document per Farmhand, validated against `schemas/farmhands/<farmhand>.v1.schema.json` (Trench Digger, Balancer, Weathervane). They can only make the Farmhand do less than the permit allows. They never carry grant IDs, which come from the transaction's `GrantCreated` events, or the vault, which is the transaction's target. The format, the rule codes, and the vectors are in [schemas/farmhands](schemas/farmhands/README.md). `stock-trader.v1` predates settings and is superseded.

**Binding.** The settings travel as a suffix on the owner's `vault.multicall(calls)` calldata: `"FFS1"`, a big-endian `uint32` length, then the RFC 8785 (JCS) canonical JSON, at most 4096 bytes. The ABI decoder ignores trailing calldata, so the vault behaves as without it. `settingsHash` is the keccak256 of the canonical JSON; the owner sees it in the fine print, and the runner will journal it once settings verification is wired (planned). Readers find the suffix right after the call's canonical ABI encoding and reject anything that is not exactly canonical, so two implementations cannot read one suffix differently. There is no new contract and no settings endpoint to write to: anyone can re-derive the settings from the chain. The trade-off is that settings, including the owner's notes, are public, and the UI says so next to the notes field.

**Authorization.** A settings transaction counts only if it succeeded, was sent to the vault itself, made the vault emit `GrantCreated` or `AdapterSet` (both owner-only), and was sent by the vault's owner. A hire always creates grants. A settings-only update is a multicall of `setAdapter(currentAdapter, true)`, which changes nothing on-chain but proves the owner sent it. Each update gets a new `settingsHash`, and the latest valid settings per vault and Farmhand win. Invalid ones stay visible in the history with their error code but never replace valid settings. The sender check means a vault owner must for now be an externally owned account: a vault owned by a Safe or another contract cannot bind settings, because its transactions are sent to the owner contract, and a runner holds for it. Supporting contract owners would need the owner contract's own authorization to be verified, and is a later change.

**Relay check.** On 2026-12-04 one settings-only update on each testnet came back over RPC byte for byte with its suffix: Hedera testnet through the Hashio relay (`0x39ed533cade0bae9c9f3f0aeea79a532e7f89dff2d7c80669f179498aa75a2c0`, 580 bytes, also matched by the Hedera mirror node) and Base Sepolia (`0x74bd372cf96b99ae76b44ce8555293b49790090c3b1d7db27d8e8b0faf0b2775`, 582 bytes). The fallback the spec allowed for a relay that strips trailing calldata, carrying the bytes in an `ownerExecute` call to a no-op target, is therefore not implemented. `backend/cmd/settings check-tx` repeats the check for any transaction.

**Validation layers.**

1. The browser validates at hire: the schema, then the cross-field rules (for example basket sums, trim lines above targets, and sizes within the per-trade caps), then chain facts per token (a fresh feed, a spread within the default, no fee-on-transfer, a route and quote, operator gas, and the vault's stable balance as a warning). It then simulates the exact multicall with the suffix. The Go and TypeScript validators share the schemas and the fixtures under `schemas/examples/farmhands/`.
2. The indexer follows `GrantCreated` and `AdapterSet`, fetches each transaction, checks the binding, decodes the suffix, and validates the settings against the schema, the rules, the vault's grants, and the vault's token settings (whitelisted, oracle-checked, default spread and feed age) as of that transaction. It stores every record and serves `GET /v1/vaults/{vault}/settings` with the current record per Farmhand and a paged history. Its status is advisory: it checks against every operator's grants because it does not know which operator runs the Farmhand, it does not read token decimals, so it leaves the amount-against-cap rules out, and it does not read feeds.
3. The runner re-verifies the settings against the chain with `settings.LoadAndVerify`, which is built and tested but **not yet wired into the Farmhand runner (planned)**. Once wired, it runs before every tick. It loads the current settings from the indexer, then re-fetches the transaction and receipt, checks the binding against the vault's current owner, re-decodes and re-hashes the suffix, and requires the indexer's bytes, hash, and block. It then re-validates against a permit read at one block: its own operator's grants (by the IDs the indexer lists, each read from the chain, so a wrong list can only make it hold), the caps in the stable's decimals, and every basket token's vault setting and feed. A default Farmhand trades only tokens that are whitelisted, oracle-checked, at or below the 100 bps default spread and the 25-hour default feed age, and whose feed answered a positive price within that age. Any mismatch, missing record, or failed check holds with `settings-unverified` and a typed reason; the runner never falls back to older settings. It also holds when the owner sent a later settings transaction for the same Farmhand that is invalid: the indexer keeps the older settings current, as the spec says, but the owner meant to change them. **Planned:** the verified `settingsHash` goes into `paramsHash` and every signed report, which needs a report schema change. A compromised indexer can withhold a newer update and serve older owner-signed settings, but it cannot serve settings the owner never signed, and the permit still bounds every trade.

### Baskets

A Farmhand can trade a basket of assets against one stable coin. Each chain has a token registry with each token's symbol, kind, Chainlink feed, default spread (100 bps), maximum feed age (the heartbeat plus one hour), and route information. The hire builds one multicall: `setTokens` for every basket token and the stable, `setAdapter`, then a buy grant and a sell grant per asset (only a buy grant for a Farmhand that never sells). The UI splits a total budget across assets by target share and shows the per-asset numbers. The vault's limits are per grant, so the UI also states the combined maximum across the basket. To remove an asset later, the owner revokes its grants and can set `allowed` to false for the token.

On Hedera testnet the basket uses owner-minted DemoTokens priced by real Chainlink feeds through the demo `OracleSwapAdapter`: tWBTC and tUSDC, plus tWETH, tHBAR, and tLINK. Those are all the volatile assets with Chainlink feeds on Hedera testnet. `deploy/chains.json` lists them, and [deploy/README.md](deploy/README.md) describes the deployment. Base mainnet baskets (tokenized stocks with live feeds, WETH, and cbBTC) are shown as unavailable until Base mainnet is deployed.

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
| `backend/farmhand/sdk/`, `backend/farmhands/`, `backend/examples/farmhand-template/` | The public Farmhand SDK and its signal sources, the SDK Farmhands (Trench Digger and the schedule buyer), and the template for new Farmhands |
| `backend/cmd/indexer/`, `backend/internal/indexer/` | Chain indexer, signed-report ingest, and the read API for the web UI. It shares the backend module to import `internal/report` and the vault bindings |
| `apps/web/` | Vault setup, Farmhand assignment, permissions, and activity |
| `schemas/` | Versioned Farmhand settings, provider decision, and signed report schemas, with shared fixtures and test vectors |
| `deploy/` | Chain configuration, deployment tooling, and deployment records |

## First demo acceptance

- Deploy a user-owned vault and approve the Stock Trader Farmhand with one bounded grant transaction.
- Execute a permitted Uniswap swap on Base and verify that proceeds arrive in the originating vault.
- Verify rejection of a changed recipient, an amount above the grant, an invalid minimum-output policy, and an otherwise valid swap after revocation.
- Deploy on Hedera testnet and verify the permission and revocation flow with test assets.

Open decisions include the demo token pair and market-data source and whether to support additional adapters during the hackathon.
