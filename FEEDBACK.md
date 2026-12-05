# Uniswap developer feedback

Frog Farm is a vault that lets owners hire automated agents, called Farmhands, under on-chain permits. An agent can swap only through owner-enabled typed adapters, only on routes the owner allowlisted by hash, and, for tokens with the price check on (the default), never below a Chainlink price floor. Uniswap is the swap venue on Base Sepolia; on Base mainnet, which is not deployed, we have only fork-tested it. This file records what we hit while building that during ETHGlobal Agentic Markets, 4 to 6 December 2026.

## What we used

| Part of the stack | Where | How |
| --- | --- | --- |
| v3 SwapRouter02 `exactInput` | [`UniswapV3Adapter.sol`](contracts/src/adapters/UniswapV3Adapter.sol) | Exact-input swaps on a packed v3 path. Recipient fixed to the calling vault. |
| v4 PoolManager `unlock` and `swap` | [`UniswapV4Adapter.sol`](contracts/src/adapters/UniswapV4Adapter.sol) | Single-hop swaps on one exact `PoolKey`, without the Universal Router or Permit2. |
| v3 QuoterV2 `quoteExactInput` | [`routeAvailability.ts`](apps/web/src/lib/routeAvailability.ts) | Before the owner signs a permit, the browser compares the quote with the vault's price floor at the same block. |
| Trading API `POST /v1/quote` | [`route.go`](backend/internal/route/route.go) | Quote only, advisory. A CLASSIC, v3-only route is converted to a packed path. We never call `/swap`. The client is unit-tested against the documented response shape and has not run against the live API (see item 2). |
| Live Base pools in fork tests | [`contracts/test/fork/`](contracts/test/fork) | NVDAc/USDC on v3, and on v4 behind the DynamicFee hook and without hooks, at a pinned block. |
| Base Sepolia v3 | [`deploy/records/84532`](deploy/records/84532) | Factory and `UniswapV3Adapter` deployed against SwapRouter02 `0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4`. Our own tUSDC/tWBTC pool [`0x4561…2321`](https://sepolia.basescan.org/address/0x4561155Fb461E7556006aA4172EC57a90CBb2321) was added in PR #71, merged on 4 December. Swaps through it: [`0x718114…9fc2`](https://sepolia.basescan.org/tx/0x7181143ad4bc65507a049cb8e86e3582d4bfd5b43756d52b58f7cf7efb319fc2), [`0x64f04f…9ba9`](https://sepolia.basescan.org/tx/0x64f04f4da4d292cd8eec565a08aa20dfdc74093f90e688745e6c0dfb9fb79ba9) and [`0x7ba9ea…ada9`](https://sepolia.basescan.org/tx/0x7ba9ea63dd31513f0a0510f09a5c85c9824f5f8ea8663bd42b4056baf65aada9). |

## What worked well

- **The packed v3 path suits allowlisting by hash.** A route is one canonical byte string, so the vault can store `keccak256(route)` in the owner's grant and check it at execution. The adapter validates the path's ends in three lines ([`UniswapV3Adapter.sol#L55-L57`](contracts/src/adapters/UniswapV3Adapter.sol#L55-L57)), and the Go and TypeScript encoders apply the same length rules.
- **SwapRouter02 takes an explicit recipient and minimum output.** The adapter sets the recipient to the calling vault and passes the vault's oracle floor as `amountOutMinimum`. A contract caller needs no Permit2. Approvals are scoped to one trade and reset to zero afterwards.
- **v4 `unlock` is a clean primitive for a narrow adapter.** A single-hop adapter that pays only what the swap owes and returns unused input took about 150 lines. `abi.encode(PoolKey)` is a fixed 160 bytes, so a grant pins the exact pool, including its fee and hooks contract.
- **Forking live Base pools worked.** Foundry fork tests against the v3 and v4 NVDAc/USDC pools showed delivery to the vault, rejection below the oracle floor, rejection of ungranted routes, and revocation, all at a pinned block.
- **The docs can be read by agents.** `developers.uniswap.org/llms.txt` and the `.md` version of each page let our agents read the supported-chains table directly instead of scraping HTML.

## Problems we hit

### 1. Base Sepolia's public v3 pools are far from the Chainlink price

The vault enforces a minimum output from the owner's Chainlink feeds less a spread (100 bps per token by default, so 200 bps for a pair). On Base Sepolia, buys through the public USDC/WETH pools fail that floor at every fee tier, so a correct integration looks broken.

A read-only check at block 67,451,062 (2026-12-04 19:21 UTC): Chainlink ETH/USD on Base Sepolia read $1,556.43, and Coinbase's ETH-USD ticker read $1,554.65 at the same time. QuoterV2 `quoteExactInputSingle` on the four USDC/WETH pools gave:

| Fee tier | 10 USDC buys WETH at | Share of the Chainlink value | 0.001 WETH sells at | Share of the Chainlink value |
| --- | --- | --- | --- | --- |
| 100 | $3,805 per ETH | 41% (below the floor) | $3,524 per ETH | 226% |
| 500 | $4,395 per ETH | 35% (below the floor) | $3,255 per ETH | 209% |
| 3000 | $4,066 per ETH | 38% (below the floor) | $4,040 per ETH | 259% |
| 10000 | $15,050 per ETH | 10% (below the floor) | $1,908 per ETH | 123% |

Buys get far less than the Chainlink value and sells get more, at every fee tier, so the pools are mispriced rather than merely shallow. Quotes this small in thin testnet pools are noisy, though, as the spread of the sell prices across tiers shows, so treat the per-tier numbers as rough. Because sells clear any oracle check, a setup that is broken for buys can look healthy. Our web app reports the result on the permit review ([`routeAvailability.ts#L30-L107`](apps/web/src/lib/routeAvailability.ts#L30-L107)), and we deployed our own test pool to show a working swap (see below).

**Suggestion:** state on the deployments page that testnet pools are not kept near a reference price. Better still, keep one priced pair per testnet, such as a faucet token pair with liquidity rebalanced against Chainlink, so integrators can test price-bounded swaps.

What creating our own pool involved (PR #71, merged on 4 December): two demo tokens; the v3 `NonfungiblePositionManager`'s `createAndInitializePoolIfNecessary` for a tUSDC/tWBTC 0.05% pool, initialized at a `sqrtPriceX96` computed from Chainlink BTC/USD over USDC/USD in a Foundry script; full-range liquidity (ticks ±887,270 for tick spacing 10); and a higher `observationCardinalityNext` for later TWAP reads. Buys and sells through `UniswapV3Adapter` then cleared the vault's floor.

A pool like this is only correct at the moment it is created, because nothing moves it when the oracle moves. Before we added a keeper, ours had drifted 269 bps from Chainlink at block 67,465,929, past the 200 bps the vault allows for the pair. On testnet, a keeper re-centres our pool to Chainlink every minute, in steps of at most 0.4%, standing in for arbitrageurs that don't exist on testnet (added in PR #71). Guidance or a template for keeping a testnet pool near a reference price would save every team from building its own.

### 2. Trading API: testnets are listed, but we never ran it live

The [supported chains page](https://developers.uniswap.org/docs/trading/swapping-api/supported-chains) lists Base Sepolia (84532), Ethereum Sepolia and Unichain Sepolia as testnets that are "accessible via the API". It also says only Ethereum Sepolia and Unichain Sepolia appear in the Uniswap web interface. We could not compare Base Sepolia pools in the web app for that reason.

We built the `/v1/quote` client against the documented response shape, but we never ran it with a live key during the event. Our test fixtures were written by hand ([`backend/internal/route/testdata/README.md`](backend/internal/route/testdata/README.md)), and the Base Sepolia config uses static routes only. With the pool prices in item 1, a Base Sepolia quote would not have changed whether a buy cleared the floor.

What made the API a partial fit for a vault:

- `/swap` returns Universal Router calldata for the swapper. A vault that must fix the recipient, enforce its own floor, and allow only hashed routes cannot forward that calldata, so we use `/quote` and rebuild the route ourselves ([`route.go#L120-L160`](backend/internal/route/route.go#L120-L160)).
- Only a single-path, v3-only CLASSIC route converts to a packed path. v4 hops, split routes and UniswapX quotes fall back to static routes.
- The route arrives as a list of pool hops, not as the bytes a router takes. We convert hop by hop and check every token address and fee.

**Suggestion:** an optional route format that returns the exact router input (the packed v3 path, or the v4 `PoolKey` or `PathKey[]`) with no calldata, for contracts that execute through their own adapter. Full example responses for each routing type, which can be read without a key, would also help integrators test parsers before getting access.

### 3. Route encodings have no shared names

The same packed v3 path is `path` in the v3 router and Quoter ABIs, the result of `encodeRouteToPath` in the v3 SDK, and a list of `v3-pool` hops in the Trading API. v4 adds `PoolKey` and `PathKey`. Without a canonical name for each encoding, we named ours twice: `v3-path` and `v4-poolkey` in Go ([`encoding.go#L18-L27`](backend/internal/route/encoding.go#L18-L27)), and `uniswap-v3-path` and `uniswap-v4-poolkey` in TypeScript ([`route.ts#L113`](apps/web/src/lib/route.ts#L113)). That mismatch is our own bug, but a shared vocabulary in the docs would have prevented it.

**Suggestion:** give each route encoding a stable name and byte layout on one docs page, and use the same names in the SDKs and the Trading API.

### 4. Smaller things

- **SwapRouter02's `ExactInputParams` has no `deadline`.** The original SwapRouter's struct has one, so an ABI copied from the wrong router gives a different selector and the call reverts. We wrote the interface by hand ([`UniswapV3Adapter.sol#L8-L18`](contracts/src/adapters/UniswapV3Adapter.sol#L8-L18)) and enforce deadlines in the vault. The deployments tables could name the router at each address and link its exact ABI.
- **QuoterV2 is not `view`.** viem's typed `readContract` rejects it, so the browser encodes the call and uses a raw `eth_call` ([`routeAvailability.ts#L55-L60`](apps/web/src/lib/routeAvailability.ts#L55-L60)). It is documented, but it surprises every new integrator.
- **One address, different contracts.** `0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24` is UniswapV3Factory on Base Sepolia and UniswapV2Router02 on Base mainnet. Read-only calls show it: on Base Sepolia it answers the v3 factory's `feeAmountTickSpacing(500)` and `getPool(…)`; on Base mainnet its `factory()` returns `0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6`, a factory with more than three million v2 pairs (`allPairsLength()`). It is easy to mix up when copying between chain configs. Our configs now check the factory through `SwapRouter02.factory()`.
- **v4 hook risk is hard to see from a `PoolKey`.** Most Coinbase stock/USDC v4 pools on Base mainnet use a DynamicFee hook whose owner can set a fee close to 100%. Nothing in the key, the Quoter or the API says how far a hook can move the price. Our v4 adapter therefore relies on the vault's oracle floor for any hooked pool ([`UniswapV4Adapter.sol#L14-L28`](contracts/src/adapters/UniswapV4Adapter.sol#L14-L28)). Hook metadata, such as fee bounds and owner powers, in the API or a registry would help automated agents avoid these pools.

## Summary of requests

1. A reference-priced pool on each testnet, or a clear note that testnet pools are not priced.
2. A Trading API route format with the exact router input for contracts with their own adapter, and example responses that can be read without a key.
3. Canonical names and byte layouts for route encodings, shared across the docs, SDKs and API.
4. Exact router ABIs on the deployment pages, and a warning when one address holds different contracts on different chains.
5. Hook metadata for v4 pools on the chains the API covers.
