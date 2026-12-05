# Weathervane v2.0 Strategy Specification (`regime-switch-2.0.0`)

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.
>
> As shipped, the decision model in section 5 is optional and off by default. It can only veto a buy, never a sell, and it sees four typed facts with no headlines. News holds come from the shared News Gate instead. See [design.md](../../../../design.md) for the shipped behaviour.

## 1. Mandate

Hold a steady risk-on share of the asset when its daily price is in a confirmed 50-day uptrend, and move completely to stablecoins when the 50-day trend breaks down.

- **Strategy ID:** `rules.regime_switch` / `regime-switch-2.0.0`
- **Target markets:** BTC and ETH first, followed by tokenized US stocks using the exact same logic (substituting 50 completed trading days and NYSE regular-session gating for equities).
- **Execution venue:** Spot swaps inside the owner's on-chain vault permit (Base Uniswap 0.05% pool in production; Hedera `OracleSwapAdapter` on test market).
- **Tick cadence:** Evaluates every 5 minutes (live); deterministic trend regime updates once per completed daily close.

---

## 2. Verified Data Sources

All required signals come from free, keyless public endpoints verified live. Core deterministic rules depend **only** on price candles and Chainlink rounds so the same code runs across BTC, ETH, and tokenized US stocks.

| ID | Purpose | Source & Verified Endpoint | Fields / Rate Limits | Required? |
|---|---|---|---|---|
| `SRC_CANDLES` | Completed daily closes and hourly closes for `MA50`, `rv24h`, `r24` | **Primary:** `GET https://api.exchange.coinbase.com/products/{product_id}/candles?granularity={3600\|86400}&start={unix}&end={unix}`<br>**Fallback:** `GET https://api.coinbase.com/api/v3/brokerage/market/products/{product_id}/candles?start={unix}&end={unix}&granularity={ONE_HOUR\|ONE_DAY}` | Exchange: `[time, low, high, open, close, volume]`, max 300 candles/req, 10 RPS.<br>Adv Trade: `candles[].{start, low, high, open, close, volume}`, 30 RPS.<br>*For tokenized US stocks:* substitute verified split-adjusted equity candle feed (completed NYSE daily closes). | **Required** |
| `SRC_SPOT` | Real-time spot reference `REF` for `R7` divergence check | `GET https://api.exchange.coinbase.com/products/{product_id}/ticker` | `price`, `time` (ISO-8601). Fail over to latest 1m candle close if ticker unavailable. | **Required** |
| `SRC_ORACLE` | On-chain fair value, vault price floor, share valuation, and guard P&L | Chainlink `AggregatorV3Interface.latestRoundData()` on active chain, plus Base L2 Sequencer Uptime Feed `0xBCF85224fc0756B9Fa45aA7892530B47e10b6433` on Base Mainnet | `answer / 10^decimals`, `updatedAt`, `roundId`. On Base, verify sequencer `answer == 0` and grace period >= 3600s elapsed since `startedAt`. | **Required** |
| `SRC_FUNDING` | Optional crypto crowding context for decision model `Q3` only | `POST https://api.hyperliquid.xyz/info` with `{"type": "metaAndAssetCtxs"}` | Match `universe[i].name == asset`; read `assetCtxs[i].funding` (hourly rate) and `openInterest`. Historical 24h average via `{"type": "fundingHistory", "coin": asset, "startTime": ms}`. Omit (`null`) on tokenized US stocks. | Optional (model context only) |
| `SRC_NEWS` | Verified recent headlines for hold-back veto `Q1` only | Configured public news/status feed (last 24h headlines for asset/market) | Array of `{timestamp_utc, source, headline}`. News may **only** cause a hold-back; never initiates or enlarges trades. | Optional (veto only) |

---

## 3. Deterministic Signals and Exact Formulas

All daily indicators use **strictly completed daily closes** (zero look-ahead).
- **Crypto markets (24/7):** Day `d` closes at `23:59:59 UTC` (the close of the `23:00–24:00 UTC` hourly candle). At any tick during UTC day `d`, the latest completed daily close is `C[d-1]`.
- **Tokenized US stocks:** Day `d` closes at the official NYSE regular-session close (`16:00 America/New_York`, excluding halts/holidays). Use the last `MA_LEN` completed regular trading days, split-adjusted.

### 3.1 Core Trend Signal (`MA50` Hysteresis State Machine)

Let `C[-1], C[-2], ..., C[-N]` be the most recent `N = MA_LEN` completed daily closes (`MA_LEN = 50` default), and let `B = HYSTERESIS_PCT` (`0.03` = 3% default).

1. **50-day Simple Moving Average:**
   ```
   MA50 = (1 / N) * sum(C[-k] for k in 1..N)
   ```
2. **Close distance to MA50 (percent):**
   ```
   dist_ma50 = (C[-1] / MA50) - 1.0
   ```
3. **Persisted Hysteresis State (`regime` in `{"RISK_ON", "RISK_OFF"}`):**
   Updated **once per completed daily close** (persisted in agent state across ticks and permit renewals):
   - **Cold start initialization** (if no prior state exists):
     ```
     regime = "RISK_ON" if C[-1] >= MA50 else "RISK_OFF"
     ```
   - **Daily update** (when a new completed daily close `C[-1]` arrives):
     ```
     if C[-1] > MA50 * (1.0 + B):
         regime = "RISK_ON"
     elif C[-1] < MA50 * (1.0 - B):
         regime = "RISK_OFF"
     # else: keep prior regime unchanged (deadband between -3% and +3%)
     ```
4. **Published Deterministic Signal Score (`score`):**
   ```
   score = +100 if regime == "RISK_ON" else -100
   ```
5. **Target Asset Share (`target_share`):**
   ```
   target_share = RISK_ON_SHARE if score == +100 else 0.0   # default 0.60 or 0.00
   ```

### 3.2 Volatility, Return, and Portfolio State Signals

Evaluated on every tick `t` using the last 744 completed hourly closes `P[-1], ..., P[-744]`, Chainlink oracle price `ORC`, and real-time spot reference `REF`:

1. **Hourly log returns:** `lr[k] = ln(P[k] / P[k-1])`.
2. **24-hour realized volatility (`rv24h`):**
   ```
   rv24h = stdev_sample(lr[-24:]) * sqrt(24)
   ```
3. **30-day median baseline (`med_rv24h`):**
   Median of the 30 daily snapshots of `rv24h` taken at 24-hour intervals over the preceding 30 days (`t - 24h, t - 48h, ..., t - 720h`).
4. **Market Weather (`weather`):**
   ```
   weather = "stormy" if rv24h > 2.0 * med_rv24h
             else "calm" if rv24h < 0.8 * med_rv24h
             else "normal"
   ```
5. **24-hour spot return (`r24_bps`):**
   ```
   r24_bps = ((REF / P[-24]) - 1.0) * 10000
   ```
6. **Current Vault Field Value and Asset Share:**
   ```
   field_value   = stable_balance + asset_balance * ORC
   current_share = (asset_balance * ORC) / field_value    # 0.0 if field_value <= 0
   ```
7. **Optional Crypto Funding Rate (`funding_24h_ann`, informational only):**
   If `SRC_FUNDING` is configured and fresh (< 2h old), trailing 24-hour mean of Hyperliquid hourly funding rate multiplied by `24 * 365`. Passed to the decision model context; **never** blocks trades deterministically.

### 3.3 Proposed Direction (`lean`)

```
if target_share == 0.0:
    lean = "sell" if (asset_balance * ORC >= MIN_TRADE_USD) else "hold"
elif (target_share - current_share) >= REBALANCE_BAND:     # default 0.10 (10 pp)
    lean = "buy"
elif (current_share - target_share) >= REBALANCE_BAND:
    lean = "sell"
else:
    lean = "hold"
```

---

## 4. Guide Rules (Fixed Deterministic Gate)

Guide rules run in exact numerical order **before** calling the decision model. If any rule blocks, log the rule ID and emit a `HOLD` decision without invoking the model.

| Rule ID | Applies To | Exact Condition (Blocks When True) | Rationale |
|---|---|---|---|
| **`R1`** | Both | Missing history (`< MA_LEN` completed daily closes or `< 20` daily `rv24h` samples), spot `REF` age > `300s`, oracle `ORC` age > `90000s` (25h; or equity feed heartbeat + 600s), or Base L2 sequencer down / in 3600s grace period. | Prevents trading on stale or incomplete data. |
| **`R1e`** | Equities only | Outside NYSE regular trading hours (`09:35–15:55 America/New_York`, skipping first/last 5 min), market holiday, or active exchange/Chainlink halt flag. | Prevents off-hours illiquid equity swaps. |
| **`R2`** | **Buy only** | `weather == "stormy"` (`rv24h > 2.0 * med_rv24h`). | Never initiates buys during volatility storms. **Never blocks Risk-Off sells.** |
| **`R3`** | **Buy only** | `r24_bps > 800` (spot jumped > +8% in the last 24h; equities: `> 600` bps). | Avoids chasing vertical single-day spikes. |
| **`R4`** | Both | `lean == "hold"` (share within `±REBALANCE_BAND` of `target_share`, or already flat in `RISK_OFF`). | Enforces low turnover and deadband discipline. |
| **`R5`** | Both | Buy when `current_share >= RISK_ON_SHARE + REBALANCE_BAND`, or sell when `asset_balance * ORC < MIN_TRADE_USD`. | Hard position boundary check. |
| **`R6`** | Both | **Opposite-direction cooldown:** Buy within `12h` of last executed sell, OR rebalance sell (`target_share > 0`) within `12h` of last executed buy.<br>**Same-direction spacing:** Any trade within `1h` of the previous executed trade in the same direction.<br>*Note:* Full Risk-Off exits (`target_share == 0.0`) bypass the 12h opposite cooldown so a sudden trend break can exit promptly, while still keeping 1h spacing and 6h window caps. | Stops rapid ping-pong flips while preserving timely exits. |
| **`R7`** | Both | `abs(ORC / REF - 1.0) * 10000 > 150` (oracle diverges > 1.5% from spot reference). | Protects against oracle lag or venue dislocation. |
| **`R8`** | Both | Permit constraint would be violated: permit expired, `window_count_6h(lean) >= MAX_TRADES_6H` (default 2), remaining permit budget `< MIN_TRADE_USD`, or computed order size `< MIN_TRADE_USD` (`$5`). | Enforces on-chain permit boundaries prior to quoting. |
| **`R9`** | **Buy only** | Active `G2` 24-hour buy pause (`now < buy_pause_until`) or active `G3` 48-hour flip cooldown (`now < flip_pause_until` when `last_dir == "sell"`). | Enforces post-shock and anti-whipsaw buy cooldowns without blocking Risk-Off exits. |
| **`R28`** | Both | Live swap quote total cost (pool fee + estimated price impact vs `REF`) exceeds venue limit: `35 bps` on Base Uniswap 0.05% pool, `100 bps` on Hedera `OracleSwapAdapter`. | Prevents paying abnormal spread/impact. |

---

## 5. Decision Model (`d1.3-ultra` via OpenRouter)

The decision model is invoked **only** when `lean in {"buy", "sell"}` AND all guide rules `R1`–`R28` pass.

### Hard Invariants
1. **Confirm or veto only:** The model can NEVER propose a trade, flip the direction, or increase size above the deterministic cap.
2. **News only holds back:** Attached news headlines may only increase `P(Q1 = Yes)` and veto/hold back a proposed trade.
3. **Strict typed schema:** The model receives ONLY a deterministic JSON facts object + up to 5 recent verified headlines (no free-form chat history, no personal or vault-identifying info).
4. **Fail-safe:** Any API error, timeout (> 15s), malformed output, or missing probabilities defaults to **VETO (`HOLD`)** and increments `G7`.

### Typed Input Payload
```json
{
  "asset": "BTC",
  "market_type": "crypto",
  "proposed_action": "buy",
  "reason_code": "REGIME_RISK_ON",
  "facts": {
    "last_daily_close": 84210.50,
    "ma50": 80450.00,
    "dist_ma50_pct": 4.67,
    "hysteresis_buffer_pct": 3.0,
    "regime": "RISK_ON",
    "current_share_pct": 0.0,
    "target_share_pct": 60.0,
    "weather": "normal",
    "rv24h_vs_median": 1.12,
    "return_24h_pct": 2.35,
    "oracle_vs_spot_bps": 18,
    "quote_cost_bps": 9,
    "funding_24h_ann_pct": 11.4,
    "recent_trades_7d": 0
  },
  "headlines_24h": [
    {"time_utc": "2026-12-04T06:00Z", "source": "reuters", "text": "..."}
  ]
}
```

### Typed Questions and Decision Thresholds

The model returns calibrated probabilities for three fixed typed questions:

| ID | Type | Question | Confirmation / Veto Rule |
|---|---|---|---|
| **`Q1`** | Yes / No | *"Do the attached 24-hour headlines report an unresolved acute shock for this asset or venue, such as an exchange insolvency, protocol exploit, stablecoin depeg, trading halt, or unscheduled corporate halt, that warrants holding back this proposed trade?"* | If `P(Yes) >= 0.65` -> **VETO (`model-news-veto`)**. News can only hold back. |
| **`Q2`** | 4-Choice (`A/B/C/D`) | *"Given the typed facts above, how cleanly does the proposed action align with the 50-day trend switch mandate?"*<br>`A`: Strongly aligned<br>`B`: Moderately aligned<br>`C`: Weak or noisy<br>`D`: Contradicts mandate | **For `buy`:** Confirm at full tier (`1.0x`) if `P(A) >= 0.55` and `P(A) + P(B) >= 0.80`; confirm at half tier (`0.5x`) if `P(A) + P(B) >= 0.70`; else **VETO (`model-low-conviction`)**.<br>**For `sell` (Risk-Off exit):** Confirm at full tier (`1.0x`) if `P(A) + P(B) >= 0.60`; else **VETO**. (Lower bar avoids delaying protective exits.) |
| **`Q3`** | Yes / No | *"Are current market conditions abnormally stressed or crowded, such as extreme positive funding on a buy, near-limit oracle divergence, or elevated volatility, enough to trim trade size by half?"* | If `P(Yes) >= 0.65` on a `buy` -> multiply tier by `0.5` (never increases size; ignored on full Risk-Off `sell` exits). |

---

## 6. Sizing, Permit Limits, and On-Chain Execution

### Permit Structure (Enforced On-Chain by Vault)
- **Token pair:** One stablecoin ↔ one risk asset per grant pair (`buy` grant and `sell` grant).
- **Permit expiry:** `7 days` (default; owner-adjustable up to 14 days).
- **Per-trade cap (`CAP_USD`):** `10%` of vault field value at permit creation/renewal (default `$25` on a `$250` field; sell token cap = `CAP_USD / ORC_at_renewal`).
- **Permit budget (`BUDGET_USD`):** `60%` of vault field value per direction per 7-day permit (default `$150` buy budget and `$150` sell budget on a `$250` field, allowing a complete 0% ↔ 60% regime transition within one permit).
- **Rate cap (`MAX_TRADES_6H`):** `2` trades per 6-hour rolling window per direction (default; vault supports 2–4).
- **Vault price floor (`FLOOR_BPS`):** `150 bps` (1.5%) below Chainlink `ORC`. Every swap passes `minAmountOut = fair_output_at_ORC * (1 - 0.015)`. Any worse fill reverts on-chain and counts as a `floor-revert`.

### Exact Order Size Formula
Let `tier in {0.5, 1.0}` be the confirmed tier from Section 5, and `MIN_TRADE_USD = 5.0`.

- **When `lean == "buy"`:**
  ```
  need_usd = max(0.0, target_share * field_value - asset_balance * ORC)
  order_usd = min(need_usd, tier * CAP_USD, buy_budget_remaining, stable_balance)
  if order_usd < MIN_TRADE_USD: HOLD ("too-small")
  ```
- **When `lean == "sell"`:**
  ```
  need_usd = max(0.0, asset_balance * ORC - target_share * field_value)
  max_sell_usd = min(tier * CAP_USD, sell_token_cap * ORC, sell_token_budget_remaining * ORC, asset_balance * ORC)
  if target_share == 0.0 and need_usd <= max_sell_usd:
      order_qty = asset_balance            # clean full exit with no dust left over
  else:
      order_qty = min(need_usd, max_sell_usd) / ORC
  if order_qty * ORC < MIN_TRADE_USD: HOLD ("too-small")
  ```

---

## 7. Safeguards (`G1`–`G8`)

Safeguards track the agent's **own trading book** (`book_val = own_net_cash + own_net_units * ORC`, baseline `v0` recorded at hire or owner re-approval).

**Critical v2 design principle:** Daily volatility shocks (`G2`) pause **new buys** only and **never park the agent or block Risk-Off sells**. Parking stops all trading without liquidating holdings, so only genuine sustained loss, whipsaw churn, or broken execution should trigger a park. When a park occurs while `asset_balance > 0`, the UI must prominently alert the owner that Risk-Off sells are also paused until the owner resumes or exits manually.

| Guard ID | Trigger Condition | Action | Baseline / Reset |
|---|---|---|---|
| **`G1`** | Own-trade book loss since hire or last resume `<= -12%` of reference field value (`v - v0 <= -0.12 * fv0`; `-$30` on a `$250` field). | **PARK** (halt all trading; notify owner). | Resets `v0, fv0` only upon explicit owner re-approval. |
| **`G2`** | Trailing 24-hour book loss `<= -4%` of current field value (`v - v_24h_ago <= -0.04 * field_value`; `-$10` on `$250`). | **24-hour BUY pause** (`R9`). Risk-Off sells remain active. **Never parks.** | Auto-clears after 24 hours. |
| **`G3`** | Direction flips among own executed trades since last reset: **3 flips within 14 days** -> 48-hour BUY flip cooldown (`R9`). **5 flips within 30 days** -> **PARK**. | Cooldown at 3 flips; **PARK** at 5 flips. | Window starts at `max(last_reset_ts, now - window)`. |
| **`G5`** | Trailing 30-day cumulative execution gap/fee cost `>= 3%` of weekly permit budget (`$4.50` on `$150`) **AND** `v - v0 < 0`. | **PARK** (stops fee bleed). | Window starts at `max(last_reset_ts, now - 30d)`. |
| **`G6`** | Trailing 30-day sum of realized P&L on closed sells `<= -10%` of current field value (`-$25` on `$250`). | **PARK** (catches realized whipsaw loss). | Window starts at `max(last_reset_ts, now - 30d)`. |
| **`G7`** | Decision model (`d1.3-ultra`) fails, times out, or returns invalid schema **3 consecutive times**. | **Fail-safe HOLD** until model health recovers; alert operator. | Resets to 0 on first valid model response. |
| **`G8`** | Mean execution gap vs Chainlink `ORC` over the last 5 fills exceeds venue limit (`50 bps` on Base 0.05% pool; `125 bps` on Hedera). | **PARK** (protects against broken routing or toxic slippage). | Clears fill-gap buffer on owner re-approval. |

---

## 8. Owner-Adjustable Settings and Safe Bounds

Keep the default settings pre-selected. Advanced owners may adjust only these bounded settings when issuing or renewing a permit:

| Setting | Internal Key | Default | Allowed Bounds | Notes for Crypto vs Tokenized US Stocks |
|---|---|---|---|---|
| **Risk-On Target Share** | `risk_on_share` | `60%` | `30%` to `80%` (steps of 5%) | Lower to `40%`–`50%` for higher-volatility assets like ETH or high-beta stocks if the owner prefers smaller drawdowns. |
| **Trend Lookback Days** | `ma_len` | `50` days | `30` to `100` days | Crypto: completed UTC calendar days. US stocks: completed NYSE regular trading days (`50` trading days is about 10 calendar weeks). |
| **Trend Flip Buffer** | `hysteresis_pct` | `3.0%` | `2.0%` to `5.0%` | `3.0%` default works across BTC and ETH; `2.0%` is an appropriate preset option for lower-volatility US blue-chip stocks after equity backtesting. |
| **Rebalance Drift Band** | `rebalance_band` | `10%` | `5%` to `15%` | Prevents churn while Risk-On; ignored during Risk-Off exits to `0%`. |
| **Per-Trade Cap** | `cap_pct` | `10%` of field | `5%` to `20%` of field (min `$10`) | Enforced on-chain by vault permit. |
| **Weekly Permit Budget** | `budget_pct` | `60%` of field | `40%` to `100%` of field | Set at least equal to `risk_on_share` so a full entry or exit completes within one 7-day permit. |
| **Max Loss Park Line (`G1`)** | `g1_loss_pct` | `12%` of field | `8%` to `20%` of field | Tighter values park more often during volatile chop. |

---

## 9. User-Facing Copy and Journal Sentence Templates

All user-facing text below contains **no parentheses and no em dashes**. Every template is populated strictly from deterministic typed facts and model outputs.

### 9.1 Strategy Card Copy

- **What it does:** Weathervane watches the 50-day price trend. When the daily close rises more than 3 percent above the 50-day average, it builds up to a 60 percent position and keeps the rest in stablecoins. When the daily close falls more than 3 percent below the 50-day average, it sells back to 100 percent stablecoins until the trend recovers. Before every trade, a risk model checks current market facts and recent news headlines and can hold the trade back.
- **How often it trades:** Most weeks it does nothing. In historical testing, roughly 4 out of 5 weeks had zero trades. When a trend changes, it steps in or out over about a day in capped chunks, averaging roughly 9 trend shifts per year.
- **Risks:** Weathervane can lose money. In choppy sideways markets, false breakouts can cause repeated small losses and lag simply holding the asset. During sharp crashes, the 50-day trend exits with a delay, so the vault will still absorb part of the drop before reaching cash. Past historical results do not guarantee future performance.

### 9.2 Journal Sentence Templates

#### Executed Buy: Building Risk-On Position
- **Template:** `Bought {order_usd} {stable} of {asset}. {asset} closed {dist_abs_pct} percent above its {ma_len}-day average, moving holdings toward the {target_share_pct} percent target.`
- **Example:** `Bought 25 USDC of BTC. BTC closed 4.7 percent above its 50-day average, moving holdings toward the 60 percent target.`

#### Executed Buy: Reduced Size Due to Caution
- **Template:** `Bought {order_usd} {stable} of {asset} at half size. {asset} closed {dist_abs_pct} percent above its {ma_len}-day average, and the risk check scaled the order down due to {caution_reason}.`
- **Example:** `Bought 12.50 USDC of BTC at half size. BTC closed 4.2 percent above its 50-day average, and the risk check scaled the order down due to elevated funding.`

#### Executed Sell: Risk-Off Trend Exit
- **Template:** `Sold {order_usd} {stable} of {asset} to move toward cash. {asset} closed {dist_abs_pct} percent below its {ma_len}-day average, turning the trend off.`
- **Example:** `Sold 25 USDC of BTC to move toward cash. BTC closed 3.8 percent below its 50-day average, turning the trend off.`

#### Executed Sell: Final Chunk Completing Exit to Cash
- **Template:** `Sold the remaining {order_usd} {stable} of {asset} to reach 100 percent {stable}. {asset} remains {dist_abs_pct} percent below its {ma_len}-day average.`
- **Example:** `Sold the remaining 18.40 USDC of ETH to reach 100 percent USDC. ETH remains 5.1 percent below its 50-day average.`

#### Executed Sell: Drift Rebalance Trim Inside Uptrend
- **Template:** `Trimmed {order_usd} {stable} of {asset} to stay near the {target_share_pct} percent target. {asset} rose to {current_share_pct} percent of the vault during the uptrend.`
- **Example:** `Trimmed 25 USDC of BTC to stay near the 60 percent target. BTC rose to 71 percent of the vault during the uptrend.`

#### Hold: On Target or Quiet Regime
- **Template for Risk-On on target:** `Held steady at {current_share_pct} percent {asset}. The {ma_len}-day trend is up and holdings are within the target band.`
- **Template for Risk-Off in cash:** `Stayed in 100 percent {stable}. {asset} closed {dist_abs_pct} percent below its {ma_len}-day average, so the trend stays off.`

#### Hold: Guide Rule Block
- **R2 Stormy:** `Held back a {asset} buy. Short-term volatility is more than double its 30-day norm.`
- **R3 Spike:** `Held back a {asset} buy. Price jumped {r24_pct} percent in the last 24 hours.`
- **R7 Oracle Gap:** `Held back trading on {asset}. The on-chain price feed differs from spot by {oracle_gap_bps} basis points.`
- **R28 Spread:** `Held back trading on {asset}. Quoted swap cost of {quote_cost_bps} basis points exceeds the venue limit.`
- **R1 / R1e Market Data or Hours:** `Held back trading on {asset}. Required market data is stale or the market session is closed.`

#### Hold: Decision Model Veto
- **Q1 News Veto:** `Held back a proposed {asset} {action}. Recent news headlines flagged an unresolved market shock.`
- **Q2 Conviction Veto:** `Held back a proposed {asset} {action}. The risk model did not confirm the trend signal strongly enough.`
- **G7 Model Fallback:** `Held back a proposed {asset} {action}. The decision model did not return a valid check.`

#### Safeguard Pause or Park
- **G2 Buy Pause:** `Paused new {asset} buys for 24 hours after a {drop_24h_pct} percent daily vault drop. Protective sells remain active.`
- **G3 Flip Cooldown:** `Paused new {asset} buys for 48 hours after 3 recent direction changes.`
- **G1 Park:** `Parked Weathervane on {asset}. Trading losses reached {loss_pct} percent since approval. All automated trades including protective sells are stopped until you review and resume.`
- **G3 / G5 / G6 / G8 Park:** `Parked Weathervane on {asset} because {park_reason}. All automated trades including protective sells are stopped until you review and resume.`

---

## 10. Implementation Checklist and Verification Vectors

1. **State persistence:** Persist `regime` (`RISK_ON` / `RISK_OFF`), `last_completed_day_id`, guard baselines (`v0`, `fv0`, `reset_ts`), executed trade log (`ts`, `dir`, `usd`, `realized_pnl`, `gap_bps`), `buy_pause_until`, and `flip_pause_until`.
2. **Hysteresis unit test:**
   - Given `MA50 = 100.00`, `B = 0.03`, prior `regime = RISK_OFF`:
     - Completed close `102.99` -> stays `RISK_OFF` (`score = -100`, `target_share = 0.00`).
     - Completed close `103.01` -> flips to `RISK_ON` (`score = +100`, `target_share = 0.60`).
   - Next day, `MA50 = 100.00`, prior `regime = RISK_ON`:
     - Completed close `97.01` -> stays `RISK_ON`.
     - Completed close `96.99` -> flips to `RISK_OFF` (`score = -100`, `target_share = 0.00`).
3. **Exit-during-storm test:** Set `weather = "stormy"`, `buy_pause_until = now + 20h`, `regime = RISK_OFF`, `asset_balance * ORC = 150`. Verify `lean == "sell"`, `R2` and `R9` do **not** block, and `order_qty` equals `CAP_USD / ORC` (2 fills per 6h window until balance reaches 0).
4. **No-look-ahead test:** At `14:00 UTC` on day `d`, verify `MA50` and `C[-1]` use day `d-1` close and **ignore** partial day `d` candles.
5. **Pre-equity launch requirement:** Before enabling tokenized US stocks, run `scripts/backtest_v2.py` adapted to split-adjusted NYSE trading-day closes and real Chainlink equity feed round histories to validate `hysteresis_pct` (`2%` vs `3%`) and `R1e` session gating out-of-sample.
