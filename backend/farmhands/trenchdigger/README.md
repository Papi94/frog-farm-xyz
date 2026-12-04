# Trench Digger

Trench Digger buys dips. It buys when the price is down a set amount over 24 hours, or a set distance below its
recent high or average. A cooldown and a daily limit pace the buys, and the permit caps every buy. The full design is
in [design.md](../../../design.md), under "Trench Digger" and "Trench Digger exit".

## How it ends

At hire time the owner picks an ending, the `exit` setting in `trench-digger.v2`.

**Hold (the default).** Trench Digger buys dips until the budget is used, then holds what it bought until the owner
withdraws. It never sells. The hire creates no sell grant, so a sale is impossible. Settings written as
`trench-digger.v1` work this way.

**Take profit.** The owner sets three things:

- `upPct`, a whole number from 5 to 500: how far up the position must be;
- `sellSharePct`, 25, 50, or 100: how much of the position to sell;
- `after`, `stop` or `repeat`: what happens after the sale.

When Trench Digger's own position in an asset is worth at least `upPct` percent more than it cost, Trench Digger sells
`sellSharePct` percent of that position back to the stable token. The sale goes through the same checks as every
trade: the fresh Chainlink price, the vault's price floor, a simulation, and the grant limits.

- With `stop`, Trench Digger then buys no more of that asset. The journal says "Finished: took profit on BTC".
- With `repeat`, it keeps buying dips with the rest of the budget. The next sale waits until it has made at least one
  new buy, so it never sells the rest down at the same price.

Each asset in a basket has its own position, sale, and finish.

## The rule, in numbers

- **Only its own trades count.** The position and its cost come from Trench Digger's own fills of that asset in that
  vault: the `Executed` events of its own grants. Tokens the owner deposited never count, and a sale never sells more
  than Trench Digger bought and still holds.
- **Cost is the average cost.** With no sales, the cost per token is the stable paid divided by the tokens received,
  using the exact amounts on chain. Those amounts already include slippage and the adapter's fee. Gas is paid by the
  operator, not the vault, so it is not counted.
- **A sale keeps the average.** Selling part of the position removes that part of the cost, rounded down, so the cost
  left over is never too low. The profit on a sale is what it brought in minus the cost it removed.
- **Up how much.** The position's value is the tokens held times the fresh Chainlink price of the asset. Its cost is
  valued with the stable's Chainlink price. The sale is due when value × 100 ≥ cost × (100 + `upPct`), compared
  exactly with whole numbers.
- **How much is sold.** `sellSharePct` percent of the tokens held, rounded down, or all of them at 100. If the sell
  grant's per-trade limit makes one sale smaller, the rest sells on the next ticks while the price stays above the line.
  The journal says how much is sold and how much is left. Trench Digger is not finished until all of it is sold.
- **Never twice.** If a sale was sent and its outcome is not known yet, nothing else is sold. The runner reads that
  sale's receipt each tick and counts it once it lands. After 10 minutes the journal names the transaction and how
  long it has waited. If the transaction was dropped and the operator's account has since used its nonce for another
  transaction, it can never land, and the runner clears it by itself once it has seen that twice, at least 5 blocks
  apart. Every transaction is written to the unit's send log before it is sent, so even a crash right after a sale
  cannot make the runner forget it. If it is still waiting in the network, the
  operator can replace it with another transaction of the same nonce, and the runner clears it on the next tick.
- **New settings start fresh.** Sales made under earlier settings stay in the position, but they are not part of the
  sale in progress. New owner settings can start one new take-profit on what is left. They never make a finished or
  partly done sale sell more than its own target.

For example, Trench Digger buys 10 USDC of BTC at $50,000 and gets 0.000199 BTC after the 0.5% test-market fee. At
$52,000 the position is worth $10.348, up 3.48%, and the journal says "Up 3.48% on tWBTC. Selling 50% at +10%." At
$56,000 it is worth $11.144, up 11.44%, past the 10% line, so it sells half: 0.0000995 BTC.

## What never changes a sale

- No model is asked. The decision model only ever checks buys, and it cannot start, change, or stop a sale.
- The News Gate, the cooldown, and the daily limit hold buys only.
- A stale price holds. If the Chainlink price is old, or Coinbase and Chainlink disagree by more than the owner's
  limit, Trench Digger holds.

## Checking the numbers before a sale

Before every sale the runner checks its record of past fills against the indexer. It compares the number of fills,
the exact amounts, and a fingerprint of their transaction hashes. This takes one local read and no chain calls. If
anything differs, even by one unit, the sale holds with `basis-unverified`. The runner then reads the vault's fill
events from the chain, starting after the last point where the two agreed, and sells only once the runner, the
indexer, and the chain all agree. If the indexer is down, sales hold and buys go on.

## The sell grant

A take-profit hire adds one sell grant per asset. First take the amount of the asset the whole buy budget buys at the
price when the owner hires:

    at hire = buy budget × stable price × 10^asset decimals / (asset price × 10^stable decimals)

The grant's per-trade limit is 110% of that and its total is 200%, each rounded up. A 200 USDC budget at $50,000 per BTC
gives a per-trade limit of 0.0044 BTC and a total of 0.008 BTC. The total covers everything the budget can buy at an
average price down to half the hire price. A big exit can take a few sales. If the price fell even further, Trench
Digger sells what the grant allows and then holds with `sell-permission-too-small`, so the app can ask the owner to
raise the sell limit.

## Reason codes

| Code | When |
| --- | --- |
| `take-profit-waiting` | Holding a position below the line. Carries `upNowPct`, `targetPct`, `basis`, `value`, `avgCost`, `price`, `share`, `units`, `fills`. |
| `take-profit-sold` | The sale. Carries the same numbers. |
| `finished-took-profit` | After a sale with `stop`. No more buys of that asset. |
| `take-profit-partial` | Part of a sale is done. Carries `target`, `sold`, and `remaining`. Not finished. |
| `sell-permission-too-small` | The sell grant has nothing left for the rest. Carries `need` and `allowed`. |
| `take-profit-rearm` | Past the line with `repeat`, waiting for a new buy. |
| `take-profit-pending` | A sale was sent and its outcome is not known yet. Nothing else is sold. |
| `sale-pending-unknown` | The same, after 10 minutes. Carries `tx` (the hash without `0x`), `age`, and `sent`. |
| `basis-invalid` | The fills do not add up to a position, so no sale is made. |
| `basis-unverified` | The runner could not match the fills with the chain before a sale. |

Percent numbers are in basis points (320 is 3.2%). USD numbers have 8 decimals. The shared test cases for the cost
math are in [schemas/farmhands/costbasis-vectors.json](../../../schemas/farmhands/costbasis-vectors.json).
