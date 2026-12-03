// Package audit appends one JSON record per tick to an append-only JSONL file. Records carry strategy and provider
// versions, the snapshot hash, the provider answer, the decision, the policy result, the simulation, and the
// transaction outcome. They never carry credentials or signing material: records are built from typed fields only,
// and every line passes through a redactor before it is written.
package audit

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"sync"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/market"
	"github.com/Papi94/frog-farm-xyz/backend/internal/policy"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
)

// SchemaVersion versions the audit record layout.
const SchemaVersion = "1"

// maxLineBytes bounds one record when reading the log back.
const maxLineBytes = 1 << 20

// Strategy identifies the template.
type Strategy struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

// Provider identifies the decision provider configuration.
type Provider struct {
	Name  string `json:"name"`
	Model string `json:"model"`
}

// Record is one tick.
type Record struct {
	SchemaVersion string           `json:"schemaVersion"`
	Time          time.Time        `json:"time"`
	Farmhand      string           `json:"farmhand"`
	Strategy      Strategy         `json:"strategy"`
	Provider      Provider         `json:"provider"`
	ChainID       uint64           `json:"chainId"`
	Vault         string           `json:"vault"`
	Operator      string           `json:"operator"`
	DryRun        bool             `json:"dryRun"`
	SnapshotHash  string           `json:"snapshotHash,omitempty"`
	Snapshot      *market.Snapshot `json:"snapshot,omitempty"`
	Answer        *provider.Answer `json:"answer,omitempty"`
	ProviderError string           `json:"providerError,omitempty"`
	Policy        *policy.Result   `json:"policy,omitempty"`
	Decision      json.RawMessage  `json:"decision,omitempty"`
	Execution     *exec.Result     `json:"execution,omitempty"`
	Error         string           `json:"error,omitempty"`
}

// Log is an append-only JSONL writer.
type Log struct {
	mu       sync.Mutex
	f        *os.File
	redactor *redact.Redactor
}

// Open opens or creates the log for appending with mode 0600.
func Open(path string, r *redact.Redactor) (*Log, error) {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o600)
	if err != nil {
		return nil, err
	}
	// The create mode applies only to new files; tighten an existing log that is readable by others.
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		return nil, err
	}
	return &Log{f: f, redactor: r}, nil
}

// Append writes one record as a single line and syncs it to disk.
func (l *Log) Append(r Record) error {
	r.SchemaVersion = SchemaVersion
	b, err := json.Marshal(r)
	if err != nil {
		return fmt.Errorf("encode audit record: %w", err)
	}
	line := []byte(l.redactor.String(string(b)))
	line = append(line, '\n')
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, err := l.f.Write(line); err != nil {
		return err
	}
	return l.f.Sync()
}

// Close closes the file.
func (l *Log) Close() error { return l.f.Close() }

// Trades returns the times of signed or submitted transactions recorded in the log at path, so cooldown and daily limits
// survive restarts. A missing file means no trades.
func Trades(path string) ([]time.Time, error) {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return tradesFrom(f)
}

func tradesFrom(r io.Reader) ([]time.Time, error) {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 64<<10), maxLineBytes)
	var out []time.Time
	for sc.Scan() {
		var rec struct {
			Time      time.Time `json:"time"`
			Execution *struct {
				Submitted bool `json:"submitted"`
				Signed    bool `json:"signed"`
			} `json:"execution"`
		}
		if err := json.Unmarshal(sc.Bytes(), &rec); err != nil {
			return nil, fmt.Errorf("audit log line: %w", err)
		}
		if rec.Execution != nil && (rec.Execution.Submitted || rec.Execution.Signed) {
			out = append(out, rec.Time)
		}
	}
	return out, sc.Err()
}
