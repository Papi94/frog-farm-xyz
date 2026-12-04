package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/reporter"
)

// TxSender broadcasts the operator's signed execute and reads its receipt. *ethclient.Client satisfies it. It is
// set only when the user started the binary with --live: New refuses a sender in practice mode, so practice cannot
// broadcast by construction.
type TxSender interface {
	PendingNonceAt(ctx context.Context, account common.Address) (uint64, error)
	SuggestGasTipCap(ctx context.Context) (*big.Int, error)
	SendTransaction(ctx context.Context, tx *types.Transaction) error
	TransactionReceipt(ctx context.Context, txHash common.Hash) (*types.Receipt, error)
}

// ActionOptions configure the tools that sign with the agent's own keys.
type ActionOptions struct {
	// StateDir holds the agent's durable state: the operator lock, the revert breaker, report sequences, nonces, and
	// the latest reporter authorization per grant. It is created with mode 0700 on first use. The signing tools
	// refuse with state-dir-not-configured when it is empty.
	StateDir string
	// Sender broadcasts in live mode. It must be nil in practice mode.
	Sender TxSender
	// IngestHTTP replaces the BYO ingest HTTP client, for tests. Redirects are never followed.
	IngestHTTP *http.Client
	// ReceiptTimeout bounds the wait for an execute receipt, inside the per-call deadline. Default 40 s.
	ReceiptTimeout time.Duration
	// PollInterval is the receipt poll interval. Default 2 s.
	PollInterval time.Duration
	// Guards are the write throttle and the execute fee cap (writelimit.go, feecap.go).
	Guards GuardOptions
}

func (o *ActionOptions) check(practice bool) error {
	if practice && o.Sender != nil {
		return errors.New("agent: practice mode takes no transaction sender")
	}
	if o.ReceiptTimeout <= 0 {
		o.ReceiptTimeout = 40 * time.Second
	}
	if o.PollInterval <= 0 {
		o.PollInterval = 2 * time.Second
	}
	return nil
}

// Codes of the action tools' own refusals.
const (
	CodeStateDirNotConfigured = "state-dir-not-configured"
	CodeStateUnavailable      = "state-unavailable"
)

// State file names inside StateDir.
const (
	locksDir           = "locks"
	sequencesFile      = "report-sequences.json"
	noncesFile         = "nonces.json"
	authorizationsDir  = "authorizations"
	breakerFilePattern = "breaker-%d-%s.json"
	stateSchemaVersion = "1"
	maxStateFileBytes  = 1 << 20
	maxNonceCounters   = 4096
)

// actionState serializes the durable state. One process owns StateDir, as the operator lock enforces for trades.
type actionState struct {
	mu   sync.Mutex
	seqs *reporter.Sequences
}

// stateDir returns StateDir, created 0700, or a refusal.
func (a *Agent) stateDir() (string, *ToolError) {
	dir := a.o.Actions.StateDir
	if dir == "" {
		return "", fail(CodeStateDirNotConfigured)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", fail(CodeStateUnavailable)
	}
	return dir, nil
}

func (a *Agent) stateSubdir(name string) (string, *ToolError) {
	dir, terr := a.stateDir()
	if terr != nil {
		return "", terr
	}
	p := filepath.Join(dir, name)
	if err := os.MkdirAll(p, 0o700); err != nil {
		return "", fail(CodeStateUnavailable)
	}
	return p, nil
}

// sequences returns the durable report sequence counters, opened once.
func (a *Agent) sequences() (*reporter.Sequences, *ToolError) {
	a.act.mu.Lock()
	defer a.act.mu.Unlock()
	if a.act.seqs != nil {
		return a.act.seqs, nil
	}
	dir, terr := a.stateDir()
	if terr != nil {
		return nil, terr
	}
	s, err := reporter.OpenSequences(filepath.Join(dir, sequencesFile))
	if err != nil {
		return nil, fail(CodeStateUnavailable)
	}
	a.act.seqs = s
	return s, nil
}

type nonceFile struct {
	SchemaVersion string            `json:"schemaVersion"`
	Last          map[string]string `json:"last"`
}

// nextNonce durably reserves a nonce for key and returns it: max(last + 1, now). Using the clock as a floor keeps
// nonces increasing even if the state directory is lost. The file is written before the nonce is returned, so a
// nonce is never signed twice.
func (a *Agent) nextNonce(key string, now uint64) (uint64, *ToolError) {
	a.act.mu.Lock()
	defer a.act.mu.Unlock()
	dir, terr := a.stateDir()
	if terr != nil {
		return 0, terr
	}
	path := filepath.Join(dir, noncesFile)
	f := nonceFile{SchemaVersion: stateSchemaVersion, Last: map[string]string{}}
	if err := readStateJSON(path, &f); err != nil {
		return 0, fail(CodeStateUnavailable)
	}
	if f.SchemaVersion != stateSchemaVersion || f.Last == nil || len(f.Last) >= maxNonceCounters {
		return 0, fail(CodeStateUnavailable)
	}
	var last uint64
	if s, ok := f.Last[key]; ok {
		v, err := strconv.ParseUint(s, 10, 64)
		if err != nil {
			return 0, fail(CodeStateUnavailable)
		}
		last = v
	}
	if last == ^uint64(0) {
		return 0, fail(CodeStateUnavailable)
	}
	next := max(last+1, now)
	f.Last[key] = strconv.FormatUint(next, 10)
	if err := writeStateJSON(path, f); err != nil {
		return 0, fail(CodeStateUnavailable)
	}
	return next, nil
}

func authNonceKey(chainID uint64, v common.Address, grant *big.Int, operator common.Address) string {
	return fmt.Sprintf("authorization/%d/%s/%s/%s", chainID, hexAddr(v), grant, hexAddr(operator))
}

func proposalNonceKey(chainID uint64, v common.Address, operator common.Address) string {
	return fmt.Sprintf("proposal/%d/%s/%s", chainID, hexAddr(v), hexAddr(operator))
}

// saveAuthorization keeps the latest signed authorization for a grant, so a reporter can later prove it may
// propose. It is public data: the operator's signature over the vault, grant, operator, reporter, nonce, and expiry.
func (a *Agent) saveAuthorization(req report.AuthorizationRequest) *ToolError {
	dir, terr := a.stateSubdir(authorizationsDir)
	if terr != nil {
		return terr
	}
	b, err := reporter.MarshalRequest(req)
	if err != nil {
		return fail(CodeStateUnavailable)
	}
	a.act.mu.Lock()
	defer a.act.mu.Unlock()
	if err := reporter.WriteFileAtomic(filepath.Join(dir, authorizationName(req.ChainID, req.Authorization.Vault, req.Authorization.GrantID)), b, 0o600); err != nil {
		return fail(CodeStateUnavailable)
	}
	return nil
}

// loadAuthorization returns the saved authorization for a grant, verified, or nil when there is none.
func (a *Agent) loadAuthorization(grant *big.Int) (*report.AuthorizationRequest, *report.VerifiedAuthorization) {
	dir := a.o.Actions.StateDir
	if dir == "" {
		return nil, nil
	}
	a.act.mu.Lock()
	defer a.act.mu.Unlock()
	b, err := readLimited(filepath.Join(dir, authorizationsDir, authorizationName(a.o.Chain.ChainID, hexAddr(a.o.Vault), grant.String())))
	if err != nil || b == nil {
		return nil, nil
	}
	req, err := report.DecodeAuthorizationRequest(b)
	if err != nil {
		return nil, nil
	}
	va, err := req.Verify()
	if err != nil {
		return nil, nil
	}
	return &req, &va
}

func authorizationName(chainID uint64, v, grant string) string {
	return fmt.Sprintf("%d-%s-%s.json", chainID, strings.ToLower(v), grant)
}

// Breaker is the execute_trade revert breaker for one operator on one chain. Two consecutive on-chain reverts latch
// it, and it stays latched until the user runs frogfarm-agent reset-breaker. Simulation failures never count: they
// spend no gas.
type Breaker struct {
	SchemaVersion      string `json:"schemaVersion"`
	ConsecutiveReverts uint32 `json:"consecutiveReverts"`
	Latched            bool   `json:"latched"`
}

// BreakerRevertLimit is the number of consecutive reverts that latch the breaker.
const BreakerRevertLimit = 2

// BreakerPath returns the breaker file for an operator on a chain inside stateDir.
func BreakerPath(stateDir string, chainID uint64, operator common.Address) string {
	return filepath.Join(stateDir, fmt.Sprintf(breakerFilePattern, chainID, hexAddr(operator)))
}

// ReadBreaker reads the breaker. A missing file is a closed breaker with no reverts.
func ReadBreaker(stateDir string, chainID uint64, operator common.Address) (Breaker, error) {
	b := Breaker{SchemaVersion: stateSchemaVersion}
	if err := readStateJSON(BreakerPath(stateDir, chainID, operator), &b); err != nil {
		return Breaker{}, err
	}
	if b.SchemaVersion != stateSchemaVersion {
		return Breaker{}, errors.New("breaker file has an unknown schemaVersion")
	}
	return b, nil
}

// ResetBreaker closes the breaker and clears its revert count.
func ResetBreaker(stateDir string, chainID uint64, operator common.Address) error {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return err
	}
	return writeStateJSON(BreakerPath(stateDir, chainID, operator), Breaker{SchemaVersion: stateSchemaVersion})
}

// recordOutcome updates the breaker after a broadcast: a revert counts, a success clears the count.
func (a *Agent) recordOutcome(dir string, operator common.Address, reverted bool) (Breaker, error) {
	a.act.mu.Lock()
	defer a.act.mu.Unlock()
	b, err := ReadBreaker(dir, a.o.Chain.ChainID, operator)
	if err != nil {
		// An unreadable breaker file latches: the user resets it on purpose.
		b = Breaker{SchemaVersion: stateSchemaVersion, ConsecutiveReverts: BreakerRevertLimit, Latched: true}
	}
	if reverted {
		b.ConsecutiveReverts++
		if b.ConsecutiveReverts >= BreakerRevertLimit {
			b.Latched = true
		}
	} else if !b.Latched {
		b.ConsecutiveReverts = 0
	}
	return b, writeStateJSON(BreakerPath(dir, a.o.Chain.ChainID, operator), b)
}

func readLimited(path string) ([]byte, error) {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, maxStateFileBytes+1))
	if err != nil {
		return nil, err
	}
	if len(b) > maxStateFileBytes {
		return nil, errors.New("state file too large")
	}
	return b, nil
}

// readStateJSON decodes path into v strictly. A missing file leaves v unchanged.
func readStateJSON(path string, v any) error {
	b, err := readLimited(path)
	if err != nil || b == nil {
		return err
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	return dec.Decode(v)
}

func writeStateJSON(path string, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return reporter.WriteFileAtomic(path, append(b, '\n'), 0o600)
}
