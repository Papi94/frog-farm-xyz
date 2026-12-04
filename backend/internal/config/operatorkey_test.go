package config

import (
	"crypto/ecdsa"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/accounts/keystore"
	"github.com/ethereum/go-ethereum/crypto"
)

// throwawayKeystore stores a freshly generated key, encrypted with password, in a temp dir. It uses light scrypt
// parameters so tests stay fast; decryption reads the parameters from the file either way.
func throwawayKeystore(t *testing.T, password string, mode os.FileMode) (string, *ecdsa.PrivateKey) {
	t.Helper()
	acc, err := keystore.StoreKey(t.TempDir(), password, keystore.LightScryptN, keystore.LightScryptP)
	if err != nil {
		t.Fatal(err)
	}
	p := acc.URL.Path
	blob, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	k, err := keystore.DecryptKey(blob, password)
	if err != nil || k.Address != acc.Address {
		t.Fatalf("throwaway keystore: %v", err)
	}
	if err := os.Chmod(p, mode); err != nil {
		t.Fatal(err)
	}
	return p, k.PrivateKey
}

func writeFile(t *testing.T, content string, mode os.FileMode) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "password")
	if err := os.WriteFile(p, []byte(content), mode); err != nil {
		t.Fatal(err)
	}
	return p
}

const testPassword = "correct horse battery staple"

func TestReadKeystore(t *testing.T) {
	ks, k := throwawayKeystore(t, testPassword, 0o600)
	want := crypto.PubkeyToAddress(k.PublicKey)
	for name, content := range map[string]string{
		"plain":            testPassword,
		"trailing newline": testPassword + "\n",
		"trailing CRLF":    testPassword + "\r\n",
	} {
		got, err := ReadKeystore(ks, writeFile(t, content, 0o600))
		if err != nil || crypto.PubkeyToAddress(got.PublicKey) != want {
			t.Fatalf("%s: %v", name, err)
		}
	}
	// systemd LoadCredential= files are 0400.
	if err := os.Chmod(ks, 0o400); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadKeystore(ks, writeFile(t, testPassword, 0o400)); err != nil {
		t.Fatalf("0400 credentials: %v", err)
	}
	// Spaces are part of the password.
	spaced, _ := throwawayKeystore(t, " "+testPassword+" ", 0o600)
	if _, err := ReadKeystore(spaced, writeFile(t, " "+testPassword+" \n", 0o600)); err != nil {
		t.Fatalf("spaces trimmed from password: %v", err)
	}
	if _, err := ReadKeystore(spaced, writeFile(t, testPassword, 0o600)); err == nil {
		t.Fatal("trimmed password decrypted a spaced keystore")
	}
}

func TestReadKeystoreRejects(t *testing.T) {
	ks, k := throwawayKeystore(t, testPassword, 0o600)
	priv := hex.EncodeToString(crypto.FromECDSA(k))
	readable, _ := throwawayKeystore(t, testPassword, 0o644)
	blob, _ := os.ReadFile(ks)
	var m map[string]any
	_ = json.Unmarshal(blob, &m)
	m["address"] = "0000000000000000000000000000000000000001"
	wrongAddr, _ := json.Marshal(m)
	wrongAddrPath := writeFile(t, string(wrongAddr), 0o600)
	cases := map[string]struct{ ks, pw, want string }{
		"wrong password":        {ks, writeFile(t, "not the password", 0o600), "decrypt keystore"},
		"readable keystore":     {readable, writeFile(t, testPassword, 0o600), "readable by other users"},
		"readable password":     {ks, writeFile(t, testPassword, 0o640), "readable by other users"},
		"empty password":        {ks, writeFile(t, "\n", 0o600), "password file is empty"},
		"missing keystore":      {filepath.Join(t.TempDir(), "nope"), writeFile(t, testPassword, 0o600), EnvOperatorKeystoreFile},
		"not JSON":              {writeFile(t, priv, 0o600), writeFile(t, testPassword, 0o600), "not a JSON keystore"},
		"address field differs": {wrongAddrPath, writeFile(t, testPassword, 0o600), "address field does not match"},
		"directory":             {t.TempDir(), writeFile(t, testPassword, 0o600), "not a regular file"},
	}
	for name, c := range cases {
		_, err := ReadKeystore(c.ks, c.pw)
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Fatalf("%s: err %v, want %q", name, err, c.want)
		}
		for _, s := range []string{testPassword, priv, "not the password"} {
			if strings.Contains(fmt.Sprintf("%v %+v", err, err), s) {
				t.Fatalf("%s: error leaks secret material", name)
			}
		}
	}
}

func TestOperatorKeyFromEnv(t *testing.T) {
	ks, k := throwawayKeystore(t, testPassword, 0o600)
	pw := writeFile(t, testPassword+"\n", 0o600)
	keyFile := writeFile(t, hex.EncodeToString(crypto.FromECDSA(k)), 0o600)

	src, err := OperatorKeyFromEnv(env(map[string]string{EnvOperatorKeystoreFile: ks, EnvOperatorPasswordFile: pw}))
	if err != nil || !src.IsSet() || src.Source() != EnvOperatorKeystoreFile {
		t.Fatalf("keystore source %+v %v", src, err)
	}
	got, err := src.Load()
	if err != nil || crypto.PubkeyToAddress(got.PublicKey) != crypto.PubkeyToAddress(k.PublicKey) {
		t.Fatalf("load: %v", err)
	}
	src, err = OperatorKeyFromEnv(env(map[string]string{EnvOperatorKeyFile: keyFile}))
	if err != nil || src.Source() != EnvOperatorKeyFile {
		t.Fatalf("hex source %+v %v", src, err)
	}
	if got, err := src.Load(); err != nil || crypto.PubkeyToAddress(got.PublicKey) != crypto.PubkeyToAddress(k.PublicKey) {
		t.Fatalf("hex load: %v", err)
	}
	if src, err := OperatorKeyFromEnv(env(nil)); err != nil || src.IsSet() {
		t.Fatalf("unset: %+v %v", src, err)
	} else if _, err := src.Load(); err == nil {
		t.Fatal("loaded an unset key")
	}
	for name, m := range map[string]map[string]string{
		"hex and keystore":      {EnvOperatorKeyFile: keyFile, EnvOperatorKeystoreFile: ks, EnvOperatorPasswordFile: pw},
		"hex and password":      {EnvOperatorKeyFile: keyFile, EnvOperatorPasswordFile: pw},
		"keystore, no password": {EnvOperatorKeystoreFile: ks},
		"password, no keystore": {EnvOperatorPasswordFile: pw},
	} {
		if _, err := OperatorKeyFromEnv(env(m)); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
	// Load applies the same rules.
	if _, err := Load(Paths{ChainConfig: chainPath, Params: paramsPath}, env(map[string]string{
		EnvTypesafeAPIKey: testAPIKey, EnvOperatorKeystoreFile: ks,
	})); err == nil {
		t.Fatal("config accepted a keystore without a password file")
	}
	cfg, err := Load(Paths{ChainConfig: chainPath, Params: paramsPath}, env(map[string]string{
		EnvTypesafeAPIKey: testAPIKey, EnvOperatorKeystoreFile: ks, EnvOperatorPasswordFile: pw,
	}))
	if err != nil || cfg.OperatorKey.KeystoreFile != ks || cfg.OperatorKey.PasswordFile != pw {
		t.Fatalf("config operator key %+v %v", cfg.OperatorKey, err)
	}
}

// systemd 259 exposes LoadCredential= files as 0440. They are accepted only inside $CREDENTIALS_DIRECTORY; the same
// mode anywhere else, any other group or world bit, and a symlink from the directory to a file outside it are refused.
func TestSystemdCredentialMode(t *testing.T) {
	creds := t.TempDir()
	outside := t.TempDir()
	write := func(dir, name, content string, mode os.FileMode) string {
		t.Helper()
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(p, mode); err != nil {
			t.Fatal(err)
		}
		return p
	}
	key := strings.Repeat("ab", 32)
	inside := write(creds, "openrouter.key", "sk-test-credential\n", 0o440)
	insideKey := write(creds, "operator.key", key, 0o440)
	other := write(outside, "openrouter.key", "sk-test-credential\n", 0o440)
	link := filepath.Join(creds, "link.key")
	if err := os.Symlink(other, link); err != nil {
		t.Fatal(err)
	}
	groupWrite := write(creds, "gw.key", "x", 0o460)
	world := write(creds, "world.key", "x", 0o444)

	t.Setenv(EnvCredentialsDirectory, "")
	if _, err := ReadSecretFile(inside); err == nil {
		t.Fatal("0440 accepted without CREDENTIALS_DIRECTORY")
	}

	t.Setenv(EnvCredentialsDirectory, creds)
	if b, err := ReadSecretFile(inside); err != nil || string(b) != "sk-test-credential" {
		t.Fatalf("0440 credential inside CREDENTIALS_DIRECTORY: %q %v", b, err)
	}
	if _, err := ReadKeyFile(insideKey); err != nil {
		t.Fatalf("0440 key credential: %v", err)
	}
	for name, p := range map[string]string{"outside": other, "symlink out": link, "group write": groupWrite, "world read": world} {
		if _, err := ReadSecretFile(p); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	// A relative CREDENTIALS_DIRECTORY is not trusted.
	t.Setenv(EnvCredentialsDirectory, "relative/dir")
	if _, err := ReadSecretFile(inside); err == nil {
		t.Fatal("relative CREDENTIALS_DIRECTORY trusted")
	}
	// 0600 files keep working anywhere.
	if _, err := ReadSecretFile(write(outside, "ok.key", "v", 0o600)); err != nil {
		t.Fatal(err)
	}
}
