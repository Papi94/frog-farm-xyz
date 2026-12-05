package ingest

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/netip"
	"strings"
	"time"
)

// gate bounds how many callers run a costly step at once: signature recovery, or a grant RPC (Codex I1). A caller
// that cannot get a slot within wait gives up, and the request is told to retry.
type gate struct {
	slots chan struct{}
	wait  time.Duration
}

func newGate(n int, wait time.Duration) *gate {
	if n < 1 {
		n = 1
	}
	return &gate{slots: make(chan struct{}, n), wait: wait}
}

// acquire takes a slot, waiting at most g.wait. It reports false when none was free in time.
func (g *gate) acquire(ctx context.Context) bool {
	select {
	case g.slots <- struct{}{}:
		return true
	default:
	}
	t := time.NewTimer(g.wait)
	defer t.Stop()
	select {
	case g.slots <- struct{}{}:
		return true
	case <-t.C:
		return false
	case <-ctx.Done():
		return false
	}
}

func (g *gate) release() { <-g.slots }

// Defaults of the concurrency gates.
const (
	DefaultVerifyConcurrency = 8
	DefaultRPCConcurrency    = 4
	gateWait                 = 2 * time.Second
)

// sourceKeyer keys the per-source bucket of the BYO listener. The source is the client address in the one trusted
// edge header the configuration names (CF-Connecting-IP behind a Cloudflare Tunnel), IPv6 grouped by /64. The key
// is an HMAC under a per-process random key, held only in memory: the indexer never stores, logs, or echoes a
// network address. Without a configured header every request is the same source and there is no per-source limit.
type sourceKeyer struct {
	header string
	key    [32]byte
}

func newSourceKeyer(header string) *sourceKeyer {
	k := &sourceKeyer{header: header}
	if _, err := rand.Read(k.key[:]); err != nil {
		panic("ingest: no randomness for the source key")
	}
	return k
}

// source returns the request's source key, or "" when there is no header to key on.
func (k *sourceKeyer) source(r *http.Request) string {
	if k == nil || k.header == "" {
		return ""
	}
	raw := strings.TrimSpace(r.Header.Get(k.header))
	norm := "unknown"
	if ip, err := netip.ParseAddr(raw); err == nil {
		ip = ip.Unmap().WithZone("")
		if ip.Is6() {
			p, _ := ip.Prefix(64)
			norm = p.String()
		} else {
			norm = ip.String()
		}
	}
	m := hmac.New(sha256.New, k.key[:])
	m.Write([]byte(norm))
	return hex.EncodeToString(m.Sum(nil)[:16])
}
