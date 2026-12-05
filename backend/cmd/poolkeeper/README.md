# poolkeeper (testnet only)

On testnet, a keeper re-centres our pool to Chainlink every minute, in steps of at most 0.4%, standing in for arbitrageurs that don't exist on testnet.

Frog Farm's Base Sepolia tUSDC/tWBTC Uniswap v3 pool (`deploy/records/84532/uniswap-pool-*.json`) was seeded at the Chainlink price. Nobody arbitrages a testnet pool, so it drifts whenever Chainlink moves, and the vaults' unchanged Chainlink floor then rejects trades through it. `poolkeeper` is one run of the missing arbitrageur, and a systemd timer runs it every minute. It uses a dedicated keeper wallet that holds only minted test tokens and a little gas; it is never the deployer.

Each run:

- reads `slot0` and the two tokens' Chainlink USD feeds;
- when the pool is more than `-threshold-bps` (30) away, swaps through SwapRouter02 `exactInputSingle` with `sqrtPriceLimitX96` at the Chainlink price, or at most `-step-bps` (40) from the current price, so it stops exactly there. A larger gap closes over several one-minute runs, and the spot never jumps further than one step from its own time-weighted average;
- caps each run at `-run-bps` (2%) and each UTC day at `-day-bps` (10%) of the pool's reserve of the input token, and spends at most `-day-gas-eth` (0.0001 ETH, about 130 swaps at 0.006 gwei) of gas per UTC day;
- approves SwapRouter02 for exactly the swap's input, and resets every router allowance to zero after the swap, on failure too, and at the start of each run, so the keeper key never leaves a standing approval;
- never trades while the house operator has a pending transaction, or within `-guard` (45 s) of a fleet tick the indexer heartbeat announces; it waits at most `-max-wait` (50 s), so runs never overlap;
- logs every run as JSON and keeps the day's totals in `-state`. Before it sends anything for a swap it saves a reservation of the swap's input there (`pendingSwaps`, with the swap's hash and nonce saved just before its broadcast). The daily cap counts open reservations as spent. A mined swap turns its reservation into spent input; a swap proven never broadcast, or reverted, releases it; an unknown outcome (a crash, a failed save, a receipt timeout) keeps it counted for that UTC day, and a later run settles it from the receipt. If the reservation cannot be saved, nothing is sent.

Re-centring swaps move the tick, so they also write the pool's oracle observations (cardinality 100) for TWAP readers. Inside the band, the keeper still re-centres when the last observation is older than `-observe-seconds` and the move would change the tick.

```sh
KEEPER_KEY_FILE=/path/key poolkeeper -chain-config config/base-sepolia.json \
  -pool 0x4561155Fb461E7556006aA4172EC57a90CBb2321 -router 0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4 \
  -operator 0x8959eCE1CC5B6B330598141D82258E96c45Fd05b -indexer http://127.0.0.1:8788 -state state.json [-dry-run]
```

`frogfarm-poolkeeper@.service` and `.timer` in this directory are the units the hosted box runs, as `frogfarm-poolkeeper@84532`.
