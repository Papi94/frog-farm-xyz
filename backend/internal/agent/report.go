package agent

import (
	"bytes"
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/Papi94/frog-farm-xyz/backend/internal/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/reporter"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// reportFS holds copies of schemas/reports/payloads/{hold,decision,execution-context}.v2.schema.json and
// schemas/reports/catalog.json. go:embed cannot reach outside the module, so TestEmbeddedReportSchemasMatchSpec fails
// when a copy differs. Refresh them from backend/ with
//
//	cp ../schemas/reports/payloads/*.v2.schema.json ../schemas/reports/catalog.json internal/agent/schemas/
//
//go:embed schemas/*.json
var reportFS embed.FS

// BYO ingest paths, appended to the manifest's byoIngestUrl (PLAN 2.7). The bodies and answers are the existing
// authorization-request.v1, report-request.v1, and *-response.v1 shapes of the house ingest.
const (
	BYOReportsPath        = "/v1/byo/reports"
	BYOAuthorizationsPath = "/v1/byo/authorizations"
)

// Report and authorization codes.
const (
	CodePayloadInvalid        = "payload-invalid"
	CodeHouseOperator         = "house-operator"
	CodeNotOwnGrant           = "not-own-grant"
	CodeGrantRevoked          = "grant-revoked"
	CodeGrantExpired          = "grant-expired"
	CodeReporterIsOperator    = "reporter-is-operator"
	CodeNotOwnReport          = "not-own-report"
	CodeAuthorizationExpired  = "authorization-expired"
	CodeIngestNotConfigured   = "ingest-not-configured"
	CodeSignedRequestMismatch = "signed-request-mismatch"
	CodeReporterNotAuthorized = "reporter-not-authorized"
	CodeIngestUnreachable     = "ingest-unreachable"
	CodeIngestBadResponse     = "ingest-bad-response"
)

// Submission statuses: the ingest's accepted, rejected, and retry, plus practice-skipped when practice mode sent
// nothing and failed when the ingest did not answer.
const (
	SubmitAccepted        = "accepted"
	SubmitRejected        = "rejected"
	SubmitRetry           = "retry"
	SubmitPracticeSkipped = "practice-skipped"
	SubmitFailed          = "failed"
)

// ProviderExternal is the only report v2 provider the agent signs as.
const ProviderExternal = "external"

// reportSpec is the compiled v2 payload schemas and the reason catalog.
type reportSpec struct {
	schemas map[string]*jsonschema.Schema
	catalog catalog
}

type catalogField struct {
	Key  string `json:"key"`
	Kind string `json:"kind"`
}

type catalogEntry struct {
	Group  string         `json:"group"`
	Fields []catalogField `json:"fields"`
}

type catalog struct {
	Shared     map[string]catalogEntry            `json:"shared"`
	Strategies map[string]map[string]catalogEntry `json:"strategies"`
}

var reportSpecs = sync.OnceValues(func() (*reportSpec, error) {
	c := jsonschema.NewCompiler()
	c.DefaultDraft(jsonschema.Draft2020)
	spec := &reportSpec{schemas: map[string]*jsonschema.Schema{}}
	for kind, file := range map[string]string{
		report.KindHold:             "schemas/hold.v2.schema.json",
		report.KindDecision:         "schemas/decision.v2.schema.json",
		report.KindExecutionContext: "schemas/execution-context.v2.schema.json",
	} {
		b, err := reportFS.ReadFile(file)
		if err != nil {
			return nil, err
		}
		doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(b))
		if err != nil {
			return nil, fmt.Errorf("report schema %s: %w", file, err)
		}
		u := "embedded:///" + file
		if err := c.AddResource(u, doc); err != nil {
			return nil, err
		}
		s, err := c.Compile(u)
		if err != nil {
			return nil, fmt.Errorf("report schema %s: %w", file, err)
		}
		spec.schemas[kind] = s
	}
	b, err := reportFS.ReadFile("schemas/catalog.json")
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(b, &spec.catalog); err != nil || len(spec.catalog.Shared) == 0 {
		return nil, errors.New("embedded catalog.json is invalid")
	}
	return spec, nil
})

type payloadReason struct {
	Code   string `json:"code"`
	Fields []struct {
		Key  string `json:"key"`
		Kind string `json:"kind"`
	} `json:"fields"`
}

type payloadV2 struct {
	Strategy struct {
		Name string `json:"name"`
	} `json:"strategy"`
	Provider *struct {
		Name string `json:"name"`
	} `json:"provider"`
	ReasonCode *string         `json:"reasonCode"`
	Reasons    []payloadReason `json:"reasons"`
	Watch      []payloadReason `json:"watch"`
}

func payloadErr(field string) *ToolError {
	if len(field) > 64 || !printableASCII(field) {
		field = "/payload"
	}
	return &ToolError{Code: CodePayloadInvalid, Field: field}
}

// checkReportPayload applies the agent's report rules to exact payload bytes. Beyond the byte rules and the kind's
// v2 JSON Schema, which ingest also applies:
//   - hold.v2 and decision.v2 name provider external: the agent never claims to be a Frog Farm Farmhand, and
//     strategy.name is not a built-in Farmhand strategy;
//   - every reason and watch code is a shared catalog code of the matching group (reason or watch) carrying every
//     field the catalog declares with the declared kind, or an x- custom code; field keys are unique;
//   - in hold.v2, reasons[0].code equals reasonCode.
//
// There is no free text: the schemas allow none, and these rules keep the agent to catalog codes or x- codes.
func checkReportPayload(kind string, b []byte) *ToolError {
	spec, err := reportSpecs()
	if err != nil {
		return fail(CodeStateUnavailable)
	}
	if err := report.CheckPayload(b); err != nil {
		return payloadErr("/payload")
	}
	s, ok := spec.schemas[kind]
	if !ok {
		return &ToolError{Code: CodeInvalidArguments, Field: "/kind"}
	}
	inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(b))
	if err != nil {
		return payloadErr("/payload")
	}
	if err := s.Validate(inst); err != nil {
		f := schemaField(err)
		if f == "/" {
			f = ""
		}
		return payloadErr("/payload" + f)
	}
	if kind == report.KindExecutionContext {
		return nil
	}
	var p payloadV2
	if err := json.Unmarshal(b, &p); err != nil {
		return payloadErr("/payload")
	}
	if p.Provider == nil || p.Provider.Name != ProviderExternal {
		return payloadErr("/payload/provider/name")
	}
	if _, builtIn := spec.catalog.Strategies[p.Strategy.Name]; builtIn {
		return payloadErr("/payload/strategy/name")
	}
	if kind == report.KindHold && (p.ReasonCode == nil || len(p.Reasons) == 0 || p.Reasons[0].Code != *p.ReasonCode) {
		return payloadErr("/payload/reasonCode")
	}
	for i, r := range p.Reasons {
		if f := spec.catalog.check(r, "reason"); f != "" {
			return payloadErr(fmt.Sprintf("/payload/reasons/%d%s", i, f))
		}
	}
	for i, r := range p.Watch {
		if f := spec.catalog.check(r, "watch"); f != "" {
			return payloadErr(fmt.Sprintf("/payload/watch/%d%s", i, f))
		}
	}
	return nil
}

// check returns "" when r is allowed, else the pointer suffix of the offending member.
func (c catalog) check(r payloadReason, group string) string {
	seen := map[string]string{}
	for i, f := range r.Fields {
		if _, dup := seen[f.Key]; dup {
			return fmt.Sprintf("/fields/%d/key", i)
		}
		seen[f.Key] = f.Kind
	}
	if strings.HasPrefix(r.Code, "x-") {
		return ""
	}
	e, ok := c.Shared[r.Code]
	if !ok || e.Group != group {
		return "/code"
	}
	for _, want := range e.Fields {
		if kind, ok := seen[want.Key]; !ok || kind != want.Kind {
			return "/fields"
		}
	}
	return ""
}

// compactPayload returns the payload argument as compact JSON with its member order kept: the exact bytes signed.
func compactPayload(raw json.RawMessage) ([]byte, *ToolError) {
	var buf bytes.Buffer
	if err := json.Compact(&buf, raw); err != nil || buf.Len() == 0 || buf.Bytes()[0] != '{' {
		return nil, payloadErr("/payload")
	}
	return buf.Bytes(), nil
}

// ownGrant reads a grant and checks it belongs to the agent: it exists, its operator is not a Frog Farm house
// operator, and, when the agent has an operator key, its operator is that key's address.
func (a *Agent) ownGrant(ctx context.Context, id *big.Int) (vault.Grant, *ToolError) {
	g, err := a.vault().GetGrant(ctx, id)
	if err != nil {
		return vault.Grant{}, fail(CodeRPCUnavailable)
	}
	if !g.Exists() {
		return vault.Grant{}, &ToolError{Code: CodeUnknownGrant, Field: "/grantId"}
	}
	if a.o.Chain.IsHouseOperator(g.Operator) {
		return vault.Grant{}, &ToolError{Code: CodeHouseOperator, Field: "/grantId"}
	}
	if op := a.o.Keys.Operator(); op != nil && *op != g.Operator {
		return vault.Grant{}, &ToolError{Code: CodeNotOwnGrant, Field: "/grantId"}
	}
	return g, nil
}

// SignedReport is the sign_report result. SignedRequest is the report-request.v1 body to submit.
type SignedReport struct {
	GrantID       string                `json:"grantId"`
	Kind          string                `json:"kind"`
	Sequence      string                `json:"sequence"`
	IssuedAt      string                `json:"issuedAt"`
	PayloadHash   string                `json:"payloadHash"`
	SignedRequest *report.ReportRequest `json:"signedRequest"`
}

type reportArgs struct {
	Vault         string          `json:"vault"`
	GrantID       string          `json:"grantId"`
	Kind          string          `json:"kind"`
	Payload       json.RawMessage `json:"payload"`
	FromQuote     json.RawMessage `json:"fromQuote"`
	FromExecute   string          `json:"fromExecute"`
	SignedRequest json.RawMessage `json:"signedRequest"`
	RetryPending  *bool           `json:"retryPending"`
}

func (a *Agent) signReport(ctx context.Context, args json.RawMessage) (any, *ToolError) {
	var in reportArgs
	if terr := decodeArgs(args, &in); terr != nil {
		return nil, terr
	}
	return a.sign(ctx, in, false)
}

// reportSources checks which payload sources a sign call names: payload for every kind, fromQuote only with
// decision, and fromExecute only with execution-context, where it may stand alone.
func reportSources(in reportArgs) *ToolError {
	switch {
	case in.GrantID == "":
		return &ToolError{Code: CodeInvalidArguments, Field: "/grantId"}
	case in.Kind == "":
		return &ToolError{Code: CodeInvalidArguments, Field: "/kind"}
	case len(in.FromQuote) > 0 && in.Kind != report.KindDecision:
		return &ToolError{Code: CodeInvalidArguments, Field: "/fromQuote"}
	case in.FromExecute != "" && in.Kind != report.KindExecutionContext:
		return &ToolError{Code: CodeInvalidArguments, Field: "/fromExecute"}
	case len(in.Payload) == 0 && in.FromExecute == "":
		return &ToolError{Code: CodeInvalidArguments, Field: "/payload"}
	}
	return nil
}

// sign builds the payload bytes, checks them, reserves a durable sequence, and signs. With requireSubmitted, used
// by a live submit_report, the grant must have a ReporterAuthorization the ingest accepted (F-K8), checked before
// any sequence is used.
func (a *Agent) sign(ctx context.Context, in reportArgs, requireSubmitted bool) (*SignedReport, *ToolError) {
	if terr := reportSources(in); terr != nil {
		return nil, terr
	}
	id, terr := grantID(in.GrantID)
	if terr != nil {
		return nil, terr
	}
	g, terr := a.ownGrant(ctx, id)
	if terr != nil {
		return nil, terr
	}
	rep := *a.o.Keys.Reporter()
	if rep == g.Operator {
		return nil, fail(CodeReporterIsOperator)
	}
	now := uint64(a.o.Now().Unix())
	if requireSubmitted && !a.submittedAuthorization(id, g.Operator, rep, now) {
		return nil, &ToolError{Code: CodeReporterNotAuthorized, Field: "/grantId"}
	}
	var payload []byte
	switch {
	case len(in.FromQuote) > 0:
		payload, terr = a.decisionFromQuote(ctx, id, g, in.FromQuote, in.Payload)
	case in.FromExecute != "":
		payload, terr = a.contextFromExecute(ctx, id, g, in.FromExecute, in.Payload)
	default:
		payload, terr = compactPayload(in.Payload)
	}
	if terr != nil {
		return nil, terr
	}
	if terr := checkReportPayload(in.Kind, payload); terr != nil {
		return nil, terr
	}
	// issuedAt is at least this clock reading, taken after the payload was built: a checkedAt the binary filled in
	// (fromQuote, fromExecute) can never be later. An agent-supplied checkedAt that is later is refused, never
	// rewritten; verifiers reject checkedAt > issuedAt as clock-skew.
	now = uint64(a.o.Now().Unix())
	if checkedAfter(payload, now) {
		return nil, &ToolError{Code: CodeCheckedAtAfterIssuedAt, Field: "/payload/checkedAt"}
	}
	notAfter := uint64(math.MaxUint64)
	if _, va := a.loadAuthorization(id); va != nil && va.Authorization.Reporter == rep && va.Authorization.Operator == g.Operator {
		notAfter = va.Authorization.ExpiresAt
	}
	seqs, terr := a.sequences()
	if terr != nil {
		return nil, terr
	}
	seq, issuedAt, err := seqs.Reserve(reporter.CounterKey{ChainID: a.o.Chain.ChainID, Vault: a.o.Vault, GrantID: id, Operator: g.Operator}, now, notAfter)
	if errors.Is(err, reporter.ErrIssuedAfterLimit) {
		return nil, fail(CodeAuthorizationExpired)
	}
	if err != nil {
		return nil, fail(CodeStateUnavailable)
	}
	r := report.Report{Vault: a.o.Vault, GrantID: id, Operator: g.Operator, Reporter: rep, Sequence: seq, IssuedAt: issuedAt, Kind: in.Kind}
	req, err := report.SignReport(a.o.Chain.ChainID, r, payload, a.o.Keys.ReporterKey())
	if err != nil {
		return nil, payloadErr("/payload")
	}
	if _, err := req.Verify(); err != nil {
		return nil, fail(CodeSignerNotConfigured)
	}
	if in.Kind == report.KindDecision {
		if terr := a.setCounter(decisionKey(a.o.Chain.ChainID, a.o.Vault, id, g.Operator), seq); terr != nil {
			return nil, terr
		}
	}
	return &SignedReport{
		GrantID: id.String(), Kind: in.Kind, Sequence: req.Report.Sequence, IssuedAt: req.Report.IssuedAt,
		PayloadHash: req.Report.PayloadHash, SignedRequest: &req,
	}, nil
}

// CodeCheckedAtAfterIssuedAt refuses a report whose payload checkedAt is later than the time it would be signed at.
// Re-run the check and sign again.
const CodeCheckedAtAfterIssuedAt = "checked-at-after-issued-at"

// checkedAfter reports whether payload has a checkedAt later than now. A missing or unparsable checkedAt is left to
// the payload schema.
func checkedAfter(payload []byte, now uint64) bool {
	var p struct {
		CheckedAt *string `json:"checkedAt"`
	}
	if json.Unmarshal(payload, &p) != nil || p.CheckedAt == nil {
		return false
	}
	t, err := strconv.ParseUint(*p.CheckedAt, 10, 64)
	return err == nil && t > now
}

// Submission is the submit_report and authorize_reporter outcome.
type Submission struct {
	Status string `json:"status"`
	// Code is the ingest's answer code. It is null for practice-skipped.
	Code              *string `json:"code"`
	HTTPStatus        *int    `json:"httpStatus"`
	RetryAfterSeconds *int64  `json:"retryAfterSeconds"`
	// Pending is true when the signed request is kept in the state directory for submit_report {retryPending: true}.
	Pending bool `json:"pending"`
}

// SubmittedReport is the submit_report result.
type SubmittedReport struct {
	DryRun        bool                  `json:"dryRun"`
	GrantID       string                `json:"grantId"`
	Kind          string                `json:"kind"`
	Sequence      string                `json:"sequence"`
	IssuedAt      string                `json:"issuedAt"`
	PayloadHash   string                `json:"payloadHash"`
	Submission    Submission            `json:"submission"`
	SignedRequest *report.ReportRequest `json:"signedRequest"`
}

// submitReport takes exactly one of: signedRequest; retryPending: true; or grantId and kind with payload, fromQuote,
// or fromExecute. The input schema is a plain object, so hosts show every argument; the either-or is checked here.
func (a *Agent) submitReport(ctx context.Context, args json.RawMessage) (any, *ToolError) {
	var in reportArgs
	if terr := decodeArgs(args, &in); terr != nil {
		return nil, terr
	}
	signArgs := map[string]bool{"/grantId": in.GrantID != "", "/kind": in.Kind != "", "/payload": len(in.Payload) > 0,
		"/fromQuote": len(in.FromQuote) > 0, "/fromExecute": in.FromExecute != ""}
	refuseSignArgs := func() *ToolError {
		for _, f := range []string{"/grantId", "/kind", "/payload", "/fromQuote", "/fromExecute"} {
			if signArgs[f] {
				return &ToolError{Code: CodeInvalidArguments, Field: f}
			}
		}
		return nil
	}
	switch {
	case in.RetryPending != nil:
		if !*in.RetryPending {
			return nil, &ToolError{Code: CodeInvalidArguments, Field: "/retryPending"}
		}
		if len(in.SignedRequest) > 0 {
			return nil, &ToolError{Code: CodeInvalidArguments, Field: "/signedRequest"}
		}
		if terr := refuseSignArgs(); terr != nil {
			return nil, terr
		}
		return a.retryPending(ctx)
	case len(in.SignedRequest) > 0:
		if terr := refuseSignArgs(); terr != nil {
			return nil, terr
		}
	}
	var req *report.ReportRequest
	if len(in.SignedRequest) > 0 {
		r, terr := a.checkSignedReport(in.SignedRequest)
		if terr != nil {
			return nil, terr
		}
		if !a.o.Practice {
			vr, _ := r.Verify()
			if !a.submittedAuthorization(vr.Report.GrantID, vr.Report.Operator, vr.Report.Reporter, uint64(a.o.Now().Unix())) {
				return nil, &ToolError{Code: CodeReporterNotAuthorized, Field: "/signedRequest/report/grantId"}
			}
		}
		req = r
	} else {
		s, terr := a.sign(ctx, in, !a.o.Practice)
		if terr != nil {
			return nil, terr
		}
		req = s.SignedRequest
	}
	out := SubmittedReport{
		DryRun: a.o.Practice, GrantID: req.Report.GrantID, Kind: req.Report.Kind, Sequence: req.Report.Sequence,
		IssuedAt: req.Report.IssuedAt, PayloadHash: req.Report.PayloadHash, SignedRequest: req,
		Submission: Submission{Status: SubmitPracticeSkipped},
	}
	if a.o.Practice {
		return out, nil
	}
	body, err := reporter.MarshalRequest(req)
	if err != nil {
		return nil, payloadErr("/payload")
	}
	sub, terr := a.deliver(ctx, pendingItem{kind: pendingReport, grantID: req.Report.GrantID, serial: req.Report.Sequence}, body)
	if terr != nil {
		return nil, terr
	}
	out.Submission = sub
	return out, nil
}

// checkSignedReport accepts a signed report-request.v1 only when it verifies, is for this chain and vault, was
// signed by the agent's own reporter key, and its payload passes the agent's report rules.
func (a *Agent) checkSignedReport(raw json.RawMessage) (*report.ReportRequest, *ToolError) {
	var buf bytes.Buffer
	if err := json.Compact(&buf, raw); err != nil {
		return nil, &ToolError{Code: CodeInvalidArguments, Field: "/signedRequest"}
	}
	req, err := report.DecodeReportRequest(buf.Bytes())
	if err != nil {
		return nil, &ToolError{Code: CodeInvalidArguments, Field: "/signedRequest"}
	}
	vr, err := req.Verify()
	if err != nil {
		return nil, &ToolError{Code: CodeSignedRequestMismatch, Field: "/signedRequest/signature"}
	}
	switch {
	case vr.ChainID != a.o.Chain.ChainID || vr.Report.Vault != a.o.Vault:
		return nil, &ToolError{Code: CodeSignedRequestMismatch, Field: "/signedRequest/report/vault"}
	case vr.Report.Reporter != *a.o.Keys.Reporter():
		return nil, &ToolError{Code: CodeNotOwnReport, Field: "/signedRequest/report/reporter"}
	case a.o.Chain.IsHouseOperator(vr.Report.Operator):
		return nil, &ToolError{Code: CodeHouseOperator, Field: "/signedRequest/report/operator"}
	case a.o.Keys.Operator() != nil && *a.o.Keys.Operator() != vr.Report.Operator:
		return nil, &ToolError{Code: CodeNotOwnGrant, Field: "/signedRequest/report/operator"}
	}
	if terr := checkReportPayload(vr.Report.Kind, vr.Payload); terr != nil {
		terr.Field = "/signedRequest/payloadBase64"
		return nil, terr
	}
	return &req, nil
}

// Authorized is the authorize_reporter result.
type Authorized struct {
	DryRun        bool                        `json:"dryRun"`
	GrantID       string                      `json:"grantId"`
	Operator      string                      `json:"operator"`
	Reporter      string                      `json:"reporter"`
	Revoke        bool                        `json:"revoke"`
	Nonce         string                      `json:"nonce"`
	ExpiresAt     string                      `json:"expiresAt"`
	Submission    Submission                  `json:"submission"`
	SignedRequest report.AuthorizationRequest `json:"signedRequest"`
}

type authorizeArgs struct {
	Vault   string `json:"vault"`
	GrantID string `json:"grantId"`
	Revoke  bool   `json:"revoke"`
}

// authorizeReporter signs a ReporterAuthorization for one of the operator's own grants with the local operator key:
// the local reporter key, a fresh nonce, and expiresAt equal to the grant's expiry. With revoke it signs a
// revocation instead (reporter zero, expiresAt 0). It keeps the latest signed authorization in the state directory
// and, in live mode, submits it to the BYO ingest; the ingest's acceptance is recorded, and submit_report needs it.
func (a *Agent) authorizeReporter(ctx context.Context, args json.RawMessage) (any, *ToolError) {
	var in authorizeArgs
	if terr := decodeArgs(args, &in); terr != nil {
		return nil, terr
	}
	id, terr := grantID(in.GrantID)
	if terr != nil {
		return nil, terr
	}
	g, terr := a.ownGrant(ctx, id)
	if terr != nil {
		return nil, terr
	}
	op := *a.o.Keys.Operator()
	auth := report.Authorization{Vault: a.o.Vault, GrantID: id, Operator: op}
	if !in.Revoke {
		rep := a.o.Keys.Reporter()
		if rep == nil {
			return nil, fail(CodeSignerNotConfigured)
		}
		head, terr := a.head(ctx)
		if terr != nil {
			return nil, terr
		}
		switch {
		case g.Invalidated:
			return nil, &ToolError{Code: vault.CodeGrantInvalidated, Field: "/grantId"}
		case g.Revoked:
			return nil, &ToolError{Code: CodeGrantRevoked, Field: "/grantId"}
		case head.Time >= g.Expiry:
			return nil, &ToolError{Code: CodeGrantExpired, Field: "/grantId"}
		}
		auth.Reporter, auth.ExpiresAt = *rep, g.Expiry
	}
	nonce, terr := a.nextNonce(authNonceKey(a.o.Chain.ChainID, a.o.Vault, id, op), uint64(a.o.Now().Unix()))
	if terr != nil {
		return nil, terr
	}
	auth.Nonce = nonce
	req, err := report.SignAuthorization(a.o.Chain.ChainID, auth, a.o.Keys.OperatorKey())
	if err != nil {
		return nil, fail(CodeSignerNotConfigured)
	}
	if _, err := req.Verify(); err != nil {
		return nil, fail(CodeSignerNotConfigured)
	}
	if terr := a.saveAuthorization(req); terr != nil {
		return nil, terr
	}
	out := Authorized{
		DryRun: a.o.Practice, GrantID: id.String(), Operator: hexAddr(op), Reporter: req.Authorization.Reporter,
		Revoke: in.Revoke, Nonce: req.Authorization.Nonce, ExpiresAt: req.Authorization.ExpiresAt,
		Submission: Submission{Status: SubmitPracticeSkipped}, SignedRequest: req,
	}
	if a.o.Practice {
		return out, nil
	}
	body, err := reporter.MarshalRequest(req)
	if err != nil {
		return nil, fail(CodeInvalidArguments)
	}
	sub, terr := a.deliver(ctx, pendingItem{kind: pendingAuthorization, grantID: id.String(), serial: req.Authorization.Nonce}, body)
	if terr != nil {
		return nil, terr
	}
	out.Submission = sub
	return out, nil
}

// maxIngestResponse bounds an ingest answer.
const maxIngestResponse = 4096

// ingestTimeout bounds one ingest request.
const ingestTimeout = 15 * time.Second

// postIngest sends one request to the pinned BYO ingest and decodes its answer strictly. It never follows a
// redirect, never retries (the agent decides), and returns only codes: nothing the server sends passes through.
func (a *Agent) postIngest(ctx context.Context, path string, body []byte) (Submission, *ToolError) {
	return a.postIngestCodes(ctx, path, body, report.IsCode)
}

// postIngestCodes is postIngest for a route whose answer codes isCode accepts.
func (a *Agent) postIngestCodes(ctx context.Context, path string, body []byte, isCode func(string) bool) (Submission, *ToolError) {
	base := a.o.Chain.BYOIngestURL
	if base == "" || config.CheckIngestURL(base) != nil {
		return Submission{}, fail(CodeIngestNotConfigured)
	}
	u, err := url.Parse(base)
	if err != nil {
		return Submission{}, fail(CodeIngestNotConfigured)
	}
	u.Path, u.RawPath = strings.TrimSuffix(u.Path, "/")+path, ""
	hc := http.Client{Timeout: ingestTimeout}
	if a.o.Actions.IngestHTTP != nil {
		hc = *a.o.Actions.IngestHTTP
		if hc.Timeout <= 0 {
			hc.Timeout = ingestTimeout
		}
	}
	hc.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u.String(), bytes.NewReader(body))
	if err != nil {
		return Submission{}, fail(CodeIngestNotConfigured)
	}
	req.Header.Set("Content-Type", "application/json")
	failed := func(code string) (Submission, *ToolError) {
		return Submission{Status: SubmitFailed, Code: &code}, nil
	}
	resp, err := hc.Do(req)
	if err != nil {
		var ne net.Error
		if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &ne) && ne.Timeout()) {
			return failed("timeout")
		}
		return failed("unreachable")
	}
	defer resp.Body.Close()
	status := resp.StatusCode
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxIngestResponse+1))
	if err != nil || len(b) > maxIngestResponse {
		s, terr := failed("bad-response")
		s.HTTPStatus = &status
		return s, terr
	}
	var ans struct {
		SchemaVersion     string `json:"schemaVersion"`
		Status            string `json:"status"`
		Code              string `json:"code"`
		RetryAfterSeconds *int64 `json:"retryAfterSeconds"`
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	valid := dec.Decode(&ans) == nil && ans.SchemaVersion == report.SchemaVersion && isCode(ans.Code) &&
		(ans.Status == SubmitAccepted || ans.Status == SubmitRejected || ans.Status == SubmitRetry) &&
		(ans.RetryAfterSeconds == nil || (*ans.RetryAfterSeconds >= 0 && *ans.RetryAfterSeconds <= 3600))
	if !valid {
		s, terr := failed("bad-response")
		s.HTTPStatus = &status
		return s, terr
	}
	code := ans.Code
	return Submission{Status: ans.Status, Code: &code, HTTPStatus: &status, RetryAfterSeconds: ans.RetryAfterSeconds}, nil
}
