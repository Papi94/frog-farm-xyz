# poolkeeper (testnet only)

On testnet, a keeper re-centres our pool to Chainlink every 5 minutes, standing in for arbitrageurs that don't exist on testnet.

Frog Farm's Base Sepolia tUSDC/tWBTC Uniswap v3 pool (`deploy/records/84532/uniswap-pool-*.json`) was seeded at the Chainlink price. Nobody arbitrages a testnet pool, so it drifts whenever Chainlink moves, and the vaults' unchanged Chainlink floor then rejects trades through it. `poolkeeper` is one run of the missing arbitrageur, and a systemd timer runs it every 5 minutes. It uses a dedicated keeper wallet that holds only minted test tokens and a little gas; it is never the deployer.

Each run:

- reads `slot0` and the two tokens' Chainlink USD feeds;
- when the pool is more than `-threshold-bps` (50) away, swaps through SwapRouter02 `exactInputSingle` with `sqrtPriceLimitX96` set to the Chainlink price, so it stops exactly there;
- caps each run at `-run-bps` (2%) and each UTC day at `-day-bps` (10%) of the pool's reserve of the input token;
- never trades while the house operator has a pending transaction, or within `-guard` (45 s) of a fleet tick the indexer heartbeat announces;
- logs every run as JSON and keeps the day's totals in `-state`.

Re-centring swaps move the tick, so they also write the pool's oracle observations (cardinality 100) for TWAP readers. Inside the band, the keeper still re-centres when the last observation is older than `-observe-seconds` and the move would change the tick.

```sh
KEEPER_KEY_FILE=/path/key poolkeeper -chain-config config/base-sepolia.json \
  -pool 0x4561155Fb461E7556006aA4172EC57a90CBb2321 -router 0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4 \
  -operator 0x8959eCE1CC5B6B330598141D82258E96c45Fd05b -indexer http://127.0.0.1:8788 -state state.json [-dry-run]
```

`frogfarm-poolkeeper@.service` and `.timer` in this directory are the units the hosted box runs, as `frogfarm-poolkeeper@84532`.
