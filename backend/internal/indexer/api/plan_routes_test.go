package api_test

import (
	"bytes"
	"encoding/json"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
)

// compileByID compiles schemas/<rel> with every schema registered under its $id, so references such as the
// heartbeat's report-record.v1 resolve.
func compileByID(t *testing.T, rel string) *jsonschema.Schema {
	t.Helper()
	c := jsonschema.NewCompiler()
	c.DefaultDraft(jsonschema.Draft2020)
	var want string
	root := indexertest.SchemasDir
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(path, ".schema.json") {
			return err
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(b))
		if err != nil {
			return err
		}
		if id, _ := doc.(map[string]any)["$id"].(string); id != "" {
			if err := c.AddResource(id, doc); err != nil {
				return err
			}
			if r, _ := filepath.Rel(root, path); filepath.ToSlash(r) == rel {
				want = id
			}
		}
		return nil
	})
	if err != nil || want == "" {
		t.Fatalf("schema %s: %v", rel, err)
	}
	s, err := c.Compile(want)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestHeartbeatAndActivityRoutes(t *testing.T) {
	f := newFixture(t)
	vaultPath := "/v1/vaults/" + indexertest.VectorVault.Hex()
	for _, c := range []struct{ path, schema string }{
		{vaultPath + "/heartbeat", "indexer/heartbeat.v1.schema.json"},
		{vaultPath + "/activity", "indexer/activity.v1.schema.json"},
		{vaultPath + "/activity?limit=1", "indexer/activity.v1.schema.json"},
	} {
		rec := f.get(t, c.path)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s: HTTP %d %s", c.path, rec.Code, rec.Body)
		}
		if rec.Header().Get("Cache-Control") != "no-cache" || rec.Header().Get("Content-Type") != "application/json" {
			t.Errorf("%s: headers %v", c.path, rec.Header())
		}
		body := rec.Body.Bytes()
		if bytes.Contains(body, []byte(senderIP)) || bytes.Contains(body, []byte(forwardedIP)) {
			t.Fatalf("%s exposes the sender's address", c.path)
		}
		inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		if err := compileByID(t, c.schema).Validate(inst); err != nil {
			t.Errorf("%s does not validate: %v\n%s", c.path, err, body)
		}
		var scope struct {
			ChainID uint64 `json:"chainId"`
			Vault   string `json:"vault"`
		}
		if err := json.Unmarshal(body, &scope); err != nil || scope.ChainID != indexertest.VectorChainID ||
			scope.Vault != strings.ToLower(indexertest.VectorVault.Hex()) {
			t.Fatalf("%s: unexpected response scope %+v (%v)", c.path, scope, err)
		}

		// An unchanged ETag gets 304 with no body; a different one gets the body again.
		etag := rec.Header().Get("ETag")
		if !strings.HasPrefix(etag, `"`) || len(etag) != 34 {
			t.Fatalf("%s: ETag %q", c.path, etag)
		}
		for _, inm := range []string{etag, `W/` + etag, `"x", ` + etag, "*"} {
			nm := f.get(t, c.path, "If-None-Match", inm)
			if nm.Code != http.StatusNotModified || nm.Body.Len() != 0 || nm.Header().Get("ETag") != etag ||
				nm.Header().Get("Cache-Control") != "no-cache" {
				t.Errorf("%s If-None-Match %s: HTTP %d %q", c.path, inm, nm.Code, nm.Body)
			}
		}
		if again := f.get(t, c.path, "If-None-Match", `"0000"`); again.Code != http.StatusOK || !bytes.Equal(again.Body.Bytes(), body) {
			t.Errorf("%s: stale ETag got HTTP %d", c.path, again.Code)
		}
	}

	// The vector vault's one grant (no house operators configured, so a BYO plan) has spent more than its budget
	// and has no sell grant: budget-used, with no v2 report, so liveness is quiet. Its newest report is v1.
	var hb map[string]any
	f.getJSON(t, vaultPath+"/heartbeat", &hb)
	if hb["planId"] == nil || hb["liveness"].(map[string]any)["status"] != "quiet" ||
		len(hb["reports"].([]any)) != 1 || hb["latestExecution"] == nil {
		t.Errorf("heartbeat: %v", hb)
	}

	for path, code := range map[string]string{
		"/v1/vaults/0x12/heartbeat":                           "bad-address",
		"/v1/vaults/" + strings.Repeat("0", 42) + "/activity": "bad-address",
		vaultPath + "/activity?limit=0":                       "bad-limit",
		vaultPath + "/activity?limit=101":                     "bad-limit",
		vaultPath + "/activity?limit=%2B5":                    "bad-limit",
		vaultPath + "/activity?offset=3":                      "bad-offset",
		vaultPath + "/activity?cursor=":                       "bad-cursor",
		vaultPath + "/activity?cursor=abc":                    "bad-cursor",
	} {
		rec := f.get(t, path)
		var e map[string]string
		json.Unmarshal(rec.Body.Bytes(), &e)
		if rec.Code != http.StatusBadRequest || e["error"] != code {
			t.Errorf("%s: HTTP %d %v, want 400 %s", path, rec.Code, e, code)
		}
	}
	for _, path := range []string{"/v1/vaults/0x00000000000000000000000000000000000000ff/heartbeat", "/v1/vaults/0x00000000000000000000000000000000000000ff/activity"} {
		if rec := f.get(t, path); rec.Code != http.StatusNotFound {
			t.Errorf("%s: HTTP %d", path, rec.Code)
		}
	}
}
