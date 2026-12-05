package fleet

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/farmhand"
	"github.com/Papi94/frog-farm-xyz/backend/internal/fills"
	"github.com/Papi94/frog-farm-xyz/backend/internal/market"
	"github.com/Papi94/frog-farm-xyz/backend/internal/minout"
	"github.com/Papi94/frog-farm-xyz/backend/internal/params"
	"github.com/Papi94/frog-farm-xyz/backend/internal/policy"
	"github.com/Papi94/frog-farm-xyz/backend/internal/preflight"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
	"github.com/Papi94/frog-farm-xyz/backend/internal/reporter"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// sdkFetchTimeout bounds each signal source on a tick, as in the single-vault runner.
const sdkFetchTimeout = 15 * time.Second

// unitKey identifies one Farmhand trading one asset on one vault.
type unitKey struct {
	vault    common.Address
	farmhand string
	asset    common.Address
}

// unit is a built farmhand for one key. It is rebuilt when the settings or the grants change.
type unit struct {
	fh          *farmhand.Farmhand
	log         *audit.Log
	fingerprint string
	// rep is the unit's reporter, when reporting is on and its authorizations could be signed; reportTried is the
	// last attempt, so a failed one is retried at most every reportRetry.
	rep         *reporter.Reporter
	reportTried time.Time
	// repStarted is when rep started; it is restarted after a third of the authorization lifetime, which renews the
	// authorizations before they expire.
	repStarted time.Time
	// build is what the reporter needs to start.
	spec   sdk.Spec
	stable common.Address
	buy    *big.Int
	sell   *big.Int
}

// unitDrain bounds how long a rebuilt or retired unit waits for its queued reports.
const unitDrain = 5 * time.Second

// reportRetry is how often a unit whose reporter could not start tries again.
const reportRetry = 10 * time.Minute

// closeWithin drains the unit's reports until ctx ends, then closes its audit log.
func (u *unit) closeWithin(ctx context.Context) {
	if u.rep != nil {
		_ = u.rep.Close(ctx)
	}
	_ = u.log.Close()
}

// holdError is a unit build failure with a typed hold code.
type holdError struct {
	code string
	err  error
}

func (e *holdError) Error() string { return e.code + ": " + e.err.Error() }
func (e *holdError) Unwrap() error { return e.err }

func hold(code string, format string, args ...any) error {
	return &holdError{code: code, err: fmt.Errorf(format, args...)}
}

// UnitDir is a unit's state directory: <state>/<chainId>/<vault>/<farmhand>/<asset>. Its audit.jsonl is the unit's
// audit log, from which its book, its reset, and any park are restored after a restart.
func UnitDir(stateDir string, chainID uint64, v common.Address, farmhandName string, asset common.Address) string {
	return filepath.Join(vaultDir(stateDir, chainID, v), farmhandName, strings.ToLower(asset.Hex()))
}

// unitFor returns the cached unit for k, rebuilding it when its settings or grants changed.
func (f *Fleet) unitFor(ctx context.Context, k unitKey, ver settings.Verified, spec sdk.Spec, stable common.Address, buy, sell *big.Int) (*unit, error) {
	fp := ver.Settings.Hash.Hex() + "|" + idString(buy) + "|" + idString(sell)
	if u, ok := f.units[k]; ok {
		if u.fingerprint == fp {
			f.attachReporter(ctx, k, u)
			return u, nil
		}
		closeUnits(ctx, []*unit{u})
		delete(f.units, k)
	}
	u, err := f.buildUnit(k, ver, spec, stable, buy, sell)
	if err != nil {
		return nil, err
	}
	u.fingerprint = fp
	u.spec, u.stable, u.buy, u.sell = spec, stable, buy, sell
	f.units[k] = u
	f.attachReporter(ctx, k, u)
	return u, nil
}

// attachReporter starts the unit's reporter when reporting is on and it has none, at most every reportRetry. A
// failure is logged and leaves the unit trading without reports.
func (f *Fleet) attachReporter(ctx context.Context, k unitKey, u *unit) {
	if f.cfg.Reporting == nil {
		return
	}
	now := f.cfg.Now()
	if u.rep != nil && now.Sub(u.repStarted) >= f.cfg.Reporting.Lifetime/3 {
		ctx, cancel := context.WithTimeout(ctx, unitDrain)
		_ = u.rep.Close(ctx)
		cancel()
		u.rep, u.fh.Reports, u.reportTried = nil, nil, time.Time{}
	}
	if u.rep != nil {
		return
	}
	if !u.reportTried.IsZero() && now.Sub(u.reportTried) < reportRetry {
		return
	}
	u.reportTried = now
	rep, err := f.startReporter(ctx, k, u.spec, u.stable, u.buy, u.sell, u.log)
	if err != nil {
		f.cfg.Logger.Warn("fleet: signed reporting not started for this unit; it trades without reports", "vault", k.vault.Hex(),
			"farmhand", k.farmhand, "asset", k.asset.Hex(), "err", f.cfg.Redactor.Error(err))
		return
	}
	u.rep, u.fh.Reports, u.repStarted = rep, rep, now
	f.cfg.Logger.Info("fleet: signed reporting on", "vault", k.vault.Hex(), "farmhand", k.farmhand, "asset", k.asset.Hex(),
		"reporter", rep.Address().Hex())
}

// buildUnit wires one farmhand exactly as the single-vault runner does for --strategy, with the owner's verified
// settings in place of the parameter and settings files.
func (f *Fleet) buildUnit(k unitKey, ver settings.Verified, spec sdk.Spec, stable common.Address, buy, sell *big.Int) (*unit, error) {
	cfg := f.cfg
	chain := cfg.Chain
	stableTok, ok := chain.Token(stable)
	if !ok {
		return nil, hold(ReasonTokenNotConfigured, "stable %s is not in the chain config", stable.Hex())
	}
	assetTok, ok := chain.Token(k.asset)
	if !ok {
		return nil, hold(ReasonTokenNotConfigured, "asset %s is not in the chain config", k.asset.Hex())
	}
	mkt, ok := cfg.MarketFor(assetTok.Symbol)
	if !ok {
		return nil, hold(ReasonMarketUnknown, "no reference market for %s", assetTok.Symbol)
	}

	raw := ver.Settings.Canonical
	skew := sdkSkew(chain.Execution.FeedFutureSkew())
	var model sdk.DecisionModel
	if farmhand.SDKNeedsModel(spec, raw) {
		m, err := f.decisionModel()
		if err != nil {
			return nil, hold(ReasonModelUnavailable, "decision model: %v", err)
		}
		if m == nil {
			return nil, hold(ReasonModelUnavailable, "the settings use the decision model and no OpenRouter key is configured")
		}
		model = m
	}
	eng, err := sdk.NewEngine(spec, raw, sdk.Options{FutureSkew: skew, Model: model})
	if err != nil {
		return nil, fmt.Errorf("engine: %w", err)
	}
	if eng.Settings().Hash != ver.Settings.Hash.Hex() {
		return nil, errors.New("engine settings hash differs from the verified settingsHash")
	}
	srcs, err := cfg.Sources(eng, mkt, assetTok.Feed)
	if err != nil {
		return nil, fmt.Errorf("signal sources: %w", err)
	}

	// The settings are the owner's parameters. The Stock Trader fields the policy still validates are set so they
	// never bind before the strategy's own pacing and the grant's on-chain rate limit: the SDK path sizes through
	// DecideSized, never from TradeSize, and answers with confidence 1.
	prm := params.StockTrader{
		ChainID: chain.ChainID, Vault: k.vault, GrantIDs: params.GrantIDs{Buy: buy, Sell: sell},
		StockToken: assetTok.Address, QuoteToken: stableTok.Address, TradeSize: "1", CooldownSeconds: 60,
		MaxTradesPerDay: 48, MinConfidence: 1, MarketHoursOnly: true,
		Provider: params.Provider{Name: "mock", Model: "fleet-sdk"},
	}
	feeds := map[common.Address]common.Address{}
	for _, t := range chain.Tokens {
		if t.Feed != (common.Address{}) {
			feeds[t.Address] = t.Feed
		}
	}
	exe := chain.Execution
	var maxFee *big.Int
	if v := exe.MaxFeePerGas(); v > 0 {
		maxFee = new(big.Int).SetUint64(v)
	}
	dir := UnitDir(cfg.StateDir, chain.ChainID, k.vault, k.farmhand, k.asset)
	// Every transaction is recorded, synced, in the unit's send log before it is broadcast, so a crash before the
	// tick's audit record can never hide a sent trade from the book (farmhand.MergeSends).
	sends := &farmhand.SendLog{Path: filepath.Join(dir, "sends.jsonl")}
	var beforeSend func(*types.Transaction, uint64) error
	if !cfg.DryRun {
		beforeSend = sends.Hook(farmhand.SendMeta{Strategy: spec.Name, ChainID: chain.ChainID, Vault: k.vault.Hex(),
			SettingsHash: eng.Settings().Hash, Asset: assetTok.Symbol, Buy: buy, Sell: sell, Now: cfg.Now})
	}
	executor, err := exec.New(f.backend, exec.Options{
		ChainID: new(big.Int).SetUint64(chain.ChainID), Vault: k.vault, From: cfg.Operator, Signer: cfg.Signer,
		DryRun: cfg.DryRun, MaxGas: exe.MaxGas, MaxFeePerGas: maxFee, FeeMode: exe.FeeMode,
		ReceiptTimeout: time.Duration(exe.ReceiptTimeoutSeconds) * time.Second, PollInterval: cfg.PollInterval, Now: cfg.Now,
		BeforeSend: beforeSend,
	})
	if err != nil {
		return nil, err
	}
	checker, err := preflight.New(preflight.Config{
		Operator: cfg.Operator, MaxGas: exe.MaxGas, GasTrades: chain.Preflight.OperatorGasTrades, SellGasTrades: 1,
		InventoryAdapters: chain.Preflight.InventoryAdapters,
	}, f.backend, executor)
	if err != nil {
		return nil, err
	}
	vc := vault.NewClient(f.backend, k.vault)
	pol, err := policy.New(policy.Config{
		ChainID: chain.ChainID, Params: prm, Operator: cfg.Operator, ExpectedFeeds: feeds, MarketOpen: chain.MarketHours.IsOpen,
		DecisionTTL: time.Duration(exe.DecisionTTLSeconds) * time.Second, Deadline: time.Duration(exe.DeadlineSeconds) * time.Second,
		Preflight: checker,
		// The minimum output: the vault floor and a fresh on-chain venue quote less the owner's slippage limit from
		// the signed settings, or the quote bound alone for a token whose price check is off.
		Quotes: &minout.Venue{Caller: f.backend, Vault: k.vault, QuoterV2: chain.Uniswap.QuoterV2, V4Quoter: chain.Uniswap.V4Quoter,
			Guarded: chain.Uniswap.GuardedAdapters},
		MaxSlippageBps:  eng.MaxSlippageBps(),
		GuardedAdapters: chain.Uniswap.GuardedAdapters,
	}, vc, cfg.Resolver)
	if err != nil {
		return nil, err
	}

	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	auditPath := filepath.Join(dir, "audit.jsonl")
	trades, err := audit.Trades(auditPath)
	if err != nil {
		return nil, fmt.Errorf("read audit log: %w", err)
	}
	var grants []*big.Int
	for _, g := range []*big.Int{buy, sell} {
		if g != nil {
			grants = append(grants, g)
		}
	}
	// The unit's own audit log restores its book on these grants, when the current settings took effect, and any
	// park under them. New owner settings have a new hash, so they start a fresh reset and clear the park.
	hist, err := farmhand.LoadSDKHistory(auditPath, farmhand.BookFilter{
		Strategy: spec.Name, ChainID: chain.ChainID, Vault: k.vault, Grants: grants,
	}, spec, eng.Settings().Hash)
	if err != nil {
		return nil, fmt.Errorf("read the strategy's book from the audit log: %w", err)
	}
	sent, err := farmhand.LoadSends(sends.Path)
	if err != nil {
		return nil, fmt.Errorf("read the send log: %w", err)
	}
	hist.Trades, hist.ResetAt = farmhand.MergeSends(hist.Trades, hist.ResetAt, sent, farmhand.BookFilter{
		Strategy: spec.Name, ChainID: chain.ChainID, Vault: k.vault, Grants: grants,
	}, eng.Settings().Hash)
	log, err := audit.Open(auditPath, cfg.Redactor)
	if err != nil {
		return nil, err
	}
	// A strategy that sells on its cost basis reconciles its book of fills before every sale; its checkpoint lives in
	// the unit's state directory, so a restart rescans the chain, if ever, only from the last agreed block.
	var basis farmhand.BasisChecker
	expiryExit := ver.Settings.WeathervaneV3 != nil && ver.Settings.WeathervaneV3.ExitBeforeExpiry
	if expiryExit && f.nonces == nil {
		cfg.Logger.Warn("fleet: expiry exit cannot reconcile replacements without a mined nonce reader",
			"vault", k.vault.Hex(), "asset", assetTok.Symbol)
	}
	if (spec.VerifyBasis && eng.Sells() && cfg.Fills != nil) || expiryExit {
		basis = &fills.Reconciler{Vault: k.vault, Asset: assetTok.Symbol, BuyGrant: buy, SellGrant: sell, Ledgers: cfg.Fills,
			Logs: cfg.Logs, Receipts: f.backend, Nonces: f.nonces, Operator: cfg.Operator, MaxRange: cfg.MaxLogRange,
			StatePath: filepath.Join(dir, "basis-checkpoint.json"), Now: cfg.Now}
	}
	fh := &farmhand.Farmhand{
		Params: prm,
		Request: market.Request{
			ChainID: chain.ChainID, Vault: k.vault,
			StockToken: assetTok.Address, StockSymbol: assetTok.Symbol,
			QuoteToken: stableTok.Address, QuoteSymbol: stableTok.Symbol,
			SequencerFeed: chain.SequencerUptimeFeed, BuyGrant: buy, SellGrant: sell,
		},
		Snapshots:       market.NewReader(f.backend).WithFutureSkew(exe.FeedFutureSkew()),
		Provider:        sdkOnly{model: spec.Rulebook},
		ProviderTimeout: time.Duration(exe.ProviderTimeoutSecs) * time.Second,
		Policy:          pol.ForStrategy(decision.Strategy{Name: spec.Name, Version: spec.Version}),
		Executor:        executor,
		Audit:           log,
		Redactor:        cfg.Redactor,
		MarketOpen:      chain.MarketHours.IsOpen,
		Operator:        cfg.Operator.Hex(),
		DryRun:          cfg.DryRun,
		Now:             cfg.Now,
		Trades:          trades,
		SDK: &farmhand.SDKRunner{Engine: eng, Sources: srcs, FetchTimeout: sdkFetchTimeout, Market: mkt, Book: hist.Trades,
			BookReadable: true, ResetAt: hist.ResetAt, Parked: hist.Parked, ParkedDry: hist.ParkedDry, Basis: basis},
		ParamsHash: ver.Settings.Hash.Hex(),
		SettingsTx: ver.Record.TxHash.Hex(),
		BuyGate:    f.buyGate,
	}
	cfg.Logger.Info("fleet unit", "vault", k.vault.Hex(), "farmhand", spec.Name, "asset", assetTok.Symbol, "market", mkt,
		"settingsHash", ver.Settings.Hash.Hex(), "settingsTx", ver.Record.TxHash.Hex(), "buyGrant", idString(buy),
		"sellGrant", idString(sell), "bookTrades", len(hist.Trades), "parked", hist.Parked != nil, "buyReview", eng.HasReviewer())
	return &unit{fh: fh, log: log}, nil
}

// fromRecord fills a journal entry from the unit's audit record, with the next check interval after the tick.
func fromRecord(e JournalEntry, rec audit.Record, interval time.Duration) JournalEntry {
	if !rec.Time.IsZero() {
		e.NextCheckAt = rec.Time.Add(interval).Unix()
	}
	if t := rec.SDK; t != nil {
		e.Journal, e.Reasons, e.Position, e.Basis = t.Outcome.Journal, t.Outcome.Reasons, t.Position, t.Basis
		if len(e.Reasons) == 0 && t.Outcome.Hold != nil {
			e.Reasons = []sdk.Reason{*t.Outcome.Hold}
		}
		e.State, e.Watch, e.Notes = string(t.Outcome.State), t.Outcome.Watch, t.Outcome.Notes
	}
	switch {
	case rec.Execution != nil && (rec.Execution.Submitted || rec.Execution.Signed):
		e.Status, e.TxHash = StatusTraded, rec.Execution.TxHash
		if rec.Execution.Status != exec.StatusConfirmed {
			e.Reason = string(rec.Execution.Status)
		}
	case rec.Execution != nil && rec.Execution.Status == exec.StatusDryRun:
		e.Status = StatusDryRun
	case rec.Execution != nil:
		e.Status, e.Reason = StatusHeld, string(rec.Execution.Status)
		if s := rec.Execution.Simulation; s != nil && s.Error != "" {
			e.Detail = s.Error
		} else {
			e.Detail = rec.Execution.Error
		}
	case rec.Policy != nil:
		e.Status, e.Reason = StatusHeld, holdCode(rec)
	default:
		e.Status, e.Reason, e.Detail = StatusError, ReasonTickError, rec.Error
	}
	return e
}

// holdCode is the first failing policy check's name, which for an SDK hold is the strategy's typed code.
func holdCode(rec audit.Record) string {
	for _, c := range rec.Policy.Checks {
		if !c.OK {
			return c.Name
		}
	}
	if rec.Policy.Reason != "" {
		return rec.Policy.Reason
	}
	return "hold"
}

// sdkSkew maps the chain config's feed future skew, where zero is strict, to the SDK's, where zero is the default and
// a negative value is strict.
func sdkSkew(d time.Duration) time.Duration {
	if d <= 0 {
		return -1
	}
	return d
}

// sdkOnly is the provider slot of a fleet unit. Units always decide with their SDK engine, so it is never asked.
type sdkOnly struct{ model string }

func (sdkOnly) Name() string    { return provider.NameRules }
func (p sdkOnly) Model() string { return p.model }
func (sdkOnly) Decide(context.Context, provider.Input) (provider.Answer, error) {
	return provider.Answer{}, errors.New("fleet units decide with their SDK strategy")
}
