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
cp .env.example .env.local   # fill in deployed addresses
pnpm dev                     # http://localhost:3000
pnpm lint                    # ESLint, zero warnings allowed
pnpm test                    # Vitest unit tests
pnpm build                   # production build
pnpm typecheck               # tsc --noEmit
```

To show the app without a wallet, build or run it with `NEXT_PUBLIC_DEMO_MODE=true` (see [Demo mode](#demo-mode)).

## Screens

| Route | Screen |
| --- | --- |
| `/` | Landing: hero, ownership strip, crew, how it works, farm preview, chains |
| `/connect` | Owner wallet, network choice, first-field state |
| `/deploy` | `factory.createVault(owner)`, and adding an existing vault by address after a factory check |
| `/farm` | Farm map: field cards over the farm art (Map/List), totals, noticeboard, latest activity |
| `/vault?vault=0x…` | Vault detail tabs: Balances, Permissions, Farmhand, Activity |
| `/farmhands`, `/configure` | Farmhand catalogue (Blue Chip on Base, Hopper on the Hedera testnet demo) and the schema-driven working instructions |
| `/permissions` | Parameters → Permissions → Review & sign: adapter, token whitelist, grants with rate limits, exact preview, one `multicall` |
| `/revoke` | Revoke selected grants, or any older grant by id |
| `/adapters` | Uniswap v3 (packed path), Uniswap v4 (exact PoolKey, hooks and dynamic-fee warnings), the Hedera demo adapter, KyberSwap pending review |
| `/activity` | Vault events with filters, search and an event inspector |
| `/withdraw` | `withdraw`, and under Advanced the `ownerExecute` panel |
| `/settings`, `/states` | Display preferences and chain configuration; loading, empty, error, rate-limit and transaction states |
| `/style`, `/components`, `/index` | Style tile, component workshop and screen index, only with `NEXT_PUBLIC_SHOW_DESIGN_ROUTES=true` (otherwise 404) |

The header has the screen search (Cmd/Ctrl+K), a network picker, and the wallet button. Vault screens take the vault from `?vault=` and default to the owner's first field.

## Configuration

Chain settings live in one typed module, [`src/config/chains.ts`](src/config/chains.ts):

Set the optional public operator addresses in [`.env.example`](.env.example) to make the chain's Farmhand selectable in the permit picker. Leave them blank to enter the operator under **Adjust**.

| Chain | Id | Pre-configured |
| --- | --- | --- |
| Base | 8453 | USDC, NVDAc, AAPLc, TSLAc, GOOGLc (B20, 8 decimals); Chainlink USDC/USD, Coinbase NVDA and GOOGL feeds; sequencer uptime feed; Uniswap v3 SwapRouter02, QuoterV2 and the NVDAc/USDC 0.3% pool; v4 PoolManager, StateView, Quoter, and two exact PoolKeys (NVDAc/USDC behind the DynamicFee hook, hookless GOOGLc/USDC) |
| Hedera testnet | 296 | Chainlink BTC/USD, ETH/USD and USDC/USD testnet feeds; tUSDC and tWBTC demo tokens and the OracleSwapAdapter from environment variables; no sequencer feed |

AAPLc and TSLAc have no feed in config. The wizard requires the owner to enter a verified feed before whitelisting them with the oracle check on.

Deployment addresses come from `NEXT_PUBLIC_*` variables (see [`.env.example`](.env.example)): factories and their deploy blocks, the v3 and v4 adapters, the Hedera demo adapter and tokens, optional RPC URLs, and the default chain. Empty values mean "not deployed" and the UI says so. Malformed values are ignored and reported in a banner. Every `NEXT_PUBLIC_*` value ships in the browser bundle, so never put secrets there.

Vault discovery reads `VaultCreated(owner, vault)` events from the factory in bounded `eth_getLogs` chunks (`logChunkBlocks`), starting at the deploy block but never scanning more than `maxScanBlocks` per refresh.

### Vault origin

Owner actions are offered only for vaults the configured factory created. Vaults found in the owner's `VaultCreated` scan are verified by construction. A vault added by address, remembered in `localStorage`, or opened from a URL is checked first: the app looks up a `VaultCreated` event emitted by the configured factory that names the address, scanning from the factory's deploy block (at most 400 log requests). An address without contract code, without such an event, or with an event from another emitter is shown as unverified, with no owner actions. Look-alike contracts that copy the vault's ABI are therefore refused.

## Contract ABIs

`src/abi/generated/` holds the `FrogVault`, `FrogVaultFactory`, `UniswapV3Adapter` and `UniswapV4Adapter` ABIs copied from the Foundry build output. Regenerate them after contract changes:

```sh
(cd contracts && forge build)
(cd apps/web && pnpm sync-abis)    # or `pnpm check-abis` to fail on drift
```

The generated files are committed so the app builds without a Solidity toolchain. `OracleSwapAdapter` lives on the `feat/deploy-tooling` branch, so its custom errors are listed by hand in [`src/abi/index.ts`](src/abi/index.ts) and their selectors are tested against `cast sig`.

## What the app does

- **Farm map.** Select a plot with a pointer or keyboard. The selected-field pane shows its Chainlink USD estimate (or token balances), Farmhand, spend caps, budgets, remaining executions and UTC resets. A field shows the rate-limit scene when every enabled active grant has exhausted its current window. Larger farms show the four most relevant plots with active fields first. Open **+N more fields** or **List** to see every vault.
- **Vault detail.** Live balances with USD estimates from fresh Chainlink answers, each token's whitelist settings, adapters with **Disable adapter**, the factory origin, and grants from `getGrant` with a spend meter (spent against budget), an executions meter (remaining and reset time), expiry, revoked state, default-Farmhand eligibility and **Revoke**. Activity covers `Executed`, `GrantCreated`, `GrantRateLimitSet`, `GrantRevoked`, `TokenSet`, `AdapterSet`, `Withdrawn` and `OwnerCallExecuted`. A feature flag adds the separate signed-report ledger.
- **Permissions.** One owner transaction, `vault.multicall([setAdapter, setTokens, grant])`:
  1. Adapter address (pre-filled from config). The route format follows the adapter: a v3 packed path, an exact v4 PoolKey (with the hooks address and a warning for hooked and dynamic-fee pools), or the OracleSwapAdapter token pair.
  2. Token whitelist: per token, Chainlink USD feed (pre-filled), max spread (default 100 bps, cap 2,500), and max feed age (default 25 h). Disabling the oracle check sits under **Advanced** and needs an explicit confirmation.
  3. Grants: a buy and a sell field permit with operator, per-trade cap, budget, expiry, route, and a rate limit: **Max executions** (default 4) per window (1 h, 6 h default, 24 h, or a custom number of hours). Limits faster than 4 per 6 hours are flagged.
  4. Review: an exact preview of every call and field, including `maxExecutionsPerWindow`, `windowSeconds` and the `GrantRateLimitSet(grantId, max, window)` event each grant emits, raw route hashes with their decoded routes, per-call and full raw calldata, and the oracle floor for one max-size trade per grant from an `eth_call` of `multicall([...setup, priceFloor(...)])`. The preview also flags a grant that repeats an active one. Editing the form or rebuilding clears the acknowledgement, and a submitted batch needs a fresh preview.
- **Revoke.** Select loaded grants, or look up any grant by id (including grants older than the newest 50) and add it, then review `revoke(ids)` in a receipt with simulation.
- **Withdraw and owner calls.** `withdraw` reviewed in a receipt and simulated before signing. Under **Advanced**, the `ownerExecute` panel with warnings, decoding of common ERC-20 selectors, risk flags, raw calldata and a required `eth_call` simulation.
- **Revert decoding.** Simulation errors are decoded against FrogVault (including PriceFloor and OpenZeppelin errors) and every adapter, naming the contracts that declare the error. `RateLimited(windowResetsAt)` reads "rate limit reached; the window resets at …".

Model output, API responses, and operator requests never reach this app's signing paths. Every transaction the owner signs is built locally from form input and shown in full first.

## Demo mode

`NEXT_PUBLIC_DEMO_MODE=true` replaces every chain read with the staged prototype's sample farm ([`src/demo/fixture.ts`](src/demo/fixture.ts)): Clover Field, Oat Meadow, Reed Patch and South Acre, with USDC and NVDAc balances, buy and sell grants in active, revoked and expired states, an open rate-limit window, and on-chain style events. All identities are fake `0xde30…` addresses. The header shows a **DEMO DATA** tag, every screen shows a demo banner, no wallet connects, and nothing is signed or simulated. Previews can still be built locally.

## Feature flags

- `NEXT_PUBLIC_FEATURE_AGENT_PROPOSALS` (default `false`) is reserved for agent-proposed owner transactions ([design.md](../../design.md#agent-proposed-transactions-feature-flagged)). The slot in [`src/components/AgentProposals.tsx`](src/components/AgentProposals.tsx) renders nothing even when the flag is on.
- `NEXT_PUBLIC_FEATURE_FARMHAND_REPORTS` (default `false`) shows signed Farmhand reports in Activity. Set `NEXT_PUBLIC_INDEXER_URL` to the public read API base and allow the app’s origin in the indexer CORS configuration. When the URL is blank, the ledger says **Reports not connected**. Demo mode uses the shared signed vectors and shows verified, invalid and stale examples without an indexer.
- `NEXT_PUBLIC_DEMO_MODE` (default `false`), above.
- `NEXT_PUBLIC_SHOW_DESIGN_ROUTES` (default `false`) exposes `/style`, `/components` and `/index`.

The browser checks the reporter and operator signatures locally and reads the grant operator and revocation from the chain. The ledger pages through up to 20 entries at a time and marks the latest verified report stale after 15 minutes when no reporting interval is available. A report can be withheld by the indexer. Execution notes only appear with a matching on-chain event and do not supply executed amounts.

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

Start the demo on Base and run the keyboard acceptance script from `apps/web` with Python Playwright and Chromium available. The script checks focus, receipt order, and disabled demo signing at three viewport sizes. Screenshots go to `/tmp/ff-ui-refine/keyboard` by default.

```sh
NEXT_PUBLIC_DEMO_MODE=true NEXT_PUBLIC_SHOW_DESIGN_ROUTES=true NEXT_PUBLIC_DEFAULT_CHAIN_ID=8453 pnpm dev -p 3431
FF_PREVIEW=http://127.0.0.1:3431 python3 -I accessibility/keyboard.py
```
