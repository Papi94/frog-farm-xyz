package main

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
)

func TestRedactedErrorRemovesRPCSecrets(t *testing.T) {
	const rpc = "https://base-mainnet.example-rpc.org/v2/s3cr3tPr0viderKey0123456789"
	red := &redact.Redactor{}
	red.Add(rpc)

	tickErr := fmt.Errorf("snapshot: read head: %w", fmt.Errorf("Post %q: dial tcp: connection refused", rpc))
	got := redactedError(red, tickErr)
	if got == nil {
		t.Fatal("expected an error")
	}
	if strings.Contains(got.Error(), "s3cr3tPr0viderKey") || strings.Contains(got.Error(), rpc) {
		t.Fatalf("secret leaked: %s", got)
	}
	if !strings.Contains(got.Error(), "snapshot: read head") {
		t.Fatalf("context lost: %s", got)
	}
	if redactedError(red, nil) != nil {
		t.Fatal("nil error must stay nil")
	}
	if redactedError(red, errors.New("plain")).Error() != "plain" {
		t.Fatal("errors without secrets must pass through")
	}
}
