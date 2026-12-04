// Package sdk is the Farmhand SDK: the small, stable surface a Farmhand strategy is written against.
//
// A strategy reads a Snapshot and returns an Intent (hold, buy, or sell, with a size request) plus typed Reasons. That
// is all it can do. It never builds a transaction, never sets a minimum output, never signs, and never writes a
// report or an audit record. The runner owns those steps, and a strategy has no handle on any of them:
//
//   - the permit and budget checks (grant live, unexpired, budget and rate window left);
//   - sizing limits: every size request is clamped to the grant's per-trade cap, its remaining budget, and the
//     vault's balance, or held when the strategy asks for that;
//   - minAmountOut, set from on-chain reads for the exact amount: the vault price floor, raised to a fresh venue quote
//     less the owner's slippage limit, or that quote bound alone for a token whose vault price check is off;
//   - preflights, simulation, and signing with the scoped operator key;
//   - the signed reports and the audit log.
//
// Guards add checks before and after the strategy. A guard can only veto a trade or lower its size; the engine takes
// the minimum of every limit, so no guard, sizer, or strategy can raise a size above what the permit allows.
//
// Signals come from SignalSource implementations. The runner fetches each source the engine declares (Engine.Signals:
// the spec's, plus any its settings' parts add), with a timeout, and puts the typed Reading in the Snapshot. A required source that is missing or stale holds the tick
// before the strategy runs.
//
// Strategies register at compile time with Register, usually from an init function, and the farmhand command links
// them in with a blank import. There is no dynamic loading.
//
// The pure part of the runner, Engine.Evaluate, lives in this package so strategy authors can test their strategy
// with the exact clamping and guard logic the runner uses. The parts that touch the chain (the floor read, the
// preflights, simulation, signing, reporting, and the audit log) live in the backend's internal packages.
package sdk
