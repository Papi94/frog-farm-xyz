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

	"github.com/ethereum/go-ethereum/common"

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
// itself like a live one.
func (r *SDKRunner) bookFor(dryRun bool) sdk.Book {
	b := sdk.Book{Source: "audit", Readable: r.BookReadable}
	for _, t := range r.Book {
		if !t.DryRun || dryRun {
			b.Trades = append(b.Trades, t)
		}
	}
	return b
}

// tradeFrom turns an execution into a book entry: a signed or submitted transaction, or in a dry run, a successful
// simulation. Executed event amounts win over the order's when the receipt has them.
func tradeFrom(now time.Time, o *sdk.Order, e *exec.Result, dryRun bool) (sdk.Trade, bool) {
	if o == nil || e == nil {
		return sdk.Trade{}, false
	}
	t := sdk.Trade{Time: now, Side: o.Side, Asset: o.Asset, Amount: new(big.Int).Set(o.AmountIn)}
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
		SpreadBps: int64(t.Config.MaxSpreadBps), OracleCheckDisabled: t.Config.OracleCheckDisabled,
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

// BookFilter selects the audit records that make up one Farmhand's own book: its strategy, on its chain and vault,
// trading through its own grants. An audit log shared by several vaults or grants then never mixes their trades.
type BookFilter struct {
	Strategy string
	ChainID  uint64
	Vault    common.Address
	Grants   []*big.Int

	anyScope bool
}

func (f BookFilter) match(strategy string, chainID uint64, vault string, grant *big.Int) bool {
	if f.anyScope {
		return strategy == f.Strategy
	}
	if strategy != f.Strategy || chainID != f.ChainID || grant == nil || !common.IsHexAddress(vault) ||
		common.HexToAddress(vault) != f.Vault {
		return false
	}
	for _, g := range f.Grants {
		if g != nil && g.Cmp(grant) == 0 {
			return true
		}
	}
	return false
}

// LoadSDKBook rebuilds a book by strategy name alone.
//
// Deprecated: it mixes trades from every chain, vault, and grant in the log. Use LoadSDKBookFor.
func LoadSDKBook(path, strategy string) ([]sdk.Trade, error) {
	return LoadSDKBookFor(path, BookFilter{Strategy: strategy, anyScope: true})
}

// LoadSDKBookFor rebuilds a Farmhand's book from the audit log: every tick that matches the filter and has a sized
// order whose transaction was signed or submitted, and every dry-run tick whose simulation passed, marked DryRun. A
// missing log is an empty, readable book; a truncated final line, as a crash can leave, is skipped.
func LoadSDKBookFor(path string, f BookFilter) ([]sdk.Trade, error) {
	fh, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer fh.Close()
	return sdkBookFrom(fh, f)
}

func sdkBookFrom(rd io.Reader, f BookFilter) ([]sdk.Trade, error) {
	sc := bufio.NewScanner(rd)
	sc.Buffer(make([]byte, 0, 64<<10), 1<<20)
	var out []sdk.Trade
	// A line that does not parse is an error, except the last one: a crash can leave a truncated final line.
	var pending error
	for sc.Scan() {
		if pending != nil {
			return nil, pending
		}
		var rec struct {
			Time      time.Time      `json:"time"`
			ChainID   uint64         `json:"chainId"`
			Vault     string         `json:"vault"`
			DryRun    bool           `json:"dryRun"`
			SDK       *audit.SDKTick `json:"sdk"`
			Execution *exec.Result   `json:"execution"`
		}
		if err := json.Unmarshal(sc.Bytes(), &rec); err != nil {
			pending = fmt.Errorf("audit log line: %w", err)
			continue
		}
		if rec.SDK == nil || rec.SDK.Outcome.Order == nil ||
			!f.match(rec.SDK.Outcome.Strategy, rec.ChainID, rec.Vault, rec.SDK.Outcome.Order.GrantID) {
			continue
		}
		if t, ok := tradeFrom(rec.Time, rec.SDK.Outcome.Order, rec.Execution, rec.DryRun); ok {
			out = append(out, t)
		}
	}
	return out, sc.Err()
}
