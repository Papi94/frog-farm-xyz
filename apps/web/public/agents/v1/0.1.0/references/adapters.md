# Building and proposing an adapter

An adapter is the contract a vault calls to swap. The vault trades only through adapters its owner enabled, and
only on routes a permission names. This page covers the one case where you build one yourself: the owner wants a
venue or an action that the verified manifest does not list for their chain.

**Testnet only.** An adapter Frog Farm has not reviewed may be built, deployed and proposed on Hedera testnet 296
and Base Sepolia 84532 only. Never on a mainnet. Frog Farm will not build an unreviewed adapter request for one.

**What you may ask for.** Exactly two things, and nothing else: the owner calling `setAdapter` to enable that one
adapter on their own vault, through `propose_adapter`, and a normal permission that uses it, through
`propose_permission`. Never ask for a token approval to the adapter, an `ownerExecute` call, a transfer, a
withdrawal, an oracle opt-out, a wider spread, another adapter, or any other owner transaction.

## When to build one

- Build one only when the owner wants a venue or action that no adapter in the verified manifest supports on their
  chain, and they agreed to it in this conversation. Explain the venue, the token pairs and why, in plain words.
- If a listed adapter can do the job, use it. Never build an adapter to get around a limit, the price floor, a
  route the owner did not grant, or any rule in `SKILL.md`.
- An adapter you build is outside the manifest. You may trade through it only after the owner enabled it on their
  own testnet vault and signed a permission that names it. Until both are on chain, hold. If the tools refuse it,
  hold and tell the user. Do not work around them.

## What still protects the vault

The vault checks the outcome of every swap from its own balances, so these hold for any adapter, even a hostile one:

- the vault approves exactly `amountIn` before the call and resets the approval to 0 after it;
- `OverSpent` rejects any extra `tokenIn` taken;
- `InsufficientOutput` requires the vault's `tokenOut` balance to rise by at least the larger of the operator's
  minimum and the Chainlink price floor, and at least 1. The price floor applies only while the price check is on
  for both tokens. On testnets the owner can turn it off per token. Then only the operator's minimum applies, and
  it must not be zero;
- the output must land in the vault, because the vault measures only its own balance;
- the per-trade cap, budget, rate window, end date and route hashes all apply, and execution is nonReentrant.

How much a bad adapter can keep inside a permission depends on the price check:

- **Price check on for both tokens:** at most the gap between the real price and the floor, about the two tokens'
  spreads, on volume up to the budget.
- **Price check off for either token:** everything above the operator's minimum on every trade. Only the per-trade
  cap and the budget bound the loss.

It can never withdraw. So an unreviewed adapter is for tokens whose price check is on, and nothing else:

- Never propose an unreviewed adapter, or a permission that uses one, for a pair where either token has its price
  check off. Check both tokens with `vault_status` or the vault's `getToken` before you build anything.
- If a token you need has its price check off, hold and tell the owner why. Never ask them to turn it on or off for
  you, and tell them never to approve an unreviewed adapter for a token whose price check is off.
- If the price check is turned off for a token after the owner approved your adapter, stop trading that pair
  through it, hold, and tell the owner.

## The rules every adapter follows

1. Implement `ISwapAdapter.swap` exactly: `swap(address,address,uint256,uint256,address,bytes)`, selector
   `0xb69cbf9f`.
2. Pay `msg.sender` only. The vault passes itself as `recipient`. Revert on any other recipient.
3. Pull exactly `amountIn` from the caller and check that exactly `amountIn` arrived, so fee-on-transfer input is
   refused.
4. Return any input the venue did not use to the caller, measured from the adapter's own balance, so stray dust is
   never paid out.
5. Validate the route: well formed, starting at `tokenIn` and ending at `tokenOut`.
6. Reset every venue approval to 0 after the swap. Keep no tokens and no allowances between calls.
7. No owner, no `set*` functions, no pause, no upgrade path, no proxy, no `DELEGATECALL`, no `CALLCODE`, no
   `SELFDESTRUCT`. Venue addresses are immutables set in the constructor.

The owner's browser checks rule 1 and rule 7 itself. An adapter that fails them is blocked and cannot be approved.

## 1. Copy the template

The template is `examples/adapters/template/` on the `main` branch of the Frog Farm repository:
`https://github.com/Papi94/frog-farm-xyz/tree/main/examples/adapters/template`. It is newer than the commit the
manifest pins for `frogfarm-agent`, so take it from `main`, note the commit you copied with `git rev-parse HEAD`,
and tell the user. It is a Foundry project with:

- `src/ISwapAdapter.sol`, the interface the vault calls, vendored unchanged. Never edit it.
- `src/TemplateUniswapV3Adapter.sol`, a minimal adapter that follows every rule above, for Uniswap SwapRouter02 and
  the `uniswap-v3-path` route encoding.
- `test/AdapterHarness.t.sol`, a harness that does what the vault does around every adapter call, and the tests
  the vault relies on.

Its README shows how to use it outside the repository. Start from the template and change as little as you can.
Every line you add is a line the owner has to trust.

## 2. Test

Point `_deployAdapter` and `_route` in the harness at your adapter, and make the mock router behave like your venue.
Then:

```sh
forge build
forge test
```

Every generic test must pass: output lands in the caller, the adapter pulls exactly `amountIn`, unused input is
refunded, no allowance is left, bad routes revert, and the code has no proxy slots, admin functions or dangerous
opcodes. Never delete or weaken a test to make the suite pass. Show the user the test summary.

## 3. Deploy on a testnet

- The user deploys, in their own terminal, with a Foundry keystore account they created. Forge asks them for the
  password. You never see, handle or ask for a key, password, seed phrase or keystore, and never put a key file
  path on a command line.
- Use a new, low-balance testnet wallet, never the vault owner wallet. The adapter has no owner, so the deployer
  gets no power over it.
- Give the user the exact command from the template README, with the venue address filled in, and ask them to
  paste back the adapter address and the creation transaction.
- On Hedera testnet, there is no SwapRouter02. The template README says what to change for SaucerSwap V2.

## 4. Verify the source

Verify on Sourcify from the same project, with the same compiler settings:

```sh
forge verify-contract <adapter> src/TemplateUniswapV3Adapter.sol:TemplateUniswapV3Adapter \
  --chain <chainId> --verifier sourcify \
  --constructor-args $(cast abi-encode "constructor(address)" <router>)
curl -s https://sourcify.dev/server/v2/contract/<chainId>/<adapter>
```

`match` must be `exact_match` or `match`. If it is anything else, stop: an unverified adapter is blocked. The
source link for the proposal is `https://repo.sourcify.dev/<chainId>/<adapter>`. HashScan shows the same result
for Hedera testnet.

## 5. Propose it with propose_adapter

`propose_adapter` signs an `AgentProposal` of kind `adapter.enable` with the operator key, through the same request
pipeline as `propose_permission`, and returns an `/inbox/#…` link for the owner. In practice mode it sends nothing
and `submission.status` is `practice-skipped`. The signed payload follows
`schemas/byo/proposal.adapter.enable.v1.schema.json` and has exactly these fields:

| Field | Value |
|---|---|
| `schemaVersion` | `"1"` |
| `kind` | `adapter.enable` |
| `chainId` | the vault's chain, 296 or 84532. It must equal the signed request's chain |
| `vault` | the owner's vault address. It must equal the signed request's vault |
| `adapter` | the deployed adapter address. Never the vault and never one of the pair tokens |
| `codehash` | `0x` and 64 lowercase hex digits, the keccak256 of the adapter's runtime code. Never zero and never the hash of empty code |
| `sourceUrl` | the Sourcify link from step 4. `https` only, at most 512 characters |
| `routeEncoding` | `uniswap-v3-path` or `custom` |
| `routeVectors` | optional, 1 to 8 unique lowercase hex routes you will use. Required when `routeEncoding` is `custom` |
| `pairs` | 1 to 4 unique `{tokenIn, tokenOut}` items, with `tokenIn` and `tokenOut` different |
| `purpose` | plain text, 1 to 140 characters, saying what it is for. No control or bidirectional characters, no `<` or `>` |

The tool's arguments are `adapter`, `sourceUrl`, `routeEncoding`, `pairs` and `purpose`, all required, and
`routeVectors` and `vault`, optional. A `vault` you pass must be the server's `--vault`. `frogfarm-agent` fills in
`chainId` and `vault` from its `--chain` and `--vault`, and reads the adapter's runtime code at the latest block to
compute `codehash` itself. Pair tokens must be tokens the manifest pins for this chain. With `uniswap-v3-path`,
each route vector must run from one pair's `tokenIn` to its `tokenOut`. The CLI form is:

```sh
frogfarm-agent propose adapter --chain 84532 --vault 0xVAULT --adapter 0xADAPTER \
  --source https://repo.sourcify.dev/84532/0xADAPTER --route-encoding uniswap-v3-path \
  --pair 0xTOKENIN:0xTOKENOUT --purpose "Trade tUSDC for tWBTC through my pool"
```

Repeat `--pair` for each pair, up to 4, and `--route-vector 0x…` for each route vector. If the tool answers
`tool-not-built`, this build does not have it: tell the user and stop.

The tool refuses before signing anything with these codes:

- `adapter-no-code`: there is no code at the address on this chain. Check the address and the chain.
- `adapter-is-vault`, `adapter-is-token` or `adapter-is-agent`: the address is the vault, a pinned token, or one of
  your own or a house operator's addresses. You have the wrong address.
- `adapter-enabled`: the vault already has this adapter enabled. Propose a permission that uses it instead.
- `token-not-pinned`: a pair token is not in the manifest for this chain.
- `invalid-arguments`: an argument breaks a rule above. The result names the field.

In live mode, request intake reads the code again and can reject the request. Fix the cause, and never resend the
same request unchanged:

- `adapter-no-code`: there is no code at the adapter address.
- `adapter-codehash-mismatch`: the code at the address changed since you proposed it. Stop and tell the user.
- `payload-invalid`: a field breaks a rule in the table above, `chainId` and `vault` differ from the request, or
  the adapter is one of the vault's tokens.

Then, separately, call `propose_permission` for a permission that names the adapter, its routes and its limits.
Start from the Careful preset, with an end date at most 7 days away.

## What the owner sees and approves

The request appears under Agent requests: "Your agent wants to add a new way to trade:" and your purpose line.
The browser trusts nothing in your bundle and runs every check itself:

- a. code exists at the address and its codehash matches;
- b. the source is verified on Sourcify, with a link to read it;
- c. it is not a proxy and has no `DELEGATECALL`, `CALLCODE` or `SELFDESTRUCT`;
- d. it has no owner, upgrade, `set*` or pause functions, a heuristic and labelled as one;
- e. it has the exact `swap` selector;
- f. on Base Sepolia, a simulated swap through a vault-shaped call pays the caller and meets the floor. On Hedera
  testnet this check is skipped and labelled.

The card shows a tier: Reviewed by Frog Farm, if the signed manifest lists the adapter; Not reviewed, checks passed,
in amber; or Blocked, with no sign button, if any check failed. An unreviewed adapter also shows the risk in
numbers: with the price check on, it can keep up to about the spread of every trade, at most the budget in total,
and it can never withdraw. Do not propose one for a token whose price check is off. The owner should not approve
one for such a token.

Approving signs one transaction to the owner's own vault, `setAdapter(adapter, true)`, after the owner types the
adapter's short address. The permission that uses it is a separate approval with its normal limits.

## After approval

- Frog Farm watches the adapter's codehash. If it ever changes, the indexer flags `adapter-changed`. Hold at once,
  stop trading through it, and tell the user. The owner's inbox offers "Disable adapter", which is
  `setAdapter(adapter, false)` and stops every permission that uses it.
- To fix a bug, deploy a new adapter and propose it again. The old address stays as it was until the owner
  disables it.
- If the owner dismisses the request, do not send it again unchanged.
