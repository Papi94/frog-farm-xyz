package main

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
)

type fakeNonces struct{ pending, latest uint64 }

func (f fakeNonces) PendingNonceAt(context.Context, common.Address) (uint64, error) {
	return f.pending, nil
}
func (f fakeNonces) NonceAt(context.Context, common.Address, *big.Int) (uint64, error) {
	return f.latest, nil
}

var operator = common.HexToAddress("0x8959eCE1CC5B6B330598141D82258E96c45Fd05b")

// indexer serves the two read API routes the keeper uses: the operator's active vaults and each vault's heartbeat.
func indexer(t *testing.T, next map[string]int64) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/operators/"+operator.Hex()+"/vaults" && r.URL.Query().Get("active") == "true":
			var items []string
			for v := range next {
				items = append(items, fmt.Sprintf(`{"address":%q}`, v))
			}
			items = append(items, `{"address":"0x5eE28c79de16F4A8dfe661aAa8D944D6AB733C87"}`) // no hosted plan
			fmt.Fprintf(w, `{"items":[%s]}`, strings.Join(items, ","))
		case strings.HasSuffix(r.URL.Path, "/heartbeat"):
			v := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/v1/vaults/"), "/heartbeat")
			at, ok := next[v]
			if !ok {
				http.NotFound(w, r)
				return
			}
			fmt.Fprintf(w, `{"liveness":{"status":"live","lastCheckAt":"%d","nextCheckAt":"%d"}}`, at-300, at)
		default:
			http.NotFound(w, r)
		}
	}))
}

func testKeeper(nonces fakeNonces, indexerURL string, now time.Time) *keeper {
	return &keeper{
		o:      options{operator: operator, indexer: indexerURL, guard: 45 * time.Second, maxWait: 50 * time.Second},
		log:    slog.New(slog.NewTextHandler(io.Discard, nil)),
		nonces: nonces,
		clock:  func() time.Time { return now },
	}
}

func TestFleetBusy(t *testing.T) {
	now := time.Unix(1_796_414_000, 0)
	vault := "0xdaEF0Be67d14959824D99ED4Dc8B51fABd58DfaC"
	ctx := context.Background()

	// A pending operator transaction holds the keeper.
	k := testKeeper(fakeNonces{pending: 2, latest: 1}, "", now)
	if why, until, err := k.fleetBusy(ctx); err != nil || why != "operator-tx-pending" || !until.After(now) {
		t.Fatalf("pending: %q %v %v", why, until, err)
	}

	// A fleet tick 20 s away is too close: wait until 46 s after it.
	srv := indexer(t, map[string]int64{vault: now.Unix() + 20})
	defer srv.Close()
	k = testKeeper(fakeNonces{pending: 3, latest: 3}, srv.URL, now)
	why, until, err := k.fleetBusy(ctx)
	if err != nil || why != "fleet-tick-near" || !until.Equal(time.Unix(now.Unix()+20+46, 0)) {
		t.Fatalf("near tick: %q %v %v", why, until, err)
	}
	// waitClear gives up when the wait would pass -max-wait, so the run skips rather than overlapping the next.
	k.o.maxWait = 10 * time.Second
	if err := k.waitClear(ctx); err == nil || err.Error() != "fleet-tick-near" {
		t.Fatalf("waitClear: %v", err)
	}

	// A tick 2 minutes away, and a vault with no hosted plan (no heartbeat), leave the keeper free.
	srv2 := indexer(t, map[string]int64{vault: now.Unix() + 120})
	defer srv2.Close()
	k = testKeeper(fakeNonces{pending: 3, latest: 3}, srv2.URL, now)
	if why, _, err := k.fleetBusy(ctx); err != nil || why != "" {
		t.Fatalf("far tick: %q %v", why, err)
	}
	if err := k.waitClear(ctx); err != nil {
		t.Fatalf("waitClear far: %v", err)
	}

	// An unreachable indexer is an error, never a silent pass.
	k = testKeeper(fakeNonces{pending: 3, latest: 3}, "http://127.0.0.1:1", now)
	if _, _, err := k.fleetBusy(ctx); err == nil {
		t.Fatal("unreachable indexer accepted")
	}
}

func TestTickNear(t *testing.T) {
	now := time.Unix(1000, 0)
	g := 45 * time.Second
	for _, c := range []struct {
		tick int64
		near bool
	}{{1000, true}, {1044, true}, {956, true}, {1045, false}, {955, false}, {1300, false}} {
		if _, near := tickNear(now, []time.Time{time.Unix(c.tick, 0)}, g); near != c.near {
			t.Errorf("tick %d: near %v", c.tick, near)
		}
	}
}

// TestLiveDryRun runs the keeper end to end, decide-only, against Base Sepolia and the public indexer: config,
// pool, feeds, the in-band or re-centre decision, and the fleet ticks the indexer announces. It needs the network,
// so it runs only with POOLKEEPER_LIVE_TEST=1.
func TestLiveDryRun(t *testing.T) {
	if os.Getenv("POOLKEEPER_LIVE_TEST") != "1" {
		t.Skip("set POOLKEEPER_LIVE_TEST=1 to run against Base Sepolia")
	}
	var out strings.Builder
	o := options{
		chainConfig: "../../config/base-sepolia.json", stateFile: filepath.Join(t.TempDir(), "state.json"),
		indexer: "https://indexer-base.frogfarm.xyz", operator: operator,
		pool:         common.HexToAddress("0x4561155Fb461E7556006aA4172EC57a90CBb2321"),
		router:       common.HexToAddress("0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4"),
		thresholdBps: 30, runBps: 200, dayBps: 1_000, stepBps: 40, observeSeconds: 1_800, maxStaleness: 90_000,
		slippageBps: 100, guard: 45 * time.Second, maxWait: 50 * time.Second, dryRun: true,
		maxFeeWei: big.NewInt(1e9), dayGasWei: big.NewInt(1e14),
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	if err := run(ctx, o, slog.New(slog.NewJSONHandler(&out, nil))); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "poolkeeper in band") && !strings.Contains(out.String(), "would re-centre") {
		t.Fatalf("no decision logged: %s", out.String())
	}
	t.Log(strings.TrimSpace(out.String()))

	k := &keeper{o: o, clock: time.Now}
	ticks, err := k.fleetTicks(ctx)
	if err != nil || len(ticks) == 0 {
		t.Fatalf("fleet ticks from the live indexer: %v %v", ticks, err)
	}
	t.Logf("fleet ticks announced: %v", ticks)
}
