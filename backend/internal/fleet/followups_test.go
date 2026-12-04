package fleet

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/reporter"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
)

// An earlier settings transaction the RPC cannot serve is skipped with a typed reason instead of holding every tick
// with chain-unreadable. Skipping only removes grants: a Farmhand whose only grant came from that hire holds
// no-live-grant, and one with a grant from a readable hire trades on it. The current settings transaction is still
// required: when it cannot be read, the vault holds with a transient chain-unreadable.
func TestFleetSkipsUnavailableEarlierHires(t *testing.T) {
	w := newWorld(t)
	onlyOld, twoHires, current := vaultAddr(1), vaultAddr(2), vaultAddr(3)
	oldHire := w.hire(onlyOld, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	w.hire(onlyOld, tdDoc(tWBTC, "12")) // settings-only update
	firstHire := w.hire(twoHires, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	w.hire(twoHires, tdDoc(tWBTC, "12"), buyGrant(2, tWBTC))
	cur := w.hire(current, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	w.signals("BTC-USD", btcE8, 6)
	w.vchn.mu.Lock()
	w.vchn.missing[oldHire], w.vchn.missing[firstHire], w.vchn.missing[cur] = true, true, true
	w.vchn.mu.Unlock()

	f := w.fleet(w.fleetConfig())
	got := unitsByKey(f.Tick(context.Background()))
	a := want(t, got, key(onlyOld, "trench-digger", tWBTC), StatusHeld, ReasonNoLiveGrant)
	if len(a.HiresSkipped) != 1 || a.HiresSkipped[0] != oldHire.Hex()+":"+settings.SkipTxUnavailable {
		t.Fatalf("skips %v", a.HiresSkipped)
	}
	b := want(t, got, key(twoHires, "trench-digger", tWBTC), StatusTraded, "")
	if b.BuyGrant != "2" || len(b.HiresSkipped) != 1 {
		t.Fatalf("traded on %s with skips %v", b.BuyGrant, b.HiresSkipped)
	}
	want(t, got, key(current, "trench-digger", common.Address{}), StatusHeld, "settings-unverified:chain-unreadable")

	// Once the RPC serves the old hire again, its grant is back.
	w.vchn.mu.Lock()
	delete(w.vchn.missing, oldHire)
	w.vchn.mu.Unlock()
	got = unitsByKey(f.Tick(context.Background()))
	if e := want(t, got, key(onlyOld, "trench-digger", tWBTC), StatusTraded, ""); e.BuyGrant != "1" || len(e.HiresSkipped) != 0 {
		t.Fatalf("after recovery %+v", e)
	}
}

// Retiring a unit whose reporter cannot drain (the ingest hangs) is bounded by the tick window: the tick ends on time
// instead of waiting 5 seconds per retired unit.
func TestFleetRetirementBoundedByTick(t *testing.T) {
	w := newWorld(t)
	v := vaultAddr(1)
	w.hire(v, tdBasket("10", tWBTC, tWETH), buyGrant(1, tWBTC), buyGrant(2, tWETH))
	release := make(chan struct{})
	hang := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	defer hang.Close()
	client, err := reporter.NewClient(hang.URL, reporter.ClientOptions{})
	if err != nil {
		t.Fatal(err)
	}
	repKey, _ := crypto.GenerateKey()
	cfg := w.fleetConfig()
	cfg.Window, cfg.VaultReserve = 2*time.Second, 500*time.Millisecond
	cfg.Reporting = &Reporting{Key: repKey, OperatorKey: w.key, Ingest: client, Current: w.idx.GrantAuthorization}
	f, err := New(cfg, w.c, w.idx, w.vchn)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		close(release) // let the hung requests return, then drain
		f.Close()
	}()
	f.Tick(context.Background())
	if len(f.units) != 2 || f.units[unitKey{vault: v, farmhand: "trench-digger", asset: tWETH}].rep == nil {
		t.Fatal("units with reporters not built")
	}
	w.hire(v, tdBasket("10", tWBTC)) // drops tWETH
	start := time.Now()
	f.Tick(context.Background())
	if took := time.Since(start); took > cfg.Window+time.Second {
		t.Fatalf("retirement overran the tick window: %s", took)
	}
	if len(f.units) != 1 {
		t.Fatalf("%d units", len(f.units))
	}
	if !strings.Contains(w.logs.String(), "unit retired") {
		t.Fatal("retirement not logged")
	}
}
