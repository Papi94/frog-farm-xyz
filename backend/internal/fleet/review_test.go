package fleet

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"log/slog"
	"math/big"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/ingest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/preflight"
	"github.com/Papi94/frog-farm-xyz/backend/internal/reporter"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

func tdBasket(buySize string, assets ...common.Address) string {
	doc := tdDoc(assets[0], buySize)
	var list []string
	for _, a := range assets {
		list = append(list, `"`+lower(a)+`"`)
	}
	return strings.Replace(doc, `"assets":["`+lower(assets[0])+`"]`, `"assets":[`+strings.Join(list, ",")+`]`, 1)
}

// The reviewer's scenario: Trench Digger (A) and Weathervane (B) share a vault. A's only grant is revoked and A gets a
// settings-only update; B holds live grants from its own hire and its current settings-only update created none. A
// must never trade on B's grant: it holds no-live-grant. B keeps its own grants, found in its settings history.
func TestFleetNeverUsesAnotherFarmhandsGrant(t *testing.T) {
	w := newWorld(t)
	v := vaultAddr(1)
	w.hire(v, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	w.hire(v, wvDoc(tWBTC, "off"), buyGrant(2, tWBTC), sellGrant(3, tWBTC))
	w.hire(v, strings.Replace(wvDoc(tWBTC, "off"), `"resumeNonce":0`, `"resumeNonce":1`, 1)) // B: settings-only update
	w.editGrant(v, 1, func(g *grantTuple) { g.Revoked = true })
	w.hire(v, tdDoc(tWBTC, "11")) // A: settings-only update
	w.signals("BTC-USD", btcE8, 6)

	f := w.fleet(w.fleetConfig())
	got := unitsByKey(f.Tick(context.Background()))
	a := want(t, got, key(v, "trench-digger", tWBTC), StatusHeld, ReasonNoLiveGrant)
	if a.BuyGrant != "" {
		t.Fatalf("Trench Digger took grant %s", a.BuyGrant)
	}
	b := want(t, got, key(v, "weathervane", tWBTC), StatusHeld, "")
	if b.BuyGrant != "2" || b.SellGrant != "3" {
		t.Fatalf("Weathervane grants %s/%s, want its own 2/3 from its hire", b.BuyGrant, b.SellGrant)
	}
	if len(w.c.Sent) != 0 {
		t.Fatalf("%d transactions", len(w.c.Sent))
	}
}

// The same with an unverified sibling: B's newest update is invalid, so B holds, and its live grants are still not
// A's to use.
func TestFleetNeverUsesAnUnverifiedSiblingsGrant(t *testing.T) {
	w := newWorld(t)
	v := vaultAddr(1)
	w.hire(v, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	w.hire(v, wvDoc(tWBTC, "off"), buyGrant(2, tWBTC), sellGrant(3, tWBTC))
	w.hire(v, strings.Replace(wvDoc(tWBTC, "off"), `"chainId":296`, `"chainId":1`, 1))
	w.editGrant(v, 1, func(g *grantTuple) { g.Revoked = true })
	w.hire(v, tdDoc(tWBTC, "11"))
	w.signals("BTC-USD", btcE8, 6)

	f := w.fleet(w.fleetConfig())
	got := unitsByKey(f.Tick(context.Background()))
	want(t, got, key(v, "trench-digger", tWBTC), StatusHeld, ReasonNoLiveGrant)
	want(t, got, key(v, "weathervane", common.Address{}), StatusHeld, "settings-unverified:newer-settings-invalid")
	if len(w.c.Sent) != 0 {
		t.Fatalf("%d transactions", len(w.c.Sent))
	}
}

// A settings-only update keeps trading on the Farmhand's own grant from its earlier hire.
func TestFleetSettingsOnlyUpdateUsesItsOwnHire(t *testing.T) {
	w := newWorld(t)
	v := vaultAddr(1)
	w.hire(v, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	w.hire(v, tdDoc(tWBTC, "12"))
	w.signals("BTC-USD", btcE8, 6)
	f := w.fleet(w.fleetConfig())
	e := want(t, unitsByKey(f.Tick(context.Background())), key(v, "trench-digger", tWBTC), StatusTraded, "")
	if e.BuyGrant != "1" {
		t.Fatalf("grant %s", e.BuyGrant)
	}
}

// A dry run takes no lock and may run beside the live fleet, so it must never sign authorizations or reports.
func TestFleetRefusesReportingInDryRun(t *testing.T) {
	w := newWorld(t)
	cfg := w.fleetConfig()
	cfg.Signer, cfg.DryRun = nil, true
	repKey, _ := crypto.GenerateKey()
	client, _ := reporter.NewClient("http://127.0.0.1:1", reporter.ClientOptions{})
	cfg.Reporting = &Reporting{Key: repKey, OperatorKey: w.key, Ingest: client, Current: w.idx.GrantAuthorization}
	if _, err := New(cfg, w.c, w.idx, w.vchn); err == nil || !strings.Contains(err.Error(), "dry-run") {
		t.Fatalf("dry run with reporting: %v", err)
	}
}

type blockedIndexer struct{ Indexer }

func (blockedIndexer) OperatorVaults(ctx context.Context, _ common.Address) ([]common.Address, error) {
	<-ctx.Done()
	return nil, ctx.Err()
}

type blockedBalance struct{ Backend }

func (blockedBalance) BalanceAt(ctx context.Context, _ common.Address, _ *big.Int) (*big.Int, error) {
	<-ctx.Done()
	return nil, ctx.Err()
}

// Discovery and the gas guard are bounded inside the tick: a hung indexer ends the tick with a journaled
// discovery-failed, and a hung balance read holds buys with a journaled hold, both well before the window.
func TestFleetBoundsDiscoveryAndGas(t *testing.T) {
	w := newWorld(t)
	v := vaultAddr(1)
	w.hire(v, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	w.signals("BTC-USD", btcE8, 6)
	cfg := w.fleetConfig()
	cfg.DiscoveryTimeout, cfg.GasTimeout = 50*time.Millisecond, 50*time.Millisecond

	f, err := New(cfg, w.c, blockedIndexer{w.idx}, w.vchn)
	if err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	rep := f.Tick(context.Background())
	if rep.Err == nil || time.Since(start) > 5*time.Second {
		t.Fatalf("blocked indexer: err %v after %s", rep.Err, time.Since(start))
	}
	j, err := ReadFleetJournal(cfg.StateDir, 296)
	if err != nil || len(j) != 1 || j[0].Status != StatusHeld || j[0].Reason != ReasonDiscoveryFailed {
		t.Fatalf("fleet journal %+v %v", j, err)
	}

	f, err = New(cfg, blockedBalance{w.c}, w.idx, w.vchn)
	if err != nil {
		t.Fatal(err)
	}
	start = time.Now()
	rep = f.Tick(context.Background())
	if rep.GasHold == nil || rep.GasHold.Name != preflight.CheckOperatorGas || time.Since(start) > 5*time.Second {
		t.Fatalf("blocked balance: hold %+v after %s", rep.GasHold, time.Since(start))
	}
	want(t, unitsByKey(rep), key(v, "trench-digger", tWBTC), StatusHeld, preflight.CheckOperatorGas)
	j, _ = ReadFleetJournal(cfg.StateDir, 296)
	if last := j[len(j)-1]; last.Reason != "buys:"+preflight.CheckOperatorGas {
		t.Fatalf("fleet journal %+v", j)
	}
	if len(w.c.Sent) != 0 {
		t.Fatal("a buy was signed while the balance was unreadable")
	}
}

// The reserve is checked before each unit: in a basket whose first buy uses up the window, the second asset is
// skipped with tick-window and journaled, not started.
func TestFleetWindowPerUnit(t *testing.T) {
	w := newWorld(t)
	v := vaultAddr(1)
	w.hire(v, tdBasket("10", tWBTC, tWETH), buyGrant(1, tWBTC), buyGrant(2, tWETH))
	w.signals("BTC-USD", btcE8, 6)
	w.signals("ETH-USD", ethE8, 6)
	cfg := w.fleetConfig()
	late := false
	receipt := w.c.ReceiptFor
	w.c.ReceiptFor = func(tx *types.Transaction) *types.Receipt { late = true; return receipt(tx) }
	cfg.Now = func() time.Time {
		if late {
			return now.Add(cfg.Window - cfg.VaultReserve/2)
		}
		return now
	}
	f := w.fleet(cfg)
	got := unitsByKey(f.Tick(context.Background()))
	want(t, got, key(v, "trench-digger", tWBTC), StatusTraded, "")
	want(t, got, key(v, "trench-digger", tWETH), StatusSkipped, ReasonTickWindow)
	if len(w.c.Sent) != 1 {
		t.Fatalf("%d transactions", len(w.c.Sent))
	}
	j, _ := ReadJournal(cfg.StateDir, 296, v)
	if len(j) != 2 || j[1].Status != StatusSkipped || j[1].Asset != lower(tWETH) {
		t.Fatalf("journal %+v", j)
	}
}

// An asset the owner removes from the settings retires its unit: its audit log is closed and its reporter drained.
func TestFleetRetiresRemovedAssets(t *testing.T) {
	w := newWorld(t)
	v := vaultAddr(1)
	w.hire(v, tdBasket("10", tWBTC, tWETH), buyGrant(1, tWBTC), buyGrant(2, tWETH))
	f := w.fleet(w.fleetConfig())
	f.Tick(context.Background())
	kETH := unitKey{vault: v, farmhand: "trench-digger", asset: tWETH}
	old := f.units[kETH]
	if old == nil || len(f.units) != 2 {
		t.Fatalf("%d units", len(f.units))
	}
	w.hire(v, tdBasket("10", tWBTC)) // settings-only update without tWETH
	got := unitsByKey(f.Tick(context.Background()))
	if _, ok := got[key(v, "trench-digger", tWETH)]; ok {
		t.Fatal("the removed asset was served")
	}
	if f.units[kETH] != nil || len(f.units) != 1 {
		t.Fatalf("units after removal: %d", len(f.units))
	}
	if err := old.log.Append(audit.Record{}); err == nil {
		t.Fatal("the retired unit's audit log is still open")
	}
}

// Two units of one vault report through one shared report-sequences.json (run under -race by the check set). Each live
// Trench Digger buy reports its decision.v2 at sequence 1, with provider rules, and its execution-context.v2 at
// sequence 2 naming it. The next tick's hold.v2 is sequence 3.
func TestFleetReportingSharesSequencesAcrossUnits(t *testing.T) {
	w := newWorld(t)
	v := vaultAddr(1)
	w.hire(v, tdBasket("10", tWBTC, tWETH), buyGrant(1, tWBTC), buyGrant(2, tWETH))
	w.signals("BTC-USD", btcE8, 6)
	w.signals("ETH-USD", ethE8, 6)
	grants := indexertest.NewFakeGrants()
	grants.Set(v, 1, vault.Grant{Operator: w.op})
	grants.Set(v, 2, vault.Grant{Operator: w.op})
	ing, err := ingest.New(ingest.Config{ChainID: 296, ReporterPerMinute: 600, ReporterBurst: 100, GlobalPerMinute: 600,
		GlobalBurst: 100, Now: func() time.Time { return now }}, w.st, grants, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(ing)
	t.Cleanup(srv.Close)
	client, _ := reporter.NewClient(srv.URL, reporter.ClientOptions{})
	repKey, _ := crypto.GenerateKey()
	cfg := w.fleetConfig()
	cfg.Reporting = &Reporting{Key: repKey, OperatorKey: w.key, Ingest: client, Current: w.idx.GrantAuthorization}
	f, err := New(cfg, w.c, w.idx, w.vchn)
	if err != nil {
		t.Fatal(err)
	}
	got := unitsByKey(f.Tick(context.Background())) // both buy
	want(t, got, key(v, "trench-digger", tWBTC), StatusTraded, "")
	want(t, got, key(v, "trench-digger", tWETH), StatusTraded, "")
	got = unitsByKey(f.Tick(context.Background())) // both hold: Trench Digger's cooldown
	want(t, got, key(v, "trench-digger", tWBTC), StatusHeld, "cooldown")
	f.Close()

	for i, id := range []string{"1", "2"} {
		rs, _ := w.st.Reports(v, id, store.Page{Limit: 50})
		if len(rs) != 3 || rs[0].Report.Kind != "decision" || rs[0].Report.Sequence != "1" ||
			rs[1].Report.Kind != "execution-context" || rs[1].Report.Sequence != "2" ||
			rs[2].Report.Kind != "hold" || rs[2].Report.Sequence != "3" {
			t.Fatalf("grant %s reports %+v", id, rs)
		}
		var d struct {
			SchemaVersion string                  `json:"schemaVersion"`
			Provider      struct{ Name string }   `json:"provider"`
			State         string                  `json:"state"`
			Reasons       []struct{ Code string } `json:"reasons"`
		}
		payload, _ := base64.StdEncoding.DecodeString(rs[0].PayloadBase64)
		if json.Unmarshal(payload, &d) != nil || d.SchemaVersion != "2" || d.Provider.Name != "rules" || d.State != "buying" ||
			len(d.Reasons) == 0 || d.Reasons[0].Code != "dip-24h" {
			t.Fatalf("grant %s decision %s", id, payload)
		}
		var ec struct {
			SchemaVersion    string `json:"schemaVersion"`
			TxHash           string `json:"txHash"`
			DecisionSequence string `json:"decisionSequence"`
		}
		payload, _ = base64.StdEncoding.DecodeString(rs[1].PayloadBase64)
		if json.Unmarshal(payload, &ec) != nil || ec.SchemaVersion != "2" || ec.DecisionSequence != "1" ||
			ec.TxHash != strings.ToLower(w.c.Sent[i].Hash().Hex()) {
			t.Fatalf("grant %s execution-context %s", id, payload)
		}
		var h struct {
			SchemaVersion string `json:"schemaVersion"`
			ReasonCode    string `json:"reasonCode"`
		}
		payload, _ = base64.StdEncoding.DecodeString(rs[2].PayloadBase64)
		if json.Unmarshal(payload, &h) != nil || h.SchemaVersion != "2" || h.ReasonCode != "runner-check" {
			t.Fatalf("grant %s hold %s", id, payload)
		}
	}
	var seqFile struct {
		Counters []struct {
			GrantID  string `json:"grantId"`
			Sequence string `json:"sequence"`
		} `json:"counters"`
	}
	b, err := os.ReadFile(filepath.Join(vaultDir(cfg.StateDir, 296, v), "report-sequences.json"))
	if err != nil || json.Unmarshal(b, &seqFile) != nil || len(seqFile.Counters) != 2 {
		t.Fatalf("shared sequence file %s %v", b, err)
	}
}
