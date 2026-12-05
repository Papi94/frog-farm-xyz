package ingest

import (
	"math"
	"sync"
	"time"
)

// limiter is a token bucket per key. Keys are verified signer addresses, never network addresses.
type limiter struct {
	mu      sync.Mutex
	rate    float64 // tokens per second
	burst   float64
	maxKeys int
	buckets map[string]*bucket
	now     func() time.Time
}

type bucket struct {
	tokens float64
	last   time.Time
}

func newLimiter(perMinute, burst, maxKeys int, now func() time.Time) *limiter {
	return &limiter{
		rate:    float64(perMinute) / 60,
		burst:   float64(burst),
		maxKeys: maxKeys,
		buckets: map[string]*bucket{},
		now:     now,
	}
}

// allow takes one token for key. When it is refused, it returns how long until a token is available.
func (l *limiter) allow(key string) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	b := l.buckets[key]
	if b == nil {
		if len(l.buckets) >= l.maxKeys {
			l.pruneLocked(now)
		}
		if len(l.buckets) >= l.maxKeys {
			// Too many active keys: refuse new ones rather than grow without bound.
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
	wait := time.Duration((1 - b.tokens) / l.rate * float64(time.Second))
	return false, wait
}

// ready reports whether key's bucket holds a token, without taking it, and how long until it will. A route bucket
// is checked with ready on entry and charged only after the outcome is known (charge).
func (l *limiter) ready(key string) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	b := l.refillLocked(key)
	if b.tokens >= 1 {
		return true, 0
	}
	return false, time.Duration((1 - b.tokens) / l.rate * float64(time.Second))
}

// charge takes one token from key's bucket. Concurrent requests that all passed ready can take it below zero, down to
// -burst, so a burst of them keeps the bucket shut for longer instead of being forgotten.
func (l *limiter) charge(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	b := l.refillLocked(key)
	b.tokens = max(b.tokens-1, -l.burst)
}

// refillLocked returns key's bucket, created full, refilled to now. Callers use it for single-key limiters.
func (l *limiter) refillLocked(key string) *bucket {
	now := l.now()
	b := l.buckets[key]
	if b == nil {
		b = &bucket{tokens: l.burst, last: now}
		l.buckets[key] = b
	}
	if elapsed := now.Sub(b.last).Seconds(); elapsed > 0 {
		b.tokens = math.Min(l.burst, b.tokens+elapsed*l.rate)
	}
	b.last = now
	return b
}

// pruneLocked drops buckets that have refilled completely; they carry no state.
func (l *limiter) pruneLocked(now time.Time) {
	for k, b := range l.buckets {
		if b.tokens+now.Sub(b.last).Seconds()*l.rate >= l.burst {
			delete(l.buckets, k)
		}
	}
}

func retryAfterSeconds(d time.Duration) int {
	s := int(math.Ceil(d.Seconds()))
	return max(1, min(3600, s))
}
