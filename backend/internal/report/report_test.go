package report

import (
	"bytes"
	"encoding/base64"
	"errors"
	"math/big"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

const testChain = 8453

var testVault = common.HexToAddress("0x5FbDB2315678afecb367f032d93F642f64180aa3")

func testPair(t *testing.T) (Authorization, Report) {
	t.Helper()
	op := crypto.PubkeyToAddress(devKey(t, 1).PublicKey)
	rep := crypto.PubkeyToAddress(devKey(t, 2).PublicKey)
	a := Authorization{Vault: testVault, GrantID: big.NewInt(1), Operator: op, Reporter: rep, Nonce: 1, ExpiresAt: 2000}
	r := Report{Vault: testVault, GrantID: big.NewInt(1), Operator: op, Reporter: rep, Sequence: 1, IssuedAt: 1000, Kind: KindHold}
	return a, r
}

func mustVerifyPair(t *testing.T, a Authorization, r Report, payload string) (VerifiedAuthorization, VerifiedReport) {
	t.Helper()
	areq, err := SignAuthorization(testChain, a, devKey(t, 1))
	if err != nil {
		t.Fatal(err)
	}
	va, err := areq.Verify()
	if err != nil {
		t.Fatal(err)
	}
	rreq, err := SignReport(testChain, r, []byte(payload), devKey(t, 2))
	if err != nil {
		t.Fatal(err)
	}
	vr, err := rreq.Verify()
	if err != nil {
		t.Fatal(err)
	}
	return va, vr
}

func TestSignersRefuseOtherKeys(t *testing.T) {
	a, r := testPair(t)
	if _, err := SignAuthorization(testChain, a, devKey(t, 2)); err == nil {
		t.Error("reporter key signed an authorization")
	}
	if _, err := SignReport(testChain, r, []byte(`{}`), devKey(t, 1)); err == nil {
		t.Error("operator key signed a report")
	}
	r.PayloadHash = common.HexToHash("0x01")
	if _, err := SignReport(testChain, r, []byte(`{}`), devKey(t, 2)); err == nil {
		t.Error("signed a report whose payloadHash does not match the payload")
	}
}

func TestSignReportRejectsBadInput(t *testing.T) {
	_, r := testPair(t)
	for name, mutate := range map[string]func(*Report){
		"unknown kind":   func(r *Report) { r.Kind = "swap" },
		"zero reporter":  func(r *Report) { r.Reporter = common.Address{} },
		"zero sequence":  func(r *Report) { r.Sequence = 0 },
		"zero grant":     func(r *Report) { r.GrantID = big.NewInt(0) },
		"nil grant":      func(r *Report) { r.GrantID = nil },
		"zero vault":     func(r *Report) { r.Vault = common.Address{} },
		"zero issuedAt":  func(r *Report) { r.IssuedAt = 0 },
		"zero operator":  func(r *Report) { r.Operator = common.Address{} },
		"grant over 256": func(r *Report) { r.GrantID = new(big.Int).Lsh(big.NewInt(1), 256) },
	} {
		rr := r
		mutate(&rr)
		key := devKey(t, 2)
		if rr.Reporter != r.Reporter {
			// A zero reporter cannot match any key; check the digest path directly.
			if _, err := rr.Digest(testChain); CodeOf(err) != CodeMalformed {
				t.Errorf("%s: Digest error %v", name, err)
			}
			continue
		}
		if _, err := SignReport(testChain, rr, []byte(`{}`), key); CodeOf(err) != CodeMalformed {
			t.Errorf("%s: SignReport error %v, want malformed", name, err)
		}
	}
	if _, err := SignReport(0, r, []byte(`{}`), devKey(t, 2)); CodeOf(err) != CodeMalformed {
		t.Errorf("chain 0: %v", err)
	}
	if _, err := SignReport(MaxChainID+1, r, []byte(`{}`), devKey(t, 2)); CodeOf(err) != CodeMalformed {
		t.Errorf("chain above limit: %v", err)
	}
}

func TestCoversExpiryBoundaryAndRevocation(t *testing.T) {
	a, r := testPair(t)
	r.IssuedAt = a.ExpiresAt
	va, vr := mustVerifyPair(t, a, r, `{}`)
	if err := Covers(va, vr); err != nil {
		t.Errorf("issuedAt == expiresAt must be covered: %v", err)
	}

	r.IssuedAt = a.ExpiresAt + 1
	va, vr = mustVerifyPair(t, a, r, `{}`)
	if err := Covers(va, vr); CodeOf(err) != CodeAuthorizationExpired {
		t.Errorf("issuedAt after expiresAt: %v", err)
	}

	// A revocation is accepted with any expiresAt and covers no report, even one issued before that expiresAt.
	rev := a
	rev.Reporter, rev.Nonce, rev.ExpiresAt = common.Address{}, 2, 0
	if !rev.IsRevocation() {
		t.Fatal("zero reporter is not a revocation")
	}
	r.IssuedAt = 1000
	va, vr = mustVerifyPair(t, rev, r, `{}`)
	if err := Covers(va, vr); CodeOf(err) != CodeReporterNotAuthorized {
		t.Errorf("revocation covered a report: %v", err)
	}

	// An authorization for another grant or chain never covers the report.
	other := a
	other.GrantID = big.NewInt(2)
	va, vr = mustVerifyPair(t, other, r, `{}`)
	if err := Covers(va, vr); CodeOf(err) != CodeReporterNotAuthorized {
		t.Errorf("grant 2 authorization covered a grant 1 report: %v", err)
	}
	va, vr = mustVerifyPair(t, a, r, `{}`)
	va.ChainID = 84532
	if err := Covers(va, vr); CodeOf(err) != CodeReporterNotAuthorized {
		t.Errorf("authorization for another chain covered the report: %v", err)
	}
}

func TestRecoverRejectsNonCanonicalSignatures(t *testing.T) {
	_, r := testPair(t)
	r.PayloadHash = PayloadHash([]byte(`{}`))
	d, err := r.Digest(testChain)
	if err != nil {
		t.Fatal(err)
	}
	sig, err := sign(d, devKey(t, 2))
	if err != nil {
		t.Fatal(err)
	}
	if got, err := Recover(d, sig); err != nil || got != r.Reporter {
		t.Fatalf("Recover = %s, %v", got.Hex(), err)
	}
	cases := map[string]func(Signature) Signature{
		"v 0": func(s Signature) Signature { s[64] -= 27; return s },
		"v 29": func(s Signature) Signature {
			s[64] = 29
			return s
		},
		"high s": func(s Signature) Signature {
			v := new(big.Int).SetBytes(s[32:64])
			copy(s[32:64], common.LeftPadBytes(new(big.Int).Sub(secp256k1N, v).Bytes(), 32))
			s[64] = 55 - s[64]
			return s
		},
		"zero r": func(s Signature) Signature { copy(s[:32], make([]byte, 32)); return s },
		"zero s": func(s Signature) Signature { copy(s[32:64], make([]byte, 32)); return s },
	}
	for name, mutate := range cases {
		if _, err := Recover(d, mutate(sig)); CodeOf(err) != CodeBadSignature {
			t.Errorf("%s: %v, want bad-signature", name, err)
		}
	}
}

func TestCheckPayload(t *testing.T) {
	ok := []string{
		`{}`,
		"{\n  \"schemaVersion\": \"1\"\n}\n",
		` {"a":{"b":[{"c":1},{"c":2}]},"d":"x"}`,
	}
	for _, p := range ok {
		if err := CheckPayload([]byte(p)); err != nil {
			t.Errorf("%q: %v", p, err)
		}
	}
	bad := map[string]string{
		"empty":            ``,
		"array":            `[]`,
		"string":           `"x"`,
		"two values":       `{} {}`,
		"trailing garbage": `{}x`,
		"duplicate key":    `{"a":1,"a":2}`,
		"nested duplicate": `{"a":{"b":1,"b":1}}`,
		"duplicate in arr": `{"a":[{"b":1,"b":2}]}`,
		"bom":              "\xef\xbb\xbf{}",
		"invalid utf-8":    "{\"a\":\"\xff\"}",
		"truncated":        `{"a":`,
	}
	for name, p := range bad {
		if err := CheckPayload([]byte(p)); CodeOf(err) != CodePayloadInvalid {
			t.Errorf("%s: %v, want payload-invalid", name, err)
		}
	}
	big := []byte(`{"a":"` + strings.Repeat("x", MaxPayloadBytes) + `"}`)
	if err := CheckPayload(big); CodeOf(err) != CodePayloadTooLarge {
		t.Errorf("oversized payload: %v", err)
	}
	if _, err := DecodePayload(base64.StdEncoding.EncodeToString(big)); CodeOf(err) != CodePayloadTooLarge {
		t.Errorf("oversized base64 payload: %v", err)
	}
	exact := []byte(`{"a":"` + strings.Repeat("x", MaxPayloadBytes-8) + `"}`)
	if len(exact) != MaxPayloadBytes {
		t.Fatalf("test payload is %d bytes", len(exact))
	}
	if b, err := DecodePayload(base64.StdEncoding.EncodeToString(exact)); err != nil || CheckPayload(b) != nil {
		t.Errorf("payload at the size limit rejected: %v", err)
	}
	// "e30=" is "{}"; "e31=" decodes to the same bytes with non-zero padding bits.
	if _, err := DecodePayload("e31="); CodeOf(err) != CodeMalformed {
		t.Errorf("non-canonical base64: %v", err)
	}
	if _, err := DecodePayload("e30"); CodeOf(err) != CodeMalformed {
		t.Errorf("unpadded base64: %v", err)
	}
}

func TestDecodeReportRequestStrict(t *testing.T) {
	v := loadVectors(t)
	valid := string(compact(t, v.Reports[0].Request))
	if _, err := DecodeReportRequest([]byte(valid)); err != nil {
		t.Fatal(err)
	}
	bad := map[string]string{
		"unknown top-level field": strings.Replace(valid, `{"schemaVersion"`, `{"extra":1,"schemaVersion"`, 1),
		"unknown nested field":    strings.Replace(valid, `"kind"`, `"note":"x","kind"`, 1),
		"case-variant key":        strings.Replace(valid, `"chainId"`, `"ChainID"`, 1),
		"duplicate key":           strings.Replace(valid, `{"schemaVersion":"1"`, `{"schemaVersion":"1","schemaVersion":"1"`, 1),
		"trailing value":          valid + ` {}`,
		"chainId as string":       strings.Replace(valid, `"chainId":8453`, `"chainId":"8453"`, 1),
		"chainId as float":        strings.Replace(valid, `"chainId":8453`, `"chainId":8453.0`, 1),
		"missing payload":         strings.Replace(valid, `,"payloadBase64":"`+v.Reports[0].PayloadBase64+`"`, ``, 1),
		"missing nested field":    strings.Replace(valid, `"kind":"decision",`, ``, 1),
		"null message":            valid[:strings.Index(valid, `"report":`)] + `"report":null,` + valid[strings.Index(valid, `"signature":`):],
		"oversized body":          valid + strings.Repeat(" ", MaxRequestBytes),
	}
	for name, body := range bad {
		_, err := DecodeReportRequest([]byte(body))
		want := CodeMalformed
		if name == "oversized body" {
			want = CodePayloadTooLarge
		}
		if CodeOf(err) != want {
			t.Errorf("%s: %v, want %s", name, err, want)
		}
	}
}

func TestReportRequestFieldFormats(t *testing.T) {
	v := loadVectors(t)
	base, err := DecodeReportRequest(v.Reports[0].Request)
	if err != nil {
		t.Fatal(err)
	}
	mutations := map[string]func(*ReportRequest){
		"schemaVersion 2":        func(r *ReportRequest) { r.SchemaVersion = "2" },
		"chain 0":                func(r *ReportRequest) { r.ChainID = 0 },
		"bad checksum":           func(r *ReportRequest) { r.Report.Vault = strings.Replace(r.Report.Vault, "F", "f", 1) },
		"all-caps address":       func(r *ReportRequest) { r.Report.Vault = "0x" + strings.ToUpper(r.Report.Vault[2:]) },
		"short address":          func(r *ReportRequest) { r.Report.Vault = r.Report.Vault[:40] },
		"zero reporter":          func(r *ReportRequest) { r.Report.Reporter = common.Address{}.Hex() },
		"grantId leading zero":   func(r *ReportRequest) { r.Report.GrantID = "01" },
		"grantId zero":           func(r *ReportRequest) { r.Report.GrantID = "0" },
		"grantId negative":       func(r *ReportRequest) { r.Report.GrantID = "-1" },
		"sequence over uint64":   func(r *ReportRequest) { r.Report.Sequence = "18446744073709551616" },
		"sequence with plus":     func(r *ReportRequest) { r.Report.Sequence = "+1" },
		"issuedAt hex":           func(r *ReportRequest) { r.Report.IssuedAt = "0x10" },
		"unknown kind":           func(r *ReportRequest) { r.Report.Kind = "swap" },
		"uppercase payloadHash":  func(r *ReportRequest) { r.Report.PayloadHash = strings.ToUpper(r.Report.PayloadHash) },
		"short signature":        func(r *ReportRequest) { r.Signature = r.Signature[:130] },
		"uppercase signature":    func(r *ReportRequest) { r.Signature = "0x" + strings.ToUpper(r.Signature[2:]) },
		"payload not base64":     func(r *ReportRequest) { r.PayloadBase64 = "not base64!" },
		"payload url-safe chars": func(r *ReportRequest) { r.PayloadBase64 = strings.ReplaceAll(r.PayloadBase64, "+", "-") + "-" },
	}
	for name, mutate := range mutations {
		req := base
		mutate(&req)
		if _, err := req.Verify(); CodeOf(err) != CodeMalformed {
			t.Errorf("%s: %v, want malformed", name, err)
		}
	}
	// The maximum uint64 parses.
	req := base
	req.Report.Sequence = "18446744073709551615"
	if _, err := req.Verify(); CodeOf(err) != CodeSignerMismatch {
		t.Errorf("max uint64 sequence: %v, want signer-mismatch (parsed, then signature differs)", err)
	}
	// An all-lowercase address is accepted and verifies the same signature.
	req = base
	req.Report.Vault = strings.ToLower(req.Report.Vault)
	req.Report.Reporter = strings.ToLower(req.Report.Reporter)
	if _, err := req.Verify(); err != nil {
		t.Errorf("lowercase addresses: %v", err)
	}
}

func TestErrorDetailNeverQuotesInput(t *testing.T) {
	v := loadVectors(t)
	req, err := DecodeReportRequest(v.Reports[0].Request)
	if err != nil {
		t.Fatal(err)
	}
	secretish := "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef00"
	req.Report.Vault = secretish
	_, err = req.Verify()
	if err == nil || strings.Contains(err.Error(), secretish) {
		t.Errorf("error %v quotes request content", err)
	}
}

// TestReporterMustDifferFromOperator keeps the reporter key separate from the transaction key: neither signer nor
// verifier accepts an authorization or report that names the operator as its reporter.
func TestReporterMustDifferFromOperator(t *testing.T) {
	a, r := testPair(t)
	a.Reporter = a.Operator
	if _, err := SignAuthorization(testChain, a, devKey(t, 1)); CodeOf(err) != CodeMalformed {
		t.Errorf("SignAuthorization with reporter == operator: %v, want malformed", err)
	}
	r.Reporter = r.Operator
	if _, err := SignReport(testChain, r, []byte(`{}`), devKey(t, 1)); CodeOf(err) != CodeMalformed {
		t.Errorf("SignReport with reporter == operator: %v, want malformed", err)
	}

	// A request whose message names the operator as reporter is rejected before signature recovery, even when the
	// operator key signed it.
	r.PayloadHash = PayloadHash([]byte(`{}`))
	if _, err := r.Digest(testChain); CodeOf(err) != CodeMalformed {
		t.Fatalf("Digest with reporter == operator: %v, want malformed", err)
	}
	a2, r2 := testPair(t)
	areq, err := SignAuthorization(testChain, a2, devKey(t, 1))
	if err != nil {
		t.Fatal(err)
	}
	areq.Authorization.Reporter = areq.Authorization.Operator
	if _, err := areq.Verify(); CodeOf(err) != CodeMalformed {
		t.Errorf("authorization request with reporter == operator: %v, want malformed", err)
	}
	rreq, err := SignReport(testChain, r2, []byte(`{}`), devKey(t, 2))
	if err != nil {
		t.Fatal(err)
	}
	rreq.Report.Reporter = rreq.Report.Operator
	if _, err := rreq.Verify(); CodeOf(err) != CodeMalformed {
		t.Errorf("report request with reporter == operator: %v, want malformed", err)
	}
}

type endlessReader struct{ n int }

func (e *endlessReader) Read(p []byte) (int, error) {
	for i := range p {
		p[i] = ' '
	}
	e.n += len(p)
	return len(p), nil
}

type failingReader struct{}

func (failingReader) Read([]byte) (int, error) { return 0, errors.New("connection reset") }

func TestReadBodyBounded(t *testing.T) {
	exact := bytes.Repeat([]byte(" "), MaxRequestBytes)
	if b, err := ReadBody(bytes.NewReader(exact)); err != nil || len(b) != MaxRequestBytes {
		t.Errorf("body at the limit: %d bytes, %v", len(b), err)
	}
	if _, err := ReadBody(bytes.NewReader(append(exact, ' '))); CodeOf(err) != CodePayloadTooLarge {
		t.Errorf("body one byte over the limit: %v, want payload-too-large", err)
	}
	endless := &endlessReader{}
	if _, err := ReadBody(endless); CodeOf(err) != CodePayloadTooLarge {
		t.Errorf("endless body: %v, want payload-too-large", err)
	}
	if endless.n > MaxRequestBytes+1+512 {
		t.Errorf("read %d bytes of an endless body", endless.n)
	}
	if _, err := ReadBody(failingReader{}); CodeOf(err) != CodeMalformed || strings.Contains(err.Error(), "reset") {
		t.Errorf("failing reader: %v, want malformed without the read error text", err)
	}

	v := loadVectors(t)
	b, err := ReadBody(bytes.NewReader(compact(t, v.Reports[0].Request)))
	if err != nil {
		t.Fatal(err)
	}
	req, err := DecodeReportRequest(b)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := req.Verify(); err != nil {
		t.Errorf("vector request read through ReadBody: %v", err)
	}
}
