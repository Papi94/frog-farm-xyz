package store_test

import (
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"

	it "github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
)

func exactGas(h common.Hash, block uint64, payer common.Address, fee string) store.TxGas {
	return store.TxGas{TxHash: h, Block: block, Status: store.GasExact, Source: store.GasSourceReceipt, Payer: payer,
		FeeWei: fee, GasUsed: "1", EffectiveGasPrice: fee}
}

// TestGasFactsAreStoredOnceAndReplayed: gas facts attach to every execution of their transaction, the first fact
// wins, pending lists only transactions without one (oldest first), and a reopened store replays them.
func TestGasFactsAreStoredOnceAndReplayed(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir)
	commitAll(t, s, fillsHistory(t))
	op := it.DevAddress(t, 1)
	house := it.DevAddress(t, 2)
	s.SetPlanConfig(store.PlanConfig{HouseOperators: []common.Address{op}})

	pending := s.GasPending(100, nil)
	if len(pending) != 6 || pending[0].TxHash != tx(10) || pending[0].Block != 14 || pending[0].BlockHash != it.BlockHash(14) ||
		len(pending[0].Operators) != 1 || pending[0].Operators[0] != op || pending[5].TxHash != tx(16) {
		t.Fatalf("pending %+v", pending)
	}
	if got := s.GasPending(2, func(h common.Hash) bool { return h == tx(10) }); len(got) != 2 || got[0].TxHash != tx(11) || got[1].TxHash != tx(12) {
		t.Fatalf("pending with skip %+v", got)
	}

	n, err := s.CommitGas(store.GasBatch{Items: []store.TxGas{
		exactGas(tx(10), 14, op, "1000"),
		exactGas(tx(11), 14, house, "2000"),
		{TxHash: tx(16), Block: 18, Status: store.GasUnavailable, Reason: store.ReasonGasFeeUnsupported, Payer: op},
		exactGas(tx(10), 14, op, "1"), // the same transaction twice in a batch: the first wins
	}})
	if err != nil || n != 3 {
		t.Fatalf("commit %d %v", n, err)
	}
	// A later fact for a stored transaction is ignored.
	if n, err := s.CommitGas(store.GasBatch{Items: []store.TxGas{exactGas(tx(10), 14, op, "5")}}); err != nil || n != 0 {
		t.Fatalf("recommit %d %v", n, err)
	}
	check := func(s *store.Store) {
		t.Helper()
		if stored, pend := s.GasCounts(); stored != 3 || pend != 3 {
			t.Fatalf("counts %d %d", stored, pend)
		}
		views, _, _ := s.Executions(it.VectorVault, "", store.Page{Limit: 50})
		byTx := map[common.Hash]store.ExecutionGas{}
		for _, v := range views {
			byTx[v.TxHash] = v.GasView
		}
		if g := byTx[tx(10)]; g.Status != store.GasExact || *g.FeeRaw != "1000" || *g.PaidBy != store.GasPaidByPlatform ||
			g.Reason != nil || *g.Source != store.GasSourceReceipt || g.Decimals != 18 || g.TxExecutions != 1 {
			t.Errorf("tx10 %+v", g)
		}
		if g := byTx[tx(11)]; g.Status != store.GasExact || *g.PaidBy != store.GasPaidByAgent {
			t.Errorf("tx11 %+v", g)
		}
		if g := byTx[tx(12)]; g.Status != store.GasPending || g.FeeRaw != nil || *g.Reason != store.ReasonGasPending ||
			g.Payer != nil || g.PaidBy != nil || g.Source != nil {
			t.Errorf("tx12 %+v", g)
		}
		if g := byTx[tx(16)]; g.Status != store.GasUnavailable || g.FeeRaw != nil || *g.Reason != store.ReasonGasFeeUnsupported ||
			g.Source != nil {
			t.Errorf("tx16 %+v", g)
		}
		if f, ok := s.TxGasOf(tx(10)); !ok || f.FeeWei != "1000" {
			t.Errorf("fact %+v", f)
		}
		if p := s.GasPending(100, nil); len(p) != 3 || p[0].TxHash != tx(12) || p[1].TxHash != tx(14) || p[2].TxHash != tx(15) {
			t.Errorf("pending after %+v", p)
		}
	}
	check(s)
	s.Close()
	s = open(t, dir)
	defer s.Close()
	s.SetPlanConfig(store.PlanConfig{HouseOperators: []common.Address{op}})
	check(s)
}

// TestGasCommitRejects: a fact for an unknown transaction or block, and malformed facts, are refused without
// writing.
func TestGasCommitRejects(t *testing.T) {
	s := open(t, t.TempDir())
	defer s.Close()
	commitAll(t, s, fillsHistory(t))
	op := it.DevAddress(t, 1)
	for name, f := range map[string]store.TxGas{
		"unknown tx":        exactGas(tx(99), 14, op, "1"),
		"wrong block":       exactGas(tx(10), 15, op, "1"),
		"negative fee":      exactGas(tx(10), 14, op, "-1"),
		"non-canonical fee": exactGas(tx(10), 14, op, "01"),
		"empty fee":         exactGas(tx(10), 14, op, ""),
		"no source":         {TxHash: tx(10), Block: 14, Status: store.GasExact, FeeWei: "1"},
		"pending status":    {TxHash: tx(10), Block: 14, Status: store.GasPending},
		"unknown reason":    {TxHash: tx(10), Block: 14, Status: store.GasUnavailable, Reason: "estimate"},
		"unavailable fee":   {TxHash: tx(10), Block: 14, Status: store.GasUnavailable, Reason: store.ReasonGasMismatch, FeeWei: "0"},
		"exact with reason": {TxHash: tx(10), Block: 14, Status: store.GasExact, Source: store.GasSourceMirror, FeeWei: "1", Reason: store.ReasonGasMismatch},
	} {
		if _, err := s.CommitGas(store.GasBatch{Items: []store.TxGas{f}}); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if stored, pending := s.GasCounts(); stored != 0 || pending != 6 {
		t.Fatalf("counts %d %d", stored, pending)
	}
}

// TestGasLinesStripForRollback: the README's rollback removes exactly the gas lines (grep -v of
// `^[0-9a-f]{8} {"t":"gas"`), and the rest of the log still opens, with those fees pending again.
func TestGasLinesStripForRollback(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir)
	commitAll(t, s, fillsHistory(t))
	op := it.DevAddress(t, 1)
	if _, err := s.CommitGas(store.GasBatch{Items: []store.TxGas{exactGas(tx(10), 14, op, "1")}}); err != nil {
		t.Fatal(err)
	}
	path := store.LogPath(s)
	s.Close()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	gasLine := regexp.MustCompile(`^[0-9a-f]{8} \{"t":"gas"`)
	var kept []string
	dropped := 0
	for _, line := range strings.SplitAfter(string(b), "\n") {
		if gasLine.MatchString(line) {
			dropped++
			continue
		}
		kept = append(kept, line)
	}
	if dropped != 1 {
		t.Fatalf("dropped %d gas lines", dropped)
	}
	if err := os.WriteFile(path, []byte(strings.Join(kept, "")), 0o600); err != nil {
		t.Fatal(err)
	}
	s = open(t, dir)
	defer s.Close()
	if stored, pending := s.GasCounts(); stored != 0 || pending != 6 {
		t.Fatalf("after strip %d %d", stored, pending)
	}
}
