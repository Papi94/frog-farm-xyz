package fleet

import (
	"context"
	"encoding/json"
	"log/slog"
	"math/big"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/ingest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/preflight"
	"github.com/Papi94/frog-farm-xyz/backend/internal/reporter"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// unitsByKey indexes a tick's unit results by vault, Farmhand, and asset ("" for a vault-level entry).
func unitsByKey(rep TickReport) map[string]JournalEntry {
	out := map[string]JournalEntry{}
	for _, v := range rep.Vaults {
		for _, u := range v.Units {
			out[strings.ToLower(v.Vault.Hex())+"/"+u.Farmhand+"/"+u.Asset] = u
		}
	}
	return out
}

func key(v common.Address, farmhand string, asset common.Address) string {
	a := ""
	if asset != (common.Address{}) {
		a = lower(asset)
	}
	return strings.ToLower(v.Hex()) + "/" + farmhand + "/" + a
}

func want(t *testing.T, got map[string]JournalEntry, k, status, reason string) JournalEntry {
	t.Helper()
	e, ok := got[k]
	if !ok {
		t.Fatalf("no result for %s; have %v", k, keys(got))
	}
	if e.Status != status || (reason != "" && e.Reason != reason) {
		t.Fatalf("%s: status %q reason %q detail %q, want %q %q", k, e.Status, e.Reason, e.Detail, status, reason)
	}
	return e
}

func keys(m map[string]JournalEntry) []string {
	var out []string
	for k, e := range m {
		out = append(out, k+"="+e.Status+":"+e.Reason)
	}
	return out
}

func auditRecords(t *testing.T, path string) []audit.Record {
	t.Helper()
	var out []audit.Record
	for _, l := range strings.Split(strings.TrimSpace(readFile(t, path)), "\n") {
		var r audit.Record
		if err := json.Unmarshal([]byte(l), &r); err != nil {
			t.Fatal(err)
		}
		out = append(out, r)
	}
	return out
}

// One end-to-end fleet tick: discovery and settings through the real indexer read API over HTTP, on-chain
// re-verification, both Farmhands on three vaults, and two Trench Digger buys through the policy, the vault floor, the
// simulation, the signature, and the receipt, signed with one key and consecutive nonces although the node reports
// none pending (as Hedera's relay does).
func TestFleetTickEndToEnd(t *testing.T) {
	w := newWorld(t)
	va, vb, vc := vaultAddr(1), vaultAddr(2), vaultAddr(3)
	txA := w.hire(va, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	w.hire(vb, wvDoc(tWETH, "off"), buyGrant(1, tWETH), sellGrant(2, tWETH))
	txC := w.hire(vc, tdDoc(tWETH, "15"), buyGrant(1, tWETH))
	w.signals("BTC-USD", btcE8, 6)
	w.signals("ETH-USD", ethE8, 6)

	f := w.fleet(w.fleetConfig())
	rep := f.Tick(context.Background())
	if rep.Err != nil || rep.Discovered != 3 || len(rep.Skipped) != 0 || rep.GasHold != nil {
		t.Fatalf("report %+v", rep)
	}
	got := unitsByKey(rep)
	a := want(t, got, key(va, "trench-digger", tWBTC), StatusTraded, "")
	c := want(t, got, key(vc, "trench-digger", tWETH), StatusTraded, "")
	// Weathervane runs too; with no candles served its required signals are stale and it holds.
	want(t, got, key(vb, "weathervane", tWETH), StatusHeld, string(sdk.CodeSourceStale))

	if len(w.c.Sent) != 2 || w.c.Sent[0].Nonce() != 0 || w.c.Sent[1].Nonce() != 1 {
		t.Fatalf("sent %d transactions", len(w.c.Sent))
	}
	if a.TxHash != w.c.Sent[0].Hash().Hex() || c.TxHash != w.c.Sent[1].Hash().Hex() || a.BuyGrant != "1" || a.SettingsTx != txA.Hex() {
		t.Fatalf("journal entries %+v %+v", a, c)
	}
	for _, tx := range w.c.Sent {
		if *tx.To() != va && *tx.To() != vc {
			t.Fatalf("transaction to %s", tx.To())
		}
	}

	// The audit record is the existing one, plus the verified settingsHash as paramsHash.
	recs := auditRecords(t, filepath.Join(UnitDir(f.cfg.StateDir, 296, vc, "trench-digger", tWETH), "audit.jsonl"))
	if len(recs) != 1 {
		t.Fatalf("%d records", len(recs))
	}
	r := recs[0]
	canonical, _ := settings.Canonical([]byte(tdDoc(tWETH, "15")))
	if r.ParamsHash != settings.Hash(canonical).Hex() || r.SettingsTx != txC.Hex() || r.SDK == nil ||
		r.SDK.Outcome.SettingsHash != r.ParamsHash || r.Strategy.Name != "trench-digger" {
		t.Fatalf("record %+v", r)
	}
	d, err := decision.Decode(r.Decision, now)
	if err != nil {
		t.Fatal(err)
	}
	// 15 tUSDC of tWETH at $3,000; the minimum output is the vault's oracle floor, never the strategy's.
	if d.AmountIn.Cmp(usdc(15)) != 0 || d.MinAmountOut.Cmp(r.Policy.Floor) != 0 || d.GrantID.Int64() != 1 ||
		r.Execution.Status != exec.StatusConfirmed || len(r.Execution.Executed) != 1 {
		t.Fatalf("decision %+v execution %+v", d, r.Execution)
	}
	if !strings.Contains(w.logs.String(), "fleet tick") {
		t.Fatal("no tick log line")
	}
	journal, err := ReadJournal(f.cfg.StateDir, 296, va)
	if err != nil || len(journal) != 1 || journal[0].Status != StatusTraded {
		t.Fatalf("journal %+v %v", journal, err)
	}
}

// A vault without settings, a vault whose newest settings are invalid, settings only the runner can see are invalid
// (a size above the grant's cap in the stable's decimals), a vault whose settings signer no longer owns it, and a
// revoked and an expired grant all hold with typed reasons. None trades, and the healthy vault still does.
func TestFleetHoldsUnverifiedVaults(t *testing.T) {
	w := newWorld(t)
	good := vaultAddr(1)
	noSettings := vaultAddr(2)
	newerInvalid := vaultAddr(3)
	overCap := vaultAddr(4)
	sold := vaultAddr(5)
	revoked := vaultAddr(6)
	expired := vaultAddr(7)
	ownGrantRevoked := vaultAddr(8)

	w.hire(good, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	// A grant with no settings transaction: the vault is discovered, but holds.
	w.addVault(noSettings)
	w.hire(noSettings, `{"not":"settings"}`, buyGrant(1, tWBTC))
	w.hire(newerInvalid, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	w.hire(newerInvalid, strings.Replace(tdDoc(tWBTC, "10"), `"chainId":296`, `"chainId":1`, 1), buyGrant(2, tWBTC))
	w.hire(overCap, tdDoc(tWBTC, "25"), buyGrant(1, tWBTC))
	w.hire(sold, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	w.vchn.setOwner(sold, stranger)
	w.hire(revoked, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	w.editGrant(revoked, 1, func(g *grantTuple) { g.Revoked = true })
	w.hire(expired, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	w.editGrant(expired, 1, func(g *grantTuple) { g.Expiry = uint64(now.Add(-time.Minute).Unix()) })
	// The hire's own grant is revoked; another live grant to the operator exists. Revoking the hire's grant is the
	// owner's stop, so the fleet never falls back to the other grant.
	w.hire(ownGrantRevoked, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	w.hire(ownGrantRevoked, `{"x":1}`, buyGrant(2, tWBTC))
	w.editGrant(ownGrantRevoked, 1, func(g *grantTuple) { g.Revoked = true })
	w.signals("BTC-USD", btcE8, 6)

	f := w.fleet(w.fleetConfig())
	rep := f.Tick(context.Background())
	if rep.Err != nil || rep.Discovered != 8 {
		t.Fatalf("report %+v", rep)
	}
	got := unitsByKey(rep)
	want(t, got, key(good, "trench-digger", tWBTC), StatusTraded, "")
	want(t, got, key(noSettings, "", common.Address{}), StatusHeld, "settings-unverified:settings-missing")
	want(t, got, key(newerInvalid, "trench-digger", common.Address{}), StatusHeld, "settings-unverified:newer-settings-invalid")
	want(t, got, key(overCap, "trench-digger", common.Address{}), StatusHeld, "settings-unverified:amount-above-cap")
	want(t, got, key(sold, "trench-digger", common.Address{}), StatusHeld, "settings-unverified:not-owner")
	want(t, got, key(revoked, "trench-digger", common.Address{}), StatusHeld, "settings-unverified:buy-not-granted")
	want(t, got, key(expired, "trench-digger", common.Address{}), StatusHeld, "settings-unverified:buy-not-granted")
	e := want(t, got, key(ownGrantRevoked, "trench-digger", tWBTC), StatusHeld, ReasonNoLiveGrant)
	if e.BuyGrant != "" {
		t.Fatalf("fell back to grant %s", e.BuyGrant)
	}
	if len(w.c.Sent) != 1 || *w.c.Sent[0].To() != good {
		t.Fatalf("%d transactions sent", len(w.c.Sent))
	}
	// Each hold is journaled on its own vault.
	j, err := ReadJournal(f.cfg.StateDir, 296, sold)
	if err != nil || len(j) != 1 || j[0].Reason != "settings-unverified:not-owner" || j[0].Farmhand != "trench-digger" {
		t.Fatalf("journal %+v %v", j, err)
	}
}

// One vault's chain reads fail; the next vault still trades, and the failure is journaled on the failing vault only.
func TestFleetOneVaultErrorDoesNotStopOthers(t *testing.T) {
	w := newWorld(t)
	bad, good := vaultAddr(1), vaultAddr(2)
	w.hire(bad, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	w.hire(good, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	w.signals("BTC-USD", btcE8, 6)
	w.mu.Lock()
	w.failLimit[bad] = true
	w.mu.Unlock()

	f := w.fleet(w.fleetConfig())
	rep := f.Tick(context.Background())
	got := unitsByKey(rep)
	e := want(t, got, key(bad, "trench-digger", tWBTC), StatusError, ReasonTickError)
	if !strings.Contains(e.Detail, "rate limit") {
		t.Fatalf("detail %q", e.Detail)
	}
	want(t, got, key(good, "trench-digger", tWBTC), StatusTraded, "")
	if len(w.c.Sent) != 1 || *w.c.Sent[0].To() != good {
		t.Fatalf("%d transactions sent", len(w.c.Sent))
	}
	jb, _ := ReadJournal(f.cfg.StateDir, 296, bad)
	jg, _ := ReadJournal(f.cfg.StateDir, 296, good)
	if len(jb) != 1 || jb[0].Status != StatusError || len(jg) != 1 || jg[0].Status != StatusTraded {
		t.Fatalf("journals %+v %+v", jb, jg)
	}
}

// Below the gas reserve (5 trades at maxGas), every buy is held fleet-wide with operator-gas-low and an alert is
// logged; nothing is signed. (Sells keep a one-trade reserve: see TestSellGasReserve in internal/preflight and
// TestBuyGateHoldsOnlyBuys in internal/farmhand.)
func TestFleetGasGuardHoldsBuys(t *testing.T) {
	w := newWorld(t)
	va, vb := vaultAddr(1), vaultAddr(2)
	w.hire(va, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	w.hire(vb, tdDoc(tWETH, "10"), buyGrant(1, tWETH))
	w.signals("BTC-USD", btcE8, 6)
	w.signals("ETH-USD", ethE8, 6)
	one := preflight.Reserve(w.c.GasPrice, w.chain.Execution.MaxGas, 1)
	w.c.Balances[w.op] = new(big.Int).Mul(one, big.NewInt(2)) // two trades of gas: below the reserve of five

	f := w.fleet(w.fleetConfig())
	rep := f.Tick(context.Background())
	if rep.GasHold == nil || rep.GasHold.Name != preflight.CheckOperatorGas {
		t.Fatalf("gas hold %+v", rep.GasHold)
	}
	got := unitsByKey(rep)
	want(t, got, key(va, "trench-digger", tWBTC), StatusHeld, preflight.CheckOperatorGas)
	want(t, got, key(vb, "trench-digger", tWETH), StatusHeld, preflight.CheckOperatorGas)
	if len(w.c.Sent) != 0 {
		t.Fatalf("%d transactions sent", len(w.c.Sent))
	}
	if !strings.Contains(w.logs.String(), "ALERT fleet gas guard") {
		t.Fatal("no gas alert logged")
	}
	recs := auditRecords(t, filepath.Join(UnitDir(f.cfg.StateDir, 296, va, "trench-digger", tWBTC), "audit.jsonl"))
	if r := recs[0]; r.SDK == nil || r.SDK.Outcome.Action != sdk.ActionBuy || r.Policy.Kind != decision.KindHold {
		t.Fatalf("the buy decided by the strategy must be held: %+v", r.Policy)
	}

	// Topping up clears the hold on the next tick.
	w.c.Balances[w.op] = new(big.Int).Mul(one, big.NewInt(6))
	rep = f.Tick(context.Background())
	if rep.GasHold != nil || len(w.c.Sent) != 2 {
		t.Fatalf("after top-up: hold %+v, %d sent", rep.GasHold, len(w.c.Sent))
	}
}

// Each vault's state lives in its own directory. After a restart a new fleet restores the unit's book from its own
// audit log, so Trench Digger's cooldown holds the vault that bought, while a vault that only held is unaffected.
func TestFleetStateIsolationAndRestart(t *testing.T) {
	w := newWorld(t)
	va, vb := vaultAddr(1), vaultAddr(2)
	w.hire(va, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	w.hire(vb, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	w.signals("BTC-USD", btcE8, 6)
	cfg := w.fleetConfig()

	f := w.fleet(cfg)
	w.mu.Lock()
	w.failLimit[vb] = true // vb errors this tick, so only va trades
	w.mu.Unlock()
	rep := f.Tick(context.Background())
	got := unitsByKey(rep)
	want(t, got, key(va, "trench-digger", tWBTC), StatusTraded, "")
	want(t, got, key(vb, "trench-digger", tWBTC), StatusError, ReasonTickError)
	f.Close()

	dirA := UnitDir(cfg.StateDir, 296, va, "trench-digger", tWBTC)
	dirB := UnitDir(cfg.StateDir, 296, vb, "trench-digger", tWBTC)
	if dirA == dirB || !strings.Contains(dirA, lower(va)) || !strings.Contains(dirB, lower(vb)) {
		t.Fatalf("unit dirs %s %s", dirA, dirB)
	}
	if strings.Contains(readFile(t, filepath.Join(dirB, "audit.jsonl")), lower(va)) {
		t.Fatal("vault B's audit log mentions vault A")
	}

	// Restart: a new fleet on the same state directory, an hour later.
	w.mu.Lock()
	w.failLimit[vb] = false
	w.mu.Unlock()
	later := now.Add(time.Hour)
	cfg.Now = func() time.Time { return later }
	w.c.Head.Time = uint64(later.Unix())
	w.signalsAt(later, "BTC-USD", btcE8, 6)
	f2 := w.fleet(cfg)
	rep = f2.Tick(context.Background())
	got = unitsByKey(rep)
	// Vault A's restored book has its buy an hour ago: Trench Digger's 12-hour cooldown holds it. Vault B buys.
	want(t, got, key(va, "trench-digger", tWBTC), StatusHeld, "cooldown")
	want(t, got, key(vb, "trench-digger", tWBTC), StatusTraded, "")
	ua := f2.units[unitKey{vault: va, farmhand: "trench-digger", asset: tWBTC}]
	ub := f2.units[unitKey{vault: vb, farmhand: "trench-digger", asset: tWBTC}]
	if len(ua.fh.SDK.Book) != 1 || len(ub.fh.SDK.Book) != 1 || ua.fh.SDK.ResetAt.After(now) {
		t.Fatalf("books after restart: A %d (reset %s), B %d", len(ua.fh.SDK.Book), ua.fh.SDK.ResetAt, len(ub.fh.SDK.Book))
	}
	if len(w.c.Sent) != 2 || *w.c.Sent[1].To() != vb {
		t.Fatalf("%d transactions sent", len(w.c.Sent))
	}
}

// The bounds: at most MaxVaults vaults per tick, the rest served on the next ticks in rotation; a tick whose window
// runs out stops starting vaults. Every skipped vault is logged and journaled.
func TestFleetBounds(t *testing.T) {
	w := newWorld(t)
	var vs []common.Address
	for i := byte(1); i <= 3; i++ {
		v := vaultAddr(i)
		vs = append(vs, v)
		w.hire(v, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	}
	cfg := w.fleetConfig()
	cfg.MaxVaults = 2
	f := w.fleet(cfg)
	rep := f.Tick(context.Background())
	if len(rep.Vaults) != 2 || rep.Skipped[vs[2]] != ReasonMaxVaults {
		t.Fatalf("first tick served %d, skipped %v", len(rep.Vaults), rep.Skipped)
	}
	rep = f.Tick(context.Background())
	if len(rep.Vaults) != 2 || rep.Vaults[0].Vault != vs[2] || rep.Skipped[vs[1]] != ReasonMaxVaults {
		t.Fatalf("second tick %+v skipped %v", rep.Vaults, rep.Skipped)
	}
	if !strings.Contains(w.logs.String(), "vaults not served this tick") {
		t.Fatal("skipped vaults not logged")
	}
	if j, _ := ReadJournal(cfg.StateDir, 296, vs[2]); len(j) == 0 || j[0].Status != StatusSkipped || j[0].Reason != ReasonMaxVaults {
		t.Fatalf("journal %+v", j)
	}

	// A clock that jumps past the window after the first vault: the others wait for the next tick.
	cfg = w.fleetConfig()
	cfg.StateDir = filepath.Join(w.dir, "state2")
	calls := 0
	cfg.Now = func() time.Time {
		calls++
		if calls > 3 {
			return now.Add(cfg.Window)
		}
		return now
	}
	f = w.fleet(cfg)
	rep = f.Tick(context.Background())
	if len(rep.Vaults) == 3 || len(rep.Skipped) == 0 {
		t.Fatalf("window not enforced: served %d, skipped %v", len(rep.Vaults), rep.Skipped)
	}
	for _, why := range rep.Skipped {
		if why != ReasonTickWindow {
			t.Fatalf("skipped %v", rep.Skipped)
		}
	}
}

// Settings that need the decision model hold that vault when no OpenRouter key is configured; the model is built
// only for vaults that need it, so other vaults are unaffected.
func TestFleetModelOnlyWhenSettingsNeedIt(t *testing.T) {
	w := newWorld(t)
	va, vb := vaultAddr(1), vaultAddr(2)
	w.hire(va, wvDoc(tWETH, "on"), buyGrant(1, tWETH), sellGrant(2, tWETH))
	w.hire(vb, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	w.signals("BTC-USD", btcE8, 6)
	cfg := w.fleetConfig()
	built := 0
	cfg.Model = func() (sdk.DecisionModel, error) { built++; return nil, nil }
	f := w.fleet(cfg)
	rep := f.Tick(context.Background())
	got := unitsByKey(rep)
	want(t, got, key(va, "weathervane", tWETH), StatusHeld, ReasonModelUnavailable)
	want(t, got, key(vb, "trench-digger", tWBTC), StatusTraded, "")
	if built != 1 {
		t.Fatalf("model built %d times", built)
	}

	// Without any weathervane on, the model is never built.
	w2 := newWorld(t)
	w2.hire(vaultAddr(1), tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	cfg = w2.fleetConfig()
	cfg.Model = func() (sdk.DecisionModel, error) {
		t.Fatal("model built for settings that do not use it")
		return nil, nil
	}
	w2.fleet(cfg).Tick(context.Background())
}

// Secrets registered with the redactor never reach a journal or an audit log, even through error text.
func TestFleetJournalRedacts(t *testing.T) {
	w := newWorld(t)
	v := vaultAddr(1)
	w.hire(v, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	f := w.fleet(w.fleetConfig())
	f.journal(v, JournalEntry{Status: StatusError, Reason: ReasonTickError, Detail: "dial https://rpc.example/" + testSecret})
	if s := readFile(t, filepath.Join(vaultDir(f.cfg.StateDir, 296, v), "journal.jsonl")); strings.Contains(s, testSecret) {
		t.Fatal("secret in journal")
	}
}

// The nonce manager never hands out a nonce it already saw accepted while the node lags, and defers to the node
// again once its own count is stale.
func TestNonceManager(t *testing.T) {
	w := newWorld(t)
	clock := now
	nm := NewNonceManager(w.c, w.op, time.Minute, func() time.Time { return clock })
	ctx := context.Background()
	n, _ := nm.PendingNonceAt(ctx, w.op)
	if n != 0 {
		t.Fatalf("first nonce %d", n)
	}
	signer := exec.NewKeySigner(w.key, big.NewInt(296))
	for i := uint64(0); i < 2; i++ {
		tx, err := signer.SignTx(newTx(i))
		if err != nil {
			t.Fatal(err)
		}
		if err := nm.SendTransaction(ctx, tx); err != nil {
			t.Fatal(err)
		}
	}
	if n, _ := nm.PendingNonceAt(ctx, w.op); n != 2 {
		t.Fatalf("nonce after two sends with a lagging node: %d", n)
	}
	w.c.Nonce = 5
	if n, _ := nm.PendingNonceAt(ctx, w.op); n != 5 {
		t.Fatalf("node ahead: %d", n)
	}
	w.c.Nonce = 0
	clock = clock.Add(2 * time.Minute)
	if n, _ := nm.PendingNonceAt(ctx, w.op); n != 0 {
		t.Fatalf("stale hint must defer to the node: %d", n)
	}
	if n, _ := nm.PendingNonceAt(ctx, stranger); n != 0 {
		t.Fatalf("other account: %d", n)
	}
}

func TestPickGrant(t *testing.T) {
	g := func(id int64, in, out common.Address, revoked bool) settings.PermitGrant {
		return settings.PermitGrant{GrantID: big.NewInt(id), In: in, Out: out, Expiry: 2000, Revoked: revoked}
	}
	p := &settings.Permit{Now: 1000, Grants: []settings.PermitGrant{
		g(1, tUSDC, tWBTC, false), g(2, tUSDC, tWBTC, false), g(3, tUSDC, tWBTC, true), g(4, tUSDC, tWETH, false),
	}}
	ids := func(v ...int64) []*big.Int {
		var out []*big.Int
		for _, x := range v {
			out = append(out, big.NewInt(x))
		}
		return out
	}
	cases := []struct {
		name string
		own  []*big.Int
		want int64
	}{
		{"own grant", ids(1), 1},
		{"highest own live grant", ids(1, 2), 2},
		{"own grant revoked: no fallback to grant 1 or 2", ids(3), 0},
		{"own grants for another pair do not count", ids(4), 0},
		{"no own grants: nothing, even with live grants on the pair", nil, 0},
	}
	for _, c := range cases {
		got := pickGrant(p, tUSDC, tWBTC, c.own)
		if (got == nil && c.want != 0) || (got != nil && got.Int64() != c.want) {
			t.Errorf("%s: got %v want %d", c.name, got, c.want)
		}
	}
}

// Discovery failing is a logged error with no vault served, never a crash.
func TestFleetDiscoveryFailure(t *testing.T) {
	w := newWorld(t)
	w.srv.Close()
	f := w.fleet(w.fleetConfig())
	rep := f.Tick(context.Background())
	if rep.Err == nil || len(rep.Vaults) != 0 {
		t.Fatalf("report %+v", rep)
	}
}

func TestNewValidates(t *testing.T) {
	w := newWorld(t)
	base := w.fleetConfig()
	for name, edit := range map[string]func(c *Config){
		"no signer":      func(c *Config) { c.Signer = nil },
		"no state dir":   func(c *Config) { c.StateDir = "" },
		"no max vaults":  func(c *Config) { c.MaxVaults = 0 },
		"reserve>window": func(c *Config) { c.VaultReserve = c.Window },
		"wrong operator": func(c *Config) { c.Operator = stranger },
	} {
		c := base
		edit(&c)
		if _, err := New(c, w.c, w.idx, w.vchn); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	dry := base
	dry.Signer, dry.DryRun = nil, true
	if _, err := New(dry, w.c, w.idx, w.vchn); err != nil {
		t.Errorf("dry run without signer: %v", err)
	}
}

// With a reporter key, every unit's ticks are reported to the indexer's ingest, under authorizations the fleet signs
// with its own operator key: no owner signature is needed. A restart reuses the stored authorization (same nonce) and
// continues each grant's sequence.
func TestFleetSignedReports(t *testing.T) {
	w := newWorld(t)
	va, vb := vaultAddr(1), vaultAddr(2)
	w.hire(va, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	w.hire(vb, wvDoc(tWETH, "off"), buyGrant(1, tWETH), sellGrant(2, tWETH))
	w.signals("BTC-USD", btcE8, 6)

	grants := indexertest.NewFakeGrants()
	for _, v := range []common.Address{va, vb} {
		for id := int64(1); id <= 2; id++ {
			grants.Set(v, id, vault.Grant{Operator: w.op})
		}
	}
	ing, err := ingest.New(ingest.Config{ChainID: 296, ReporterPerMinute: 600, ReporterBurst: 100, GlobalPerMinute: 600,
		GlobalBurst: 100, Now: func() time.Time { return now }}, w.st, grants, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	ingSrv := httptest.NewServer(ing)
	t.Cleanup(ingSrv.Close)
	client, err := reporter.NewClient(ingSrv.URL, reporter.ClientOptions{})
	if err != nil {
		t.Fatal(err)
	}
	repKey, _ := crypto.GenerateKey()
	repAddr := crypto.PubkeyToAddress(repKey.PublicKey)
	cfg := w.fleetConfig()
	cfg.Reporting = &Reporting{Key: repKey, OperatorKey: w.key, Ingest: client, Current: w.idx.GrantAuthorization}

	run := func() {
		f, err := New(cfg, w.c, w.idx, w.vchn)
		if err != nil {
			t.Fatal(err)
		}
		f.Tick(context.Background())
		f.Close() // drains the queued reports
	}
	run()
	auth := func(v common.Address, id string) *store.ServedAuthorization {
		g, ok := w.st.Grant(v, id)
		if !ok {
			t.Fatalf("grant %s/%s not indexed", v, id)
		}
		return g.CurrentAuthorization
	}
	for _, g := range []struct {
		v  common.Address
		id string
	}{{va, "1"}, {vb, "1"}, {vb, "2"}} {
		a := auth(g.v, g.id)
		if a == nil || a.Authorization.Nonce != "1" || !strings.EqualFold(a.Authorization.Reporter, repAddr.Hex()) ||
			!strings.EqualFold(a.Authorization.Operator, w.op.Hex()) {
			t.Fatalf("authorization for %s/%s: %+v", g.v, g.id, a)
		}
	}
	// Weathervane held: one hold.v2 report, on the plan's primary grant, the buy grant (PLAN D8). The paired sell
	// grant is authorized above but carries no duplicate hold.
	held, _ := w.st.Reports(vb, "1", store.Page{Limit: 50})
	if len(held) != 1 || held[0].Report.Kind != "hold" || held[0].Report.Sequence != "1" {
		t.Fatalf("hold reports %+v", held)
	}
	if sell, _ := w.st.Reports(vb, "2", store.Page{Limit: 50}); len(sell) != 0 {
		t.Fatalf("sell grant reports %+v", sell)
	}

	// Restart: the unit's authorization file is reused, so the nonce stays 1, and the sequence continues.
	run()
	if a := auth(vb, "1"); a.Authorization.Nonce != "1" {
		t.Fatalf("nonce after restart %s", a.Authorization.Nonce)
	}
	held, _ = w.st.Reports(vb, "1", store.Page{Limit: 50})
	if len(held) != 2 || held[1].Report.Sequence != "2" {
		t.Fatalf("hold reports after restart %+v", held)
	}

	// A fleet whose reporter key is its operator key refuses to start.
	bad := cfg
	bad.Reporting = &Reporting{Key: w.key, OperatorKey: w.key, Ingest: client, Current: w.idx.GrantAuthorization}
	if _, err := New(bad, w.c, w.idx, w.vchn); err == nil {
		t.Fatal("reporter key equal to the operator key accepted")
	}
}

// Each tick's nextCheckAt is one --interval after the tick, not one --tick-window: with a 2-minute window and a
// 5-minute interval, the journal says five minutes. Without Interval the fleet falls back to the window.
func TestFleetNextCheckAtUsesInterval(t *testing.T) {
	w := newWorld(t)
	v := vaultAddr(1)
	w.hire(v, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	w.signals("BTC-USD", btcE8, 6)
	for _, c := range []struct {
		interval, want time.Duration
	}{{5 * time.Minute, 5 * time.Minute}, {0, 2 * time.Minute}} {
		cfg := w.fleetConfig()
		cfg.StateDir = t.TempDir()
		cfg.Window, cfg.VaultReserve, cfg.Interval = 2*time.Minute, time.Minute, c.interval
		f := w.fleet(cfg)
		e := tickUnit(t, f, v)
		if e.NextCheckAt != now.Add(c.want).Unix() {
			t.Fatalf("interval %s: nextCheckAt %s after the tick, want %s",
				c.interval, time.Unix(e.NextCheckAt, 0).Sub(now), c.want)
		}
		f.Close()
	}
}

func TestFleetHoldsWhenTheChainInvalidatesAGrant(t *testing.T) {
	w := newWorld(t)
	v := vaultAddr(1)
	w.hire(v, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	// The indexed permission is still active while the hardened vault already considers it final.
	w.c.Return(v, vault.ABI, "grantInvalidated", true)
	f := w.fleet(w.fleetConfig())
	defer f.Close()
	want(t, unitsByKey(f.Tick(context.Background())), key(v, "trench-digger", common.Address{}), StatusHeld, vault.CodeGrantInvalidated)
}
