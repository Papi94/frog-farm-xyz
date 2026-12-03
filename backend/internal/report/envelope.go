package report

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"strconv"
	"strings"

	"github.com/ethereum/go-ethereum/common"
)

// SchemaVersion is the envelope schemaVersion.
const SchemaVersion = "1"

// MaxRequestBytes bounds an ingest request body. A maximal payload is 10924 base64 characters; the rest of a report
// request is well under 1 KiB.
const MaxRequestBytes = 16384

// AuthorizationMessage is the JSON form of a ReporterAuthorization. Integers are decimal strings.
type AuthorizationMessage struct {
	Vault     string `json:"vault"`
	GrantID   string `json:"grantId"`
	Operator  string `json:"operator"`
	Reporter  string `json:"reporter"`
	Nonce     string `json:"nonce"`
	ExpiresAt string `json:"expiresAt"`
}

// ReportMessage is the JSON form of a FarmhandReport. Integers are decimal strings.
type ReportMessage struct {
	Vault       string `json:"vault"`
	GrantID     string `json:"grantId"`
	Operator    string `json:"operator"`
	Reporter    string `json:"reporter"`
	Sequence    string `json:"sequence"`
	IssuedAt    string `json:"issuedAt"`
	Kind        string `json:"kind"`
	PayloadHash string `json:"payloadHash"`
}

// AuthorizationRequest is the body of POST /v1/ingest/authorizations (authorization-request.v1).
type AuthorizationRequest struct {
	SchemaVersion string               `json:"schemaVersion"`
	ChainID       uint64               `json:"chainId"`
	Authorization AuthorizationMessage `json:"authorization"`
	Signature     string               `json:"signature"`
}

// ReportRequest is the body of POST /v1/ingest/reports (report-request.v1).
type ReportRequest struct {
	SchemaVersion string        `json:"schemaVersion"`
	ChainID       uint64        `json:"chainId"`
	Report        ReportMessage `json:"report"`
	Signature     string        `json:"signature"`
	PayloadBase64 string        `json:"payloadBase64"`
}

// envelopeShape lists the required members of a request and of its message object. They are also the only allowed
// member names.
type envelopeShape struct {
	top        []string
	message    string
	messageTop []string
	allowed    map[string]bool
}

func newShape(top []string, message string, fields []string) envelopeShape {
	return envelopeShape{top: top, message: message, messageTop: fields, allowed: keySet(append(append([]string{}, top...), fields...)...)}
}

var authorizationRequestShape = newShape(
	[]string{"schemaVersion", "chainId", "authorization", "signature"},
	"authorization",
	[]string{"vault", "grantId", "operator", "reporter", "nonce", "expiresAt"})

var reportRequestShape = newShape(
	[]string{"schemaVersion", "chainId", "report", "signature", "payloadBase64"},
	"report",
	[]string{"vault", "grantId", "operator", "reporter", "sequence", "issuedAt", "kind", "payloadHash"})

func keySet(keys ...string) map[string]bool {
	m := make(map[string]bool, len(keys))
	for _, k := range keys {
		m[k] = true
	}
	return m
}

// ReadBody reads an ingest request body of at most MaxRequestBytes. It stops reading one byte past the limit, so an
// oversized or endless body is rejected with payload-too-large without being buffered.
func ReadBody(r io.Reader) ([]byte, error) {
	b, err := io.ReadAll(io.LimitReader(r, MaxRequestBytes+1))
	if err != nil {
		return nil, malformed("request body could not be read")
	}
	if len(b) > MaxRequestBytes {
		return nil, &Error{Code: CodePayloadTooLarge, Detail: "request body is too large"}
	}
	return b, nil
}

// DecodeAuthorizationRequest strictly decodes an authorization ingest request: one JSON object, no unknown,
// differently cased, or duplicate member names. It does not verify the signature.
func DecodeAuthorizationRequest(b []byte) (AuthorizationRequest, error) {
	var req AuthorizationRequest
	if err := decodeStrict(b, authorizationRequestShape, &req); err != nil {
		return AuthorizationRequest{}, err
	}
	return req, nil
}

// DecodeReportRequest strictly decodes a report ingest request. It does not verify the signature or the payload.
func DecodeReportRequest(b []byte) (ReportRequest, error) {
	var req ReportRequest
	if err := decodeStrict(b, reportRequestShape, &req); err != nil {
		return ReportRequest{}, err
	}
	return req, nil
}

func decodeStrict(b []byte, shape envelopeShape, v any) error {
	if len(b) > MaxRequestBytes {
		return &Error{Code: CodePayloadTooLarge, Detail: "request body is too large"}
	}
	if err := walkJSON(b, shape.allowed); err != nil {
		return malformed("%s", err.Error())
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return malformed("request does not match the envelope schema")
	}
	// encoding/json leaves missing members at their zero value, so check presence separately.
	var top map[string]json.RawMessage
	if err := json.Unmarshal(b, &top); err != nil {
		return malformed("request must be a JSON object")
	}
	var msg map[string]json.RawMessage
	if err := json.Unmarshal(top[shape.message], &msg); err != nil {
		return malformed("message must be a JSON object")
	}
	if !hasAll(top, shape.top) || !hasAll(msg, shape.messageTop) {
		return malformed("request is missing a required member")
	}
	return nil
}

func hasAll(m map[string]json.RawMessage, keys []string) bool {
	for _, k := range keys {
		if _, ok := m[k]; !ok {
			return false
		}
	}
	return true
}

// Message returns the JSON form of a.
func (a Authorization) Message() AuthorizationMessage {
	return AuthorizationMessage{
		Vault:     a.Vault.Hex(),
		GrantID:   grantString(a.GrantID),
		Operator:  a.Operator.Hex(),
		Reporter:  a.Reporter.Hex(),
		Nonce:     strconv.FormatUint(a.Nonce, 10),
		ExpiresAt: strconv.FormatUint(a.ExpiresAt, 10),
	}
}

// Message returns the JSON form of r.
func (r Report) Message() ReportMessage {
	return ReportMessage{
		Vault:       r.Vault.Hex(),
		GrantID:     grantString(r.GrantID),
		Operator:    r.Operator.Hex(),
		Reporter:    r.Reporter.Hex(),
		Sequence:    strconv.FormatUint(r.Sequence, 10),
		IssuedAt:    strconv.FormatUint(r.IssuedAt, 10),
		Kind:        r.Kind,
		PayloadHash: hexLower(r.PayloadHash[:]),
	}
}

func grantString(g *big.Int) string {
	if g == nil {
		return ""
	}
	return g.String()
}

// Parse converts the JSON form to an Authorization and checks its field formats.
func (m AuthorizationMessage) Parse() (Authorization, error) {
	var a Authorization
	var err error
	if a.Vault, err = parseAddress(m.Vault); err != nil {
		return a, err
	}
	if a.GrantID, err = parseGrantID(m.GrantID); err != nil {
		return a, err
	}
	if a.Operator, err = parseAddress(m.Operator); err != nil {
		return a, err
	}
	if a.Reporter, err = parseAddress(m.Reporter); err != nil {
		return a, err
	}
	if a.Nonce, err = parseUint64(m.Nonce); err != nil {
		return a, err
	}
	if a.ExpiresAt, err = parseUint64(m.ExpiresAt); err != nil {
		return a, err
	}
	return a, a.validate()
}

// Parse converts the JSON form to a Report and checks its field formats.
func (m ReportMessage) Parse() (Report, error) {
	var r Report
	var err error
	if r.Vault, err = parseAddress(m.Vault); err != nil {
		return r, err
	}
	if r.GrantID, err = parseGrantID(m.GrantID); err != nil {
		return r, err
	}
	if r.Operator, err = parseAddress(m.Operator); err != nil {
		return r, err
	}
	if r.Reporter, err = parseAddress(m.Reporter); err != nil {
		return r, err
	}
	if r.Sequence, err = parseUint64(m.Sequence); err != nil {
		return r, err
	}
	if r.IssuedAt, err = parseUint64(m.IssuedAt); err != nil {
		return r, err
	}
	r.Kind = m.Kind
	if r.PayloadHash, err = parseBytes32(m.PayloadHash); err != nil {
		return r, err
	}
	return r, r.validate()
}

// Verify parses the request and checks the operator's signature for the request's chain. Callers must still check
// the chain is one they index, the on-chain grant operator, and the stored nonce.
func (req AuthorizationRequest) Verify() (VerifiedAuthorization, error) {
	if req.SchemaVersion != SchemaVersion {
		return VerifiedAuthorization{}, malformed("unsupported schemaVersion")
	}
	if err := validChain(req.ChainID); err != nil {
		return VerifiedAuthorization{}, err
	}
	a, err := req.Authorization.Parse()
	if err != nil {
		return VerifiedAuthorization{}, err
	}
	sig, err := ParseSignature(req.Signature)
	if err != nil {
		return VerifiedAuthorization{}, err
	}
	if err := VerifyAuthorization(req.ChainID, a, sig); err != nil {
		return VerifiedAuthorization{}, err
	}
	return VerifiedAuthorization{ChainID: req.ChainID, Authorization: a, Signature: sig}, nil
}

// Verify parses the request, decodes the payload, and checks the reporter's signature, the payload hash, and the
// payload's byte-level rules. Callers must still check the payload against the kind's schema, the authorization
// (Covers), the on-chain grant, the clock, and the stored sequence.
func (req ReportRequest) Verify() (VerifiedReport, error) {
	if req.SchemaVersion != SchemaVersion {
		return VerifiedReport{}, malformed("unsupported schemaVersion")
	}
	if err := validChain(req.ChainID); err != nil {
		return VerifiedReport{}, err
	}
	r, err := req.Report.Parse()
	if err != nil {
		return VerifiedReport{}, err
	}
	sig, err := ParseSignature(req.Signature)
	if err != nil {
		return VerifiedReport{}, err
	}
	payload, err := DecodePayload(req.PayloadBase64)
	if err != nil {
		return VerifiedReport{}, err
	}
	if err := VerifyReport(req.ChainID, r, sig, payload); err != nil {
		return VerifiedReport{}, err
	}
	return VerifiedReport{ChainID: req.ChainID, Report: r, Signature: sig, Payload: payload}, nil
}

// ParseSignature parses 0x-prefixed lowercase hex of 65 bytes. Range and v checks happen in Recover.
func ParseSignature(s string) (Signature, error) {
	var sig Signature
	b, err := parseHex(s, len(sig))
	if err != nil {
		return sig, malformed("signature must be 65 bytes of 0x-prefixed lowercase hex")
	}
	copy(sig[:], b)
	return sig, nil
}

// DecodePayload decodes standard padded base64 strictly and enforces the size limit.
func DecodePayload(s string) ([]byte, error) {
	if base64.StdEncoding.DecodedLen(len(s)) > MaxPayloadBytes+2 {
		return nil, &Error{Code: CodePayloadTooLarge, Detail: "payload exceeds the size limit"}
	}
	b, err := base64.StdEncoding.Strict().DecodeString(s)
	if err != nil {
		return nil, malformed("payloadBase64 is not canonical standard base64")
	}
	if len(b) > MaxPayloadBytes {
		return nil, &Error{Code: CodePayloadTooLarge, Detail: "payload exceeds the size limit"}
	}
	return b, nil
}

func encodePayload(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

// parseAddress accepts 0x followed by 40 hex digits, all lowercase or EIP-55 checksummed.
func parseAddress(s string) (common.Address, error) {
	if len(s) != 42 || !strings.HasPrefix(s, "0x") {
		return common.Address{}, malformed("address must be 0x followed by 40 hex digits")
	}
	b, err := hex.DecodeString(s[2:])
	if err != nil {
		return common.Address{}, malformed("address must be 0x followed by 40 hex digits")
	}
	a := common.BytesToAddress(b)
	if s != strings.ToLower(s) && s != a.Hex() {
		return common.Address{}, malformed("mixed-case address has an invalid EIP-55 checksum")
	}
	return a, nil
}

func digitsOnly(s string) bool {
	if s == "" || (len(s) > 1 && s[0] == '0') {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func parseUint64(s string) (uint64, error) {
	if !digitsOnly(s) {
		return 0, malformed("integer must be a decimal string without sign or leading zeros")
	}
	v, err := strconv.ParseUint(s, 10, 64)
	if err != nil {
		return 0, malformed("integer exceeds uint64")
	}
	return v, nil
}

func parseGrantID(s string) (*big.Int, error) {
	if !digitsOnly(s) || len(s) > 78 {
		return nil, malformed("grantId must be a decimal string without sign or leading zeros")
	}
	g, ok := new(big.Int).SetString(s, 10)
	if !ok {
		return nil, malformed("grantId must be a decimal string")
	}
	return g, validGrant(g)
}

func parseBytes32(s string) (common.Hash, error) {
	b, err := parseHex(s, 32)
	if err != nil {
		return common.Hash{}, malformed("bytes32 must be 0x followed by 64 lowercase hex digits")
	}
	return common.BytesToHash(b), nil
}

func parseHex(s string, n int) ([]byte, error) {
	if len(s) != 2+2*n || !strings.HasPrefix(s, "0x") || s != strings.ToLower(s) {
		return nil, errors.New("bad hex")
	}
	return hex.DecodeString(s[2:])
}

func hexLower(b []byte) string { return "0x" + hex.EncodeToString(b) }

// walkJSON checks that b holds exactly one JSON value, that no object repeats a member name, and, when allowed is
// not nil, that every member name is in allowed (encoding/json would otherwise match names case-insensitively).
func walkJSON(b []byte, allowed map[string]bool) error {
	type frame struct {
		object  bool
		wantKey bool
		keys    map[string]bool
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	var stack []*frame
	values := 0
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return errors.New("invalid JSON")
		}
		var top *frame
		if len(stack) > 0 {
			top = stack[len(stack)-1]
		}
		if d, ok := tok.(json.Delim); ok && (d == '}' || d == ']') {
			stack = stack[:len(stack)-1]
			continue
		}
		if s, ok := tok.(string); ok && top != nil && top.object && top.wantKey {
			if top.keys[s] {
				return errors.New("duplicate member name")
			}
			if allowed != nil && !allowed[s] {
				return errors.New("unknown member name")
			}
			top.keys[s] = true
			top.wantKey = false
			continue
		}
		// A value starts here.
		if top == nil {
			values++
			if values > 1 {
				return errors.New("more than one JSON value")
			}
		} else if top.object {
			top.wantKey = true
		}
		if d, ok := tok.(json.Delim); ok {
			stack = append(stack, &frame{object: d == '{', wantKey: d == '{', keys: map[string]bool{}})
		}
	}
	if values != 1 || len(stack) != 0 {
		return errors.New("expected one complete JSON value")
	}
	return nil
}
