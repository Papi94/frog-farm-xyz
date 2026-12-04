package api_test

import (
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/costbasis"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/api"
	it "github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
)

// fillsServer indexes the vector vault with grants 1 (block 2), 2 (block 3), and 4 (block 3) and another vault with
// a grant 1. Grants 1 and 2 have interleaved fills with amounts above 2^64; grant 4 and the other vault have fills a
// request for 1 and 2 must exclude.
func fillsServer(t *testing.T) http.Handler {
	t.Helper()
	st, err := store.Open(t.TempDir(), store.Meta{ChainID: it.VectorChainID, Factory: it.Factory, StartBlock: 1}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	op := it.DevAddress(t, 1)
	v, other := it.VectorVault, common.HexToAddress("0x00000000000000000000000000000000000000dd")
	a, b := common.Address{0xa1}, common.Address{0xb2}
	big1 := new(big.Int).Lsh(big.NewInt(1), 100) // 2^100
	if err := st.CommitChain(store.ChainBatch{From: 1, To: 9, ToHash: it.BlockHash(9), Logs: []store.RawLog{
		it.VaultCreated(it.Factory, it.Owner, v, it.At{Block: 1, Index: 0}),
		it.VaultCreated(it.Factory, it.Owner, other, it.At{Block: 1, Index: 1}),
		it.GrantCreated(t, v, 1, op, a, b, it.At{Block: 2, Index: 0}),
		it.GrantCreated(t, other, 1, op, a, b, it.At{Block: 2, Index: 1}),
		it.GrantCreated(t, v, 2, op, b, a, it.At{Block: 3, Index: 0}),
		it.GrantCreated(t, v, 4, op, a, b, it.At{Block: 3, Index: 1}),
		it.ExecutedFill(t, v, 1, op, a, b, big1, big.NewInt(3), it.At{Block: 5, Time: 50, Index: 0, Tx: common.Hash{0x51}}),
		it.ExecutedFill(t, v, 4, op, a, b, big.NewInt(9), big.NewInt(9), it.At{Block: 5, Time: 50, Index: 1, Tx: common.Hash{0x52}}),
		it.ExecutedFill(t, v, 2, op, b, a, big.NewInt(8), big1, it.At{Block: 6, Time: 60, Index: 0, Tx: common.Hash{0x61}}),
		it.ExecutedFill(t, other, 1, op, a, b, big.NewInt(7), big.NewInt(7), it.At{Block: 6, Time: 60, Index: 1, Tx: common.Hash{0x62}}),
		it.ExecutedFill(t, v, 1, op, a, b, big1, big.NewInt(4), it.At{Block: 7, Time: 70, Index: 2, Tx: common.Hash{0x71}}),
	}}, true); err != nil {
		t.Fatal(err)
	}
	h, err := api.New(st, []string{origin})
	if err != nil {
		t.Fatal(err)
	}
	return h
}

func getFills(t *testing.T, h http.Handler, path string) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
	return rec
}

func TestFills(t *testing.T) {
	h := fillsServer(t)
	rec := getFills(t, h, vaultPath+"/fills?grants=3,2,1")
	if rec.Code != http.StatusOK {
		t.Fatalf("HTTP %d %s", rec.Code, rec.Body)
	}
	var got costbasis.Ledger
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	two100 := new(big.Int).Lsh(big.NewInt(1), 100)
	twice := new(big.Int).Lsh(big.NewInt(1), 101).String()
	a, b := common.Address{0xa1}, common.Address{0xb2}
	want := costbasis.Ledger{
		Vault: it.VectorVault, Grants: []string{"1", "2", "3"}, IndexedBlock: 9, FromBlock: 2, Count: 3, LastBlock: 7,
		Fingerprint: costbasis.Fingerprint([]common.Hash{{0x51}, {0x61}, {0x71}}),
		ByGrant: []costbasis.GrantTotals{
			{GrantID: "1", Count: 2, AmountIn: twice, AmountOut: "7"},
			{GrantID: "2", Count: 1, AmountIn: "8", AmountOut: two100.String()},
			{GrantID: "3", Count: 0, AmountIn: "0", AmountOut: "0"},
		},
		Fills: []costbasis.LedgerFill{
			{GrantID: "1", TokenIn: a, TokenOut: b, AmountIn: two100.String(), AmountOut: "3", Block: 5, BlockTime: 50, TxHash: common.Hash{0x51}, LogIndex: 0},
			{GrantID: "2", TokenIn: b, TokenOut: a, AmountIn: "8", AmountOut: two100.String(), Block: 6, BlockTime: 60, TxHash: common.Hash{0x61}, LogIndex: 0},
			{GrantID: "1", TokenIn: a, TokenOut: b, AmountIn: two100.String(), AmountOut: "4", Block: 7, BlockTime: 70, TxHash: common.Hash{0x71}, LogIndex: 2},
		},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("ledger:\n got %+v\nwant %+v", got, want)
	}

	// FromBlock is the lowest creation block among the known requested grants; unknown grants alone give 0, with empty
	// lists rather than null.
	var only2 costbasis.Ledger
	json.Unmarshal(getFills(t, h, vaultPath+"/fills?grants=2").Body.Bytes(), &only2)
	if only2.FromBlock != 3 || only2.Count != 1 || only2.Fingerprint != costbasis.Fingerprint([]common.Hash{{0x61}}) {
		t.Fatalf("grant 2: %+v", only2)
	}
	rec = getFills(t, h, vaultPath+"/fills?grants=0")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"fills":[]`) ||
		!strings.Contains(rec.Body.String(), `"fromBlock":0`) || !strings.Contains(rec.Body.String(), `"count":0`) ||
		!strings.Contains(rec.Body.String(), `"fingerprint":"0x0000000000000000000000000000000000000000000000000000000000000000"`) {
		t.Fatalf("grant 0: HTTP %d %s", rec.Code, rec.Body)
	}
}

func TestFillsBadRequests(t *testing.T) {
	h := fillsServer(t)
	many := make([]string, api.MaxFillGrants+1)
	for i := range many {
		many[i] = strconv.Itoa(i + 1)
	}
	maxU256 := new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), 256), big.NewInt(1))
	overU256 := new(big.Int).Add(maxU256, big.NewInt(1))
	for _, q := range []string{
		"",
		"?grants=",
		"?grants=abc",
		"?grants=1,x",
		"?grants=01",
		"?grants=00",
		"?grants=-1",
		"?grants=+1",
		"?grants=1,",
		"?grants=,1",
		"?grants=1%20",
		"?grants=1,2,1",
		"?grants=1&grants=2",
		"?grants=" + strings.Join(many, ","),
		"?grants=" + overU256.String(),
	} {
		rec := getFills(t, h, vaultPath+"/fills"+q)
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), `"bad-grants"`) {
			t.Errorf("%q: HTTP %d %s, want 400 bad-grants", q, rec.Code, rec.Body)
		}
	}
	for _, q := range []string{
		"?grants=" + strings.Join(many[:api.MaxFillGrants], ","),
		"?grants=" + maxU256.String(),
	} {
		if rec := getFills(t, h, vaultPath+"/fills"+q); rec.Code != http.StatusOK {
			t.Errorf("%q: HTTP %d %s, want 200", q, rec.Code, rec.Body)
		}
	}
	rec := getFills(t, h, "/v1/vaults/0x00000000000000000000000000000000000000ee/fills?grants=1")
	if rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), `"unknown-vault"`) {
		t.Fatalf("unknown vault: HTTP %d %s", rec.Code, rec.Body)
	}
	rec = getFills(t, h, "/v1/vaults/0x123/fills?grants=1")
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), `"bad-address"`) {
		t.Fatalf("bad address: HTTP %d %s", rec.Code, rec.Body)
	}
}

// fills=none answers the totals alone, and offset and limit page the list; the totals always cover every fill.
func TestFillsTotalsOnlyAndPages(t *testing.T) {
	h := fillsServer(t)
	decode := func(path string) costbasis.Ledger {
		t.Helper()
		rec := getFills(t, h, path)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: HTTP %d %s", path, rec.Code, rec.Body)
		}
		var l costbasis.Ledger
		if err := json.Unmarshal(rec.Body.Bytes(), &l); err != nil {
			t.Fatal(err)
		}
		return l
	}
	full := decode(vaultPath + "/fills?grants=1,2,3")
	none := decode(vaultPath + "/fills?grants=1,2,3&fills=none")
	if len(none.Fills) != 0 || none.NextOffset != nil || none.Count != full.Count || none.Fingerprint != full.Fingerprint ||
		!reflect.DeepEqual(none.ByGrant, full.ByGrant) {
		t.Fatalf("totals only = %+v", none)
	}
	p1 := decode(vaultPath + "/fills?grants=1,2,3&limit=2")
	if len(p1.Fills) != 2 || p1.NextOffset == nil || *p1.NextOffset != 2 || p1.Count != 3 || p1.Fingerprint != full.Fingerprint {
		t.Fatalf("page 1 = %+v", p1)
	}
	p2 := decode(vaultPath + "/fills?grants=1,2,3&limit=2&offset=2")
	if len(p2.Fills) != 1 || p2.NextOffset != nil || p2.Fills[0] != full.Fills[2] {
		t.Fatalf("page 2 = %+v", p2)
	}
	for _, q := range []string{"&fills=all", "&fills=none&fills=none", "&fills=none&limit=2", "&limit=0", "&offset=-1"} {
		if rec := getFills(t, h, vaultPath+"/fills?grants=1"+q); rec.Code != http.StatusBadRequest {
			t.Errorf("%s: HTTP %d", q, rec.Code)
		}
	}
}
