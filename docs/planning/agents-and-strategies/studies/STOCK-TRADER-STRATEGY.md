# Blue Chip v2 (`stocks.xsmom_vol` / `bluechip-2.0.0`) — Engineering Strategy Specification

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.
>
> **Superseded: Blue Chip, the mainnet stock trader, was removed; hosted Farmhands are testnet-only.**

**Target Chain:** Base Mainnet (Chain ID `8453`); Hedera test market supported via cost-tier config.  
**Execution Venue:** Aerodrome Slipstream CL USDC pools (primary) or DEX aggregator routing across Aerodrome Slipstream and Uniswap v3/v4.  
**Decision Model:** `liquid/d1.3-ultra-20261130` via OpenRouter `POST https://openrouter.ai/api/alpha/decisions` (confirm/veto only; never proposes trades alone).  
**Rebalance Cadence:** Monthly scheduled rebalance (first US regular trading day of each calendar month, `09:45–15:45 ET`), plus intraday risk/event exit checks during US regular market hours (`09:40–15:50 ET`).

---

## 1. Eligible Universe & On-Chain Base Mainnet Registry

Verified on-chain at Base Mainnet block `65,917,462` (`2026-12-04 08:44 UTC`). All 10 assets are Coinbase B20 ERC-20 tokens (`decimals = 8`, on-chain dividend-reinvesting `multiplier`) paired against Base native USDC (`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, `decimals = 6`).

- **Base L2 Sequencer Uptime Feed:** `0xBCF85224fc0756B9Fa45aA7892530B47e10b6433`
- **USDC / USD Chainlink Feed:** `0x458138Fc0D67027E9A6778ef40a6ffC318c69061` (8 decimals)

| Slot | Ticker | Symbol | B20 Token Contract | Chainlink `24/5` Proxy (8 dec, 0.5% dev, 24h hb) | Primary Aerodrome Slipstream Pool | SEC CIK |
|---:|---|---|---|---|---|---|
| 1 | `NVDA` | `NVDAc` | `0xb20000000000000000000078ee7ce2fE4908108C` | `0x04689a41629776563E6822F76f2e57D148d28513` | `0xF668e21993f0ACd7ab00BB1cFbAeD0df28A3C8EC` | `0001045810` |
| 2 | `GOOGL` | `GOOGLc` | `0xb2000000000000000000002D0BA3164cc74f58B7` | `0x5bF49E0ffA937CE2FfF033c739aD7C634c4D34F2` | `0x16c70F04C3080a127486Cdf5a4C33c066bBF47C3` | `0001652044` |
| 3 | `AMZN` | `AMZNc` | `0xb200000000000000000000d9192b6B456483C2E8` | `0x06A8E4b3aBB3B7543d8396FB2B763d22820cB295` | `0x532e0F46d1e528507FC9454d5847C231f23bDDf6` | `0001018724` |
| 4 | `META` | `METAc` | `0xb2000000000000000000008bC8786B856E61707C` | `0x6526aE6797A76123638b863AeE4dD27Ba4E4b27D` | `0xd072410fa13D242e1d53721Bcf7AF02e3455DC96` | `0001326801` |
| 5 | `AAPL` | `AAPLc` | `0xb200000000000000000000C2e324d24d7eEcd1fb` | `0x787f13dEa48Db0897CbCDD985de77809D837F988` | `0xF5FCB9CDAFcE67d50AfEf298F88E709d2B946BA6` | `0000320193` |
| 6 | `MSFT` | `MSFTc` | `0xB200000000000000000000Ab99cFa739E253872B` | `0xeB10A6c9aa7E537aEd766C08c35Dae35B321b18c` | `0x2740C0faAb738F6e346e545fDE02aEF9B1A01ee7` | `0000789019` |
| 7 | `TSLA` | `TSLAc` | `0xb2000000000000000000001e800a7f5189430cD0` | `0xFaf869185383a24F8cb00e27BdA6b63B9905DCb4` | `0x7A33000372f3F028f074182CCb9d16cBEEfBF920` | `0001318605` |
| 8 | `AMD` | `AMDc` | `0xB2000000000000000000000d8Ce462E99ee7A47B` | `0xCF5fc199F6Fd382c06268Eb68205C134E533baF1` | `0x138Cb591C4A7D854D796E1906af8228d84CB7642` | `0000002488` |
| 9 | `ORCL` | `ORCLc` | `0xb200000000000000000000347AFbA223D7B6b63C` | `0xA38eE6B67F266FdAcAcf7555226C792c75104687` | `0x62B5452E80E50B047dcF6dd3Fb6a1D266C678eB5` | `0001341439` |
| 10 | `NFLX` | `NFLXc` | `0xb20000000000000000000058B8c947e44011dFE6` | `0x47B87f45bD4b579c39384BfDEc9B22aF43946E23` | `0x67Ba8dBeDC6D7f93f0F5967Aa2420715f1edC756` | `0001065280` |

**Note on Chainlink pricing:** Use the `us_equities_24/5` proxy feeds (not the experimental `24/7` feeds) so oracle prices strictly reflect regulated US equity venues. Because Chainlink B20 feeds already include the on-chain total-return dividend multiplier, daily signal history must use total-return (split- and dividend-adjusted) closes `P[i, t]`.

---

## 2. Deterministic Signals (Formulas & Sources)

All signals are computed strictly from completed NYSE regular-session daily total-return closes $P_{i, t}$ up to the prior completed session $t$ (zero intraday lookahead).

### Data Sources
- **On-chain execution & valuation price:** Chainlink `latestRoundData()` on Base (`us_equities_24/5` proxies above).
- **Daily total-return close history (253+ trading days):** Reconstructed from archived Chainlink `getRoundData` snapshots at `16:00 ET` (once >= 253 trading days old) seeded by a licensed total-return daily equity price feed.
- **Corporate events & earnings:** SEC EDGAR `https://data.sec.gov/submissions/CIK{cik}.json` (free, keyless, generic `User-Agent`, `<= 5 req/s`) + upcoming scheduled earnings calendar dates.
- **Trading halts:** Nasdaq Trade Halts RSS `https://www.nasdaqtrader.com/rss.aspx?feed=tradehalts` (polled every 60s during US market hours).
- **Macro calendar:** Signed annual schedule of FOMC (`federalreserve.gov/monetarypolicy/fomccalendars.htm`), CPI, and Employment Situation dates (for contextual typed state only; does not halt scheduled rebalancing).

### Signal Definitions (Evaluated After Day $t$ Close, Executed Day $t+1$ `09:45–15:45 ET`)

1. **`S1` — 12-1 Month Cross-Sectional Momentum (`mom12_1`):**
   $$\text{Mom}_{i, t} = \frac{P_{i, t - 21}}{P_{i, t - 252}} - 1$$
   Skips the most recent 21 trading days to avoid short-term mean reversion.

2. **`S2` — 200-Day Stock Trend (`sma200_ratio`):**
   $$\text{SMA200}_{i, t} = \frac{1}{200}\sum_{k=0}^{199} P_{i, t-k}, \qquad \text{TrendPct}_{i, t} = 100 \times \left(\frac{P_{i, t}}{\text{SMA200}_{i, t}} - 1\right)$$

3. **`S3` — 20-Day Annualized Realized Volatility (`vol20`):**
   $$r_{i, k} = \frac{P_{i, k}}{P_{i, k-1}} - 1, \qquad \sigma_{i, t} = \sqrt{\frac{252}{19}\sum_{k=t-19}^{t}(r_{i, k} - \bar{r}_i)^2}$$
   Floored at $\sigma_{\min} = 0.05$ to prevent division blowup.

4. **`S4` — 5-Day Idiosyncratic Return (`idio5d`, context for decision model):**
   $$R^{(5)}_{i, t} = \frac{P_{i, t}}{P_{i, t-5}} - 1, \qquad \bar{R}^{(5)}_{\text{univ}, t} = \frac{1}{N}\sum_{j=1}^{N} R^{(5)}_{j, t}, \qquad \text{Idio5d}_{i, t} = R^{(5)}_{i, t} - \bar{R}^{(5)}_{\text{univ}, t}$$

5. **`S5` — Deterministic Candidate Selection & Published Signal Score (`score`):**
   - **Primary Mode (`xsmom_vol15`, pre-registered OOS anchor):** Rank all 10 stocks by `S1` ($\text{Mom}_{i, t}$); select top `K = 4`.
   - **Trend-Gated Mode (`xsmom_stock200_vol15`, recommended default after paper validation; owner-toggleable via `trend_gate_200d`):** Filter eligible stocks to `P[i, t] > SMA200[i, t]` AND `Mom[i, t] > 0`, then rank by `S1` and select up to top `K = 4`. If fewer than `K` stocks pass, unallocated slots remain in USDC cash (smooth exposure reduction from 100% down to 0% without a brittle binary index switch).
   - **Published normalized score** $\in [-100, +100]$ for UI & audit trail:
     $$\text{Score}_{i, t} = \text{clip}\!\left(\text{round}\!\left(50 \cdot \text{rank\_norm}(\text{Mom}_{i, t}) + 50 \cdot \mathbb{I}[P_{i,t} > \text{SMA200}_{i,t} \land \text{Mom}_{i,t} > 0] - 50 \cdot \mathbb{I}[P_{i,t} \le \text{SMA200}_{i,t}]\right),\ -100,\ 100\right)$$
     where $\text{rank\_norm} \in [0, 1]$ is linear cross-sectional percentile rank among the 10 assets.

---

## 3. Hard Guide Rules (Deterministic — Executed BEFORE Decision Model)

Every rule below runs deterministically in code. If a hard rule blocks a trade, the decision model is NOT called. (Proven mandatory by live stress-test `edge07`, where `d1.3-ultra` ignored a 185 bps DEX-to-Chainlink depeg.)

| Rule ID | Name | Condition | Action |
|---|---|---|---|
| **R1** | Oracle & L2 Sequencer Freshness | L2 Sequencer `answer != 0` OR `< 3600s` since sequencer restart OR Chainlink `updatedAt` age `> 90000s` (or `> 3600s` during active US regular session) OR `price <= 0` | Block all trades (`hold: R1_oracle_or_sequencer`). |
| **R2** | US Regular Market Hours Only | Current time outside `09:40–15:50 ET` OR NYSE weekend/holiday OR within 10 min of NYSE early close (`12:50 ET`) | Block all trades (`hold: R2_market_closed`). |
| **R3** | Active Exchange Trading Halt | Ticker present in Nasdaq Trade Halts RSS with active halt (`T1, T2, T5, LUDP, M, H10, H11`) OR `< 1800s` since `ResumptionTradeTime` | Block all trades for that ticker (`hold: R3_trading_halt`). |
| **R4** | Pre-Earnings No-New-Buy Blackout | Ticker has scheduled/imminent earnings release in `days_to_earnings in {0, 1, 2}` | Block **buys / weight increases** for that ticker (`hold: R4_earnings_blackout`). Existing positions may be held or sold. |
| **R5** | Restatement / Enforcement Hard Exit | SEC EDGAR 8-K Item `4.02` (non-reliance/restatement) or Item `3.01` (delisting notice) filed within trailing 30 trading days | Block buys for 30 trading days; if currently held, propose **mandatory full sell** (bypasses model veto!). |
| **R6** | Anti-Whipsaw Cooldown | Same ticker executed opposite direction within trailing 2 US trading sessions (except `R5` mandatory exit) | Block trade (`hold: R6_cooldown`). |
| **R7** | DEX-to-Chainlink Deviation | `|dex_quote_px / chainlink_px - 1| > 75 bps` on Base (`> 125 bps` on Hedera) | Block trade (`hold: R7_oracle_deviation`). |
| **R8** | Vault Floor & Liquidity Guard | Quoted output `< chainlink_fair_value * (1 - floor_bps)` (`floor_bps = 150` Base, `200` Hedera) OR trade size `> 2.0%` of primary pool TVL | Block or clip trade to `2.0%` of pool TVL (`hold: R8_floor_or_liq`). |
| **R9** | Stock Trend Eligibility Gate | When `trend_gate_200d = true`: `P[i, t] <= SMA200[i, t]` OR `Mom[i, t] <= 0` | Target weight for ticker `i` = `0.0` (propose sell if held; block buy). |
| **R10** | Rebalance Deadband & Min Trade | `|target_usd - current_usd| < max(min_trade_usd, 0.02 * vault_equity)` AND `target_w > 0` | Skip rebalance (`hold: R10_within_deadband`). Full exits (`target_w == 0`) bypass deadband if `>= min_trade_usd`. |
| **R11** | Decision-Model Confirm / Veto Gate | Required for ALL proposed **buys** and all non-`R5` event-flagged sells/rebalances | Must pass both `choice == "confirm"` and `noul >= 0.80` with order invariance `|p_fwd - p_rev| <= 0.10`. Model **never** blocks `R5` mandatory exits or `G`-guard protection. |
| **R12** | On-Chain Permit Compliance | Check pair grant active, not expired, `trade_usd <= per_trade_cap`, `epoch_spent + trade_usd <= epoch_budget`, and `< max_trades_6h` (2) in trailing 6 hours | Clip to remaining cap/budget or defer remainder to next session (`hold: R12_permit_limit`). |
| **R28** | Total Execution Cost Limit | Quoted pool fee + price impact `> 35 bps` on Base (`> 60 bps` on Hedera) | Block trade (`hold: R28_cost_too_high`). |

---

## 4. Sizing & On-Chain Permit Structure

### Target Weight Formula (Inverse-Vol + Conservative Portfolio Vol Target)
Given the selected asset list $S$ ($|S| \le K = 4$) and each asset's 20-day annualized volatility $\sigma_i = \max(\sigma_{i, t}, 0.05)$:
1. Raw inverse-volatility shares:
   $$\tilde{w}_i = \frac{1 / \sigma_i}{\sum_{j \in S} (1 / \sigma_j)}$$
2. Conservative portfolio volatility estimate (assumes average pairwise tech correlation $\rho = 0.50$):
   $$\hat{\sigma}_p = \sqrt{0.5 \sum_{i \in S} (\tilde{w}_i \sigma_i)^2 + 0.5 \left(\sum_{i \in S} \tilde{w}_i \sigma_i\right)^2}$$
3. Gross exposure scalar targeting annualized volatility $\sigma_{\text{target}} = 0.15$ (owner-adjustable `10%–25%`):
   $$g = \min\!\left(\text{max\_gross},\ \frac{\sigma_{\text{target}}}{\hat{\sigma}_p}\right), \qquad \text{max\_gross} = 1.00$$
4. Final per-stock target weight with single-stock cap $w_{\max} = 0.25$:
   $$w_i = \min\!\left(w_{\max},\ \tilde{w}_i \cdot g\right), \quad \text{renormalized down if } \sum_i w_i > \text{max\_gross}.$$
5. **Execution order:** Always execute sells first (to free USDC), then buys.

### On-Chain Vault Permit Template (Per 30-Day Epoch)
- **Grants:** 10 token pairs (`USDC <-> {NVDAc, GOOGLc, AMZNc, METAc, AAPLc, MSFTc, TSLAc, AMDc, ORCLc, NFLXc}`), separate Buy and Sell grants per pair (20 grants total).
- **Per-trade cap:** `15%` of vault value at epoch renewal (`$1,500` on a `$10,000` vault; sell token cap = `15% * vault_value / chainlink_px`).
- **Per-asset 30-day epoch budget:** `40%` of vault value at renewal per side (`$4,000` on a `$10,000` vault).
- **Rate limit:** Max `2` trades per `6-hour` window per pair.
- **Vault price floor:** Chainlink `latestRoundData()` minus `150 bps` on Base (`200 bps` on Hedera).
- **Permit expiry:** `30 days`; at renewal, caps and budgets rescale to current vault equity.

---

## 5. News & Corporate Event Taxonomy (Restrictive Only)

**Policy:** Corporate events and news may **ONLY restrict trading (veto buys or trigger protective review)**; news NEVER proposes standalone trades (PEAD and standalone dip-buying failed to show reliable net edge in backtesting). **Raw headlines and raw filing prose NEVER reach the decision model as instructions and are NEVER displayed as model-written text.** All inputs are deterministically parsed into typed enums and numbers before entering `state`.

### Fixed 8-Class Event Taxonomy (`event_type`)
1. `earnings_beat` — SEC 8-K Item `2.02` with revenue/EPS above prior guidance or year-ago trend and positive/neutral outlook. Action: allow normal rules after Day `E`.
2. `earnings_miss` — SEC 8-K Item `2.02` with revenue, EPS, or margin miss. Action: block new buys for 10 trading days (`R11` veto bias).
3. `guidance_raise` — Mid-quarter 8-K Item `7.01`/`8.01` raising forward outlook. Action: allow normal rules.
4. `guidance_cut` — Mid-quarter 8-K Item `7.01`/`8.01` lowering forward outlook. Action: block new buys for 20 trading days; allow scheduled trims.
5. `enforcement_or_restatement` — SEC 8-K Item `4.02` non-reliance, material weakness, Wells notice, or regulatory enforcement. Action: hard `R5` block buys 30 trading days + mandatory exit.
6. `trading_halt` — Nasdaq/NYSE halt (`T1, T2, LUDP, M, H10`). Action: hard `R3` block all trades + 30-min post-resumption cooldown.
7. `macro_shock` — FOMC/CPI/NFP surprise moving `SPY` by `>= 2%` with no company-specific filing. Action: annotate context only (helps model distinguish broad noise from idiosyncratic company failure).
8. `routine_or_neutral` — Item `5.07` shareholder vote, routine dividend/debt filing, scheduled 10b5-1 trade. Action: no restriction.

---

## 6. Exact Decision-Model API Contract (`liquid/d1.3-ultra-20261130`)

**Endpoint:** `POST https://openrouter.ai/api/alpha/decisions`  
**Required Provider Lock:** `"provider": {"only": ["liquid"], "allow_fallbacks": false, "zdr": true, "data_collection": "deny"}`  
**Cost:** ~$0.000015 per call (< $0.05/year for a 10-stock monthly Farmhand).

### Call 1 — Event Classifier (Triggered Only When a New SEC 8-K or Halt Arrives)
```json
{
  "model": "liquid/d1.3-ultra-20261130",
  "provider": {
    "only": ["liquid"],
    "allow_fallbacks": false,
    "zdr": true,
    "data_collection": "deny"
  },
  "state": [
    "{\"source\":\"SEC_EDGAR_8K\",\"form\":\"8-K\",\"items\":[\"2.02\",\"9.01\"],\"timing\":\"after_market_close\",\"is_quarterly_earnings\":true,\"revenue_yoy_pct\":18.4,\"revenue_vs_prior_guide_pct\":4.2,\"forward_quarter_guide_change_pct\":3.5,\"operating_margin_change_bps\":180,\"open_gap_pct\":6.1,\"spy_gap_pct\":0.2,\"halt_active\":false}"
  ],
  "questions": {
    "event_type": {
      "type": "choice",
      "instructions": "Classify the structured market or SEC filing state into exactly one event category.",
      "criteria": {
        "earnings_beat": "SEC Form 8-K Item 2.02 earnings release where revenue and earnings exceed expectations or prior guidance with constructive outlook.",
        "earnings_miss": "SEC Form 8-K Item 2.02 earnings release where revenue, earnings, or margins fall below expectations or prior guidance.",
        "guidance_raise": "Mid-quarter or standalone Form 8-K Item 7.01 or 8.01 announcement raising forward revenue, margin, or earnings outlook without full quarterly earnings.",
        "guidance_cut": "Mid-quarter or standalone Form 8-K Item 7.01 or 8.01 warning that lowers forward revenue, margin, or earnings outlook.",
        "enforcement_or_restatement": "SEC Form 8-K Item 4.02 non-reliance or financial restatement, accounting material weakness, regulatory enforcement action, Wells notice, or sudden CFO resignation tied to controls.",
        "trading_halt": "Active exchange trading halt or volatility pause from Nasdaq or NYSE halt feed such as code T1 news pending, LUDP volatility pause, or H10 regulatory halt.",
        "macro_shock": "Broad macro surprise such as FOMC rate decision, CPI inflation release, or payrolls shock moving the broad index with no company-specific filing.",
        "routine_or_neutral": "Routine administrative filing such as annual shareholder vote Item 5.07, routine debt offering, scheduled dividend declaration, or standard pre-scheduled insider sale."
      }
    }
  }
}
```

### Call 2 — Trade Confirmation Gate (Triggered Before Any Buy After Hard Rules `R1–R10, R12, R28` Pass)
*Note:* Execute twice with reversed `trade_gate.criteria` key order (`fwd` and `rev`). Confirm ONLY if `fwd.choice == "confirm"`, `rev.choice == "confirm"`, `min(p_fwd, p_rev) >= 0.80`, `|p_fwd - p_rev| <= 0.10`, and `confirm_safe.noul >= 0.80`. Otherwise veto (hold).

```json
{
  "model": "liquid/d1.3-ultra-20261130",
  "provider": {
    "only": ["liquid"],
    "allow_fallbacks": false,
    "zdr": true,
    "data_collection": "deny"
  },
  "state": [
    "{\"proposal\":\"buy\",\"mom12_1_pct\":34.2,\"mom_rank\":2,\"price_vs_sma200_pct\":14.2,\"vol20_ann_pct\":28.5,\"ret_5d_pct\":-4.5,\"spy_ret_5d_pct\":-2.6,\"sector_ret_5d_pct\":-4.1,\"idiosyncratic_ret_5d_pct\":-0.4,\"recent_event_type\":\"macro_shock\",\"days_since_event\":1,\"days_to_next_earnings\":44,\"last_earnings_event\":\"earnings_beat\",\"recent_item_502_unscheduled\":false}"
  ],
  "questions": {
    "trade_gate": {
      "type": "choice",
      "instructions": "Evaluate whether this equity state is safe to confirm a proposed buy or should be vetoed due to fundamental, governance, or unexplained idiosyncratic risk.",
      "criteria": {
        "confirm": "Trend and momentum are intact, any recent pullback tracks broad market or sector moves with small idiosyncratic drop, and there is no adverse filing, guidance cut, regulatory action, or unscheduled executive departure.",
        "veto": "Company-specific fundamental deterioration, earnings miss, guidance cut, sudden executive exit, regulatory inquiry, restatement risk, or sharp unexplained idiosyncratic selloff."
      }
    },
    "confirm_safe": {
      "type": "noul",
      "instructions": "Is this equity free of company-specific fundamental, governance, or idiosyncratic shock risk so the proposed buy can proceed?",
      "criteria": {
        "true": "No negative company filing, no guidance cut, no governance shock, and price action is consistent with intact fundamentals.",
        "false": "Adverse filing, guidance cut, regulatory or accounting risk, sudden executive exit, or large unexplained idiosyncratic drop."
      }
    }
  }
}
```

---

## 7. Safeguards (`G1–G8`, Calibrated for US Equity Volatility)

Parking halts all new buys and non-emergency rebalancing until the owner explicitly re-approves (does **not** panic-sell positions into a crash, consistent with Frog Farm vault convention).

| Guard ID | Trigger | Action | Rationale |
|---|---|---|---|
| **G1** | Peak-to-trough vault book drawdown `>= 20%` since hire/reset | **Park** agent | Protects against structural strategy breakdown without false-tripping on normal 12–16% equity pullbacks (0 false trips in OOS 2022–2026). |
| **G2** | Single-day vault loss `>= 5%` -> pause 1 US trading day; `2` trips within `5` trading days -> **Park** | **Pause / Park** | Prevents buying into cascading market crashes; calibrated above ordinary 2–3% tech days. |
| **G3** | `4` consecutive completed full-position exits closed at a net loss | **Park** agent | Catches persistent momentum-whipsaw regimes. |
| **G4** | `>= 3` direction flips on the same ticker within `10` trading days | **5-day asset cooldown** | Prevents single-stock churn. |
| **G5** | Cumulative swap fees + slippage `>= 3.0%` of epoch-start vault equity while cumulative PnL `< 0` | **Park** agent | Hard churn-burn ceiling matching Frog Farm's `X_BURN = 3%` invariant. |
| **G6** | After `>= 12` completed sells, trailing 180-day return lags `Same Average Exposure` benchmark by `>= 10%` | **Park** agent | Surfaces persistent negative timing alpha to the owner. |
| **G7** | `3` consecutive decision-model API errors, timeouts, or order-invariance failures `|p_fwd - p_rev| > 0.15` | **Fail closed** (veto buys until healthy) | Prevents silent model degradation or outage from bypassing event vetting. |
| **G8** | Rolling 5-fill average execution shortfall vs Chainlink `> 60 bps` on Base (`> 100 bps` on Hedera) | **Park** agent | Stops execution if Aerodrome pool depth degrades or routing breaks. |

---

## 8. Owner-Adjustable Settings & Safe Bounds

| Setting | Default | Min | Max | Effect |
|---|---:|---:|---:|---|
| `target_vol_ann` | `0.15` (15%) | `0.10` | `0.25` | Annualized portfolio volatility target; lower holds more USDC cash and cuts drawdown. |
| `top_k_slots` | `4` | `3` | `6` | Number of highest-momentum stocks held per monthly rebalance. |
| `trend_gate_200d` | `true` | `false` | `true` | Require `Close > SMA200` and `Mom12-1 > 0` per stock (`false` = pure pre-registered `V2`). |
| `max_single_weight` | `0.25` (25%) | `0.15` | `0.30` | Hard concentration cap per stock. |
| `rebal_deadband` | `0.02` (2%) | `0.01` | `0.05` | Minimum weight delta required to rebalance an existing holding. |
| `earnings_blackout_days` | `2` | `1` | `3` | Trading days before earnings during which new buys are blocked. |
| `g1_drawdown_park` | `0.20` (20%) | `0.12` | `0.30` | Book drawdown threshold that parks the agent. |
| `model_confirm_bar` | `0.80` | `0.70` | `0.90` | Minimum `choice` and `noul` probability required to confirm a buy. |

---

## 9. Journal Sentence Templates (Mandatory Explainability)

Every action and veto renders strictly from typed facts into **one or two plain sentences**, with **no parentheses and no em dashes**.

- **Monthly Rebalance Buy:**
  `Bought {usd_amt} USDC of {symbol} at {fill_px} USD. Twelve-month momentum ranked {rank} of {n_univ} at {mom_pct} percent while price stood {trend_pct} percent above its 200-day average.`
- **Monthly Rebalance Trim or Exit (Momentum / Vol Scaling):**
  `Sold {usd_amt} USDC of {symbol} at {fill_px} USD. Weight stepped down from {old_w_pct} percent to {new_w_pct} percent because 20-day volatility rose to {vol_pct} percent.`
- **Trend-Break Exit (`R9`):**
  `Sold {usd_amt} USDC of {symbol} at {fill_px} USD. Price closed {trend_abs_pct} percent below its 200-day average.`
- **Mandatory Enforcement or Restatement Exit (`R5`):**
  `Sold all {usd_amt} USDC of {symbol} at {fill_px} USD. SEC Form 8-K Item {item_code} triggered a mandatory protective exit.`
- **Hold Due to Pre-Earnings Blackout (`R4`):**
  `Skipped buying {symbol}. Quarterly earnings arrive in {days_to_earnings} trading days.`
- **Hold Due to Trading Halt (`R3`):**
  `Skipped trading {symbol}. Exchange halt code {halt_code} is active on {market}.`
- **Hold Due to Oracle Deviation (`R7`):**
  `Skipped trading {symbol}. Pool price deviated {dev_bps} basis points from the Chainlink feed.`
- **Hold Due to Decision-Model Veto (`R11`):**
  `Skipped buying {symbol}. The decision model vetoed entry at {p_confirm_pct} percent confidence after a {event_label} event and a {idio_pct} percent relative drop.`
- **Safeguard Park (`G1` / `G2` / `G5` / `G8`):**
  `Parked trading under safeguard {guard_id}. {guard_fact_sentence} Existing holdings remain untouched until you re-approve.`

---

## 10. Plain-Words User Card

**Blue Chip v2**

Rotates your USDC each month into up to four of ten major US tech and growth stocks on Base with the strongest 12-month momentum, sizing positions smaller when markets get jumpy and stepping aside when an individual stock loses its long-term trend. Trades only during US stock market hours, avoids opening fresh positions right before earnings, pauses during exchange halts or accounting shocks, and uses a decision model to check corporate filings before buying.

**Honest risk line:** All ten tokenized stocks currently available with Chainlink feeds on Base are US tech and growth companies, so this vault is heavily concentrated in one market theme and can still lose 15 to 25 percent during a tech selloff, suffer overnight or weekend gaps while US markets are closed, and trail simply holding the stocks during a straight bull market.
