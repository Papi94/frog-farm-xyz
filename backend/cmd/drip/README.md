# drip: tester funding (testnet only)

`drip` gives a tester's wallet a small amount of HBAR plus the demo tokens (tUSDC, tWBTC) on Hedera testnet (296).
The tester signs nothing and needs no funds: they paste any valid EVM address (a connected wallet only prefills it),
pass a Cloudflare Turnstile check, and the service sends three transfers from its own hot wallet.

- One drip sends `nativeAmount` HBAR (default 20) and each token's amount. A token left without an `amount` uses the
  `TestnetFaucet`'s `amountA` / `amountB` (1,000 tUSDC and 0.01 tWBTC today), read at startup.
- A brand-new address works. On Hedera, the HBAR transfer creates a hollow account, and its gas estimate covers that
  (about 700k gas, about 1.3 HBAR at 1,900 gwei). Token transfers follow, as plain ERC-20 transfers.
- The code is in `internal/drip`; this command only wires config, secrets, RPC and HTTP.

## Abuse controls (all server-side)

| Control | Default | Refusal |
|---|---|---|
| Turnstile siteverify (hostname and `action` checked) | required | 403 `turnstile-failed` |
| **Primary limit:** one drip per wallet address per cooldown, persisted (`addressCooldownSeconds`) | 24 h | 429 `address-cooldown`, "this wallet already received test funds today" |
| **Anti-abuse limit, looser:** at most `ipMaxClaims` drips per client IP per cooldown (`ipCooldownSeconds`; IPv6 per /64), persisted, stored only as a salted hash. Several testers on one office network or VPN can each claim for their own wallet. `ipMaxClaims` 1 restores one drip per connection; at most 100 | 5 per 24 h | 429 `ip-cooldown`, "too many claims from this network today" |
| Rolling caps on value + max gas leaving the hot wallet | 100 HBAR/h, 400 HBAR/day | 429 `cap-reached` |
| Refusal list (house operator, owner, reporter, funders), the hot wallet, the faucet and tokens, the zero address and Hedera's reserved `0.0.1`–`0.0.1000` | config | 403 `refused-address` |
| Contract addresses (`eth_getCode` non-empty) | always | 403 `contract-address` |
| Kill switch: `enabled: false` | | 503 `disabled` |
| Kill switch: the pause file exists (no restart needed) | `/etc/frogfarm-drip/pause` (fails closed if it cannot be checked) | 503 `paused` |
| Hot wallet would fall below the floor, counting pending drips | 50 HBAR | 503 `low-balance` |
| Token pool cannot cover the drip | | 503 `pool-empty` |

Cheap checks (address, kill switch, refusal list, cooldowns, caps) run before Turnstile, so a refused request does not
spend the tester's Turnstile token. The client IP comes from `CF-Connecting-IP` only when `trustCloudflareIP` is set,
which is right only for a loopback listener behind a Cloudflare Tunnel on the same host; config refuses
`trustCloudflareIP` unless `listen` is a loopback address (`127.0.0.0/8`, `[::1]` or `localhost`). A private LAN
(`10.x`, `172.16.x`, `192.168.x`), tailnet (`100.64.0.0/10`), wildcard (`0.0.0.0`) or public address is refused: any
other host that can reach such a listener could forge `CF-Connecting-IP` and bypass the per-IP limits.

Before any chain read or Turnstile call, each route is rate limited per client IP and in total (429 `rate-limited`
with `Retry-After`): `POST /v1/drip` 6/min per IP (burst 20) and 120/min overall (burst 60); `GET /v1/drip/status`
30/min per IP (burst 30) and 600/min overall (burst 120). The status endpoint caches each address's contract check for
10 minutes and the hot wallet's balances for 30 s; `POST` always reads the chain.

The state directory holds an exclusive lock (`drip.lock`, flock) while the drip runs, so a second process on the same
directory refuses to start.

## Never paying twice

Drips run on one worker, one transfer at a time, so the hot wallet's nonces are serialized. Each transfer is signed,
written to `drips.jsonl` and fsynced **before** it is broadcast. After a crash, the worker waits for that exact
transaction.

**What happens past the drop window.** Once `dropAfterSeconds` has passed with no receipt, the worker reads the hot
wallet's mined nonce on two consecutive polls. The default window is 240 s and the minimum 210 s: past Hedera's 180 s
validity window plus a margin, so the old signature can no longer execute.
- **Nonce still at or below the transfer's nonce:** nothing used it. The transfer is signed again at **the same
  nonce** as its first signature (`pinnedNonce`). Even if the receipt and nonce reads both lag and the old signature
  did execute, the new one cannot, so at most one signature of a transfer can ever land. A transfer is signed at most
  `maxAttempts` (3) times.
- **Nonce above it:** the nonce was used, by this transfer (receipt lagging) or by another signer. This transfer can
  never execute again, so it is marked `unknown` at once and never signed again, and the worker moves on. Later
  transfers sign at the chain's next nonce, which cannot conflict with it. One transfer therefore holds the queue for
  at most the drop window plus a few polls per signature.

**A broadcast transfer never ends as `failed`.** A transfer that was ever recorded for broadcast and never seen
executing ends as `unknown` (possibly paid), even after its whole attempt budget. Only a transfer that never got that
far (gas estimate, gas price or nonce reads failing) can be `failed`.

**Reconciliation:** every 15 s, the worker looks up every hash ever signed for an `unknown` transfer. This includes
drips still pending (held while paused), and lasts 48 h after the drip's last change. If one
has a receipt, the transfer takes that outcome and the drip is classified again. It only reads; it never signs.

**What counts:**
- A drip counts toward the cooldowns and caps if any of its transfers was ever broadcast: `confirmed`, `partial`,
  `unknown` and `reverted` (a reverted transfer still spent gas).
- Only a `failed` drip, none of whose transfers was ever broadcast, does not count, so the tester can try again.

**Migration:** records written before nonces were pinned are fixed on load. A recorded signature pins its own nonce.
A dropped transfer that was waiting to be signed again has lost its earlier nonce, so it becomes `unknown` and is never
signed again. A transfer that an older build ended as `failed` after it was broadcast becomes `unknown`. Every finished
drip is classified again with today's rules: for example, an older all-reverted drip labelled `failed` becomes
`reverted`.

**Kill switch timing:** pausing (the pause file or `enabled: false`) stops new requests at once. It also stops the
worker from signing any further transfer of drips already accepted: the switch is checked before each transfer, again
just before signing, and again just before the signed transaction is recorded for broadcast (a signature made as the
switch goes on is discarded, never broadcast). Those drips stay `pending` and continue within about 15 s of switching
back on, also after a restart. A transfer already broadcast is still followed to its receipt, and unknown transfers are
still reconciled. The worker likewise holds a transfer (without signing) when the hot wallet's balance minus that
transfer's value and worst-case gas at the current price would fall below `minBalance`.

**Idempotency:**
- A client retry with the same `idempotencyKey` returns the original drip without a new Turnstile token.
- A key belongs to one address forever. Reusing it for another address is always 409 `idempotency-mismatch`, even
  after a failure.
- A `failed` drip (nothing broadcast) is not replayed: a retry with its key is a new attempt and needs a new Turnstile
  token. Every other drip is replayed, so a key has at most one drip that could have paid.

## API contract

Base URL: `https://drip-hedera.frogfarm.xyz`. CORS allows `https://frogfarm.xyz` and
`https://ui-game-preview.frogfarm.pages.dev` (a preflight is answered for both paths). Every response is JSON with
`Cache-Control: no-store`.

### `GET /v1/drip/status[?address=0x…]`

```json
{
  "enabled": true,
  "reason": "",
  "chainId": 296,
  "cooldownSeconds": 86400,
  "amounts": [
    {"asset": "HBAR", "amount": "20", "rawAmount": "20000000000000000000", "decimals": 18},
    {"asset": "tUSDC", "contract": "0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb", "amount": "1000", "rawAmount": "1000000000", "decimals": 6},
    {"asset": "tWBTC", "contract": "0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1", "amount": "0.01", "rawAmount": "1000000", "decimals": 8}
  ],
  "turnstileSiteKey": "0x4AAAAAAGgHKDL-IhJcRN-d",
  "address": "0xAbC…",
  "eligible": false,
  "eligibleReason": "address-cooldown",
  "nextEligibleAt": "2026-12-06T12:00:00Z",
  "lastDrip": { "…": "a drip object, below" }
}
```

- `reason` appears only when `enabled` is false: `disabled`, `paused`, `low-balance`, `pool-empty` or
  `chain-unavailable`.
- `address`, `eligible`, `eligibleReason`, `nextEligibleAt` and `lastDrip` appear only with `?address=`.
- `eligibleReason` is one of `address-cooldown`, `ip-cooldown` (the caller's network reached `ipMaxClaims`), `cap-reached`, `refused-address`,
  `contract-address`, or the `reason` above.
- A malformed address returns 400 `invalid-address`.

### `POST /v1/drip`

Request (`Content-Type: application/json`; unknown fields are rejected):

```json
{"address": "0xAbC…", "turnstileToken": "<token from the widget>", "idempotencyKey": "<optional uuid>"}
```

- `address`: `0x` plus 40 hex digits. All lower case or all upper case is accepted; mixed case must be a valid
  EIP-55 checksum.
- Render the Turnstile widget with the site key from status and `data-action="drip"`. Each token works once, so get a
  new one after any refusal.
- `idempotencyKey` (optional): 8 to 128 characters of `A–Z a–z 0–9 _ -`. Send a fresh UUID per click and reuse it on a
  network retry.

Success: **200** (every transfer confirmed or reverted) or **202** (still pending after about 45 s; poll status, where
`lastDrip` updates). A replay answers with header `Idempotent-Replay: true`.

```json
{
  "id": "drip_5f0c…",
  "status": "confirmed",
  "address": "0xAbC…",
  "newAccount": true,
  "createdAt": "2026-12-05T12:00:00Z",
  "nextEligibleAt": "2026-12-06T12:00:00Z",
  "transfers": [
    {"asset": "HBAR", "amount": "20", "rawAmount": "20000000000000000000", "decimals": 18, "status": "confirmed",
     "txHash": "0x…", "hashscanUrl": "https://hashscan.io/testnet/transaction/0x…"},
    {"asset": "tUSDC", "contract": "0x600d…", "amount": "1000", "rawAmount": "1000000000", "decimals": 6, "status": "confirmed", "txHash": "0x…", "hashscanUrl": "…"},
    {"asset": "tWBTC", "contract": "0x9a65…", "amount": "0.01", "rawAmount": "1000000", "decimals": 8, "status": "confirmed", "txHash": "0x…", "hashscanUrl": "…"}
  ]
}
```

**Drip status** values:
- `pending`;
- `confirmed`;
- `partial`: some transfers confirmed, others reverted, failed or `unknown`; counts toward the cooldown;
- `unknown`: nothing confirmed, but a broadcast transfer may have executed (possibly paid); counts toward the cooldown.
  Answered as 502 `drip-unknown`, with the drip under `drip` and `nextEligibleAt`. It may later become `partial` or
  `confirmed` through reconciliation; status `lastDrip` shows the update;
- `reverted`: every mined transfer reverted, so nothing was paid; counts toward the cooldown. Answered as 502
  `drip-reverted`, with the drip under `drip` and `nextEligibleAt`;
- `failed`: no transfer was ever broadcast, so nothing was paid; answered as 502 `drip-failed`, with the drip under
  `drip`. Retrying is safe, with a new Turnstile token; the same `idempotencyKey` may be reused.

**Transfer status** values: `planned`, `sent`, `confirmed`, `reverted`, `failed`, `unknown` (broadcast but no
receipt seen; treated as possibly paid; never signed again; reconciled for 48 h).

**Transfer links:**
- `txHash` and `hashscanUrl` are the transaction that settled the transfer. For a transfer that is pending, or `unknown`
  after a drop, they are its latest signature.
- `signed` lists every distinct transaction ever signed for the transfer, oldest first, each with
  `{"txHash", "hashscanUrl"}`. It appears when there was more than one signature, or the transfer is `unknown`, because
  any of them may be the one that executed. Link them all.
- An identical re-signature at the same nonce has the same hash, so it is listed once.

**Errors** look like `{"error": "<code>", "message": "<human text>", "retryAfterSeconds": n?, "nextEligibleAt": "…"?, "drip": {…}?}`.
When `retryAfterSeconds` is set, a `Retry-After` header carries the same value.

| HTTP | `error` | When |
|---|---|---|
| 400 | `bad-request` | malformed JSON, unknown field, body over 8 KiB, bad `idempotencyKey` |
| 400 | `invalid-address` | not a 20-byte hex address, or a bad checksum |
| 403 | `turnstile-failed` | missing, expired, reused or wrong-site token |
| 403 | `refused-address` | a house, system, token or faucet address |
| 403 | `contract-address` | the address has contract code |
| 403 | `cors-not-allowed` | browser origin not allowed |
| 404 / 405 | `not-found` / `method-not-allowed` | any other path or method |
| 409 | `idempotency-mismatch` | the key was used for another address |
| 415 | `bad-request` | not `application/json` |
| 429 | `address-cooldown` | the wallet had a drip in the last 24 h (includes `drip` and `nextEligibleAt`) |
| 429 | `ip-cooldown` | the caller's IP had `ipMaxClaims` drips (default 5) in the last 24 h; `nextEligibleAt` is when the oldest of those leaves the window |
| 429 | `cap-reached` | the hourly or daily budget is used up |
| 429 | `rate-limited` | too many requests from this IP or overall (includes `Retry-After`) |
| 502 | `drip-failed` | nothing could be sent; safe to retry |
| 502 | `drip-unknown` | nothing confirmed, but a transfer may have arrived; the address is in cooldown |
| 502 | `drip-reverted` | the transfers reverted on chain; nothing paid; the address is in cooldown |
| 503 | `disabled`, `paused`, `low-balance`, `pool-empty`, `busy`, `chain-unavailable`, `gas-price-high`, `gas-too-high`, `turnstile-unavailable`, `unavailable` | temporarily off; retry later |

At the edge, the Cloudflare WAF allows only `POST /v1/drip`, `GET /v1/drip/status` and their `OPTIONS` preflights on
this host. It also rate-limits each IP. A blocked request gets Cloudflare's own 403 or 429 HTML, not this JSON.

## Run

```sh
cd backend
GOTOOLCHAIN=auto go build -trimpath -o drip ./cmd/drip
DRIP_KEY_FILE=/path/hot.key TURNSTILE_SECRET_FILE=/path/turnstile.secret ./drip --config config/drip.hedera-testnet.json
```

- `DRIP_KEY_FILE`: 64 hex characters, mode 0600 or a systemd credential.
- `TURNSTILE_SECRET_FILE`: the widget's secret key.
- Neither value is logged.
- The config holds no secret.
- For local development only, `"turnstile": {"required": false}` with no secret file turns the check off (it logs a
  warning). Cloudflare's [test keys](https://developers.cloudflare.com/turnstile/troubleshooting/testing/) also work.

State lives in `stateDir`:
- `drips.jsonl`: one JSON line per change, compacted at startup, keeping 8 days;
- `ip-salt`: 32 random bytes; deleting it forgets the IP cooldowns.

Every drip logs `drip accepted`, one `drip transfer sent` per transaction (address, asset, amount, nonce, tx hash),
and `drip finished`.
