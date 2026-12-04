package auth

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"math"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"
)

// limiter is a token bucket per key. Keys are keyed hashes of client network addresses (clientKey) or "all"; the
// addresses themselves are never stored or logged.
type limiter struct {
	mu      sync.Mutex
	rate    float64 // tokens per second
	burst   float64
	maxKeys int
	buckets map[string]*bucket
}

type bucket struct {
	tokens float64
	last   time.Time
}

func newLimiter(perMinute, burst, maxKeys int) *limiter {
	return &limiter{rate: float64(perMinute) / 60, burst: float64(burst), maxKeys: maxKeys, buckets: map[string]*bucket{}}
}

// allow takes one token for key at now. When it refuses, it returns the wait until a token is available.
func (l *limiter) allow(key string, now time.Time) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	b := l.buckets[key]
	if b == nil {
		if len(l.buckets) >= l.maxKeys {
			for k, x := range l.buckets {
				if x.tokens+now.Sub(x.last).Seconds()*l.rate >= l.burst {
					delete(l.buckets, k)
				}
			}
		}
		if len(l.buckets) >= l.maxKeys {
			return false, time.Minute
		}
		b = &bucket{tokens: l.burst, last: now}
		l.buckets[key] = b
	}
	if elapsed := now.Sub(b.last).Seconds(); elapsed > 0 {
		b.tokens = math.Min(l.burst, b.tokens+elapsed*l.rate)
	}
	b.last = now
	if b.tokens >= 1 {
		b.tokens--
		return true, 0
	}
	return false, time.Duration((1 - b.tokens) / l.rate * float64(time.Second))
}

// Failed-verify backoff: after freeFailures failures, each further failure locks the key out for twice as long as the
// one before, starting at one second and capped at maxLockout. A success or an hour without failures clears it.
const (
	freeFailures   = 3
	maxLockout     = 15 * time.Minute
	failureMemory  = time.Hour
	maxFailureKeys = 10000
)

type failures struct {
	mu   sync.Mutex
	keys map[string]*failRecord
}

type failRecord struct {
	count int
	last  time.Time
	until time.Time
}

func newFailures() *failures { return &failures{keys: map[string]*failRecord{}} }

// blocked reports whether key is locked out at now, and for how long.
func (f *failures) blocked(key string, now time.Time) (bool, time.Duration) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := f.keys[key]
	if r == nil || !now.Before(r.until) {
		return false, 0
	}
	return true, r.until.Sub(now)
}

// fail records a failure and returns the lockout it starts, if any.
func (f *failures) fail(key string, now time.Time) time.Duration {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := f.keys[key]
	if r != nil && now.Sub(r.last) > failureMemory {
		r = nil
	}
	if r == nil {
		if len(f.keys) >= maxFailureKeys {
			for k, x := range f.keys {
				if now.Sub(x.last) > failureMemory || !now.Before(x.until) {
					delete(f.keys, k)
				}
			}
		}
		if len(f.keys) >= maxFailureKeys {
			// The table is full of locked-out keys; the global verify bucket still bounds the work.
			return 0
		}
		r = &failRecord{}
		f.keys[key] = r
	}
	r.count++
	r.last = now
	if r.count <= freeFailures {
		return 0
	}
	d := time.Second << min(r.count-freeFailures-1, 20)
	d = min(d, maxLockout)
	r.until = now.Add(d)
	return d
}

func (f *failures) succeed(key string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.keys, key)
}

// clientKeyer turns a request's client address into a limiter key: an HMAC under a per-process random key, so the
// limiter tables never hold an address. IPv6 clients are keyed by their /64, which one subscriber usually holds whole.
type clientKeyer struct {
	header string // trusted client-IP header, such as CF-Connecting-IP; empty means RemoteAddr
	key    [32]byte
}

func newClientKeyer(header string) *clientKeyer {
	k := &clientKeyer{header: header}
	if _, err := rand.Read(k.key[:]); err != nil {
		panic("auth: no randomness for the limiter key")
	}
	return k
}

func (k *clientKeyer) clientKey(r *http.Request) string {
	raw := ""
	if k.header != "" {
		raw = strings.TrimSpace(r.Header.Get(k.header))
	}
	if raw == "" {
		raw = r.RemoteAddr
		if host, _, err := net.SplitHostPort(raw); err == nil {
			raw = host
		}
	}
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

func retryAfterSeconds(d time.Duration) int {
	return max(1, min(3600, int(math.Ceil(d.Seconds()))))
}
