# Hiring a Farmhand: settings, baskets, validation and binding (spec v1, 2026-12-04)

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.
>
> **Partly superseded: the Base stock-token baskets belonged to Blue Chip, which was removed; hosted Farmhands are testnet-only.**

The owner wants a hire page that is intuitive. It must also expose more complexity: baskets of many tokens (for example the ~10 stock tokens on Base, ~5 on testnet), per-Farmhand settings such as Weathervane's, and proper collection and validation of settings, on both the front end and the back end. **Nothing is descoped. The target is to finish 2026-12-05.**

## 1. The model
A **hire** has two halves, signed together in **one owner transaction**:
1. **The permit, on-chain** (FrogVault v1, unchanged):
   - `setTokens` for every basket token plus the stable coin (feed, spread, max staleness);
   - `setAdapter`;
   - `grant` per asset, buy and sell (per-trade cap, budget, expiry, window, route hashes).

   This is the hard limit, enforced by the vault.
2. **The settings, off-chain behaviour:** a typed JSON document validated against `schemas/farmhands/<farmhand>.v1.schema.json`. It is the Farmhand's "Routine" (habit, not a limit). It can only make the Farmhand do less than the permit allows, never more.

## 2. Binding: the settings travel in the hire transaction
- The owner's hire transaction is `vault.multicall(calls)` with a **calldata suffix** appended: `"FFS1"` (4-byte magic) ‖ uint32 length ‖ the RFC 8785 (JCS) canonical JSON bytes of the settings. Solidity's ABI decoding ignores trailing calldata.
  - viem and wagmi support this with `dataSuffix`.
  - Go encodes and decodes the same bytes.
- `settingsHash` = `keccak256(canonical JSON)` is shown to the owner in the fine print, and journaled.
- **Proof of authorization:** the multicall always contains at least one `onlyOwner` call (the grants; or, for a settings-only update, `setAdapter(currentAdapter, true)`). A successful transaction therefore proves the owner sent those exact settings.
  - Readers must also check that the transaction's `to` is the vault and its status is 1.
  - The transaction emits `GrantCreated` or `AdapterSet`, so the indexer finds it from logs.
- **No new contract and no public settings endpoint.** Settings are fully on-chain and anyone can verify them.
  - **Trade-off: settings, including owner notes, are public on-chain.** The UI says so next to the notes field: "Visible on-chain. Don't include anything private."
- **Settings updates:** a new owner transaction with a new suffix, which becomes a new `settingsHash` and a new journal entry. The latest valid one for the vault and Farmhand wins.
- **Relay test (required, day 1):** check that Hedera's hashio relay and Base Sepolia preserve trailing calldata byte for byte. If one strips it, fall back to an `ownerExecute` call to a no-op target carrying the bytes. Decide on the test result.

## 3. Settings schemas (v1)
All carry `schemaVersion`, `farmhand`, `rulebook` and `chainId`. They never carry grant IDs: those are derived from the transaction's `GrantCreated` events. They never carry the vault: it is the transaction's `to`.

- **Steady Buyer:**
  - `asset`;
  - `amountPerBuy`, at most the per-trade cap;
  - `cadenceHours`, at least 6 and aligned to the window;
  - `stopAfter`, an optional count.
- **Balancer:**
  - `basket[{asset, targetPct}]`, summing to 100 with the stable;
  - `bandPts` (3–15, default 5);
  - `stepUsd`, at most the cap.
- **Weathervane:**
  - `basket[{asset, targetPct (5–60), trimAbovePct > targetPct (≤ 80)}]`. The total target is at most 90. BTC and ETH on Hedera; on Base, BTC, ETH and stocks.
  - `comfort`: careful, standard or busy. It maps to the size tiers and is never above the permit.
  - `notes`: at most 280 characters, sanitised, public.
  - `decisionModel`: on or rules-only. On means shadow until the evidence gate passes; the owner can't force Phase C.
  - `newsCaution`: standard or strict.
  - `execution`: swap, or orders (range orders, shown as "coming soon" until vault v2).
- **Bring your own:** the agent's playbook hash, from the BYO spec.
- **Validation rules:**
  - The same schemas drive Go (backend) and TypeScript (browser).
  - The TS validators are generated from the JSON schemas by a build-time codegen script. There is no runtime dependency.
  - Shared valid and invalid fixtures under `schemas/examples/farmhands/` must pass in both.

## 4. Validation layers
1. **Browser, at hire,** in this order: schema; then cross-field rules (sums, trim above target, sizes at most the caps); then chain facts.
   - **Chain facts checked per token:**
     - the feed exists and answered within its max staleness;
     - the spread is at most 100 bps, or more with explicit Advanced confirmation;
     - the token has no fee-on-transfer;
     - a route exists, plus a quote-vs-floor check (blocked pairs say so plainly);
     - the operator has gas;
     - the vault holds enough of the stable coin, as a warning only.
   - Then a simulation of the exact multicall, with the suffix.
2. **Indexer:** follows `GrantCreated` and `AdapterSet`, fetches the transaction input, decodes `FFS1`, validates against the schema, and stores it per vault and Farmhand. It serves `GET /v1/vaults/{v}/settings` (current plus history), including `settingsHash`, the transaction hash, the block, and "valid" or the error code.
3. **Runner:** before each tick, loads the current settings from the indexer and **re-verifies them against the chain itself**: it fetches the transaction, re-decodes, re-hashes and re-validates.
   - If anything mismatches, is missing or is invalid, it holds with `settings-unverified`.
   - The settings hash goes into `paramsHash` and every signed report.

## 5. Baskets: whitelisting many tokens at once
- **The token registry:** per chain, in config. Each entry has the symbol, kind, feed, default spread (100 bps), max staleness (feed heartbeat + 1 h), and route info.
  - **Base mainnet:** the ~10 tokenized stocks with live Chainlink feeds, plus WETH and cbBTC. Base mainnet isn't deployed yet, so these are shown as unavailable.
  - **Hedera testnet:** tUSDC, tWBTC, plus up to ~5 more test tokens, each with a real Chainlink testnet feed (check which feeds exist, e.g. ETH, HBAR, LINK). Deploy them as DemoTokens and fund the OracleSwapAdapter's inventory.
- **The hire builds one multicall:** `setTokens` for every basket token plus the stable, `setAdapter`, then for each asset a buy grant and a sell grant.
  - **Budget split:** a total budget is split across assets by target share. Per-asset numbers are visible and editable in Adjust.
  - **On-chain limits are per grant.** The UI shows the per-asset caps clearly and also states the combined maximum: "At most N trades every 6 hours across the basket, at most $X per trade."
- **Removing an asset later:** revoke its grants and optionally `setTokens(allowed=false)`.

## 6. The hire page: UX outline (Gemini owns the design)
1. **Pick a Farmhand.**
2. **Pick a market:** a basket of assets as seed packets you drop into the field. For each asset you see its live price, its feed's freshness, and a status: ready, blocked by the price check, or not deployed.
3. **Comfort level:** Careful, Standard or Busy.
4. **The one-sentence contract.** Above it, "Adjust" exposes every number: per-asset caps and budget, window, expiry, the Farmhand's settings, and notes.
5. **Read the fine print:**
   - the exact multicall;
   - the per-call decode;
   - the settings JSON and its hash;
   - the suffix bytes;
   - the simulation.
6. **Seal and sign.** Then the done scene, which lists every grant created, and "See your farm".

Every validation error is a plain sentence next to the field that caused it. The sign button stays disabled until everything validates and the simulation passes.

## 7. Work split, in parallel
- **Claude (backend, sub-agent):**
  - the schemas and fixtures;
  - Go canonical JSON, the suffix codec and validator;
  - the relay test on both testnets;
  - indexer settings indexing and the endpoint;
  - runner settings loading and verification;
  - Hedera test tokens (DemoTokens with real feeds), whitelisted in config, plus adapter inventory.
- **Codex (data layer):**
  - the TS codegen validators from the schemas, with parity fixtures;
  - canonical JSON plus keccak;
  - the multicall builder for baskets with `dataSuffix`;
  - the chain-fact checks;
  - simulation;
  - the token registry in config.
- **Gemini (UI):** the hire page redesign on top of Codex's hooks.
