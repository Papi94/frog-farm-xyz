package api_test

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/api"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/ingest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

const origin = "https://app.frog.example"

// Network addresses a report sender might reveal: the connection's address and forwarding headers.
const (
	senderIP    = "203.0.113.77"
	forwardedIP = "198.51.100.23"
	senderPort  = "41999"
)

type fixture struct {
	dir  string
	st   *store.Store
	read http.Handler
	logs *bytes.Buffer
	v    indexertest.Vectors
}

func TestStatusPublishesAllHouseOperators(t *testing.T) {
	f := newFixture(t)
	first, second := common.Address{0xa1}, common.Address{0xb2}
	f.st.SetPlanConfig(store.PlanConfig{HouseOperators: []common.Address{first, second}})
	var status store.Status
	f.getJSON(t, "/v1/status", &status)
	if len(status.HouseOperators) != 2 || status.HouseOperators[0] != strings.ToLower(first.Hex()) ||
		status.HouseOperators[1] != strings.ToLower(second.Hex()) || status.ChainID != indexertest.VectorChainID {
		t.Fatalf("unexpected status: %+v", status)
	}
}

func compile(t *testing.T, rel string) *jsonschema.Schema {
	t.Helper()
	path, err := filepath.Abs(filepath.Join(indexertest.SchemasDir, rel))
	if err != nil {
		t.Fatal(err)
	}
	c := jsonschema.NewCompiler()
	c.DefaultDraft(jsonschema.Draft2020)
	s, err := c.Compile(path)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

// newFixture indexes the vector vault with grant 1 and the vector execution's transaction, then submits the vector
// authorization and reports through the ingest handler from a sender with a known network address.
func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{dir: t.TempDir(), logs: &bytes.Buffer{}, v: indexertest.LoadVectors(t)}
	st, err := store.Open(f.dir, store.Meta{ChainID: indexertest.VectorChainID, Factory: indexertest.Factory, StartBlock: 1}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	f.st = st
	op := indexertest.DevAddress(t, 1)
	var ctxPayload struct {
		TxHash common.Hash `json:"txHash"`
	}
	json.Unmarshal([]byte(f.v.Reports[1].Payload), &ctxPayload)
	tokenIn, tokenOut := common.HexToAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"), common.HexToAddress("0xb20000000000000000000078ee7ce2fE4908108C")
	if err := st.CommitChain(store.ChainBatch{From: 1, To: 5, ToHash: indexertest.BlockHash(5), Logs: []store.RawLog{
		indexertest.VaultCreated(indexertest.Factory, indexertest.Owner, indexertest.VectorVault, indexertest.At{Block: 1, Time: 1798760000}),
		indexertest.TokenSet(t, indexertest.VectorVault, tokenIn, common.Address{9}, indexertest.At{Block: 2, Time: 1798760010}),
		indexertest.GrantCreated(t, indexertest.VectorVault, 1, op, tokenIn, tokenOut, indexertest.At{Block: 2, Index: 1, Time: 1798760010}),
		indexertest.GrantRateLimitSet(t, indexertest.VectorVault, 1, 4, 21600, indexertest.At{Block: 2, Index: 2, Time: 1798760010}),
		indexertest.Executed(t, indexertest.VectorVault, 1, op, tokenIn, tokenOut, 25000000, indexertest.At{Block: 4, Time: 1798761620, Tx: ctxPayload.TxHash}),
		indexertest.OwnerCallExecuted(t, indexertest.VectorVault, common.Address{7}, 0, [4]byte{1, 2, 3, 4}, indexertest.At{Block: 5, Time: 1798761700, Tx: common.Hash{5}}),
	}}, true); err != nil {
		t.Fatal(err)
	}

	grants := indexertest.NewFakeGrants()
	grants.Set(indexertest.VectorVault, 1, vault.Grant{Operator: op})
	now := time.Unix(1798761900, 0)
	ing, err := ingest.New(ingest.Config{
		ChainID: indexertest.VectorChainID, ReporterPerMinute: 600, ReporterBurst: 100, GlobalPerMinute: 600, GlobalBurst: 100,
		Now: func() time.Time { return now },
	}, st, grants, slog.New(slog.NewTextHandler(f.logs, nil)))
	if err != nil {
		t.Fatal(err)
	}
	post := func(path string, body []byte) {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(body))
		req.RemoteAddr = senderIP + ":" + senderPort
		req.Header.Set("X-Forwarded-For", forwardedIP)
		req.Header.Set("X-Real-IP", forwardedIP)
		req.Header.Set("Forwarded", "for="+forwardedIP)
		rec := httptest.NewRecorder()
		ing.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("ingest %s: HTTP %d %s", path, rec.Code, rec.Body)
		}
		if strings.Contains(rec.Body.String(), senderIP) || strings.Contains(rec.Body.String(), forwardedIP) {
			t.Fatal("ingest response echoes the sender's address")
		}
	}
	post(ingest.PathAuthorizations, f.v.Authorizations[0].Request)
	for _, r := range f.v.Reports {
		post(ingest.PathReports, r.Request)
	}
	read, err := api.New(st, []string{origin})
	if err != nil {
		t.Fatal(err)
	}
	f.read = read
	return f
}

func (f *fixture) get(t *testing.T, path string, hdr ...string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	rec := httptest.NewRecorder()
	f.read.ServeHTTP(rec, req)
	return rec
}

func (f *fixture) getJSON(t *testing.T, path string, v any) {
	t.Helper()
	rec := f.get(t, path)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET %s: HTTP %d %s", path, rec.Code, rec.Body)
	}
	if err := json.Unmarshal(rec.Body.Bytes(), v); err != nil {
		t.Fatal(err)
	}
}

var vaultPath = "/v1/vaults/" + indexertest.VectorVault.Hex()

func readPaths() []string {
	return []string{
		"/v1/status",
		"/v1/owners/" + indexertest.Owner.Hex() + "/vaults",
		"/v1/operators/0x00000000000000000000000000000000000000ff/vaults?active=true",
		vaultPath,
		vaultPath + "/tokens",
		vaultPath + "/grants",
		vaultPath + "/grants/1",
		vaultPath + "/grants/1/authorization",
		vaultPath + "/grants/1/reports",
		vaultPath + "/executions",
		vaultPath + "/executions?grantId=1",
		vaultPath + "/fills?grants=1",
		vaultPath + "/owner-calls",
	}
}

func TestReadAPINeverExposesRemoteAddresses(t *testing.T) {
	f := newFixture(t)
	for _, p := range readPaths() {
		rec := f.get(t, p, "Origin", origin)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s: HTTP %d", p, rec.Code)
		}
		var hdr strings.Builder
		rec.Result().Header.Write(&hdr)
		for _, s := range []string{rec.Body.String(), hdr.String()} {
			if strings.Contains(s, senderIP) || strings.Contains(s, forwardedIP) || strings.Contains(s, senderPort) {
				t.Fatalf("GET %s exposes the sender's network address", p)
			}
		}
	}
	data, err := os.ReadFile(filepath.Join(f.dir, store.FileName))
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(data, []byte(senderIP)) || bytes.Contains(data, []byte(forwardedIP)) {
		t.Fatal("the store holds the sender's network address")
	}
	if strings.Contains(f.logs.String(), senderIP) || strings.Contains(f.logs.String(), forwardedIP) {
		t.Fatal("the log holds the sender's network address")
	}
}

// TestServedReportsVerify checks what the browser verifier needs: each served record matches report-record.v1 and
// carries the exact payload bytes, the report signature, and the authorization and operator signature that cover it.
func TestServedReportsVerify(t *testing.T) {
	f := newFixture(t)
	recordSchema := compile(t, "reports/envelopes/report-record.v1.schema.json")
	authSchema := compile(t, "reports/envelopes/authorization-request.v1.schema.json")

	rec := f.get(t, vaultPath+"/grants/1/reports")
	var page struct {
		Items      []json.RawMessage `json:"items"`
		Total      int               `json:"total"`
		NextOffset *int              `json:"nextOffset"`
	}
	json.Unmarshal(rec.Body.Bytes(), &page)
	if page.Total != 3 || len(page.Items) != 3 || page.NextOffset != nil {
		t.Fatalf("reports page: %s", rec.Body)
	}
	for i, raw := range page.Items {
		inst, _ := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
		if err := recordSchema.Validate(inst); err != nil {
			t.Fatalf("record %d does not match report-record.v1: %v", i, err)
		}
		var r store.ReportRecord
		json.Unmarshal(raw, &r)
		if r.PayloadBase64 != f.v.Reports[i].PayloadBase64 {
			t.Errorf("record %d: payload bytes differ from the submitted ones", i)
		}
		vr, err := report.ReportRequest{SchemaVersion: "1", ChainID: r.ChainID, Report: r.Report, Signature: r.Signature,
			PayloadBase64: r.PayloadBase64}.Verify()
		if err != nil {
			t.Fatalf("record %d: report does not verify: %v", i, err)
		}
		va, err := report.AuthorizationRequest{SchemaVersion: "1", ChainID: r.ChainID, Authorization: r.Authorization.Authorization,
			Signature: r.Authorization.Signature}.Verify()
		if err != nil {
			t.Fatalf("record %d: authorization does not verify: %v", i, err)
		}
		if err := report.Covers(va, vr); err != nil {
			t.Fatalf("record %d: authorization does not cover the report: %v", i, err)
		}
	}

	auth := f.get(t, vaultPath+"/grants/1/authorization")
	inst, _ := jsonschema.UnmarshalJSON(bytes.NewReader(auth.Body.Bytes()))
	if err := authSchema.Validate(inst); err != nil {
		t.Fatalf("current authorization does not match authorization-request.v1: %v", err)
	}
	if !bytes.Equal(bytes.TrimSpace(auth.Body.Bytes()), compact(t, f.v.Authorizations[0].Request)) {
		t.Fatalf("current authorization differs from the submitted request:\n%s", auth.Body)
	}

	// The execution-context report is linked to the matching on-chain execution.
	var ex struct {
		Items []struct {
			TxHash         common.Hash `json:"txHash"`
			AmountIn       string      `json:"amountIn"`
			ContextReports []uint64    `json:"contextReports"`
		} `json:"items"`
	}
	f.getJSON(t, vaultPath+"/executions?grantId=1", &ex)
	if len(ex.Items) != 1 || len(ex.Items[0].ContextReports) != 1 || ex.Items[0].ContextReports[0] != 2 || ex.Items[0].AmountIn != "25000000" {
		t.Fatalf("executions: %+v", ex)
	}
}

func compact(t *testing.T, b []byte) []byte {
	var buf bytes.Buffer
	if err := json.Compact(&buf, b); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestGrantsAndTokens(t *testing.T) {
	f := newFixture(t)
	var grants struct {
		Items []store.GrantView `json:"items"`
	}
	f.getJSON(t, vaultPath+"/grants", &grants)
	if len(grants.Items) != 1 {
		t.Fatalf("grants: %+v", grants)
	}
	g := grants.Items[0]
	if g.GrantID != "1" || g.Operator != indexertest.DevAddress(t, 1) || g.MaxExecutionsPerWindow != 4 || g.Revoked ||
		g.Spent != "25000000" || g.CurrentAuthorization == nil || g.CurrentAuthorization.Authorization.Nonce != "1" {
		t.Fatalf("grant: %+v", g)
	}
	var vaults struct {
		Items []store.Vault `json:"items"`
		Total int           `json:"total"`
	}
	f.getJSON(t, "/v1/owners/"+strings.ToLower(indexertest.Owner.Hex())+"/vaults", &vaults)
	if vaults.Total != 1 || vaults.Items[0].Address != indexertest.VectorVault {
		t.Fatalf("vaults: %+v", vaults)
	}
}

func TestPagination(t *testing.T) {
	f := newFixture(t)
	var page struct {
		Items      []store.ReportRecord `json:"items"`
		Total      int                  `json:"total"`
		NextOffset *int                 `json:"nextOffset"`
	}
	f.getJSON(t, vaultPath+"/grants/1/reports?limit=2", &page)
	if len(page.Items) != 2 || page.Total != 3 || page.NextOffset == nil || *page.NextOffset != 2 {
		t.Fatalf("first page: %+v", page)
	}
	f.getJSON(t, vaultPath+"/grants/1/reports?limit=2&offset=2", &page)
	if len(page.Items) != 1 || page.NextOffset != nil || page.Items[0].Report.Sequence != "3" {
		t.Fatalf("second page: %+v", page)
	}
	for _, q := range []string{"limit=0", "limit=201", "limit=-1", "offset=-1", "limit=x", "offset=+1"} {
		if rec := f.get(t, vaultPath+"/grants/1/reports?"+q); rec.Code != http.StatusBadRequest {
			t.Errorf("%s: HTTP %d", q, rec.Code)
		}
	}
	for _, p := range []string{"/v1/vaults/0x1234/grants", vaultPath + "/grants/01/reports", vaultPath + "/grants/0", vaultPath + "/executions?grantId=abc"} {
		if rec := f.get(t, p); rec.Code != http.StatusBadRequest {
			t.Errorf("%s: HTTP %d", p, rec.Code)
		}
	}
	if rec := f.get(t, "/v1/vaults/0x000000000000000000000000000000000000dEaD/grants"); rec.Code != http.StatusNotFound {
		t.Errorf("unknown vault: HTTP %d", rec.Code)
	}
}

// Every grant endpoint answers an unknown grant the same way, instead of an empty list for its reports.
func TestUnknownGrantIsNotFound(t *testing.T) {
	f := newFixture(t)
	for _, p := range []string{vaultPath + "/grants/2", vaultPath + "/grants/2/authorization", vaultPath + "/grants/2/reports",
		vaultPath + "/grants/2/reports?limit=1"} {
		rec := f.get(t, p)
		var body struct {
			Error string `json:"error"`
		}
		json.Unmarshal(rec.Body.Bytes(), &body)
		if rec.Code != http.StatusNotFound || body.Error != "unknown-grant" {
			t.Errorf("GET %s: HTTP %d %s", p, rec.Code, rec.Body)
		}
	}
	rec := f.get(t, "/v1/vaults/0x000000000000000000000000000000000000dEaD/grants/1/reports")
	if rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "unknown-vault") {
		t.Errorf("reports of an unknown vault: HTTP %d %s", rec.Code, rec.Body)
	}
}

// Vaults by owner page with a creation-order cursor, so a transfer between two page requests neither skips nor
// repeats a vault the owner keeps.
func TestVaultsByOwnerCursorIsStableAcrossTransfers(t *testing.T) {
	f := newFixture(t)
	vb := common.HexToAddress("0x00000000000000000000000000000000000000b0")
	vc := common.HexToAddress("0x00000000000000000000000000000000000000c0")
	vd := common.HexToAddress("0x00000000000000000000000000000000000000d0")
	other := common.HexToAddress("0x00000000000000000000000000000000000000bb")
	if err := f.st.CommitChain(store.ChainBatch{From: 6, To: 8, ToHash: indexertest.BlockHash(8), Logs: []store.RawLog{
		indexertest.VaultCreated(indexertest.Factory, indexertest.Owner, vb, indexertest.At{Block: 6}),
		indexertest.VaultCreated(indexertest.Factory, other, common.Address{0xee}, indexertest.At{Block: 7}),
		indexertest.VaultCreated(indexertest.Factory, indexertest.Owner, vc, indexertest.At{Block: 7, Index: 1}),
		indexertest.VaultCreated(indexertest.Factory, indexertest.Owner, vd, indexertest.At{Block: 8}),
	}}, true); err != nil {
		t.Fatal(err)
	}
	type ownerPage struct {
		Items      []store.Vault `json:"items"`
		Total      int           `json:"total"`
		NextCursor *int          `json:"nextCursor"`
	}
	path := "/v1/owners/" + indexertest.Owner.Hex() + "/vaults"
	addrs := func(p ownerPage) []common.Address {
		var out []common.Address
		for _, v := range p.Items {
			out = append(out, v.Address)
		}
		return out
	}
	var p1 ownerPage
	f.getJSON(t, path+"?limit=2", &p1)
	if got := addrs(p1); p1.Total != 4 || len(got) != 2 || got[0] != indexertest.VectorVault || got[1] != vb || p1.NextCursor == nil {
		t.Fatalf("first page: %+v", p1)
	}
	// The owner transfers a vault from the first page away before reading the second page.
	if err := f.st.CommitChain(store.ChainBatch{From: 9, To: 9, ToHash: indexertest.BlockHash(9), Logs: []store.RawLog{
		indexertest.OwnershipTransferred(indexertest.VectorVault, indexertest.Owner, other, indexertest.At{Block: 9}),
	}}, true); err != nil {
		t.Fatal(err)
	}
	var p2 ownerPage
	f.getJSON(t, path+"?limit=2&cursor="+strconv.Itoa(*p1.NextCursor), &p2)
	if got := addrs(p2); p2.Total != 3 || len(got) != 2 || got[0] != vc || got[1] != vd || p2.NextCursor != nil {
		t.Fatalf("second page after a transfer: %+v", p2)
	}
	// The new owner sees the vault; the empty last page has no cursor.
	var p3 ownerPage
	f.getJSON(t, "/v1/owners/"+other.Hex()+"/vaults?limit=1", &p3)
	if got := addrs(p3); p3.Total != 2 || len(got) != 1 || got[0] != indexertest.VectorVault || p3.NextCursor == nil {
		t.Fatalf("new owner: %+v", p3)
	}
	f.getJSON(t, path+"?cursor=1000", &p3)
	if len(p3.Items) != 0 || p3.Total != 3 || p3.NextCursor != nil {
		t.Fatalf("past the end: %+v", p3)
	}
	// Offsets are not accepted here, because they shift when ownership changes.
	for _, q := range []string{"offset=1", "cursor=-1", "cursor=x", "cursor=+1"} {
		if rec := f.get(t, path+"?"+q); rec.Code != http.StatusBadRequest {
			t.Errorf("%s: HTTP %d", q, rec.Code)
		}
	}
}

// The hosted runner discovers its vaults by operator. Only the operator's grants are listed; with active=true, revoked
// and expired grants are dropped, and so are vaults left without one. The cursor pages in creation order.
func TestVaultsByOperator(t *testing.T) {
	f := newFixture(t)
	op := indexertest.DevAddress(t, 1)
	other := indexertest.DevAddress(t, 2)
	tokenIn, tokenOut := common.HexToAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"), common.HexToAddress("0xb20000000000000000000078ee7ce2fE4908108C")
	vb := common.HexToAddress("0x00000000000000000000000000000000000000b0")
	vc := common.HexToAddress("0x00000000000000000000000000000000000000c0")
	vd := common.HexToAddress("0x00000000000000000000000000000000000000d0")
	ve := common.HexToAddress("0x00000000000000000000000000000000000000e0")
	const t0 = 1798770000
	// GrantCreated in the test helper expires one day after its block time.
	if err := f.st.CommitChain(store.ChainBatch{From: 6, To: 9, ToHash: indexertest.BlockHash(9), Logs: []store.RawLog{
		indexertest.VaultCreated(indexertest.Factory, indexertest.Owner, vb, indexertest.At{Block: 6, Time: t0}),
		indexertest.GrantCreated(t, vb, 1, op, tokenIn, tokenOut, indexertest.At{Block: 6, Index: 1, Time: t0}),
		indexertest.GrantCreated(t, vb, 2, other, tokenIn, tokenOut, indexertest.At{Block: 6, Index: 2, Time: t0}),
		indexertest.GrantCreated(t, vb, 3, op, tokenOut, tokenIn, indexertest.At{Block: 6, Index: 3, Time: t0}),
		// vc: the operator's only grant is revoked.
		indexertest.VaultCreated(indexertest.Factory, indexertest.Owner, vc, indexertest.At{Block: 7, Time: t0}),
		indexertest.GrantCreated(t, vc, 1, op, tokenIn, tokenOut, indexertest.At{Block: 7, Index: 1, Time: t0}),
		indexertest.GrantRevoked(vc, 1, indexertest.At{Block: 7, Index: 2, Time: t0}),
		// vd: only another operator's grant.
		indexertest.VaultCreated(indexertest.Factory, indexertest.Owner, vd, indexertest.At{Block: 8, Time: t0}),
		indexertest.GrantCreated(t, vd, 1, other, tokenIn, tokenOut, indexertest.At{Block: 8, Index: 1, Time: t0}),
		// ve: the operator's grant expired long ago (block time far in the past).
		indexertest.VaultCreated(indexertest.Factory, indexertest.Owner, ve, indexertest.At{Block: 9, Time: 1000}),
		indexertest.GrantCreated(t, ve, 1, op, tokenIn, tokenOut, indexertest.At{Block: 9, Index: 1, Time: 1000}),
	}}, true); err != nil {
		t.Fatal(err)
	}
	f.read.(*api.Handler).SetClock(func() time.Time { return time.Unix(1798850000, 0) }) // the vector vault's grant expired at 1798846410
	type opPage struct {
		Items []struct {
			Address common.Address    `json:"address"`
			Owner   common.Address    `json:"owner"`
			Grants  []store.GrantView `json:"grants"`
		} `json:"items"`
		Total      int  `json:"total"`
		NextCursor *int `json:"nextCursor"`
	}
	path := "/v1/operators/" + strings.ToLower(op.Hex()) + "/vaults"
	var all opPage
	f.getJSON(t, path, &all)
	// Without the filter: the vector vault (grant 1, expired by now but listed), vb, vc, and ve.
	if all.Total != 4 || len(all.Items) != 4 || all.NextCursor != nil {
		t.Fatalf("all: %+v", all)
	}
	if b := all.Items[1]; b.Address != vb || b.Owner != indexertest.Owner || len(b.Grants) != 2 ||
		b.Grants[0].GrantID != "1" || b.Grants[1].GrantID != "3" {
		t.Fatalf("vb lists only the operator's grants: %+v", b)
	}
	var active opPage
	f.getJSON(t, path+"?active=true", &active)
	if active.Total != 1 || len(active.Items) != 1 || active.Items[0].Address != vb || len(active.Items[0].Grants) != 2 {
		t.Fatalf("active: %+v", active)
	}
	var p1, p2 opPage
	f.getJSON(t, path+"?limit=2", &p1)
	if p1.Total != 4 || len(p1.Items) != 2 || p1.NextCursor == nil {
		t.Fatalf("first page: %+v", p1)
	}
	f.getJSON(t, path+"?limit=2&cursor="+strconv.Itoa(*p1.NextCursor), &p2)
	if len(p2.Items) != 2 || p2.Items[0].Address != vc || p2.Items[1].Address != ve || p2.NextCursor != nil {
		t.Fatalf("second page: %+v", p2)
	}
	var none opPage
	f.getJSON(t, "/v1/operators/0x00000000000000000000000000000000000000ff/vaults?active=true", &none)
	if none.Total != 0 || len(none.Items) != 0 || none.NextCursor != nil {
		t.Fatalf("unknown operator: %+v", none)
	}
	for _, q := range []string{"active=yes", "active=", "offset=1", "cursor=-1", "limit=0"} {
		if rec := f.get(t, path+"?"+q); rec.Code != http.StatusBadRequest {
			t.Errorf("%s: HTTP %d", q, rec.Code)
		}
	}
	if rec := f.get(t, "/v1/operators/0x12/vaults"); rec.Code != http.StatusBadRequest {
		t.Errorf("bad address: HTTP %d", rec.Code)
	}
}

func TestNoWriteEndpointsAndCORS(t *testing.T) {
	f := newFixture(t)
	for _, p := range append(readPaths(), ingest.PathReports, ingest.PathAuthorizations) {
		for _, m := range []string{http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete} {
			rec := httptest.NewRecorder()
			f.read.ServeHTTP(rec, httptest.NewRequest(m, p, strings.NewReader("{}")))
			if rec.Code != http.StatusMethodNotAllowed {
				t.Errorf("%s %s: HTTP %d", m, p, rec.Code)
			}
		}
	}
	if rec := f.get(t, ingest.PathReports); rec.Code != http.StatusNotFound {
		t.Errorf("ingest path on the read API: HTTP %d", rec.Code)
	}

	if got := f.get(t, "/v1/status", "Origin", origin).Header().Get("Access-Control-Allow-Origin"); got != origin {
		t.Errorf("allowed origin got %q", got)
	}
	if got := f.get(t, "/v1/status", "Origin", "https://evil.example").Header().Get("Access-Control-Allow-Origin"); got != "" {
		t.Errorf("other origin got %q", got)
	}
	pre := func(o, method string) int {
		req := httptest.NewRequest(http.MethodOptions, "/v1/status", nil)
		req.Header.Set("Origin", o)
		req.Header.Set("Access-Control-Request-Method", method)
		rec := httptest.NewRecorder()
		f.read.ServeHTTP(rec, req)
		return rec.Code
	}
	if pre(origin, http.MethodGet) != http.StatusNoContent || pre(origin, http.MethodPost) != http.StatusForbidden ||
		pre("https://evil.example", http.MethodGet) != http.StatusForbidden {
		t.Error("preflight allowlist not enforced")
	}
	for _, bad := range []string{"*", "https://a.example/", "https://*.example", "http://a.example", "a.example"} {
		if _, err := api.New(f.st, []string{bad}); err == nil {
			t.Errorf("accepted CORS origin %q", bad)
		}
	}
}
