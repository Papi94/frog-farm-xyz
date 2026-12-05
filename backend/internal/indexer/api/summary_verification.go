package api

import (
	"net/http"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
)

const (
	maxVerifiedSummaryBytes    = 512 << 10
	maxCachedVerifiedSummaries = 32
	maxVerifiedSummaryBuilds   = 4
	verifiedSummaryTTL         = 5 * time.Second
)

type cachedVerifiedSummary struct {
	version store.SummaryVersion
	expires time.Time
	body    etagBody
}

type verifiedSummaryCache struct {
	mu      sync.Mutex
	entries map[common.Address]cachedVerifiedSummary
	builds  map[common.Address]chan struct{}
}

// vaultVerifiedSummary caches the serialized opt-in response. Head changes (including reorgs) and persisted
// writes invalidate it. A short TTL also bounds staleness from wall-clock plan transitions and retries of RPC reads.
func (h *Handler) vaultVerifiedSummary(w http.ResponseWriter, r *http.Request, vault common.Address) {
	cache := &h.verifiedSummaries
	for r.Context().Err() == nil {
		now, version := h.now(), h.st.SummaryVersion()
		cache.mu.Lock()
		if entry, ok := cache.entries[vault]; ok && entry.version == version && now.Before(entry.expires) {
			cache.mu.Unlock()
			entry.body.write(w, r)
			return
		}
		if done := cache.builds[vault]; done != nil {
			cache.mu.Unlock()
			select {
			case <-done:
				continue
			case <-r.Context().Done():
				return
			}
		}
		if len(cache.builds) >= maxVerifiedSummaryBuilds {
			cache.mu.Unlock()
			w.Header().Set("Retry-After", "1")
			fail(w, http.StatusServiceUnavailable, "summary-busy")
			return
		}
		if cache.builds == nil {
			cache.builds = make(map[common.Address]chan struct{})
		}
		done := make(chan struct{})
		cache.builds[vault] = done
		cache.mu.Unlock()

		body, status, code := h.buildVerifiedSummary(r, vault, now)
		current := h.st.SummaryVersion()
		cache.mu.Lock()
		if status == http.StatusOK && current == version && r.Context().Err() == nil {
			cache.put(vault, cachedVerifiedSummary{version: version, expires: now.Add(verifiedSummaryTTL), body: body}, now)
		}
		delete(cache.builds, vault)
		close(done)
		cache.mu.Unlock()

		if status != http.StatusOK {
			fail(w, status, code)
			return
		}
		body.write(w, r)
		return
	}
}

// put runs under the cache lock. Retain at most one response per vault and evict the oldest on overflow.
func (c *verifiedSummaryCache) put(vault common.Address, entry cachedVerifiedSummary, now time.Time) {
	if c.entries == nil {
		c.entries = make(map[common.Address]cachedVerifiedSummary)
	}
	for key, existing := range c.entries {
		if !now.Before(existing.expires) {
			delete(c.entries, key)
		}
	}
	c.entries[vault] = entry
	if len(c.entries) <= maxCachedVerifiedSummaries {
		return
	}
	var oldest common.Address
	var expires time.Time
	for key, existing := range c.entries {
		if expires.IsZero() || existing.expires.Before(expires) {
			oldest, expires = key, existing.expires
		}
	}
	delete(c.entries, oldest)
}

func (h *Handler) buildVerifiedSummary(r *http.Request, vault common.Address, now time.Time) (etagBody, int, string) {
	cfg := h.summary
	cfg.IncludeVerification = true
	sum, found, err := h.st.Summary(r.Context(), vault, uint64(max(now.Unix(), 0)), cfg)
	if err != nil {
		return etagBody{}, http.StatusInternalServerError, "internal"
	}
	if !found {
		return etagBody{}, http.StatusNotFound, "unknown-vault"
	}
	return encodeVerifiedSummary(sum)
}

func encodeVerifiedSummary(sum store.Summary) (etagBody, int, string) {
	body, err := encodeETag(sum)
	if err == nil && len(body.data) > maxVerifiedSummaryBytes && sum.Verification != nil {
		sum.Verification = nil
		body, err = encodeETag(sum)
	}
	if err != nil {
		return etagBody{}, http.StatusInternalServerError, "internal"
	}
	if len(body.data) > maxVerifiedSummaryBytes {
		return etagBody{}, http.StatusServiceUnavailable, "summary-too-large"
	}
	return body, http.StatusOK, ""
}
