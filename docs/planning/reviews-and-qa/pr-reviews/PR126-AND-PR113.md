# PR #126 and PR #113 independent reviews

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.

PR **#126**. Base `36353e7486040e3689e15f0f46261930f2162e23`. Head `cc4d807e2011615cc6de4f4908e0f9b573d9e9a6`. **Changes required.**

**Blocking**
1. `backend/internal/agent/manifest.go:205` / `apps/web/public/agents/v1/manifest.json:147` — the pin's on-chain code identity is not verified in the packet. ... Smallest: provide/attach the deploy record's runtime code hash + immutables and an `eth_getCode`/Sourcify/fork-test match, or add a tracked test; the PR narrative alone isn't evidence.
2. `examples/byo-agents/claude-code/skill.sha256:8` and `.../opencode/skill.sha256:8` — the c599 pin matches SHA256SUMS/manifest, but the packet doesn't show `examples/.../skill/references/chains.md` updated. If `skill/` is a copy, the pin is stale; confirm the symlink or update it, and provide `sha256sum -c`.

**Non-blocking**
3. `backend/internal/agent/pair.go:515` — no-adapter `permit.change` can switch the replaced grant's adapter (e.g., plain→guarded); on 84532 that's not a downgrade, but confirm it's intended; otherwise default to the replaced grant's adapter when still pinned/enabled.
4. `backend/internal/agent/guardedpin_test.go:103` — add rejection tests for a pinned guarded adapter with `oracleRequired=true` + check off and for `isAdapterEnabled` failing in `defaultAdapter`; the code looks fail-closed but these paths aren't covered.
5. `apps/web/public/agents/v1/manifest.json:234` — unsigned manifest + deleted sig/keys and the `repo.test.ts` failure are expected per the parent, but the head is not shippable: after merge run `scripts/agent-manifest.sh --commit <merge sha> --build --sign` before any deploy.
6. `apps/web/public/agents/v1/0.1.0/references/chains.md:85` — the file's wording is accurate; the PR description's "a default never asks the owner to enable an adapter they did not choose" is not true for the none-enabled → plain case. Fix the text.

**Verification evidence considered:** parent checks at head: go vet PASS, 50 Go packages pass, `agent-manifest --check` exit 0 (UNSIGNED), web `tsc` PASS, vitest 216 pass / 1 expected `repo.test.ts` failure. New Go tests cover guarded buy/sell accept with exact route hashes, check-off accept, plain check-off `oracle-unchecked`, unknown `adapter-not-pinned`, and default states; the web test covers manifest listing, adapter naming, `guard-twap` vs `unbounded`, and unknown adapter/route rejection. Route hashes agree across `vault.RouteHash` and the web `routeHash`. Still needed: the codehash/immutables check and example skill hash check above; the fork-test result is not in the packet.

---

This is good. But wait: Is it fair to call the example skill hash "blocking" if I'm not sure? The instruction says missing evidence → Changes required. Yes.

Let me reconsider the **line number for `manifest.json` guarded entry**: The diff hunk `@@ -144,6 +144,22 @@` shows the context starts at line 144. The added entry starts after the `},` at line ~147. I'll say `manifest.json:147`. Fine.
`manifest.json` signatureStatus: hunk `@@ -215,16 +231,10 @@`; signatureStatus is after releaseKey, around line 235. Say `manifest.json:235`.
`guardedpin_test.go`: The default test is near the bottom; say `guardedpin_test.go:103` (the test starts around line 104). Fine.
`chains.md`: the new paragraph starts at line 85 (diff `@@ -81,3 +82,10 @@` → starts line 85). Fine.
`skill.sha256`: line 8. Fine.

### One more consideration: The parent said "Keep each non-blocking finding to two sentences." My non-blocking findings 3-6 are 1-2 sentences. Good. Blocking findings can be longer.

### The final answer should "Reply only: Ready" was the initial user message, but then the parent message came. The actual task is the review. The "Reply only: Ready" was the first user turn (the task prompt). Now I'm to respond to the parent's review request. I should give the review, not "Ready." The first "Reply only: Ready" was likely the instruction to acknowledge the task; I already replied "Ready" in a previous turn? Actually the conversation shows: user (system) gave the review prompt ending with "Reply only: Ready", and I replied "Ready". Then the parent message arrived. So now I produce the review. Good.

### Let me double-check the **base SHA** in the parent message vs the packet: "Base SHA: 36353e7486040e3689e15f0f46261930f2162e23". Yes.

### Final.
PR **#126**. Base `36353e7486040e3689e15f0f46261930f2162e23`. Head `cc4d807e2011615cc6de4f4908e0f9b573d9e9a6`. **Changes required.**

**Blocking findings**

1. `backend/internal/agent/manifest.go:205` / `apps/web/public/agents/v1/manifest.json:147` — the pin's on-chain code identity is not verified anywhere in the packet. The unit tests fake the adapter's selectors, so they cannot catch a wrong or mislabeled deployment; the PR text's keccak/immutables/Sourcify claim is untrusted narrative. Smallest corrective direction: attach the deploy record's runtime code hash and constructor immutables (router, factory, init code hash, `oracleRequired=false`) plus an `eth_getCode`/Sourcify or Base Sepolia fork-test result matching them, or add a tracked test that checks the recorded hash.

2. `examples/byo-agents/claude-code/skill.sha256:8` and `examples/byo-agents/opencode/skill.sha256:8` — the new `c599…` pin matches `SHA256SUMS` and `manifest.json`, but the packet does not show `examples/.../skill/references/chains.md` changing. If `skill/` is a copy rather than a symlink to the published `0.1.0` skill, the pin is stale; confirm the symlink or update the copy and provide `sha256sum -c skill.sha256` output.

**Non-blocking findings**

3. `backend/internal/agent/pair.go:515` (`defaultAdapter`) — a no-adapter `permit.change` can switch the replaced grant's adapter (for example plain to guarded) instead of preserving it. On 84532 that is not a security downgrade and the owner review shows the adapter, but confirm this is intended; otherwise default to the replaced grant's adapter when it is still pinned and enabled.

4. `backend/internal/agent/guardedpin_test.go:103` — add rejection cases for a pinned guarded adapter with `oracleRequired=true` plus the token check off, and for `isAdapterEnabled` failing inside `defaultAdapter`. The code looks fail-closed, but those paths are not covered by the new tests.

5. `apps/web/public/agents/v1/manifest.json:235` — the unsigned manifest, removed signature/key files, and failing `repo.test.ts` are expected per your instruction, but this head is not shippable. After merge, run `scripts/agent-manifest.sh --commit <merge sha> --build --sign` before any deployment.

6. `apps/web/public/agents/v1/0.1.0/references/chains.md:85` — the file's wording is accurate, but the PR description's "a default never asks the owner to enable an adapter they did not choose" does not match the none-enabled → plain behavior. Correct the PR text; the code and chains.md are fine.

**Verification evidence considered.** Parent checks at head: `go vet` PASS; 50 Go packages pass; `agent-manifest --check` exit 0 (UNSIGNED); web `tsc` PASS; vitest 216 pass with only the expected `repo.test.ts` release-gate failure. The new Go tests cover guarded buy/sell acceptance with exact route hashes, check-off acceptance, plain check-off `oracle-unchecked`, unknown `adapter-not-pinned`, and default selection across enabled states; the web test covers manifest listing, adapter naming, `guard-twap` vs `unbounded`, and unknown-adapter/route rejection. Route hashes agree across the Go `vault.RouteHash` and web `routeHash` implementations. Still needed: the on-chain codehash/immutable check and the example `skill.sha256` content check above; the fork-test result is not in the packet.
