# Bloxchain Protocol: fit for Frog Farm (judge's verdict, 2026-12-04)

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.
>
> **Superseded: the Bloxchain demo was evaluated but not built.**

Inputs: three research packets (protocol design, packages and supply chain, networks and on-chain checks), two fit analyses (integration architect, score 3/5; square-peg skeptic, score 2/5), FrogVault.sol, BYO-AGENT-SPEC §6, §9 and §11, design.md, the apps/web pnpm policy, and the repo remote (private, `Papi94/frog-farm-xyz`). I installed nothing and sent no transactions.

## 1. Verdict

**USE-NARROW, gated: build it as a small, separate demo, not as part of the product.** A Bloxchain BasicAccount becomes the owner of a fresh, unchanged FrogVault on Base Sepolia. Agents can only *request* `grant` and `revoke`, and those requests wait on-chain for the owner to approve or cancel. FrogVault keeps every trading rule. Skip it if any gate in §4.1 fails, most importantly a submission deadline before about **2026-12-12**.

Bloxchain fits the job "who may change the vault, and with whose review." It does not fit the job "what an agent may trade," and moving that job into it would make the product worse. Because the demo lives outside apps/web, existing vaults and Hedera, the prize does not cost us product quality. The demo has one real product benefit: an on-chain proposal queue plus a guardian and a recovery key with no FrogVault change. That is a candidate "governed mode" for Base mainnet later, after the audit questions are answered. It is not a v1 feature.

## 2. What Bloxchain is, in plain terms

- **The account.** A smart-contract account (BasicAccount) minted from an official factory. It has one Owner, 1 to 3 Broadcasters (they submit transactions and pay gas), one Recovery key, and custom roles you define.
- **Permissions.** Each role gets per-function rights: request, approve or cancel, either directly or through a signed meta-transaction. Each function also has a list of contract addresses it may call. Everything not listed is denied.
- **Review before settle.** A *direct* request is stored on-chain as PENDING with its full calldata. It can be approved only after the account-wide timelock (at least 1 day on official accounts) and can be cancelled at any time. A *meta-transaction* approval, where the owner signs EIP-712 data and a broadcaster submits it, skips the wait.
- **What it does not do.** It has no amount caps, budgets, rate limits, price or oracle checks, or checks on argument values. It has no M-of-N quorum and no expiry for pending requests. Hooks are stored but never called.
- **Constraints.** Owners must use an EOA, because minting costs about 16.2M gas, the deployer must be the owner, and signatures are raw ECDSA without ERC-1271. Accounts are immutable clones. The project is small: about 4 contributors and 11 stars, Beta per its docs, licensed MPL-2.0. The Nethermind audit covers `contracts/core` only. BasicAccount and BasicFactory are out of scope, and the audited commit is not recorded.
- **Networks.** One official address catalog, `createx-v1.1.0`, is used on 16 chains, including Base 8453 and Base Sepolia 84532. Hedera is not supported. The addresses are verified on both Base chains, with code present and bytecode matching the npm 2.0.0 artifacts: BasicFactory `0xd0B7fb73518a6F02A06213c909EcB9F410C48Da8`, BasicAccount implementation `0xcD82b509a099B69e612eBC8c20bBe9f900b17402`, EngineBlox `0x3500b5A7B73d691b32Cec7BB7346DC16E78808a3`.

## 3. Fit table

| Area | Benefit | Distortion or cost | Net |
|---|---|---|---|
| Agent proposals | Requests become on-chain objects tied to exact calldata, with PENDING, CANCELLED, COMPLETED and FAILED states. The owner approves exactly what the agent sent. | No expiry, stateHash, supersede or quotas. The app still keeps its own metadata and risk tiers, so there are two queues to reconcile. | Good for a demo, partial for the product |
| "Agent can't even ask" | Requests for `withdraw`, `ownerExecute`, ownership calls or non-whitelisted targets revert on-chain (NoPermission or TargetNotWhitelisted). This adds a layer beneath the UI's Blocked tier. | It checks *who may ask*, not *what is asked*. A `grant` request can carry any operator, budget or expiry. `setTokens` could carry `oracleCheckDisabled=true`, so the agent role must not get it. | Real, but only at the selector level |
| Permit change | none | `permit.change` = `multicall(revoke, grant)`. Giving an agent `multicall` would let it wrap anything. Without it, a change is two separate, non-atomic requests. | Distortion; keep multicall away from agents |
| Guardian and recovery | A revoke-only guardian (§11 "future") and a cold Recovery key, with no FrogVault change and no new Frog Farm audit. | It runs through BasicAccount, which the audit does not cover. Instant actions need a broadcaster that is online. | Real benefit |
| Owner UX | none | Every owner action takes either a wait of at least 1 day or an EIP-712 signature over nested, opaque TxRecord data plus a relayer transaction. This works against "simple permit". | Large regression, so opt-in only |
| Recorded decisions | The slow lane (agent requests, owner approves directly after the hold) needs no owner off-chain signature. | The fast lane breaks BYO decision 2 and invariant 7. A Frog Farm-run broadcaster is a new hot key (strains invariant 2). | Demo uses the slow lane only |
| Trading guardrails | none; FrogVault keeps them all. | Bloxchain cannot express caps, budgets, windows, routes, the oracle floor or balance deltas. As an operator it cannot tie an agent to its grantId. | Never move them |
| Networks | Base Sepolia has the official catalog plus our FrogVaultFactory `0x725A…7B16`, v3 adapter, Uniswap and Chainlink. | Hedera is not supported (15M per-transaction gas cap vs a ~16.2M mint), so Base and Hedera would behave differently. | Base only |
| Wallets | none | Coinbase Smart Wallet, Safe and passkey owners are excluded. | Niche |
| Bounty match | Multi-actor Account, review-before-settle and a composable stack, with a clean on-chain reject. | Judges may see it as bolted on. Mitigation: label which layer rejected each action. | Decent odds in a small field |

## 4. Integration design (USE-NARROW)

### 4.1 Go/no-go gates (all must pass, or we skip)

1. **Deadline.** It must be on or after about 2026-12-12. Reason: the packages clear our 7-day `minimumReleaseAge` on 2026-12-09 (contracts 2.0.0 at about 15:26 UTC, sdk 2.0.2 at about 18:07 UTC). After that, the demo needs one direct request to sit through the 24 h hold before the video. If the deadline is earlier, the owner must grant an exception scoped to the isolated demo repo (§5), or we skip.
2. **Public repo.** The main repo is private, and the audit says to run a full-history gitleaks scan before making it public. The demo therefore lives in a **new public repo**, for example `frog-farm-governed`. It references the deployed and verified FrogVault on Base Sepolia, and it copies FrogVault source or ABI only if the owner approves that licence and disclosure.
3. **Owner accepts the framing.** Bloxchain governs who may change the vault; FrogVault governs what agents may trade. The demo uses the no-signature slow lane for owner approvals. The only typed data the owner signs is the account's own one-time role and guard setup, which is not a message for an agent.
4. **Day-1 smoke test passes** on Base Sepolia. A request-only custom role on `executeWithTimeLock` works as mapped. REGISTER_FUNCTION accepts `grant((...)[])` with route-hash arrays. A vault revert shows as FAILED. Owner and broadcaster are separate wallets. If any of these fails, stop and skip.

### 4.2 Design

- **Chain:** Base Sepolia 84532 only. Use a **fresh demo vault** from the existing FrogVaultFactory. No existing vaults, no Hedera, no mainnet.
- **Actors and keys** (testnet keys through `tools/testnet-signer.sh`, never ETH_PASSWORD; five distinct wallets):

  | Actor | Bloxchain role | FrogVault role | Rights |
  |---|---|---|---|
  | Owner (human, EOA) | OWNER | none (the Account is the owner) | Direct approve and cancel on all registered selectors; meta-sign used only for setup batches |
  | Farmhand agent (EOA) | `AGENT_PROPOSER` (maxWallets 2) | operator on its grant | Time-delay **request only** on `grant(GrantParams[])` and `revoke(uint256[])`. Nothing else, ever |
  | Guardian (EOA) | `GUARDIAN` | none | Meta-sign request-and-approve on `revoke` only (instant "Fire") |
  | Relayer (EOA) | BROADCASTER | none | Meta-execute only. Never the owner |
  | Cold wallet | RECOVERY | none | Owner recovery |

- **Guard config:**
  - Register and whitelist the vault for `grant`, `revoke`, `setTokens`, `setAdapter`, `withdraw`, `acceptOwnership` and `transferOwnership`.
  - The owner gets those selectors.
  - **Do not register `ownerExecute` or `multicall`.** `multicall` can wrap any owner call, and selector-level permissions cannot see inside it.
  - Agents never get `setTokens` or `setAdapter`, because the oracle opt-out and adapter risk cannot be checked on-chain.
- **Handover:** the owner EOA calls `vault.transferOwnership(account)`. The Account then calls `acceptOwnership()` through an owner-approved request. To exit, the Account requests `transferOwnership(ownerEOA)`.
- **Trading path unchanged:** the agent calls `FrogVault.execute` directly as operator. Caps, budget, window, expiry, routes, oracle floor and balance deltas stay in FrogVault. Bloxchain adds no per-trade cost.
- **Code layout (public demo repo):**
  - `scripts/` (TypeScript + viem + `@bloxchain/sdk`): `mint`, `configure` (guard and RBAC batches), `handover`, `propose`, `approve`, `cancel`, `guardian-revoke`, `try-forbidden` (sends deliberately reverting txs with a manual gas limit, so they land on-chain with explorer links).
  - `verify-config`: reads every role, permission bitmap and whitelist back from the chain. It fails if any agent or guardian holds anything beyond the table above, or if owner == broadcaster.
  - The repo has its own `pnpm-workspace.yaml` with the same policy as apps/web.
  - There is no Next.js dependency. The demo UI is the CLI output plus Basescan or Blockscout links. A one-page static viewer is optional.
- **Product side (optional, behind a flag, off by default):** `NEXT_PUBLIC_FEATURE_GOVERNED_OWNER` in apps/web shows a read-only "Governed by Bloxchain account" badge when `vault.owner()` has code and answers `protocolVersion()`. It uses a hand-written viem ABI of 2 or 3 functions and **does not import the SDK**, so the apps/web lockfile is untouched. The core product never depends on it, and the demo works fine without the badge.

### 4.3 Demo storyboard (about 3 minutes; every step has an explorer link in the README)

0:00 to 0:25, **setup card.** Show five actors and five addresses. "Bloxchain decides who may change the vault; FrogVault decides what the agent may trade." Show `verify-config` output: the agent is request-only, and owner ≠ broadcaster ("no single key").

0:25 to 1:10, **ALLOWED (review before settle).**
- The agent's request `executeWithTimeLock(vault, grant, small Careful permit)` was created the day before; it is PENDING on-chain, with its link.
- The owner approves it **directly from their own wallet** after the 24 h hold, with no off-chain signature. FrogVault emits `GrantCreated`.
- The agent then runs `FrogVault.execute` inside its cap: a USDC to WETH swap through Uniswap v3 passes the oracle floor and emits `Executed`.

1:10 to 1:40, **held then cancelled.** The agent proposes a 10× budget grant. The UI or CLI flags it Dangerous, and the owner cancels it. It is CANCELLED on-chain.

1:40 to 2:30, **REJECTED on-chain, labelled by layer.**
- *Bloxchain:* the agent requests `withdraw(USDC, agent, all)` → reverts `NoPermission`.
- *Bloxchain:* the agent tries to approve its own pending request → reverts.
- *Bloxchain:* the owner tries a direct approve on a fresh request before the hold ends → `BeforeReleaseTime`.
- *Bloxchain:* the agent tries a call to `USDC.transfer` through the Account → not whitelisted.
- *FrogVault:* the agent trades above its cap → `AmountAboveTradeLimit`.

2:30 to 3:00, **guardian.** The guardian signs a revoke-only request-and-approve, and the relayer submits it. The grant is revoked with no owner present. The agent's next trade reverts `GrantRevokedError`. Close on the architecture slide.

### 4.4 Qualification checklist

- [ ] `@bloxchain/contracts` **2.0.0** and `@bloxchain/sdk` **2.0.2** (or whatever is `latest` on submission day; re-check the dist-tags) are pinned exactly in the demo repo lockfile, with integrity hashes matching those recorded in research.
- [ ] Only the official `createx-v1.1.0` addresses are used, loaded from the package's `official-deployed-addresses.json`, not typed by hand. The mint goes through BasicFactory `0xd0B7…8Da8`.
- [ ] Network: Base Sepolia 84532 (officially supported).
- [ ] At least one governed Account is minted, configured, and owns the demo FrogVault (`vault.owner() == account`).
- [ ] Public GitHub repo with README: setup, architecture diagram (actors → Account → FrogVault → Uniswap/Chainlink), a role table, and explorer links for mint, config, handover, every allowed, cancelled and rejected tx, and the guardian revoke.
- [ ] 2 to 4 minute video showing at least one allowed and one rejected action enforced on-chain (§4.3).
- [ ] Root-level `FEEDBACK.md` with real friction: 7-day age policy vs fresh releases, missing provenance, the signMessage-raw vs signTypedData docs conflict, EOA-only minting, no expiry or quotas for pending requests, uncalled hooks, the audit scope gap, the 1-day minimum hold, and no Hedera.
- [ ] Bloxchain Builder Feedback Form submitted (owner, since it needs the owner's identity).
- [ ] No secrets in the repo; run gitleaks on the new repo before making it public.

### 4.5 Effort and who does what (about 4 agent-days plus about 1 owner-hour, mostly after 2026-12-09)

| When | Claude (backend/infra) | Codex (data/tests) | Gemini (UI/docs) | Owner |
|---|---|---|---|---|
| Now to 12-09 (no packages needed) | Create the demo repo skeleton and policy files. Deploy the demo vault from the existing factory. Script the handover and trades with viem, using ABIs read as data from the integrity-verified tarball. | Write the `verify-config` invariants and a forbidden-action test matrix (expected revert per actor and selector). | Architecture diagram, README skeleton, FEEDBACK.md draft. | Decide the gates (§4.1). Confirm the deadline. |
| 12-09 to 12-10 | Install the pinned packages after review. Mint, run config batches, run the day-1 smoke test, hand over ownership, and file the agent's first direct request (starts the 24 h hold). | Run `verify-config` against the chain; wire up the forbidden-tx script. | Optional static viewer. | Sign the setup batches (testnet key). |
| 12-11 | Direct approve after the hold, trades, the cancel case, guardian revoke, and the reverting txs. Collect the links. | Final README links. Independent review (DeepSeek packet). | Video storyboard and captions. | Record or narrate the video. Submit the form. |

Kill switch: if the day-1 smoke test fails, or the work would delay BYO phase 1 (Hedera-first), the game UI adoption, live Farmhands or the LFM decision model, stop and keep FEEDBACK.md notes only.

### 4.6 Keeping it optional

- It lives in a separate public repo with its own lockfile. apps/web, backend and contracts get no Bloxchain dependency.
- It uses its own demo vault. No user vault, house Farmhand or Hedera deployment changes ownership.
- The only touchpoint in the product is the read-only badge behind `NEXT_PUBLIC_FEATURE_GOVERNED_OWNER` (off by default, no SDK). Deleting it changes nothing.
- A real "governed mode" product feature (Base mainnet, inbox integration) is a **separate later decision**. It would need the audit scope answered, a stance on fast-lane signing vs decision 2, and a smart-wallet story. Building our own audited revoke-only guardian may still be the better product path.

## 5. Supply-chain assessment

- **Age policy:** contracts 2.0.0 and sdk 2.0.2 (both 2026-12-02) fail `minimumReleaseAge: 10080` until about 2026-12-09 15:26 and 18:07 UTC. Version 1.4.0 passes but pairs with the archived `createx-v1` catalog and peers contracts ^1.0.0, so it probably does not qualify. **Recommendation:** no exception. Wait until 12-09 and do the package-free work first. Grant an exception only if the deadline forces it, scope it to the demo repo, pin exact versions plus integrity hashes, and record it.
- **Install scripts / strictDepBuilds:** passes. No version of either package has pre-, post-install or prepare scripts.
- **Dependencies:** the SDK has 0 runtime dependencies. Peer viem ^2.49.4 is fine (we use 2.58.8). The optional contracts package adds `@openzeppelin/contracts` and `contracts-upgradeable` 5.6.1, which have provenance and no scripts. That is 1 to 4 new packages total. A static read of the compiled SDK found only `viem` and `viem/accounts` imports, and no child_process, eval, fetch or process.env.
- **blockExoticSubdeps:** passes (registry only).
- **Publish evidence (weak):** two maintainers (one on a company domain, one on personal gmail). All recent versions were published by hand with no provenance or trusted publishing. `trustPolicy: no-downgrade` passes only because no version ever had provenance. Integrity hashes match the registry, and the scope, repo and site are consistent (no typosquat signs).
- **Churn:** the catalog was redeployed on 12-01, v2 shipped with breaking SDK renames on 12-02, and the docs conflict on signing. Re-check dist-tags and the catalog on submission day.
- **Toolchain:** the SDK is TypeScript 6.0.2 output with JSON import attributes. Staying out of apps/web (TS ~5.9.3, Next 16) avoids that risk. The Solidity sources (0.8.35, via_ir, osaka) are never compiled by us; we use ABIs only.
- **Audit:** Nethermind NM_0828 covers core only. BasicAccount and BasicFactory are excluded, and core changed after the audit (request-and-approve rework, open native destinations). That is acceptable for a testnet demo with test funds and **not acceptable** for real user funds until resolved.
- **Licence:** MPL-2.0 (file-level copyleft). Unmodified use is fine.

## 6. Open questions

1. **Submission deadline** of the event. This decides go or skip (the gate is about 2026-12-12 without an exception).
2. Does "latest public" on judging day mean 2.0.x, or something newer if they ship again?
3. A public repo: a new demo repo, or making the main repo public early (that needs the full-history gitleaks scan first)? FrogVault licence and disclosure for the public copy?
4. Untested protocol behaviour, settled by the day-1 smoke test:
   - a request-only custom role on `executeWithTimeLock`;
   - tuple signatures in REGISTER_FUNCTION;
   - a FAILED record on vault revert;
   - whether the union of roles lets owner and broadcaster merge silently (we avoid this anyway);
   - gas per governed action.
5. Does the audit cover protocol 1.1.0 and the official mint path? Ask Particle CS (good FEEDBACK.md material too).
6. Do judges expect the hosted bloxchain.app (Sepolia-only today) or `.bloxmeta.json` flows, or is a self-hosted SDK integration on Base Sepolia enough?
7. Product question for later: what share of our Base users would use an EOA (and so could use governed mode at all)?
8. Whether the owner wants to sign the setup typed-data batches with a testnet key, or have a supervisor-held testnet owner key do it.
