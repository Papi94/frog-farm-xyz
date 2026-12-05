// Package fleet runs the hosted Farmhand fleet: one process per chain and operator that serves every vault which
// hired a Farmhand from the web app with grants to that operator.
//
// Each tick it discovers the operator's vaults from the indexer, and for each vault, one at a time:
//
//  1. loads the owner's current settings per Farmhand from the indexer and re-verifies them on-chain with
//     settings.Verify (the transaction, the owner binding, the suffix, the hash, the schema and rules, and the
//     operator's live permit). Anything unverified, or a Farmhand that is not on the default roster, holds that vault
//     with a typed reason and never trades;
//  2. takes the grant IDs from the settings transaction's GrantCreated events, and runs the Farmhand's SDK strategy
//     through the existing farmhand tick: engine, policy (every on-chain check again), the vault's oracle floor,
//     preflights, the strict decision round trip, simulation, signing, and the audit record;
//  3. journals the vault's outcome.
//
// Each (vault, Farmhand, asset) has its own state directory with its audit log, from which its book, park, and
// reset are restored on restart. One shared nonce manager serves the single operator key. One vault's error never
// stops the others.
package fleet

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
	"github.com/Papi94/frog-farm-xyz/backend/internal/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/fills"
	"github.com/Papi94/frog-farm-xyz/backend/internal/policy"
	"github.com/Papi94/frog-farm-xyz/backend/internal/preflight"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
	"github.com/Papi94/frog-farm-xyz/backend/internal/reporter"
	"github.com/Papi94/frog-farm-xyz/backend/internal/route"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// Backend is the chain access the fleet needs: the executor's RPC surface plus native balances. *ethclient.Client
// satisfies it.
type Backend interface {
	exec.Chain
	BalanceAt(ctx context.Context, account common.Address, blockNumber *big.Int) (*big.Int, error)
}

// Indexer is the indexer read API: discovery and settings. settings.IndexerClient satisfies it.
type Indexer interface {
	settings.Indexer
	// OperatorVaults lists the vaults that gave the operator a live grant, by the indexer's account.
	OperatorVaults(ctx context.Context, operator common.Address) ([]common.Address, error)
}

// SourceFactory builds the signal sources a unit's engine needs for its asset's reference market, whose Chainlink
// USD feed is feed.
type SourceFactory func(eng *sdk.Engine, market string, feed common.Address) ([]sdk.AnySource, error)

// Hold and status codes the fleet journals. Unverified settings hold with settings.HoldCode and the verifier's reason,
// as "settings-unverified:<reason>".
const (
	StatusTraded  = "traded"
	StatusDryRun  = "dry-run"
	StatusHeld    = "held"
	StatusError   = "error"
	StatusSkipped = "skipped"

	// ReasonStrategyUnsupported: the settings name a Farmhand and schema the runner has no default-roster strategy for.
	ReasonStrategyUnsupported = "strategy-unsupported"
	// ReasonNoLiveGrant: none of the grants the settings transaction created for the operator on this pair is live.
	ReasonNoLiveGrant = "no-live-grant"
	// ReasonTokenNotConfigured: the chain config does not list the stable or the asset (feed and routes).
	ReasonTokenNotConfigured = "token-not-configured"
	// ReasonMarketUnknown: no reference market is known for the asset's symbol.
	ReasonMarketUnknown = "market-unknown"
	// ReasonModelUnavailable: the settings need the decision model and none is configured or it failed to build.
	ReasonModelUnavailable = "model-unavailable"
	// ReasonUnitError: the unit could not be built.
	ReasonUnitError = "unit-error"
	// ReasonTickError: the tick returned an error, such as a chain read failure.
	ReasonTickError = "tick-error"
	// ReasonMaxVaults and ReasonTickWindow: the vault was not served this tick because of the bounds.
	ReasonMaxVaults  = "max-vaults"
	ReasonTickWindow = "tick-window"
	ReasonCanceled   = "canceled"
	ReasonPanic      = "panic"
	// ReasonDiscoveryFailed: the indexer's vault list could not be read within its timeout. No vault is served.
	ReasonDiscoveryFailed = "discovery-failed"
)

// Config configures a fleet.
type Config struct {
	Chain    config.Chain
	Operator common.Address
	// Signer signs for Operator; nil only with DryRun.
	Signer exec.Signer
	DryRun bool
	// StateDir holds every unit's audit log and every vault's journal, under <chainId>/<vault>/.
	StateDir string
	// MaxVaults is the most vaults served per tick. Vaults beyond it are served on later ticks, in rotation.
	MaxVaults int
	// Window bounds a tick: no vault starts after Window minus VaultReserve has passed, and every vault's context
	// ends at Window.
	Window       time.Duration
	VaultReserve time.Duration
	Sources      SourceFactory
	// Model builds the decision model, at most once and only when some vault's settings need it. Nil means none.
	Model func() (sdk.DecisionModel, error)
	// MarketFor maps a token symbol to its reference market, such as tWBTC to BTC-USD.
	MarketFor func(symbol string) (string, bool)
	Resolver  *route.Resolver
	Redactor  *redact.Redactor
	Logger    *slog.Logger
	Now       func() time.Time
	// PollInterval is the receipt polling interval; zero uses the executor's default.
	PollInterval time.Duration
	// NonceHintTTL is how long the nonce manager trusts its own count over the node's pending nonce. Zero means 10
	// minutes.
	NonceHintTTL time.Duration
	// Reporting, when set, sends every unit's ticks to the indexer as signed reports. Not with DryRun.
	Reporting *Reporting
	// Interval is the tick interval, for each tick's nextCheckAt in reports and the journal. Zero means Window.
	Interval time.Duration
	// DiscoveryTimeout and GasTimeout bound the discovery list and the gas guard's reads within the tick window. Zero
	// means 30 and 15 seconds.
	DiscoveryTimeout time.Duration
	GasTimeout       time.Duration
	// Fills reads the indexer's running fill totals (GET /v1/vaults/{vault}/fills), and Logs the chain's Executed
	// events when the totals disagree with a unit's book. A unit whose strategy sells on its cost basis
	// (sdk.Spec.VerifyBasis) reconciles before every sale through them; with Fills nil every such sale holds with
	// basis-unverified. Buys never use them. MaxLogRange bounds one eth_getLogs; zero means 2000 blocks.
	Fills       fills.Ledgers
	Logs        fills.Logs
	MaxLogRange uint64
}

// Fleet serves every vault of one operator on one chain. It is not safe for concurrent ticks.
type Fleet struct {
	cfg      Config
	backend  *NonceManager
	nonces   fills.Nonces
	indexer  Indexer
	verifier settings.Chain
	txs      *txCache
	pricer   *exec.Executor

	mu      sync.Mutex
	units   map[unitKey]*unit
	seqs    map[common.Address]*reporter.Sequences
	cursor  int
	gasHold *policy.Check

	modelOnce sync.Once
	model     sdk.DecisionModel
	modelErr  error

	// hires is the hire watcher (watch.go), nil when off. trigger is the journal trigger while hires are served.
	hires   *hireWatcher
	trigger string
}

// New validates the configuration. verifier must read the chain for operator cfg.Operator.
func New(cfg Config, backend Backend, indexer Indexer, verifier settings.Chain) (*Fleet, error) {
	switch {
	case backend == nil || indexer == nil || verifier == nil:
		return nil, errors.New("fleet needs a chain backend, an indexer, and a settings verifier")
	case cfg.Operator == (common.Address{}):
		return nil, errors.New("fleet needs the operator address")
	case verifier.OperatorAddress() != cfg.Operator:
		return nil, errors.New("settings verifier reads another operator's grants")
	case !cfg.DryRun && (cfg.Signer == nil || cfg.Signer.Address() != cfg.Operator):
		return nil, errors.New("a live fleet needs the operator's signer")
	case cfg.StateDir == "":
		return nil, errors.New("fleet needs a state directory")
	case cfg.MaxVaults <= 0:
		return nil, errors.New("max vaults per tick must be positive")
	case cfg.Window <= 0 || cfg.VaultReserve < 0 || cfg.VaultReserve >= cfg.Window:
		return nil, errors.New("tick window must be positive and above the per-unit reserve")
	case cfg.Sources == nil || cfg.MarketFor == nil || cfg.Resolver == nil:
		return nil, errors.New("fleet needs signal sources, a market map, and a route resolver")
	}
	if cfg.Redactor == nil {
		cfg.Redactor = &redact.Redactor{}
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.New(slog.NewTextHandler(os.Stderr, nil))
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.NonceHintTTL <= 0 {
		cfg.NonceHintTTL = 10 * time.Minute
	}
	if cfg.DiscoveryTimeout <= 0 {
		cfg.DiscoveryTimeout = 30 * time.Second
	}
	if cfg.GasTimeout <= 0 {
		cfg.GasTimeout = 15 * time.Second
	}
	if cfg.Interval <= 0 {
		cfg.Interval = cfg.Window
	}
	if cfg.Reporting != nil && cfg.DryRun {
		// A dry run takes no lock and may run beside the live fleet; it must never sign authorizations or reports.
		return nil, errors.New("signed reporting is not allowed with --dry-run")
	}
	if cfg.Reporting != nil {
		r := *cfg.Reporting
		if err := r.validate(cfg.Operator); err != nil {
			return nil, err
		}
		cfg.Reporting = &r
	}
	if err := os.MkdirAll(cfg.StateDir, 0o700); err != nil {
		return nil, fmt.Errorf("state dir: %w", err)
	}
	nm := NewNonceManager(backend, cfg.Operator, cfg.NonceHintTTL, cfg.Now)
	exe := cfg.Chain.Execution
	var maxFee *big.Int
	if v := exe.MaxFeePerGas(); v > 0 {
		maxFee = new(big.Int).SetUint64(v)
	}
	// The pricer only prices gas for the fleet-wide gas guard; it never simulates or signs. Its vault is a placeholder
	// the executor requires.
	pricer, err := exec.New(nm, exec.Options{
		ChainID: new(big.Int).SetUint64(cfg.Chain.ChainID), Vault: cfg.Operator, From: cfg.Operator, DryRun: true,
		MaxGas: exe.MaxGas, MaxFeePerGas: maxFee, FeeMode: exe.FeeMode, Now: cfg.Now,
	})
	if err != nil {
		return nil, err
	}
	// Receipt reconciliation needs the mined nonce from the underlying RPC. The nonce manager only exposes
	// the pending nonce used to sign and the log reader may be a separate client.
	nonces, _ := backend.(fills.Nonces)
	if nonces == nil {
		nonces, _ = cfg.Logs.(fills.Nonces)
	}
	return &Fleet{cfg: cfg, backend: nm, nonces: nonces, indexer: indexer, verifier: verifier, txs: &txCache{src: verifier, m: map[common.Hash]settings.Tx{}},
		pricer: pricer, units: map[unitKey]*unit{},
		seqs: map[common.Address]*reporter.Sequences{}}, nil
}

// TickReport summarizes one fleet tick.
type TickReport struct {
	Start      time.Time
	Discovered int
	Vaults     []VaultReport
	// Skipped lists vaults not served this tick and why: max-vaults, tick-window, or canceled.
	Skipped map[common.Address]string
	// GasHold is set when buys were held fleet-wide because the operator's gas is below the reserve.
	GasHold *policy.Check
	// Err is a discovery failure; no vault was served.
	Err error
}

// VaultReport is one vault's outcome: a vault-level hold (settings missing or unreadable) or one result per unit.
type VaultReport struct {
	Vault common.Address
	Units []JournalEntry
}

// Run ticks every interval until ctx ends. A tick that overruns its interval is followed at once by the next; ticks
// never overlap. With the hire watcher on (WatchHires), new hires are served between ticks on this goroutine.
func (f *Fleet) Run(ctx context.Context, interval time.Duration) error {
	hires, stopWatch := f.startHireWatch(ctx)
	defer stopWatch()
	for {
		start := time.Now()
		f.ticked(f.Tick(ctx))
		if ctx.Err() != nil {
			return nil
		}
		wait := interval - time.Since(start)
		if wait < 0 {
			wait = 0
		}
		next := time.NewTimer(wait)
	between:
		for {
			select {
			case <-ctx.Done():
				next.Stop()
				return nil
			case <-hires:
				f.serveHires(ctx)
			case <-next.C:
				break between
			}
		}
	}
}

// Tick serves the operator's vaults once. It never returns early on one vault's failure.
func (f *Fleet) Tick(ctx context.Context) TickReport {
	f.mu.Lock()
	defer f.mu.Unlock()
	log := f.cfg.Logger
	start := f.cfg.Now()
	rep := TickReport{Start: start, Skipped: map[common.Address]string{}}
	deadline := start.Add(f.cfg.Window)
	// Everything in the tick, discovery and the gas guard included, ends with the window.
	ctx, cancelTick := context.WithTimeout(ctx, f.cfg.Window)
	defer cancelTick()

	dctx, cancel := context.WithTimeout(ctx, f.cfg.DiscoveryTimeout)
	vaults, err := f.indexer.OperatorVaults(dctx, f.cfg.Operator)
	cancel()
	if err != nil {
		rep.Err = errors.New(f.cfg.Redactor.Error(fmt.Errorf("discover vaults: %w", err)))
		log.Error("fleet tick: discovery failed; no vault served", "operator", f.cfg.Operator.Hex(), "err", rep.Err)
		f.journalFleet(JournalEntry{Status: StatusHeld, Reason: ReasonDiscoveryFailed, Detail: rep.Err.Error()})
		return rep
	}
	rep.Discovered = len(vaults)

	batch, rest := f.rotate(vaults)
	for _, v := range rest {
		rep.Skipped[v] = ReasonMaxVaults
	}

	gctx, cancel := context.WithTimeout(ctx, f.cfg.GasTimeout)
	rep.GasHold = f.gasGuard(gctx)
	cancel()
	f.gasHold = rep.GasHold
	if rep.GasHold != nil {
		f.journalFleet(JournalEntry{Status: StatusHeld, Reason: "buys:" + rep.GasHold.Name, Detail: rep.GasHold.Detail})
	}

	for i, v := range batch {
		switch {
		case ctx.Err() != nil:
			for _, w := range batch[i:] {
				rep.Skipped[w] = ReasonCanceled
			}
		case f.cfg.Now().Add(f.cfg.VaultReserve).After(deadline):
			for _, w := range batch[i:] {
				rep.Skipped[w] = ReasonTickWindow
			}
		default:
			// The window is measured on the fleet's clock; the context gets what is left of it as a duration.
			vctx, cancel := context.WithTimeout(ctx, deadline.Sub(f.cfg.Now()))
			rep.Vaults = append(rep.Vaults, f.serveVault(vctx, v, deadline))
			cancel()
			continue
		}
		break
	}

	if len(rep.Skipped) > 0 {
		f.logSkipped(rep.Skipped)
	}
	f.retire(ctx, vaults)
	log.Info("fleet tick", "operator", f.cfg.Operator.Hex(), "discovered", rep.Discovered, "served", len(rep.Vaults),
		"skipped", len(rep.Skipped), "buysHeld", rep.GasHold != nil, "took", f.cfg.Now().Sub(start).Round(time.Millisecond))
	return rep
}

// rotate returns at most MaxVaults vaults, starting where the previous tick stopped, and the rest.
func (f *Fleet) rotate(vaults []common.Address) (batch, rest []common.Address) {
	n := len(vaults)
	if n <= f.cfg.MaxVaults {
		f.cursor = 0
		return vaults, nil
	}
	start := f.cursor % n
	for i := 0; i < n; i++ {
		v := vaults[(start+i)%n]
		if i < f.cfg.MaxVaults {
			batch = append(batch, v)
		} else {
			rest = append(rest, v)
		}
	}
	f.cursor = (start + f.cfg.MaxVaults) % n
	return batch, rest
}

// logSkipped logs and journals every vault the bounds left out, so nothing is skipped silently.
func (f *Fleet) logSkipped(skipped map[common.Address]string) {
	byReason := map[string][]string{}
	for v, why := range skipped {
		byReason[why] = append(byReason[why], v.Hex())
		f.journal(v, JournalEntry{Status: StatusSkipped, Reason: why})
	}
	for why, vs := range byReason {
		sort.Strings(vs)
		f.cfg.Logger.Warn("fleet tick: vaults not served this tick", "reason", why, "count", len(vs), "vaults", strings.Join(vs, ","))
	}
}

// gasGuard compares the operator's native balance with the per-trade gas reserve (preflight.operatorGasTrades trades
// at maxGas and the current price). Below it, or when either cannot be read, it returns the failing check that holds
// every buy this tick, and logs an alert. Sells still go through: each unit's preflight requires gas for one sell.
func (f *Fleet) gasGuard(ctx context.Context) *policy.Check {
	price, _, err := f.pricer.GasPrice(ctx)
	if err != nil {
		c := &policy.Check{Name: preflight.CheckGasPrice, OK: false, Detail: f.cfg.Redactor.String(err.Error())}
		f.cfg.Logger.Error("ALERT fleet gas guard: cannot price gas; buys held fleet-wide", "operator", f.cfg.Operator.Hex(), "detail", c.Detail)
		return c
	}
	exe := f.cfg.Chain.Execution
	need := preflight.Reserve(price, exe.MaxGas, f.cfg.Chain.Preflight.OperatorGasTrades)
	bal, err := f.backend.BalanceAt(ctx, f.cfg.Operator, nil)
	if err != nil {
		c := &policy.Check{Name: preflight.CheckOperatorGas, OK: false, Detail: "operator balance unreadable"}
		f.cfg.Logger.Error("ALERT fleet gas guard: operator balance unreadable; buys held fleet-wide", "operator", f.cfg.Operator.Hex(),
			"err", f.cfg.Redactor.Error(err))
		return c
	}
	if bal.Cmp(need) >= 0 {
		return nil
	}
	c := &policy.Check{Name: preflight.CheckOperatorGas, OK: false, Detail: fmt.Sprintf(
		"fleet: operator holds %s wei, below the %s wei reserve for %d trades at maxGas %d and %s wei per gas; buys held, sells continue",
		bal, need, f.cfg.Chain.Preflight.OperatorGasTrades, exe.MaxGas, price)}
	f.cfg.Logger.Error("ALERT fleet gas guard: operator gas below the reserve; buys held fleet-wide until it is topped up",
		"operator", f.cfg.Operator.Hex(), "balanceWei", bal.String(), "reserveWei", need.String())
	return c
}

// buyGate is every unit's BuyGate: the tick's fleet-wide gas hold, if any.
func (f *Fleet) buyGate() *policy.Check {
	if f.gasHold == nil {
		return nil
	}
	c := *f.gasHold
	return &c
}

// serveVault runs every verified Farmhand on one vault. A panic or error is journaled for this vault only.
func (f *Fleet) serveVault(ctx context.Context, v common.Address, deadline time.Time) (rep VaultReport) {
	rep.Vault = v
	defer func() {
		if r := recover(); r != nil {
			e := JournalEntry{Status: StatusError, Reason: ReasonPanic, Detail: fmt.Sprint(r)}
			f.journal(v, e)
			rep.Units = append(rep.Units, e)
			f.cfg.Logger.Error("fleet: vault panicked; other vaults continue", "vault", v.Hex(), "panic", f.cfg.Redactor.String(fmt.Sprint(r)))
		}
	}()
	record := func(e JournalEntry) {
		e = f.journal(v, e)
		rep.Units = append(rep.Units, e)
		attrs := []any{"vault", v.Hex(), "farmhand", e.Farmhand, "asset", e.Asset, "status", e.Status}
		if e.Reason != "" {
			attrs = append(attrs, "reason", e.Reason)
		}
		if e.TxHash != "" {
			attrs = append(attrs, "tx", e.TxHash)
		}
		if e.Status == StatusError {
			f.cfg.Logger.Error("fleet vault", append(attrs, "detail", e.Detail)...)
		} else {
			f.cfg.Logger.Info("fleet vault", attrs...)
		}
	}

	vs, err := f.indexer.VaultSettings(ctx, v, 0, 1)
	if err != nil {
		record(JournalEntry{Status: StatusHeld, Reason: settings.HoldCode + ":" + settings.ReasonIndexerUnreachable, Detail: err.Error()})
		return rep
	}
	if len(vs.Current) == 0 {
		record(JournalEntry{Status: StatusHeld, Reason: settings.HoldCode + ":" + settings.ReasonMissing})
		return rep
	}
	names := make([]string, 0, len(vs.Current))
	for n := range vs.Current {
		names = append(names, n)
	}
	sort.Strings(names)

	// Units of this vault that this pass does not serve or skip, such as an asset the owner removed from the settings
	// or a Farmhand that is no longer verified, are retired: their reporter drains and their audit log closes. Their
	// state stays on disk and is restored if they come back.
	touched := map[unitKey]bool{}
	defer f.retireVaultUnits(ctx, v, touched)

	type hired struct {
		name   string
		ver    settings.Verified
		spec   sdk.Spec
		grants []*big.Int
		// skipped lists the earlier hires HireGrants skipped, as "<tx>:<reason>".
		skipped []string
	}
	var ok []hired
	for _, name := range names {
		ver, err := settings.Verify(ctx, f.verifier, f.indexer, v, name)
		if err != nil {
			record(JournalEntry{Farmhand: name, Status: StatusHeld, Reason: unverifiedReason(err), Detail: err.Error()})
			continue
		}
		spec, found := sdk.Lookup(ver.Settings.Farmhand)
		if !found || !spec.Roster || !sdk.CodecReads(spec.Settings, ver.Settings.Schema) {
			record(JournalEntry{Farmhand: name, Status: StatusHeld, Reason: ReasonStrategyUnsupported,
				Detail: "no default-roster strategy for " + ver.Settings.Schema, SettingsHash: ver.Settings.Hash.Hex()})
			continue
		}
		// Only grants this Farmhand's own hires created, across its settings history; never another Farmhand's.
		grants, skips, err := settings.HireGrants(ctx, f.verifier, f.txs, f.indexer, v, f.cfg.Operator, ver)
		if err != nil {
			record(JournalEntry{Farmhand: name, Status: StatusHeld, Reason: unverifiedReason(err), Detail: err.Error(),
				SettingsHash: ver.Settings.Hash.Hex()})
			continue
		}
		var skipped []string
		for _, sk := range skips {
			skipped = append(skipped, sk.TxHash.Hex()+":"+sk.Reason)
			f.cfg.Logger.Warn("fleet: earlier settings transaction skipped; its grants are not used", "vault", v.Hex(),
				"farmhand", name, "tx", sk.TxHash.Hex(), "reason", sk.Reason)
		}
		ok = append(ok, hired{name: name, ver: ver, spec: spec, grants: grants, skipped: skipped})
	}

	for _, h := range ok {
		stable, assets := h.ver.Settings.Assets()
		for _, asset := range assets {
			k := unitKey{vault: v, farmhand: h.name, asset: asset}
			e := JournalEntry{Farmhand: h.name, Asset: strings.ToLower(asset.Hex()), SettingsHash: h.ver.Settings.Hash.Hex(),
				SettingsTx: h.ver.Record.TxHash.Hex(), HiresSkipped: h.skipped}
			// The reserve is checked before every unit, so a basket never starts a unit that cannot finish in the window.
			if f.cfg.Now().Add(f.cfg.VaultReserve).After(deadline) {
				touched[k] = true
				e.Status, e.Reason = StatusSkipped, ReasonTickWindow
				record(e)
				continue
			}
			buy := pickGrant(h.ver.Permit, stable, asset, h.grants)
			// A sell grant is looked for only when the settings let the strategy sell, such as Trench Digger with the
			// takeProfit exit; with its hold exit there is none, and a sale is impossible.
			var sell *big.Int
			if specSells(h.spec, h.ver.Settings.Canonical) {
				sell = pickGrant(h.ver.Permit, asset, stable, h.grants)
			}
			e.BuyGrant, e.SellGrant = idString(buy), idString(sell)
			if buy == nil && sell == nil {
				e.Status, e.Reason = StatusHeld, ReasonNoLiveGrant
				record(e)
				continue
			}
			u, err := f.unitFor(ctx, k, h.ver, h.spec, stable, buy, sell)
			if err != nil {
				e.Status, e.Reason, e.Detail = StatusHeld, ReasonUnitError, err.Error()
				var he *holdError
				if errors.As(err, &he) {
					e.Reason = he.code
				}
				record(e)
				continue
			}
			touched[k] = true
			rec, terr := u.fh.Tick(ctx)
			e = fromRecord(e, rec, f.cfg.Interval)
			if terr != nil {
				e.Status, e.Reason, e.Detail = StatusError, ReasonTickError, terr.Error()
			}
			record(e)
		}
	}
	return rep
}

// specSells reports whether the strategy may sell under the settings: sdk.Spec.SellsWith on the decoded document.
// Settings that do not decode report false; the unit then fails to build with the decoder's error.
func specSells(spec sdk.Spec, raw []byte) bool {
	if !spec.Sells {
		return false
	}
	v, err := spec.Settings.Decode(raw)
	return err == nil && spec.SellsWith(v)
}

// unverifiedReason is settings-unverified with the verifier's typed reason.
func unverifiedReason(err error) string {
	reason := settings.HoldCode
	var ue *settings.UnverifiedError
	if errors.As(err, &ue) {
		if ue.Reason == vault.CodeGrantInvalidated {
			return ue.Reason
		}
		reason += ":" + ue.Reason
	}
	return reason
}

// pickGrant chooses the grant a unit trades on in → out: the highest live one among the grants the Farmhand's own
// hires created (settings.HireGrants). There is no fallback. When all of them are revoked or expired the unit holds,
// so revoking a hire's grants always stops that Farmhand, and a Farmhand never trades on a grant another Farmhand's
// hire, or unverified or unsupported settings, created.
func pickGrant(p *settings.Permit, in, out common.Address, own []*big.Int) *big.Int {
	mine := map[string]bool{}
	for _, id := range own {
		mine[id.String()] = true
	}
	g := p.Live(in, out, func(id *big.Int) bool { return mine[id.String()] })
	if g == nil {
		return nil
	}
	return new(big.Int).Set(g.GrantID)
}

// retireVaultUnits closes v's cached units that this pass did not touch, within ctx (see closeUnits).
func (f *Fleet) retireVaultUnits(ctx context.Context, v common.Address, touched map[unitKey]bool) {
	var gone []*unit
	for k, u := range f.units {
		if k.vault == v && !touched[k] {
			gone = append(gone, u)
			delete(f.units, k)
			f.cfg.Logger.Info("fleet: unit retired", "vault", v.Hex(), "farmhand", k.farmhand, "asset", k.asset.Hex())
		}
	}
	closeUnits(ctx, gone)
}

// closeUnits drains the units' reporters together, each for at most unitDrain and never past ctx, which is the tick's
// context, so retiring units can never overrun the tick window. Reports still queued when the bound ends are dropped
// and audited, as at shutdown. Then each audit log closes.
func closeUnits(ctx context.Context, us []*unit) {
	if len(us) == 0 {
		return
	}
	dctx, cancel := context.WithTimeout(ctx, unitDrain)
	defer cancel()
	var wg sync.WaitGroup
	for _, u := range us {
		wg.Add(1)
		go func(u *unit) {
			defer wg.Done()
			u.closeWithin(dctx)
		}(u)
	}
	wg.Wait()
}

func idString(id *big.Int) string {
	if id == nil {
		return ""
	}
	return id.String()
}

// retire closes the units of vaults the indexer no longer lists for the operator, within ctx.
func (f *Fleet) retire(ctx context.Context, discovered []common.Address) {
	keep := map[common.Address]bool{}
	for _, v := range discovered {
		keep[v] = true
	}
	var gone []*unit
	for k, u := range f.units {
		if !keep[k.vault] {
			gone = append(gone, u)
			delete(f.units, k)
		}
	}
	closeUnits(ctx, gone)
}

// reportDrain bounds how long Close waits for every unit's queued reports.
const reportDrain = 20 * time.Second

// Close drains every unit's reports, together within 20 seconds, and closes their audit logs.
func (f *Fleet) Close() {
	f.mu.Lock()
	defer f.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), reportDrain)
	defer cancel()
	var wg sync.WaitGroup
	for k, u := range f.units {
		wg.Add(1)
		go func(u *unit) {
			defer wg.Done()
			u.closeWithin(ctx)
		}(u)
		delete(f.units, k)
	}
	wg.Wait()
}

// decisionModel builds the decision model once, on first need.
func (f *Fleet) decisionModel() (sdk.DecisionModel, error) {
	f.modelOnce.Do(func() {
		if f.cfg.Model == nil {
			return
		}
		f.model, f.modelErr = f.cfg.Model()
	})
	return f.model, f.modelErr
}

// JournalEntry is one line of a vault's fleet journal, <state>/<chainId>/<vault>/journal.jsonl: what the fleet did
// with one Farmhand and asset on the vault in one tick, or a vault-level hold or skip.
type JournalEntry struct {
	Time     time.Time `json:"time"`
	ChainID  uint64    `json:"chainId"`
	Vault    string    `json:"vault"`
	Operator string    `json:"operator"`
	Farmhand string    `json:"farmhand,omitempty"`
	Asset    string    `json:"asset,omitempty"`
	// Status is traded, dry-run, held, error, or skipped.
	Status string `json:"status"`
	// Reason is a typed code, such as settings-unverified:not-owner, operator-gas-low, or a strategy's hold code.
	Reason string `json:"reason,omitempty"`
	// Detail is redacted, bounded diagnostic text.
	Detail       string `json:"detail,omitempty"`
	SettingsHash string `json:"settingsHash,omitempty"`
	SettingsTx   string `json:"settingsTx,omitempty"`
	BuyGrant     string `json:"buyGrant,omitempty"`
	SellGrant    string `json:"sellGrant,omitempty"`
	TxHash       string `json:"txHash,omitempty"`
	DryRun       bool   `json:"dryRun,omitempty"`
	// HiresSkipped lists earlier settings transactions of the Farmhand whose grants were not used this tick, as
	// "<tx>:<reason>" with a settings.Skip* reason, such as hire-tx-unavailable.
	HiresSkipped []string `json:"hiresSkipped,omitempty"`
	// Journal is the strategy's plain-language line and Reasons its typed reasons with their numbers, such as
	// Trench Digger's take-profit-waiting with upNowPct, targetPct, basis, and value.
	Journal string       `json:"journal,omitempty"`
	Reasons []sdk.Reason `json:"reasons,omitempty"`
	// Position is the count and fingerprint of the fills behind a cost-basis number, with the fills and their
	// transactions when they changed or the tick sold; Basis is the reconciliation that ran on the tick, if any.
	Position *audit.Position   `json:"position,omitempty"`
	Basis    *audit.BasisCheck `json:"basis,omitempty"`
	// State is the strategy's state after the tick (sdk.State, such as waiting, paused, or buying), Watch what would
	// make it act next, and NextCheckAt the unix time of the next scheduled tick, as the signed v2 report carries them.
	State string       `json:"state,omitempty"`
	Watch []sdk.Reason `json:"watch,omitempty"`
	// Notes are the engine's facts about the traded tokens: price-check-off with the owner's slippage limit for a
	// token whose vault price check is off, and not-priced for one of those without a feed.
	Notes       []sdk.Reason `json:"notes,omitempty"`
	NextCheckAt int64        `json:"nextCheckAt,omitempty"`
	// Trigger is what started the serve: tick, or hire from the hire watcher.
	Trigger string `json:"trigger,omitempty"`
}

const maxDetail = 512

// journal stamps, redacts, and appends an entry to the vault's journal. A write failure is logged, never fatal.
func (f *Fleet) journal(v common.Address, e JournalEntry) JournalEntry {
	e.Time = f.cfg.Now().UTC()
	e.ChainID = f.cfg.Chain.ChainID
	e.Vault = strings.ToLower(v.Hex())
	e.Operator = strings.ToLower(f.cfg.Operator.Hex())
	e.DryRun = f.cfg.DryRun
	e.Trigger = f.journalTrigger()
	e.Detail = bound(f.cfg.Redactor.String(e.Detail))
	e.Reason = bound(f.cfg.Redactor.String(e.Reason))
	dir := vaultDir(f.cfg.StateDir, f.cfg.Chain.ChainID, v)
	line, err := json.Marshal(e)
	if err == nil {
		err = appendLine(filepath.Join(dir, "journal.jsonl"), line)
	}
	if err != nil {
		f.cfg.Logger.Error("fleet: journal write failed", "vault", v.Hex(), "err", f.cfg.Redactor.Error(err))
	}
	return e
}

func appendLine(path string, line []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	fh, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := fh.Write(append(line, '\n')); err != nil {
		fh.Close()
		return err
	}
	return fh.Close()
}

func bound(s string) string {
	if len(s) <= maxDetail {
		return s
	}
	cut := maxDetail
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut] + "...(truncated)"
}

// ReadJournal reads a vault's journal, oldest first. For tests and operators.
func ReadJournal(stateDir string, chainID uint64, v common.Address) ([]JournalEntry, error) {
	return readJournal(filepath.Join(vaultDir(stateDir, chainID, v), "journal.jsonl"))
}

func readJournal(path string) ([]JournalEntry, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var out []JournalEntry
	for _, l := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		if l == "" {
			continue
		}
		var e JournalEntry
		if err := json.Unmarshal([]byte(l), &e); err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, nil
}

// journalFleet appends a fleet-level entry, such as a discovery failure or a fleet-wide buy hold, to
// <state>/<chainId>/fleet.jsonl.
func (f *Fleet) journalFleet(e JournalEntry) {
	e.Time = f.cfg.Now().UTC()
	e.ChainID = f.cfg.Chain.ChainID
	e.Operator = strings.ToLower(f.cfg.Operator.Hex())
	e.DryRun = f.cfg.DryRun
	e.Trigger = f.journalTrigger()
	e.Detail = bound(f.cfg.Redactor.String(e.Detail))
	line, err := json.Marshal(e)
	if err == nil {
		err = appendLine(filepath.Join(f.cfg.StateDir, fmt.Sprint(f.cfg.Chain.ChainID), "fleet.jsonl"), line)
	}
	if err != nil {
		f.cfg.Logger.Error("fleet: journal write failed", "err", f.cfg.Redactor.Error(err))
	}
}

// ReadFleetJournal reads the fleet-level journal, oldest first.
func ReadFleetJournal(stateDir string, chainID uint64) ([]JournalEntry, error) {
	return readJournal(filepath.Join(stateDir, fmt.Sprint(chainID), "fleet.jsonl"))
}

// txCache keeps mined settings transactions, which never change, so the settings history is fetched once.
type txCache struct {
	src settings.TxSource
	mu  sync.Mutex
	m   map[common.Hash]settings.Tx
}

func (c *txCache) Transaction(ctx context.Context, h common.Hash) (settings.Tx, error) {
	c.mu.Lock()
	tx, ok := c.m[h]
	c.mu.Unlock()
	if ok {
		return tx, nil
	}
	tx, err := c.src.Transaction(ctx, h)
	if err != nil {
		return settings.Tx{}, err
	}
	c.mu.Lock()
	c.m[h] = tx
	c.mu.Unlock()
	return tx, nil
}

// vaultDir is <state>/<chainId>/<vault>.
func vaultDir(stateDir string, chainID uint64, v common.Address) string {
	return filepath.Join(stateDir, fmt.Sprint(chainID), strings.ToLower(v.Hex()))
}
