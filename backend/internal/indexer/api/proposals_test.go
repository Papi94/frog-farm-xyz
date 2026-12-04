package api_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/api"
	it "github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
)

// The proposals fixtures are the BYO vault of schemas/indexer/README.md on chain 296: anvil account 3 is the
// operator of grants 7 and 8, and account 2 its reporter.
var (
	byoVault = common.HexToAddress("0xb100000000000000000000000000000000000006")
	byoOwner = common.HexToAddress("0x53aa000000000000000000000000000000000005")
)

const (
	fixtureChain = 296
	fixtureStart = 43920000
	fixtureT     = uint64(1796400000)
	// fixtureNow is the read clock: two hours after the proposals were signed.
	fixtureNow = fixtureT + 7200
	// updateEnv regenerates schemas/examples/indexer/proposals.v1/valid from the handler when set to 1.
	updateEnv = "FF_UPDATE_FIXTURES"
)

func fixtureAt(block uint64, i uint) it.At {
	return it.At{Block: block, Time: fixtureT - 600 + (block-fixtureStart)*2, Index: i,
		Tx: crypto.Keccak256Hash([]byte(fmt.Sprintf("fixture-tx-%d", block)))}
}

// proposalFixture builds a store with one proposal of each status at fixtureNow:
//
//   - nonce 1, permit.revoke of grant 8 by the operator: executed by block 43920400;
//   - nonce 2, permit.grant: superseded by nonce 4;
//   - nonce 3, permit.change of grant 7 by the reporter: pending;
//   - nonce 4, permit.grant with a one-hour lifetime: expired.
func proposalFixture(t *testing.T) *api.Handler {
	t.Helper()
	st, err := store.Open(t.TempDir(), store.Meta{ChainID: fixtureChain, Factory: it.Factory, StartBlock: fixtureStart}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	op := it.DevAddress(t, 3)
	grant := it.DefaultGrantSpec(fixtureT + 30*86400)
	logs := []store.RawLog{it.VaultCreated(it.Factory, byoOwner, byoVault, fixtureAt(fixtureStart, 0))}
	logs = append(logs, it.GrantCreatedSpec(t, byoVault, 7, op, grant, fixtureAt(fixtureStart, 1))...)
	logs = append(logs, it.GrantCreatedSpec(t, byoVault, 8, op, grant, fixtureAt(fixtureStart, 3))...)
	if err := st.CommitChain(store.ChainBatch{From: fixtureStart, To: fixtureStart, ToHash: it.BlockHash(fixtureStart), Logs: logs}, true); err != nil {
		t.Fatal(err)
	}
	put := func(proposer int, nonce uint64, lifetime uint64, payload []byte) {
		t.Helper()
		req := it.SignProposal(t, fixtureChain, it.ProposalSpec{
			Vault: byoVault, Operator: op, Nonce: nonce, IssuedAt: fixtureT, ExpiresAt: fixtureT + lifetime,
			BasedOnBlock: fixtureStart, Payload: payload,
		}, proposer, 3, 7)
		lim := store.ProposalLimits{OpenPerAgent: 5, OpenPerVault: 20, DailyPerAgent: 30}
		if err := st.CommitProposal(store.ProposalRecord{Request: req, ReceivedAt: int64(fixtureT + 5)}, lim); err != nil {
			t.Fatal(err)
		}
	}
	smaller := grant
	smaller.TotalBudget = 200
	put(3, 1, 86400, it.RevokePayload(t, 8))
	put(3, 2, 86400, it.GrantPayload(t, grant))
	put(2, 3, 72*3600, it.ChangePayload(t, []int64{7}, smaller))
	put(3, 4, 3600, it.GrantPayload(t, smaller))
	// The owner revokes grant 8 400 blocks (800 s) later.
	revokeBlock := uint64(fixtureStart + 400)
	if err := st.CommitChain(store.ChainBatch{From: fixtureStart + 1, To: revokeBlock, ToHash: it.BlockHash(revokeBlock),
		Logs: []store.RawLog{it.GrantRevoked(byoVault, 8, fixtureAt(revokeBlock, 0))}}, true); err != nil {
		t.Fatal(err)
	}
	h, err := api.New(st, nil)
	if err != nil {
		t.Fatal(err)
	}
	h.SetClock(func() time.Time { return time.Unix(int64(fixtureNow), 0) })
	return h
}

func serve(h http.Handler, path string, hdr ...string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, path, nil)
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

// TestProposalsRoute: every page validates against proposals.v1 and equals its committed fixture, which
// TestIndexerSchemaFixtures also checks; ETags answer 304; bad parameters are refused.
func TestProposalsRoute(t *testing.T) {
	h := proposalFixture(t)
	schema := compileByID(t, "indexer/proposals.v1.schema.json")
	base := "/v1/vaults/" + byoVault.Hex() + "/proposals"
	for _, c := range []struct{ query, fixture string }{
		{"?status=all", "every-status.json"},
		{"", "pending.json"},
		{"?status=all&limit=2", "first-page.json"},
		{"?status=all&limit=2&cursor=1", "last-page.json"},
	} {
		rec := serve(h, base+c.query)
		if rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "no-cache" {
			t.Fatalf("GET %s: HTTP %d %s", c.query, rec.Code, rec.Body)
		}
		body := rec.Body.Bytes()
		inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		if err := schema.Validate(inst); err != nil {
			t.Fatalf("%s does not validate: %v\n%s", c.query, err, body)
		}
		path := filepath.Join(it.SchemasDir, "examples", "indexer", "proposals.v1", "valid", c.fixture)
		if os.Getenv(updateEnv) == "1" {
			var v any
			json.Unmarshal(body, &v)
			out, _ := json.MarshalIndent(v, "", "  ")
			if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		want, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var got, wantV any
		json.Unmarshal(body, &got)
		json.Unmarshal(want, &wantV)
		if !reflect.DeepEqual(got, wantV) {
			t.Errorf("GET %s differs from %s; regenerate with %s=1 if the change is intended\n%s", c.query, c.fixture, updateEnv, body)
		}
		etag := rec.Header().Get("ETag")
		if nm := serve(h, base+c.query, "If-None-Match", etag); nm.Code != http.StatusNotModified || nm.Body.Len() != 0 {
			t.Errorf("%s If-None-Match: HTTP %d", c.query, nm.Code)
		}
	}

	var all store.ProposalPage
	json.Unmarshal(serve(h, base+"?status=all").Body.Bytes(), &all)
	statuses := []string{}
	for _, p := range all.Items {
		statuses = append(statuses, p.Status)
	}
	if want := []string{"expired", "pending", "superseded", "executed"}; !reflect.DeepEqual(statuses, want) {
		t.Fatalf("statuses newest first %v, want %v", statuses, want)
	}

	for _, c := range []struct {
		path string
		code int
		err  string
	}{
		{base + "?status=open", 400, "bad-status"},
		{base + "?status=all&status=pending", 400, "bad-status"},
		{base + "?limit=0", 400, "bad-limit"},
		{base + "?limit=201", 400, "bad-limit"},
		{base + "?offset=1", 400, "bad-offset"},
		{base + "?cursor=", 400, "bad-cursor"},
		{base + "?cursor=9", 400, "bad-cursor"},
		{"/v1/vaults/0x0000000000000000000000000000000000001234/proposals", 404, "unknown-vault"},
		{"/v1/vaults/0x12/proposals", 400, "bad-address"},
	} {
		rec := serve(h, c.path)
		var body map[string]string
		json.Unmarshal(rec.Body.Bytes(), &body)
		if rec.Code != c.code || body["error"] != c.err {
			t.Errorf("GET %s: HTTP %d %v, want %d %s", c.path, rec.Code, body, c.code, c.err)
		}
	}
}
