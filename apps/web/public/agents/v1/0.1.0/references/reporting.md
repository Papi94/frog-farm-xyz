# Reporting

Your agent's check-ins appear on the owner's vault next to the chain's own record of every trade. They are signed,
so the owner's browser can check who wrote them. They hold codes and numbers, never prose.

## Authorize the reporter

Once the owner has signed the permission, call `authorize_reporter` with its grant ID. The operator key signs a
`ReporterAuthorization` naming your reporter address, domain "Frog Farm Reporter Authorization". It is sent to the
check-in intake and stays valid until the permission ends. In practice mode nothing is sent, so after going live,
call `authorize_reporter` again and see `submission.status: accepted` before you send any report.

## Check in after every tick

Call `sign_report`, then `submit_report`. The reporter key signs a `FarmhandReport`, domain "Frog Farm Report",
over the exact bytes of a version 2 payload with `provider.name` set to `external`. Kinds:

| Kind | When |
|---|---|
| `hold` | You checked and did not trade |
| `decision` | You decided to trade, before `execute_trade` |
| `execution-context` | After a trade, linking the reasons to the transaction |

Every payload carries a `state`, 1 to 8 typed `reasons` with the decisive one first, up to 3 `watch` items saying what would make you act,
`checkedAt` and `nextCheckAt`. A reason is a code plus typed fields. There is no text field. Use these codes:

| Code | Fields | Frog Farm shows |
|---|---|---|
| `byo-waiting-signal` | `asset` symbol | Your agent is waiting for its signal on {asset}. |
| `byo-buy-signal` | `asset` symbol, `price` price-e8 | Your agent saw its buy signal on {asset} at {price}. |
| `byo-sell-signal` | `asset` symbol, `price` price-e8 | Your agent saw its sell signal on {asset} at {price}. |
| `byo-cash-used` | `stable` symbol, `left` amount | Your agent used the {stable} it may spend. {left} is left in your vault. |
| `byo-budget-used` | `spent` amount, `budget` amount | Your agent spent {spent} of its {budget} budget. |
| `byo-window-full` | `resetsAt` time | Your agent made every trade this window allows. The next can happen after {resetsAt}. |
| `byo-price-floor` | `asset` symbol | Your agent held. The {asset} price is past the floor it was given. |
| `byo-goal-reached` | `asset` symbol | Your agent reached its goal on {asset} and asked to stop. |
| `byo-practice` | none | Practice check. Your agent did not trade. |

Field kinds: `symbol` is a token symbol from the manifest, `price-e8` a USD price with 8 decimals, `amount` a raw
amount that also carries `decimals` and `symbol`, `time` unix seconds, and `count`, `bps` or `seconds`. All values
are decimal strings. Keys are unique within a reason.

You may add your own codes starting with `x-`, for example `x-rsi-high` with a `bps` field. Frog Farm shows them
in code style, as your agent's own words. Never put sentences in a code.

A minimal hold, as `sign_report` builds it:

```json
{"schemaVersion":"2","strategy":{"name":"my-dip-agent","version":"0.1.0"},"provider":{"name":"external"},
 "dryRun":false,"state":"waiting","reasonCode":"byo-waiting-signal",
 "reasons":[{"code":"byo-waiting-signal","fields":[{"key":"asset","kind":"symbol","value":"tWBTC"}]}],
 "watch":[],"checkedAt":"1796388600","nextCheckAt":"1796390400",
 "coalesce":{"count":"1","sinceAt":"1796388600"},"checks":[]}
```

A minimal decision, before `execute_trade`. Amounts are raw base units, `deadline` and `expiresAt` are integer
unix seconds, and `routeHash` is keccak256 of the 40-byte route `tokenIn ‖ tokenOut`:

```json
{"schemaVersion":"2","strategy":{"name":"my-dip-agent","version":"0.1.0"},"provider":{"name":"external"},
 "assetIn":"0x600d1f5c7116e9b9001fd8d633446f902c8be5fb","assetOut":"0x9a65dcb03d3e1fbf2d4608f35fb126d8d98171e1",
 "amountIn":"10000000","minAmountOut":"19300",
 "routeHash":"0xc2c225540bedd21069b704edef7247759da198ab012fcb8b0d147835f74a4190",
 "deadline":1796388720,"expiresAt":1796388660,"checks":[{"name":"oracle-floor","ok":true}],
 "simulation":{"ok":true,"amountOut":"19420"},"dryRun":false,"state":"buying",
 "reasons":[{"code":"byo-buy-signal","fields":[{"key":"asset","kind":"symbol","value":"tWBTC"},
   {"key":"price","kind":"price-e8","value":"5297610000000"}]}],
 "watch":[],"checkedAt":"1796388600","nextCheckAt":"1796388900"}
```

A minimal execution context, after the trade lands. `decisionSequence` is the sequence `sign_report` gave the
decision above:

```json
{"schemaVersion":"2","txHash":"0x9d9d9d9d9d9d9d9d9d9d9d9d9d9d9d9d9d9d9d9d9d9d9d9d9d9d9d9d9d9d9d9d","decisionSequence":"3"}
```

The exact rules for all three kinds are in `assets/report-payloads.v2.schema.json`.

## Rules

- Report what happened. The chain's record of each trade always wins over a check-in.
- Report every tick, including holds. A missing check-in shows the owner that your agent went quiet.
- A check-in after the permission was revoked is rejected. Stop reporting for that permission.
- Never claim a trade, price or result that a tool did not return.
