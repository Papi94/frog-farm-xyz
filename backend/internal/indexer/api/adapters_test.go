package api_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/api"
	it "github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
)

func validates(t *testing.T, schema *jsonschema.Schema, body []byte) {
	t.Helper()
	inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if err := schema.Validate(inst); err != nil {
		t.Fatalf("does not validate: %v\n%s", err, body)
	}
}

// TestAdaptersRoute: GET /v1/vaults/{v}/adapters and an adapter.enable proposal both validate against their schemas
// in every watch status, and the ETag follows the watch.
func TestAdaptersRoute(t *testing.T) {
	dir := t.TempDir()
	meta := store.Meta{ChainID: fixtureChain, Factory: it.Factory, StartBlock: fixtureStart}
	st, err := store.Open(dir, meta, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	op := it.DevAddress(t, 3)
	adapter := common.HexToAddress("0xada0000000000000000000000000000000000001")
	logs := []store.RawLog{it.VaultCreated(it.Factory, byoOwner, byoVault, fixtureAt(fixtureStart, 0))}
	logs = append(logs, it.GrantCreatedSpec(t, byoVault, 7, op, it.DefaultGrantSpec(fixtureT+30*86400), fixtureAt(fixtureStart, 1))...)
	if err := st.CommitChain(store.ChainBatch{From: fixtureStart, To: fixtureStart, ToHash: it.BlockHash(fixtureStart), Logs: logs}, true); err != nil {
		t.Fatal(err)
	}
	spec := it.AdapterSpec(fixtureChain, byoVault, adapter, it.AdapterRuntime)
	req := it.SignProposal(t, fixtureChain, it.ProposalSpec{Vault: byoVault, Operator: op, Nonce: 1, IssuedAt: fixtureT,
		ExpiresAt: fixtureT + 86400, BasedOnBlock: fixtureStart, Payload: it.AdapterPayload(t, spec)}, 3, 3, 7)
	if err := st.CommitProposal(store.ProposalRecord{Request: req, ReceivedAt: int64(fixtureT + 5)},
		store.ProposalLimits{OpenPerAgent: 5, OpenPerVault: 20, DailyPerAgent: 30}); err != nil {
		t.Fatal(err)
	}
	h, err := api.New(st, nil)
	if err != nil {
		t.Fatal(err)
	}
	h.SetClock(func() time.Time { return time.Unix(int64(fixtureNow), 0) })
	adapters := compileByID(t, "indexer/adapters.v1.schema.json")
	proposals := compileByID(t, "indexer/proposals.v1.schema.json")
	adaptersPath := "/v1/vaults/" + byoVault.Hex() + "/adapters"
	proposalsPath := "/v1/vaults/" + byoVault.Hex() + "/proposals"

	get := func(path string) ([]byte, string) {
		t.Helper()
		rec := serve(h, path)
		if rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "no-cache" {
			t.Fatalf("GET %s: HTTP %d %s", path, rec.Code, rec.Body)
		}
		return rec.Body.Bytes(), rec.Header().Get("ETag")
	}
	status := func(body []byte) []string {
		var page struct {
			Items []struct {
				Status       string `json:"status"`
				AdapterWatch *struct {
					Status string `json:"status"`
				} `json:"adapterWatch"`
			} `json:"items"`
		}
		if err := json.Unmarshal(body, &page); err != nil {
			t.Fatal(err)
		}
		var out []string
		for _, i := range page.Items {
			if i.AdapterWatch != nil {
				out = append(out, i.AdapterWatch.Status)
			} else {
				out = append(out, i.Status)
			}
		}
		return out
	}

	body, _ := get(adaptersPath)
	validates(t, adapters, body)
	if s := status(body); len(s) != 0 {
		t.Fatalf("adapters before any enable: %v", s)
	}
	body, _ = get(proposalsPath)
	validates(t, proposals, body)
	if s := status(body); len(s) != 1 || s[0] != store.AdapterUnchecked {
		t.Fatalf("proposal watch %v", s)
	}

	// The owner enables it: the proposal is executed and the adapter is listed, unchecked until recorded and read.
	enable := uint64(fixtureStart + 10)
	if err := st.CommitChain(store.ChainBatch{From: fixtureStart + 1, To: enable, ToHash: it.BlockHash(enable),
		Logs: []store.RawLog{it.AdapterSet(t, byoVault, adapter, true, fixtureAt(enable, 0))}}, true); err != nil {
		t.Fatal(err)
	}
	body, etag := get(adaptersPath)
	validates(t, adapters, body)
	if s := status(body); len(s) != 1 || s[0] != store.AdapterUnchecked {
		t.Fatalf("after enable %v", s)
	}
	if _, err := st.CommitAdapterCode([]store.AdapterCode{{Vault: byoVault, Adapter: adapter, EnabledBlock: enable,
		Codehash: spec.Codehash, Block: enable}}); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		code []byte
		want string
	}{{it.AdapterRuntime, store.AdapterOK}, {[]byte{0x00}, store.AdapterChanged}} {
		if _, err := st.ObserveAdapterCode(adapter, crypto.Keccak256Hash(c.code), int64(fixtureNow), st.AdapterGeneration(adapter)); err != nil {
			t.Fatal(err)
		}
		var next string
		body, next = get(adaptersPath)
		validates(t, adapters, body)
		if s := status(body); len(s) != 1 || s[0] != c.want {
			t.Fatalf("adapters %v, want %s", s, c.want)
		}
		if next == etag {
			t.Fatal("the ETag did not change with the watch")
		}
		etag = next
		pb, _ := get(proposalsPath + "?status=all")
		validates(t, proposals, pb)
		if s := status(pb); len(s) != 1 || s[0] != c.want {
			t.Fatalf("proposal watch %v, want %s", s, c.want)
		}
	}
	if nm := serve(h, adaptersPath, "If-None-Match", etag); nm.Code != http.StatusNotModified {
		t.Fatalf("If-None-Match: HTTP %d", nm.Code)
	}
	var page store.ProposalPage
	pb, _ := get(proposalsPath + "?status=all")
	json.Unmarshal(pb, &page)
	if page.Items[0].Status != store.ProposalExecuted || page.Items[0].Executed.Block != enable {
		t.Fatalf("proposal %+v", page.Items[0])
	}
	if rec := serve(h, "/v1/vaults/0x0000000000000000000000000000000000001234/adapters"); rec.Code != http.StatusNotFound {
		t.Fatalf("unknown vault: HTTP %d", rec.Code)
	}

	// After a restart the in-memory reads are gone, but the latched change is served with the read that latched it,
	// and both bodies still validate.
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	if st, err = store.Open(dir, meta, nil); err != nil {
		t.Fatal(err)
	}
	if h, err = api.New(st, nil); err != nil {
		t.Fatal(err)
	}
	h.SetClock(func() time.Time { return time.Unix(int64(fixtureNow), 0) })
	body, _ = get(adaptersPath)
	validates(t, adapters, body)
	var ap store.AdaptersPage
	_ = json.Unmarshal(body, &ap)
	if len(ap.Items) != 1 || ap.Items[0].Status != store.AdapterChanged || ap.Items[0].ObservedCodehash == nil ||
		*ap.Items[0].ObservedCodehash != crypto.Keccak256Hash([]byte{0x00}) || ap.Items[0].CheckedAt == nil {
		t.Fatalf("adapters after restart: %s", body)
	}
	pb, _ = get(proposalsPath + "?status=all")
	validates(t, proposals, pb)
	if s := status(pb); len(s) != 1 || s[0] != store.AdapterChanged {
		t.Fatalf("proposal watch after restart %v", s)
	}
}
