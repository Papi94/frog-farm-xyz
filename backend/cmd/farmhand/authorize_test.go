package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/params"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/reporter"
)

// Anvil development accounts 1 (operator) and 2 (reporter), as in schemas/reports/vectors.json. Public test values
// only; never fund them.
var anvilDevAccounts = map[int]string{
	1: "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
	2: "5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
}

const (
	vectorVault    = "0x5FbDB2315678afecb367f032d93F642f64180aa3"
	vectorReporter = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
	vectorOperator = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
	vectorExpiry   = "1801353600"
)

// cliNow precedes the vectors' expiresAt.
var cliNow = time.Date(2026, 12, 3, 16, 0, 0, 0, time.UTC)

func writeKey(t *testing.T, dir string, i int, mode os.FileMode) string {
	t.Helper()
	p := filepath.Join(dir, "anvil-"+string(rune('0'+i))+".hex")
	if err := os.WriteFile(p, []byte("0x"+anvilDevAccounts[i]+"\n"), mode); err != nil {
		t.Fatal(err)
	}
	return p
}

func envMap(m map[string]string) config.Getenv { return func(k string) string { return m[k] } }

func runAuthorize(t *testing.T, env map[string]string, args ...string) (string, error) {
	t.Helper()
	var out bytes.Buffer
	err := authorizeReporter(args, envMap(env), &out, io.Discard, func() time.Time { return cliNow })
	return out.String(), err
}

func vectorRequests(t *testing.T) [][]byte {
	t.Helper()
	b, err := os.ReadFile("../../../schemas/reports/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Authorizations []struct {
			Request json.RawMessage `json:"request"`
		} `json:"authorizations"`
	}
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	var out [][]byte
	for _, a := range v.Authorizations {
		var buf bytes.Buffer
		if err := json.Compact(&buf, a.Request); err != nil {
			t.Fatal(err)
		}
		out = append(out, buf.Bytes())
	}
	return out
}

func fileRequests(t *testing.T, path string) [][]byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var raws []json.RawMessage
	if err := json.Unmarshal(b, &raws); err != nil {
		t.Fatal(err)
	}
	out := make([][]byte, len(raws))
	for i, r := range raws {
		var buf bytes.Buffer
		if err := json.Compact(&buf, r); err != nil {
			t.Fatal(err)
		}
		out[i] = buf.Bytes()
	}
	return out
}

// authorize-reporter reproduces the authorization and revocation vectors in schemas/reports/vectors.json byte for
// byte from the same inputs.
func TestAuthorizeReporterReproducesVectors(t *testing.T) {
	want := vectorRequests(t)
	dir := t.TempDir()
	out := filepath.Join(dir, "reporter-authorization.json")
	env := map[string]string{config.EnvOperatorKeyFile: writeKey(t, dir, 1, 0o600)}
	base := []string{"--chain-id", "8453", "--vault", vectorVault, "--grants", "1", "--out", out}

	stdout, err := runAuthorize(t, env, append(base, "--reporter", vectorReporter, "--expires-at", vectorExpiry)...)
	if err != nil {
		t.Fatal(err)
	}
	if got := fileRequests(t, out); len(got) != 1 || !bytes.Equal(got[0], want[0]) {
		t.Fatalf("authorization differs from the vector:\n got %s\nwant %s", got[0], want[0])
	}
	if !strings.Contains(stdout, "nonce 1") || strings.Contains(stdout, anvilDevAccounts[1]) {
		t.Fatalf("stdout %q", stdout)
	}

	// The reporter address can come from REPORTER_KEY_FILE instead of --reporter.
	out2 := filepath.Join(dir, "from-key.json")
	env2 := map[string]string{config.EnvOperatorKeyFile: env[config.EnvOperatorKeyFile], config.EnvReporterKeyFile: writeKey(t, dir, 2, 0o600)}
	if _, err := runAuthorize(t, env2, "--chain-id", "8453", "--vault", vectorVault, "--grants", "1", "--out", out2,
		"--expires-at", vectorExpiry); err != nil {
		t.Fatal(err)
	}
	if got := fileRequests(t, out2); !bytes.Equal(got[0], want[0]) {
		t.Fatal("reporter from REPORTER_KEY_FILE differs from the vector")
	}

	// --revoke picks the next nonce and signs the zero-address reporter with expiresAt 0.
	if _, err := runAuthorize(t, env, append(base, "--revoke")...); err != nil {
		t.Fatal(err)
	}
	if got := fileRequests(t, out); len(got) != 1 || !bytes.Equal(got[0], want[1]) {
		t.Fatalf("revocation differs from the vector:\n got %s\nwant %s", got[0], want[1])
	}
	auths, err := reporter.ReadAuthorizations(out)
	if err != nil || !auths[0].Authorization.IsRevocation() || auths[0].Authorization.Nonce != 2 {
		t.Fatalf("revocation file: %v", err)
	}
}

func TestAuthorizeReporterKeepsOtherGrantsAndUsesParams(t *testing.T) {
	dir := t.TempDir()
	out := filepath.Join(dir, "auth.json")
	env := map[string]string{config.EnvOperatorKeyFile: writeKey(t, dir, 1, 0o600)}
	p, err := params.Load("../../../schemas/examples/farmhands/stock-trader.v1/valid/base-nvda.json")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := runAuthorize(t, env, "--params", "../../../schemas/examples/farmhands/stock-trader.v1/valid/base-nvda.json",
		"--reporter", vectorReporter, "--expires-in", "720h", "--out", out); err != nil {
		t.Fatal(err)
	}
	auths, err := reporter.ReadAuthorizations(out)
	if err != nil {
		t.Fatal(err)
	}
	var grants []*big.Int
	for _, g := range []*big.Int{p.GrantIDs.Buy, p.GrantIDs.Sell} {
		if g != nil {
			grants = append(grants, g)
		}
	}
	if len(auths) != len(grants) || auths[0].Authorization.Vault != p.Vault || auths[0].ChainID != p.ChainID ||
		auths[0].Authorization.ExpiresAt != uint64(cliNow.Add(720*time.Hour).Unix()) {
		t.Fatalf("params authorizations %+v", auths)
	}
	// Revoking one grant keeps the other grant's authorization.
	if len(grants) == 2 {
		if _, err := runAuthorize(t, env, "--chain-id", "8453", "--vault", p.Vault.Hex(), "--grants", grants[1].String(),
			"--revoke", "--out", out); err != nil {
			t.Fatal(err)
		}
		auths, _ = reporter.ReadAuthorizations(out)
		if len(auths) != 2 || auths[0].Authorization.IsRevocation() == auths[1].Authorization.IsRevocation() {
			t.Fatalf("after revoking one grant: %+v", auths)
		}
	}
}

func TestAuthorizeReporterRefuses(t *testing.T) {
	dir := t.TempDir()
	opFile := writeKey(t, dir, 1, 0o600)
	env := map[string]string{config.EnvOperatorKeyFile: opFile}
	existing := filepath.Join(dir, "existing.json")
	base := []string{"--chain-id", "8453", "--vault", vectorVault, "--grants", "1"}
	if _, err := runAuthorize(t, env, append(base, "--out", existing, "--reporter", vectorReporter, "--expires-at", vectorExpiry, "--nonce", "5")...); err != nil {
		t.Fatal(err)
	}
	open := filepath.Join(dir, "open.hex")
	_ = os.WriteFile(open, []byte(anvilDevAccounts[1]), 0o644)
	fresh := filepath.Join(dir, "fresh.json")
	cases := map[string]struct {
		env  map[string]string
		args []string
	}{
		"reporter is operator": {env, append(base, "--out", fresh, "--reporter", vectorOperator, "--expires-at", vectorExpiry)},
		"reporter key is operator key": {map[string]string{config.EnvOperatorKeyFile: opFile, config.EnvReporterKeyFile: opFile},
			append(base, "--out", fresh, "--expires-at", vectorExpiry)},
		"stale nonce":          {env, append(base, "--out", existing, "--reporter", vectorReporter, "--expires-at", vectorExpiry, "--nonce", "5")},
		"expired":              {env, append(base, "--out", fresh, "--reporter", vectorReporter, "--expires-at", "1000")},
		"no expiry":            {env, append(base, "--out", fresh, "--reporter", vectorReporter)},
		"revoke with expiry":   {env, append(base, "--out", fresh, "--revoke", "--expires-at", vectorExpiry)},
		"revoke with reporter": {env, append(base, "--out", fresh, "--revoke", "--reporter", vectorReporter)},
		"params and flags": {env, []string{"--params", "x.json", "--chain-id", "8453", "--out", fresh, "--reporter", vectorReporter,
			"--expires-at", vectorExpiry}},
		"no operator key":       {map[string]string{}, append(base, "--out", fresh, "--reporter", vectorReporter, "--expires-at", vectorExpiry)},
		"readable operator key": {map[string]string{config.EnvOperatorKeyFile: open}, append(base, "--out", fresh, "--reporter", vectorReporter, "--expires-at", vectorExpiry)},
		"no output":             {env, append(base, "--reporter", vectorReporter, "--expires-at", vectorExpiry)},
		"other vault in file": {env, []string{"--chain-id", "8453", "--vault", vectorOperator, "--grants", "1", "--out", existing,
			"--reporter", vectorReporter, "--expires-at", vectorExpiry}},
		"bad grant": {env, []string{"--chain-id", "8453", "--vault", vectorVault, "--grants", "0", "--out", fresh, "--reporter", vectorReporter,
			"--expires-at", vectorExpiry}},
		"submit without url": {env, append(base, "--out", fresh, "--reporter", vectorReporter, "--expires-at", vectorExpiry, "--submit")},
	}
	for name, c := range cases {
		_ = os.Remove(fresh)
		if _, err := runAuthorize(t, c.env, c.args...); err == nil {
			t.Errorf("%s: accepted", name)
		} else if strings.Contains(err.Error(), anvilDevAccounts[1]) {
			t.Errorf("%s: error quotes key material", name)
		}
	}
	// A refused run leaves the existing file untouched and writes no new one.
	if auths, err := reporter.ReadAuthorizations(existing); err != nil || auths[0].Authorization.Nonce != 5 {
		t.Fatalf("existing file changed: %v", err)
	}
	if _, err := os.Stat(fresh); err == nil {
		t.Fatal("a refused run wrote an authorization file")
	}
}

func TestAuthorizeReporterSubmit(t *testing.T) {
	var mu sync.Mutex
	var got []report.VerifiedAuthorization
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		b, _ := report.ReadBody(r.Body)
		req, err := report.DecodeAuthorizationRequest(b)
		if err == nil && r.URL.Path == reporter.AuthorizationsPath {
			var v report.VerifiedAuthorization
			if v, err = req.Verify(); err == nil {
				got = append(got, v)
				_, _ = w.Write([]byte(`{"schemaVersion":"1","status":"accepted","code":"accepted"}`))
				return
			}
		}
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"schemaVersion":"1","status":"rejected","code":"malformed"}`))
	}))
	defer srv.Close()
	dir := t.TempDir()
	env := map[string]string{config.EnvOperatorKeyFile: writeKey(t, dir, 1, 0o600), config.EnvIndexerIngestURL: srv.URL}
	stdout, err := runAuthorize(t, env, "--chain-id", "8453", "--vault", vectorVault, "--grants", "1,2", "--out",
		filepath.Join(dir, "a.json"), "--reporter", vectorReporter, "--expires-at", vectorExpiry, "--submit")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].Authorization.Reporter != common.HexToAddress(vectorReporter) ||
		strings.Count(stdout, "submit accepted (accepted)") != 2 || strings.Contains(stdout, strings.TrimPrefix(srv.URL, "http://")) {
		t.Fatalf("submitted %d, stdout %q", len(got), stdout)
	}
}

// authorize-reporter --submit explains each answer by its reporter.ClassifyAuthorization class, for revocations and
// authorizations alike. A final rejection (the signed content will never be stored) tells the owner to sign again and
// says the farmhand does not retry it during a run but submits it once at each startup. A refusal a new signature
// cannot fix (a bodyless 4xx from a wrong URL or a proxy, unsupported-chain, malformed, payload-too-large,
// bad-signature, signer-mismatch, or an unknown code) tells the owner to fix the configuration and never to sign
// again. unknown-vault, from an indexer still
// catching up, is described like a request without an answer. Every revocation the indexer did not store says the
// old reporter is STILL AUTHORIZED, except a request without an answer, which the farmhand keeps submitting.
func TestAuthorizeReporterSubmitExplainsEachAnswer(t *testing.T) {
	type answer struct {
		httpStatus int
		body       string // empty: a bodyless reply
	}
	rejected := func(httpStatus int, code string) answer {
		return answer{httpStatus, `{"schemaVersion":"1","status":"rejected","code":"` + code + `"}`}
	}
	// Phrases each class's message must hold.
	finalRevoke := []string{"1 of 1 revocations were REJECTED", "not in effect", "old reporter is STILL AUTHORIZED",
		"does not retry them during a run", "submits them once at each startup while they stay in the file",
		"--revoke: for stale-nonce, with a --nonce above the indexer's nonce",
		"for operator-mismatch, signed by the grant's current on-chain operator", "restart the farmhand"}
	finalAuth := []string{"1 of 1 authorizations were REJECTED", "does not retry them during a run",
		"submits them once at each startup while they stay in the file", "Sign a new authorization",
		"with a --nonce above the indexer's", "for operator-mismatch, signed by the grant's current on-chain operator",
		"for authorization-expired, with a later expiry", "restart the farmhand"}
	misRevoke := []string{"1 of 1 revocations were NOT STORED", "a new signature cannot fix", "old reporter is STILL AUTHORIZED",
		"Do not sign a new revocation", "Check that INDEXER_INGEST_URL", "before each queued tick",
		"the request was altered on the way or the indexer verifies differently (check the indexer version and any proxy)"}
	misAuth := []string{"1 of 1 authorizations were NOT STORED", "a new signature cannot fix", "Do not sign a new authorization",
		"Check that INDEXER_INGEST_URL", "before each report for the grant",
		"the request was altered on the way or the indexer verifies differently (check the indexer version and any proxy)"}
	noneRevoke := []string{"1 of 1 revocations got no answer", "submits them again at startup and before each queued tick"}
	noneAuth := []string{"1 of 1 authorizations got no answer", "submits them again before each report for the grant"}
	catchUp := []string{"refused with unknown-vault", "catches up"}
	// Advice to sign again, which only a final rejection may give.
	signAgain := []string{"--nonce above", "Sign a new", "on-chain operator", "operator key", "restart the farmhand"}

	type class struct {
		revoke, auth []string // phrases for --revoke and for an authorization
		markers      []string // phrases no other class's message may hold
		line         string   // per-grant line suffix for an authorization; "" for none
		lineRevoke   string
	}
	final := class{finalRevoke, finalAuth, []string{"were REJECTED", "does not retry them during a run"},
		": authorization REJECTED", ": revocation REJECTED, the old reporter is STILL AUTHORIZED at the indexer for this grant"}
	mis := class{misRevoke, misAuth, []string{"were NOT STORED", "Do not sign a new", "fix the indexer configuration"},
		": authorization NOT STORED; fix the indexer configuration",
		": revocation NOT STORED, the old reporter is STILL AUTHORIZED at the indexer for this grant; fix the indexer configuration"}
	none := class{noneRevoke, noneAuth, []string{"got no answer"}, "", ""}
	classes := []class{final, mis, none}
	for _, tc := range []struct {
		name string
		a    answer
		c    class
		line string // the start of the per-grant line
	}{
		{"stale-nonce", rejected(409, "stale-nonce"), final, "submit rejected (stale-nonce)"},
		{"operator-mismatch", rejected(403, "operator-mismatch"), final, "submit rejected (operator-mismatch)"},
		{"authorization-expired", rejected(403, "authorization-expired"), final, "submit rejected (authorization-expired)"},
		{"unsupported-chain", rejected(400, "unsupported-chain"), mis, "submit rejected (unsupported-chain)"},
		{"malformed", rejected(400, "malformed"), mis, "submit rejected (malformed)"},
		{"payload-too-large", rejected(413, "payload-too-large"), mis, "submit rejected (payload-too-large)"},
		{"signer-mismatch", rejected(403, "signer-mismatch"), mis, "submit rejected (signer-mismatch)"},
		{"bad-signature", rejected(403, "bad-signature"), mis, "submit rejected (bad-signature)"},
		{"unknown code", rejected(400, "grant-revoked"), mis, "submit rejected (grant-revoked)"},
		{"bodyless 404", answer{404, ""}, mis, "submit rejected [http-404]"},
		{"bodyless 401", answer{401, ""}, mis, "submit rejected [http-401]"},
		{"unknown-vault", rejected(404, "unknown-vault"), none,
			"submit rejected (unknown-vault): the indexer does not know this vault yet"},
		{"no answer", answer{503, `{"schemaVersion":"1","status":"retry","code":"unavailable"}`}, none,
			"submit failed (unavailable) [http-503]"},
	} {
		for _, revoke := range []bool{true, false} {
			if tc.name == "no answer" && !revoke {
				continue // slow (client backoff); the authorization path shares the code
			}
			name := tc.name + "/authorization"
			if revoke {
				name = tc.name + "/revocation"
			}
			t.Run(name, func(t *testing.T) {
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					_, _ = report.ReadBody(r.Body)
					if tc.a.body != "" {
						w.Header().Set("Content-Type", "application/json")
					}
					w.WriteHeader(tc.a.httpStatus)
					_, _ = w.Write([]byte(tc.a.body))
				}))
				defer srv.Close()
				dir := t.TempDir()
				env := map[string]string{config.EnvOperatorKeyFile: writeKey(t, dir, 1, 0o600), config.EnvIndexerIngestURL: srv.URL}
				out := filepath.Join(dir, "a.json")
				args := []string{"--chain-id", "8453", "--vault", vectorVault, "--grants", "1", "--out", out, "--submit"}
				want, line := tc.c.auth, tc.line+tc.c.line
				if revoke {
					args = append(args, "--revoke")
					want, line = tc.c.revoke, tc.line+tc.c.lineRevoke
				} else {
					args = append(args, "--reporter", vectorReporter, "--expires-at", vectorExpiry)
				}
				if tc.name == "unknown-vault" {
					want = append(append([]string(nil), want...), catchUp...)
				}
				stdout, err := runAuthorize(t, env, args...)
				if err == nil {
					t.Fatal("--submit succeeded")
				}
				msg := err.Error()
				for _, w := range want {
					if !strings.Contains(msg, w) {
						t.Errorf("error lacks %q: %s", w, msg)
					}
				}
				for _, other := range classes {
					if other.line == tc.c.line {
						continue
					}
					for _, p := range other.markers {
						if strings.Contains(msg, p) || strings.Contains(stdout, p) {
							t.Errorf("output holds another class's %q: %s\n%s", p, msg, stdout)
						}
					}
				}
				if tc.c.line != final.line {
					for _, p := range signAgain {
						if strings.Contains(msg, p) {
							t.Errorf("error advises signing again (%q): %s", p, msg)
						}
					}
				}
				if (tc.c.line == none.line) == strings.Contains(msg+stdout, "STILL AUTHORIZED") && revoke {
					t.Errorf("STILL AUTHORIZED is wrong for this class:\n%s\n%s", msg, stdout)
				}
				if strings.Count(stdout, "grant 1: "+line+"\n") != 1 {
					t.Errorf("stdout lacks the line %q:\n%s", "grant 1: "+line, stdout)
				}
				if host := strings.TrimPrefix(srv.URL, "http://"); strings.Contains(msg, host) || strings.Contains(stdout, host) {
					t.Error("output carries the indexer address")
				}
				if reqs := fileRequests(t, out); len(reqs) != 1 {
					t.Fatalf("file holds %d entries", len(reqs))
				}
			})
		}
	}
}

func reportingConfig(t *testing.T, dir, keyFile, authFile, url string) config.Config {
	t.Helper()
	return config.Config{
		Chain: config.Chain{ChainID: 8453},
		Params: params.StockTrader{ChainID: 8453, Vault: common.HexToAddress(vectorVault),
			GrantIDs: params.GrantIDs{Buy: big.NewInt(1)}},
		AuditLog:  filepath.Join(dir, "farmhand-audit.jsonl"),
		Reporting: config.Reporting{KeyFile: keyFile, AuthorizationFile: authFile, IngestURL: url},
	}
}

// The farmhand refuses to start reporting when REPORTER_KEY_FILE holds the operator key.
func TestStartReporterRefusesOperatorKey(t *testing.T) {
	dir := t.TempDir()
	opFile := writeKey(t, dir, 1, 0o600)
	authFile := filepath.Join(dir, "auth.json")
	if _, err := runAuthorize(t, map[string]string{config.EnvOperatorKeyFile: opFile}, "--chain-id", "8453", "--vault", vectorVault,
		"--grants", "1", "--out", authFile, "--reporter", vectorReporter, "--expires-at", vectorExpiry); err != nil {
		t.Fatal(err)
	}
	operator := common.HexToAddress(vectorOperator)
	logger := slog.New(slog.DiscardHandler)
	red := &redact.Redactor{}
	url := "http://100.101.102.103:8081"

	_, err := startReporter(reportingConfig(t, dir, opFile, authFile, url), operator, nil, red, logger)
	if err == nil || !strings.Contains(err.Error(), "operator key") {
		t.Fatalf("operator key accepted as reporter key: %v", err)
	}

	repFile := writeKey(t, dir, 2, 0o600)
	_ = os.Chmod(repFile, 0o644)
	if _, err := startReporter(reportingConfig(t, dir, repFile, authFile, url), operator, nil, red, logger); err == nil {
		t.Fatal("group-readable reporter key accepted")
	}
	_ = os.Chmod(repFile, 0o600)
	rep, err := startReporter(reportingConfig(t, dir, repFile, authFile, url), operator, nil, red, logger)
	if err != nil {
		t.Fatal(err)
	}
	if rep.Address() != common.HexToAddress(vectorReporter) {
		t.Fatal("reporter address")
	}
	if got := red.String("dial tcp 100.101.102.103:8081: refused"); strings.Contains(got, "100.101.102.103") {
		t.Fatalf("ingest address not redacted: %s", got)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	_ = rep.Close(ctx)

	// An authorization signed by another operator is refused.
	if _, err := startReporter(reportingConfig(t, dir, repFile, authFile, url), common.HexToAddress(vectorReporter[:41]+"0"), nil, red, logger); err == nil {
		t.Fatal("authorization for another operator accepted")
	}

	// After a revocation there is nothing to report; run turns reporting off instead of refusing to trade, but the
	// reporter still delivers the revocation.
	if _, err := runAuthorize(t, map[string]string{config.EnvOperatorKeyFile: opFile}, "--chain-id", "8453", "--vault", vectorVault,
		"--grants", "1", "--out", authFile, "--revoke"); err != nil {
		t.Fatal(err)
	}
	rep, err = startReporter(reportingConfig(t, dir, repFile, authFile, url), operator, nil, red, logger)
	if err != nil || rep.Reporting() {
		t.Fatalf("revoked file: %v", err)
	}
	ctx2, cancel2 := context.WithTimeout(context.Background(), time.Millisecond)
	defer cancel2()
	_ = rep.Close(ctx2)
}

// A reporter change on some grants of a file that authorizes the old reporter on others would leave a mixed file
// that no farmhand accepts, so it is refused; covering every authorized grant, or renewing the same reporter on a
// subset, is accepted.
func TestAuthorizeReporterRotationMustCoverEveryAuthorizedGrant(t *testing.T) {
	dir := t.TempDir()
	out := filepath.Join(dir, "auth.json")
	env := map[string]string{config.EnvOperatorKeyFile: writeKey(t, dir, 1, 0o600)}
	other := "0x90F79bf6EB2c4f870365E785982E1f101E93b906" // anvil account 3's address
	run := func(grants, rep string) error {
		_, err := runAuthorize(t, env, "--chain-id", "8453", "--vault", vectorVault, "--grants", grants, "--out", out,
			"--reporter", rep, "--expires-at", vectorExpiry)
		return err
	}
	read := func() []reporter.SignedAuthorization {
		auths, err := reporter.ReadAuthorizations(out)
		if err != nil {
			t.Fatal(err)
		}
		return auths
	}
	if err := run("1,2", vectorReporter); err != nil {
		t.Fatal(err)
	}
	before, _ := os.ReadFile(out)

	err := run("1", other)
	if err == nil || !strings.Contains(err.Error(), "grants 2") {
		t.Fatalf("partial rotation accepted: %v", err)
	}
	if after, _ := os.ReadFile(out); !bytes.Equal(before, after) {
		t.Fatal("a refused rotation changed the file")
	}

	// Renewing the same reporter on one grant keeps the file usable.
	if err := run("1", vectorReporter); err != nil {
		t.Fatal(err)
	}
	if a := read(); a[0].Authorization.Nonce != 2 || a[1].Authorization.Nonce != 1 {
		t.Fatalf("renewal nonces %d %d", a[0].Authorization.Nonce, a[1].Authorization.Nonce)
	}

	// After grant 2 is revoked, a rotation on grant 1 alone covers every authorized grant.
	if _, err := runAuthorize(t, env, "--chain-id", "8453", "--vault", vectorVault, "--grants", "2", "--out", out, "--revoke"); err != nil {
		t.Fatal(err)
	}
	if err := run("1", other); err != nil {
		t.Fatal(err)
	}
	a := read()
	if a[0].Authorization.Reporter != common.HexToAddress(other) || a[0].Authorization.Nonce != 3 || !a[1].Authorization.IsRevocation() {
		t.Fatalf("rotation %+v", a)
	}

	// A rotation that names every grant is accepted, and the farmhand accepts the resulting file.
	if err := run("1,2", vectorReporter); err != nil {
		t.Fatal(err)
	}
	a = read()
	for _, x := range a {
		if x.Authorization.Reporter != common.HexToAddress(vectorReporter) || x.Authorization.Nonce != 4 {
			t.Fatalf("full rotation %+v", x.Authorization)
		}
	}
	repFile := writeKey(t, dir, 2, 0o600)
	cfg := reportingConfig(t, dir, repFile, out, "http://100.101.102.103:8081")
	cfg.Params.GrantIDs.Sell = big.NewInt(2)
	rep, err := startReporter(cfg, common.HexToAddress(vectorOperator), nil, &redact.Redactor{}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatalf("farmhand refused the rotated file: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Millisecond)
	defer cancel()
	_ = rep.Close(ctx)
}

// startReporter logs one consistent state: enabled when a configured grant is reported, and off, without an
// "enabled" line, when the file only revokes.
func TestStartReporterLogsReportingState(t *testing.T) {
	dir := t.TempDir()
	opEnv := map[string]string{config.EnvOperatorKeyFile: writeKey(t, dir, 1, 0o600)}
	repFile := writeKey(t, dir, 2, 0o600)
	authFile := filepath.Join(dir, "auth.json")
	base := []string{"--chain-id", "8453", "--vault", vectorVault, "--grants", "1", "--out", authFile}
	start := func() string {
		var buf bytes.Buffer
		rep, err := startReporter(reportingConfig(t, dir, repFile, authFile, "http://100.101.102.103:8081"),
			common.HexToAddress(vectorOperator), nil, &redact.Redactor{}, slog.New(slog.NewTextHandler(&buf, nil)))
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), time.Millisecond)
		defer cancel()
		_ = rep.Close(ctx)
		return buf.String()
	}
	if _, err := runAuthorize(t, opEnv, append(base, "--reporter", vectorReporter, "--expires-at", vectorExpiry)...); err != nil {
		t.Fatal(err)
	}
	if out := start(); !strings.Contains(out, "signed reporting enabled") || strings.Contains(out, "is off") {
		t.Fatalf("authorized file logged:\n%s", out)
	}
	if _, err := runAuthorize(t, opEnv, append(base, "--revoke")...); err != nil {
		t.Fatal(err)
	}
	if out := start(); strings.Contains(out, "enabled") || !strings.Contains(out, "signed reporting is off") {
		t.Fatalf("revoked file logged:\n%s", out)
	}
}
