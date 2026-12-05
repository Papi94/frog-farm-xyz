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
	"time"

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
	AdapterCode   *AdapterCodeBatch    `json:"adapterCode,omitempty"`
	AdapterChange *AdapterChange       `json:"adapterChange,omitempty"`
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
	recAdapterCode   = "adapterCode"
	recAdapterChange = "adapterChange"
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
	// dir is the data directory; limits is the agent-record high-water mark (usage.go), with the cached free space.
	dir             string
	limits          StorageLimits
	free            int64
	freeAt          time.Time
	highWaterWarned bool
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
	s := &Store{f: f, lock: lock, meta: meta, st: newState(meta.ChainID, meta.Factory), logger: logger, dir: dir}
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
		if err := s.applyRecord(rec, lineNo == 1, int64(len(line))); err != nil {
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

// applyRecord applies one replayed record; n is its line length, which the agent byte quotas count.
func (s *Store) applyRecord(rec record, first bool, n int64) error {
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
		a.bytes = n
		s.st.applyAuthorization(a)
	case recReport:
		if rec.Report == nil {
			return errors.New("empty report record")
		}
		r, err := parseReport(*rec.Report)
		if err != nil {
			return err
		}
		r.bytes = n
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
	case recAdapterCode:
		return s.st.applyAdapterCodeRecord(rec.AdapterCode)
	case recAdapterChange:
		return s.st.applyAdapterChangeRecord(rec.AdapterChange)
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
	line, err := encodeLine(rec)
	if err != nil {
		return err
	}
	return s.appendLineLocked(line)
}

// encodeLine returns rec as one checksummed log line.
func encodeLine(rec record) ([]byte, error) {
	body, err := json.Marshal(rec)
	if err != nil {
		return nil, err
	}
	line := make([]byte, 0, len(body)+10)
	line = fmt.Appendf(line, "%08x ", crc32.Checksum(body, castagnoli))
	line = append(line, body...)
	line = append(line, '\n')
	return line, nil
}

func (s *Store) appendLineLocked(line []byte) error {
	if s.broken != nil {
		return s.broken
	}
	if s.f == nil {
		return errors.New("store: closed")
	}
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
// An identical resubmission of an authorization stored in the stream returns ErrDuplicate without writing.
func (s *Store) CommitAuthorization(rec AuthorizationRecord, check AuthorizationCheck) error {
	return s.CommitAuthorizationWith(rec, CommitOptions{}, check)
}

// CommitAuthorizationWith is CommitAuthorization with opts. A revocation is exempt from opts.Quota and may pass the
// storage high-water mark by RevocationAllowance; any other authorization above it returns ErrStorageFull.
func (s *Store) CommitAuthorizationWith(rec AuthorizationRecord, opts CommitOptions, check AuthorizationCheck) error {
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
	if s.storedAuthorizationLocked(rec) {
		return ErrDuplicate
	}
	if err := check(cur); err != nil {
		return err
	}
	line, err := encodeLine(record{Type: recAuthorization, Authorization: &rec})
	if err != nil {
		return err
	}
	n := int64(len(line))
	var allowance int64
	if a.Parsed.IsRevocation() {
		// A revocation is exempt from the quota and may pass the high-water mark by RevocationAllowance: an operator
		// can always stop a reporter.
		allowance = RevocationAllowance
	} else if err := s.checkQuotaLocked(opts.Quota, a.Parsed.Vault, a.Parsed.Operator, rec.ReceivedAt, n); err != nil {
		return err
	}
	if err := s.checkHighWaterLocked(n, allowance); err != nil {
		return err
	}
	if err := s.appendLineLocked(line); err != nil {
		return err
	}
	a.bytes = n
	s.st.applyAuthorization(a)
	return nil
}

// storedAuthorizationLocked reports whether rec, with the same chain, message, and signature, is already in its
// stream's history.
func (s *Store) storedAuthorizationLocked(rec AuthorizationRecord) bool {
	a, err := rec.Authorization.Parse()
	if err != nil {
		return false
	}
	st := s.st.stream(KeyOfAuthorization(a), false)
	if st == nil {
		return false
	}
	for i := len(st.history) - 1; i >= 0; i-- {
		h := st.history[i]
		if h.Record.Signature == rec.Signature && h.Record.ChainID == rec.ChainID && authEqual(h.Parsed, a) {
			return true
		}
	}
	return false
}

// IsStoredAuthorization reports whether rec (chain, message, and signature) is already stored. It does no signature
// work: an exact copy of a stored record was verified when it was accepted.
func (s *Store) IsStoredAuthorization(rec AuthorizationRecord) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.storedAuthorizationLocked(rec)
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
	// LastInEpoch is the last stored report accepted under Current (the current epoch), or nil. Sequences increase
	// within an epoch; a new authorization starts a new one.
	LastInEpoch *Report
	// Grant is the indexed grant, or nil when the follower has not seen it yet.
	Grant *Grant
}

// ReportCheck validates a report against stored state under the store lock.
type ReportCheck func(ReportContext) error

// CommitReport durably stores a report that passes check, together with the stored highest-nonce authorization
// that check accepted it under. An exact resubmission of a stored report returns ErrDuplicate without writing.
func (s *Store) CommitReport(rec ReportRecord, check ReportCheck) error {
	return s.CommitReportWith(rec, CommitOptions{}, check)
}

// CommitReportWith is CommitReport with opts. Every report is subject to the storage high-water mark
// (ErrStorageFull).
func (s *Store) CommitReportWith(rec ReportRecord, opts CommitOptions, check ReportCheck) error {
	rec.Authorization = SignedAuthorization{}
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
			// An epoch's reports are contiguous at the end of the stream: epochs only increase.
			if ctx.Current != nil && ctx.Last.Epoch == ctx.Current.Parsed.Nonce {
				ctx.LastInEpoch = ctx.Last
			}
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
	// Record the authorization the report was accepted under, so the browser can verify both signatures. Its nonce is
	// the report's epoch.
	rec.Authorization = SignedAuthorization{
		Authorization: ctx.Current.Record.Authorization,
		Signature:     ctx.Current.Record.Signature,
	}
	r.Record = rec
	r.Epoch = ctx.Current.Parsed.Nonce
	line, err := encodeLine(record{Type: recReport, Report: &rec})
	if err != nil {
		return err
	}
	n := int64(len(line))
	if err := s.checkQuotaLocked(opts.Quota, r.Parsed.Vault, r.Parsed.Operator, rec.ReceivedAt, n); err != nil {
		return err
	}
	if err := s.checkHighWaterLocked(n, 0); err != nil {
		return err
	}
	if err := s.appendLineLocked(line); err != nil {
		return err
	}
	r.bytes = n
	s.st.applyReport(r)
	return nil
}

// isDuplicateLocked reports whether the stream already holds a report with r's chain, message, signature, and
// payload, in any epoch.
func (s *Store) isDuplicateLocked(r *Report) bool {
	st := s.st.stream(KeyOfReport(r.Parsed), false)
	if st == nil {
		return false
	}
	prev := st.bySig[r.Record.Signature]
	return prev != nil && prev.Record.ChainID == r.Record.ChainID && prev.Record.Report == r.Record.Report &&
		prev.Record.PayloadBase64 == r.Record.PayloadBase64
}

// IsDuplicateReport reports whether rec (chain, message, signature, and payload) was already stored. It does no
// signature work: an exact copy of a stored record was verified when it was accepted.
func (s *Store) IsDuplicateReport(rec ReportRecord) bool {
	r, err := parseReport(rec)
	if err != nil {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.isDuplicateLocked(r)
}
