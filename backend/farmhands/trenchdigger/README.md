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
- **How much is sold.** `sellSharePct` percent of the tokens held, rounded down, or all of them at 100. The sell grant
  and the vault's balance can make it smaller.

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

A take-profit hire adds one sell grant per asset. It is sized to the most of the asset the buy budget can buy at the
price when the owner hires, plus 10%, rounded up. The same number is the grant's total and its per-trade cap, so a
100% sale fits in one trade:

    size = ceil(buy budget × stable price × 10^asset decimals × 110 / (asset price × 10^stable decimals × 100))

A 200 USDC budget at $50,000 per BTC gives 440,000 raw units, 0.0044 BTC. If dips bring the average buy price more than
about 9% below the hire price, the position can outgrow the grant. The sale is then limited to the grant, and the owner
can top it up.

## Reason codes

| Code | When |
| --- | --- |
| `take-profit-waiting` | Holding a position below the line. Carries `upNowPct`, `targetPct`, `basis`, `value`, `avgCost`, `price`, `share`, `units`, `fills`. |
| `take-profit-sold` | The sale. Carries the same numbers. |
| `finished-took-profit` | After a sale with `stop`. No more buys of that asset. |
| `take-profit-rearm` | Past the line with `repeat`, waiting for a new buy. |
| `take-profit-pending` | A sale was sent and is not confirmed yet, for up to an hour. |
| `basis-invalid` | The fills do not add up to a position, so no sale is made. |
| `basis-unverified` | The runner could not match the fills with the chain before a sale. |

Percent numbers are in basis points (320 is 3.2%). USD numbers have 8 decimals. The shared test cases for the cost
math are in [schemas/farmhands/costbasis-vectors.json](../../../schemas/farmhands/costbasis-vectors.json).
