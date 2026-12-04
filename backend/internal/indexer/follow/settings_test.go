package follow_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/api"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/follow"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

var adapter = common.HexToAddress("0x00000000000000000000000000000000000ada97")

// trench returns a canonical Trench Digger document for the fake chain (31337) buying tokenB with tokenA.
func trench(t *testing.T, buySize string) []byte {
	t.Helper()
	doc := `{"schemaVersion":"1","farmhand":"trench-digger","rulebook":"trench-digger-1.0.0","chainId":31337,` +
		`"stable":"` + strings.ToLower(tokenA.Hex()) + `","assets":["` + strings.ToLower(tokenB.Hex()) + `"],` +
		`"triggers":[{"kind":"drop24hPct","pct":5}],"buySize":"` + buySize + `","cooldownHours":6,"maxBuysPerDay":4,` +
		`"priceSource":"coinbase","maxSourceGapPct":2}`
	c, err := settings.Canonical([]byte(doc))
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func settingsCall(t *testing.T, suffix []byte) []byte {
	t.Helper()
	inner, err := vault.ABI.Pack("setAdapter", adapter, true)
	if err != nil {
		t.Fatal(err)
	}
	call, err := vault.ABI.Pack("multicall", [][]byte{inner})
	if err != nil {
		t.Fatal(err)
	}
	return append(call, suffix...)
}

func suffixOf(t *testing.T, canonical []byte) []byte {
	t.Helper()
	s, err := settings.EncodeSuffix(canonical)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func txHash(n int) common.Hash { return crypto.Keccak256Hash([]byte{byte(n)}) }

// TestFollowerIndexesSettings runs owner transactions with settings suffixes through the fake chain, the follower,
// the store (including a replay), and the read API.
func TestFollowerIndexesSettings(t *testing.T) {
	rpc := newFakeRPC(40)
	v, owner, op := indexertest.VectorVault, indexertest.Owner, indexertest.DevAddress(t, 1)
	other := common.HexToAddress("0x00000000000000000000000000000000000000cc")
	rpc.add(indexertest.VaultCreated(indexertest.Factory, owner, v, indexertest.At{Block: 4}))
	// Block 5: both tokens whitelisted with an oracle feed, the default spread, and the default feed age.
	rpc.add(indexertest.TokenSet(t, v, tokenA, common.Address{0xfe, 1}, indexertest.At{Block: 5, Index: 0}))
	rpc.add(indexertest.TokenSet(t, v, tokenB, common.Address{0xfe, 2}, indexertest.At{Block: 5, Index: 1}))

	// Block 6: the hire. Buy grant tokenA -> tokenB with a 100 raw-unit cap, 4 per 6 hours, plus the settings.
	hire := txHash(1)
	rpc.add(indexertest.AdapterSet(t, v, adapter, true, indexertest.At{Block: 6, Index: 0, Tx: hire}))
	rpc.add(indexertest.GrantCreated(t, v, 1, op, tokenA, tokenB, indexertest.At{Block: 6, Index: 1, Tx: hire}))
	rpc.add(indexertest.GrantRateLimitSet(t, v, 1, 4, 21600, indexertest.At{Block: 6, Index: 2, Tx: hire}))
	first := trench(t, "10")
	rpc.txs[hire] = settings.Tx{Hash: hire, From: owner, To: &v, Status: 1, Block: 6, Input: settingsCall(t, suffixOf(t, first))}

	// Block 8: an update whose suffix is not canonical: recorded as invalid, the hire stays current.
	bad := txHash(2)
	rpc.add(indexertest.AdapterSet(t, v, adapter, true, indexertest.At{Block: 8, Tx: bad}))
	nonCanonical := append([]byte("FFS1\x00\x00\x00\x09"), []byte(`{"a": 1 }`)...)
	rpc.txs[bad] = settings.Tx{Hash: bad, From: owner, To: &v, Status: 1, Block: 8, Input: settingsCall(t, nonCanonical)}

	// Block 9: an owner transaction without settings, which is not a settings record.
	plain := txHash(3)
	rpc.add(indexertest.AdapterSet(t, v, adapter, true, indexertest.At{Block: 9, Tx: plain}))
	rpc.txs[plain] = settings.Tx{Hash: plain, From: owner, To: &v, Status: 1, Block: 9, Input: settingsCall(t, nil)}

	// Block 10: settings asking for an asset with no buy grant: invalid by a rule.
	noGrant := txHash(4)
	rpc.add(indexertest.AdapterSet(t, v, adapter, true, indexertest.At{Block: 10, Tx: noGrant}))
	swapped := bytes.Replace(first, []byte(strings.ToLower(tokenB.Hex())), []byte(strings.ToLower(other.Hex())), 1)
	rpc.txs[noGrant] = settings.Tx{Hash: noGrant, From: owner, To: &v, Status: 1, Block: 10, Input: settingsCall(t, suffixOf(t, swapped))}

	// Block 11: a valid update sent from an address that is not the owner (impossible on FrogVault, but the
	// indexer must not trust the event alone).
	notOwner := txHash(5)
	rpc.add(indexertest.AdapterSet(t, v, adapter, true, indexertest.At{Block: 11, Tx: notOwner}))
	rpc.txs[notOwner] = settings.Tx{Hash: notOwner, From: other, To: &v, Status: 1, Block: 11, Input: settingsCall(t, suffixOf(t, trench(t, "11")))}

	// Block 12: a relayed transaction to another contract with the magic in its calldata: wrong-target.
	relayed := txHash(6)
	rpc.add(indexertest.AdapterSet(t, v, adapter, true, indexertest.At{Block: 12, Tx: relayed}))
	rpc.txs[relayed] = settings.Tx{Hash: relayed, From: owner, To: &other, Status: 1, Block: 12,
		Input: append([]byte{1, 2, 3, 4}, suffixOf(t, trench(t, "12"))...)}

	// Block 14: a valid settings-only update. It becomes current.
	update := txHash(7)
	rpc.add(indexertest.AdapterSet(t, v, adapter, true, indexertest.At{Block: 14, Tx: update}))
	second := trench(t, "20")
	rpc.txs[update] = settings.Tx{Hash: update, From: owner, To: &v, Status: 1, Block: 14, Input: settingsCall(t, suffixOf(t, second))}

	dir := t.TempDir()
	st := openStore(t, dir)
	f, err := follow.New(rpc, st, cfg(), nil)
	if err != nil {
		t.Fatal(err)
	}
	drain(t, f)

	check := func(vs settings.VaultSettings) {
		t.Helper()
		type row struct {
			tx           common.Hash
			status, code string
		}
		want := []row{
			{hire, settings.StatusValid, ""},
			{bad, settings.StatusInvalid, settings.CodeNotCanonical},
			{noGrant, settings.StatusInvalid, settings.CodeBuyNotGranted},
			{notOwner, settings.StatusInvalid, settings.CodeNotOwner},
			{relayed, settings.StatusInvalid, settings.CodeWrongTarget},
			{update, settings.StatusValid, ""},
		}
		if len(vs.History) != len(want) {
			t.Fatalf("history has %d records, want %d: %+v", len(vs.History), len(want), vs.History)
		}
		for i, w := range want {
			r := vs.History[i]
			if r.Index != i {
				t.Errorf("record %d has index %d", i, r.Index)
			}
			if r.TxHash != w.tx || r.Status != w.status || r.Error != w.code {
				t.Errorf("record %d: %s %s %s, want %s %s %s", i, r.TxHash, r.Status, r.Error, w.tx, w.status, w.code)
			}
		}
		cur, ok := vs.Current[settings.FarmhandTrenchDigger]
		if !ok || cur.TxHash != update || cur.SettingsJSON != string(second) || *cur.SettingsHash != settings.Hash(second) ||
			cur.Block != 14 || cur.From != owner {
			t.Errorf("current = %+v", cur)
		}
		if h := vs.History[0]; h.SettingsJSON != string(first) || h.BlockTime != 1006 || h.Farmhand != "trench-digger" {
			t.Errorf("hire record = %+v", h)
		}
		if vs.ChainID != 31337 || vs.Vault != v {
			t.Errorf("header = %d %s", vs.ChainID, vs.Vault)
		}
	}
	vs, ok := st.Settings(v, store.Page{Limit: 200})
	if !ok {
		t.Fatal("vault not indexed")
	}
	check(vs)

	// The read API serves the same thing, and a runner's client reads it back.
	h, err := api.New(st, nil)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(h)
	defer srv.Close()
	got, err := settings.IndexerClient{BaseURL: srv.URL}.VaultSettings(t.Context(), v, 0, 200)
	if err != nil {
		t.Fatal(err)
	}
	check(got)
	// The history is paged; current is served on every page.
	page, err := settings.IndexerClient{BaseURL: srv.URL}.VaultSettings(t.Context(), v, 2, 2)
	if err != nil || len(page.History) != 2 || page.History[0].Index != 2 || page.HistoryTotal != 6 ||
		page.HistoryOffset != 2 || page.NextOffset == nil || *page.NextOffset != 4 || page.Current[settings.FarmhandTrenchDigger].TxHash != update {
		t.Errorf("page = %+v, %v", page, err)
	}
	last, _ := settings.IndexerClient{BaseURL: srv.URL}.VaultSettings(t.Context(), v, 4, 200)
	if len(last.History) != 2 || last.NextOffset != nil {
		t.Errorf("last page = %+v", last)
	}
	resp, err := http.Get(srv.URL + "/v1/vaults/0x00000000000000000000000000000000000000ee/settings")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Errorf("unknown vault: %d", resp.StatusCode)
	}
	var raw map[string]json.RawMessage
	resp, _ = http.Get(srv.URL + "/v1/vaults/" + v.Hex() + "/settings")
	json.NewDecoder(resp.Body).Decode(&raw)
	resp.Body.Close()
	for _, k := range []string{"chainId", "vault", "current", "history"} {
		if _, ok := raw[k]; !ok {
			t.Errorf("response has no %s", k)
		}
	}

	// A restart replays the stored facts into the same settings.
	st.Close()
	st2 := openStore(t, dir)
	defer st2.Close()
	vs2, _ := st2.Settings(v, store.Page{Limit: 200})
	check(vs2)
}

// TestFollowerRetriesWhenTransactionBlockDiffers checks that a transaction reported in another block than its logs
// (a reorg between the two reads) is not committed.
func TestFollowerRetriesWhenTransactionBlockDiffers(t *testing.T) {
	rpc := newFakeRPC(20)
	v := indexertest.VectorVault
	rpc.add(indexertest.VaultCreated(indexertest.Factory, indexertest.Owner, v, indexertest.At{Block: 4}))
	hire := txHash(1)
	rpc.add(indexertest.AdapterSet(t, v, adapter, true, indexertest.At{Block: 6, Tx: hire}))
	rpc.txs[hire] = settings.Tx{Hash: hire, From: indexertest.Owner, To: &v, Status: 1, Block: 7,
		Input: settingsCall(t, suffixOf(t, trench(t, "10")))}
	st := openStore(t, t.TempDir())
	defer st.Close()
	f, _ := follow.New(rpc, st, cfg(), nil)
	if _, err := f.Step(t.Context()); err == nil {
		t.Fatal("step committed a transaction from another block")
	}
	if _, ok := st.Cursor(); ok {
		t.Fatal("cursor advanced")
	}
}

// TestFollowerCapsStoredSuffix checks that a huge calldata tail is stored only up to one byte past the largest valid
// suffix, with the same decode result.
func TestFollowerCapsStoredSuffix(t *testing.T) {
	rpc := newFakeRPC(20)
	v := indexertest.VectorVault
	rpc.add(indexertest.VaultCreated(indexertest.Factory, indexertest.Owner, v, indexertest.At{Block: 4}))
	spam := txHash(1)
	rpc.add(indexertest.AdapterSet(t, v, adapter, true, indexertest.At{Block: 6, Tx: spam}))
	tail := append(suffixOf(t, trench(t, "10")), bytes.Repeat([]byte{0xff}, 100_000)...)
	rpc.txs[spam] = settings.Tx{Hash: spam, From: indexertest.Owner, To: &v, Status: 1, Block: 6, Input: settingsCall(t, tail)}
	dir := t.TempDir()
	st := openStore(t, dir)
	f, _ := follow.New(rpc, st, cfg(), nil)
	drain(t, f)
	vs, _ := st.Settings(v, store.Page{Limit: 200})
	if len(vs.History) != 1 || vs.History[0].Error != settings.CodeTrailingBytes {
		t.Fatalf("history = %+v", vs.History)
	}
	st.Close()
	info, err := os.Stat(filepath.Join(dir, store.FileName))
	if err != nil {
		t.Fatal(err)
	}
	if info.Size() > 3*(settings.HeaderLen+settings.MaxSettingsBytes+1) {
		t.Errorf("store is %d bytes; the tail was not capped", info.Size())
	}
}
