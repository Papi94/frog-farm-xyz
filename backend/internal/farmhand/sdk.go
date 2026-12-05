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

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/costbasis"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/fills"
	"github.com/Papi94/frog-farm-xyz/backend/internal/market"
	"github.com/Papi94/frog-farm-xyz/backend/internal/policy"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
)

// SDKRunner runs an SDK strategy inside the farmhand tick. The strategy only answers with an intent; everything
// safety-critical stays on the existing path: the policy gate, the policy's on-chain grant, token, rate-limit, size,
// route, and minimum output checks (through Policy.DecideSized), the strict decision round trip, simulation, signing,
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
	// Basis reconciles the book's fills with on-chain Executed events for a VerifyBasis strategy: before every sell,
	// and on the tick after the book gains a fill. It also resolves pending sends when the strategy only needs
	// settlement tracking. Nil holds every VerifyBasis sale with basis-unverified.
	Basis BasisChecker

	// basisDue is set when the book gained a live fill and cleared by the next matching reconciliation.
	basisDue bool
	// lastFillsFP is the fingerprint of the fills the last audit record listed.
	lastFillsFP string
}

// BasisChecker reconciles a book's fills; fills.Reconciler implements it.
type BasisChecker interface {
	// Pending reports whether the book has a sent trade whose outcome is not known, and Resolve reads those trades'
	// receipts and settles the ones that landed or failed.
	Pending(book []sdk.Trade) bool
	Resolve(ctx context.Context, book []sdk.Trade, head uint64) ([]sdk.Trade, audit.PendingCheck)
	// Verify reconciles the book with the indexer and, on a mismatch, the chain; head is the runner's latest block.
	Verify(ctx context.Context, book []sdk.Trade, trigger string, head uint64) fills.Result
}

// verifyBasis runs the reconciler and adopts a book it rebuilt from the chain. It reports whether the book matched.
func (r *SDKRunner) verifyBasis(ctx context.Context, trigger string, head uint64) (bool, *audit.BasisCheck) {
	if r.Basis == nil {
		return false, &audit.BasisCheck{Trigger: trigger, Outcome: "no-reconciler"}
	}
	res := r.Basis.Verify(ctx, r.Book, trigger, head)
	if res.Rebuilt != nil {
		r.Book = res.Rebuilt
	}
	rec := res.Record
	return res.OK, &rec
}

// position lists the fills behind a VerifyBasis strategy's numbers: always their count and fingerprint, and the fills
// themselves when they changed since the last record listed them or when the tick sells.
func (r *SDKRunner) position(book sdk.Book, asset string, sell bool) *audit.Position {
	fs := costbasis.BookFills(book.Trades, asset)
	hashes := make([]common.Hash, 0, len(fs))
	for _, f := range fs {
		hashes = append(hashes, common.HexToHash(f.TxHash))
	}
	p := &audit.Position{Fills: len(fs), Fingerprint: costbasis.Fingerprint(hashes).Hex()}
	if p.Fingerprint != r.lastFillsFP || sell {
		r.lastFillsFP = p.Fingerprint
		p.List = make([]audit.PosFill, 0, len(fs))
		for _, t := range book.Trades {
			if t.Asset != asset || t.Amount == nil || t.Out == nil || !(t.Filled || t.DryRun) {
				continue
			}
			p.List = append(p.List, audit.PosFill{Side: string(t.Side), Paid: t.Amount.String(), Got: t.Out.String(), TxHash: t.TxHash,
				Block: t.Block, Time: t.Time.UTC().Format(time.RFC3339)})
		}
	}
	return p
}

// meta returns the names the tick's audit record and decisions carry.
func (r *SDKRunner) meta() (farmhandName string, s audit.Strategy, p audit.Provider) {
	spec := r.Engine.Spec()
	return spec.Name, audit.Strategy{Name: spec.Name, Version: spec.Version}, audit.Provider{Name: provider.NameRules, Model: spec.Rulebook}
}

// sdkTick evaluates the SDK strategy on the snapshot and hands a trade to the policy with the engine's clamped size.
func (f *Farmhand) sdkTick(ctx context.Context, now time.Time, rec *audit.Record, snap market.Snapshot) error {
	r := f.SDK
	spec := r.Engine.Spec()
	// Only a strategy that may sell under its settings depends on a verified basis; a buy-only one never pays for it.
	verify := spec.VerifyBasis && r.Engine.Sells()
	var basis *audit.BasisCheck
	var pending *audit.PendingCheck
	if r.Basis != nil && r.Basis.Pending(r.Book) {
		// A sent trade whose receipt was not read in time: one targeted receipt read settles it, so the strategy never
		// decides a sale on a book that may miss one.
		book, pc := r.Basis.Resolve(ctx, r.Book, snap.BlockNumber)
		r.Book, pending = book, &pc
		if verify && pc.Landed+pc.Failed+pc.Replaced > 0 {
			r.basisDue = true
		}
	}
	if verify && r.basisDue {
		var ok bool
		ok, basis = r.verifyBasis(ctx, "new-fill", snap.BlockNumber)
		r.basisDue = !ok
	}
	signals, fetches := sdk.Gather(ctx, r.Sources, r.FetchTimeout)
	view, err := SDKSnapshot(now, snap, r.Market, signals, r.bookFor(f.DryRun), f.DryRun)
	if err != nil {
		return fmt.Errorf("sdk snapshot: %w", err)
	}
	out := r.Engine.Evaluate(ctx, view)
	if out.Action == sdk.ActionBuy && r.Engine.HasReviewer() {
		// The buy review, such as a decision model check, runs outside the pure engine and can only hold the buy or
		// make it smaller. Sells and holds never reach it.
		rctx, cancel := context.WithTimeout(ctx, f.reviewTimeout())
		out = r.Engine.ReviewBuy(rctx, view, out)
		cancel()
	}
	rec.SDK = &audit.SDKTick{Outcome: out, Fetches: fetches, Basis: basis, Pending: pending}
	r.latch(now, out, f.DryRun)

	if out.Action == sdk.ActionSell && verify {
		// The sale depends on the book's cost basis: the book must match the chain's fills exactly, or the sale holds.
		ok, chk := r.verifyBasis(ctx, "pre-sell", snap.BlockNumber)
		rec.SDK.Basis = chk
		if !ok {
			r.basisDue = true
			rec.SDK.Position = r.position(view.Book, view.Asset.Token.Symbol, true)
			code := string(sdk.CodeBasisUnverified)
			res := f.Policy.Hold(now, code)
			res.Checks = append(res.Checks, policy.Check{Name: code, OK: false, Detail: basisDetail(chk)})
			return f.finish(ctx, now, rec, res)
		}
	}
	if verify {
		rec.SDK.Position = r.position(view.Book, view.Asset.Token.Symbol, out.Action == sdk.ActionSell)
	}

	if out.Action == sdk.ActionBuy && f.BuyGate != nil {
		if c := f.BuyGate(); c != nil && !c.OK {
			res := f.Policy.Hold(now, c.Name)
			res.Checks = append(res.Checks, *c)
			return f.finish(ctx, now, rec, res)
		}
	}
	if out.Action == sdk.ActionHold {
		// The hold's code becomes the failing check, so the signed hold report carries it as its reason code.
		code := string(out.Hold.Code)
		res := f.Policy.Hold(now, code)
		res.Checks = append(res.Checks, policy.Check{Name: code, OK: false})
		return f.finish(ctx, now, rec, res)
	}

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
		if t.Filled && verify {
			r.basisDue = true
		}
	}
	return nil
}

// basisDetail is the policy check detail for a basis hold: the outcome and both sides' counts and fingerprints.
func basisDetail(c *audit.BasisCheck) string {
	s := "basis " + c.Outcome + ": book " + fmt.Sprint(c.Book.Count) + " fills " + c.Book.Fingerprint
	if c.Indexer != nil {
		s += ", indexer " + fmt.Sprint(c.Indexer.Count) + " fills " + c.Indexer.Fingerprint
	}
	if c.Chain != nil {
		s += ", chain " + fmt.Sprint(c.Chain.Count) + " fills " + c.Chain.Fingerprint
	}
	return s
}

// SDKNeedsModel reports whether the strategy's settings need the decision model, so the OpenRouter client is built
// only for a Farmhand that uses it and a bad OpenRouter configuration cannot stop an unrelated one. Spec.Reviewer's
// contract makes the probe safe: with no model it returns nil for no review and an error when the settings need one.
// Settings that do not decode report false; NewEngine then refuses them with the decoder's error.
func SDKNeedsModel(spec sdk.Spec, raw []byte) bool {
	if spec.Reviewer == nil {
		return false
	}
	set, err := sdk.LoadSettings(spec.Settings, raw)
	if err != nil {
		return false
	}
	_, err = spec.Reviewer(set.Value, nil)
	return err != nil
}

// reviewTimeout bounds a buy review: the provider timeout, or 20 seconds.
func (f *Farmhand) reviewTimeout() time.Duration {
	if f.ProviderTimeout > 0 {
		return f.ProviderTimeout
	}
	return 20 * time.Second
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
	if !t.DryRun {
		t.TxHash, t.Block = e.TxHash, e.Block
		t.Pending = e.Status == exec.StatusPending
		if e.Nonce != nil {
			n := *e.Nonce
			t.Nonce = &n
		}
	}
	if len(e.Executed) > 0 {
		if x := e.Executed[0]; x.AmountIn != nil && x.AmountIn.Sign() > 0 {
			t.Amount = new(big.Int).Set(x.AmountIn)
			t.Out = nil
			if x.AmountOut != nil {
				t.Out = new(big.Int).Set(x.AmountOut)
			}
			// Only a confirmed receipt's Executed event makes a fill: its amounts are exact on-chain facts.
			t.Filled = !t.DryRun && e.Status == exec.StatusConfirmed && t.Out != nil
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
		Expiry: time.Unix(int64(vg.Expiry), 0).UTC(), Revoked: vg.Revoked || vg.Invalidated, AdapterEnabled: g.AdapterEnabled,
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

// SDKHistory is what the audit log restores for an SDK strategy: its book, when its current settings took effect, and
// the first park since then.
type SDKHistory struct {
	Trades    []sdk.Trade
	ResetAt   time.Time
	Parked    *sdk.Park
	ParkedDry *sdk.Park
}

// LoadSDKHistory reads the Farmhand's book from the audit log, as LoadSDKBookFor does, plus the time of the first
// tick on the filter's chain and vault that ran the settings with settingsHash (zero when none has) and the first
// park recorded under those settings. A park under other settings does not count: new owner settings are the resume.
// Holds carry no grant, so the reset and the park match on strategy, chain, and vault.
func LoadSDKHistory(path string, f BookFilter, spec sdk.Spec, settingsHash string) (SDKHistory, error) {
	fh, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return SDKHistory{}, nil
	}
	if err != nil {
		return SDKHistory{}, err
	}
	defer fh.Close()
	var h SDKHistory
	err = scanSDK(fh, func(r sdkRecord) {
		o := r.SDK.Outcome
		if o.Order != nil && f.match(o.Strategy, r.ChainID, r.Vault, o.Order.GrantID) {
			if t, ok := tradeFrom(r.Time, o.Order, r.Execution, r.DryRun); ok {
				h.Trades = append(h.Trades, t)
			}
		}
		if o.SettingsHash != settingsHash || !f.matchScope(o.Strategy, r.ChainID, r.Vault) {
			return
		}
		if h.ResetAt.IsZero() {
			h.ResetAt = r.Time
		}
		code, ok := parkCode(spec, o)
		if !ok {
			return
		}
		p := &sdk.Park{At: r.Time, Code: code, DryRun: r.DryRun}
		switch {
		case !r.DryRun && h.Parked == nil:
			h.Parked = p
		case r.DryRun && h.ParkedDry == nil:
			h.ParkedDry = p
		}
	})
	return h, err
}

// matchScope is match without the grant: the strategy on the filter's chain and vault.
func (f BookFilter) matchScope(strategy string, chainID uint64, vault string) bool {
	if f.anyScope {
		return strategy == f.Strategy
	}
	return strategy == f.Strategy && chainID == f.ChainID && common.IsHexAddress(vault) && common.HexToAddress(vault) == f.Vault
}

func sdkBookFrom(rd io.Reader, f BookFilter) ([]sdk.Trade, error) {
	var out []sdk.Trade
	err := scanSDK(rd, func(r sdkRecord) {
		o := r.SDK.Outcome
		if o.Order == nil || !f.match(o.Strategy, r.ChainID, r.Vault, o.Order.GrantID) {
			return
		}
		if t, ok := tradeFrom(r.Time, o.Order, r.Execution, r.DryRun); ok {
			out = append(out, t)
		}
	})
	return out, err
}

// sdkRecord is the part of an audit record the book reads.
type sdkRecord struct {
	Time      time.Time      `json:"time"`
	ChainID   uint64         `json:"chainId"`
	Vault     string         `json:"vault"`
	DryRun    bool           `json:"dryRun"`
	SDK       *audit.SDKTick `json:"sdk"`
	Execution *exec.Result   `json:"execution"`
}

// scanSDK calls visit for every audit record with an SDK tick, oldest first.
func scanSDK(rd io.Reader, visit func(sdkRecord)) error {
	sc := bufio.NewScanner(rd)
	sc.Buffer(make([]byte, 0, 64<<10), 1<<20)
	// A line that does not parse is an error, except the last one: a crash can leave a truncated final line.
	var pending error
	for sc.Scan() {
		if pending != nil {
			return pending
		}
		var rec sdkRecord
		if err := json.Unmarshal(sc.Bytes(), &rec); err != nil {
			pending = fmt.Errorf("audit log line: %w", err)
			continue
		}
		if rec.SDK == nil {
			continue
		}
		visit(rec)
	}
	return sc.Err()
}
