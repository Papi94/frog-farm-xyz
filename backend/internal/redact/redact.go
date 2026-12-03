// Package redact holds secret values and removes them from strings before they reach logs or the audit trail.
package redact

import (
	"encoding/json"
	"strings"
	"sync"
)

// Placeholder replaces every redacted value.
const Placeholder = "[redacted]"

// minSecretLen avoids redacting short, common substrings.
const minSecretLen = 8

// Secret wraps a credential so that formatting, logging, or JSON encoding never prints it.
type Secret struct {
	value string
}

// NewSecret wraps a credential value.
func NewSecret(v string) Secret { return Secret{value: v} }

// Value returns the raw credential. Call it only where the credential is sent to its service.
func (s Secret) Value() string { return s.value }

// IsSet reports whether a non-empty value is present.
func (s Secret) IsSet() bool { return s.value != "" }

func (s Secret) String() string {
	if s.value == "" {
		return ""
	}
	return Placeholder
}

// GoString keeps %#v from printing the value.
func (s Secret) GoString() string { return s.String() }

// MarshalJSON keeps JSON encoding from printing the value.
func (s Secret) MarshalJSON() ([]byte, error) { return []byte(`"` + s.String() + `"`), nil }

// MarshalText keeps text encoders, including slog, from printing the value.
func (s Secret) MarshalText() ([]byte, error) { return []byte(s.String()), nil }

// Redactor removes registered secret values from text. It is safe for concurrent use.
type Redactor struct {
	mu      sync.RWMutex
	secrets []string
}

// Add registers values to remove. Values shorter than eight characters are ignored. Each value is also registered in
// its JSON string encoding (for example "&" as "\u0026"), so it is still found after a record is marshalled.
func (r *Redactor) Add(values ...string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, v := range values {
		v = strings.TrimSpace(v)
		if len(v) < minSecretLen {
			continue
		}
		r.secrets = append(r.secrets, v)
		if b, err := json.Marshal(v); err == nil {
			if enc := string(b[1 : len(b)-1]); enc != v {
				r.secrets = append(r.secrets, enc)
			}
		}
	}
}

// String returns s with every registered value replaced by the placeholder.
func (r *Redactor) String(s string) string {
	if r == nil {
		return s
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, v := range r.secrets {
		if strings.Contains(s, v) {
			s = strings.ReplaceAll(s, v, Placeholder)
		}
	}
	return s
}

// Contains reports whether s contains any registered value.
func (r *Redactor) Contains(s string) bool {
	if r == nil {
		return false
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, v := range r.secrets {
		if strings.Contains(s, v) {
			return true
		}
	}
	return false
}

// Error returns the redacted error text, or "" for a nil error.
func (r *Redactor) Error(err error) string {
	if err == nil {
		return ""
	}
	return r.String(err.Error())
}
