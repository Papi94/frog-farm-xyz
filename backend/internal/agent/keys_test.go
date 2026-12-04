package agent

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/crypto"
)

func writeKey(t *testing.T, dir, name string) (string, string) {
	t.Helper()
	k, err := crypto.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	hexKey := fmt.Sprintf("%x", crypto.FromECDSA(k))
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte(hexKey+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return p, hexKey
}

func TestLoadKeys(t *testing.T) {
	env := map[string]string{}
	getenv := func(k string) string { return env[k] }
	k, err := LoadKeys(getenv)
	if err != nil || k.Operator() != nil || k.Reporter() != nil {
		t.Fatalf("key-free: %v %v", k, err)
	}
	dir := t.TempDir()
	op, opHex := writeKey(t, dir, "op")
	rp, rpHex := writeKey(t, dir, "rp")
	env["OPERATOR_KEY_FILE"], env["REPORTER_KEY_FILE"] = op, rp
	if k, err = LoadKeys(getenv); err != nil || k.Operator() == nil || k.Reporter() == nil {
		t.Fatalf("%v %v", k, err)
	}
	for _, s := range []string{k.String(), fmt.Sprintf("%v %+v %#v", k, k, k)} {
		if strings.Contains(s, opHex) || strings.Contains(s, rpHex) {
			t.Fatal("Keys formatting printed a key")
		}
	}
	env["REPORTER_KEYSTORE_FILE"] = rp
	if _, err := LoadKeys(getenv); err == nil {
		t.Fatal("reporter key file and keystore both accepted")
	}
	delete(env, "REPORTER_KEY_FILE")
	if _, err := LoadKeys(getenv); err == nil || !strings.Contains(err.Error(), "REPORTER_PASSWORD_FILE") {
		t.Fatalf("keystore without password: %v", err)
	}
	delete(env, "REPORTER_KEYSTORE_FILE")
	env["REPORTER_KEY_FILE"] = op
	if _, err := LoadKeys(getenv); err == nil {
		t.Fatal("operator key accepted as reporter key")
	}
}
