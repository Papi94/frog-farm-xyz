package reporter

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/crypto"
)

func TestAuthorizationFileRoundTrip(t *testing.T) {
	op, rep := devKey(t, 1), devKey(t, 2)
	repAddr := crypto.PubkeyToAddress(rep.PublicKey)
	auths := []SignedAuthorization{signAuth(t, op, 2, repAddr, 3, 2000000000), signAuth(t, op, 1, repAddr, 1, 2000000000)}
	b, err := EncodeAuthorizations(auths)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "reporter-authorization.json")
	if err := WriteFileAtomic(path, b, 0o644); err != nil {
		t.Fatal(err)
	}
	got, err := ReadAuthorizations(path)
	if err != nil || len(got) != 2 || got[0].Authorization.GrantID.Int64() != 1 || got[1].Authorization.Nonce != 3 {
		t.Fatalf("round trip: %v %+v", err, got)
	}
}

func TestAuthorizationFileRejects(t *testing.T) {
	op, rep := devKey(t, 1), devKey(t, 2)
	repAddr := crypto.PubkeyToAddress(rep.PublicKey)
	a1 := signAuth(t, op, 1, repAddr, 1, 2000000000)
	a1again := signAuth(t, op, 1, repAddr, 2, 2000000000)
	other := signAuth(t, devKey(t, 3), 2, repAddr, 1, 2000000000)
	good, _ := EncodeAuthorizations([]SignedAuthorization{a1})
	forged := bytes.Replace(good, []byte(`"nonce": "1"`), []byte(`"nonce": "7"`), 1)
	if bytes.Equal(forged, good) {
		t.Fatal("fixture did not change")
	}
	cases := map[string][]byte{
		"empty":           []byte(""),
		"object":          []byte(`{}`),
		"empty array":     []byte(`[]`),
		"forged nonce":    forged,
		"unknown member":  bytes.Replace(good, []byte(`"signature"`), []byte(`"note": "x", "signature"`), 1),
		"duplicate grant": mustJoin(t, a1, a1again),
		"mixed operators": mustJoin(t, a1, other),
	}
	for name, b := range cases {
		if _, err := ParseAuthorizations(b); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func mustJoin(t *testing.T, auths ...SignedAuthorization) []byte {
	t.Helper()
	parts := make([]string, len(auths))
	for i, a := range auths {
		b, err := MarshalRequest(a.Request)
		if err != nil {
			t.Fatal(err)
		}
		parts[i] = string(b)
	}
	return []byte("[" + strings.Join(parts, ",") + "]")
}

func TestWriteFileAtomicReplaces(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "f.json")
	for _, content := range []string{"one", "two"} {
		if err := WriteFileAtomic(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		if b, _ := os.ReadFile(path); string(b) != content {
			t.Fatalf("content %q", b)
		}
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 1 {
		t.Fatalf("%d files left", len(entries))
	}
}
