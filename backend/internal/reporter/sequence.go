package reporter

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"math/big"
	"os"
	"sort"
	"strconv"
	"sync"

	"github.com/ethereum/go-ethereum/common"
)

// SequenceSuffix is appended to the audit log path to name the sequence file, so the counters live next to the audit
// log they belong to.
const SequenceSuffix = ".report-sequences.json"

const (
	sequenceSchemaVersion = "1"
	maxSequenceFileBytes  = 1 << 20
	maxCounters           = 1024
)

// SequencePath returns the sequence file for an audit log.
func SequencePath(auditLog string) string { return auditLog + SequenceSuffix }

// CounterKey identifies one report counter: sequences strictly increase per chain, vault, grant, and operator.
type CounterKey struct {
	ChainID  uint64
	Vault    common.Address
	GrantID  *big.Int
	Operator common.Address
}

func (k CounterKey) id() string {
	return strconv.FormatUint(k.ChainID, 10) + "/" + k.Vault.Hex() + "/" + k.GrantID.String() + "/" + k.Operator.Hex()
}

type counter struct {
	key      CounterKey
	sequence uint64
	issuedAt uint64
}

type counterJSON struct {
	ChainID  uint64 `json:"chainId"`
	Vault    string `json:"vault"`
	GrantID  string `json:"grantId"`
	Operator string `json:"operator"`
	Sequence string `json:"sequence"`
	IssuedAt string `json:"issuedAt"`
}

type sequenceFile struct {
	SchemaVersion string        `json:"schemaVersion"`
	Counters      []counterJSON `json:"counters"`
}

// Sequences is the durable per-grant report counter. Reserve commits the incremented counter to disk before it
// returns, and the reporter signs only after that, so a crash can leave a gap but never reuses a sequence. It also
// keeps the last issuedAt, so issuedAt never goes backwards when the clock does.
//
// One process owns the file, as with the audit log.
type Sequences struct {
	path     string
	mu       sync.Mutex
	counters map[string]counter
}

// OpenSequences loads the sequence file at path. A missing file starts every counter at zero. A file that cannot be
// parsed is an error, never a reset.
func OpenSequences(path string) (*Sequences, error) {
	s := &Sequences{path: path, counters: map[string]counter{}}
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return s, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, maxSequenceFileBytes+1))
	if err != nil {
		return nil, err
	}
	if len(b) > maxSequenceFileBytes {
		return nil, errors.New("sequence file is too large")
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	var sf sequenceFile
	if err := dec.Decode(&sf); err != nil {
		return nil, fmt.Errorf("sequence file: %w", err)
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return nil, errors.New("sequence file: trailing data")
	}
	if sf.SchemaVersion != sequenceSchemaVersion {
		return nil, errors.New("sequence file: unsupported schemaVersion")
	}
	for _, c := range sf.Counters {
		k := CounterKey{ChainID: c.ChainID}
		var ok bool
		if !common.IsHexAddress(c.Vault) || !common.IsHexAddress(c.Operator) {
			return nil, errors.New("sequence file: bad address")
		}
		k.Vault, k.Operator = common.HexToAddress(c.Vault), common.HexToAddress(c.Operator)
		if k.GrantID, ok = new(big.Int).SetString(c.GrantID, 10); !ok || k.GrantID.Sign() <= 0 {
			return nil, errors.New("sequence file: bad grantId")
		}
		seq, err1 := strconv.ParseUint(c.Sequence, 10, 64)
		at, err2 := strconv.ParseUint(c.IssuedAt, 10, 64)
		if err1 != nil || err2 != nil {
			return nil, errors.New("sequence file: bad sequence or issuedAt")
		}
		if _, dup := s.counters[k.id()]; dup {
			return nil, errors.New("sequence file: duplicate counter")
		}
		s.counters[k.id()] = counter{key: k, sequence: seq, issuedAt: at}
	}
	return s, nil
}

// Path returns the sequence file path.
func (s *Sequences) Path() string { return s.path }

// Last returns the last reserved sequence and issuedAt for k, or zeros.
func (s *Sequences) Last(k CounterKey) (sequence, issuedAt uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c := s.counters[k.id()]
	return c.sequence, c.issuedAt
}

// ErrIssuedAfterLimit means the issuedAt Reserve would assign is after the caller's limit, typically the
// authorization's expiresAt after the clock went backwards. Nothing was reserved.
var ErrIssuedAfterLimit = errors.New("issuedAt would be after the limit")

// Reserve increments k's counter, sets issuedAt to max(now, the last issuedAt), and durably writes the file before
// returning them. When that issuedAt would be after notAfter, it returns ErrIssuedAfterLimit and reserves nothing, so
// a report skipped for that reason uses no sequence. On a write error the counter is unchanged in memory and nothing
// may be signed.
func (s *Sequences) Reserve(k CounterKey, now, notAfter uint64) (sequence, issuedAt uint64, err error) {
	if k.GrantID == nil || k.GrantID.Sign() <= 0 {
		return 0, 0, errors.New("counter needs a grant ID")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.counters[k.id()]
	if !ok {
		c = counter{key: CounterKey{ChainID: k.ChainID, Vault: k.Vault, GrantID: new(big.Int).Set(k.GrantID), Operator: k.Operator}}
	}
	if max(now, c.issuedAt) > notAfter {
		return 0, 0, ErrIssuedAfterLimit
	}
	if c.sequence == math.MaxUint64 {
		return 0, 0, errors.New("report sequence exhausted")
	}
	c.sequence++
	c.issuedAt = max(now, c.issuedAt)
	next := make(map[string]counter, len(s.counters)+1)
	for id, v := range s.counters {
		next[id] = v
	}
	next[k.id()] = c
	if len(next) > maxCounters {
		return 0, 0, errors.New("too many report counters")
	}
	if err := s.write(next); err != nil {
		return 0, 0, fmt.Errorf("write sequence file: %w", err)
	}
	s.counters = next
	return c.sequence, c.issuedAt, nil
}

func (s *Sequences) write(counters map[string]counter) error {
	ids := make([]string, 0, len(counters))
	for id := range counters {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	sf := sequenceFile{SchemaVersion: sequenceSchemaVersion, Counters: make([]counterJSON, 0, len(ids))}
	for _, id := range ids {
		c := counters[id]
		sf.Counters = append(sf.Counters, counterJSON{
			ChainID: c.key.ChainID, Vault: c.key.Vault.Hex(), GrantID: c.key.GrantID.String(), Operator: c.key.Operator.Hex(),
			Sequence: strconv.FormatUint(c.sequence, 10), IssuedAt: strconv.FormatUint(c.issuedAt, 10),
		})
	}
	b, err := json.MarshalIndent(sf, "", "  ")
	if err != nil {
		return err
	}
	return WriteFileAtomic(s.path, append(b, '\n'), 0o600)
}
