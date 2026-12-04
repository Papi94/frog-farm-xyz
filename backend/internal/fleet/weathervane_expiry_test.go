package fleet

import (
	"context"
	"math/big"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/weathervane"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/testutil"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

type minedNonceBackend struct {
	*testutil.Chain
	mined uint64
	reads int
}

func (b *minedNonceBackend) NonceAt(context.Context, common.Address, *big.Int) (uint64, error) {
	b.reads++
	return b.mined, nil
}

func TestFleetWeathervaneExpiryPendingSell(t *testing.T) {
	for _, outcome := range []string{"landed", "replaced", "cutoff", "last eligible tick", "long deadline"} {
		t.Run(outcome, func(t *testing.T) {
			w := newWorld(t)
			w.chain.Execution.ReceiptTimeoutSeconds = 1
			if outcome == "long deadline" {
				w.chain.Execution.DeadlineSeconds = 360
			}
			v := vaultAddr(1)
			doc := `{"schemaVersion":"3","farmhand":"weathervane","rulebook":"regime-switch-2.0.0","chainId":296,` +
				`"stable":"` + lower(tUSDC) + `","asset":"` + lower(tWBTC) + `","maDays":50,"hysteresisPct":3,` +
				`"riskOnSharePct":60,"rebalanceBandPct":10,"lossParkPct":12,"onPark":"hold","resumeNonce":0,` +
				`"decisionModel":"off","newsGate":"off","exitBeforeExpiry":true}`
			w.hire(v, doc, buyGrant(1, tWBTC),
				grant{id: 2, in: tWBTC, out: tUSDC, maxPer: big.NewInt(40_000), budget: big.NewInt(80_000)})
			w.balances[v][tWBTC] = big.NewInt(40_000)
			expiry := now.Add(12 * time.Hour)
			w.editGrant(v, 2, func(g *grantTuple) { g.Expiry = uint64(expiry.Unix()) })

			clock := now
			backend := &minedNonceBackend{Chain: w.c}
			cfg := w.fleetConfig()
			cfg.Now = func() time.Time { return clock }
			// The RPC that reads receipts also supplies the mined nonce. Log and fills clients are unnecessary.
			open := func() *Fleet {
				f, err := New(cfg, backend, w.idx, w.vchn)
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(f.Close)
				return f
			}

			f := open()
			advance := func(at time.Time) {
				w.market(&clock, at, btcE8, 0)
				w.c.Head.Time = uint64(at.Unix())
				for short, long := range map[string]string{
					sdk.RoleCoinbaseHourly: weathervane.RoleHourlyLong,
					sdk.RoleCoinbaseDaily:  weathervane.RoleDailyLong,
				} {
					signal := w.sources["BTC-USD"][sdk.SignalKey(short, "BTC-USD")]
					signal.Source = sdk.SignalKey(long, "BTC-USD")
					w.sources["BTC-USD"][signal.Source] = signal
				}
			}
			unit := unitKey{vault: v, farmhand: weathervane.Name, asset: tWBTC}
			tick := func() JournalEntry {
				t.Helper()
				rep := f.Tick(context.Background())
				e, ok := unitsByKey(rep)[key(v, unit.farmhand, unit.asset)]
				if !ok {
					t.Fatalf("missing Weathervane result: %+v", rep)
				}
				return e
			}
			if outcome == "cutoff" {
				advance(expiry.Add(-time.Second))
				if e := tick(); e.Reason != string(weathervane.CodeExpiryCutoff) || len(w.c.Sent) != 0 {
					t.Fatalf("last-second tick: %+v, %d sends", e, len(w.c.Sent))
				}
				return
			}
			if outcome == "last eligible tick" || outcome == "long deadline" {
				advance(expiry.Add(-3*time.Minute - time.Second))
				e := tick()
				if outcome == "long deadline" {
					if e.Reason != "deadline-exceeds-permit" || len(w.c.Sent) != 0 {
						t.Fatalf("the policy allowed a deadline past the permit: %+v, %d sends", e, len(w.c.Sent))
					}
					return
				}
				if e.Status != StatusTraded || len(w.c.Sent) != 1 {
					t.Fatalf("last eligible tick: %+v, %d sends", e, len(w.c.Sent))
				}
				args, err := vault.ABI.Methods["execute"].Inputs.Unpack(w.c.Sent[0].Data()[4:])
				if err != nil {
					t.Fatal(err)
				}
				if deadline := args[4].(*big.Int).Int64(); deadline != expiry.Unix()-1 {
					t.Fatalf("near-cutoff signed deadline %d, want %d", deadline, expiry.Unix()-1)
				}
				return
			}
			advance(now)
			w.pendNext = true
			if e := tick(); e.Status != StatusTraded || e.Reason != exec.StatusPending || len(w.c.Sent) != 1 {
				t.Fatalf("initial pending sale: %+v, %d sends", e, len(w.c.Sent))
			}
			first := w.c.Sent[0]
			args, err := vault.ABI.Methods["execute"].Inputs.Unpack(first.Data()[4:])
			if err != nil {
				t.Fatal(err)
			}
			if deadline := args[4].(*big.Int).Int64(); deadline >= expiry.Unix() {
				t.Fatalf("signed swap deadline %d does not precede expiry %d", deadline, expiry.Unix())
			}

			// Restart restores the send as pending. An unknown receipt remains a hold past same-side spacing.
			f.Close()
			f = open()
			advance(now.Add(2 * time.Hour))
			if e := tick(); e.Reason != string(weathervane.CodeExpiryPending) || len(w.c.Sent) != 1 {
				t.Fatalf("unresolved sale after restart: %+v, %d sends", e, len(w.c.Sent))
			}
			if outcome == "landed" {
				w.land()
				e := tick()
				book := f.units[unit].fh.SDK.Book
				if e.Reason != string(weathervane.CodeExpiryCash) || len(w.c.Sent) != 1 ||
					len(book) != 1 || !book[0].Filled || book[0].Pending {
					t.Fatalf("landed sale was retried or not settled: %+v, book %+v, %d sends", e, book, len(w.c.Sent))
				}
				return
			}

			// The first RPC observation of a consumed nonce is insufficient. A second at least five blocks later
			// settles the missing send as replaced. Only then can a fresh sale use the next nonce.
			delete(w.c.Receipts, first.Hash())
			backend.mined = first.Nonce() + 1
			w.c.Nonce = backend.mined
			for _, blocks := range []int64{0, 4} {
				w.c.Head.Number = big.NewInt(100 + blocks)
				if e := tick(); e.Reason != string(weathervane.CodeExpiryPending) || len(w.c.Sent) != 1 {
					t.Fatalf("premature retry at block offset %d: %+v, %d sends", blocks, e, len(w.c.Sent))
				}
			}
			w.c.Head.Number = big.NewInt(105)
			e := tick()
			book := f.units[unit].fh.SDK.Book
			if e.Status != StatusTraded || len(w.c.Sent) != 2 || w.c.Sent[1].Nonce() != backend.mined ||
				backend.reads < 3 || len(book) != 2 || book[0].Filled || book[0].Pending || !book[1].Filled {
				t.Fatalf("replaced sale did not settle before retry: %+v, book %+v, %d sends, %d nonce reads",
					e, book, len(w.c.Sent), backend.reads)
			}
		})
	}
}
