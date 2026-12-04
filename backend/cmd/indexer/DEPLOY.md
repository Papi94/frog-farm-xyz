# Hosting the indexer

One indexer process follows one chain. Run one container per chain, each with its own persistent data directory and its own public hostname. [README.md](README.md) describes the configuration fields and the read API.

## Configs

| Chain | Local run | Container |
| --- | --- | --- |
| Hedera testnet (296) | `config/indexer.hedera-testnet.json` | `/etc/frogfarm/indexer.hedera-testnet.json` |
| Base Sepolia (84532) | `config/indexer.base-sepolia.json` | `/etc/frogfarm/indexer.base-sepolia.json` |

The container configs are copied from `backend/config/hosted/` at build time. They contain only public addresses and public RPC URLs. `TestTestnetConfigs` checks that each local and hosted pair binds the same chain, factory, and start block, and that the factory matches `deploy/records/`.

RPC limits shape the configs. `https://sepolia.base.org` rejects an `eth_getLogs` range above 200 blocks, so the Base Sepolia configs use `maxBlockRange: 200`. Hashio accepts the 1000-block ranges in the Hedera configs. Both use 10 confirmations, about 20 seconds on either chain, so a public load-balanced RPC that lags by a few blocks does not look like a deep reorg.

## Build

```sh
cd backend
docker build -f cmd/indexer/Dockerfile -t frogfarm-indexer .
```

The build is multi-stage. Both base images are pinned by digest, modules are verified against `go.sum`, and the result is a static binary on distroless `static-debian13:nonroot`. The container runs as uid 65532. The image holds no secrets.

## Environment

| Variable | Required | Meaning |
| --- | --- | --- |
| `INDEXER_CONFIG` | yes | Config path, such as `/etc/frogfarm/indexer.base-sepolia.json`. The image has no default chain, so it fails to start without it. |
| `INDEXER_RPC_URL` | no | Overrides `rpcUrl`, for example with a keyed provider URL. Treat it as a secret: set it in the platform's environment settings, never in a config file or the image. The indexer redacts it from errors and logs. |

## Storage

Mount persistent storage at `/data`. It holds `indexer.log`, the append-only store, and a lock file. A new named volume inherits the image directory's owner, uid 65532; a host path must be writable by that uid. Never share one data directory between chains. The store refuses a directory created for another chain, factory, or start block, and its lock refuses a second process.

Run exactly one replica per chain. The store has a single writer.

Without persistent storage, every restart re-indexes from `startBlock`. That takes a few minutes on Hedera testnet and about half an hour on Base Sepolia with the public RPC. The data is rebuilt from the chain, except accepted reports and authorizations, which only the backend can resubmit.

## Ports

| Port | Listener | Exposure |
| --- | --- | --- |
| 8080 | Read API, `0.0.0.0:8080` | Public, through the platform's HTTPS ingress. |
| 8081 | Ingest, `127.0.0.1:8081` | None. It listens on the container's loopback, so nothing outside the container can reach it. |

Expose only 8080. Do not map host ports. Report ingest stays private until the indexer has a tailnet address. Then set `ingest.listen` to that address, as the README describes, and never publish it through the public ingress.

## Health check

`GET /v1/status` returns `200` with `chainId`, `factory`, `startBlock`, `indexedBlock`, and `vaults`. `indexedBlock` is `null` until the first range is stored. A healthy indexer keeps `indexedBlock` a little more than `confirmations` behind the chain head. Against the public RPCs, the lag measured 11 to 14 blocks on Hedera testnet and 22 to 39 blocks on Base Sepolia. Alert when `indexedBlock` stops advancing. The image has no shell or HTTP client, so the platform or an external monitor must run the check.

The process exits non-zero when a listener fails or when the follower detects a reorg deeper than its confirmations. A platform restart is then safe. After a deep reorg, the indexer refuses to start until it gets a fresh data directory (see the README).

## CapRover

`backend/captain-definition` builds this Dockerfile with `backend/` as the build context. Create one app per chain. Then, for each app:

1. Set the container HTTP port to `8080`, and enable HTTPS.
2. Add a persistent directory at `/data`.
3. Set `INDEXER_CONFIG` and, optionally, `INDEXER_RPC_URL`.
4. Keep one instance.

Deploy the committed `backend/` tree as a tar file, so its `captain-definition` is at the archive root:

```sh
git archive --format=tar -o /tmp/frogfarm-indexer.tar <reviewed-commit>:backend
caprover deploy --caproverUrl <captain-url> --caproverApp <app-name> --tarFile /tmp/frogfarm-indexer.tar
```

## Web app

Set `NEXT_PUBLIC_INDEXER_URL` to the read API's base URL, without a query, fragment, or credentials, for example `https://<indexer-host>`. Add the web app's exact origin to `readApi.corsOrigins` in the hosted config and rebuild. Plain `http` origins are accepted only for `localhost` and `127.0.0.1`.

The web app takes one indexer URL, while each indexer serves one chain. Point it at the indexer for the chain the app shows reports for, usually `NEXT_PUBLIC_DEFAULT_CHAIN_ID`. For a vault on another chain, the indexer answers `unknown-vault`.

For a local preview, use `http://127.0.0.1:8787` for Hedera testnet or `http://127.0.0.1:8788` for Base Sepolia. The local configs allow `http://localhost:3000` and `http://127.0.0.1:3000`.
