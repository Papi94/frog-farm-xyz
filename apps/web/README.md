# Frog Farm web app

Next.js (App Router, TypeScript) app for vault owners: the farm map, vault details, vault creation, the one-transaction setup wizard, owner tools, and Farmhand parameters. It uses wagmi v2, viem, and TanStack Query with injected wallets only (browser extensions and EIP-6963 providers), so no WalletConnect project id is needed.

## Requirements

- Node.js 20.9 or later (tested with 20.13.1)
- pnpm 10

## Commands

```sh
cd apps/web
pnpm install
cp .env.example .env.local   # fill in deployed addresses
pnpm dev                     # http://localhost:3000
pnpm lint                    # ESLint, zero warnings allowed
pnpm test                    # Vitest unit tests
pnpm build                   # production build
pnpm typecheck               # tsc --noEmit
```

## Configuration

Chain settings live in one typed module, [`src/config/chains.ts`](src/config/chains.ts):

| Chain | Id | Pre-configured |
| --- | --- | --- |
| Base | 8453 | USDC, NVDAc, AAPLc, TSLAc (B20, 8 decimals); Chainlink USDC/USD and Coinbase NVDA feeds; sequencer uptime feed; Uniswap v3 SwapRouter02, QuoterV2, the NVDAc/USDC 0.3% pool; v4 PoolManager, StateView, Quoter, and the DynamicFee hook (reference only) |
| Hedera testnet | 296 | Chainlink BTC/USD, ETH/USD, and USDC/USD testnet feeds; no sequencer feed; no tokens (add deployed test tokens as custom tokens in the wizard) |

AAPLc and TSLAc have no feed in config. The wizard requires the owner to enter a verified feed before whitelisting them with the oracle check on.

Deployment addresses come from `NEXT_PUBLIC_*` variables (see [`.env.example`](.env.example)): the factory and its deploy block, the swap adapter, optional RPC URLs, and the default chain. Empty values mean "not deployed" and the UI says so. Malformed values are ignored and reported in a banner. Every `NEXT_PUBLIC_*` value ships in the browser bundle, so never put secrets there.

Vault discovery reads `VaultCreated(owner, vault)` events from the factory in bounded `eth_getLogs` chunks (`logChunkBlocks`), starting at the deploy block but never scanning more than `maxScanBlocks` per refresh. Vaults outside that window can be added by address; vaults created in the app are remembered in `localStorage`.

## Contract ABIs

`src/abi/generated/` holds the `FrogVault` and `FrogVaultFactory` ABIs copied from the Foundry build output. Regenerate them after contract changes:

```sh
(cd contracts && forge build)
(cd apps/web && pnpm sync-abis)    # or `pnpm check-abis` to fail on drift
```

The generated files are committed so the app builds without a Solidity toolchain.

## What the app does

- **Farm map.** Each vault the connected owner created is a field tile. Each distinct grant operator is a Farmhand on that field, dimmed when all of its grants are revoked or expired.
- **Vault detail.** Balances for configured and granted tokens, each token's whitelist settings (feed, spread, max age, oracle check), adapters with a **Disable adapter** button (`setAdapter(adapter, false)`), grants from `getGrant` with spent vs budget, expiry, revoked state, default-Farmhand eligibility, and **Revoke** buttons, plus recent `Executed` events.
- **Create vault.** `factory.createVault(connectedAccount)`.
- **Setup wizard.** One owner transaction, `vault.multicall([setAdapter, setTokens, grant])`:
  1. Adapter address (pre-filled from config).
  2. Token whitelist: per token, Chainlink USD feed (pre-filled), max spread (default 100 bps, cap 2,500), and max feed age (default 25 h, the 24 h heartbeat plus 1 h). Disabling the oracle check sits under **Advanced** and needs an explicit confirmation that swaps then have no price protection and default Farmhands will refuse the token.
  3. Stock Trader grants: a buy grant (stable → stock) and a sell grant (stock → stable) with operator, adapter, per-trade cap, budget, expiry, and the v3 route `tokenIn | fee | tokenOut`.
  4. Review: an exact preview of every call (adapter, every `TokenConfig` field, every `GrantParams` field, raw route hashes with their decoded paths, per-call and full raw calldata). The app simulates the exact batch with `eth_call` from the owner and shows the oracle floor for one max-size trade per grant. It gets the floor by simulating `multicall([...setup, priceFloor(nextGrantId + i, maxAmountPerTrade)])`, so the number comes from the vault's own logic. The preview also flags a new grant that repeats an active grant for the same operator, adapter, and token pair, since that adds a second budget. Editing the form or rebuilding the preview clears the acknowledgement. Once the wallet returns a transaction hash, the batch needs a fresh preview before it can be signed again, even if the receipt could not be read.
- **Owner tools.** Withdraw (simulated before signing). Under **Advanced**, an `ownerExecute` panel with warnings, per-call decoding of common ERC-20 selectors, risk flags (transfers or approvals to other addresses, unlimited approvals, unknown selectors, native value), raw calldata, and a required `eth_call` simulation before signing.
- **Farmhand parameters.** A form generated from the Stock Trader v1 JSON schema. The values are off-chain operating parameters saved in this browser; they are not signed and cannot widen a grant.

Model output, API responses, and operator requests never reach this app's signing paths. Every transaction the owner signs is built locally from form input and shown in full first.

## Farmhand schema

The Stock Trader v1 parameter schema is a minimal local copy at [`src/farmhands/stock-trader.v1.json`](src/farmhands/stock-trader.v1.json), because `schemas/` has no published Farmhand schemas on this branch yet. When `schemas/` provides the canonical file, point the import in [`src/farmhands/schema.ts`](src/farmhands/schema.ts) at it and delete the local copy. The form renderer supports a deliberately small JSON Schema subset (flat object; string with `enum`/`pattern`/length; integer and number with bounds; boolean) and rejects schemas that use anything else, so it never ignores a constraint silently.

## Feature flags

`NEXT_PUBLIC_FEATURE_AGENT_PROPOSALS` (default `false`) is reserved for agent-proposed owner transactions ([design.md](../../design.md#agent-proposed-transactions-feature-flagged)). The slot in [`src/components/AgentProposals.tsx`](src/components/AgentProposals.tsx) renders nothing even when the flag is on. The guardrails listed in the design come first.

## Artwork

`public/art/` holds neutral placeholder SVGs for fields and Farmhands. See [`public/art/README.md`](public/art/README.md) for the expected filenames and sizes for the team's own artwork.

## Tests

`pnpm test` covers:

- v3 route encoding and hashing, checked byte for byte against `abi.encodePacked` and `cast keccak`
- `setTokens`, `grant`, `multicall`, `ownerExecute`, and `priceFloor` encoding against `cast calldata`, with grant validation that mirrors the vault
- preview formatting (exact text for the Stock Trader batch, warnings for disabled oracle checks, wide spreads, and unknown addresses)
- wizard rules, including the required confirmation for a disabled oracle check
- transaction submission: an in-flight guard against double clicks, and a submitted but unconfirmed transaction counts as sent so its batch cannot be re-signed blindly
- duplicate active grant warnings, grant status (active, expired, revoked), and default Farmhand eligibility
- log-scan chunking, owner-call parsing and risk flags, revert decoding, and the parameter schema validator
