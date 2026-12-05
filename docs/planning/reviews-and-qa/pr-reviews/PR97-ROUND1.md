# PR #97 independent review, round 1

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.

PR #97 — base `00c242177bc5cac1a71c64e7481f61828e3f8380`, head `8ab8304a34869db248b584e9600ca0670c9abb06` — **Changes required**.

## Findings

1. **Blocking: a null plan reason is classified from the report.** `apps/web/src/components/plan/catalogAdapter.ts:412` uses `reasonCode ?? latestReport.reasonCode`. When `plan.latest.reasonCode` is null/missing but a verified cooldown report is passed, `describePausedActivity` returns calm info and the `Next buy after` detail. Check (1) requires null to fall back to warning `Paused`, and the PlanStory badge, which passes no report, will disagree with the header. Fix: classify only from the plan reason; use the report only to add the detail when the plan reason is cooldown. Add `describePausedActivity(null, cooldownReport)` and header/PlanStory tests expecting warning and no detail.

2. **Blocking: the detail is not bound to the plan's latest grant.** `apps/web/src/components/vault/VaultDashboard.tsx:997-1027` and `apps/web/src/components/vault/VaultScreen.tsx:1037-1067` pass `preferredGrantId: plan.latest.grantId` to `selectLatestVerifiedReport` but keep only the payload. `HoldPayloadV2` carries no grant ID, and `describePausedActivity`/`extractCooldownNextTime` never compare the report's grant. If the preferred grant's report is not in the verified set, the selector can return another plan grant's verified cooldown report and display that grant's `next` time. Fix: return the verified report's grant ID from the selection and require it equals `plan.latest.grantId` before showing the detail; add a cross-grant test. If `selectLatestVerifiedReport` already enforces the preferred grant, provide that excerpt/test, because the packet does not show it.

3. **Verification gap: the overview's session rejection path is not asserted.** The new wrong-session test in `apps/web/src/components/vault/VaultDashboard.test.ts:1160-1290` checks only the header, not the PlanStory overview. `planRightNowBeat` receives `safeLatestReport`, but the packet does not show its session gate. Add an assertion that the overview also omits `Next buy after` for the mismatched session; if it fails, gate the PlanStory detail with `sessionMatchesPayload`.

4. **Non-blocking: `max-buys-today` still shows the Parked sprite.** `apps/web/src/components/plan/FarmhandSprite.tsx:47-48` maps every non-routine pause to `parked`, so `max-buys-today` renders the Parked pose even though the badge is the warning `Buy limit reached`. If only real parks should show Parked, use the resting pose for warning pauses and update the test that pins `max-buys` to `parked`.

5. **Non-blocking: a past cooldown time can still be shown.** `extractCooldownNextTime` accepts any positive finite `next`, and the UI does not compare it with `nowSeconds`, so a stale verified cooldown report can render `Next buy after 07:56 UTC` after that time. Hide the detail when `next` is not in the future, or render the waiting state.

## Verification evidence

The packet's exact-head checks are green: generators, `tsc`, eslint, vitest (1,621 passed, 2 skipped), `pnpm build`, Go vet/test/`cmd/catalog -check`, agent-manifest, secret scan, and the two-viewport live Base Sepolia Playwright run showing the info badge, verified detail, and `waiting:Resting` sprite. The catalog additions are consistent, the copy-rules test passes, and the new copy has no parentheses or em dashes.

Not verified: the null-plan-reason-plus-report case, a cross-grant report mismatch, the overview wrong-session rejection, and CI status. The first two block a pass; the overview rejection and required CI checks should be confirmed before merge.
