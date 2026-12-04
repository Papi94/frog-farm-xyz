// Package store is the indexer's durable storage: an append-only, checksummed log file replayed into memory at
// startup. It uses only the standard library.
//
// Each line is "<crc32c as 8 hex digits> <JSON record>\n". A record is a chain batch (raw logs with block times and the
// new cursor), an accepted authorization, an accepted report, an accepted BYO proposal (proposals.go), or one of
// the money records in money.go: token metadata, cached Chainlink rounds, or a backfilled range of transfer logs; or a
// batch of fetched transaction fees (gas.go). Every commit writes one line and calls fsync before it returns, so an
// acknowledged authorization or report survives a crash, and a chain batch is applied all or nothing. At startup a
// torn final line (no newline or a bad checksum) is cut off; damage anywhere else stops the indexer instead of
// silently dropping history.
//
// The store never holds a request's network address: records are built only from signed messages, payload bytes,
// chain logs, and the indexer's own clock.
package store

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sync"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

// FileName is the log file inside the data directory.
const FileName = "indexer.log"

const lockName = "indexer.lock"

// formatVersion is the log format version recorded in the meta record.
const formatVersion = 1

var castagnoli = crc32.MakeTable(crc32.Castagnoli)

// Meta binds a data directory to one chain, factory, and start block. Open refuses a directory written for
// different values, so a configuration change cannot mix two chains' data.
type Meta struct {
	Version    int            `json:"version"`
	ChainID    uint64         `json:"chainId"`
	Factory    common.Address `json:"factory"`
	StartBlock uint64         `json:"startBlock"`
}

type record struct {
	Type          string               `json:"t"`
	Meta          *Meta                `json:"meta,omitempty"`
	Chain         *ChainBatch          `json:"chain,omitempty"`
	Authorization *AuthorizationRecord `json:"authorization,omitempty"`
	Report        *ReportRecord        `json:"report,omitempty"`
	TokenMeta     *TokenMeta           `json:"tokenMeta,omitempty"`
	Round         *RoundBatch          `json:"round,omitempty"`
	Transfers     *TransferBatch       `json:"transfers,omitempty"`
	Proposal      *ProposalRecord      `json:"proposal,omitempty"`
	Gas           *GasBatch            `json:"gas,omitempty"`
}

const (
	recMeta          = "meta"
	recChain         = "chain"
	recAuthorization = "authorization"
	recReport        = "report"
	recTokenMeta     = "tokenMeta"
	recRound         = "round"
	recTransfers     = "transfers"
	recProposal      = "proposal"
	recGas           = "gas"
)

// ErrDuplicate is returned by CommitAuthorization and CommitReport for an identical resubmission of a stored record.
var ErrDuplicate = errors.New("store: duplicate")

// Store is safe for concurrent use.
type Store struct {
	mu     sync.RWMutex
	f      *os.File
	lock   *os.File
	size   int64
	broken error
	meta   Meta
	st     *state
	logger *slog.Logger
	// persistedTo is the last block covered by a persisted chain batch, or StartBlock-1 before the first one.
	persistedTo  uint64
	hasPersisted bool
	// planCfg configures the plan, heartbeat, and activity reads (SetPlanConfig); planCfgGen counts its changes.
	planCfg    PlanConfig
	planCfgGen uint64
	// feeds caches each vault's built activity feed (activity.go).
	feeds feedCache
}

// Open opens or creates the store in dir and replays it.
func Open(dir string, meta Meta, logger *slog.Logger) (*Store, error) {
	return OpenWithGuards(dir, meta, nil, logger)
}

// OpenWithGuards is Open with the chain's guarded adapters whose profile allows a token's price check off: the
// settings assessment counts a grant through one as price-bounded (settings rule 21, unbounded-price). They are
// configuration, not chain data, so they are not written to the store; replay uses the ones given here.
func OpenWithGuards(dir string, meta Meta, guarded []common.Address, logger *slog.Logger) (*Store, error) {
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	meta.Version = formatVersion
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	lock, err := lockDir(filepath.Join(dir, lockName))
	if err != nil {
		return nil, err
	}
	path := filepath.Join(dir, FileName)
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE|os.O_APPEND, 0o600)
	if err != nil {
		lock.Close()
		return nil, err
	}
	s := &Store{f: f, lock: lock, meta: meta, st: newState(meta.ChainID, meta.Factory), logger: logger}
	s.st.guarded = append([]common.Address(nil), guarded...)
	s.st.money.start = meta.StartBlock
	if err := s.replay(); err != nil {
		s.Close()
		return nil, err
	}
	if s.size == 0 {
		if err := s.appendLocked(record{Type: recMeta, Meta: &meta}); err != nil {
			s.Close()
			return nil, err
		}
		if err := syncDir(dir); err != nil {
			s.Close()
			return nil, err
		}
	}
	return s, nil
}

// Close releases the file and the directory lock.
func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	var err error
	if s.f != nil {
		err = s.f.Close()
		s.f = nil
	}
	if s.lock != nil {
		s.lock.Close()
		s.lock = nil
	}
	return err
}

func syncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

func (s *Store) replay() error {
	if _, err := s.f.Seek(0, io.SeekStart); err != nil {
		return err
	}
	r := bufio.NewReader(s.f)
	var off int64
	lineNo := 0
	for {
		line, err := r.ReadBytes('\n')
		if len(line) == 0 && errors.Is(err, io.EOF) {
			break
		}
		lineNo++
		if err != nil && !errors.Is(err, io.EOF) {
			return err
		}
		rec, perr := decodeLine(line)
		if perr != nil {
			// Only the last line may be torn by a crash during append. Anything else is corruption.
			if _, peekErr := r.Peek(1); errors.Is(peekErr, io.EOF) {
				s.logger.Warn("dropping a torn final record from the store", "line", lineNo)
				if err := s.f.Truncate(off); err != nil {
					return err
				}
				if err := s.f.Sync(); err != nil {
					return err
				}
				break
			}
			return fmt.Errorf("store: line %d is corrupt; restore the data directory from a backup or resync", lineNo)
		}
		if err := s.applyRecord(rec, lineNo == 1); err != nil {
			return fmt.Errorf("store: line %d: %w", lineNo, err)
		}
		off += int64(len(line))
	}
	s.size = off
	return nil
}

func decodeLine(line []byte) (record, error) {
	var rec record
	if len(line) < 11 || line[len(line)-1] != '\n' || line[8] != ' ' {
		return rec, errors.New("bad line")
	}
	var want uint32
	if _, err := fmt.Sscanf(string(line[:8]), "%08x", &want); err != nil {
		return rec, errors.New("bad checksum field")
	}
	body := line[9 : len(line)-1]
	if crc32.Checksum(body, castagnoli) != want {
		return rec, errors.New("checksum mismatch")
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&rec); err != nil {
		return rec, err
	}
	return rec, nil
}

func (s *Store) applyRecord(rec record, first bool) error {
	if first != (rec.Type == recMeta) {
		return errors.New("the first record must be the only meta record")
	}
	switch rec.Type {
	case recMeta:
		if rec.Meta == nil || *rec.Meta != s.meta {
			return errors.New("data directory was written for another chain, factory, start block, or format; use a new data directory")
		}
	case recChain:
		if rec.Chain == nil {
			return errors.New("empty chain record")
		}
		if err := s.checkContiguous(*rec.Chain); err != nil {
			return err
		}
		s.st.applyChain(*rec.Chain, s.logger)
		s.persistedTo, s.hasPersisted = rec.Chain.To, true
	case recAuthorization:
		if rec.Authorization == nil {
			return errors.New("empty authorization record")
		}
		a, err := parseAuthorization(*rec.Authorization)
		if err != nil {
			return err
		}
		s.st.applyAuthorization(a)
	case recReport:
		if rec.Report == nil {
			return errors.New("empty report record")
		}
		r, err := parseReport(*rec.Report)
		if err != nil {
			return err
		}
		s.st.applyReport(r)
	case recProposal:
		if rec.Proposal == nil {
			return errors.New("empty proposal record")
		}
		ps, err := parseProposal(*rec.Proposal)
		if err != nil {
			return err
		}
		s.st.applyProposal(ps)
	case recTokenMeta, recRound, recTransfers:
		return s.st.applyMoneyRecord(rec)
	case recGas:
		return s.st.applyGasRecord(rec.Gas)
	default:
		return errors.New("unknown record type")
	}
	return nil
}

// checkContiguous requires a persisted batch to start right after the previous persisted batch.
func (s *Store) checkContiguous(b ChainBatch) error {
	want := s.meta.StartBlock
	if s.hasPersisted {
		want = s.persistedTo + 1
	}
	if b.From != want || b.To < b.From {
		return fmt.Errorf("chain batch %d-%d is not contiguous; expected it to start at %d", b.From, b.To, want)
	}
	return nil
}

func (s *Store) appendLocked(rec record) error {
	if s.broken != nil {
		return s.broken
	}
	if s.f == nil {
		return errors.New("store: closed")
	}
	body, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	line := make([]byte, 0, len(body)+10)
	line = fmt.Appendf(line, "%08x ", crc32.Checksum(body, castagnoli))
	line = append(line, body...)
	line = append(line, '\n')
	n, err := s.f.Write(line)
	if err == nil {
		err = s.f.Sync()
	}
	if err != nil {
		// Roll back a partial append so the next one starts on a line boundary. If that fails too, stop writing.
		if terr := s.f.Truncate(s.size); terr != nil {
			s.broken = errors.New("store: write failed and could not be rolled back")
		}
		return fmt.Errorf("store: append: %w", err)
	}
	s.size += int64(n)
	return nil
}

// Cursor returns the last processed block, or false before the first batch.
func (s *Store) Cursor() (Cursor, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.st.cursor == nil {
		return Cursor{}, false
	}
	return *s.st.cursor, true
}

// Meta returns the store's binding.
func (s *Store) Meta() Meta { return s.meta }

// CommitChain applies a processed block range. It must start right after the current cursor, or at the start block.
// With persist false, an empty batch only advances the in-memory cursor; after a restart the follower re-reads those
// empty blocks. A persisted batch covers every block since the previous persisted batch, so the log stays contiguous.
func (s *Store) CommitChain(b ChainBatch, persist bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	want := s.meta.StartBlock
	if s.st.cursor != nil {
		want = s.st.cursor.Block + 1
	}
	if b.From != want || b.To < b.From {
		return fmt.Errorf("store: chain batch %d-%d does not start at %d", b.From, b.To, want)
	}
	for i, l := range b.Logs {
		if l.Block < b.From || l.Block > b.To {
			return errors.New("store: log outside the batch range")
		}
		if i > 0 && (l.Block < b.Logs[i-1].Block || (l.Block == b.Logs[i-1].Block && l.Index <= b.Logs[i-1].Index)) {
			return errors.New("store: logs are not in chain order")
		}
	}
	for i, t := range b.Txs {
		if t.Block < b.From || t.Block > b.To {
			return errors.New("store: settings transaction outside the batch range")
		}
		if i > 0 && (t.Block < b.Txs[i-1].Block || (t.Block == b.Txs[i-1].Block && t.TxIndex <= b.Txs[i-1].TxIndex)) {
			return errors.New("store: settings transactions are not in chain order")
		}
	}
	if len(b.Logs) > 0 || len(b.Txs) > 0 {
		persist = true
	}
	if persist {
		rec := b
		rec.From = s.meta.StartBlock
		if s.hasPersisted {
			rec.From = s.persistedTo + 1
		}
		if err := s.appendLocked(record{Type: recChain, Chain: &rec}); err != nil {
			return err
		}
		s.persistedTo, s.hasPersisted = rec.To, true
	}
	s.st.applyChain(b, s.logger)
	return nil
}

// VaultAddresses returns every indexed vault in creation order.
func (s *Store) VaultAddresses() []common.Address {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return append([]common.Address(nil), s.st.vaultOrder...)
}

// HasVault reports whether the factory created vault.
func (s *Store) HasVault(vault common.Address) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.st.vaults[vault] != nil
}

// AuthorizationCheck validates a new authorization against the stored highest-nonce authorization (nil if none).
// It runs under the store lock, so no other commit for the same stream can interleave.
type AuthorizationCheck func(current *Authorization) error

// CommitAuthorization durably stores an authorization that passes check, then makes it the stream's current one.
// An identical resubmission of the current authorization returns ErrDuplicate without writing.
func (s *Store) CommitAuthorization(rec AuthorizationRecord, check AuthorizationCheck) error {
	a, err := parseAuthorization(rec)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var cur *Authorization
	if st := s.st.stream(KeyOfAuthorization(a.Parsed), false); st != nil {
		cur = st.current
	}
	if cur != nil && cur.Record.Signature == rec.Signature && cur.Record.ChainID == rec.ChainID &&
		authEqual(cur.Parsed, a.Parsed) {
		return ErrDuplicate
	}
	if err := check(cur); err != nil {
		return err
	}
	if err := s.appendLocked(record{Type: recAuthorization, Authorization: &rec}); err != nil {
		return err
	}
	s.st.applyAuthorization(a)
	return nil
}

func authEqual(a, b report.Authorization) bool {
	return a.Vault == b.Vault && a.GrantID.Cmp(b.GrantID) == 0 && a.Operator == b.Operator &&
		a.Reporter == b.Reporter && a.Nonce == b.Nonce && a.ExpiresAt == b.ExpiresAt
}

// ReportContext is what a report check sees under the store lock.
type ReportContext struct {
	// Current is the stored highest-nonce authorization for the report's stream, or nil.
	Current *Authorization
	// Last is the last stored report in the stream, or nil.
	Last *Report
	// Grant is the indexed grant, or nil when the follower has not seen it yet.
	Grant *Grant
}

// ReportCheck validates a report against stored state under the store lock.
type ReportCheck func(ReportContext) error

// CommitReport durably stores a report that passes check, together with the stored highest-nonce authorization
// that check accepted it under. A resubmission with the same sequence and signature returns ErrDuplicate without
// writing.
func (s *Store) CommitReport(rec ReportRecord, check ReportCheck) error {
	r, err := parseReport(rec)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.isDuplicateLocked(r) {
		return ErrDuplicate
	}
	ctx := ReportContext{}
	if st := s.st.stream(KeyOfReport(r.Parsed), false); st != nil {
		ctx.Current = st.current
		if n := len(st.reports); n > 0 {
			ctx.Last = st.reports[n-1]
		}
	}
	if v := s.st.vaults[r.Parsed.Vault]; v != nil {
		if g := v.grants[r.Parsed.GrantID.String()]; g != nil {
			cp := g.Grant
			ctx.Grant = &cp
		}
	}
	if err := check(ctx); err != nil {
		return err
	}
	if ctx.Current == nil {
		return errors.New("store: report check passed without a stored authorization")
	}
	// Record the authorization the report was accepted under, so the browser can verify both signatures.
	rec.Authorization = SignedAuthorization{
		Authorization: ctx.Current.Record.Authorization,
		Signature:     ctx.Current.Record.Signature,
	}
	r.Record = rec
	if err := s.appendLocked(record{Type: recReport, Report: &rec}); err != nil {
		return err
	}
	s.st.applyReport(r)
	return nil
}

func (s *Store) isDuplicateLocked(r *Report) bool {
	st := s.st.stream(KeyOfReport(r.Parsed), false)
	if st == nil {
		return false
	}
	prev := st.bySeq[r.Parsed.Sequence]
	return prev != nil && prev.Record.Signature == r.Record.Signature && prev.Record.ChainID == r.Record.ChainID
}

// IsDuplicateReport reports whether rec was already stored with the same sequence and signature.
func (s *Store) IsDuplicateReport(rec ReportRecord) bool {
	r, err := parseReport(rec)
	if err != nil {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.isDuplicateLocked(r)
}
