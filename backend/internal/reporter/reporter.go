// Package reporter sends signed Farmhand reports to the indexer (design.md, "Indexer and backend reporting").
//
// After each tick's audit record is written, the farmhand hands the record to Enqueue, which copies the allowlisted
// fields into a bounded queue and returns. A single worker then, per report: builds the payload from those fields,
// passing every string through the audit redactor and checking the kind's schema; reserves the grant's next sequence
// in a durable file; signs the exact payload bytes with the reporter key; and posts the request with a short timeout
// and a few retries of the same bytes. A signed report the indexer has not answered after those retries is dropped
// and audited; its sequence is never reused, so verifiers see the gap. Before the first report for a grant it submits the operator-signed
// authorization. It also delivers every revocation in the authorization file, at startup and then before each queued
// tick until the indexer answers, so a revocation reaches the indexer even when its own submission failed. A
// rejected revocation is final: it is logged at error level and audited as leaving the old reporter authorized, at
// every startup while it stays in the file, and the owner must sign a new one. Failures are written to the audit log
// as fixed codes and never reach the trade path.
package reporter

import (
	"context"
	"crypto/ecdsa"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

// DefaultQueueSize bounds the ticks waiting to be reported. When the queue is full, new ticks are dropped and counted.
const DefaultQueueSize = 16

// Local skip codes recorded in the audit log.
const (
	SkipAuthorizationPending = "authorization-not-acknowledged"
	SkipAuthorizationExpired = "authorization-expired"
	SkipPayloadInvalid       = "payload-invalid"
	FailSequenceStore        = "sequence-store"
	FailSign                 = "sign"
	FailEncode               = "encode"
	DropQueueFull            = "queue-full"
	DropShutdown             = "shutdown"
)

// Effect and action codes for an outcome the owner must act on.
const (
	// EffectReporterStillAuthorized: the indexer rejected a revocation, so it keeps its current authorization for
	// the grant and the reporter that revocation was meant to stop stays authorized there.
	EffectReporterStillAuthorized = "reporter-still-authorized"
	// ActionSignNewRevocation: sign a new revocation with a nonce above the indexer's (or a corrected signature) and
	// restart the farmhand.
	ActionSignNewRevocation = "sign-new-revocation-and-restart"
)

// RevocationRejectedMessage is logged at error level when the indexer rejects a revocation.
const RevocationRejectedMessage = "reporter revocation REJECTED by the indexer: it did not store the revocation and " +
	"kept its current authorization for this grant, so the old reporter is STILL AUTHORIZED there (unless that " +
	"authorization is itself a newer revocation). The rejection is final and is not resubmitted. Sign a new " +
	"revocation with farmhand authorize-reporter --revoke and a --nonce above the indexer's nonce for the grant (or " +
	"with the correct operator key), then restart the farmhand"

// StatusDropped marks a report that will never be delivered: a signed report the indexer did not answer within the
// bounded attempts (its sequence is never reused, so it leaves a gap verifiers can see), a report abandoned at
// shutdown, or ticks dropped from a full queue or at shutdown. Every drop is audited.
const StatusDropped = "dropped"

// ErrNoAuthorizedGrants means the authorization file neither authorizes this reporter for a configured grant nor
// holds a revocation to deliver, so there is nothing to send. It is not a misconfiguration: the farmhand keeps trading
// without reports. A file that only revokes still starts a Reporter, which delivers the revocations; see Reporting.
var ErrNoAuthorizedGrants = errors.New("the authorization file authorizes this reporter for none of the configured grants")

// Auditor appends records. *audit.Log satisfies it.
type Auditor interface {
	Append(r audit.Record) error
}

// Options configures a Reporter.
type Options struct {
	ChainID  uint64
	Vault    common.Address
	Operator common.Address
	// Key is the reporter key. It must not be the operator key.
	Key *ecdsa.PrivateKey
	// Authorizations is the operator-signed authorization file.
	Authorizations []SignedAuthorization
	Pairing        Pairing
	Sequences      *Sequences
	Ingest         *Client
	// Redactor is the audit redactor. Every payload string passes through it.
	Redactor *redact.Redactor
	// Audit receives records for failed, rejected, skipped, dropped, or retried ingests. Optional.
	Audit     Auditor
	Logger    *slog.Logger
	Now       func() time.Time
	QueueSize int
	// Farmhand and Strategy label the audit records of revocations delivered at startup, before any tick. Optional.
	Farmhand string
	Strategy audit.Strategy
}

// Reporter reports ticks to the indexer in the background.
type Reporter struct {
	o       Options
	address common.Address
	grants  []*big.Int // configured grants with a current authorization for this reporter, buy first
	auths   map[string]SignedAuthorization
	acked   map[string]bool // worker only
	// rejected holds, by grant, the signature of an authorization the indexer rejected. A rejection is permanent for
	// those bytes, so the grant's reports are skipped without resubmitting until the authorization changes (the file
	// is read at startup, so a new file takes effect at restart). Worker only.
	rejected map[string]string
	build    builder
	// revocations in the authorization file, by grant, until the indexer answers each one. Worker only.
	revocations map[string]SignedAuthorization

	mu      sync.Mutex
	closed  bool
	queue   chan tick
	dropped atomic.Int64
	done    chan struct{}
	ctx     context.Context
	cancel  context.CancelFunc
}

// New validates the reporter configuration and starts the worker. It refuses a reporter key equal to the operator
// key, and an authorization file for another chain, vault, operator, or reporter.
func New(o Options) (*Reporter, error) {
	if o.Key == nil || o.Sequences == nil || o.Ingest == nil || o.Redactor == nil {
		return nil, errors.New("reporter needs a key, a sequence store, an ingest client, and a redactor")
	}
	if o.ChainID == 0 || o.Vault == (common.Address{}) || o.Operator == (common.Address{}) {
		return nil, errors.New("reporter needs a chain, vault, and operator")
	}
	addr := crypto.PubkeyToAddress(o.Key.PublicKey)
	if addr == o.Operator {
		return nil, errors.New("the reporter key is the operator key; use a separate reporter key")
	}
	if o.Logger == nil {
		o.Logger = slog.New(slog.DiscardHandler)
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	if o.QueueSize <= 0 {
		o.QueueSize = DefaultQueueSize
	}
	r := &Reporter{
		o: o, address: addr, auths: map[string]SignedAuthorization{}, acked: map[string]bool{}, rejected: map[string]string{},
		build: builder{red: o.Redactor}, queue: make(chan tick, o.QueueSize), done: make(chan struct{}),
		revocations: map[string]SignedAuthorization{},
	}
	for _, a := range o.Authorizations {
		au := a.Authorization
		if a.ChainID != o.ChainID || au.Vault != o.Vault {
			return nil, errors.New("the authorization file is for another chain or vault")
		}
		if au.Operator != o.Operator {
			return nil, fmt.Errorf("the authorization file is signed by operator %s, but this Farmhand's operator is %s", au.Operator.Hex(), o.Operator.Hex())
		}
		if !au.IsRevocation() && au.Reporter != addr {
			return nil, fmt.Errorf("the authorization file names reporter %s, but the reporter key is %s", au.Reporter.Hex(), addr.Hex())
		}
		r.auths[grantKey(au.GrantID)] = a
		if au.IsRevocation() {
			// Delivered for every grant in the file: the operator signed it, and it stops a reporter key that may be
			// compromised, whether or not this Farmhand trades on that grant.
			r.revocations[grantKey(au.GrantID)] = a
		}
	}
	now := uint64(max(o.Now().Unix(), 0))
	for _, g := range []*big.Int{o.Pairing.BuyGrant, o.Pairing.SellGrant} {
		if g == nil {
			continue
		}
		a, ok := r.auths[grantKey(g)]
		switch {
		case !ok:
			o.Logger.Warn("no reporter authorization for grant; its ticks are not reported", "grant", g.String())
		case a.Authorization.IsRevocation():
			o.Logger.Warn("reporter authorization for grant is revoked; its ticks are not reported", "grant", g.String())
		default:
			if a.Authorization.ExpiresAt < now {
				o.Logger.Warn("reporter authorization has expired; reports for this grant are skipped", "grant", g.String())
			}
			r.grants = append(r.grants, g)
		}
	}
	if len(r.grants) == 0 && len(r.revocations) == 0 {
		return nil, ErrNoAuthorizedGrants
	}
	r.ctx, r.cancel = context.WithCancel(context.Background())
	go r.run()
	return r, nil
}

// Address returns the reporter address.
func (r *Reporter) Address() common.Address { return r.address }

// Reporting reports whether any configured grant is reported. When it is false, the Reporter only delivers the
// revocations in its authorization file.
func (r *Reporter) Reporting() bool { return len(r.grants) > 0 }

// Enqueue queues the tick's report. It never blocks, returns nothing the caller could act on, and recovers from any
// panic, so reporting cannot delay or change a tick. When the queue is full, the tick is dropped and counted.
func (r *Reporter) Enqueue(rec audit.Record) {
	defer func() {
		if p := recover(); p != nil {
			r.o.Logger.Error("reporter: enqueue failed")
		}
	}()
	t, ok := summarize(rec, r.o.Pairing)
	if !ok {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return
	}
	select {
	case r.queue <- t:
	default:
		r.dropped.Add(1)
	}
}

// Close stops accepting ticks and waits for the queued reports until ctx ends, then abandons the rest.
func (r *Reporter) Close(ctx context.Context) error {
	r.mu.Lock()
	if !r.closed {
		r.closed = true
		close(r.queue)
	}
	r.mu.Unlock()
	select {
	case <-r.done:
		r.cancel()
		return nil
	case <-ctx.Done():
		r.cancel()
		<-r.done
		return ctx.Err()
	}
}

func (r *Reporter) run() {
	defer close(r.done)
	last := tick{farmhand: r.o.Farmhand, strategy: r.o.Strategy}
	r.safely(func() { r.deliverRevocations(last) })
	var abandoned int64
	for t := range r.queue {
		last = t
		if n := r.dropped.Swap(0); n > 0 {
			r.record(t, audit.ReportOutcome{Kind: "queue", Status: StatusDropped, Code: DropQueueFull, Dropped: n})
		}
		if r.ctx.Err() != nil {
			// Close gave up waiting: the rest of the queue is dropped without signing, and counted below.
			abandoned++
			continue
		}
		r.safely(func() {
			r.deliverRevocations(t)
			r.process(t)
		})
	}
	// Ticks dropped after the last one dequeued, and ticks abandoned at shutdown, are audited too.
	if n := r.dropped.Swap(0); n > 0 {
		r.record(last, audit.ReportOutcome{Kind: "queue", Status: StatusDropped, Code: DropQueueFull, Dropped: n})
	}
	if abandoned > 0 {
		r.record(last, audit.ReportOutcome{Kind: "queue", Status: StatusDropped, Code: DropShutdown, Dropped: abandoned})
	}
}

func (r *Reporter) safely(f func()) {
	defer func() {
		if p := recover(); p != nil {
			r.o.Logger.Error("reporter: report failed")
		}
	}()
	f()
}

// deliverRevocations submits each revocation the indexer has not answered yet. An accepted or duplicate answer, or a
// rejection, is final for those bytes, and a failed request is retried before the next tick.
//
// A rejection means the revocation is not in effect: for stale-nonce, the indexer holds an authorization with a nonce
// at or above this one, which still names the old reporter unless it is a newer revocation. Resending the same bytes
// cannot change that answer, so it is not retried during this run. It is logged at error level and audited with
// EffectReporterStillAuthorized and ActionSignNewRevocation, and because the file is read at startup, every restart
// submits it again and repeats the error and the audit record until the owner replaces it. The farmhand keeps
// trading: its own reports for the grant already stopped, since the file revokes it, and stopping the farmhand would
// not change what the indexer holds.
func (r *Reporter) deliverRevocations(t tick) {
	if len(r.revocations) == 0 || r.ctx.Err() != nil {
		return
	}
	keys := make([]string, 0, len(r.revocations))
	for gk := range r.revocations {
		keys = append(keys, gk)
	}
	sort.Strings(keys)
	for _, gk := range keys {
		if r.ctx.Err() != nil {
			return
		}
		a := r.revocations[gk]
		outcome := audit.ReportOutcome{Kind: "revocation", GrantID: gk, Nonce: a.Authorization.Nonce}
		body, err := MarshalRequest(a.Request)
		if err != nil {
			outcome.Status, outcome.Code = StatusFailed, FailEncode
			r.record(t, outcome)
			delete(r.revocations, gk)
			continue
		}
		out := r.o.Ingest.PostAuthorization(r.ctx, body)
		outcome.Status, outcome.Code, outcome.Attempts, outcome.Problem = out.Status, out.Code, out.Attempts, out.Problem
		switch out.Status {
		case StatusAccepted:
			if out.Attempts > 1 {
				r.record(t, outcome)
			}
			r.o.Logger.Info("reporter revocation acknowledged", "grant", gk, "nonce", a.Authorization.Nonce, "code", out.Code)
			delete(r.revocations, gk)
		case StatusRejected:
			r.recordRevocationRejected(t, outcome)
			delete(r.revocations, gk)
		default:
			// No answer (timeout, unreachable, 5xx, retry): submitted again before the next tick.
			r.record(t, outcome)
		}
	}
}

// recordRevocationRejected audits a rejected revocation and logs it at error level.
func (r *Reporter) recordRevocationRejected(t tick, o audit.ReportOutcome) {
	o.Effect, o.Action = EffectReporterStillAuthorized, ActionSignNewRevocation
	r.record(t, o)
}

func (r *Reporter) process(t tick) {
	switch t.kind {
	case decision.KindHold:
		// A hold applies to every configured grant, so it is reported once per grant.
		for _, g := range r.grants {
			r.send(t, g, report.KindHold, func() ([]byte, error) { return r.build.hold(t, g) })
		}
	case decision.KindSwap:
		if !r.active(t.grantID) {
			return
		}
		seq := r.send(t, t.grantID, report.KindDecision, func() ([]byte, error) { return r.build.decision(t) })
		if seq != 0 && t.txHash != "" {
			r.send(t, t.grantID, report.KindExecutionContext, func() ([]byte, error) { return r.build.executionContext(t, seq) })
		}
	}
}

func (r *Reporter) active(g *big.Int) bool {
	for _, a := range r.grants {
		if a.Cmp(g) == 0 {
			return true
		}
	}
	return false
}

// send reports one payload for grant and returns its sequence, or 0 when nothing was signed.
//
// Delivery is bounded: the client makes a few attempts, each resending exactly the signed body built here, and never
// re-signs. A signed report the indexer has not answered after those attempts is dropped and audited with its
// sequence. The sequence is never reused, so the drop is a visible gap.
func (r *Reporter) send(t tick, grant *big.Int, kind string, build func() ([]byte, error)) uint64 {
	gk := grantKey(grant)
	outcome := audit.ReportOutcome{Kind: kind, GrantID: gk}
	if r.ctx.Err() != nil {
		outcome.Status, outcome.Code = StatusDropped, DropShutdown
		r.record(t, outcome)
		return 0
	}
	auth := r.auths[gk].Authorization
	now := uint64(max(r.o.Now().Unix(), 0))
	if now > auth.ExpiresAt {
		outcome.Status, outcome.Code = "skipped", SkipAuthorizationExpired
		r.record(t, outcome)
		return 0
	}
	switch r.authorize(t, grant) {
	case authRejected:
		// Audited once, when the indexer rejected the authorization.
		return 0
	case authPending:
		outcome.Status, outcome.Code = "skipped", SkipAuthorizationPending
		r.record(t, outcome)
		return 0
	}
	payload, err := build()
	if err != nil {
		outcome.Status, outcome.Code = "skipped", SkipPayloadInvalid
		r.record(t, outcome)
		return 0
	}
	key := CounterKey{ChainID: r.o.ChainID, Vault: r.o.Vault, GrantID: grant, Operator: r.o.Operator}
	// Every skip happens before this point or inside Reserve, which reserves nothing when the issuedAt it would assign
	// (never below the last one, so it can exceed now after the clock went backwards) is past the authorization's
	// expiry. A skipped report therefore uses no sequence. Only a failure after the reservation, such as a signing
	// error, leaves a gap, as a crash would.
	seq, issuedAt, err := r.o.Sequences.Reserve(key, now, auth.ExpiresAt)
	if errors.Is(err, ErrIssuedAfterLimit) {
		outcome.Status, outcome.Code = "skipped", SkipAuthorizationExpired
		r.record(t, outcome)
		return 0
	}
	if err != nil {
		outcome.Status, outcome.Code = StatusFailed, FailSequenceStore
		r.record(t, outcome)
		return 0
	}
	outcome.Sequence = seq
	req, err := report.SignReport(r.o.ChainID, report.Report{
		Vault: r.o.Vault, GrantID: grant, Operator: r.o.Operator, Reporter: r.address,
		Sequence: seq, IssuedAt: issuedAt, Kind: kind,
	}, payload, r.o.Key)
	if err != nil {
		outcome.Status, outcome.Code = StatusFailed, FailSign
		r.record(t, outcome)
		return 0
	}
	body, err := MarshalRequest(req)
	if err != nil {
		outcome.Status, outcome.Code = StatusDropped, FailEncode
		r.record(t, outcome)
		return seq
	}
	out := r.o.Ingest.PostReport(r.ctx, body)
	outcome.Status, outcome.Code, outcome.Attempts, outcome.Problem = out.Status, out.Code, out.Attempts, out.Problem
	if out.Status == StatusFailed {
		// The bounded attempts are used up without an answer. The signed bytes are discarded, not kept for later.
		outcome.Status = StatusDropped
	}
	if out.Status == StatusRejected && out.Code == report.CodeReporterNotAuthorized {
		// The indexer holds no current authorization for this reporter; submit it again before the next report. This
		// is the only answer that resubmits an acknowledged authorization.
		delete(r.acked, gk)
	}
	if out.Status != StatusAccepted || out.Attempts > 1 {
		r.record(t, outcome)
	} else {
		r.o.Logger.Debug("report accepted", "kind", kind, "grant", gk, "sequence", seq, "code", out.Code)
	}
	return seq
}

type authState int

const (
	authAcked authState = iota
	authPending
	authRejected
)

// authorize submits the grant's authorization once per run, before the first report that relies on it. A duplicate
// counts as acknowledged. Until the indexer acknowledges it, reports for the grant are skipped without using a
// sequence. A failed request is retried before the next report. A rejection (stale-nonce, signer-mismatch, or any
// other code the indexer rejects with) is permanent for the same bytes: it is audited once, and the grant's reports
// are then skipped without resubmitting.
func (r *Reporter) authorize(t tick, grant *big.Int) authState {
	gk := grantKey(grant)
	if r.acked[gk] {
		return authAcked
	}
	a := r.auths[gk]
	if sig, ok := r.rejected[gk]; ok && sig == a.Request.Signature {
		return authRejected
	}
	outcome := audit.ReportOutcome{Kind: "authorization", GrantID: gk, Nonce: a.Authorization.Nonce}
	body, err := MarshalRequest(a.Request)
	if err != nil {
		outcome.Status, outcome.Code = StatusFailed, FailEncode
		r.record(t, outcome)
		return authPending
	}
	out := r.o.Ingest.PostAuthorization(r.ctx, body)
	outcome.Status, outcome.Code, outcome.Attempts, outcome.Problem = out.Status, out.Code, out.Attempts, out.Problem
	if out.Status != StatusAccepted || out.Attempts > 1 {
		r.record(t, outcome)
	}
	switch out.Status {
	case StatusAccepted:
		r.acked[gk] = true
		r.o.Logger.Info("reporter authorization acknowledged", "grant", gk, "nonce", a.Authorization.Nonce, "code", out.Code)
		return authAcked
	case StatusRejected:
		r.rejected[gk] = a.Request.Signature
		r.o.Logger.Warn("reporter authorization rejected; reports for this grant stop until the authorization file changes",
			"grant", gk, "nonce", a.Authorization.Nonce, "code", out.Code)
		return authRejected
	}
	return authPending
}

// record writes an outcome to the audit log and the console. Outcomes hold only fixed codes and categories.
func (r *Reporter) record(t tick, o audit.ReportOutcome) {
	attrs := []any{"kind", o.Kind, "status", o.Status}
	for _, kv := range []struct {
		k  string
		v  any
		ok bool
	}{
		{"grant", o.GrantID, o.GrantID != ""}, {"sequence", o.Sequence, o.Sequence != 0}, {"nonce", o.Nonce, o.Nonce != 0},
		{"code", o.Code, o.Code != ""}, {"attempts", o.Attempts, o.Attempts != 0}, {"problem", o.Problem, o.Problem != ""},
		{"dropped", o.Dropped, o.Dropped != 0}, {"effect", o.Effect, o.Effect != ""}, {"action", o.Action, o.Action != ""},
	} {
		if kv.ok {
			attrs = append(attrs, kv.k, kv.v)
		}
	}
	if o.Effect == EffectReporterStillAuthorized {
		r.o.Logger.Error(RevocationRejectedMessage, attrs...)
	} else {
		r.o.Logger.Warn("report ingest", attrs...)
	}
	if r.o.Audit == nil {
		return
	}
	rec := audit.Record{
		Time:     r.o.Now().UTC(),
		Farmhand: t.farmhand,
		Strategy: t.strategy,
		ChainID:  r.o.ChainID,
		Vault:    r.o.Vault.Hex(),
		Operator: r.o.Operator.Hex(),
		DryRun:   t.dryRun,
		Report:   &o,
	}
	if err := r.o.Audit.Append(rec); err != nil {
		r.o.Logger.Error("reporter: audit append failed")
	}
}
