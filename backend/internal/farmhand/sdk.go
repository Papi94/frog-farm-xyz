package farmhand

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"os"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/market"
	"github.com/Papi94/frog-farm-xyz/backend/internal/policy"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
)

// SDKRunner runs an SDK strategy inside the farmhand tick. The strategy only answers with an intent; everything
// safety-critical stays on the existing path: the policy gate, the policy's on-chain grant, token, rate-limit, size,
// route, and oracle-floor checks (through Policy.DecideSized), the strict decision round trip, simulation, signing,
// the audit record, and signed reports.
type SDKRunner struct {
	Engine *sdk.Engine
	// Sources are fetched on every tick, each bounded by FetchTimeout.
	Sources      []sdk.AnySource
	FetchTimeout time.Duration
	// Market is the asset's reference market, such as "BTC-USD".
	Market string
	// Book is the Farmhand's own trades, oldest first, restored with LoadSDKBook and extended after each tick.
	Book         []sdk.Trade
	BookReadable bool
	// ResetAt is when the current settings took effect, and Parked the first park since then; LoadSDKHistory restores
	// both from the audit log and the tick keeps them current. A park latches until the settings change.
	//
	// TODO(settings): when the runner reads settings through internal/settings (feat/farmhand-settings), ResetAt
	// becomes the settings transaction's block time from settings.LoadAndVerify's record, so a resume is anchored to
	// the owner's signed transaction rather than to the first tick that ran it.
	ResetAt time.Time
	Parked  *sdk.Park
	// ParkedDry is a park a dry run recorded; only dry runs see it.
	ParkedDry *sdk.Park
}

// meta returns the names the tick's audit record and decisions carry.
func (r *SDKRunner) meta() (farmhandName string, s audit.Strategy, p audit.Provider) {
	spec := r.Engine.Spec()
	return spec.Name, audit.Strategy{Name: spec.Name, Version: spec.Version}, audit.Provider{Name: provider.NameRules, Model: spec.Rulebook}
}

// sdkTick evaluates the SDK strategy on the snapshot and hands a trade to the policy with the engine's clamped size.
func (f *Farmhand) sdkTick(ctx context.Context, now time.Time, rec *audit.Record, snap market.Snapshot) error {
	r := f.SDK
	signals, fetches := sdk.Gather(ctx, r.Sources, r.FetchTimeout)
	view, err := SDKSnapshot(now, snap, r.Market, signals, r.bookFor(f.DryRun), f.DryRun)
	if err != nil {
		return fmt.Errorf("sdk snapshot: %w", err)
	}
	out := r.Engine.Evaluate(ctx, view)
	rec.SDK = &audit.SDKTick{Outcome: out, Fetches: fetches}
	r.latch(now, out, f.DryRun)

	if out.Action == sdk.ActionHold {
		// The hold's code becomes the failing check, so the signed hold report carries it as its reason code.
		code := string(out.Hold.Code)
		res := f.Policy.Hold(now, code)
		res.Checks = append(res.Checks, policy.Check{Name: code, OK: false})
		return f.finish(ctx, now, rec, res)
	}

	spec := r.Engine.Spec()
	ans := provider.Answer{Provider: provider.NameRules, Model: spec.Rulebook, Choice: decision.Choice(out.Order.Side), Confidence: 1}
	rec.Answer = &ans
	res, err := f.Policy.DecideSized(ctx, now, snap, ans, f.Trades, out.Order.AmountIn)
	if err != nil {
		return fmt.Errorf("policy: %w", err)
	}
	if err := f.finish(ctx, now, rec, res); err != nil {
		return err
	}
	if t, ok := tradeFrom(now, out.Order, rec.Execution, f.DryRun); ok {
		r.Book = append(r.Book, t)
	}
	return nil
}

// bookFor returns the book the strategy sees: live trades, plus simulated ones in a dry run so a practice loop paces
// itself like a live one, with the reset time and any park.
func (r *SDKRunner) bookFor(dryRun bool) sdk.Book {
	b := sdk.Book{Source: "audit", Readable: r.BookReadable, ResetAt: r.ResetAt}
	for _, t := range r.Book {
		if !t.DryRun || dryRun {
			b.Trades = append(b.Trades, t)
		}
	}
	switch {
	case r.Parked != nil:
		p := *r.Parked
		b.Parked = &p
	case dryRun && r.ParkedDry != nil:
		p := *r.ParkedDry
		b.Parked = &p
	}
	return b
}

// latch records the first park since the reset: an outcome whose hold code or first reason is a park code.
func (r *SDKRunner) latch(now time.Time, out sdk.Outcome, dryRun bool) {
	if r.ResetAt.IsZero() {
		r.ResetAt = now
	}
	code, ok := parkCode(r.Engine.Spec(), out)
	if !ok {
		return
	}
	p := &sdk.Park{At: now, Code: code, DryRun: dryRun}
	switch {
	case !dryRun && r.Parked == nil:
		r.Parked = p
	case dryRun && r.Parked == nil && r.ParkedDry == nil:
		r.ParkedDry = p
	}
}

// parkCode returns the park code an outcome carries, if any.
func parkCode(spec sdk.Spec, out sdk.Outcome) (sdk.Code, bool) {
	var cands []sdk.Code
	if out.Hold != nil {
		cands = append(cands, out.Hold.Code)
	}
	if len(out.Reasons) > 0 {
		cands = append(cands, out.Reasons[0].Code)
	}
	for _, c := range cands {
		for _, p := range spec.Parks {
			if c == p {
				return c, true
			}
		}
	}
	return "", false
}

// tradeFrom turns an execution into a book entry: a signed or submitted transaction, or in a dry run, a successful
// simulation. Executed event amounts win over the order's when the receipt has them.
func tradeFrom(now time.Time, o *sdk.Order, e *exec.Result, dryRun bool) (sdk.Trade, bool) {
	if o == nil || e == nil {
		return sdk.Trade{}, false
	}
	t := sdk.Trade{Time: now, Side: o.Side, Asset: o.Asset, Amount: new(big.Int).Set(o.AmountIn), OracleE8: o.OracleE8}
	switch {
	case e.Submitted || e.Signed:
	case dryRun && e.Status == exec.StatusDryRun && e.Simulation != nil && e.Simulation.OK:
		t.DryRun = true
		if e.Simulation.AmountOut != nil {
			t.Out = new(big.Int).Set(e.Simulation.AmountOut)
		}
	default:
		return sdk.Trade{}, false
	}
	if len(e.Executed) > 0 {
		if x := e.Executed[0]; x.AmountIn != nil && x.AmountIn.Sign() > 0 {
			t.Amount = new(big.Int).Set(x.AmountIn)
			t.Out = nil
			if x.AmountOut != nil {
				t.Out = new(big.Int).Set(x.AmountOut)
			}
		}
	}
	return t, true
}

// SDKSnapshot converts the runner's chain snapshot into the SDK view for the stock token as the focus asset.
func SDKSnapshot(now time.Time, s market.Snapshot, mkt string, signals map[string]sdk.Signal, book sdk.Book, dryRun bool) (sdk.Snapshot, error) {
	stable, err := sdkToken(s.Quote)
	if err != nil {
		return sdk.Snapshot{}, fmt.Errorf("quote token: %w", err)
	}
	stock, err := sdkToken(s.Stock)
	if err != nil {
		return sdk.Snapshot{}, fmt.Errorf("stock token: %w", err)
	}
	asset := sdk.Asset{Token: stock, Market: mkt}
	for _, g := range s.Grants {
		sg := sdkGrant(g)
		switch g.Side {
		case "buy":
			asset.Buy = sg
		case "sell":
			asset.Sell = sg
		}
	}
	return sdk.Snapshot{
		Now: now, ChainID: s.ChainID, Vault: s.Vault.Hex(), Block: s.BlockNumber, BlockTime: time.Unix(s.BlockTime, 0).UTC(),
		DryRun: dryRun, Stable: stable, Asset: asset, Assets: []sdk.Asset{asset}, Signals: signals, Book: book,
	}, nil
}

func sdkToken(t market.Token) (sdk.Token, error) {
	if t.VaultBalance == nil {
		return sdk.Token{}, errors.New("no vault balance")
	}
	out := sdk.Token{
		Symbol: t.Symbol, Address: t.Address.Hex(), Decimals: t.Decimals, Balance: new(big.Int).Set(t.VaultBalance),
		SpreadBps: int64(t.Config.MaxSpreadBps),
	}
	if p := t.Price; p != nil && p.Answer != nil {
		e8, err := sdk.ScaleToE8(p.Answer, p.Decimals)
		if err != nil {
			e8 = 0
		}
		out.Oracle = &sdk.OraclePrice{PriceE8: e8, UpdatedAt: time.Unix(p.UpdatedAt, 0).UTC(), Usable: p.Usable && e8 > 0}
	}
	return out, nil
}

func sdkGrant(g market.Grant) *sdk.Grant {
	vg := g.Grant
	out := &sdk.Grant{
		ID: copyInt(g.ID), Exists: vg.Exists(), TokenIn: vg.TokenIn.Hex(), TokenOut: vg.TokenOut.Hex(),
		MaxPerTrade: copyInt(vg.MaxAmountPerTrade), Budget: copyInt(vg.TotalBudget), Remaining: copyInt(g.Remaining),
		Expiry: time.Unix(int64(vg.Expiry), 0).UTC(), Revoked: vg.Revoked, AdapterEnabled: g.AdapterEnabled,
		Window: sdk.Window{Limit: int64(vg.MaxExecutionsPerWindow), Seconds: int64(vg.WindowSeconds), Remaining: -1},
	}
	if vg.Expiry > 1<<62 {
		out.Expiry = time.Unix(1<<62, 0)
	}
	if rl := g.RateLimit; rl != nil {
		out.Window.Remaining = int64(min(rl.Remaining, 1<<62))
		if rl.WindowResetsAt > 0 {
			out.Window.ResetsAt = time.Unix(rl.WindowResetsAt, 0).UTC()
		}
	}
	return out
}

func copyInt(v *big.Int) *big.Int {
	if v == nil {
		return nil
	}
	return new(big.Int).Set(v)
}

// LoadSDKBook rebuilds an SDK strategy's book from the audit log: every tick of that strategy with a sized order whose
// transaction was signed or submitted, and every dry-run tick whose simulation passed, marked DryRun. A missing log
// is an empty, readable book; a truncated final line, as a crash can leave, is skipped.
func LoadSDKBook(path, strategy string) ([]sdk.Trade, error) {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return sdkBookFrom(f, strategy)
}

// SDKHistory is what the audit log restores for an SDK strategy: its book, when its current settings took effect, and
// the first park since then.
type SDKHistory struct {
	Trades    []sdk.Trade
	ResetAt   time.Time
	Parked    *sdk.Park
	ParkedDry *sdk.Park
}

// LoadSDKHistory reads the strategy's book from the audit log, as LoadSDKBook does, plus the time of the first tick
// that ran the settings with settingsHash (zero when none has) and the first park recorded under those settings. A
// park under other settings does not count: new owner settings are the resume.
func LoadSDKHistory(path string, spec sdk.Spec, settingsHash string) (SDKHistory, error) {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return SDKHistory{}, nil
	}
	if err != nil {
		return SDKHistory{}, err
	}
	defer f.Close()
	var h SDKHistory
	err = scanSDK(f, spec.Name, func(at time.Time, dryRun bool, tick *audit.SDKTick, e *exec.Result) {
		if tick.Outcome.Order != nil {
			if t, ok := tradeFrom(at, tick.Outcome.Order, e, dryRun); ok {
				h.Trades = append(h.Trades, t)
			}
		}
		if tick.Outcome.SettingsHash != settingsHash {
			return
		}
		if h.ResetAt.IsZero() {
			h.ResetAt = at
		}
		code, ok := parkCode(spec, tick.Outcome)
		if !ok {
			return
		}
		p := &sdk.Park{At: at, Code: code, DryRun: dryRun}
		switch {
		case !dryRun && h.Parked == nil:
			h.Parked = p
		case dryRun && h.ParkedDry == nil:
			h.ParkedDry = p
		}
	})
	return h, err
}

func sdkBookFrom(rd io.Reader, strategy string) ([]sdk.Trade, error) {
	var out []sdk.Trade
	err := scanSDK(rd, strategy, func(at time.Time, dryRun bool, tick *audit.SDKTick, e *exec.Result) {
		if tick.Outcome.Order == nil {
			return
		}
		if t, ok := tradeFrom(at, tick.Outcome.Order, e, dryRun); ok {
			out = append(out, t)
		}
	})
	return out, err
}

// scanSDK calls visit for every audit record of the strategy's SDK ticks, oldest first.
func scanSDK(rd io.Reader, strategy string, visit func(at time.Time, dryRun bool, tick *audit.SDKTick, e *exec.Result)) error {
	sc := bufio.NewScanner(rd)
	sc.Buffer(make([]byte, 0, 64<<10), 1<<20)
	// A line that does not parse is an error, except the last one: a crash can leave a truncated final line.
	var pending error
	for sc.Scan() {
		if pending != nil {
			return pending
		}
		var rec struct {
			Time      time.Time      `json:"time"`
			DryRun    bool           `json:"dryRun"`
			SDK       *audit.SDKTick `json:"sdk"`
			Execution *exec.Result   `json:"execution"`
		}
		if err := json.Unmarshal(sc.Bytes(), &rec); err != nil {
			pending = fmt.Errorf("audit log line: %w", err)
			continue
		}
		if rec.SDK == nil || rec.SDK.Outcome.Strategy != strategy {
			continue
		}
		visit(rec.Time, rec.DryRun, rec.SDK, rec.Execution)
	}
	return sc.Err()
}
