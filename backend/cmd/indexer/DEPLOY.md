# Hosting the indexer

The target is a private VPS with no inbound ports. A Cloudflare Tunnel (`cloudflared`) makes outbound connections only and publishes the public read API. The web app runs on Cloudflare and reads from that hostname. [README.md](README.md) describes the configuration fields and the read API.

One indexer process follows one chain. Run one container or service per chain, each with its own data directory, loopback port, and public hostname.

| Chain | Local run | Container config | VPS loopback port | Hostname, for example |
| --- | --- | --- | --- | --- |
| Hedera testnet (296) | `config/indexer.hedera-testnet.json` | `/etc/frogfarm/indexer.hedera-testnet.json` | `127.0.0.1:8787` | `indexer-hedera.<domain>` |
| Base Sepolia (84532) | `config/indexer.base-sepolia.json` | `/etc/frogfarm/indexer.base-sepolia.json` | `127.0.0.1:8788` | `indexer-base.<domain>` |

The container configs are copied from `backend/config/hosted/` at build time. They contain only public addresses and public RPC URLs. `TestTestnetConfigs` checks that each local and hosted pair binds the same chain, factory, and start block, and that the factory matches `deploy/records/`.

RPC limits shape the configs. `https://sepolia.base.org` rejects an `eth_getLogs` range above 200 blocks, so the Base Sepolia configs use `maxBlockRange: 200`. Hashio accepts the 1000-block ranges in the Hedera configs. Both use 10 confirmations, about 20 seconds on either chain, so a public load-balanced RPC that lags by a few blocks does not look like a deep reorg.

## CORS origins

Before you build, set `readApi.corsOrigins` in each file in `backend/config/hosted/` to the web app's exact production origin, such as `https://<app-hostname>`. If the app also serves Cloudflare preview hostnames that should read reports, list each one explicitly, because wildcards are rejected. Remove the `http://localhost:3000` entry if no local app should read the hosted indexer. Plain `http` origins are accepted only for `localhost` and `127.0.0.1`.

## Choosing an option

| | Option A: Docker | Option B: systemd |
| --- | --- | --- |
| Read API and chain data | Yes | Yes |
| Signed reports (ingest) | **No.** Ingest is unreachable. | Yes, from processes on the same VPS. |

Use the Docker option only for chain data. The hosted config binds ingest to `127.0.0.1:8081` inside the container, which is the container's own loopback. Neither the VPS nor another container can reach it, and publishing it would defeat the loopback-only rule. Activity and grants work, but the Farmhand reports ledger stays empty. When signed reports are needed, use the systemd option: runners on the same VPS post to the indexer's ingest on the host loopback, and nothing else can reach it.

## Option A: Docker (chain data only)

Build on the VPS, or build elsewhere and copy the image:

```sh
cd backend
docker build -f cmd/indexer/Dockerfile -t frogfarm-indexer:<commit> .
```

The build is multi-stage. Both base images are pinned by digest, modules are verified against `go.sum`, and the result is a static binary on distroless `static-debian13:nonroot`. The container runs as uid 65532. The image holds no secrets.

Run one container per chain:

```sh
docker volume create frogfarm-indexer-296
docker run -d --name frogfarm-indexer-296 --restart unless-stopped \
  -e INDEXER_CONFIG=/etc/frogfarm/indexer.hedera-testnet.json \
  -v frogfarm-indexer-296:/data \
  -p 127.0.0.1:8787:8080 \
  --log-driver local --log-opt max-size=10m --log-opt max-file=5 \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  frogfarm-indexer:<commit>
```

For Base Sepolia, use `frogfarm-indexer-84532`, `/etc/frogfarm/indexer.base-sepolia.json`, and `-p 127.0.0.1:8788:8080`.

- **Read API.** Inside the container it listens on `0.0.0.0:8080`. `-p 127.0.0.1:<port>:8080` publishes it on the VPS loopback only, where `cloudflared` reaches it. Never publish it on a public interface.
- **Ingest.** It listens on `127.0.0.1:8081` inside the container, so nothing outside the container can reach it, including the VPS and runners. Do not publish it. This container cannot accept signed reports; use Option B for that.
- **Storage.** The named volume at `/data` holds `indexer.log`, the append-only store, and a lock file. A new named volume inherits the image directory's owner, uid 65532. A bind mount must be writable by that uid.
- **Secrets.** To use a keyed RPC provider, pass `INDEXER_RPC_URL` from a root-only env file with `--env-file`. Never put it in a config file, the image, or shell history. The indexer redacts it from errors and logs.

## Option B: static binary under systemd (chain data and reports)

Build a static binary and copy it to the VPS:

```sh
cd backend
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags='-s -w -buildid=' -o indexer ./cmd/indexer
```

Install it as `/usr/local/bin/frogfarm-indexer`. Write `/etc/frogfarm/indexer-296.json` from `config/indexer.hedera-testnet.json`, with these changes:

- `dataDir`: `/var/lib/frogfarm-indexer-296`;
- `readApi.listen`: `127.0.0.1:8787`;
- `ingest.listen`: `127.0.0.1:8781`;
- `readApi.corsOrigins`: the production origins.

Then add `/etc/systemd/system/frogfarm-indexer-296.service`:

```ini
[Unit]
Description=Frog Farm indexer (chain 296)
After=network-online.target
Wants=network-online.target
# Stop restarting after 5 failures in 10 minutes, so a deep reorg leaves the unit failed instead of looping.
StartLimitIntervalSec=600
StartLimitBurst=5

[Service]
ExecStart=/usr/local/bin/frogfarm-indexer --config /etc/frogfarm/indexer-296.json
# Optional, root-only file with INDEXER_RPC_URL=...
EnvironmentFile=-/etc/frogfarm/indexer-296.env
DynamicUser=yes
StateDirectory=frogfarm-indexer-296
StateDirectoryMode=0700
Restart=on-failure
RestartSec=10
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
CapabilityBoundingSet=
SystemCallArchitectures=native
LimitNOFILE=4096

[Install]
WantedBy=multi-user.target
```

Run `systemctl daemon-reload && systemctl enable --now frogfarm-indexer-296`. Repeat for 84532 with ports 8788 and 8782. `StateDirectory` creates `/var/lib/frogfarm-indexer-<chain>`, owned by the service's dynamic user.

Runners on the same VPS post signed reports and authorizations to `http://127.0.0.1:8781` (296) or `http://127.0.0.1:8782` (84532). Never route these ports through the tunnel.

## Cloudflare Tunnel

Route each read API hostname to its loopback port. Do not add an ingress rule for any ingest port. A locally managed `cloudflared` config looks like this:

```yaml
tunnel: <tunnel-id>
credentials-file: /etc/cloudflared/<tunnel-id>.json
ingress:
  - hostname: indexer-hedera.<domain>
    service: http://127.0.0.1:8787
  - hostname: indexer-base.<domain>
    service: http://127.0.0.1:8788
  - service: http_status:404
```

Then run `cloudflared tunnel route dns <tunnel-name> indexer-hedera.<domain>`, and the same for each hostname. A dashboard-managed tunnel uses the same hostname and service pairs. The credentials file is a secret: keep it root-only and out of the repository.

The read API only answers `GET`, `HEAD`, and CORS preflights. It never reads client addresses or forwarding headers. Its responses send `Cache-Control: no-cache`, so Cloudflare does not cache them by default.

Public report ingest, for backends that cannot reach the VPS loopback, is future work. It will run through the tunnel on a separate hostname, with Cloudflare WAF rate limiting in front and `--allow-public-ingest` on the indexer. Until then, keep ingest on loopback.

## Health check

`GET /v1/status` returns `200` with `chainId`, `factory`, `startBlock`, `indexedBlock`, and `vaults`. `indexedBlock` is `null` until the first range is stored.

```sh
curl -fsS http://127.0.0.1:8787/v1/status
curl -fsS https://indexer-hedera.<domain>/v1/status
```

The first command checks the process. The second also checks the tunnel and DNS. A healthy indexer keeps `indexedBlock` a little more than `confirmations` behind the chain head. Against the public RPCs, the lag measured 11 to 14 blocks on Hedera testnet and 22 to 39 blocks on Base Sepolia. Alert when `indexedBlock` stops advancing. The image has no shell or HTTP client, so run the check from the host, for example as a cron job or systemd timer that compares two readings, or from an external monitor against the public hostname.

## Failures and restarts

The process exits non-zero in two different cases:

- **Transient failures.** A listener fails, or the process dies. An automatic restart by Docker or systemd is safe: the indexer resumes from its data directory. While the indexer runs, RPC errors do not stop the process; the follower logs and retries them with backoff. At startup, an unreachable RPC fails the chain ID check, and the restart retries it.
- **Deep reorg.** The follower found that a block it already processed is no longer canonical, a reorg deeper than `confirmations`. The log line is `indexer: follow: a processed block is no longer canonical; ...`. Every restart with the same data directory fails again in its first follow step, so a restart policy turns this into a crash loop. Docker's `unless-stopped` keeps restarting with backoff, so watch the restart count (`docker inspect --format '{{.RestartCount}}' <name>`). The systemd unit above stops after 5 failures in 10 minutes and stays failed.

To recover from a deep reorg, stop the service, replace the data directory, and start again:

- **Docker:** `docker stop` and `docker rm` the container, then `docker volume rm` its volume, or keep it under another name for inspection. Create a fresh volume and run the same `docker run` command.
- **systemd:** run `systemctl stop frogfarm-indexer-<chain>`. Move `/var/lib/private/frogfarm-indexer-<chain>` aside, which is where `DynamicUser` keeps the state directory. Then run `systemctl reset-failed frogfarm-indexer-<chain>` and `systemctl start frogfarm-indexer-<chain>`.

Consider raising `confirmations` first. The new directory re-indexes from `startBlock`, and the backend must resubmit its authorizations (see the README).

## Logs and rotation

- **Process logs** go to stderr. In Docker, the `local` log driver options above keep five 10 MB files per container. Under systemd, journald rotates them; cap its size with `SystemMaxUse=` in `/etc/systemd/journald.conf`. The indexer never logs client addresses, and it redacts the RPC URL.
- **The store**, `<dataDir>/indexer.log`, is the database, not a log. It is append-only and never compacted. Never rotate, truncate, or delete it while the indexer runs. Exclude it from logrotate globs. Back it up while the indexer is stopped, or copy it and let the next start drop a torn final line.

## Storage and replicas

Never share one data directory between chains. The store refuses a directory created for another chain, factory, or start block, and its lock refuses a second process. Run exactly one instance per chain, because the store has a single writer.

Without persistent storage, every restart re-indexes from `startBlock`. That takes a few minutes on Hedera testnet and about half an hour on Base Sepolia with the public RPC. The data is rebuilt from the chain, except accepted reports and authorizations, which only the backend can resubmit.

## Web app

Set `NEXT_PUBLIC_INDEXER_URL` in the Cloudflare build environment to the read API's base URL, without a query, fragment, or credentials, for example `https://indexer-base.<domain>`. `NEXT_PUBLIC_*` values are bundled at build time, so rebuild the app after changing it.

The web app takes one indexer URL, while each indexer serves one chain. Point it at the indexer for the chain the app shows reports for, usually `NEXT_PUBLIC_DEFAULT_CHAIN_ID`. For a vault on another chain, the indexer answers `unknown-vault`.

For a local preview, use `http://127.0.0.1:8787` for Hedera testnet or `http://127.0.0.1:8788` for Base Sepolia. The local configs allow `http://localhost:3000`, `http://127.0.0.1:3000`, `http://localhost:3300`, `http://127.0.0.1:3300`, and `http://127.0.0.1:3301`.
