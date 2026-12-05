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
| BYO agent reports (`byoIngest`) | **No.** | Yes, through the tunnel ([BYO ingest](#byo-ingest-public-signature-gated)). |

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

This is how the VPS runs today: one template unit, one instance per chain, under a static system user.

Build a static binary and copy it to the VPS:

```sh
cd backend
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags='-s -w -buildid=' -o indexer ./cmd/indexer
```

Install it as `/opt/frogfarm/bin/indexer`, owned by root with mode 0755. The service runs as the static system user `frogfarm-indexer`, which has no shell and cannot write the binary. Create the user and directories once; these commands are safe to repeat:

```sh
getent group frogfarm-indexer >/dev/null || groupadd --system frogfarm-indexer
id -u frogfarm-indexer >/dev/null 2>&1 || useradd --system --gid frogfarm-indexer --no-create-home \
  --home-dir /nonexistent --shell /usr/sbin/nologin frogfarm-indexer
install -d -o root -g root -m 0755 /opt/frogfarm/bin
install -d -o root -g root -m 0750 /etc/frogfarm
install -o root -g root -m 0755 indexer /opt/frogfarm/bin/indexer
```

Write `/etc/frogfarm/indexer-296.json` from `config/indexer.hedera-testnet.json`, with these changes:

- `dataDir`: `/var/lib/frogfarm-indexer-296`;
- `readApi.listen`: `127.0.0.1:8787`;
- `ingest.listen`: `127.0.0.1:8781`;
- `readApi.corsOrigins`: the production origins.

`/etc/frogfarm` is root-only (0750), so the service user cannot read the file directly. systemd hands it over with `LoadCredential=` and the unit passes `--config %d/indexer.json`, where `%d` is the credentials directory. LoadCredential copies the file on every start, so after editing it, restart the unit.

Add the template unit `/etc/systemd/system/frogfarm-indexer@.service`; `%i` is the chain ID:

```ini
[Unit]
Description=Frog Farm indexer (chain %i)
After=network-online.target
Wants=network-online.target
# Stop restarting after 5 failures in 10 minutes, so a deep reorg leaves the unit failed instead of looping.
StartLimitIntervalSec=600
StartLimitBurst=5

[Service]
User=frogfarm-indexer
Group=frogfarm-indexer
LoadCredential=indexer.json:/etc/frogfarm/indexer-%i.json
ExecStart=/opt/frogfarm/bin/indexer --config %d/indexer.json
# Optional, root-only file with INDEXER_RPC_URL=...
EnvironmentFile=-/etc/frogfarm/indexer-%i.env
StateDirectory=frogfarm-indexer-%i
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

Run `systemctl daemon-reload && systemctl enable --now frogfarm-indexer@296`. Repeat for 84532 with `/etc/frogfarm/indexer-84532.json`, ports 8788 and 8782, and `systemctl enable --now frogfarm-indexer@84532`. `StateDirectory` creates `/var/lib/frogfarm-indexer-<chain>` and gives it to `frogfarm-indexer`; that directory is the `dataDir`.

Runners on the same VPS post signed reports and authorizations to `http://127.0.0.1:8781` (296) or `http://127.0.0.1:8782` (84532). Never route these ports through the tunnel.

## BYO ingest (public, signature-gated)

Bring-your-own agents (`frogfarm-agent`) run on their owners' machines, so they cannot reach the house ingest. They post to a third listener, `byoIngest`, which only the tunnel publishes, on its own hostname. It serves exactly three routes. The first two take the same request bodies and `*-response.v1` answers as the house ingest:

- `POST /v1/byo/authorizations`: an operator-signed `authorization-request.v1`;
- `POST /v1/byo/reports`: a reporter-signed `report-request.v1`;
- `POST /v1/byo/proposals`: an operator- or reporter-signed `proposal-request.v1` (`schemas/byo`), answered with `proposal-response.v1`. See [Proposals](#proposals).

The house paths (`/v1/ingest/*`) answer 404 on this listener, and the house ingest stays on loopback, never in the tunnel. The listener is off unless the config has a `byoIngest` section. Add it to `/etc/frogfarm/indexer-296.json`:

```json
"byoIngest": {
  "listen": "127.0.0.1:8785",
  "houseOperators": ["<every house Farmhand operator address>"]
}
```

| Field | Default | Rule |
| --- | --- | --- |
| `listen` | required | A loopback IP and port, different from `ingest.listen` and `readApi.listen`. |
| `houseOperators` | required | 1 to 64 addresses: every hosted Farmhand operator, the same list the agent manifest publishes. Requests that name one as operator or reporter are refused. |
| `signerPerMinute`, `signerBurst` | 12, 6 | Token bucket per verified signer: the operator for authorizations, the reporter for reports, the proposer for proposals. |
| `globalPerMinute`, `globalBurst` | 300, 60 | Token bucket for every BYO request whose signature verified, over all routes. Requests refused earlier never take a token, so junk cannot starve real agents. |
| `routePerMinute`, `routeBurst` | 240, 60 | One bucket each for reports and authorizations. While it is empty, every request on the route answers 429 `rate-limited` before it is read. Only requests that end without a verified signature are charged to it (junk, strangers, forgeries, duplicates), so real agents do not drain it. |
| `clientIpHeader` | empty | `CF-Connecting-IP` when the listener is reachable only through the tunnel: enables a per-source bucket. The address is kept only as an in-memory HMAC, never stored or logged. |
| `sourcePerMinute`, `sourceBurst`, `maxSources` | 60, 20, 10000 | The per-source bucket, when `clientIpHeader` is set. An IPv6 /64 is one source. |
| `verifyConcurrency`, `rpcConcurrency` | 8, 4 | Concurrent signature recoveries (1 to 256) and `getGrant` calls (1 to 64). A request that waits more than 2 s for a slot gets `retry`. |
| `vaultBytesPerDay`, `operatorBytesPerDay` | 16777216, 8388608 | Log bytes of accepted reports and authorizations per vault and per operator in any 24 h (at least 65536). Over it: 429 `rate-limited`, `retryAfterSeconds` 3600. Revocations are exempt. |
| `proposalOpenPerAgent` | 5 | Pending proposals per vault and operator (1 to 100). A reporter's proposals count for its operator. |
| `proposalOpenPerVault` | 20 | Pending proposals per vault, over every operator (at least `proposalOpenPerAgent`, at most 1000). |
| `proposalDailyPerAgent` | 30 | Proposals stored per operator in any 24 h, on every vault, superseded ones included (1 to 10000). |
| `proposalGrantGraceDays` | 7 | With no live grant, the days (inclusive) after its newest grant expired that an operator can still propose, for example a renewal (1 to 30). If the owner revoked the newest grant there is no grace. |
| `proposalPerMinute`, `proposalBurst` | 60, 20 | The proposal route's bucket, with the same rule as `routePerMinute`. Must stay below `globalPerMinute` and `globalBurst`. |
| `maxSigners` | computed | Signers the per-signer limiter tracks at once. Only signers that passed the store check (step 5) reach it, so strangers never take a slot. As a second safeguard it must be at least `globalBurst + globalPerMinute × (floor(signerBurst / signerPerMinute) + 1)`, 360 with the defaults: more than the signers the global limit can admit while their buckets refill, so the table is never full when a new signer arrives. |

While `byoIngest` is on, the config is refused unless `ingest.listen` is a loopback IP, and the indexer refuses `--allow-public-ingest`. The Docker image cannot serve it (Option A).

Each request goes through these checks in order. The cheapest check that can refuse a request does, no stranger costs signature work beyond a bounded budget, and nothing before the last step makes an RPC call (design.md, "Backend hardening (audit response)"):

1. The per-source bucket when `clientIpHeader` is set (429 `rate-limited`).
2. The route bucket: while it is empty, 429 `rate-limited` before anything else. Then body at most 16384 bytes (413 `payload-too-large`), JSON content type. A request that ends without a verified signature is charged to the route.
3. Strict decoding, `chainId` (400 `unsupported-chain`), and the message fields, with no signature work.
4. An exact copy of a stored record answers 200 `duplicate`. Then, from the claimed fields: a house operator as operator or reporter is refused (403 `operator-mismatch`), as is a report outside the 5-minute clock skew or an expired authorization; the vault must be indexed (404 `unknown-vault`); the grant must be indexed, unrevoked and unexpired, and must name the operator, and that operator must be neither the vault's owner nor the vault (403 `operator-mismatch`, or `grant-revoked` for a report; after expiry an operator may still revoke its reporter). A report's reporter must hold the grant's current authorization (403 `reporter-not-authorized`).
5. Signature recovery under the verify gate (403 `signer-mismatch` or `bad-signature`).
6. The global bucket and the per-signer bucket, keyed by the recovered signer (429 `rate-limited`).
7. Reports only: the payload is v2 and fits its schema. Holds and decisions must name `provider: external`, the only provider allowed `x-` codes (400 `payload-invalid`).
8. One on-chain `getGrant` under the RPC gate: its operator must match, and a grant revoked or expired on-chain is refused (`operator-mismatch` for an authorization, `grant-revoked` for a report) even before the follower indexes it. Then, under the store lock: the authorization must be unexpired at receipt (403 `authorization-expired`), the sequence must increase within the authorization epoch (409 `sequence-not-increasing`), the byte quota (429, `retryAfterSeconds` 3600) and the storage high-water mark (503 `unavailable`, `retryAfterSeconds` 600); then the fsync append, as on the house ingest.

A stranger therefore gets 403 without costing a signature check, an RPC call, or a rate-limiter slot. Accepted requests are logged at Info; refusals and rate limits only at Debug, so public clients cannot flood the journal. A brand-new grant is refused with `operator-mismatch` until the follower has indexed it, about `confirmations` blocks after the owner's transaction; the agent retries.

### Storage high-water mark and outcome counters

The top-level `storage` section bounds the data directory for agent records (reports, authorizations, proposals) on every listener, house and BYO:

```json
"storage": { "maxLogBytes": 34359738368, "minFreeBytes": 1073741824 }
```

| Field | Default | Rule |
| --- | --- | --- |
| `maxLogBytes` | 34359738368 (32 GiB) | 64 MiB to 1 TiB. Above it every agent record answers `retry` `unavailable` (600 s) and nothing is written. |
| `minFreeBytes` | 1073741824 (1 GiB) | 1 byte to 1 TiB of free space that must remain on the data directory's file system after an append. |

A reporter revocation may pass either limit by 16 MiB, so an operator can always stop a compromised reporter.

Chain batches are never refused, so the follower stays current. The log line `store high-water mark reached` (Error, once per process) means agents are being turned away: free space or raise the limit, then restart.

`GET /v1/ingest/metrics` on the private house ingest listener serves the ingest outcome counters (`route`, `status`, `code`, `count`) for both listeners. Every 5 minutes the indexer logs the counters that changed, at Info (`ingest outcomes`). Never publish the house listener.

### Proposals

`POST /v1/byo/proposals` stores an agent's signed request for the owner's inbox. The owner reads it back from the read API (`GET /v1/vaults/{v}/proposals`, `schemas/indexer/proposals.v1`), and the browser verifies the signature and rebuilds the transaction itself. It makes no RPC call, except one `eth_getCode` for an `adapter.enable` from a verified proposer (step 6). Its checks, in order:

1. Source bucket, the proposal bucket (empty: 429 before anything else), body size and content type, as above.
2. Strict decoding and `chainId` (400 `malformed`, `unsupported-chain`).
3. The claimed fields with no signature work: kind, an `adapter.enable` from anyone but the operator (403 `reporter-not-authorized`), zero `playbookHash`, nonce at least 1, a lifetime of at most 72 h (400 `bad-expiry`). An identical resubmission of a stored proposal answers 200 `duplicate` here, before the clock.
4. A house operator as operator or proposer is refused (403 `operator-mismatch`). `issuedAt` at most 5 minutes ahead (400 `clock-skew`), and not past `expiresAt` (400 `expired`).
5. The follower store. The vault is indexed (404 `unknown-vault`). The operator is neither the owner nor the vault, and holds an indexed grant on the vault that is unrevoked and unexpired, or else its newest grant is unrevoked and expired at most `proposalGrantGraceDays` ago (403 `operator-mismatch`). A reporter proposer's embedded authorization must be exactly the grant's current stored one (same nonce, expiry and signature) and unexpired now (403 `reporter-not-authorized`).
6. Under the verify gate, `payloadHash`, the proposer's signature (403 `bad-signature`, `signer-mismatch`), and the embedded authorization's signature; then the global and per-signer buckets (429 `rate-limited`); then the kind's payload schema (400 `payload-invalid`). For `adapter.enable`, the adapter must not be one of the vault's indexed tokens (400 `payload-invalid`), and then the indexer reads the adapter's code at the latest block under the RPC gate: no code is 400 `adapter-no-code`, code whose keccak256 is not the payload's `codehash` is 400 `adapter-codehash-mismatch`, and a failed read is 503 `unavailable`. Without a chain reader the listener refuses the kind (400 `unknown-kind`); `cmd/indexer` always passes its RPC client.
7. Under the store lock: step 5 again, with every grant the proposal revokes or replaces being the operator's (403 `operator-mismatch`) and not revoked (403 `grant-revoked`); then the fsync append. A lower or equal nonce for the vault, operator and proposer answers 409 `stale-nonce`, and a nonce more than 86400 above the indexer clock (unix seconds) answers 400 `nonce-too-high`, so no proposal can push the nonce out of reach. A quota answers 429 `quota-exceeded`, which the agent should not retry until a pending proposal is executed, superseded, or expires.

A newer nonce of the same kind from the same operator supersedes the open older one, unless an indexed change executes the older one, which then shows as `executed`. Statuses (`pending`, `executed`, `superseded`, `expired`) are derived on replay, never stored; `schemas/indexer/README.md` gives the executed-matching rules.

`adapter.enable` proposals and the adapters a vault enabled are watched for code changes; see "Adapter codehash watch" in [README.md](README.md). Once a proposal is stored, the log has a `proposal` record, and an indexer binary from before D4 refuses that data directory. Likewise an `adapterCode` or `adapterChange` record (written once any vault enables an adapter, or a watched adapter's code changes) makes a binary from before the adapter watch refuse the directory. Roll back by restoring the data directory backup taken before the upgrade, or by keeping the new binary.

### Publishing it

The hostname goes live only in the deployment step (OPS1), after the owner's approval, never from a code change. The steps:

1. Add `byoIngest` to `/etc/frogfarm/indexer-296.json` and run `systemctl restart frogfarm-indexer@296`. The log shows `BYO ingest started`.
2. Check it on the VPS. `curl -s -X POST -H 'Content-Type: application/json' -d '{}' http://127.0.0.1:8785/v1/byo/reports` answers 400 `malformed`, and `/v1/ingest/reports` on port 8785 answers 404.
3. Before the hostname resolves, add the WAF rules in the Cloudflare dashboard for `ingest-hedera.<domain>`. Use a rate-limiting rule, for example 30 requests per minute per IP on `POST /v1/byo/*`, and a custom rule that blocks every other method and path. Set `"clientIpHeader": "CF-Connecting-IP"` in `byoIngest` so the indexer also limits each source; the listener is loopback-only, so only the tunnel can set that header. The indexer keeps it only as an in-memory HMAC. The rules apply as soon as the hostname is proxied.
4. Add the `ingest-hedera.<domain>` ingress rule below to the `cloudflared` config and restart `cloudflared`. Then create the DNS route: `cloudflared tunnel route dns <tunnel-name> ingest-hedera.<domain>`. A dashboard-managed tunnel adds the public hostname `ingest-hedera.<domain>` → `http://127.0.0.1:8785` instead.
5. Repeat the check in step 2 against `https://ingest-hedera.<domain>`, and check that a burst over the WAF limit gets Cloudflare's 429.

To take it offline, remove the ingress rule and restart `cloudflared` (delete the DNS record too), or remove `byoIngest` and restart the indexer.

### Base Sepolia (84532)

The same listener runs for Base Sepolia, on its own port and hostname, `ingest-base.<domain>`. `frogfarm-agent` pins `https://ingest-base.frogfarm.xyz` as chain 84532's `byoIngestUrl` (`internal/agent/manifest.go`, and the published agent manifest from the next signed release). While the hostname does not answer, a live submission fails as `unreachable`, and the agent's deep link still delivers the request. The Base Sepolia owner inbox and the agent-built adapter review read `adapter.enable` requests from this indexer's proposals feed, so the review has no evidence on Base Sepolia until this listener is published.

1. Deploy an indexer binary that has the agent-built adapter backend (#107: `adapter.enable` ingest, `/v1/vaults/{v}/adapters`, the codehash watch). An older binary refuses `adapter.enable` with `unknown-kind`.
2. Add this section to `/etc/frogfarm/indexer-84532.json`, then run `systemctl restart frogfarm-indexer@84532`. The log shows `BYO ingest started`. Use the same house operator list as the config's `houseOperators`:

   ```json
   "byoIngest": {
     "listen": "127.0.0.1:8786",
     "houseOperators": ["0x8959eCE1CC5B6B330598141D82258E96c45Fd05b"],
     "clientIpHeader": "CF-Connecting-IP"
   }
   ```

   Port 8786 is free on the VPS plan: 8781 and 8782 are the house ingests, 8785 is Hedera's BYO ingest, 8787 and 8788 are the read APIs, and 8790 is the drip. `internal/indexer/config` `TestBYOIngestPerChain` loads both chains' sections on top of the committed configs and checks that no two listeners share a port. Every other field takes its default, as on Hedera.
3. Check on the VPS. `curl -s -X POST -H 'Content-Type: application/json' -d '{}' http://127.0.0.1:8786/v1/byo/proposals` answers 400 `malformed`.
4. Before the hostname resolves, add the WAF rules for `ingest-base.<domain>`, the same as for Hedera (rate-limit `POST /v1/byo/*`, block every other method and path).
5. Add the ingress rule `ingest-base.<domain>` → `http://127.0.0.1:8786` to the `cloudflared` config (below), restart `cloudflared`, then run `cloudflared tunnel route dns <tunnel-name> ingest-base.<domain>`.
6. Repeat the check in step 3 against `https://ingest-base.<domain>`.

**Standing rule.** As on Hedera, an operator reaches a vault's inbox only while it holds an indexed grant on that vault that is unrevoked and unexpired, or whose newest grant expired at most `proposalGrantGraceDays` ago (403 `operator-mismatch` otherwise). This holds for `adapter.enable` too. An agent with no grant on a fresh vault therefore cannot post its adapter request. It needs a grant on the vault first, for example a Careful `pair_and_grant` on the pinned tokens, before `propose adapter --live` posts.

## Cloudflare Tunnel

Route each read API hostname to its loopback port, and the BYO ingest hostname to the `byoIngest` port once it is published. Never add an ingress rule for a house ingest port (8781, 8782). A locally managed `cloudflared` config looks like this:

```yaml
tunnel: <tunnel-id>
credentials-file: /etc/cloudflared/<tunnel-id>.json
ingress:
  - hostname: indexer-hedera.<domain>
    service: http://127.0.0.1:8787
  - hostname: indexer-base.<domain>
    service: http://127.0.0.1:8788
  # BYO ingest (byoIngest.listen), only after the owner approves publishing it.
  - hostname: ingest-hedera.<domain>
    service: http://127.0.0.1:8785
  - hostname: ingest-base.<domain>
    service: http://127.0.0.1:8786
  - service: http_status:404
```

Then run `cloudflared tunnel route dns <tunnel-name> indexer-hedera.<domain>`, and the same for each read API hostname. Route `ingest-hedera.<domain>` only when publishing the BYO ingest, after its WAF rules exist ([Publishing it](#publishing-it)). A dashboard-managed tunnel uses the same hostname and service pairs. The credentials file is a secret: keep it root-only and out of the repository.

The read API only answers `GET`, `HEAD`, and CORS preflights, plus the two sign-in `POST`s when `auth` is configured. Apart from the sign-in rate limits, it never reads client addresses or forwarding headers. Its responses send `Cache-Control: no-cache` (owner views `private, no-store`), so Cloudflare does not cache them by default.

The BYO ingest answers only `POST` on its three routes. It never reads client addresses or forwarding headers either, and its responses send `Cache-Control: no-store`. Signed reports from processes that cannot reach the VPS loopback go through the BYO ingest; the house ingest and `--allow-public-ingest` are not for that.

## Wallet sign-in (off until configured)

Sign-in ([design.md](../../../design.md#sign-in-with-your-wallet)) is off in every committed config. Turning it on, per chain:

1. Add an `auth` section to the hosted config: `origins` with the app's exact production origin, which must also be in `readApi.corsOrigins`; `clientIpHeader: "CF-Connecting-IP"`, because behind the tunnel every connection comes from `cloudflared`; and `gate: []` at first. Leave `cookieDomain` empty for a host-only cookie on `indexer-<chain>.frogfarm.xyz`.
2. Deploy and check sign-in from `https://frogfarm.xyz` while nothing is gated. Then set `gate` to `["reports"]`, and later `["reports", "proposals"]` once the inbox UI handles the sign-in states.
3. The `ui-game-preview.frogfarm.pages.dev` preview is cross-site to the indexers, so browsers drop the cookie there. Serve the preview at a frogfarm.xyz subdomain, such as `preview.frogfarm.xyz` as a Pages custom domain, and add that origin to `origins` and `corsOrigins`. The DNS record is the lead's call. Until then the preview shows owner-only details as unavailable and everything public still works.
4. Local development: run the app on `http://localhost:3000` and point it at `http://localhost:8787`, not `127.0.0.1`, because `localhost` and `127.0.0.1` are different sites and the cookie would not flow.

**Cloudflare changes these need. They are not applied by this change.**

- **Rate-limit rules** on the indexer hostnames, per IP, in front of the indexer's own limits:
  - `GET /v1/auth/nonce`: about 20 a minute;
  - `POST /v1/auth/verify`: about 10 a minute;
  - `/v1/auth/*` as a whole: block for 10 minutes above about 60 a minute.
- **Method allowlist.** If a WAF rule currently allows only `GET`/`HEAD`/`OPTIONS` on the read hostnames, add `POST` for exactly `/v1/auth/verify` and `/v1/auth/logout`, and keep every other `POST` blocked.
- **Body size.** Block `POST /v1/auth/*` bodies over 8 KB. The indexer refuses them too.
- **Caching.** Add a Cache Rule that bypasses cache for `/v1/*` on the indexer hostnames. This is defense in depth: the answers already send `no-cache`, `private, no-store` for owner views, and `Vary: Cookie`. Make sure no rule strips `Cookie` or `Set-Cookie` or caches `/v1/auth/*`.
- **Headers.** Do not let a Transform Rule remove `Origin`, `X-Frogfarm-Auth`, or `X-Frogfarm-CSRF` on requests, or `Access-Control-Allow-Credentials`, `Access-Control-Expose-Headers`, or `X-Frogfarm-View` on responses. `CF-Connecting-IP` must stay as Cloudflare sets it. The listener must stay reachable only through the tunnel, which the config enforces for public addresses.
- **Bot Fight Mode / challenges.** Do not apply JS challenges to `/v1/auth/*` or the read API: `fetch` cannot solve them, and the request fails as a CORS error.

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
- **systemd:** run `systemctl stop frogfarm-indexer@<chain>`. Move `/var/lib/frogfarm-indexer-<chain>` aside. Then run `systemctl reset-failed frogfarm-indexer@<chain>` and `systemctl start frogfarm-indexer@<chain>`; `StateDirectory` creates a fresh directory.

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
