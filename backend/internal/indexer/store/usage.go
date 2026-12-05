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

// usageEntry is one accepted record in the rolling window.
type usageEntry struct {
	at              int64
	n               int64
	vault, operator common.Address
}

// usageIndex counts accepted agent bytes per vault and per operator over the last usageWindow seconds. Every record,
// house or BYO, enters one time-ordered queue, and each add or read first drops the entries older than the window
// from the queue and from both sums, deleting a sum that reaches zero (Codex review, item 7). Memory is therefore
// bounded by one day of accepted records, whatever reads the quotas.
type usageIndex struct {
	queue     []usageEntry
	head      int
	latest    int64
	vaults    map[common.Address]int64
	operators map[common.Address]int64
}

func newUsageIndex() usageIndex {
	return usageIndex{vaults: map[common.Address]int64{}, operators: map[common.Address]int64{}}
}

func (u *usageIndex) add(vault, operator common.Address, at, n int64) {
	if n <= 0 {
		return
	}
	u.queue = append(u.queue, usageEntry{at: at, n: n, vault: vault, operator: operator})
	u.vaults[vault] += n
	u.operators[operator] += n
	u.trim(at)
}

// trim drops the entries older than the window before now. Receive times come from one clock in log order, so the
// queue is ordered; the newest time seen is used, so a clock step backwards cannot keep old entries forever.
func (u *usageIndex) trim(now int64) {
	u.latest = max(u.latest, now)
	cut := u.latest - usageWindow
	for u.head < len(u.queue) && u.queue[u.head].at <= cut {
		e := u.queue[u.head]
		u.queue[u.head] = usageEntry{}
		u.head++
		drop(u.vaults, e.vault, e.n)
		drop(u.operators, e.operator, e.n)
	}
	if u.head > 0 && u.head*2 >= len(u.queue) {
		u.queue = append(u.queue[:0:0], u.queue[u.head:]...)
		u.head = 0
	}
}

func drop(m map[common.Address]int64, a common.Address, n int64) {
	if v := m[a] - n; v > 0 {
		m[a] = v
	} else {
		delete(m, a)
	}
}

// used returns the vault's and the operator's accepted bytes in the day before now.
func (u *usageIndex) used(vault, operator common.Address, now int64) (int64, int64) {
	u.trim(now)
	return u.vaults[vault], u.operators[operator]
}

// size returns the entries and the tracked addresses, for tests.
func (u *usageIndex) size() (entries, addresses int) {
	return len(u.queue) - u.head, len(u.vaults) + len(u.operators)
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

// RevocationAllowance is how far past the high-water mark a reporter revocation may still be written: a revocation is
// the operator's way to stop a compromised reporter, so it must not be refused when ordinary agent records are. The
// allowance bounds the extra disk a flood of revocations (each needing an operator signature and a higher nonce) can
// use: about 25,000 revocations.
const RevocationAllowance = 16 << 20

// checkHighWaterLocked refuses an agent record of n bytes above the high-water mark. allowance raises MaxLogBytes and
// lowers MinFreeBytes for that record (RevocationAllowance for revocations, else 0).
func (s *Store) checkHighWaterLocked(n, allowance int64) error {
	l := s.limits
	if l.MaxLogBytes > 0 && s.size+n > l.MaxLogBytes+allowance {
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
		if s.free >= 0 && s.free-n < max(l.MinFreeBytes-allowance, 0) {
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
