package store_test

import (
	"encoding/json"
	"errors"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"

	it "github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

var (
	tokenA = common.HexToAddress("0x00000000000000000000000000000000000000a1")
	tokenB = common.HexToAddress("0x00000000000000000000000000000000000000b2")
	feed   = common.HexToAddress("0x00000000000000000000000000000000000000fe")
	target = common.HexToAddress("0x00000000000000000000000000000000000000ce")
	owner2 = common.HexToAddress("0x00000000000000000000000000000000000000bb")
)

func meta() store.Meta {
	return store.Meta{ChainID: it.VectorChainID, Factory: it.Factory, StartBlock: 10}
}

func open(t *testing.T, dir string) *store.Store {
	t.Helper()
	s, err := store.Open(dir, meta(), nil)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func tx(n byte) common.Hash { return common.Hash{n} }

// chainHistory is a vault's life: creation, token setup, a grant with its rate limit, an execution, an owner call, a
// revocation, and an ownership transfer.
func chainHistory(t *testing.T) []store.ChainBatch {
	op := it.DevAddress(t, 1)
	v := it.VectorVault
	return []store.ChainBatch{
		{From: 10, To: 12, ToHash: it.BlockHash(12), Logs: []store.RawLog{
			it.OwnershipTransferred(v, common.Address{}, it.Owner, it.At{Block: 11, Time: 1000, Index: 0, Tx: tx(1)}),
			it.VaultCreated(it.Factory, it.Owner, v, it.At{Block: 11, Time: 1000, Index: 1, Tx: tx(1)}),
			it.TokenSet(t, v, tokenA, feed, it.At{Block: 12, Time: 1010, Index: 0, Tx: tx(2)}),
			it.TokenSet(t, v, tokenB, feed, it.At{Block: 12, Time: 1010, Index: 1, Tx: tx(2)}),
			it.GrantCreated(t, v, 1, op, tokenA, tokenB, it.At{Block: 12, Time: 1010, Index: 2, Tx: tx(2)}),
			it.GrantRateLimitSet(t, v, 1, 4, 21600, it.At{Block: 12, Time: 1010, Index: 3, Tx: tx(2)}),
		}},
		{From: 13, To: 20, ToHash: it.BlockHash(20), Logs: []store.RawLog{
			it.Executed(t, v, 1, op, tokenA, tokenB, 40, it.At{Block: 14, Time: 1030, Index: 0, Tx: tx(3)}),
			it.OwnerCallExecuted(t, v, target, 0, [4]byte{0xa9, 0x05, 0x9c, 0xbb}, it.At{Block: 15, Time: 1040, Tx: tx(4)}),
			it.GrantRevoked(v, 1, it.At{Block: 16, Time: 1050, Tx: tx(5)}),
			it.OwnershipTransferred(v, it.Owner, owner2, it.At{Block: 17, Time: 1060, Tx: tx(6)}),
		}},
	}
}

func TestChainEventsAndReplay(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir)
	for _, b := range chainHistory(t) {
		if err := s.CommitChain(b, false); err != nil {
			t.Fatal(err)
		}
	}
	// An empty range after the last batch only moves the in-memory cursor.
	if err := s.CommitChain(store.ChainBatch{From: 21, To: 30, ToHash: it.BlockHash(30)}, false); err != nil {
		t.Fatal(err)
	}
	check := func(s *store.Store, wantCursor uint64) {
		t.Helper()
		if c, ok := s.Cursor(); !ok || c.Block != wantCursor {
			t.Fatalf("cursor %v %v, want %d", c, ok, wantCursor)
		}
		if vs, total, _ := s.VaultsByOwner(owner2, store.OwnerPage{Limit: 10}); total != 1 || vs[0].Address != it.VectorVault || vs[0].Creator != it.Owner {
			t.Fatalf("vaults by new owner: %+v", vs)
		}
		if _, total, _ := s.VaultsByOwner(it.Owner, store.OwnerPage{Limit: 10}); total != 0 {
			t.Fatal("previous owner still lists the vault")
		}
		toks, total, _ := s.Tokens(it.VectorVault, store.Page{Limit: 10})
		if total != 2 || !toks[0].Allowed || toks[0].MaxSpreadBps != 100 || toks[0].Feed != feed {
			t.Fatalf("tokens: %+v", toks)
		}
		g, ok := s.Grant(it.VectorVault, "1")
		if !ok || g.Operator != it.DevAddress(t, 1) || g.MaxExecutionsPerWindow != 4 || g.WindowSeconds != 21600 ||
			!g.Revoked || g.RevokedAt != 1050 || g.RevokedBlock != 16 || g.Spent != "40" || g.Executions != 1 {
			t.Fatalf("grant: %+v", g)
		}
		ex, total, _ := s.Executions(it.VectorVault, "1", store.Page{Limit: 10})
		if total != 1 || ex[0].AmountIn != "40" || ex[0].TxHash != tx(3) || ex[0].BlockTime != 1030 {
			t.Fatalf("executions: %+v", ex)
		}
		calls, total, _ := s.OwnerCalls(it.VectorVault, store.Page{Limit: 10})
		if total != 1 || calls[0].Selector != "0xa9059cbb" || calls[0].Target != target {
			t.Fatalf("owner calls: %+v", calls)
		}
	}
	check(s, 30)
	s.Close()
	// After a restart the cursor is the last persisted batch; the follower re-reads the empty blocks.
	s = open(t, dir)
	defer s.Close()
	check(s, 20)
	if err := s.CommitChain(store.ChainBatch{From: 21, To: 22, ToHash: it.BlockHash(22)}, true); err != nil {
		t.Fatal(err)
	}
}

func TestVaultEventsFromOtherAddressesAreIgnored(t *testing.T) {
	s := open(t, t.TempDir())
	defer s.Close()
	other := common.HexToAddress("0x00000000000000000000000000000000000000dd")
	err := s.CommitChain(store.ChainBatch{From: 10, To: 11, Logs: []store.RawLog{
		// Not from the factory: an impostor VaultCreated.
		it.VaultCreated(other, it.Owner, other, it.At{Block: 10}),
		it.GrantCreated(t, other, 1, it.DevAddress(t, 1), tokenA, tokenB, it.At{Block: 11}),
	}}, false)
	if err != nil {
		t.Fatal(err)
	}
	if s.HasVault(other) || len(s.VaultAddresses()) != 0 {
		t.Fatal("indexed a vault the factory did not create")
	}
}

func TestChainBatchMustBeContiguousAndOrdered(t *testing.T) {
	s := open(t, t.TempDir())
	defer s.Close()
	if err := s.CommitChain(store.ChainBatch{From: 11, To: 12}, false); err == nil {
		t.Fatal("accepted a batch that skips the start block")
	}
	if err := s.CommitChain(store.ChainBatch{From: 10, To: 12, Logs: []store.RawLog{
		it.GrantRevoked(it.VectorVault, 1, it.At{Block: 12, Index: 1}),
		it.GrantRevoked(it.VectorVault, 1, it.At{Block: 12, Index: 0}),
	}}, false); err == nil {
		t.Fatal("accepted logs out of chain order")
	}
	if err := s.CommitChain(store.ChainBatch{From: 10, To: 12, Logs: []store.RawLog{
		it.GrantRevoked(it.VectorVault, 1, it.At{Block: 13}),
	}}, false); err == nil {
		t.Fatal("accepted a log outside the range")
	}
}

func bigOne() *big.Int { return big.NewInt(1) }

func authRecord(t *testing.T, nonce uint64, reporter common.Address) store.AuthorizationRecord {
	t.Helper()
	a := report.Authorization{
		Vault: it.VectorVault, GrantID: bigOne(), Operator: it.DevAddress(t, 1), Reporter: reporter,
		Nonce: nonce, ExpiresAt: 1801353600,
	}
	req, err := report.SignAuthorization(it.VectorChainID, a, it.DevKey(t, 1))
	if err != nil {
		t.Fatal(err)
	}
	return store.AuthorizationRecord{ChainID: req.ChainID, Authorization: req.Authorization, Signature: req.Signature, ReceivedAt: 1}
}

func TestAuthorizationsAreDurable(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir)
	accept := func(*store.Authorization) error { return nil }
	rec := authRecord(t, 3, it.DevAddress(t, 2))
	if err := s.CommitAuthorization(rec, accept); err != nil {
		t.Fatal(err)
	}
	if err := s.CommitAuthorization(rec, accept); !errors.Is(err, store.ErrDuplicate) {
		t.Fatalf("resubmission: %v, want ErrDuplicate", err)
	}
	s.Close()

	s = open(t, dir)
	defer s.Close()
	var seen *store.Authorization
	err := s.CommitAuthorization(authRecord(t, 2, it.DevAddress(t, 3)), func(cur *store.Authorization) error {
		seen = cur
		return errors.New("refused")
	})
	if err == nil || seen == nil || seen.Parsed.Nonce != 3 || seen.Record.Signature != rec.Signature {
		t.Fatalf("after restart the check saw %+v (err %v), want the stored nonce 3", seen, err)
	}
}

func TestTornFinalLineIsDropped(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir)
	if err := s.CommitAuthorization(authRecord(t, 1, it.DevAddress(t, 2)), func(*store.Authorization) error { return nil }); err != nil {
		t.Fatal(err)
	}
	s.Close()
	path := filepath.Join(dir, store.FileName)
	before, _ := os.ReadFile(path)
	f, _ := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o600)
	f.WriteString(`0badc0de {"t":"authori`)
	f.Close()

	s = open(t, dir)
	s.Close()
	after, _ := os.ReadFile(path)
	if string(after) != string(before) {
		t.Fatal("torn final line was not truncated")
	}
}

func TestCorruptionAndMismatchedMetaRefuseToOpen(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir)
	for i := uint64(1); i <= 2; i++ {
		if err := s.CommitAuthorization(authRecord(t, i, it.DevAddress(t, 2)), func(*store.Authorization) error { return nil }); err != nil {
			t.Fatal(err)
		}
	}
	s.Close()

	if _, err := store.Open(dir, store.Meta{ChainID: 1, Factory: it.Factory, StartBlock: 10}, nil); err == nil {
		t.Fatal("opened a data directory written for another chain")
	}

	path := filepath.Join(dir, store.FileName)
	b, _ := os.ReadFile(path)
	lines := strings.SplitAfter(string(b), "\n")
	lines[1] = strings.Replace(lines[1], `"nonce":"1"`, `"nonce":"9"`, 1)
	os.WriteFile(path, []byte(strings.Join(lines, "")), 0o600)
	if _, err := store.Open(dir, meta(), nil); err == nil || !strings.Contains(err.Error(), "corrupt") {
		t.Fatalf("opened a store with a corrupt middle line: %v", err)
	}
}

func TestSecondOpenIsLocked(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir)
	defer s.Close()
	if _, err := store.Open(dir, meta(), nil); err == nil {
		t.Fatal("two stores opened the same directory")
	}
}

func TestReportRecordShape(t *testing.T) {
	// The stored record serializes to the report-record.v1 member names.
	b, err := json.Marshal(store.ReportRecord{SchemaVersion: "1"})
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	json.Unmarshal(b, &m)
	for _, k := range []string{"schemaVersion", "chainId", "report", "signature", "payloadBase64", "authorization", "receivedAt"} {
		if _, ok := m[k]; !ok {
			t.Errorf("missing %s", k)
		}
	}
	if len(m) != 7 {
		t.Errorf("unexpected members: %v", m)
	}
}

func TestTokenWeakeningPermanentlyInvalidatesOnlyOlderGrantsThatUseIt(t *testing.T) {
	v := it.VectorVault
	op := it.DevAddress(t, 1)
	dir := t.TempDir()
	s := open(t, dir)
	first := chainHistory(t)[0]
	if err := s.CommitChain(first, false); err != nil {
		t.Fatal(err)
	}
	cancel := tx(55)
	if err := s.CommitChain(store.ChainBatch{From: 13, To: 15, ToHash: it.BlockHash(15), Logs: []store.RawLog{
		it.GrantCreated(t, v, 2, op, tokenB, target, it.At{Block: 13, Time: 1015, Tx: tx(54)}),
		it.TokenProtectionWeakened(t, v, tokenA, big.NewInt(3), it.At{Block: 14, Time: 1020, Tx: cancel}),
		it.TokenProtectionWeakened(t, v, tokenA, big.NewInt(3), it.At{Block: 14, Time: 1020, Index: 1, Tx: cancel}),
		it.GrantCreated(t, v, 3, op, tokenA, tokenB, it.At{Block: 14, Time: 1020, Index: 2, Tx: cancel}),
		it.TokenSet(t, v, tokenA, feed, it.At{Block: 15, Time: 1030, Tx: tx(56)}),
	}}, false); err != nil {
		t.Fatal(err)
	}
	check := func(snapshot *store.Store) {
		t.Helper()
		g, ok := snapshot.Grant(v, "1")
		if !ok || !g.Revoked || !g.Invalidated || g.RevokedAt != 1020 || g.RevokedTx == nil || *g.RevokedTx != cancel {
			t.Fatalf("expected permanent invalidation: %+v", g)
		}
		for _, id := range []string{"2", "3"} {
			if grant, ok := snapshot.Grant(v, id); !ok || grant.Revoked || grant.Invalidated {
				t.Fatalf("grant %s outside cutoff/token scope: %+v", id, grant)
			}
		}
		page, ok, err := snapshot.Activity(v, "", 10)
		if !ok || err != nil {
			t.Fatalf("activity: %v %v", ok, err)
		}
		var count int
		for _, item := range page.Items {
			if row, ok := item.(*store.ActivityInvalidation); ok {
				count++
				if row.GrantCount != 1 || len(row.Grants) != 1 || row.Grants[0] != "1" {
					t.Fatalf("invalidation row: %+v", row)
				}
			}
		}
		if count != 1 {
			t.Fatalf("expected one invalidation row for the hire transaction, got %d", count)
		}
	}
	check(s)
	s.Close()
	s = open(t, dir)
	defer s.Close()
	check(s)
}

func TestTokenProtectionCutoffUsesFullEventUint256(t *testing.T) {
	maxUint256 := new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), 256), big.NewInt(1))
	for _, tc := range []struct {
		name   string
		cutoff *big.Int
		final  bool
	}{
		{"zero invalidates nothing", big.NewInt(0), false},
		{"one leaves grant one valid", big.NewInt(1), false},
		{"largest cutoff emitted by this vault", new(big.Int).SetUint64(uint64(^uint32(0))), true},
		{"first cutoff above uint32", new(big.Int).Lsh(big.NewInt(1), 32), true},
		{"largest ABI cutoff", maxUint256, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := open(t, t.TempDir())
			defer s.Close()
			if err := s.CommitChain(chainHistory(t)[0], false); err != nil {
				t.Fatal(err)
			}
			v := it.VectorVault
			at := it.At{Block: 13, Time: 1020, Tx: tx(57)}
			if err := s.CommitChain(store.ChainBatch{From: 13, To: 13, ToHash: it.BlockHash(13), Logs: []store.RawLog{
				it.TokenProtectionWeakened(t, v, tokenA, tc.cutoff, at),
				it.GrantCreated(t, v, 2, it.DevAddress(t, 1), tokenB, target,
					it.At{Block: 13, Time: 1020, Index: 1, Tx: at.Tx}),
			}}, false); err != nil {
				t.Fatal(err)
			}
			g, found := s.Grant(v, "1")
			if !found || g.Invalidated != tc.final {
				t.Fatalf("grant 1 at cutoff %s: %+v", tc.cutoff, g)
			}
			page, _, err := s.Activity(v, "", 10)
			if err != nil {
				t.Fatal(err)
			}
			for _, item := range page.Items {
				if hire, ok := item.(*store.ActivityHire); ok && hire.Block == 13 && len(hire.Raw) > 0 &&
					hire.Raw[0].Event == "TokenProtectionWeakened" && hire.Raw[0].Args["firstValidGrantId"] == tc.cutoff.String() {
					return
				}
			}
			t.Fatal("the validly encoded cutoff event was dropped")
		})
	}
}
