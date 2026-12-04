package modelid

import (
	"strings"
	"testing"
)

// The same lists as internal/schemas TestModelPatternInEverySchema, which checks every schema carrying a model.
var (
	good = []string{
		"jev-1.15.0-rc1", "typesafe/jev-1.14", "jev-1.14.0", "mock", "mock-1", "qwen2.5-7b", "llama_3.1-8b",
		"01-ai/yi-1.5-34b", "jev-1.0.0-rc.1", "a", strings.Repeat("a", 64),
	}
	bad = []string{
		"https://x", "a@b", "host:8545", strings.Repeat("a", 65), "", "rpc.example.com", "10.0.0.1",
		"typesafe/10.0.0.1", "x/evil.com", "jev-1.14.", "Jev-1.14", "-jev", "_jev", "/etc/jev", "typesafe//jev",
		"typesafe/", "jev 1.14", "jev\t1", "jev..1", "user:pass@host", "1-2_3", "api.typesafe.ai",
	}
)

func TestValid(t *testing.T) {
	for _, s := range good {
		if !Valid(s) {
			t.Errorf("%q rejected", s)
		}
	}
	for _, s := range bad {
		if Valid(s) {
			t.Errorf("%q accepted", s)
		}
	}
}
