package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/accounts/keystore"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/config"
)

// writeKeystore encrypts anvil dev account i (a public test key) into a throwaway keystore with light scrypt
// parameters, and writes its password file.
func writeKeystore(t *testing.T, i int, password string) (ksPath, pwPath string) {
	t.Helper()
	k, err := crypto.HexToECDSA(anvilDevAccounts[i])
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	acc, err := keystore.NewKeyStore(dir, keystore.LightScryptN, keystore.LightScryptP).ImportECDSA(k, password)
	if err != nil {
		t.Fatal(err)
	}
	pwPath = filepath.Join(t.TempDir(), "password")
	if err := os.WriteFile(pwPath, []byte(password+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return acc.URL.Path, pwPath
}

// authorize-reporter signs with a keystore operator key exactly as with the hex key file.
func TestAuthorizeReporterWithKeystore(t *testing.T) {
	want := vectorRequests(t)
	ks, pw := writeKeystore(t, 1, "throwaway test password")
	out := filepath.Join(t.TempDir(), "auth.json")
	env := map[string]string{config.EnvOperatorKeystoreFile: ks, config.EnvOperatorPasswordFile: pw}
	stdout, err := runAuthorize(t, env, "--chain-id", "8453", "--vault", vectorVault, "--grants", "1", "--out", out,
		"--reporter", vectorReporter, "--expires-at", vectorExpiry)
	if err != nil {
		t.Fatal(err)
	}
	if got := fileRequests(t, out); len(got) != 1 || !bytes.Equal(got[0], want[0]) {
		t.Fatalf("keystore authorization differs from the vector:\n got %s\nwant %s", got[0], want[0])
	}
	if strings.Contains(stdout, anvilDevAccounts[1]) || strings.Contains(stdout, "throwaway test password") {
		t.Fatal("stdout leaks key material")
	}

	// A wrong password or a mixed configuration stops before signing.
	bad := filepath.Join(t.TempDir(), "bad")
	_ = os.WriteFile(bad, []byte("wrong\n"), 0o600)
	for name, e := range map[string]map[string]string{
		"wrong password": {config.EnvOperatorKeystoreFile: ks, config.EnvOperatorPasswordFile: bad},
		"no password":    {config.EnvOperatorKeystoreFile: ks},
		"mixed":          {config.EnvOperatorKeystoreFile: ks, config.EnvOperatorPasswordFile: pw, config.EnvOperatorKeyFile: writeKey(t, t.TempDir(), 1, 0o600)},
	} {
		fresh := filepath.Join(t.TempDir(), "never.json")
		_, err := runAuthorize(t, e, "--chain-id", "8453", "--vault", vectorVault, "--grants", "1", "--out", fresh,
			"--reporter", vectorReporter, "--expires-at", vectorExpiry)
		if err == nil {
			t.Fatalf("%s: signed", name)
		}
		if strings.Contains(err.Error(), "throwaway test password") || strings.Contains(err.Error(), anvilDevAccounts[1]) {
			t.Fatalf("%s: error leaks secrets", name)
		}
		if _, statErr := os.Stat(fresh); statErr == nil {
			t.Fatalf("%s: wrote an authorization file", name)
		}
	}
}
