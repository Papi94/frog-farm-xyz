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
	// SDK is set on ticks decided by an SDK strategy: the engine's outcome and the signal fetches.
	SDK *SDKTick `json:"sdk,omitempty"`
	// ParamsHash identifies the owner's parameters the tick ran under. For a hosted (fleet) tick it is the verified
	// settingsHash, keccak256 of the canonical settings JSON in the owner's transaction, and SettingsTx is that
	// transaction.
	ParamsHash string `json:"paramsHash,omitempty"`
	SettingsTx string `json:"settingsTx,omitempty"`

	// Report is set only on the separate records the reporter writes for a signed-report or authorization ingest
	// that failed, was rejected, was skipped, or needed retries. Such records carry no execution, so they never count
	// as trades.
	Report *ReportOutcome `json:"report,omitempty"`
}

// ReportOutcome records one report or authorization ingest. It holds only fixed codes and categories, never the
// indexer's address, the request, or error text.
type ReportOutcome struct {
	// Kind is the report kind, "authorization", "revocation", or "queue" for reports dropped because the queue was
	// full.
	Kind     string `json:"kind"`
	GrantID  string `json:"grantId,omitempty"`
	Sequence uint64 `json:"sequence,omitempty"`
	Nonce    uint64 `json:"nonce,omitempty"`
	// Status is accepted, rejected, failed, skipped, or dropped. A signed report is dropped when the indexer did not
	// answer within the bounded attempts; its sequence is never reused. Ticks dropped from a full queue or at
	// shutdown are dropped too, with Dropped counting them.
	Status string `json:"status"`
	// Code is the indexer's response code, or the local reason a report was skipped.
	Code     string `json:"code,omitempty"`
	Attempts int    `json:"attempts,omitempty"`
	// Problem is a fixed transport category such as timeout or unreachable.
	Problem string `json:"problem,omitempty"`
	Dropped int64  `json:"dropped,omitempty"`
	// Effect is a fixed code for what the outcome leaves in place at the indexer, set when the owner must act. A
	// revocation the indexer did not store sets reporter-still-authorized: the indexer keeps its current
	// authorization for the grant. An authorization it did not store sets grant-not-reported.
	Effect string `json:"effect,omitempty"`
	// Action is a fixed code for what the owner must do about Effect: sign-new-revocation-and-restart or
	// sign-new-authorization-and-restart when the rejection is final for the signed bytes, or
	// fix-indexer-configuration when a new signature would be refused the same way.
	Action string `json:"action,omitempty"`
	// Repeats counts identical earlier occurrences this record also stands for. It is set only on an authorization or
	// revocation outcome with action fix-indexer-configuration, which the reporter meets before every report or tick
	// while the indexer stays misconfigured. The first occurrence is written in full. Identical occurrences (the same
	// kind, grant, nonce, status, code, problem, effect, and action) within the reporter's repeat window, 10 minutes
	// after the last written record of that outcome, are counted instead of written. The next identical occurrence
	// after the window is written with Repeats set to the count. When the outcome changes or the reporter stops, the
	// last counted occurrence is written, with its own time and Repeats set to the number counted before it. So the
	// number of occurrences is the number of records plus the sum of Repeats. Other outcomes never set it.
	Repeats int64 `json:"repeats,omitempty"`
}

// Log is an append-only JSONL writer. It is safe for concurrent use: the farmhand's tick loop and the reporter's
// worker share one Log, and mu makes each record one whole write, so lines never interleave.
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

// Close closes the file after any append in progress. Later appends fail.
func (l *Log) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.f.Close()
}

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
