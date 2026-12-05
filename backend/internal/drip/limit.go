package drip

import (
	"math"
	"sync"
	"time"
)

// RateLimit is a token bucket: PerMinute tokens a minute, at most Burst saved. A zero PerMinute turns it off.
type RateLimit struct {
	PerMinute int
	Burst     int
}

// Default request limits, applied before any chain read or Turnstile call. Keys are the salted client-IP hashes the
// cooldowns use (one IPv6 /64 is one client); "all" bounds the total.
var (
	DefaultStatusPerIP  = RateLimit{PerMinute: 30, Burst: 30}
	DefaultStatusGlobal = RateLimit{PerMinute: 600, Burst: 120}
	DefaultDripPerIP    = RateLimit{PerMinute: 6, Burst: 20}
	DefaultDripGlobal   = RateLimit{PerMinute: 120, Burst: 60}
)

// maxLimiterKeys bounds each limiter's table.
const maxLimiterKeys = 10_000

// limiter is a token bucket per key, as in the indexer's auth limiter.
type limiter struct {
	mu      sync.Mutex
	rate    float64 // tokens per second
	burst   float64
	buckets map[string]*bucket
}

type bucket struct {
	tokens float64
	last   time.Time
}

func newLimiter(l RateLimit) *limiter {
	if l.PerMinute <= 0 {
		return nil
	}
	return &limiter{rate: float64(l.PerMinute) / 60, burst: float64(max(l.Burst, 1)), buckets: map[string]*bucket{}}
}

// allow takes one token for key at now. When it refuses, it returns the wait until a token is available. A nil limiter
// allows everything.
func (l *limiter) allow(key string, now time.Time) (bool, time.Duration) {
	if l == nil {
		return true, 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	b := l.buckets[key]
	if b == nil {
		if len(l.buckets) >= maxLimiterKeys {
			for k, x := range l.buckets {
				if x.tokens+now.Sub(x.last).Seconds()*l.rate >= l.burst {
					delete(l.buckets, k)
				}
			}
		}
		if len(l.buckets) >= maxLimiterKeys {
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
	return false, time.Duration(math.Ceil((1 - b.tokens) / l.rate * float64(time.Second)))
}

// Per-network drip limit (Config.IPMaxClaims): the default number of drips one client IP may receive per
// IPCooldown, and the most a config may allow.
const (
	DefaultIPMaxClaims = 5
	MaxIPMaxClaims     = 100
)
