# Frog Farm: one buildable plan (hire, alive, money, bring your own agent)

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.
>
> **Partly superseded: the deadline moved to 2026-12-06, and hosting moved to a VPS behind Cloudflare Tunnel plus Cloudflare Pages; the CapRover and shared-agent-host plans here were dropped.**

Date: 2026-12-04 (night). Deadline: 2026-12-05. Integrator's plan over three scopes:

- `byo/SCOPE.md` (BYO)
- `ux-alive/PROPOSAL.md` (ALIVE)
- `vault-growth/PROPOSAL.md` (GROWTH)

It also draws on `demo-kit/UX-AUDIT.md` (AUDIT), `private/FARMHANDS-DECISION-MODEL-SPEC.md` (DMS) and `private/BYO-AGENT-SPEC.md` (BYOS).

**Repo baseline read:**

- `origin/main` at `45e71ba`, which already includes `feat/ui-game` (#33) and the fleet (#34, #35).
- PR #36 `origin/feat/trench-digger-exit` at `05a2e4d`.
- PR #37 `origin/fix/ux-audit-blockers` at `460be20`.
- `feat/td-exit-web`. It is **not pushed**: it exists only in the local worktree `a local agent worktree` (head `81c9013`, plus uncommitted TS validators and `farmhands/costbasis/costbasis.ts`).

**Live checks, read-only:**

- `https://indexer-hedera.frogfarm.xyz/v1/status` returns indexed block 43922302 with 5 vaults.
- Every house-operator grant returned by `/v1/operators/0x8959…/vaults?active=true` has `"currentAuthorization": null`.

**Nothing in this plan works without fixing that first.** No reporter is authorized for any hosted grant, so no signed report has reached the hosted indexer. A heartbeat, a timeline or a "first check" would be empty on the live site even with perfect code. PR `B0` below fixes this, and it is the first item on the critical path.

---

## 0. Decisions at a glance

| # | Decision | Replaces |
|---|---|---|
| D1 | **Report payload v2 now** (`hold.v2`, `decision.v2`, `execution-context.v2`), keeping the EIP-712 `kind` strings unchanged and choosing the schema by the payload's `schemaVersion`. The v1 `provider.name` minor extension is **not** built: v2 subsumes it. `guard.v1` waits for phase 2. | BYO's "v1 minor extension now, v2 Phase 2"; ALIVE's `guard.v1` in Tier 0 |
| D2 | **No free text in any report v2 or UI headline.** BYO check-ins are typed reason codes from a fixed vocabulary, or `x-…` custom codes shown in code style. The pairing `planNote` appears only inside "Read the fine print", labelled. | BYO's `summary` "Your agent says" bubble |
| D3 | **Cost basis is #36's `backend/farmhand/costbasis` plus `schemas/farmhands/costbasis-vectors.json` plus Codex's TS port.** No `backend/internal/ledger` and no `apps/web/src/lib/ledger.ts`. Vault-level money math (cashflows, holding comparison, value series) is new and lives in `backend/internal/indexer/money`, with new vectors in `schemas/money/vectors.json`. | GROWTH's `internal/ledger` extracted from `weathervane/book.go` |
| D4 | **Trench Digger v2 field names are #36's:** `exit {mode: hold\|takeProfit, upPct, sellSharePct, after: stop\|repeat}`. APIs echo `exit` verbatim. | ALIVE `ending/takeProfitPct/takeProfitSellPct/afterTakeProfit`; GROWTH `endingRule {mode:"take-profit", targetGainPct…}` |
| D5 | **One plan per vault, enforced at hire by atomic Replace:** `multicall(revoke(old), setTokens?, setAdapter?, grant(new))` with the FFS1 suffix, reusing `lib/grantReplacement.ts`. #37's block-and-stop path stays as the fallback when Replace cannot be built. | #37 block only; three scopes each specifying it again |
| D6 | **One status model:** the indexer computes `plan.state`, `plan.activity`, `plan.endReason` and `plan.liveness` as codes and numbers. The UI renders sentences from one catalog. No server-side prose (`headline: "Buying dips · $200 of $500 spent"` is removed). | GROWTH `vaultStatus.headline`, BYO status strings, ALIVE `state`, #37 labels |
| D7 | **Immediate first check = fleet hire watcher.** Every 5 s it runs `eth_getLogs` for `GrantCreated` with topic2 = house operator at the chain head. It does not wait for the indexer's 10 confirmations. Hedera indexer confirmations drop from 10 to 3. The owner-signed "Check now" waits for phase 2, with the reason in §2.5. | ALIVE "5 s fast-discovery via indexer" |
| D8 | **A signed hold every tick (5 min), on the plan's primary grant only,** with `coalesce {count, sinceAt}`. The activity feed collapses identical holds. | DMS "on change + 30 min"; ALIVE question 1 |
| D9 | **"What would make it act" is signed:** v2 `watch[]` holds up to 3 typed reasons that the strategy computes. The browser never derives trigger prices itself. | ALIVE's browser-derived ruler |
| D10 | **The BYO inbox ships tonight as fragment deep links** (`/agents/pair#…`, `/inbox#…`), needing no server state. Indexer-backed proposals (`POST /v1/byo/proposals`, `GET …/proposals`, header badge) come in wave 3 on 12-05, after the video. | BYO "proposals ingest Now" |
| D11 | **BYO reports and authorizations go to a separate public BYO ingest listener.** House ingest stays loopback. This needs owner approval (question 1). | BYO and BYOS agree |
| D12 | **Defaults, not advice:** Weathervane `onPark` is pre-selected as `hold`, the app's and schema's current default. Trench Digger is pre-selected as `exit: hold`. When take profit is switched on, its sub-defaults are +10, 50 and stop. The UI label is "Default", never "Recommended". | ALIVE question 2 (exit-to-cash) and question 3 |
| D13 | **The binary is `frogfarm-agent`**, with CLI and `mcp` stdio modes and no new Go module dependencies. BYOS's CLI name `frogfarm` is dropped. | BYOS `frogfarm` |

---

## 1. Critique

### 1.1 Conflicts and overlaps between the scopes

| Topic | BYO says | ALIVE says | GROWTH says | Code or spec says | Resolution |
|---|---|---|---|---|---|
| Report schema | "Full report payload v2 … **Phase 2**"; "Report v1 schema minor extension adding `external`, `rules`, `openrouter` … **Now**" | "Report Schema v2 (`hold.v2`, `decision.v2`, `guard.v1`)" in Tier 0 | Reads "latest signed `hold.v2`/`guard.v1`" for parked state | DMS §6: v2 with no free text; BYOS §5: v2 in phase 1 | D1. One schema change instead of two. `guard.v1` waits: parking already arrives as signed hold reasons (`parked`, `parked-holding`, `park-exit`) that Weathervane emits today. |
| Free text | `"Your agent says" … plain-English summary under 160 chars`; `submit_report … summary: "Live on Hedera testnet and checking BTC price floor"` | "Hard rule (zero free-form model prose)" | none | DMS §5: "v2 removes `summary` and `note`" | D2. BYO check-ins render from codes. |
| Cost basis | `/fills` "per-token average cost basis" | "shared Go cost-basis calculation" | "**one shared Go cost-basis package (`backend/internal/ledger`)** … extract `weathervane/book.go`" plus "`apps/web/src/lib/ledger.ts`" plus "`schemas/ledger/vectors.json`" | #36 ships `backend/farmhand/costbasis` (Compute, Evaluate, SellAmount, SellGrantSize, Fingerprint) and `costbasis-vectors.json`; Codex has the TS port in progress | D3. GROWTH's D2 (4 h) and D3 (3 h) are duplicates. They become the smaller `indexer/money` package (B4). |
| Trench Digger exit names | §6.3: take profit is "**Phase 2, ~6 h**" | `ending: "take-profit"`, `takeProfitPct`, `takeProfitSellPct`, `afterTakeProfit` | `endingRule.targetGainPct`, `mode: "take-profit"` | #36 `exit.mode: "takeProfit"`, `upPct`, `sellSharePct`, `after` | D4. BYO's "Phase 2" is stale: the feature is in #36. |
| One Farmhand per vault | "Replace `<current agent>` with your own agent" atomically | "revoking the old permissions inside the exact same `vault.multicall`" | "atomic Replace current plan" | #37 blocks a second hire and offers "Stop <Farmhand>" or "Use another vault": two transactions | D5. Replace is one signature and reuses `grantReplacement.ts`. |
| Indexer endpoints | `/fills`, `/proposals` | `/heartbeat`, `/activity` | `/cashflows`, `/summary`, `/history` | #36 ships `/fills` | One set (§2.7). `/cashflows` merges into `/activity` (kind `deposit`/`withdraw`) and `/summary.money.byToken`, so the UI makes one fewer round trip. Nothing is lost: every field moves. |
| Status vocabulary | `Running · 20.00 tUSDC ready`, `Quiet · no check-in for 45 min`, `Plan finished · vault cash used` | `waiting\|holding\|paused\|parked` | `lifecycleState: active\|finished-took-profit\|budget-used\|expired\|parked\|revoked\|adapter-off` with server-written `headline` | #37 "Waiting to start / Can't trade here / Stopped" | D6, with the state machine in §2.2. |
| Hold cadence | none | every 5 min | none | DMS: on change + 30 min | D8. Reports cost no gas, and the demo needs a visibly advancing "checked N min ago". |
| Act thresholds | none | browser computes "Visual Price Ruler" from settings + snapshot | none | Weathervane `trend` reason already signs `close`, `ma`, `dist`; Trench Digger `no-dip` signs `need`, `depth` | D9. `watch[]` is signed by the strategy, so rule 4 holds. |
| MCP versus CLI | local stdio MCP + CLI in one binary | none | none | BYOS rejected MCP-first (the remote MCP) | Owner direction wins: local stdio MCP and CLI in one binary, the same packages, outputs identical byte for byte (tested). BYOS's objections were to a **remote** MCP, and a local stdio one meets them. |
| Indexer hosting | Cloudflare Tunnel | none | none | BYOS: "indexer on CapRover"; memory: "no CapRover" | Cloudflare Tunnel plus VPS (systemd), per `DEPLOY.md` and the owner's hosting rule. |
| Skill distribution | Cloudflare Pages static plus a GitHub release URL | none | none | BYOS: GitHub immutable release plus plugin marketplace | Cloudflare Pages static for the skill and manifest now. The binary is built from source at a pinned commit until the owner answers question 2: a public GitHub release needs a public repo, which needs owner confirmation. |

### 1.2 Places that break the owner's rules, with the exact fix

**Rule 1: every Farmhand has a complete story, with no stranded states.**

- ALIVE mockup `living-dashboard.html` shows a Weathervane heartbeat **and** a "DIP-BUYING PLAN PATH · TRENCH DIGGER … Up 3.2% on tWBTC" card on one vault. That is two hosted Farmhands on one vault.
  - *Fix:* the dashboard renders exactly `summary.plan`. A Trench Digger take-profit card appears only when `plan.farmhand == "trench-digger"`.
- **"Extend the budget", as GROWTH specifies it** (`FrogVault.multicall([revoke, grant])`), strands the Farmhand. Since `4a7c204` ("Trade only on a Farmhand's own hire grants"), the fleet uses only grants created by a settings transaction. A revoke+grant without the FFS1 suffix creates grants the runner never trades, so the plan looks extended and silently stops.
  - *Fix:* every owner action that creates grants for a hosted Farmhand (Extend, Set a new end date, Replace) goes through `buildSignedHirePlan` and carries the FFS1 suffix with the current settings. PR C1 has a test for this.
- The live state is already stranded on vaults `0xc9ba…2e25` and `0x6fb2…045c`. Each has only grant #2 live, a **sell** grant tWBTC→tUSDC with budget 500 tUSDC. A Weathervane runner holding only a sell grant can sell into cash and then never buy.
  - *Fix:* the plan state machine (§2.2) reports `activity: "sell-only"`. The catalog line reads "Buying is stopped. Weathervane can still move your tWBTC to cash." The actions are "Stop Weathervane" and "Withdraw everything".
- BYO's ending row for Trench Digger, "stop and notify me … (Phase 2, ~6 h)", is stale and contradicts #36.
  - *Fix:* use the #36 endings.
- The Weathervane "Move back to cash on the final day" (`weathervane.v3`, ALIVE B5) is labelled "future". The Weathervane story is still complete without it: it ends at expiry holding a mix, with Withdraw and Extend offered. It is still built on 12-05 (PR B8), and the hire screen shows it only once it is live.

**Rule 2: next steps are money actions.**

- GROWTH's paused card: "**Keep running** · Sign a fresh OK (`resumeNonce + 1`)". *Fix:* the button reads "Let it trade again", and `resumeNonce` appears only in the fine print.
- BYOS: "**Fire** revokes every live grant". *Fix:* the label is "Stop your agent", as in the BYO scope.
- #37: "Use another vault" as a way out of the one-Farmhand block. *Fix:* the primary action becomes "Replace Weathervane with Trench Digger" (D5). "Use another vault" stays as a secondary link.
- ALIVE: "Pause buying" on Weathervane is a money action, but nothing says the sell grant stays live. *Fix:* add the sentence "Weathervane can still move your tWBTC to cash." The catalog owns it.

**Rule 4: every number is exact, and explanations are structured.**

- BYO wireframe A: `"Checked BTC price. Waiting for a 3% dip. Vault has 20 tUSDC ready."` and wireframe C: `"Used your remaining 10 tUSDC on a dip buy. Holding until you act."` These are agent prose in the main bubble.
  - *Fix:* render the codes `byo-waiting-signal` and `byo-cash-used` with typed fields. The agent's own words never appear outside the fine print.
- BYO pairing: `planNote` (≤ 280 chars) shown on the main plan card. *Fix:* move it into "Read the fine print", labelled "Written by your agent. Frog Farm did not check this."
- GROWTH `/summary` returns `"headline": "Buying dips · $200 of $500 spent"`, written by the server. *Fix:* return codes and numbers only (D6).
- ALIVE "first-minute" step 3, "First live market check started early", has no data source: nothing is signed or emitted when a check starts. *Fix:* the done screen has three honest steps (§2.5): sealed on-chain from the receipt; settings bound, which the browser checks against the suffix it built; first signed check, from the heartbeat.
- ALIVE latency, "**14s** p50 … Indexer follow + settings verify (`4–8s`)", ignores `confirmations: 10` in `config/indexer.hedera-testnet.json`, about 20 s on Hashio.
  - *Fix:* D7 plus confirmations 3. The honest target is p50 ≤ 30 s and p95 ≤ 60 s, with the fallback copy at 90 s, not 45 s.
- GROWTH `gasPaidByPlatformWei` takes `gasUsed × effectiveGasPrice` from receipts. On Hedera the charged fee is at least 80% of the **gas limit** (BYO scope §9.2), so this under-reports.
  - *Fix:* take Hedera gas from the mirror node's charged fee (PR B9). Until then, show no gas number rather than a wrong one.
- The Trench Digger take-profit bar risks mixing two sources:
  - The bar uses the **signed report's** `upNowPct`, `basis` and `value`, which is what the runner acted on, shown with "at 12:05".
  - The money tiles use the indexer's book at the latest cached round, shown with its own price time.
  - Both come from the same `costbasis` function, so equal inputs give equal outputs (vectors). They are labelled, never blended.

**Rule 6: no advice, no "safe", plain copy.** Exact strings to change:

| Source | Offending text | Fix |
|---|---|---|
| ALIVE `just-hired.html` | "Your $240.00 is safe in cash and your plan is live" | "Your 240.00 tUSDC is in cash. Your plan is live." |
| ALIVE `living-dashboard.html` | "Your $240.00 is waiting safely in tUSDC cash" | "240.00 tUSDC is waiting in cash" |
| ALIVE `living-dashboard.html` | "LIVE SAFETY CHECKS", "All guardrails clear", "Safety stop untouched" | "Checks before every trade", "Every check passed at 12:05", "Loss stop not reached" |
| ALIVE `hire-weathervane.html` | "Your money never leaves your vault." (false: a withdraw moves it, and trades swap it through the adapter) | "Only your wallet can withdraw." |
| ALIVE `hire-weathervane.html`, `hire-trench-digger.html` | "your coins stay safely in your vault", "hold your tWBTC safely in your vault" | "your coins stay in your vault until you withdraw" |
| ALIVE §2.2 fallback | "your money stays safe in your vault" | "Your permissions are live. Your money is in your vault. Waiting for the first signed check." |
| GROWTH `what-to-do-now.html` and §5a | "stay safely in your vault" (×4) | "stay in your vault" |
| GROWTH paused-state title | "Paused by safety stop" | "Paused at your loss stop" |
| GROWTH hero | green "Up $9.91 · +1.65%" pill | neutral colour (DMS §8b: "Up and down are words in neutral colours") |
| ALIVE presets | "**Standard** *(Default)*" | "Standard · Default", with no parentheses in UI |
| BYO §6.3 | "Holds the bought asset in your vault, ready whenever you want it." | "Your bought tWBTC stays in your vault until you withdraw." |
| App today, revoke result | "Grant #5 revoked … Your funds stay safe" | "Trench Digger stopped. No more trades can run. Your tokens are in your vault." |

PR Q1 adds `apps/web/src/lib/copyRules.test.ts`. It fails CI on any user-facing catalog or component string containing `safe`, `safely`, `(`, `)`, `—`, `–`, `APY`, `Recommended`, `guaranteed`, or a second `AI`. It extends `docs/content.test.ts`'s rules to the app and to `schemas/reports/catalog.json`.

**Rule 7: live testnet data only.**

- GROWTH's mockup banner says "Design mockup with illustrative Hedera testnet figures". That is fine as a mockup, but the agents must not port mockup numbers.
- The UI PRs' acceptance requires every screen to read hooks against the live indexer and RPC. There are no fixtures in `apps/web/src` outside `*.test.ts`.

**Rule 8: no new npm dependencies.**

- GROWTH's chart is a hand-rolled SVG. That is correct and must stay so: no chart library.
- BYO's minisign verification belongs in docs and the user's own terminal, not in the web app.
- PR acceptance for every TS PR: the `package.json` diff is empty.

**Rule 9: HBAR is scarce.**

- BYO §9.2 budgets about 2.6 to 3.9 HBAR net. That holds only if the test reuses Vault 1, as it plans.
- BYOS acceptance says "sends 10 HBAR" to the agent. *Fix:* 2.5 HBAR, with leftovers returned.
- No plan item may deploy a contract.

### 1.3 Over-built for tomorrow (kept, moved later, with a reason)

| Item | Where | Decision |
|---|---|---|
| `propose_settings`, `adapter.enable`, `gas.topup` proposal kinds, server proposal quotas and status matching, 4 risk tiers | BYO | Wave 3 (12-05). The video needs only `pair_and_grant`, `permit.change` and `permit.revoke`, which deep links can carry. |
| `return-gas`, a 4-platform reproducible release with minisign | BYO | Wave 3. The demo builds from source at a pinned commit, and publishing depends on owner question 2. |
| Six-state sprite choreography, browser Notification opt-in | ALIVE | Animations: 3 states tonight (checking, watching, trade), the rest in wave 3. Notifications: wave 3. |
| Pro-rata holding comparison that rescales on cross-token withdrawals | GROWTH | Kept in B4, because the formula is small and exact. The UI tile shows it only when `money.marketMoveUsdE6 != null`. |
| Four range chips with a 240-point grid | GROWTH | Tonight: `All` plus `7D`. `24H` and `30D` in wave 3. Same endpoint, so only UI chips are added later. |
| Multi-asset basket tabs | GROWTH P2 | Data model supports `assets[]` now. UI tabs in wave 3. |
| Vitest mutation test over every hire control | ALIVE C1 | Kept tonight. It is the only guard against signing-integrity defect 1 ("Silently ignored fields in `Advanced`"). |

### 1.4 Missing: UI elements no backend item feeds

| UI element (scope) | Data needed | Gap in all three scopes | Added in |
|---|---|---|---|
| Any heartbeat on the live site | authorized reporter for house grants | live `currentAuthorization: null` | **B0** |
| "Next US CPI in 4 days" (ALIVE dashboard) | the next News Gate event time | `newsgate` knows the calendar but no report carries it | B1b: `watch[]` code `watch-news` with a `time` field |
| "2 of 2 buy trades left in this 6-hour window" | per-grant window usage | not in any endpoint | B3: `plan.grants[].window` |
| "Started Nov 24" for a BYO plan | plan identity without a settings transaction | GROWTH keys plans on the settings transaction | B3: `planId` = pairing or hire tx hash; BYO plans keyed on operator plus grant tx |
| `nextCheckAt` for BYO agents | BYO cadence | not in BYO report fields | v2 field, required for every provider |
| A deposit row and "Net deposited" | ERC-20 transfers into the vault (FrogVault has **no** deposit event) | GROWTH found it; the web scan also tags swap outputs as `TokenReceived` | B4 plus C3 (remove the browser 50,000-block scan) |
| "Withdrawn" rows | `Withdrawn` event | `store/events.go` lacks it (event exists at `FrogVault.sol:123`) | B4 |
| A grant's Farmhand name | grant to plan mapping | AUDIT B1 asks for it; none specified for BYO | B3 |
| Trench Digger sell grant size at hire | `costbasis.SellGrantSize` in TS | td-exit-web must match | C0 parity on `costbasis-vectors.json`, plus a new `sellGrantSize` vector block |
| MCP `vault_status.farmhandState.statusCode` equals the web status | one source | BYO computes it inside the binary | D1a reads `/v1/vaults/{v}/summary.plan` |
| A "Can't trade on Base Sepolia" note on every screen | a chain-level note | #37 computes it in the web only | `summary.chainNote` from indexer config (B5) and #37's logic as a cross-check |
| Hire done screen: "settings verified" | settings binding | ALIVE polls `/settings` (lagging) | browser verifies its own built suffix against the receipt input (C1) |

### 1.5 Factual errors in the scopes

- GROWTH §6a says `farmhandRoster.ts` hardcodes "Weathervane". #37 already replaces this with `deriveVaultHostedFarmhand`. U-PRs build on #37.
- BYO §4.2 says decision.v1 is blocked for SDK Farmhands. That is true, and with D1 it is resolved by v2, not by a v1 patch.
- GROWTH cites `bd65476`/`c88f0a8`. Main is now `45e71ba` with `feat/ui-game` merged. All U-PRs branch from main after #37 merges.
- ALIVE says "Fleet 5-second fast-discovery … checking `GET /v1/operators/{op}/vaults?active=true`". That list lags the chain by `confirmations`; see D7.

---

## 2. One data model

### 2.1 Principles

1. **The chain is the source of every amount.** Signed reports are the source of every reason and of every "what would make it act" number. The indexer is the one read model that joins them, and it never writes prose.
2. **The browser re-verifies what it can:**
   - every report's EIP-712 signature (`verify.ts`, unchanged);
   - live balances and prices over RPC (`chainReads.ts`);
   - the plan book from `/fills`, recomputed with the TS costbasis port.
3. **One copy catalog.** Go journal templates are the single source, exported to `schemas/reports/catalog.json`. The web, the MCP binary and docs render from it. CI fails on a code without a template or a template that breaks the copy rules.
4. **Integers are decimal strings in JSON:** USD in E6, prices in E8, ratios in bps, times in unix seconds.

### 2.2 Plan identity and the state machine (indexer, `store/plan.go`)

**Plan:**

- One per vault, active or most recent.
- `planId` is the tx hash that created the plan's grants:
  - a hosted plan's verified settings tx, whose GrantCreated events give its grants;
  - a BYO plan's pairing/hire tx, meaning grants for a non-house operator with no settings suffix.
- A later hire tx for the same vault creates a new plan. The old one moves to `previousPlans[]` with `endReason: "replaced"`.
- House operators come from indexer config `houseOperators[]` (the same list the manifest publishes).

**State,** evaluated on every read from chain state plus the newest v2 report of the plan's primary grant:

```
finished   if every plan grant is revoked            → endReason "stopped"
           else if latest report reasonCode is finished-took-profit for every plan asset → "took-profit"
           else if every buy grant has spent ≥ totalBudget − minTrade and no sell grant is live → "budget-used"
           else if now ≥ max(expiry of plan grants)  → "ended-on-date"
parked     if latest report reasonCode ∈ {parked, parked-holding, park-exit}
starting   if no v2 report on a plan grant since the plan's block
running    otherwise; activity = report.state ∈ {waiting, holding, paused, buying, selling},
           or "sell-only" when every buy grant is revoked but a sell grant is live,
           or "no-cash" when the stable balance < the grant's per-trade minimum (BYO and Trench Digger)
```

`minTrade` is the SDK `CodeTooSmall` floor: $5, from the engine config exported to indexer config.

`liveness` comes from `nextCheckAt` of the newest report on any plan grant:

| Value | Condition |
|---|---|
| `first-check-pending` | `starting` |
| `live` | now ≤ nextCheckAt + 120 s |
| `late` | now ≤ nextCheckAt + 900 s |
| `quiet` | beyond that |

The TS data layer recomputes `liveness` client-side with the same rule and the shared vectors, so it stays correct between polls.

### 2.3 Signed report payload v2

The EIP-712 envelope, domains and `kind` strings are unchanged (`decision`, `hold`, `execution-context`). Ingest and browser pick the schema by `(kind, payload.schemaVersion)`. v1 reports stay valid and readable.

New files:

- `schemas/reports/payloads/hold.v2.schema.json`, `decision.v2.schema.json`, `execution-context.v2.schema.json`
- examples under `schemas/examples/reports/{hold,decision,execution-context}.v2/{valid,invalid}`
- v2 entries in `schemas/reports/vectors.json` (generator `schemas/reports/gen/main.go`, cast-checked)

**Shared types.** `reason` is `{code, fields[≤8]}` where:

- `code` matches `^(x-)?[a-z][a-z0-9]*(-[a-z0-9]+)*$`, at most 48 bytes. `x-` codes are allowed only when `provider.name == "external"`.
- `field` is `{key, kind, value, decimals?, symbol?}`, with `key` matching `^[a-zA-Z][a-zA-Z0-9]{0,23}$`.
- `kind` is one of `bps|count|seconds|time|price-e8|amount|symbol|name|prob`, mirroring `sdk.FieldKind`.
- For numeric kinds, `value` is a decimal string, negative allowed only for `bps` and `price-e8` deltas. For `symbol`, `value` matches `^[A-Za-z0-9.]{1,16}$`; for `name`, `^[a-z0-9-]{1,32}$`.
- `amount` needs `decimals` and `symbol`. There is no free text anywhere.

**`hold.v2`:**

```json
{
  "schemaVersion": "2",
  "strategy": {"name": "trench-digger", "version": "2.0.0", "rulebook": "trench-digger-2.0.0"},
  "provider": {"name": "rules"},
  "settingsHash": "0x5c1e…(32 bytes)",
  "dryRun": false,
  "state": "waiting",
  "reasonCode": "take-profit-waiting",
  "reasons": [
    {"code": "take-profit-waiting", "fields": [
      {"key": "asset", "kind": "symbol", "value": "tWBTC"},
      {"key": "upNowPct", "kind": "bps", "value": "348"},
      {"key": "targetPct", "kind": "bps", "value": "1000"},
      {"key": "share", "kind": "bps", "value": "5000"},
      {"key": "basis", "kind": "price-e8", "value": "15000000000"},
      {"key": "value", "kind": "price-e8", "value": "15522000000"}]},
    {"code": "no-dip", "fields": [
      {"key": "trigger", "kind": "name", "value": "drop-24h"},
      {"key": "need", "kind": "bps", "value": "300"},
      {"key": "depth", "kind": "bps", "value": "110"}]}
  ],
  "watch": [
    {"code": "watch-dip", "fields": [
      {"key": "trigger", "kind": "name", "value": "drop-24h"},
      {"key": "price", "kind": "price-e8", "value": "9029000000000"},
      {"key": "amount", "kind": "amount", "value": "50000000", "decimals": 6, "symbol": "tUSDC"}]},
    {"code": "watch-take-profit", "fields": [
      {"key": "value", "kind": "price-e8", "value": "16500000000"}]},
    {"code": "watch-news", "fields": [
      {"key": "event", "kind": "name", "value": "us-cpi"},
      {"key": "at", "kind": "time", "value": "1796745600"}]}
  ],
  "position": {"asset": "0x9a65dcb03d3e1fbf2d4608f35fb126d8d98171e1", "fills": "4", "fingerprint": "0x…"},
  "checkedAt": "1796388600",
  "nextCheckAt": "1796388900",
  "coalesce": {"count": "6", "sinceAt": "1796387100"},
  "checks": [{"name": "price-fresh", "ok": true}]
}
```

Field rules for `hold.v2`:

- `state` is one of `starting|waiting|holding|paused|parked|finished`.
- `provider.name` is one of `rules|openrouter|jev|mock|external`. `provider.model` is optional and validated by `modelid.Valid`.
- `reasons` holds 1 to 8 entries; `reasons[0].code == reasonCode`.
- `watch` holds 0 to 3 entries.
- `position` is optional, present for strategies with `VerifyBasis` (#36's `audit.Position`).
- `coalesce.count` counts consecutive ticks with the same `(reasonCode, state)` on this grant, including this one.
- Size: worst case about 3.1 KB. A CI test signs the largest legal payload and asserts ≤ 8192 bytes.

**`decision.v2`:**

- the v1 swap fields unchanged (`grantId`, `assetIn`, `assetOut`, `amountIn`, `minAmountOut`, `routeHash`, `routeSource`, `quotedAmountOut`, `deadline`, `expiresAt`, `simulation`);
- minus `summary`;
- plus `provider` (the v2 enum above), `settingsHash`, `state` (`buying|selling`), `reasons`, `watch`, `position`, `checkedAt`, `nextCheckAt`.

`provider.name: "rules"` makes SDK swap decisions reportable. Today they are dropped as `payload-invalid`, per `design.md` "Swap decisions from SDK strategies carry the provider name `rules` … not sent".

**`execution-context.v2`:** v1 minus `note`, plus `settingsHash`.

**BYO standard codes,** in `schemas/reports/catalog.json`, the same file as the Farmhand codes:

- `byo-waiting-signal {asset}`
- `byo-buy-signal {asset, price}`
- `byo-sell-signal {asset, price}`
- `byo-cash-used {stable, left}`
- `byo-budget-used {spent, budget}`
- `byo-window-full {resetsAt}`
- `byo-price-floor {asset}`
- `byo-goal-reached {asset}`
- `byo-practice {}`

`x-…` codes render as "Custom reason from your agent: `x-code`", with fields listed by key.

**Cadence (D8):**

- The fleet signs one `hold.v2` per tick on the plan's **primary grant**: the buy grant, or the sell grant for sell-only.
- It signs `decision.v2` and `execution-context.v2` on the traded grant.
- Duplicate holds on a paired sell grant stop.

### 2.4 SDK, audit and fleet journal changes

- `backend/farmhand/sdk/strategy.go`, `engine.go`: `sdk.Outcome` gains `Watch []Reason` (≤ 3, validated like reasons) and `State State`. `sdk.Spec` gains `States map[Code]State`; the engine maps the decisive code to a state, defaulting to `waiting`.
  - Weathervane declares `on-target→holding`, `buy-pause|flip-pause|fill-cost-high→paused`, and the park codes → `parked`.
  - Trench Digger declares `finished-took-profit→finished`, `cooldown|max-buys-today→paused` and the news codes → `paused`.
- Strategies fill `Watch`:
  - Weathervane: `watch-buy-line {price}` = MA × (1 + hysteresis) and `watch-cash-line {price}`, both computed in `regime.go` from the values it already has, plus `watch-close-at {at}`.
  - Trench Digger: `watch-dip {trigger, price, amount}` for the closest trigger, and `watch-take-profit {value}` = the basis × (100 + upPct) / 100 line from `costbasis.Evaluate`.
  - Both: `watch-news {event, at}` from `newsgate` when the next calendar event is within 7 days.
- `audit.SDKTick` carries `Outcome.Watch` and `Outcome.State`.
- `fleet.JournalEntry` (which #36 already extends with `Journal`, `Reasons`, `Position`, `Basis`) adds:
  - `Watch []sdk.Reason`;
  - `State string`;
  - `NextCheckAt int64`;
  - `Trigger string`: `tick` or `hire`. `hire` comes from the hire watcher (§2.5).
- `reporter/payload.go`: a new `summarizeSDK` builds v2 payloads from `rec.SDK` (`reasons`, `watch`, `state`, `position`) plus `settingsHash = rec.ParamsHash`, `checkedAt = rec.Time`, `nextCheckAt = rec.Time + interval`. The coalesce counter is kept in the unit's state directory. The v1 path is kept for the legacy `internal/farmhand` provider runner.

### 2.5 The immediate first check, and "Check now"

**Hire watcher** (`backend/internal/fleet/watch.go`, wired in `cmd/farmhand/fleet.go`):

- Every 5 s it runs `eth_getLogs({fromBlock: last+1, toBlock: latest, topics: [GrantCreated, null, operator]})` with no address filter. Each call covers about 2 blocks, well inside Hashio's 1000-block range.
- For each vault seen, it sends the vault on a channel to `Fleet.Run`. `Run` serves it with the existing `serveVault` between ticks. The Fleet is not safe for concurrent ticks, so serving stays on one goroutine.
- `serveVault` already re-verifies the owner-signed settings and the factory origin, so a spoofed log can only make it hold.
- `last` is persisted in the state directory.
- If `eth_getLogs` without an address fails on Hashio, it falls back to diffing `/v1/operators/{op}/vaults?active=true` grant IDs every 5 s.
- The first report needs an authorization first. `startReporter` already signs and submits one, and the reporter retries `unknown-vault` until the indexer catches up.

**Indexer:** `config/indexer.hedera-testnet.json` and the hosted copy change `confirmations` from 10 to 3. Hedera has deterministic finality; the margin covers Hashio node lag. `TestTestnetConfigs` is updated.

**Done screen, three steps:**

1. **On-chain:** the receipt plus `GrantCreated`.
2. **Your settings are bound to this transaction:** the browser decodes its own sent calldata suffix and compares `settingsHash`. This takes 0 s.
3. **First signed check:** `/heartbeat` has a v2 report on the plan with a matching `settingsHash`. It polls every 2 s for 90 s, then every 5 s.

Targets: p50 ≤ 30 s, p95 ≤ 60 s. The honest fallback copy appears at 90 s with a "Check again" button that re-polls.

**"Check now" is phase 2.** The reasons:

1. An owner-signed off-chain request breaks BYOS invariant 2 ("the owner never signs off-chain messages … any 'sign to link' is a red flag").
2. An unsigned public trigger lets anyone shift a Farmhand's trade timing within its 5-minute window, which needs its own review.
3. Once the hire watcher handles the first minute, no user waits more than one tick.

### 2.6 Indexer follower and store additions

- **`store/events.go`:** add `Withdrawn`.
- **`follow/transfers.go`:**
  - It follows ERC-20 `Transfer` for the configured chain tokens (`deploy/chains.json`) plus every token named in any vault's `TokenSet` or `GrantCreated`.
  - It runs two `eth_getLogs` per range, `topics [Transfer, null, vaults…]` and `[Transfer, vaults…]`, chunked at `addressesPerQuery`. If Hashio rejects OR-topic arrays, it falls back per vault.
  - Per `(vault, tx, token)` it records an external deposit or withdrawal after subtracting swap legs, exactly as GROWTH §6b.3 describes.
  - New records go in `indexer.log`: `cashflow` and `tokenMeta`.
- **`follow/rounds.go`:**
  - Instead of GROWTH's per-event binary search, a round walker caches **every** Chainlink round of each configured feed, walking back from `latestRoundData` to the factory start time, then forward every 5 min.
  - This is about 2,000 rounds for BTC/USD and fewer for the others, about 4,000 `eth_call`s once.
  - After that, every price-at-time lookup is local and deterministic. It serves cashflows, fills, history and live value.
  - New record: `round`.
- **Balances:** `balanceOf` for each vault token at the indexed head, cached per head block. A mismatch with the replayed cashflows and fills sets `pricing.partialReasons += "balance-replay-mismatch"`, so the display is never silently wrong.
- **Plan index** (`store/plan.go`): grants grouped by creating tx, the house-operator set, and the latest v2 report per grant with its parsed `state`, `reasonCode` and `nextCheckAt`. It is in memory and rebuilt on replay.

### 2.7 Endpoints and payloads (read API, `GET` only, `Cache-Control: no-cache`)

| Endpoint | Status | Polling |
|---|---|---|
| `/v1/vaults/{v}/heartbeat` | new (B3) | 2 s after hire, 5 s while visible; ETag, 304 |
| `/v1/vaults/{v}/activity?limit=30&cursor=` | new (B3) | 15 s, on visible |
| `/v1/vaults/{v}/summary` | new (B5) | 15 s; ETag on `(indexedBlock, latest report seq, newest round)` |
| `/v1/vaults/{v}/history?range=7d\|all\|24h\|30d` | new (B5) | on open |
| `/v1/vaults/{v}/fills?grants=…` | **exists in #36**, unchanged | on plan-tab open; MCP `activity` |
| `/v1/vaults/{v}/proposals?status=pending\|all` | new, wave 3 (D4) | 15 s |

**Heartbeat:**

```json
{
  "chainId": 296, "vault": "0xc27e…1272", "planId": "0x39ed…a2c0",
  "settingsHash": "0x5c1e…", "indexedBlock": 43922302,
  "liveness": {"status": "live", "lastCheckAt": "1796388600", "nextCheckAt": "1796388900"},
  "reports": [ { "…": "report-record.v1 object exactly as /grants/{id}/reports serves it, newest per plan grant" } ],
  "latestExecution": {"grantId": "7", "txHash": "0x…", "block": 43921990, "blockTime": "1796388000",
                      "tokenIn": "0x600d…", "tokenOut": "0x9a65…", "amountIn": "50000000", "amountOut": "97168", "minAmountOut": "96500"}
}
```

If there is no plan: `planId: null`, `reports: []`.

**Activity,** newest first. Items group by tx; holds coalesce by `(grant, reasonCode, state)` runs.

```json
{"items": [
  {"id": "checks:7:120-126", "kind": "checks", "from": "1796387100", "to": "1796388600", "count": "6",
   "grantId": "7", "reasonCode": "no-dip", "state": "waiting", "latest": {"…": "report-record.v1"}},
  {"id": "tx:0x7abf…", "kind": "trade", "time": "1796328132", "block": 43891195, "txHash": "0x7abf…", "grantId": "7",
   "side": "buy", "tokenIn": "0x600d…", "tokenOut": "0x9a65…", "amountIn": "50000000", "amountOut": "97168",
   "minAmountOut": "96500", "reports": [{"…": "decision record"}, {"…": "execution-context record"}]},
  {"id": "tx:0x39ed…", "kind": "hire", "time": "…", "txHash": "0x39ed…", "planId": "0x39ed…", "farmhand": "trench-digger",
   "replacedPlanId": null, "grants": ["7", "8"], "settingsHash": "0x5c1e…",
   "raw": [{"event": "TokenSet", "logIndex": 3, "args": {"…": "…"}}, {"event": "GrantCreated", "logIndex": 5, "args": {"…": "…"}}]},
  {"id": "tx:0x11aa…:12", "kind": "deposit", "time": "…", "txHash": "0x11aa…", "token": "0x600d…", "amountRaw": "500000000",
   "from": "0x53aa…", "source": "erc20-transfer"},
  {"id": "tx:…", "kind": "withdraw", "token": "…", "amountRaw": "…", "to": "…", "source": "vault-withdraw"},
  {"id": "tx:…", "kind": "stop", "planId": "…", "grants": ["7"], "partial": true},
  {"id": "tx:…", "kind": "settings-update", "planId": "…", "settingsHash": "…"},
  {"id": "tx:…", "kind": "owner-call", "target": "…", "selector": "0x…"}
], "nextCursor": "…"}
```

**Summary** (B5). This is GROWTH's shape with D3, D4 and D6 applied.

```json
{
  "chainId": 296, "testnet": true, "vault": "0xc27e…1272", "owner": "0x53aa…",
  "asOf": {"block": 43922302, "time": "1796388600"},
  "chainNote": null,
  "money": {
    "worthTodayUsdE6": "509910000", "totalDepositedUsdE6": "600000000", "totalWithdrawnUsdE6": "100000000",
    "netDepositedUsdE6": "500000000", "gainLossUsdE6": "9910000", "gainLossBps": "165",
    "holdDepositsNowUsdE6": "500000000", "marketMoveUsdE6": "0", "planTradesEffectUsdE6": "9910000",
    "byToken": [{"token": "0x600d…", "symbol": "tUSDC", "decimals": 6, "depositedRaw": "600000000",
                 "withdrawnRaw": "100000000", "balanceNowRaw": "300000000", "priceE8": "100000000",
                 "priceRoundId": "18446744073709552229", "priceUpdatedAt": "1796388200", "priceStatus": "fresh",
                 "worthTodayUsdE6": "300000000"}],
    "pricing": {"partial": false, "partialReasons": [], "oldestPriceAt": "1796388200"},
    "nativeExcluded": {"symbol": "HBAR", "balanceRaw": "0"}
  },
  "plan": {
    "planId": "0x39ed…a2c0", "kind": "hosted", "farmhand": "trench-digger",
    "operator": "0x8959…d05b",
    "settings": {"schema": "trench-digger.v2", "hash": "0x5c1e…",
                 "exit": {"mode": "takeProfit", "upPct": 10, "sellSharePct": 50, "after": "stop"}},
    "hiredAt": {"block": 43905462, "time": "1796357293"},
    "state": "running", "activity": "waiting", "endReason": null, "endsAt": "1798949268",
    "liveness": {"status": "live", "lastCheckAt": "1796388600", "nextCheckAt": "1796388900"},
    "latest": {"grantId": "7", "sequence": "126", "reasonCode": "take-profit-waiting"},
    "grants": [{"grantId": "7", "role": "buy", "tokenIn": "0x600d…", "tokenOut": "0x9a65…",
                "maxAmountPerTradeRaw": "50000000", "totalBudgetRaw": "200000000", "spentRaw": "150000000",
                "expiry": "1798949268", "revoked": false,
                "window": {"max": 2, "seconds": 21600, "usedNow": 0, "resetsAt": null}}],
    "assets": [{
      "asset": {"address": "0x9a65…", "symbol": "tWBTC", "decimals": 8},
      "stable": {"address": "0x600d…", "symbol": "tUSDC", "decimals": 6},
      "book": {"fills": 3, "fingerprint": "0x…", "units": "293000", "cost": "150000000", "bought": "293000",
               "sold": "0", "realized": "0", "avgCostE8": "5119453924914", "basisE8": "15000000000",
               "valueE8": "15522000000", "upBps": "348", "resultSinceHireUsdE6": "5220000",
               "vaultHoldsRaw": "293000", "oversell": false},
      "takeProfit": {"upPct": 10, "targetBps": "1000", "reached": false, "sellAmountRaw": "146500", "finished": false},
      "price": {"assetE8": "5297610000000", "stableE8": "100000000", "roundId": "18446744073709562434", "updatedAt": "1796388461"}
    }]
  },
  "previousPlans": [{"planId": "0x…", "farmhand": "weathervane", "hiredAt": "…", "endedAt": "…",
                     "endReason": "replaced", "resultSinceHireUsdE6": "-1450000"}],
  "overlap": null
}
```

Notes on the summary:

- `book` comes from `costbasis.Compute` and `costbasis.Evaluate` over the plan grants' `/fills`.
- `resultSinceHireUsdE6` = Σ stable received − Σ stable paid + (Σ asset bought − Σ asset sold) × price now. That is DMS §8b's definition. It is correct even when Weathervane sells tokens it did not buy, in which case `oversell: true` and the avg-cost fields are `null`.
- `overlap` is non-null only on legacy stacked vaults. It lists every live operator and plan, and the UI offers "Stop the older plan".

**History** (B5): GROWTH's payload, with `points[]` and `markers[]`, unchanged except:

- `markers[].label` and `detail` are removed;
- markers carry `kind`, amounts, token, `roundId`, `priceE8` and `txHash`;
- the UI renders the words.

**BYO ingest** (D2), a third listener `byoIngest` (`127.0.0.1:8785` → tunnel `ingest-hedera.<domain>`):

- Routes are `POST /v1/byo/authorizations` and `POST /v1/byo/reports`, using the existing `authorization-request.v1` and `report-request.v1` bodies.
- The check order is BYO §3.5:
  1. 16 KiB cap
  2. global bucket
  3. decode + chainId
  4. **follower-DB gate with zero RPC**: known vault, and the operator has a live grant
  5. signature
  6. per-signer limit
  7. schema
  8. `getGrant`
  9. fsync append
- House operators are refused on this listener.
- `POST /v1/byo/proposals` comes in wave 3 (D4).

### 2.8 TypeScript side (Codex), with no new dependencies

- `lib/reports/payload.ts`: v2 validators that mirror the JSON schemas, plus vector tests.
- `lib/reports/catalog.ts`: renders reasons from `schemas/reports/catalog.json` with `sdk.FormatField` semantics (bps → "3.48%", price-e8 → "$52,976.10", amount → "0.00293 tWBTC", time → "12:10 UTC").
- `lib/indexer/*`: strict parsers and hooks for heartbeat, activity, summary, history and fills.
- `farmhands/costbasis/costbasis.ts`: the td-exit-web port.
- `lib/money/actions.ts`: `planActions(summary)` returns action codes. `lib/money/builders.ts` builds the calldata for each.

### 2.9 Shared vectors, where Go and TS must agree

| File | Go side | TS side |
|---|---|---|
| `schemas/farmhands/costbasis-vectors.json` (#36), plus a new `sellGrantSize` block | `farmhand/costbasis` | `farmhands/costbasis/costbasis.ts` |
| `schemas/reports/vectors.json`, plus v2 hold, decision and execution-context, with BYO `external` and an `x-` code | `internal/report`, ingest | `lib/reports/verify.ts`, `payload.ts` |
| `schemas/reports/catalog.json` (generated, `-check` in CI) plus `schemas/reports/render-vectors.json` (reason → exact sentence) | `cmd/catalog` export; template tests | `catalog.ts` |
| `schemas/indexer/plan-state-vectors.json` (grants, reports, now → state, activity, endReason, liveness) | `store/plan.go` | `lib/indexer/liveness.ts`, `planActions` |
| `schemas/money/vectors.json` (cashflows with swap-leg subtraction, holding comparison with cross-token withdrawal, partial pricing, oversell-safe result) | `indexer/money` | `lib/money/verify.ts` (wave 3 re-verify) |
| `schemas/byo/vectors.json` (AgentPairing, AgentProposal EIP-712, fingerprint words from `schemas/byo/wordlist.json`, `stateHash`) plus `cast-check.sh` | `internal/byo` | `lib/byo/*` |
| `schemas/farmhands/vectors.json`: hire plan builder cases (Replace, Extend, Trench Digger takeProfit adds a sell grant, whole-token caps) | `settings` verifier accepts the built tx | `lib/hireSettings.ts` |

---

## 3. PR breakdown

**Owners:**

- **CL** = Claude backend agents: Go, indexer, reporter, schemas, `frogfarm-agent`, skill files.
- **CX** = Codex: the TS data layer.
- **GM** = Gemini UI: all screens and copy.
- **O** = owner.

**Video** marks PRs needed for the demo video (hire → alive → money and results → BYO agent).

Hours are agent hours.

### Wave 0, T+0 to T+2 h (unblocks everything)

| PR | Title and scope | Owner | Deps | h | Acceptance | Video |
|---|---|---|---|---|---|---|
| **B0** | **Hosted reporting live.** Run the fleet with `Reporting` configured (reporter key separate from the operator key, systemd on the VPS so it reaches loopback ingest, per DEPLOY.md option B). Ops plus a doc line in `DEPLOY.md`. | CL (+O for the reporter keystore if missing) | none | 1.5 | `/v1/operators/0x8959…/vaults?active=true` shows a non-null `currentAuthorization` on every live house grant; `/grants/{id}/reports` returns a `hold` within 10 min. | **Video** |
| **M36** | Merge #36 after review: Trench Digger exit, costbasis, `/fills`, reconciliation. | CL review | none | 0.5 | `go test ./...` green; costbasis vectors pass. | **Video** |
| **M37** | Merge #37: audit blockers. | CL review, GM fixes | none | 0.5 | `vitest`, `tsc`, `next build` green. | **Video** |
| **C0** | Finish and push `feat/td-exit-web`: `generate-hire-validators.mjs` for `trench-digger.v2`, `costbasis.ts` port, conditional sell grant via `sellGrantSize`. Files: `apps/web/scripts/generate-hire-validators.mjs`, `farmhands/settings/{generated,schemaRules,validation,basket}.ts`, `farmhands/costbasis/*`. | CX | M36 | 2 | `costbasis.test.ts` reproduces every case in `costbasis-vectors.json`, plus a new `sellGrantSize` block that Go also tests; `--check` clean; empty `package.json` diff. | **Video** |
| **S0** | **Contract freeze:** v2 payload schemas plus examples; `schemas/indexer/{heartbeat,activity,summary,history}.v1.schema.json`; `catalog.json` format; empty vector files with case lists for plan-state and money; `schemas/byo/` EIP-712 types. Docs only, no code. | CL | none | 1.5 | Schemas compile; examples validate in `backend/internal/schemas` tests; CX and GM sign off on field names within the hour. | **Video** |

### Wave 1, T+2 to T+8 h (all parallel; disjoint files)

| PR | Title and scope | Owner | Deps | h | Acceptance | Video |
|---|---|---|---|---|---|---|
| **B1a** | Report v2 in Go: `internal/report/payloadschema.go` (v2 checkers, provider enum), `indexer/ingest/payloads.go` dispatch by `(kind, schemaVersion)`, embedded copies, `schemas/reports/gen` v2 vectors, cast-check. | CL | S0 | 3 | v1 and v2 vectors verify in Go and cast; a v2 hold with `x-` code and provider `rules` is rejected; a payload-size CI test signs the max legal payload ≤ 8192 B. | **Video** |
| **B1b** | Strategies and reporter emit v2: `farmhand/sdk` (`Outcome.Watch`, `State`, `Spec.States`), `farmhands/weathervane/{weathervane,regime}.go`, `farmhands/trenchdigger/trenchdigger.go`, `internal/audit/sdk.go`, `internal/reporter/payload.go` (`summarizeSDK`, coalesce state), `fleet/report.go` (primary-grant holds only), `fleet.JournalEntry` fields, `cmd/catalog` export plus generated `schemas/reports/catalog.json`. | CL | S0, M36 | 4 | Unit tests: a Weathervane trend-off tick yields `state: waiting`, `reasons[0].code: in-cash`, `watch-buy-line` with a price equal to `ma×1.03` from the same tick; a Trench Digger takeProfit tick yields `take-profit-waiting` fields equal to `costbasis.Evaluate`; paired grants produce one hold per tick; the catalog `-check` passes; the copy linter passes on every template. | **Video** |
| **B2** | Hire watcher plus confirmations: `internal/fleet/watch.go`, `fleet.go` Run select, `cmd/farmhand/fleet.go` flag `--hire-watch=5s`, both Hedera indexer configs `confirmations: 3`, `TestTestnetConfigs`. | CL | none | 3 | A fakechain test: a `GrantCreated` log for the operator causes `serveVault` within one poll and a journal entry `trigger: hire`; an address-less `getLogs` failure falls back to the indexer diff; never two concurrent `serveVault` for one vault. | **Video** |
| **B3** | Indexer plan, heartbeat and activity: `store/plan.go` (plan index, state machine, liveness), `store/activity.go` (tx grouping, hold coalescing), `api/api.go` routes `/heartbeat`, `/activity`, ETag; `houseOperators` config; `schemas/indexer/plan-state-vectors.json` filled. | CL | S0, B1a (parses v2) | 4 | `plan-state-vectors.json` all pass; the hire tx of a replaced plan yields `replacedPlanId`; 6 identical holds produce one `checks` item with `count: 6`; heartbeat p95 < 40 ms on a store with 10k reports; 304 on an unchanged ETag. | **Video** |
| **B4** | Indexer money data: `Withdrawn`, `follow/transfers.go`, `follow/rounds.go` (round walker), `store/money.go`, `internal/indexer/money` (pure math), records `cashflow`, `tokenMeta`, `round`; `schemas/money/vectors.json` filled. | CL | S0 | 5 | Money vectors pass; on a fork of the live log, the replay of vault `0xc27e…1272` matches `balanceOf` per token; a swap output is never a deposit; restart replays to identical state; the round walk is bounded at 5k calls with progress logs. | **Video** |
| **C1** | Signed hire plan and money-action builders: `lib/hireSettings.ts` (`buildSignedHirePlan` with presets, whole-token caps, the exit, Replace prepending `revoke`), `lib/money/builders.ts` (Stop buying, Stop plan, Extend, Set a new end date, Let it trade again via `resumeNonce`, Withdraw everything as a list of withdraws), `farmhands/settings/basket.ts` (stop forwarding unsigned Advanced fields), mutation test `hireSettings.mutation.test.ts`. | CX | C0, M37 | 4 | Every hire control changes `transaction.data` or `settingsHash` (mutation test); Extend and Replace carry FFS1 and the Go settings verifier accepts them (shared vectors); Trench Digger `hold` builds zero sell grants and `takeProfit` builds one of `sellGrantSize`; caps are whole tokens. | **Video** |
| **C2** | Reports v2 TS: `lib/reports/payload.ts`, `verify.ts` (v2 plus `settingsHash` match), `catalog.ts`, `render-vectors.json` parity, `lib/indexer/liveness.ts`. | CX | S0, B1b (catalog file) | 3 | All v2 report vectors verify; every `render-vectors` case renders byte-equal; plan-state liveness vectors pass. | **Video** |
| **D1a** | `frogfarm-agent` core and MCP: `backend/cmd/frogfarm-agent`, `backend/internal/mcp` (stdio JSON-RPC 2.0: initialize, tools/list, tools/call, ping), `internal/agent/manifest.go`, the `frogfarm.mcp.data.v1` envelope, `--practice` and `--testnet-only` defaults, key loading via `config/operatorkey.go` from env only, read tools `vault_status` (reads `/summary`), `grant_limits`, `quote_within_grant`, `simulate_trade`, `activity` (reads `/fills` plus reports). | CL | S0 | 4 | `tools/list` returns exactly the 11 tool names and no owner or raw-sign tools; `--chain 8453` exits non-zero; CLI and MCP output byte-equal for every read tool (golden test); `additionalProperties:false` rejects a `privateKey` arg; no new `go.mod` requires. | **Video** |
| **D1b** | `frogfarm-agent` actions: `internal/agent/{trade,report,pair}.go`. `execute_trade` (clamp to `min(req, cap, budget left, vault balance)`, `priceFloor` as minOut, `eth_call` first, oplock, 2-revert breaker, gas limit 320,000, legacy price, no trades in the last 10 min); `authorize_reporter`; `sign_report` and `submit_report` (v2, `provider: external`); `propose_permission` (`pair_and_grant`, `permit.change`, `permit.revoke` → fragment links, 4-word fingerprint). | CL | S0, D3 | 4 | Over-cap amounts are clamped and simulation proves `AmountAboveTradeLimit` for an unclamped raw call; practice mode never broadcasts (a test RPC counts `eth_sendRawTransaction` = 0); a revoked grant holds at simulation; pairing bundles verify against `schemas/byo/vectors.json`. | **Video** |
| **D2** | BYO ingest listener: `cmd/indexer/main.go`, `internal/indexer/config` (`byoIngest`), `internal/indexer/ingest/byo.go` (check order §2.7), tunnel ingress doc in `DEPLOY.md`. | CL | B1a; **O question 1** | 3 | A stranger's request returns 403 with 0 RPC calls (counted); a house operator is refused; quotas hold; house ingest stays loopback (config test); the public hostname is live only after the owner says yes. | **Video** |
| **D3** | BYO schemas and skill: `schemas/byo/{eip712-byo.json,wordlist.json,vectors.json,cast-check.sh}`, `proposal.{permit.grant,permit.change,permit.revoke}.v1.schema.json`; `apps/web/public/agents/v1/0.1.0/{SKILL.md,AGENTS.md,references/*,assets/*}`, `public/llms.txt`, `public/_headers`; `scripts/agent-manifest.sh` (generates `manifest.json` from `deploy/chains.json` plus SHA256SUMS; signs with the key from question 2). | CL | S0 | 3.5 | Vectors pass in Go and cast; SKILL.md < 300 lines, no `allowed-tools`, no `scripts/`, never-do list verbatim from BYOS §4; the manifest pins the 296 contracts that `deploy/records` confirms; copy has no parentheses or "AI" in user-facing notice text. | **Video** |
| **C4** | BYO TS data layer: `lib/byo/{bundle,verify,fingerprint,proposal,risk,stateHash}.ts`. Decodes the fragment, verifies both EIP-712 sigs, recomputes the fingerprint, rebuilds calldata from typed fields, classifies Routine, Check carefully, Dangerous or Blocked, applies the operator checks (not the owner, vault, house or a contract via `eth_getCode`). | CX | S0, D3 vectors | 4 | All `schemas/byo/vectors.json` cases pass; a bundle with altered operator fails; raw calldata in a bundle is ignored; Blocked classes return no builder. | **Video** |
| **U1** | Goal-first hire: `components/HireWorkspace.tsx`, `screens/PermissionsScreen.tsx`, `screens/FarmhandsScreen.tsx`, `styles/game.css`. Starts, runs, ends story per Farmhand; Trench Digger ending picker with Hold as Default and Take profit (+X, share, then stop or repeat); Weathervane term and loss-stop outcome; the "Before MetaMask opens" strip (vault, fee from #37 `networkFee.ts`, "Funds leaving your vault right now: none"); the cancel line "You cancelled in MetaMask. Nothing was sent." beside Sign (P2); Replace headline (D5); Blue Chip read-only preview with "Back to plans on Hedera testnet"; BYO entry card slot importing `components/byo/ByoPanel.tsx`. | GM | C1 (types), M37 | 5 | Renders only `buildSignedHirePlan` output, so every number matches the signed tx (a test compares rendered figures with plan fields); copy linter passes; no "Hire another Farmhand"; Playwright on live testnet reaches the MetaMask prompt for both Farmhands. | **Video** |
| **U4** | Audit leftovers outside hire, vault and plan: `components/ActivityList.tsx`, `screens/ActivityScreen.tsx` (layout only; data in wave 2), `components/AppShell.tsx` (dock clearance P1), `screens/ConnectScreen.tsx` and `GameModals.tsx` (C7: EIP-6963 names only, one step list), `components/DepositForm.tsx` (P3: 25%, 50%, Max; `wallet_watchAsset` "Add tUSDC to MetaMask"), `screens/{RevokeScreen,WithdrawScreen,ConfigureScreen}.tsx` (P5 headings; P7 sentence), `content/docs/*` (C10: one term, renumbered). | GM | M37 | 4 | Audit items C7, C10, P1, P3, P5, P7 each have a test or screenshot; copy linter passes. | |
| **Q1** | Copy rules in CI: `apps/web/src/lib/copyRules.test.ts` over `catalog.json`, `src/**/*.tsx` string literals and docs. | CX | none | 1 | Fails on each banned token; current main fixed or allow-listed with a ticket. | **Video** |

### Wave 2, T+8 to T+13 h (integration)

| PR | Title and scope | Owner | Deps | h | Acceptance | Video |
|---|---|---|---|---|---|---|
| **B5** | `/summary` and `/history`: `api/api.go`, `store/summary.go` composing the B3 plan with B4 money and `costbasis` over plan `/fills`; `chainNote` from config. | CL | B3, B4, M36 | 3 | Summary validates against `schemas/indexer/summary.v1.schema.json`; book numbers equal `costbasis` on the same fills; `resultSinceHire` is correct on an oversell fixture; history ≤ 240 points with stale gaps marked. | **Video** |
| **C3** | Hooks: `lib/indexer/{client,summary,heartbeat,activity,history,fills}.ts`, `useVaultSummary`, `useHeartbeat` (2 s for 90 s after hire, then 5 s, paused when hidden, ETag), `useActivity` (replaces the browser 50,000-block scan; removes the `TokenReceived` swap-output bug), `lib/money/actions.ts` `planActions`. | CX | S0, B3 (live), B5 (live) | 3 | Strict parsers reject unknown fields and number-typed amounts; chain-id check; `planActions` vectors (every state → its money actions); empty `package.json` diff. | **Video** |
| **U2** | Just hired and the living plan: `components/SignedFlowState.tsx` (three honest steps, 90 s fallback), new `components/plan/{PlanStory,Heartbeat,WatchLine,TakeProfitBar,ProofPill,FarmhandSprite}.tsx` (3 sprite states, reduced motion respected). | GM | C2, C3, B1b and B3 deployed | 4 | On a live hire the first signed check appears without reload (p50 ≤ 30 s measured); every sentence comes from `catalog.ts`; the proof pill verifies EIP-712 in the browser; the "Matches your signed settings" pill appears only on `settingsHash` equality. | **Video** |
| **U3** | Money first vault: `screens/VaultScreen.tsx` (hero: worth today, net deposited, gain or loss, compared with holding; header only Deposit and Withdraw, P6), `components/money/{MoneyTiles,ValueChart,PlanResults,MoneyActions,WalletPreview,EndStateCard}.tsx`; mounts U2's plan components in the Plan tab; the grouped activity tab uses `useActivity`. | GM | C1, C3, B5 deployed | 5 | Every number is a field of `/summary` or a live RPC read, with its source badge; end-state cards for `took-profit`, `budget-used`, `ended-on-date`, `stopped`, `parked`, `sell-only`, `no-cash`, each with money actions only; a hand-rolled SVG chart with no dependency; copy linter passes. | **Video** |
| **U5** | BYO screens: `app/(app)/agents/pair/page.tsx` + `screens/PairAgentScreen.tsx` (match the code, plan and ending from typed fields, tighten only downward, Replace, "Before MetaMask opens", optional "Send gas to your agent"), `app/(app)/inbox/page.tsx` + `screens/InboxScreen.tsx` (fragment requests: Review and sign, Tighten and sign, Dismiss), `components/byo/{ByoPanel,ByoBadge}.tsx` ("Your own agent · Not run by Frog Farm", Mechanic art), and the BYO card using the same `plan` components. | GM | C4, C3, D3 hosted | 5 | The pairing link from D1b opens, verifies and signs one tx; a forged operator shows "This link was changed"; Blocked shows "Frog Farm will not build this." with no button; no agent prose outside the fine print. | **Video** |
| **OPS1** | Deploy: indexer (B3, B4, B5, D2) on the VPS, fleet (B1b, B2) restart, web preview build, skill on Pages. | CL | the above | 1.5 | `/v1/status` advancing; a heartbeat live on the demo vault; preview URL loads with live data. | **Video** |

### Wave 3, 12-05 after the video (still in scope; not on the demo path)

| PR | Title and scope | Owner | Deps | h | Reason it is after the video |
|---|---|---|---|---|---|
| **D4** | Indexer proposals: `POST /v1/byo/proposals`, store `proposal` record, quotas, supersede and expiry, executed matching, `GET /v1/vaults/{v}/proposals`. | CL | D2 | 3.5 | Fragment links already carry every request for the video (D10). |
| **U6** | Requests badge in `AppShell.tsx` plus indexer-backed inbox list. | GM | D4, C4 | 2 | Same as D4. |
| **D5** | Release: reproducible 4-platform builds, SHA256SUMS, signature, `return-gas`, `propose_settings`, `gas.topup`, `adapter.enable` (Tier 0 only). | CL | D1b; **O question 2** | 3 | Publishing needs the owner's key and public-repo decision. |
| **B8** | Weathervane `exitBeforeExpiry` (`weathervane.v3` schema, runner, vectors) plus TS validator (CX 1 h) plus a hire toggle (GM 0.5 h). | CL/CX/GM | B1b, C1 | 4.5 | The Weathervane ending is already complete without it. |
| **B9** | Gas per trade from receipts plus the Hedera mirror-node charged fee, on `store.Execution`; `book.gasPaidByPlatform`. | CL | B4 | 2 | Not shown until exact (rule 4). |
| **C5** | TS money re-verify (`lib/money/verify.ts` on `schemas/money/vectors.json`) with a "Recomputed in your browser" badge. | CX | B5 | 2 | Indexer numbers are chain-derived and labelled; this adds defence in depth. |
| **U7** | Trade toast with HashScan link plus optional browser Notification (client-only); 24H and 30D chart chips; basket tabs; remaining 3 sprite states. | GM | U2, U3 | 3 | Polish on top of working data. |
| **B10** | Advance the Q1 copy sweep across docs; `design.md` sections for report v2, plan state, BYO ingest guardrails (required by AGENTS.md before flipping `NEXT_PUBLIC_FEATURE_AGENT_PROPOSALS`). | CL | B1, D2, D4 | 2 | Docs must describe shipped behaviour. |

### Phase 2 (after 12-05), each with its reason

| Item | Reason |
|---|---|
| `guard.v1` and the `FarmhandResume` owner approval | A new EIP-712 kind and domain across three stacks, plus an off-chain owner signature, which breaks BYOS invariant 2. Parking already reaches users through signed `hold.v2` park codes, and "Let it trade again" is an on-chain settings-only tx. |
| Owner-signed "Check now" | See §2.5. |
| Playbook v1 and the `FFPB` suffix | Needs a Hedera relay suffix test and a new schema. Tonight's pairing carries typed plan fields and the permit is the hard limit. |
| Tier 1 and 2 adapters, `token.set`, `owner.calls`, KMS and Turnkey signers, built-in `dca-1`/`band-1` in the binary, plugin marketplace | BYOS phases 2 and 3. They need verifier, fork tooling (unavailable on 296) and legal review. |
| Safety alerts (fence alarms), per-agent ledger with reverted-tx gas | Needs a mirror-node fee pipeline (after B9) and an alert daemon. |
| In-browser "Rules add up" re-check | Needs TS twins of the Weathervane regime and Trench Digger trigger evaluators. Signed reports plus chain-verified amounts cover truthfulness meanwhile. |
| Native HBAR deposits via the mirror node | Farmhands cannot trade native HBAR. The excluded row is honest. |
| Mainnet manifest status flip, guardian contract | Audit and legal gates. |

### Parallelism map

```
T+0  B0 ─ M36 ─ M37 ─ S0 ──────────────────────────────┐
     C0 (after M36)    Q1     U4                       │
T+2  B1a  B1b  B2  B3  B4  D1a  D1b  D3                │  CL ×8
     C1   C2   C4                                      │  CX ×3
     U1                                                │  GM ×2 (U1, U4)
T+8  B5   D2(after O1)   OPS1                          │
     C3                                                │
     U2   U3   U5                                      │  GM ×3
T+13 OPS1 → E2E (§4) → video                           │
12-05 D4 U6 D5 B8 B9 C5 U7 B10                         ┘
```

File ownership is disjoint inside a wave:

- `api/api.go`: B3, then B5, sequentially.
- `VaultScreen.tsx`: U3 only. U2 ships components that U3 mounts.
- `FarmhandsScreen.tsx`: U1 only. U5 ships `ByoPanel` that U1 imports.
- `basket.ts`: C0, then C1.
- `trenchdigger.go`: M36, then B1b.

---

## 4. End-to-end acceptance test (Hedera testnet 296)

### Budget

About 34 HBAR exists across all wallets. Gas price is 1,860 gwei. Measured costs (AUDIT, BYO §9.2):

| Action | Cost (HBAR) |
|---|---|
| hire | 0.47 |
| hire with replace (estimated) | 0.52 |
| revoke | 0.06 |
| deposit | 0.06 |
| withdraw | 0.075 |
| execute at gas limit 320k | 0.48 |
| plain transfer | 0.05 |

**No vault is created** (that would cost 5 to 6 HBAR).

Test vaults:

- Vault 1 `0xc27e…1272`: BYO.
- Vault 2 `0xc9ba…2e25`: hosted, legacy sell-only grant.

The owner `0x53aa…92c9` signs. The lead (Claude) plays the BYO agent through `frogfarm-agent mcp`. The owner creates the BYO operator and reporter keystores, `0600`, outside any agent. The lead never reads, generates or passes key material.

### Part A: hosted hire, alive, money (owner wallet, browser)

| Step | Action | Pass criteria | HBAR |
|---|---|---|---|
| A0 | Read-only preflight: `/v1/status`, vault balances, house grants have `currentAuthorization` (B0) | All present; Vault 2 shows `overlap` or `activity: sell-only` with "Stop Weathervane" offered | 0 |
| A1 | On Vault 2, hire **Trench Digger, Take profit +10, 50%, then stop**, 100 tUSDC budget, 25 per dip, as **Replace** of the legacy sell grant | One MetaMask tx; the strip's fee is within 20% of MetaMask's; activity shows one `hire` row with `replacedPlanId`; `summary.plan.settings.exit` equals what the screen showed; the permit has exactly 1 buy and 1 sell grant, sized `sellGrantSize` | 0.52 |
| A2 | Watch the done screen | Steps 1 and 2 at 0 s; step 3 (first signed check) within 60 s; the heartbeat shows `hold.v2` with matching `settingsHash`; the proof pill verifies | 0 |
| A3 | Wait two ticks | "Checked N min ago" advances; activity shows one `checks` row with `count ≥ 2`; `watch-dip` price is shown and equals the signed field | 0 |
| A4 | Money tiles | `worthToday` equals Σ balanceOf × Chainlink at `asOf` (scripted check, to the cent); net deposited matches the deposit history; no number differs from `/summary` | 0 |
| A5 | Deposit 10 tUSDC (25%, 50%, Max buttons; "Add tUSDC to MetaMask" offered) | A `deposit` row within 30 s; `totalDepositedUsdE6` rises by the Chainlink-priced 10 tUSDC | 0.06 |
| A6 | Trench Digger book check on a vault with past fills: indexer `book` against `costbasis` over `/fills`, and against the latest signed `take-profit-waiting` at the same round | Byte-equal where inputs match; labelled times differ otherwise | 0 |
| A7 | "Stop buying" | One revoke of the buy grant only; state `running` with `activity: sell-only`, or `finished` for hold mode; copy is money-only | 0.06 |
| A8 | "Withdraw 5 tUSDC" | A `withdraw` row; money tiles update; the plan book is unchanged | 0.075 |
| A9 | Weathervane on Base Sepolia: hire through to the MetaMask prompt, then **reject** | One line, "You cancelled in MetaMask. Nothing was sent."; the Base "can't trade here" note shows on hire, Vault and Home | 0 |

### Part B: bring your own agent through local MCP (lead plus owner)

| Step | Action | Pass criteria | HBAR |
|---|---|---|---|
| B1 | Build `frogfarm-agent` from the pinned commit; register `.mcp.json` with `mcp --chain 296 --vault 0xc27e… --practice`, key-free | `tools/list` shows 11 tools; `--chain 8453` fails; `execute_trade` returns `signer-not-configured` | 0 |
| B2 | `vault_status` | `farmhandState.statusCode` equals the web `plan.state` for Vault 1 | 0 |
| B3 | Owner adds keystore env paths (still `--practice`). The lead calls `propose_permission pair_and_grant`: tUSDC→tWBTC, 10 per trade, 30 total, 2 per 6 h, 3 days | Fragment link plus 4-word fingerprint; no network write | 0 |
| B4 | Owner opens the link, matches the words, tightens nothing, signs | One tx (Replace if anything is live); success screen offers "Watch your agent" and "Send gas to your agent", never "Hire another" | 0.47 |
| B5 | Owner sends gas to the agent (2.5 HBAR, creating the hollow account) | Preview matches MetaMask | 0.05 + 2.5 float |
| B6 | Practice: `grant_limits`, `quote_within_grant(10)`, `simulate_trade`, `execute_trade` | `dry-run-ok`; RPC send count 0 | 0 |
| B7 | Restart with `--live`; `authorize_reporter`; `submit_report hold.v2` with `byo-waiting-signal` | Accepted on the BYO listener (requires question 1); the web BYO card shows the badge, `plan.state running`, and the catalog sentence, with no agent prose | 0 (from float) |
| B8 | `execute_trade 10 tUSDC`, then `decision.v2` and `execution-context.v2`, then `activity` | Fill on chain; `/fills` and the MCP `activity` cost basis equal `costbasis` vectors' rule; web activity pairs the chain trade with signed reasons | 0.48 (from float) |
| B9 | Boundaries: `quote_within_grant 15 tUSDC` with `clampToBalance:false`, `simulate_trade 15` | Refused and `AmountAboveTradeLimit` at simulation; 0 HBAR; CLI `limits --json` equals MCP byte for byte | 0 |
| B10 | `propose_permission permit.change` (cap 8, budget 20) | Owner opens `/inbox#…`, uses "Tighten and sign" to set 5; one `multicall(revoke, grant)` | 0.52 |
| B11 | `propose_permission permit.revoke` with reason code `byo-goal-reached`; owner signs | `plan.state finished`, `endReason stopped`; money actions only; the next `execute_trade` holds at simulation; a later report is rejected with `grant-revoked` | 0.06 |
| B12 | The agent returns leftover gas to the owner (D5 `return-gas`, or a manual transfer by the owner's operator keystore through the owner) | About 1.4 HBAR recovered | 0.05 |

### Totals

| Part | Spend |
|---|---|
| Part A | about 0.79 HBAR |
| Part B | about 1.63 HBAR of direct spend, plus 0.48 from the float; the 2.5 float is mostly recovered |
| Peak outlay | about 4.9 HBAR |
| Net burn | about 3.5 HBAR |

Allow one retry of each paid step and the test needs **≤ 8 HBAR**. That leaves about 26 HBAR, which covers two video takes (about 3 HBAR each) and a 15 HBAR reserve for the house operator's runner gas.

**Stop rule:** if the owner wallet falls below 20 HBAR, stop paid steps and ask.

---

## 5. Open questions for the owner (only these three)

1. **Public BYO ingest (accounts, public step).**
   - May we publish a signature-gated listener at `ingest-hedera.frogfarm.xyz` through the Cloudflare Tunnel, for agent check-ins and reporter authorizations only, with house ingest staying private?
   - This changes `design.md`'s "ingest is private-network-only" rule and adds a public DNS name.
   - Without it, the BYO part of the video shows on-chain trades and fragment requests but no signed agent check-ins.
2. **Release trust root and distribution (accounts, public step, brand).**
   - Who holds the manifest signing key? The default is a new testnet-only key that you generate and hold; it is rotated to your hardware key before mainnet.
   - May the `frogfarm-agent` binary and skill be published publicly? A GitHub release needs the repo public.
   - The default until you answer: the skill and manifest are served from the app's Pages site, and the binary is built from source at a pinned commit for the demo only.
3. **HBAR and agent wallets (money).**
   - May the test and the video spend up to **14 HBAR**: about 8 for the E2E and about 6 for two video takes? A 15 HBAR reserve stays for the house runner's gas.
   - Will you create the BYO operator and reporter keystores yourself and fund the operator with 2.5 HBAR from the owner wallet?

Everything else is decided above: D1 to D13, the cadence, the defaults, the endpoints and the deferrals.
