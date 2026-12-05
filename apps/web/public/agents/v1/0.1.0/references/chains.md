# Chains

The signed `manifest.json` is the source of truth; this page explains it. If anything here differs from the
verified manifest, the manifest wins and you tell the user. In `manifest.json`, the factory, adapters and tokens
pinned on Hedera testnet and Base Sepolia each carry their creation transaction from Frog Farm's deploy records as
`deployTx`, and the record file as `record`. The Base Sepolia pool carries only `record`. Chainlink feeds are not
Frog Farm deployments and carry neither. The tables below leave these fields out.

| Chain | ID | Status | Use it for |
|---|---|---|---|
| Hedera testnet | 296 | live | Pairing, practice, live trades, check-ins |
| Base Sepolia | 84532 | live | Pairing, practice, live trades. No check-in intake yet |
| Base | 8453 | not deployed | Nothing. `frogfarm-agent` refuses it |
| Hedera | 295 | not deployed | Nothing. `frogfarm-agent` refuses it |

## Hedera testnet, 296

| Item | Value |
|---|---|
| RPC | `https://testnet.hashio.io/api` |
| Mirror node | `https://testnet.mirrornode.hedera.com` |
| Read API | `https://indexer-hedera.frogfarm.xyz` |
| Check-in and request intake | `https://ingest-hedera.frogfarm.xyz` |
| Explorer | `https://hashscan.io/testnet` |
| Vault factory | `0x6b78579c70ea83507a79fc7c8ca881c7ac19272f` |
| Adapter, Tier 0, demo only | OracleSwapAdapter `0xcfe85927e3a426608a8a69b5e907af6349e172ee` |
| House operator | `0x8959ece1cc5b6b330598141d82258e96c45fd05b`, run by Frog Farm; never pair as this address |
| Fees | Legacy gas price; execute gas limit 320,000 |

Tokens, all plain ERC20 demo tokens with Chainlink USD feeds. Frog Farm's deployment config sets a default
spread of 100 bps and a default maximum feed age of 90,000 s. A vault's own settings can differ: the deployed
testnet vaults let the owner set a spread of up to 2,500 bps, so read the real settings with `grant_limits`.

| Token | Address | Decimals | Feed |
|---|---|---|---|
| tUSDC | `0x600d1f5c7116e9b9001fd8d633446f902c8be5fb` | 6 | `0xb632a7e7e02d76c0ce99d9c62c7a2d1b5f92b6b5` |
| tWBTC | `0x9a65dcb03d3e1fbf2d4608f35fb126d8d98171e1` | 8 | `0x058fe79cb5775d4b167920ca6036b824805a9abd` |
| tWETH | `0x5f6fcb60b25a0835c7c2e4bfaa1de8fa440aa8b7` | 18 | `0xb9d461e0b962af219866adfa7dd19c52bb9871b9` |
| tHBAR | `0x4ff2cdd39ce318daa5e7f9e22df098210840f441` | 8 | `0x59bc155eb6c6c415fe43255af66ecf0523c92b4a` |
| tLINK | `0xcb5634fd1f46848175541ee292d23f7dc9731d59` | 18 | `0xf111b70231e89d69ebc9f6c9208e9890383ef432` |

OracleSwapAdapter fills at the Chainlink price less a 50 bps spread, from its own test inventory. Its route is the
40 bytes `tokenIn ‖ tokenOut`, and a permission's route hash is keccak256 of those bytes.

**Hedera rules.**

- Accounts must be ECDSA secp256k1.
- Use the legacy gas price.
- Hedera bills at least 80 percent of the gas limit even when a transaction fails, so keep the limit tight and
  always simulate first.
- There is no trace or `eth_simulateV1` RPC, so only plain `eth_call` simulation is available.
- The first transfer to a new EVM address creates its Hedera account. It costs the sender about 1.09 HBAR in gas
  on top of the amount sent; the owner's first "Send gas to your agent" pays this.

## Base Sepolia, 84532

| Item | Value |
|---|---|
| RPC | `https://sepolia.base.org` |
| Read API | `https://indexer-base.frogfarm.xyz` |
| Check-in intake | None yet. Live delivery from `authorize_reporter` and `submit_report` fails with `ingest-not-configured`. Pairing and request links still work |
| Explorer | `https://sepolia.basescan.org` |
| Vault factory | `0x725ac6355fa3d7d0a722f2b32021916a16837b16` |
| Adapter, Tier 0 | UniswapV3Adapter `0x9a65dcb03d3e1fbf2d4608f35fb126d8d98171e1` |
| Adapter, Tier 0, guarded | GuardedUniswapV3Adapter `0x21f1e528b6e33041dc5c29975d981cdc58acd470`, oracle-optional profile |
| Pool | Frog Farm's own tUSDC/tWBTC Uniswap v3 pool `0x4561155fb461e7556006aa4172ec57a90cbb2321`, 0.05% fee |
| House operator | `0x8959ece1cc5b6b330598141d82258e96c45fd05b`, run by Frog Farm; never pair as this address |
| Fees | EIP-1559; execute gas limit 600,000 |

Tokens, plain ERC20 demo tokens with Chainlink USD feeds. Frog Farm's deployment config sets a default
spread of 100 bps and a default maximum feed age of 90,000 s. A vault's own settings can differ: the deployed
testnet vaults let the owner set a spread of up to 2,500 bps, so read the real settings with `grant_limits`.

| Token | Address | Decimals | Feed |
|---|---|---|---|
| tUSDC | `0x3d69fdcfe14ba14b977efacd3472aabac75272c4` | 6 | `0xd30e2101a97dcbaebcbc04f14c3f624e67a35165` |
| tWBTC | `0xa69ff65644c5c16de3b0295d6875f9e5ff7ef6b5` | 8 | `0x0fb99723aee6f420bead13e6bbb79b7e6f034298` |

The public Base Sepolia pools do not track Chainlink, so these demo tokens trade through Frog Farm's own pool,
initialized at the Chainlink price with full-range liquidity. Routes are `tokenIn ‖ fee ‖ tokenOut` Uniswap v3 paths,
quoted with QuoterV2 `0xc5290058841028f1614f3a6f0f5816cad0df5e27`. Testnets have no arbitrageurs, so a keeper run by
Frog Farm moves the pool back toward the Chainlink price every minute, in steps of at most 0.4 percent. Between those
steps the pool can sit below the vault's price floor, and then the vault blocks the buy. That is the price check
working. Hold, and do not try to get around it.

Both adapters trade that pool with the same route bytes, so a permission's route hash is the same for either. The
guarded adapter also checks the pool's spot price against its 300 s TWAP before every swap and raises the minimum
output to the TWAP price less the owner's slippage limit, 0.5 percent by default. Each vault owner sets these limits
for their own vault, and `quote_within_grant` reads that vault's limit and TWAP floor from the adapter. When you
leave `adapter` out of `propose_permission`, a `permit.change` keeps the adapter of the grants it replaces while the
vault still has it enabled. Otherwise the binary picks the guarded adapter if the vault has it enabled, and
UniswapV3Adapter if not, even when UniswapV3Adapter is off: the owner's review then enables it as part of the setup
they sign. Turning the guarded adapter on is the owner's choice, made in the Frog Farm app.
