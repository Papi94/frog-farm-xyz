package redact

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func TestRedactsPlainAndJSONEncodedValues(t *testing.T) {
	url := "https://rpc.example.invalid/ogrpc?network=base&dkey=" + strings.Repeat("k", 24)
	r := &Redactor{}
	r.Add(url, "short", "  ")

	plain := r.String(`Post "` + url + `": dial tcp: i/o timeout`)
	if strings.Contains(plain, url) || !strings.Contains(plain, Placeholder) {
		t.Fatalf("plain text not redacted: %s", plain)
	}
	b, err := json.Marshal(map[string]string{"error": "Post \"" + url + "\": timeout"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), `\u0026`) {
		t.Fatalf("test needs a JSON-escaped value: %s", b)
	}
	if out := r.String(string(b)); strings.Contains(out, strings.Repeat("k", 24)) {
		t.Fatalf("JSON-encoded secret not redacted: %s", out)
	}
	if r.String("short") != "short" {
		t.Fatal("values under eight characters must not be registered")
	}
}

func TestSecretNeverFormats(t *testing.T) {
	s := NewSecret(strings.Repeat("x", 16))
	b, _ := json.Marshal(struct{ K Secret }{s})
	for _, out := range []string{fmt.Sprint(s), fmt.Sprintf("%v %+v %#v %s", s, s, s, s), string(b)} {
		if strings.Contains(out, s.Value()) {
			t.Fatalf("secret printed: %s", out)
		}
	}
}
