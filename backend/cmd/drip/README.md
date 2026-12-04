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
| One drip per address per cooldown, persisted | 24 h | 429 `address-cooldown` |
| One drip per client IP per cooldown (IPv6 per /64), persisted, stored only as a salted hash | 24 h | 429 `ip-cooldown` |
| Rolling caps on value + max gas leaving the hot wallet | 100 HBAR/h, 400 HBAR/day | 429 `cap-reached` |
| Refusal list (house operator, owner, reporter, funders), the hot wallet, the faucet and tokens, the zero address and Hedera's reserved `0.0.1`–`0.0.1000` | config | 403 `refused-address` |
| Contract addresses (`eth_getCode` non-empty) | always | 403 `contract-address` |
| Kill switch: `enabled: false` | | 503 `disabled` |
| Kill switch: the pause file exists (no restart needed) | `/etc/frogfarm-drip/pause` (fails closed if it cannot be checked) | 503 `paused` |
| Hot wallet would fall below the floor, counting pending drips | 50 HBAR | 503 `low-balance` |
| Token pool cannot cover the drip | | 503 `pool-empty` |

Cheap checks (address, kill switch, refusal list, cooldowns, caps) run before Turnstile, so a refused request does not
spend the tester's Turnstile token. The client IP comes from `CF-Connecting-IP` only when `trustCloudflareIP` is set,
which is right only for a loopback listener behind a Cloudflare Tunnel.

## Never paying twice

Drips run on one worker, one transfer at a time, so the hot wallet's nonces are serialized. Each transfer is signed,
written to `drips.jsonl` and fsynced **before** it is broadcast. After a crash, the worker waits for that exact
transaction. A transfer is signed again only when no receipt exists `dropAfterSeconds` (240) after its broadcast.
That is past Hedera's validity window, so the old transaction can no longer execute. A transfer is signed at most
`maxAttempts` (3) times. Its nonce is never below the chain's, so at most one signature can ever land.

A drip that paid nothing (status `failed`) does not count toward the cooldowns or caps, so the tester can try again.
A client retry with the same `idempotencyKey` returns the original drip without a new Turnstile token.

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
- `eligibleReason` is one of `address-cooldown`, `ip-cooldown` (the caller's IP), `cap-reached`, `refused-address`,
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
- `partial`: some transfers reverted or failed; this still counts toward the cooldown;
- `failed`: nothing was paid; answered as 502 `drip-failed`, with the drip under `drip`.

**Transfer status** values: `planned`, `sent`, `confirmed`, `reverted`, `failed`.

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
| 429 | `address-cooldown` | the address had a drip in the last 24 h (includes `drip` and `nextEligibleAt`) |
| 429 | `ip-cooldown` | the caller's IP had a drip in the last 24 h |
| 429 | `cap-reached` | the hourly or daily budget is used up |
| 502 | `drip-failed` | nothing could be sent; safe to retry |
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
