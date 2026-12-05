# Farmhand settings

A Farmhand's **settings** are the owner's routine for it: what to buy, the targets, the pace, and the notes. They are a typed JSON document, validated against `<farmhand>.v<schemaVersion>.schema.json`, and they travel inside the owner's hire transaction. They can only make the Farmhand do less than the on-chain permit (the vault's token settings and grants) allows, never more. The design and its rationale are in [design.md](../../design.md), under "Farmhand settings".

| Schema | Farmhand | Rulebook |
| --- | --- | --- |
| [trench-digger.v1.schema.json](trench-digger.v1.schema.json) | Trench Digger: buys one or more assets when the price dips by owner-set amounts, never sells. It replaces the earlier Steady Buyer. Still validated next to trench-digger.v2 so earlier settings transactions keep verifying. | `trench-digger-1.0.0` |
| [trench-digger.v2.schema.json](trench-digger.v2.schema.json) | Trench Digger 2: every trench-digger.v1 member with the same meaning, plus the optional `exit`. Absent or `{"mode":"hold"}` is v1's behaviour: buy dips until the budget is used, then hold. `{"mode":"takeProfit","upPct":5..500,"sellSharePct":25\|50\|100,"after":"stop"\|"repeat"}` sells part of an asset's position back to the stable once it is at least `upPct` percent above its cost basis; it needs a live sell grant per asset. | `trench-digger-2.0.0` |
| [balancer.v1.schema.json](balancer.v1.schema.json) | Balancer: target shares per asset plus the stable, a band, a step size | `band-1.1.0` |
| [weathervane.v1.schema.json](weathervane.v1.schema.json) | Weathervane 1.1, the basket accumulator: a basket with target and trim lines, comfort, decision model, news caution, execution, public notes. **Superseded** by weathervane.v2; still validated so earlier settings transactions keep verifying. | `weathervane-btc-1.1.0` |
| [weathervane.v2.schema.json](weathervane.v2.schema.json) | Weathervane 2, the trend rider: one asset, the moving average length, hysteresis, risk-on share, drift band, park line, `onPark`, `resumeNonce`, the fill cost alert line, the decision model mode and threshold, and the News Gate | `regime-switch-2.0.0` |
| [weathervane.v3.schema.json](weathervane.v3.schema.json) | The v2 trend rider with opt-in `exitBeforeExpiry: true` to move toward the stable in the selected sell permit’s final 24 hours. Omission preserves trend trading. New swaps stop in the last three minutes. | `regime-switch-2.0.0` |
| [stock-trader.v1.schema.json](stock-trader.v1.schema.json) | Stock Trader operating parameters. **Superseded** by the settings schemas above: it predates settings binding and carries the vault and grant IDs, which settings never do. Kept unchanged for the existing orchestrator. | — |

Every settings document carries `schemaVersion` (`"1"`, `"2"`, or `"3"` according to the schema), `farmhand`, `rulebook`, `chainId`, and `stable` (the token the Farmhand pays with). It never carries grant IDs, which come from the transaction's `GrantCreated` events, or the vault, which is the transaction's `to`. trench-digger.v1, trench-digger.v2, balancer.v1, weathervane.v2, and weathervane.v3 may also carry `maxSlippageBps`, an integer from 1 to 500: the most a trade's minimum output may sit below a fresh venue quote, in basis points. Absent means 50. It bounds every trade, and it is the only bound when the vault's price check is off for a traded token (design.md, "Price check optional"); the guarded Uniswap adapter's own per-vault setting replaces it for swaps through that adapter. Adding it changes the settings hash, so the default is best left absent. None of the settings schemas carries a provider model ID: the decision model is fixed by the rulebook. A later schema that adds one must use the shared model rule (see [../README.md](../README.md)).

Value conventions keep one spelling per meaning, so one meaning has one settings hash:

- Addresses are lowercase hex (`^0x[0-9a-f]{40}$`).
- Amounts are decimal strings in stable units, with no sign, exponent, leading zeros, or trailing fractional zeros (`"10"`, `"12.5"`; not `"10.0"` or `"1e1"`).
- Counts, days, hours, the Balancer and Weathervane percentages, and trench-digger.v2's `exit.upPct` and `exit.sellSharePct` are JSON integers. The Trench Digger's trigger percentages, `maxSourceGapPct`, and `deeperDipMultiplier`, and weathervane.v2's `hysteresisPct`, are JSON numbers; their canonical spelling is the JCS one (`7.5`, `2`, not `2.0`).
- `notes` (Weathervane only) is 1 to 280 Unicode code points, not UTF-16 units. It excludes C0 and C1 controls, DEL, soft hyphen, zero-width and bidirectional formatting characters, line and paragraph separators, the BOM, and interlinear annotation characters, and it does not start or end with a space. Notes are public on-chain and display-only: they never reach the decision model or a signed report.

## Fixtures

The fixtures under [../examples/farmhands/](../examples/farmhands/) are the single source for both the Go and the TypeScript validators. A document selects its schema by `farmhand` and `schemaVersion`; an unknown version is `schema-invalid` at `/schemaVersion`. For each schema `<farmhand>.v<n>`:

- `valid/*.json`: settings documents that pass the schema and every context-free rule.
- `invalid/*.json`: settings documents that fail the schema.
- `rules/*.json`: cross-field cases. Each settings document passes the schema. A case is:

  ```json
  {
    "description": "...",
    "settings": { "...": "a settings document" },
    "permit": { "...": "optional permit context, below" },
    "expect": [ { "code": "amount-above-cap", "path": "/amountPerBuy" } ]
  }
  ```

  `expect` is the complete, ordered list of rule issues; `[]` means the settings are valid. A validator must produce exactly this list.

`backend/internal/schemas` checks every fixture against the schema, and `backend/internal/settings` checks that the Go validator agrees with every fixture. The weathervane.v2 and weathervane.v3 fixtures are also run through the runner's own decoder (`backend/farmhands/weathervane`).

### Permit context

Rules that compare settings with the permit run only when a permit is given. The permit is what the caller read from the chain:

```json
{
  "chainId": 296,
  "now": 1798761600,
  "stableDecimals": 6,
  "grants": [
    {
      "grantId": "1", "adapter": "0x...", "in": "0x...", "out": "0x...",
      "maxAmountPerTrade": "10000000", "totalBudget": "200000000",
      "expiry": 1799971200, "revoked": false,
      "maxExecutionsPerWindow": 1, "windowSeconds": 21600
    }
  ],
  "tokens": [
    {
      "address": "0x...", "allowed": true, "oracleCheckDisabled": false, "feed": "0x...",
      "maxSpreadBps": 100, "maxStaleness": 90000,
      "feedUpdatedAt": 1798761000, "feedAnswer": "5000000000000"
    }
  ],
  "guardedAdapters": ["0x..."]
}
```

Amounts are raw token units as decimal strings. `stableDecimals` may be absent when the caller has not read the stable's decimals (the indexer does not); `amount-precision` and `amount-above-cap` are then skipped. The runner always supplies it.

`tokens` is optional. When present, it is the vault's setting for each token (`getToken`, or the latest `TokenSet`), and the token rules below run for the stable and every asset; a token missing from the list is not allowed. `feedUpdatedAt` and `feedAnswer` (the feed's `latestRoundData` at `now`) are optional together; without them only the token settings are checked. The indexer passes its token settings without feed readings, and the runner passes the live ones. A grant is **live** if it is not revoked and `expiry > now`. Addresses compare case-insensitively. `in` and `out` are the grant's input and output tokens (`tokenIn`, `tokenOut` on-chain). When several live grants cover the same `in → out` pair, the one with the highest `grantId` (compared as an integer) is used. The caller passes only the grants of the Farmhand's operator. `grants[].adapter` and `guardedAdapters` are optional and feed only `unbounded-price`. `guardedAdapters` lists the chain's guarded adapters whose `oracleRequired()` profile is false: they enforce a TWAP price bound on-chain and accept swaps with a token's price check off. A guarded adapter in its production profile refuses those swaps, so callers leave it out: the runner reads each profile on-chain, and the indexer takes it from its config. A missing adapter counts as a plain one, so the rule fails closed.

### Rule issues

Each issue is a `code` and a JSON Pointer `path` to the field that caused it. Issues are listed in this rule order, and within one rule in document order (basket index ascending). Context-free rules always run; permit rules run only with a permit. For the token rules, the stable (`/stable`) comes before the assets.

| Order | Code | Applies to | Meaning | Path |
| --- | --- | --- | --- | --- |
| 1 | `asset-is-stable` | all | An asset equals `stable`. | `/assets/i`, `/basket/i/asset`, or `/asset` |
| 2 | `basket-duplicate-asset` | all | An asset already appeared earlier in the list. | `/assets/i` or `/basket/i/asset` (the later one) |
| 3 | `trigger-duplicate` | trench-digger | A trigger has the same `kind` and `days` as an earlier one (`drop24hPct` has no `days`). The smaller percentage always fires first, so the other is dead. | `/triggers/i` (the later one) |
| 4 | `basket-sum` | balancer | The basket targets plus `stableTargetPct` are not 100. | `/basket` |
| 5 | `basket-target-total` | weathervane v1 | The basket targets sum to more than 90. | `/basket` |
| 6 | `trim-not-above-target` | weathervane v1 | `trimAbovePct` ≤ `targetPct`. | `/basket/i/trimAbovePct` |
| 7 | `band-outside-range` | balancer | `targetPct − bandPts < 1` or `targetPct + bandPts > 99`. | `/basket/i/targetPct` |
| 8 | `execution-unavailable` | weathervane v1 | `execution` is `orders`, which the deployed vault does not support. | `/execution` |
| 9 | `chain-mismatch` | all, permit | `chainId` differs from the permit's chain. | `/chainId` |
| 10 | `buy-not-granted` | all, permit | No live grant `stable → asset`. | `/assets/i`, `/basket/i/asset`, or `/asset` |
| 11 | `sell-not-granted` | balancer, weathervane (v1 and v2), trench-digger v2 with `exit.mode` `takeProfit`, permit | No live grant `asset → stable`. A Trench Digger that holds (v1, or v2 with `exit` absent or `hold`) never sells and needs none. | `/assets/i`, `/basket/i/asset`, or `/asset` |
| 12 | `amount-precision` | trench-digger, balancer, permit | `buySize` or `stepUsd` has more fractional digits than `stableDecimals`. Reported once. | `/buySize` or `/stepUsd` |
| 13 | `amount-above-cap` | trench-digger, balancer, permit | For each asset with a live buy grant, in order: the amount in raw units is above the grant's `maxAmountPerTrade` (`/buySize` or `/stepUsd`); then, for the Trench Digger with `deeperDipMultiplier` m, `floor(buySize_raw × m × m)` is above it (`/deeperDipMultiplier`). The multiplication is exact, using the decimal value of m's canonical spelling. Skipped when `amount-precision` failed. | see meaning |
| 14 | `max-buys-above-rate` | trench-digger, permit | For each asset with a live buy grant: `maxBuysPerDay` is above `maxExecutionsPerWindow × ceil(86400 / windowSeconds)`, the buys the grant's rate limit allows in a day. | `/maxBuysPerDay` |
| 15 | `token-not-allowed` | all, permit with `tokens` | The token is not whitelisted on the vault, or missing from `tokens`. Its other token rules are skipped. | `/stable`, `/assets/i`, `/basket/i/asset`, or `/asset` |
| 16 | `oracle-check-disabled` | all, permit with `tokens` | The vault's price check is on for the token but it has no feed, which the vault itself refuses. A token whose price check is off is accepted and none of rules 16 to 20 apply to it: they configure the on-chain check, and the runner bounds its trades by a venue quote less `maxSlippageBps` instead. | same |
| 17 | `spread-above-default` | all, permit with `tokens` | `maxSpreadBps` is above 100, the default. | same |
| 18 | `staleness-above-default` | all, permit with `tokens` | `maxStaleness` is 0 or above 90000 s, the 24 h heartbeat plus one hour. | same |
| 19 | `feed-stale` | all, permit with feed readings | `now − feedUpdatedAt` is above `maxStaleness`, or `feedUpdatedAt` is after `now`. | same |
| 20 | `feed-answer-invalid` | all, permit with feed readings | The feed's answer is zero or negative. | same |
| 21 | `unbounded-price` | all, permit with `tokens`, mainnet chains only | The stable or the asset has the price check off, and the asset's live buy grant, or its live sell grant when the Farmhand sells (as for `sell-not-granted`), goes through an adapter that is not in `guardedAdapters`. Then nothing on-chain bounds the fill price: the vault only requires a non-zero minimum, and the runner's quote bound is client-side. Reported once per asset. Mainnet means any `chainId` other than 296, 84532, and 31337; on those testnets the web app shows a plain warning instead. | the asset's path |

`maxBuysPerDay` and `cooldownHours` apply per asset, because each asset has its own buy grant and rate limit. Context-free rules do not check `cooldownHours` against `maxBuysPerDay`; the tighter of the two applies.

A document that fails the schema has the single code `schema-invalid`; the cross-field rules do not run on it.

## Binding: the FFS1 suffix

The settings travel as a suffix appended to the owner's transaction calldata, normally `vault.multicall(calls)`. Solidity's ABI decoder ignores trailing calldata, so the vault behaves exactly as without it.

```
suffix = "FFS1" (4 bytes, 0x46465331) || length (uint32, big-endian) || canonical JSON (length bytes)
settingsHash = keccak256(canonical JSON)
```

- The canonical JSON is the RFC 8785 (JCS) serialization of the settings document, at most **4096 bytes**. Decoders reject anything else byte for byte: they parse strictly, re-canonicalize, and compare.
- The suffix starts right after the call's canonical ABI encoding. Readers find it by decoding the call with the vault ABI, re-encoding the arguments, checking that the calldata begins with exactly that encoding, and taking the rest.

Decoders check in this order and stop at the first failure:

| Code | Condition |
| --- | --- |
| `calldata-malformed` | The selector is not a vault function, or the calldata does not start with the canonical ABI encoding of its own arguments. |
| `suffix-missing` | Nothing follows the ABI encoding. |
| `bad-magic` | The suffix is shorter than 4 bytes or does not start with `FFS1`. |
| `truncated` | The suffix is shorter than 8 bytes, or shorter than 8 + length. |
| `too-large` | length > 4096. Checked before the payload, so a huge length never allocates. |
| `trailing-bytes` | The suffix is longer than 8 + length. |
| `bad-json` | The payload is not one strict I-JSON value: invalid UTF-8, a lone surrogate escape, a syntax error, or nesting deeper than 32. Empty payloads are `bad-json`. |
| `duplicate-key` | An object repeats a member name. |
| `not-canonical` | The payload is valid JSON but differs from its JCS form, for example whitespace, key order, escapes, or number spelling. |

After decoding, the document is validated (`schema-invalid` or the rule codes above).

### Sender vectors

[sender-vectors.json](sender-vectors.json) holds the binding's sender cases: when a settings transaction's `from` counts as the vault owner, including Hedera long-zero senders resolved through the mirror node (rule in [design.md](../../design.md), "Hedera senders"). Each case gives the chain, `from`, `owner`, the mirror node's answer (or `null` when it must not be asked), and `owner`, `not-owner`, or `retry`. `backend/internal/settings` runs every case.

### Vectors

[costbasis-vectors.json](costbasis-vectors.json) holds the cost basis vectors for Trench Digger's take-profit exit (rule in [design.md](../../design.md), "Trench Digger exit"): fills with their exact raw amounts, prices, `upPct`, and `sellSharePct`, and the expected position, cost, realized result, USD values, `upBps`, whether the line is reached, and the sale; plus sell grant sizes and fill fingerprints. Every integer is a decimal string. `backend/farmhand/costbasis` runs every case; a TypeScript port must use big integers and reproduce every value, including the errors `oversell` and `price`.

[vectors.json](vectors.json) holds byte-exact vectors, including hostile inputs:

- `jcs`: input bytes (`inputHex`) and the canonical output or the error code (`bad-json`, `duplicate-key`).
- `settings`: every `valid/` fixture with its canonical JSON, `settingsHash`, and suffix.
- `suffix`: suffix bytes and the result of decoding then validating them without a permit: an `error` code, or `canonical`, `settingsHash`, and any rule `issues`.
- `calldata`: complete vault calldata (`multicall([setAdapter(...)])`, a direct `revoke`, and malformed calls), the length of the canonical call before the suffix, and the same result shape. `backend/internal/settings/vectorsgen` writes it; run it from `backend/`:

```sh
go run ./internal/settings/vectorsgen          # rewrite ../schemas/farmhands/vectors.json
go run ./internal/settings/vectorsgen -check   # fail if the file is out of date
```
