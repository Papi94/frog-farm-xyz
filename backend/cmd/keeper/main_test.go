package main

import (
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/accounts/keystore"
	"github.com/ethereum/go-ethereum/crypto"
)

func writeFile(t *testing.T, dir, name, body string, mode os.FileMode) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte(body), mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(p, mode); err != nil {
		t.Fatal(err)
	}
	return p
}

const validConfig = `{"chainId":84532,"vaults":[{"address":"0x5FbDB2315678afecb367f032d93F642f64180aa3","startBlock":10}],
"maxFeePerGasWei":"2000000000","maxGas":800000,"minBalanceWei":"100000000000000","opStack":true}`

func TestLoadConfig(t *testing.T) {
	dir := t.TempDir()
	c, fee, bal, err := LoadConfig(writeFile(t, dir, "ok.json", validConfig, 0o644))
	if err != nil || c.ChainID != 84532 || len(c.Vaults) != 1 || fee.Int64() != 2e9 || bal.Int64() != 1e14 {
		t.Fatalf("%+v %v %v %v", c, fee, bal, err)
	}
	for name, body := range map[string]string{
		"unknown field": strings.Replace(validConfig, `"opStack":true`, `"opStack":true,"operatorKey":"x"`, 1),
		"no vaults":     strings.Replace(validConfig, `[{"address":"0x5FbDB2315678afecb367f032d93F642f64180aa3","startBlock":10}]`, `[]`, 1),
		"no fee cap":    strings.Replace(validConfig, `"2000000000"`, `"0"`, 1),
		"huge gas":      strings.Replace(validConfig, `800000`, `9000000`, 1),
		"no chain":      strings.Replace(validConfig, `84532`, `0`, 1),
	} {
		if _, _, _, err := LoadConfig(writeFile(t, dir, "bad.json", body, 0o644)); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
}

func TestLoadKey(t *testing.T) {
	dir := t.TempDir()
	// A throwaway key generated for this test.
	priv, err := crypto.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	devKey := hex.EncodeToString(crypto.FromECDSA(priv))
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

	keyFile := writeFile(t, dir, "k", devKey+"\n", 0o600)
	k, err := LoadKey(env(map[string]string{EnvKeyFile: keyFile}))
	if err != nil || k == nil {
		t.Fatal(err)
	}
	open := writeFile(t, dir, "k2", devKey, 0o644)
	if _, err := LoadKey(env(map[string]string{EnvKeyFile: open})); err == nil || strings.Contains(err.Error(), devKey) {
		t.Fatalf("group-readable key: %v", err)
	}
	if k, err := LoadKey(env(nil)); k != nil || err != nil {
		t.Fatal("no key configured should be nil, nil")
	}
	if _, err := LoadKey(env(map[string]string{EnvKeyFile: keyFile, EnvKeystoreFile: "x", EnvPasswordFile: "y"})); err == nil {
		t.Fatal("both key sources accepted")
	}
	if _, err := LoadKey(env(map[string]string{EnvKeystoreFile: "x"})); err == nil {
		t.Fatal("keystore without password accepted")
	}

	// A keystore encrypted with light scrypt parameters for speed.
	blob, err := keystore.EncryptKey(&keystore.Key{Address: crypto.PubkeyToAddress(priv.PublicKey), PrivateKey: priv},
		"correct horse", keystore.LightScryptN, keystore.LightScryptP)
	if err != nil {
		t.Fatal(err)
	}
	ks := writeFile(t, dir, "ks.json", string(blob), 0o600)
	pw := writeFile(t, dir, "pw", "correct horse\n", 0o600)
	got, err := LoadKey(env(map[string]string{EnvKeystoreFile: ks, EnvPasswordFile: pw}))
	if err != nil || hex.EncodeToString(crypto.FromECDSA(got)) != devKey {
		t.Fatalf("keystore: %v", err)
	}
	bad := writeFile(t, dir, "pw2", "wrong", 0o600)
	if _, err := LoadKey(env(map[string]string{EnvKeystoreFile: ks, EnvPasswordFile: bad})); err == nil || strings.Contains(err.Error(), "wrong") {
		t.Fatalf("wrong password: %v", err)
	}
}

func TestCheckListen(t *testing.T) {
	for _, ok := range []string{"127.0.0.1:8090", "localhost:8090", "100.101.102.103:8090", "[::1]:8090"} {
		if err := CheckListen(ok); err != nil {
			t.Errorf("%s: %v", ok, err)
		}
	}
	for _, bad := range []string{":8090", "0.0.0.0:8090", "203.0.113.5:8090", "keeper.example:8090", "8090"} {
		if err := CheckListen(bad); err == nil {
			t.Errorf("%s accepted", bad)
		}
	}
}

func TestHealthEndpoint(t *testing.T) {
	h := &healthState{}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("before a heartbeat: %d", rec.Code)
	}
	h.set([]byte(`{"payload":"x","signature":"0x"}`))
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if rec.Code != http.StatusOK || rec.Body.String() != `{"payload":"x","signature":"0x"}` {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	for _, r := range []*http.Request{httptest.NewRequest(http.MethodPost, "/healthz", nil), httptest.NewRequest(http.MethodGet, "/", nil)} {
		rec = httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		if rec.Code != http.StatusNotFound {
			t.Errorf("%s %s: %d", r.Method, r.URL.Path, rec.Code)
		}
	}
}

func TestRunRefusals(t *testing.T) {
	dir := t.TempDir()
	cfg := writeFile(t, dir, "c.json", validConfig, 0o644)
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	cases := map[string]struct {
		args []string
		env  map[string]string
		want string
	}{
		"no config":     {nil, nil, "--config"},
		"fast interval": {[]string{"--config", cfg, "--interval", "1s"}, nil, "--interval"},
		"public listen": {[]string{"--config", cfg, "--listen", "0.0.0.0:8090"}, nil, "--listen"},
		"no rpc":        {[]string{"--config", cfg}, nil, EnvRPCURL},
		"plain http":    {[]string{"--config", cfg}, map[string]string{EnvRPCURL: "http://rpc.example.com"}, "https"},
		"no key":        {[]string{"--config", cfg}, map[string]string{EnvRPCURL: "https://rpc.example.com/v2/secretpart1234567890"}, EnvKeyFile},
	}
	for name, c := range cases {
		err := run(c.args, env(c.env))
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: %v", name, err)
		}
		if err != nil && strings.Contains(err.Error(), "secretpart") {
			t.Errorf("%s: error leaks the RPC URL", name)
		}
	}
}
