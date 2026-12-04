package agent

import (
	"context"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/reporter"
)

// Pending kinds: a signed request that the ingest has not settled is kept in StateDir/pending until it is accepted
// or rejected, and submit_report {retryPending: true} sends it again, byte for byte.
const (
	pendingReport        = "report"
	pendingAuthorization = "authorization"
	pendingDir           = "pending"
	submittedSuffix      = ".submitted"
)

type pendingItem struct {
	kind    string
	grantID string
	// serial is the report sequence or the authorization nonce.
	serial string
}

// name sorts by kind (authorizations first, so a reporter is authorized before its reports), then grant and serial.
func (it pendingItem) name(chainID uint64, v common.Address) string {
	order := "1"
	if it.kind == pendingAuthorization {
		order = "0"
	}
	return fmt.Sprintf("%s-%s-%d-%s-%020s-%020s.json", order, it.kind, chainID, hexAddr(v), it.grantID, it.serial)
}

func parsePendingName(name string) (pendingItem, bool) {
	parts := strings.Split(strings.TrimSuffix(name, ".json"), "-")
	if len(parts) != 6 || (parts[1] != pendingReport && parts[1] != pendingAuthorization) {
		return pendingItem{}, false
	}
	trim := func(s string) string {
		s = strings.TrimLeft(s, "0")
		if s == "" {
			return "0"
		}
		return s
	}
	return pendingItem{kind: parts[1], grantID: trim(parts[4]), serial: trim(parts[5])}, true
}

func pendingPath(kind string) string {
	if kind == pendingAuthorization {
		return BYOAuthorizationsPath
	}
	return BYOReportsPath
}

// deliver posts a signed request once. Accepted and rejected settle it; retry and a failed delivery keep it pending.
// An ingest that did not answer, or answered with something other than its response shape, is an error
// (ingest-unreachable or ingest-bad-response), so a host never mistakes it for a result; the request stays pending.
func (a *Agent) deliver(ctx context.Context, it pendingItem, body []byte) (Submission, *ToolError) {
	sub, terr := a.postIngest(ctx, pendingPath(it.kind), body)
	if terr != nil {
		return Submission{}, terr
	}
	if terr := a.settle(it, body, &sub); terr != nil {
		return Submission{}, terr
	}
	if sub.Status == SubmitFailed {
		if sub.Code != nil && *sub.Code == "bad-response" {
			return Submission{}, fail(CodeIngestBadResponse)
		}
		return Submission{}, fail(CodeIngestUnreachable)
	}
	return sub, nil
}

// settle records the outcome of one post.
func (a *Agent) settle(it pendingItem, body []byte, sub *Submission) *ToolError {
	dir, terr := a.stateSubdir(pendingDir)
	if terr != nil {
		return terr
	}
	path := filepath.Join(dir, it.name(a.o.Chain.ChainID, a.o.Vault))
	a.act.mu.Lock()
	defer a.act.mu.Unlock()
	switch sub.Status {
	case SubmitAccepted, SubmitRejected:
		if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
			return fail(CodeStateUnavailable)
		}
		if sub.Status == SubmitAccepted && it.kind == pendingAuthorization {
			return a.markSubmitted(body)
		}
	default:
		if err := reporter.WriteFileAtomic(path, body, 0o600); err != nil {
			return fail(CodeStateUnavailable)
		}
		sub.Pending = true
	}
	return nil
}

// markSubmitted records an authorization the ingest accepted, or clears the record after an accepted revocation.
// Callers hold act.mu.
func (a *Agent) markSubmitted(body []byte) *ToolError {
	req, err := report.DecodeAuthorizationRequest(body)
	if err != nil {
		return fail(CodeStateUnavailable)
	}
	dir, terr := a.stateSubdir(authorizationsDir)
	if terr != nil {
		return terr
	}
	path := filepath.Join(dir, authorizationName(req.ChainID, req.Authorization.Vault, req.Authorization.GrantID)+submittedSuffix)
	if req.Authorization.Reporter == hexAddr(common.Address{}) {
		if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
			return fail(CodeStateUnavailable)
		}
		return nil
	}
	if err := reporter.WriteFileAtomic(path, body, 0o600); err != nil {
		return fail(CodeStateUnavailable)
	}
	return nil
}

// submittedAuthorization reports whether the ingest accepted an authorization of reporter for the grant, signed by
// operator, that is not expired at now.
func (a *Agent) submittedAuthorization(grant *big.Int, operator, rep common.Address, now uint64) bool {
	dir := a.o.Actions.StateDir
	if dir == "" || grant == nil {
		return false
	}
	a.act.mu.Lock()
	b, err := readLimited(filepath.Join(dir, authorizationsDir, authorizationName(a.o.Chain.ChainID, hexAddr(a.o.Vault), grant.String())+submittedSuffix))
	a.act.mu.Unlock()
	if err != nil || b == nil {
		return false
	}
	req, err := report.DecodeAuthorizationRequest(b)
	if err != nil {
		return false
	}
	va, err := req.Verify()
	if err != nil {
		return false
	}
	au := va.Authorization
	return va.ChainID == a.o.Chain.ChainID && au.Vault == a.o.Vault && au.GrantID.Cmp(grant) == 0 && au.Operator == operator &&
		au.Reporter == rep && !au.IsRevocation() && now <= au.ExpiresAt
}

// PendingOutcome is one retried request.
type PendingOutcome struct {
	Kind       string     `json:"kind"`
	GrantID    string     `json:"grantId"`
	Serial     string     `json:"serial"`
	Submission Submission `json:"submission"`
}

// PendingResult is the submit_report {retryPending: true} result.
type PendingResult struct {
	DryRun    bool             `json:"dryRun"`
	Items     []PendingOutcome `json:"items"`
	Remaining int              `json:"remaining"`
}

// retryPending sends every pending request again, authorizations first. Practice mode sends nothing.
func (a *Agent) retryPending(ctx context.Context) (any, *ToolError) {
	dir, terr := a.stateSubdir(pendingDir)
	if terr != nil {
		return nil, terr
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, fail(CodeStateUnavailable)
	}
	prefix := fmt.Sprintf("-%d-%s-", a.o.Chain.ChainID, hexAddr(a.o.Vault))
	var names []string
	for _, e := range entries {
		if e.Type().IsRegular() && strings.HasSuffix(e.Name(), ".json") && strings.Contains(e.Name(), prefix) {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	out := PendingResult{DryRun: a.o.Practice, Items: []PendingOutcome{}}
	for _, n := range names {
		it, ok := parsePendingName(n)
		if !ok {
			continue
		}
		o := PendingOutcome{Kind: it.kind, GrantID: it.grantID, Serial: it.serial, Submission: Submission{Status: SubmitPracticeSkipped, Pending: true}}
		if !a.o.Practice {
			body, err := readLimited(filepath.Join(dir, n))
			if err != nil || body == nil {
				return nil, fail(CodeStateUnavailable)
			}
			sub, terr := a.postIngest(ctx, pendingPath(it.kind), body)
			if terr != nil {
				return nil, terr
			}
			if terr := a.settle(it, body, &sub); terr != nil {
				return nil, terr
			}
			o.Submission = sub
		}
		if o.Submission.Pending {
			out.Remaining++
		}
		out.Items = append(out.Items, o)
	}
	return out, nil
}

// setCounter durably records v under key in the nonce file.
func (a *Agent) setCounter(key string, v uint64) *ToolError {
	a.act.mu.Lock()
	defer a.act.mu.Unlock()
	dir, terr := a.stateDir()
	if terr != nil {
		return terr
	}
	path := filepath.Join(dir, noncesFile)
	f := nonceFile{SchemaVersion: stateSchemaVersion, Last: map[string]string{}}
	if err := readStateJSON(path, &f); err != nil || f.Last == nil || len(f.Last) >= maxNonceCounters {
		return fail(CodeStateUnavailable)
	}
	f.Last[key] = strconv.FormatUint(v, 10)
	if err := writeStateJSON(path, f); err != nil {
		return fail(CodeStateUnavailable)
	}
	return nil
}

// getCounter returns the value under key, or 0.
func (a *Agent) getCounter(key string) uint64 {
	a.act.mu.Lock()
	defer a.act.mu.Unlock()
	if a.o.Actions.StateDir == "" {
		return 0
	}
	f := nonceFile{Last: map[string]string{}}
	if err := readStateJSON(filepath.Join(a.o.Actions.StateDir, noncesFile), &f); err != nil {
		return 0
	}
	v, _ := strconv.ParseUint(f.Last[key], 10, 64)
	return v
}

func decisionKey(chainID uint64, v common.Address, grant *big.Int, operator common.Address) string {
	return fmt.Sprintf("decision/%d/%s/%s/%s", chainID, hexAddr(v), grant, hexAddr(operator))
}
