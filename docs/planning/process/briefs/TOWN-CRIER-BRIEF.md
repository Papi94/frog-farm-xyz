# Design a news-driven Farmhand: the "Town Crier" (working name)

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.

Your folder: <tmp>/ff-strat-news/. Design an agent whose core idea is **reading the news** with the decision model, for BTC and ETH and optionally the stocks. Explore evidence-based news effects:
- post-event drift or overreaction reversal after exchange hacks, regulatory actions, ETF flow news, macro releases (CPI, FOMC), and stablecoin depegs;
- "buy the confirmed resolution, not the headline";
- event-driven risk-off.

How the decision model classifies news:
- Map GDELT and RSS items into a fixed typed taxonomy (event type, asset, direction, severity, confirmation count, recency) with `choice` and `noul` questions.
- Measure its classification accuracy on a hand-labelled sample of about 100 to 200 historical headlines (spend at most ).
- Design the prompt-injection defences: headlines are only ever data, never instructions.

Backtest the deterministic layer on historical news timelines (GDELT has free history; check its API limits) joined with the price data. Be explicit about which news history you could actually get. Make it interesting to watch in the app, for example journal lines that cite the headline source and the typed event, but honest.

## Shared context: read carefully
Frog Farm is a smart-vault product. An owner hires trading agents ("Farmhands") under an on-chain **permit** that the vault enforces:
- one token pair per grant (stable ↔ asset), buy and sell grants;
- a per-trade cap and a total budget;
- at most 2–4 trades per 6-hour window;
- an expiry;
- every fill at no worse than **Chainlink price minus about 1–2%**.

Execution is by swap: about 5–10 bps plus impact on Base Uniswap 0.05% pools, and 0.5% per side in the Hedera test market. Model both. Assets: BTC and ETH, and about 10 tokenized US stocks on Base, such as NVDA, AAPL, TSLA, MSFT, AMZN, GOOGL, META, COIN, SPY or QQQ-like tokens. Stocks trade only in US market hours.

**Architecture,** for every Farmhand:
- fixed **guide rules** decide what's allowed;
- a published deterministic **signal score** proposes;
- a **decision model** may confirm or veto but never trade alone. It's Liquid's `liquid/d1.3-ultra-20261130` via OpenRouter `POST https://openrouter.ai/api/alpha/decisions`. It answers typed `choice` questions (options with probabilities) and `noul` yes/no questions over a typed `state`;
- **news may restrict trading.** In *your* design, news may also *propose* trades, if you can show evidence, but the decision model must classify news into a fixed typed event taxonomy. Raw headlines never reach the model as instructions, and are never shown as model-written text;
- **safeguards** park the agent if its own trading loses too much.

**Explainability is mandatory.** Every decision must read as one or two plain sentences built from typed facts, with no parentheses or em dashes. For example: "Bought 20 USDC of ETH. Funding turned deeply negative while price held its 50-day trend."

**Data:** free, keyless, public sources only. For example:
- Coinbase public candles (history back to about 2017);
- Chainlink rounds;
- Hyperliquid public info API (funding, open interest);
- Deribit public data;
- DefiLlama;
- GDELT for news history;
- SEC EDGAR;
- Nasdaq trade-halt RSS;
- Federal Reserve and BLS calendars.

Verify every endpoint from its official docs, respect rate limits, and never send personal or project-identifying details anywhere. Existing hourly BTC and ETH data and an older backtester are in `<tmp>/ff-backtest/`. You may read them.

## The decision model, optional and capped
You may make a small number of real decision-model calls, to test how it classifies news or judges states.
- **The key:** read it ONLY inside a Python process via the OS secret store (macOS `security` CLI; item name redacted). Keep it in memory. **Never print it, log it, write it to a file, or put it on a command line.**
- **Always send** `"provider": {"only": ["liquid"], "allow_fallbacks": false, "zdr": true, "data_collection": "deny"}`.
- **Cap your total spend at $1.** One call costs about $0.00002.
- **Lookahead warning:** the model may have been trained on data that includes the historical outcomes you test, so any historical replay of the model is **contaminated and optimistic**. Report model-in-the-loop results only as an upper bound, clearly labelled. The primary evidence must be the deterministic layers, with the model as "always confirm" and "always veto" bounds.

## Discipline: the owner wants profitable *and* honest
- **Keep parameters few, with round numbers, fixed before out-of-sample testing.** Design on an early period and test on held-out data; walk-forward if you can. Report every variant you tried.
- **Include costs and the permit limits.**
- **Compare against:** holding the same average exposure (the "timing" test), DCA at the same spend, buy and hold, and cash.
- **Report:** result, max drawdown, trades, fees, worst 30-day window, per-year results.
- **"Most likely to be profitable"** means a robust out-of-sample edge after costs, not the best in-sample number. If the evidence says no edge, say so plainly.

## Output, in your folder
- `RESULTS.md`: recommendation first, then evidence and limitations.
- `STRATEGY.md`: precise enough for an engineer:
  - signals, with formulas and sources;
  - rules, with ids;
  - the exact decision-model questions and typed state;
  - news taxonomy and use;
  - sizing;
  - safeguards;
  - owner-adjustable settings, with bounds;
  - journal sentence templates;
  - a plain-words card for users, with an honest risk line.
- Your scripts and data.

Python with the standard library only (`python3 -I`). Install nothing. Don't modify any git repository, and don't read the private notes folder. Return a concise summary with the headline table and your recommendation.
