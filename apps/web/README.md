# Frog Farm web app

Next.js (App Router, TypeScript) app for vault owners. It uses wagmi v3, viem and TanStack Query with injected wallets only (browser extensions and EIP-6963 providers), so no WalletConnect project id is needed. wagmi 3 makes the WalletConnect, Coinbase, MetaMask and Safe SDKs optional peers; they are not installed, and adding another connector means adding its SDK on purpose. The look, layout and screens follow the staged Frog Farm UI (v0.2): the farm map, vault fields, Farmhand passports, field permits and transaction receipts, wired to the real vault reads and writes.

## Requirements

- Node.js 24 LTS: 24.23.0 is pinned in [`.nvmrc`](.nvmrc) and is the tested version; `engines` allows 22.12 or later. Node 20 is end of life. With nvm: `nvm install && nvm use` in `apps/web`.
- pnpm 10.34.9, pinned with its sha512 in `package.json` `packageManager`

### Getting pnpm

Older pnpm releases have known advisories, including bypasses of install-script blocking, and ignore the settings in [`pnpm-workspace.yaml`](pnpm-workspace.yaml). pnpm 10 also switches to the `packageManager` version on its own. Use one of:

```sh
corepack enable pnpm         # Node's corepack downloads 10.34.9 and checks its sha512 against packageManager
npx -y pnpm@10.34.9 install --frozen-lockfile   # or run that exact version without installing it
```

`pnpm --version` inside `apps/web` should print 10.34.9.

### Dependency policy

[`pnpm-workspace.yaml`](pnpm-workspace.yaml) holds the install policy: no dependency runs install scripts (`allowBuilds` lists each one as not allowed, and `strictDepBuilds` fails on a new one until it is reviewed), new versions resolve only after 7 days (`minimumReleaseAge`), a version with weaker publish evidence than earlier ones is refused (`trustPolicy: no-downgrade`), and transitive git or tarball dependencies are blocked (`blockExoticSubdeps`). Install with `--frozen-lockfile` unless you are changing dependencies, and review lockfile diffs.

Exceptions are narrow and commented in that file: one `trustPolicyExclude` for a hand-published dev-only release, and a `ws` override that lifts viem's pinned ws 8.21.0 past GHSA-37g9-w4hg-h9qr (remove it once viem pins 8.23.0 or later). When pnpm re-resolves part of the tree, it also re-checks the locked versions there, so a lockfile update can fail with `ERR_PNPM_NO_MATURE_MATCHING_VERSION` on a locked version under 7 days old. Wait until it is old enough, or exempt that exact version (`name@version`) in `minimumReleaseAgeExclude` for the update only, after reviewing it.

## Commands

```sh
cd apps/web
pnpm install --frozen-lockfile
pnpm dev                     # http://localhost:3000
pnpm lint                    # ESLint, zero warnings allowed
pnpm test                    # Vitest unit tests
pnpm build                   # static production export into out/
pnpm typecheck               # tsc --noEmit
```

Home (`/`) opens straight into the app: new visitors see the onboarding scene and connect an injected wallet to discover vaults they own on-chain. Base Sepolia opens by default, with Hedera testnet available from the network picker. Because `next.config.ts` uses `output: "export"`, serve production builds from `out/` with a static file server rather than `pnpm start`.

## Screens

| Route | Screen |
| --- | --- |
| `/` | Home: onboarding for disconnected wallets, live vaults map and list once connected |
| `/connect` | Owner wallet, network choice, first-vault state |
| `/deploy` | Review and simulate the exact `factory.createVault(owner)` call, or add an existing vault by address after a factory check |
| `/farm` | Vaults overview: live vault cards (Map/List), totals, latest activity |
| `/vault?vault=0x…` | Vault detail tabs: Balances, Permissions, Farmhand, Activity |
| `/farmhands`, `/configure` | Farmhand directory (Weathervane, Trench Digger, Blue Chip for Base mainnet later, Bring your own agent coming soon) and strategy details |
| `/permissions` | Hire Farmhand & permissions: strategy settings, comfort tier, per-asset limits, exact preview, simulation, one `multicall` |
| `/revoke` | Revoke selected grants, or any older grant by id |
| `/adapters` | Uniswap v3 (packed path), Uniswap v4 (exact PoolKey, hooks and dynamic-fee warnings), the Hedera testnet inventory adapter, KyberSwap pending review |
| `/activity` | Vault events with filters, search and an event inspector |
| `/withdraw` | `withdraw`, and under Advanced the `ownerExecute` panel |
| `/docs`, `/docs/[slug]` | Plain-terms guides covering vaults, agents, permissions, price check, activity, networks, and FAQ |
| `/settings` | Display preferences and chain deployments |

The header has the screen search (Cmd/Ctrl+K), a network picker, and the wallet button. Vault screens take the vault from `?vault=` and default to the owner's first field.

## Configuration

Chain settings live in [`src/config/chains.ts`](src/config/chains.ts). The testnet factories, adapters, and operator come from [`src/config/deployments.json`](src/config/deployments.json). Run `node scripts/sync-deployments.mjs` from `apps/web` to refresh the checked-in config from the published deployment records. Tests check the config against those records.

| Chain | ID | Availability |
| --- | --- | --- |
| Base Sepolia | 84532 | Live factory and Uniswap v3 adapter (SwapRouter02). Demo tokens tUSDC and tWBTC trade through Frog Farm's own tUSDC/tWBTC 0.05% Uniswap v3 pool, initialized at the Chainlink price with full-range liquidity, under the unchanged Chainlink floor (`deploy/records/84532/uniswap-pool-*.json`). A funded `TestnetFaucet` hands out tUSDC and tWBTC. The public Base Sepolia pools do not track Chainlink, so their buys fell below the floor. On testnet, a keeper re-centres our pool to Chainlink every minute, in steps of at most 0.4%, standing in for arbitrageurs that don't exist on testnet (`backend/cmd/poolkeeper`). |
| Hedera testnet | 296 | Live factory, test tUSDC and tWBTC, Chainlink USDC/USD and BTC/USD feeds, and the OracleSwapAdapter. |
| Base mainnet | 8453 | Awaiting deployment. Tokenized stocks are listed here only. |
| Hedera mainnet | 295 | Awaiting deployment. |

The same public testnet operator is configured on both testnets. The Farmhand service is currently offline. [`.env.example`](.env.example) lists optional overrides. Supply a factory's deployment block when overriding its address. Every `NEXT_PUBLIC_*` value ships in the browser bundle.

Discovery scans the factory's `VaultCreated` events and checks current ownership on-chain, including transferred vaults. If factory history exceeds the configured window, the app scans the newest blocks and marks discovery as partial. Set `factoryScanLimits` in `src/config/chains.ts` per chain to tune the origin and discovery chunk counts and the separate RPC request cap. A provider range error splits the request into smaller ranges, within that cap.

### Vault origin

Owner actions are offered only for vaults the configured factory created. Vaults found in the owner's `VaultCreated` scan are verified by construction. A vault added by address, remembered in `localStorage`, or opened from a URL is checked first: the app looks up a `VaultCreated` event emitted by the configured factory that names the address, scanning the newest blocks within the configured origin window. An address without contract code, without such an event, or with an event from another emitter is shown as unverified, with no owner actions. Look-alike contracts that copy the vault's ABI are therefore refused.

## Contract ABIs

`src/abi/generated/` holds the `FrogVault`, `FrogVaultFactory`, `UniswapV3Adapter` and `UniswapV4Adapter` ABIs copied from the Foundry build output. Regenerate them after contract changes:

```sh
(cd contracts && forge build)
(cd apps/web && pnpm sync-abis)    # or `pnpm check-abis` to fail on drift
```

The generated files are committed so the app builds without a Solidity toolchain. `OracleSwapAdapter` lives on the `feat/deploy-tooling` branch, so its custom errors are listed by hand in [`src/abi/index.ts`](src/abi/index.ts) and their selectors are tested against `cast sig`.

## What the app does

- **Farm map.** Select a plot with a pointer or keyboard. The selected-field pane shows its Chainlink USD estimate (or token balances), Farmhand, spend caps, budgets, remaining executions and UTC resets. A field shows the rate-limit scene when every enabled active grant has exhausted its current window. Larger farms show the four most relevant plots with active fields first. Open **+N more fields** or **List** to see every vault.
- **Vault detail.** Live balances with USD estimates from fresh Chainlink answers, each token's whitelist settings, adapters with **Disable adapter**, the factory origin, and grants from `getGrant` with a spend meter (spent against budget), an executions meter (remaining and reset time), expiry, revoked state, default-Farmhand eligibility and **Revoke**. Activity includes inbound ERC-20 transfers for configured tokens and tokens whitelisted in the bounded history. Native currency deposits emit no log and are omitted. Vault events include `Executed`, `GrantCreated`, `GrantRateLimitSet`, `GrantRevoked`, `TokenSet`, `AdapterSet`, `Withdrawn` and `OwnerCallExecuted`. Signed reports appear in a separate ledger when an indexer is configured.
- **Permissions.** One owner transaction, `vault.multicall([setAdapter, setTokens, grant])`:
  1. Adapter address (pre-filled from config). The route format follows the adapter: a v3 packed path, an exact v4 PoolKey (with the hooks address and a warning for hooked and dynamic-fee pools), or the OracleSwapAdapter token pair.
  2. Token whitelist: per token, Chainlink USD feed (pre-filled), max spread (default 100 bps, cap 2,500), and max feed age (default 25 h). Disabling the oracle check sits under **Advanced** and needs an explicit confirmation.
  3. Grants: a buy and a sell field permit with operator, per-trade cap, budget, expiry, route, and a rate limit: **Max executions** (default 4) per window (1 h, 6 h default, 24 h, or a custom number of hours). Limits faster than 4 per 6 hours are flagged.
  4. Review: an exact preview of every call and field, including `maxExecutionsPerWindow`, `windowSeconds` and the `GrantRateLimitSet(grantId, max, window)` event each grant emits, raw route hashes with their decoded routes, per-call and full raw calldata, and the oracle floor for one max-size trade per grant from an `eth_call` of `multicall([...setup, priceFloor(...)])`. The preview also flags a grant that repeats an active one. Editing the form or rebuilding clears the acknowledgement, and a submitted batch needs a fresh preview.
- **Revoke.** Select loaded grants, or look up any grant by id (including grants older than the newest 50) and add it, then review `revoke(ids)` in a receipt with simulation.
- **Deposit.** From Balances, review an ERC-20 `transfer(vault, amount)` or a native-value deposit. Every ERC-20 deposit requires the vault's current owner and an active on-chain token whitelist entry (`getToken(token).allowed === true`) before simulating and signing the exact wallet request. Native currency can be recovered through Advanced owner call.
- **Withdraw and owner calls.** `withdraw` reviewed in a receipt and simulated before signing. Under **Advanced**, the `ownerExecute` panel with warnings, decoding of common ERC-20 selectors, risk flags, raw calldata and a required `eth_call` simulation.
- **Revert decoding.** Simulation errors are decoded against FrogVault (including PriceFloor and OpenZeppelin errors) and every adapter, naming the contracts that declare the error. `RateLimited(windowResetsAt)` reads "rate limit reached; the window resets at …".

Model output, API responses, and operator requests never reach this app's signing paths. Every transaction the owner signs is built locally from form input and shown in full first.

## Hire settings

The hire registry lists Weathervane, Trench Digger, Blue Chip, and Bring your own agent, in that order. Weathervane and Trench Digger have guided settings. Blue Chip is planned for Base mainnet. Bring your own agent is coming soon; as an advanced path today, `/permissions?operator=custom` still lets an owner set permissions for a separate operator address manually with full on-chain limits and confirmations. Balancer schemas and validation remain available for historical settings. The shared schemas, fixtures and byte vectors are in [`schemas/farmhands`](../../schemas/farmhands/README.md). Regenerate the TypeScript with `node scripts/generate-hire-validators.mjs` from `apps/web`.

The UI can use [`src/farmhands/settings/hooks.ts`](src/farmhands/settings/hooks.ts):

- Pass the selected chain, factory-verified vault, connected account, and owner-action state to `useHireFarmhand(scope)`. The returned `registry` includes the settlement token and basket assets. `prepareHire(settings, options, operator?)` takes a shared settings document, the comfort preset, and optional per-asset limits keyed by address. It returns typed checks, grant amounts and routes, the full simulated calldata, and the settings hash.
- `prepareSettingsUpdate(settings, operator?)` checks the active permits and simulates a settings-only transaction. It reaffirms the currently enabled adapter so its `AdapterSet` event proves an owner signed the update. An adapter that is off must be handled through the explicit adapter controls.
- Render the returned review before calling `sign(review)`. Call `clearReview()` when the owner edits settings or limits. Signing re-simulates the reviewed bytes, checks the connected wallet, and sends one `multicall` with `dataSuffix`. The hook exposes the existing `tx` lifecycle.
- Read settings with `useCurrentFarmhandSettings(config, vault, { farmhand?, transactionHash?, activity? })`. It prefers an indexer hint and verifies the transaction, suffix, owner event, and signer on-chain. It can also use the remembered receipt, a known transaction hash, or a bounded scan of recent grant and adapter events.
- Notes are public, display-only text. Use `sanitizeFarmhandNotes` for text entry. Grant windows start independently. The combined rolling trade count allows for window boundaries, and dollar figures use the prices at review. The vault enforces the exact raw limits shown for each grant.

## Signed reports

Set the public read API base per chain with `NEXT_PUBLIC_INDEXER_URL_8453` (Base), `NEXT_PUBLIC_INDEXER_URL_84532` (Base Sepolia), `NEXT_PUBLIC_INDEXER_URL_295` (Hedera), or `NEXT_PUBLIC_INDEXER_URL_296` (Hedera testnet). Allow the app origin in each indexer's CORS configuration. A chain without a URL shows **Reports not connected** alongside chain events. Migrate the former `NEXT_PUBLIC_INDEXER_URL` to the variable for its chain.

The browser checks the chain in `/v1/status` before asking the indexer for a vault's signed reports. Report pages use `offset` and `nextOffset`. The indexer's owner-vault pages use `cursor` and `nextCursor`. The app discovers owned vaults from chain logs.

The browser checks reporter and operator signatures locally and reads the grant operator and revocation from the chain. The ledger pages through up to 20 entries at a time and marks the latest verified report stale after 15 minutes when no reporting interval is available. Execution notes appear beside matching on-chain events, which supply the executed amounts.

`NEXT_PUBLIC_FEATURE_AGENT_PROPOSALS` (default `false`) is reserved for agent-proposed owner transactions. [`src/components/AgentProposals.tsx`](src/components/AgentProposals.tsx) renders nothing even when the flag is on.

## Design system, artwork and font

- Styles in [`src/styles/`](src/styles) are ported from the staged UI v0.2 (`base.css`, `flows.css`, `workspace.css`, `components.css`) with the v0.2 tokens (forest `#173b28`, paper `#f6f3e8`, card `#fffdf5`, leaf `#6e8a4c`, wheat `#ebcf7b`, clay `#a15b43`, rule `#c7cfbb`, soft `#e9eedf`, muted `#5f7152`, radius 8 px, 4–48 px spacing). App additions live in `app.css`.
- [`src/components/ui.tsx`](src/components/ui.tsx) is the component kit: status, chain label, token chip and pair, avatar, Farmhand passport, budget and executions meters, receipt, authority card, empty state, switch, dialog, page heading, stepper.
- Artwork is in [`public/art/`](public/art) as web-optimised WebP with [ASSETS.md](public/art/ASSETS.md) (sizes and art briefs). Icons come from the 14-symbol sprite `public/art/icons/frog-farm.svg`.
- The display font is TeX Gyre Bonum (bold and regular) in `public/fonts/`, under the GUST Font License shipped next to it, falling back to Georgia.

## Farmhand schema

The Stock Trader v1 parameter schema is a minimal local copy at [`src/farmhands/stock-trader.v1.json`](src/farmhands/stock-trader.v1.json), because `schemas/` has no published Farmhand schemas on this branch yet. When `schemas/` provides the canonical file, point the import in [`src/farmhands/schema.ts`](src/farmhands/schema.ts) at it and delete the local copy. The form renderer supports a deliberately small JSON Schema subset (flat object; string with `enum`/`pattern`/length; integer and number with bounds; boolean) and rejects schemas that use anything else.

## Tests

`pnpm test` covers:

- v3 path, v4 PoolKey and token-pair route encoding and hashing, checked against `abi.encodePacked`, the fork tests' v4 pool ids and `cast keccak`
- `setTokens`, `grant` (including both rate-limit fields), `multicall`, `ownerExecute` and `priceFloor` encoding against reference hashes reproduced with `cast calldata`, with grant validation that mirrors the vault
- preview formatting (exact text for the Stock Trader batch with rate limits and `GrantRateLimitSet`, warnings for disabled oracle checks, wide spreads, fast rate limits and unknown addresses)
- wizard rules: the required confirmation for a disabled oracle check, rate-limit defaults, window presets and custom windows, v4 pool routes
- transaction submission guards, duplicate active grants, grant status and default Farmhand eligibility, field status
- vault origin checks (factory event found, look-alikes, other emitters, no code, no factory), revert decoding for FrogVault and adapter errors including `RateLimited`, the hand-listed OracleSwapAdapter selectors, log-scan chunking, owner-call parsing, grant ids for revocation, and the parameter schema validator

An opt-in integration test runs the same chain code against real contracts on a local anvil node. It deploys the factory, mock tokens, Chainlink mocks and the mock swap adapter from `contracts/out` with anvil's unlocked dev accounts, then checks factory-origin verification against a look-alike vault, the setup multicall with its oracle-floor simulation, `executionsRemaining`, and `RateLimited` and `OwnableUnauthorizedAccount` decoding from real reverts:

```sh
(cd contracts && forge build)
anvil --port 8546 &
FROGFARM_ANVIL_RPC_URL=http://127.0.0.1:8546 pnpm test anvil
```

### Read-only browser smoke

Start the app and run the standalone smoke with Python Playwright, Chromium and Foundry's `cast`. The injected wallet uses the published testnet owner address and refuses every signing or sending method. The test compares public RPC data against the browser and writes screenshots and chain evidence under `/tmp/ff-ui-refine/live-testnet`.

```sh
pnpm build
python3 -m http.server 3436 --bind 127.0.0.1 --directory out
CAST=/path/to/foundry/cast python3 -I accessibility/live-testnet.py
```

### Signed report rendering

This test needs no network. It builds a test-only page that mounts the real `ActivityList`. A local stub indexer serves records made from `schemas/reports/vectors.json`. The test covers verified, stale and failed reports, a revoked reporter, paging, the proof dialog and its JSON copy, and a Farmhand with no reporter. Screenshots go to `/tmp/ff-ui-refine/farmhand-reports`.

```sh
python3 -I accessibility/farmhand-reports.py
```

### Signed acceptance for the testnet owner

Run this with your own testnet wallet on **Hedera testnet**. Existing grant #1 in the published farm has already been revoked.

1. Connect the owner wallet, confirm the selected chain and open an owned farm. To test creation, create a fresh farm and check its `VaultCreated` receipt and owner in the explorer.
2. For a fresh farm, open permissions and review a new oracle-protected permit using the testnet operator. Compare the adapter, token configs, grant limits, and exact calldata with the expected values before acknowledging and signing. Check the successful receipt and new permit. Open Balances and use **Deposit** to review and transfer a small amount of a whitelisted **test** ERC-20 token from the owner wallet. Check the receipt and resulting balance.
3. With an active new permit, use **Change limits** and confirm the old permit was revoked and the replacement was created by one transaction. Then revoke the replacement permit and check the revocation in Activity.
4. Review and send a small test-token withdrawal to your testnet wallet. Check the confirmed receipt and both balances. If exercising **Advanced owner call**, use a zero-value read call such as `balanceOf(vault)` on the test token. Review the exact calldata and require a successful simulation before signing.
5. If testing a trade through the operator, use a small size and verify the current oracle floor and adapter inventory first. Compare the `Executed` event and token balances.
