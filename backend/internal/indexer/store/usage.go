package store

// Agent byte quotas and the storage high-water mark (Codex I4, Gemini I-1).
//
// Every accepted report and authorization stays in the log and in memory, so an authorized agent that keeps sending
// valid signed records grows both without bound. The store therefore counts the log bytes of accepted agent records
// per vault and per operator over a rolling day, and a commit made with an AgentQuota refuses a record that would
// take either count over its limit (ErrQuota). The BYO ingest commits with a quota; the private house ingest does not.
//
// Separately, StorageLimits is a high-water mark for every agent record (reports, authorizations, proposals): above
// MaxLogBytes, or with less than MinFreeBytes free on the data directory's file system, the commit returns
// ErrStorageFull and nothing is written. Chain batches are never refused, so the follower keeps the indexed chain
// state current while agents are told to retry.

import (
	"errors"
	"time"

	"github.com/ethereum/go-ethereum/common"
)

// usageWindow is the rolling window of ErrQuota, in seconds.
const usageWindow = 24 * 3600

// ErrQuota: the record would take its vault's or operator's accepted bytes over the AgentQuota.
var ErrQuota = errors.New("store: agent byte quota exceeded")

// ErrStorageFull: the log is above StorageLimits.MaxLogBytes or the disk is below StorageLimits.MinFreeBytes.
var ErrStorageFull = errors.New("store: storage high-water mark reached")

// AgentQuota bounds the log bytes of accepted reports and authorizations per vault and per operator (on every vault)
// over any 24 h. Zero fields are unlimited. Revocation authorizations are exempt, so an operator over its quota can
// still revoke a reporter.
type AgentQuota struct {
	VaultBytesPerDay    int64
	OperatorBytesPerDay int64
}

// StorageLimits is the storage high-water mark for agent records. Zero fields are off.
type StorageLimits struct {
	// MaxLogBytes is the largest log size after which agent records are refused.
	MaxLogBytes int64
	// MinFreeBytes is the free space the data directory's file system must keep after the append.
	MinFreeBytes int64
}

// CommitOptions are the optional limits of CommitAuthorizationWith and CommitReportWith.
type CommitOptions struct {
	// Quota, when not nil, applies the agent byte quota.
	Quota *AgentQuota
}

type usageEntry struct {
	at int64
	n  int64
}

// byteWindow is the accepted bytes of one vault or operator, in receive order.
type byteWindow struct {
	entries []usageEntry
	sum     int64
}

func (w *byteWindow) trim(now int64) {
	i := 0
	for i < len(w.entries) && w.entries[i].at <= now-usageWindow {
		w.sum -= w.entries[i].n
		i++
	}
	if i > 0 {
		w.entries = append(w.entries[:0:0], w.entries[i:]...)
	}
}

type usageIndex struct {
	vaults    map[common.Address]*byteWindow
	operators map[common.Address]*byteWindow
}

func newUsageIndex() usageIndex {
	return usageIndex{vaults: map[common.Address]*byteWindow{}, operators: map[common.Address]*byteWindow{}}
}

func (u *usageIndex) add(vault, operator common.Address, at, n int64) {
	if n <= 0 {
		return
	}
	for _, w := range []*byteWindow{u.window(u.vaults, vault), u.window(u.operators, operator)} {
		w.entries = append(w.entries, usageEntry{at: at, n: n})
		w.sum += n
	}
}

func (u *usageIndex) window(m map[common.Address]*byteWindow, a common.Address) *byteWindow {
	w := m[a]
	if w == nil {
		w = &byteWindow{}
		m[a] = w
	}
	return w
}

// used returns the vault's and the operator's accepted bytes in the day before now.
func (u *usageIndex) used(vault, operator common.Address, now int64) (int64, int64) {
	var v, o int64
	if w := u.vaults[vault]; w != nil {
		w.trim(now)
		v = w.sum
	}
	if w := u.operators[operator]; w != nil {
		w.trim(now)
		o = w.sum
	}
	return v, o
}

// checkQuotaLocked refuses n more bytes for vault and operator at now when q is set and either count would pass it.
func (s *Store) checkQuotaLocked(q *AgentQuota, vault, operator common.Address, now, n int64) error {
	if q == nil {
		return nil
	}
	v, o := s.st.usage.used(vault, operator, now)
	if (q.VaultBytesPerDay > 0 && v+n > q.VaultBytesPerDay) || (q.OperatorBytesPerDay > 0 && o+n > q.OperatorBytesPerDay) {
		return ErrQuota
	}
	return nil
}

// AgentUsage returns the vault's and the operator's accepted agent bytes over the day before now (unix seconds).
func (s *Store) AgentUsage(vault, operator common.Address, now int64) (vaultBytes, operatorBytes int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.st.usage.used(vault, operator, now)
}

// SetStorageLimits sets the high-water mark for agent records.
func (s *Store) SetStorageLimits(l StorageLimits) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.limits = l
	s.freeAt = time.Time{}
}

// freeCacheFor is how long a free-space reading is reused.
const freeCacheFor = 5 * time.Second

// checkHighWaterLocked refuses an agent record of n bytes above the high-water mark.
func (s *Store) checkHighWaterLocked(n int64) error {
	l := s.limits
	if l.MaxLogBytes > 0 && s.size+n > l.MaxLogBytes {
		s.warnHighWaterLocked()
		return ErrStorageFull
	}
	if l.MinFreeBytes > 0 {
		now := time.Now()
		if s.freeAt.IsZero() || now.Sub(s.freeAt) > freeCacheFor {
			free, err := freeBytes(s.dir)
			if err != nil {
				// Unknown free space is not a reason to stop accepting reports; MaxLogBytes still applies.
				free = -1
			}
			s.free, s.freeAt = free, now
		} else if s.free >= 0 {
			s.free -= n
		}
		if s.free >= 0 && s.free-n < l.MinFreeBytes {
			s.warnHighWaterLocked()
			return ErrStorageFull
		}
	}
	return nil
}

func (s *Store) warnHighWaterLocked() {
	if !s.highWaterWarned {
		s.highWaterWarned = true
		s.logger.Error("store high-water mark reached: agent records are refused until space is freed")
	}
}
