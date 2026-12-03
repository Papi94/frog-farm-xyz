package config

import (
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/crypto"
)

func TestReportingAllOrNothing(t *testing.T) {
	base := map[string]string{EnvTypesafeAPIKey: testAPIKey}
	load := func(extra map[string]string) (Config, error) {
		m := map[string]string{}
		for k, v := range base {
			m[k] = v
		}
		for k, v := range extra {
			m[k] = v
		}
		return Load(Paths{ChainConfig: chainPath, Params: paramsPath}, env(m))
	}
	cfg, err := load(nil)
	if err != nil || cfg.Reporting.Enabled() {
		t.Fatalf("reporting must default to off: %v %+v", err, cfg.Reporting)
	}
	all := map[string]string{
		EnvReporterKeyFile:           "/secure/reporter.key",
		EnvReporterAuthorizationFile: "/secure/reporter-authorization.json",
		EnvIndexerIngestURL:          "http://100.101.102.103:8081",
	}
	cfg, err = load(all)
	if err != nil || !cfg.Reporting.Enabled() || cfg.Reporting.IngestURL != all[EnvIndexerIngestURL] {
		t.Fatalf("full reporting config: %v %+v", err, cfg.Reporting)
	}
	for missing := range all {
		partial := map[string]string{}
		for k, v := range all {
			if k != missing {
				partial[k] = v
			}
		}
		_, err := load(partial)
		if err == nil || !strings.Contains(err.Error(), missing) {
			t.Errorf("without %s: %v", missing, err)
		}
	}
	bad := map[string]string{}
	for k, v := range all {
		bad[k] = v
	}
	bad[EnvIndexerIngestURL] = "http://indexer.example.invalid:8081"
	if _, err := load(bad); err == nil || strings.Contains(err.Error(), "indexer.example") {
		t.Fatalf("plain http to a public host: %v", err)
	}
}

func TestCheckIngestURL(t *testing.T) {
	ok := []string{
		"https://indexer.example.invalid",
		"https://indexer.example.invalid/frog",
		"http://localhost:8081",
		"http://127.0.0.1:8081",
		"http://[::1]:8081",
		"http://100.64.0.1:8081",
		"http://100.127.255.254",
	}
	for _, u := range ok {
		if err := CheckIngestURL(u); err != nil {
			t.Errorf("%s: %v", u, err)
		}
	}
	bad := []string{
		"",
		"indexer:8081",
		"ftp://100.64.0.1",
		"http://100.128.0.1:8081", // outside 100.64.0.0/10
		"http://100.63.255.255",
		"http://10.0.0.5:8081",
		"http://192.168.1.10",
		"http://indexer.tailnet.example.invalid",
		"https://user:pass@indexer.example.invalid",
		"https://indexer.example.invalid/?token=abc",
		"https://indexer.example.invalid/#frag",
		"https:///nohost",
	}
	for _, u := range bad {
		if err := CheckIngestURL(u); err == nil {
			t.Errorf("%q accepted", u)
		}
	}
}

func TestReadKeyFile(t *testing.T) {
	dir := t.TempDir()
	k, _ := crypto.GenerateKey()
	p := filepath.Join(dir, "reporter.key")
	if err := os.WriteFile(p, []byte("0x"+hex.EncodeToString(crypto.FromECDSA(k))+"\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadKeyFile(p); err == nil {
		t.Fatal("group-readable key file accepted")
	}
	_ = os.Chmod(p, 0o600)
	got, err := ReadKeyFile(p)
	if err != nil || crypto.PubkeyToAddress(got.PublicKey) != crypto.PubkeyToAddress(k.PublicKey) {
		t.Fatalf("read key: %v", err)
	}
	for _, body := range []string{"not-a-key", "0x1234", strings.Repeat("00", 32)} {
		_ = os.WriteFile(p, []byte(body), 0o600)
		if _, err := ReadKeyFile(p); err == nil {
			t.Errorf("bad key %q accepted", body[:4])
		} else if strings.Contains(err.Error(), body) {
			t.Error("error quotes the key file")
		}
	}
}
