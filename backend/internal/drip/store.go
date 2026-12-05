package drip

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"os"
	"path/filepath"
	"sort"
	"time"

	"github.com/ethereum/go-ethereum/common"
)

// Drip statuses.
const (
	StatusPending   = "pending"   // transfers still to send or confirm
	StatusConfirmed = "confirmed" // every transfer confirmed
	StatusPartial   = "partial"   // some confirmed, some reverted or failed
	StatusReverted  = "reverted"  // transfers were mined but reverted: gas spent, nothing paid
	StatusUnknown   = "unknown"   // nothing confirmed, but a broadcast transfer may have executed: possibly paid
	StatusFailed    = "failed"    // no transfer was ever broadcast: nothing paid, no gas spent
)

// Transfer (leg) statuses.
const (
	LegPlanned   = "planned"   // not signed yet
	LegSent      = "sent"      // signed and recorded; broadcast once BroadcastAt is set (parked until then); awaiting a receipt
	LegConfirmed = "confirmed" // receipt status 1
	LegReverted  = "reverted"  // receipt status 0
	LegFailed    = "failed"    // never broadcast: every attempt failed before signing or recording
	LegUnknown   = "unknown"   // broadcast at least once, no receipt seen: possibly paid; never signed again, reconciled later
)

// Record is one drip, persisted as a JSON line on every change. The last line for an ID wins.
type Record struct {
	ID         string         `json:"id"`
	Address    common.Address `json:"address"`
	IPHash     string         `json:"ipHash"`
	IdemHash   string         `json:"idemHash,omitempty"`
	CreatedAt  time.Time      `json:"createdAt"`
	UpdatedAt  time.Time      `json:"updatedAt"`
	Status     string         `json:"status"`
	NewAccount bool           `json:"newAccount"`
	// Reserved is what the drip may take from the hot wallet: the native value plus every transfer's gas limit times
	// its gas price at planning. The caps and the balance floor count it.
	Reserved *big.Int `json:"reservedWei"`
	Legs     []*Leg   `json:"legs"`
}

// Leg is one transfer of a drip. Once signed it owns its nonce until it confirms, reverts, or is proven never
// executed; only then may it be signed again.
type Leg struct {
	Asset    string          `json:"asset"`
	Token    *common.Address `json:"token,omitempty"`
	Amount   *big.Int        `json:"amount"`
	Decimals uint8           `json:"decimals"`
	// Gas is the planning estimate for the reservation.
	Gas      uint64  `json:"gasEstimate"`
	Status   string  `json:"status"`
	Attempts int     `json:"attempts"`
	Nonce    *uint64 `json:"nonce,omitempty"`
	// PinnedNonce is the nonce of the first signature. Every later signature of this transfer reuses it.
	PinnedNonce *uint64 `json:"pinnedNonce,omitempty"`
	TxHash      string  `json:"txHash,omitempty"`
	RawTx       string  `json:"rawTx,omitempty"`
	// BroadcastAt is when the recorded signature was handed to the node. Zero on a sent transfer means parked: recorded
	// but not yet broadcast (the kill switch went on just before, or the process stopped there); the worker sends the
	// same bytes once switched back on.
	BroadcastAt time.Time `json:"broadcastAt,omitzero"`
	GasUsed     uint64    `json:"gasUsed,omitempty"`
	Block       uint64    `json:"block,omitempty"`
	Dropped     []string  `json:"dropped,omitempty"`
	Error       string    `json:"error,omitempty"`
}

func (l *Leg) terminal() bool {
	return l.Status == LegConfirmed || l.Status == LegReverted || l.Status == LegFailed || l.Status == LegUnknown
}

func (r *Record) clone() *Record {
	b, err := json.Marshal(r)
	if err != nil {
		panic(err)
	}
	var c Record
	if err := json.Unmarshal(b, &c); err != nil {
		panic(err)
	}
	return &c
}

// everBroadcast reports whether any signature of the transfer was recorded for broadcast. Such a transfer may have
// executed even when every read says otherwise, so it can never end as failed.
func (l *Leg) everBroadcast() bool { return l.TxHash != "" || len(l.Dropped) > 0 }

// hashes returns every transaction hash ever signed for the transfer, oldest first, without repeats.
func (l *Leg) hashes() []string {
	var out []string
	seen := map[string]bool{}
	for _, h := range append(append([]string{}, l.Dropped...), l.TxHash) {
		if h != "" && !seen[h] {
			seen[h] = true
			out = append(out, h)
		}
	}
	return out
}

// counts reports whether a drip counts toward the cooldowns, caps, and reservations: anything that paid, may still pay,
// or spent gas on mined transactions (reverted). Only a failed drip, none of whose transfers was ever broadcast, does
// not count.
func (r *Record) counts() bool {
	if r.Status != StatusFailed {
		return true
	}
	for _, l := range r.Legs {
		if l.everBroadcast() {
			return true
		}
	}
	return false
}

// Store is the append-only drip log in the state directory. It is not safe for concurrent use; the Service guards it.
type Store struct {
	path    string
	f       *os.File
	lock    *os.File
	records map[string]*Record
	order   []string
	salt    []byte
}

const (
	logName  = "drips.jsonl"
	saltName = "ip-salt"
	lockName = "drip.lock"
	// keepFor is how long finished drips are kept when the log is compacted at startup.
	keepFor = 8 * 24 * time.Hour
)

// OpenStore takes the state directory's exclusive lock, loads the log, compacts it, and opens it for appending. A torn
// last line (a crash mid-write) is dropped. A second store on the same directory, in this process or another, is
// refused until the first is closed: two drips sharing a hot wallet would collide on nonces and could pay twice.
func OpenStore(dir string, now time.Time) (st *Store, err error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	lock, err := lockDir(filepath.Join(dir, lockName))
	if err != nil {
		return nil, err
	}
	defer func() {
		if err != nil {
			lock.Close()
		}
	}()
	s := &Store{path: filepath.Join(dir, logName), records: map[string]*Record{}, lock: lock}
	salt, err := loadSalt(filepath.Join(dir, saltName))
	if err != nil {
		return nil, err
	}
	s.salt = salt
	if err := s.load(); err != nil {
		return nil, err
	}
	if err := s.compact(now); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(s.path, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o600)
	if err != nil {
		return nil, err
	}
	s.f = f
	return s, nil
}

func loadSalt(path string) ([]byte, error) {
	b, err := os.ReadFile(path)
	if err == nil && len(b) == 32 {
		return b, nil
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	salt := make([]byte, 32)
	if _, err := rand.Read(salt); err != nil {
		return nil, err
	}
	if err := writeFileSync(path, salt); err != nil {
		return nil, err
	}
	return salt, nil
}

func (s *Store) load() error {
	f, err := os.Open(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer f.Close()
	r := bufio.NewReader(f)
	line := 0
	for {
		b, err := r.ReadBytes('\n')
		if len(bytes.TrimSpace(b)) > 0 {
			line++
			var rec Record
			if jerr := json.Unmarshal(b, &rec); jerr != nil || rec.ID == "" {
				if err == io.EOF {
					break // a torn final write
				}
				return fmt.Errorf("%s line %d: corrupt record", logName, line)
			}
			s.remember(&rec)
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) remember(rec *Record) {
	if _, ok := s.records[rec.ID]; !ok {
		s.order = append(s.order, rec.ID)
	}
	s.records[rec.ID] = rec
}

func (s *Store) compact(now time.Time) error {
	var buf bytes.Buffer
	var keep []string
	for _, id := range s.order {
		rec := s.records[id]
		if rec.Status != StatusPending && now.Sub(rec.CreatedAt) > keepFor {
			delete(s.records, id)
			continue
		}
		keep = append(keep, id)
		b, err := json.Marshal(rec)
		if err != nil {
			return err
		}
		buf.Write(b)
		buf.WriteByte('\n')
	}
	s.order = keep
	return writeFileSync(s.path, buf.Bytes())
}

// writeFileSync writes a file atomically: a synced temp file renamed over the target, then the directory synced.
func writeFileSync(path string, data []byte) error {
	tmp := path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	if d, err := os.Open(filepath.Dir(path)); err == nil {
		_ = d.Sync()
		d.Close()
	}
	return nil
}

// Put appends rec and syncs it to disk before returning.
func (s *Store) Put(rec *Record) error {
	b, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	b = append(b, '\n')
	if _, err := s.f.Write(b); err != nil {
		return err
	}
	if err := s.f.Sync(); err != nil {
		return err
	}
	s.remember(rec)
	return nil
}

// Get returns the live record, or nil.
func (s *Store) Get(id string) *Record { return s.records[id] }

// All returns the live records, oldest first.
func (s *Store) All() []*Record {
	out := make([]*Record, 0, len(s.order))
	for _, id := range s.order {
		out = append(out, s.records[id])
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].CreatedAt.Before(out[j].CreatedAt) })
	return out
}

// Close closes the log and releases the state directory lock.
func (s *Store) Close() error {
	err := s.f.Close()
	if s.lock != nil {
		_ = s.lock.Close()
		s.lock = nil
	}
	return err
}

func newID() string {
	b := make([]byte, 12)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return "drip_" + hex.EncodeToString(b)
}
