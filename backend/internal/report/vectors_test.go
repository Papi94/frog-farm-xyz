package report

import (
	"bytes"
	"crypto/ecdsa"
	"encoding/base64"
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

const reportsDir = "../../../schemas/reports"

// Anvil development accounts 1 and 2 (anvil's published test mnemonic, m/44'/60'/0'/0/i). Public test values only.
var anvilDevAccounts = map[int]string{
	1: "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
	2: "5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
}

func devKey(t *testing.T, i int) *ecdsa.PrivateKey {
	t.Helper()
	k, err := crypto.HexToECDSA(anvilDevAccounts[i])
	if err != nil {
		t.Fatal(err)
	}
	return k
}

type sigVector struct {
	R   string `json:"r"`
	S   string `json:"s"`
	V   int    `json:"v"`
	Hex string `json:"hex"`
}

type reportVector struct {
	Name          string          `json:"name"`
	Payload       string          `json:"payload"`
	PayloadBase64 string          `json:"payloadBase64"`
	PayloadHash   string          `json:"payloadHash"`
	StructHash    string          `json:"structHash"`
	Digest        string          `json:"digest"`
	Signer        string          `json:"signer"`
	Signature     sigVector       `json:"signature"`
	Request       json.RawMessage `json:"request"`
}

type vectors struct {
	ChainID  uint64 `json:"chainId"`
	Vault    string `json:"vault"`
	Accounts []struct {
		Role       string `json:"role"`
		AnvilIndex int    `json:"anvilIndex"`
		Address    string `json:"address"`
	} `json:"accounts"`
	TypeHashes       map[string]string `json:"typeHashes"`
	DomainSeparators map[string]string `json:"domainSeparators"`
	Authorizations   []struct {
		Name       string          `json:"name"`
		StructHash string          `json:"structHash"`
		Digest     string          `json:"digest"`
		Signer     string          `json:"signer"`
		Signature  sigVector       `json:"signature"`
		Request    json.RawMessage `json:"request"`
	} `json:"authorizations"`
	Reports    []reportVector `json:"reports"`
	ReportsV2  []reportVector `json:"reportsV2"`
	NegativeV2 []struct {
		reportVector
		ExpectedError string `json:"expectedError"`
	} `json:"negativeV2"`
	Negative []struct {
		Name                 string          `json:"name"`
		AuthorizationRequest json.RawMessage `json:"authorizationRequest"`
		ReportRequest        json.RawMessage `json:"reportRequest"`
		Digest               string          `json:"digest"`
		Recovered            string          `json:"recovered"`
		ExpectedError        string          `json:"expectedError"`
	} `json:"negative"`
}

func loadVectors(t *testing.T) vectors {
	t.Helper()
	b, err := os.ReadFile(reportsDir + "/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Authorizations) < 2 || len(v.Reports) < 3 || len(v.Negative) == 0 || len(v.ReportsV2) < 4 || len(v.NegativeV2) == 0 {
		t.Fatal("vectors.json is missing vectors")
	}
	return v
}

// marshalCompact encodes like the vectors file (no HTML escaping) and compacts it.
func marshalCompact(t *testing.T, v any) []byte {
	t.Helper()
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		t.Fatal(err)
	}
	return bytes.TrimSpace(buf.Bytes())
}

func compact(t *testing.T, raw json.RawMessage) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := json.Compact(&buf, raw); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func keyFor(t *testing.T, v vectors, addr string) *ecdsa.PrivateKey {
	t.Helper()
	for _, a := range v.Accounts {
		if a.Address == addr {
			return devKey(t, a.AnvilIndex)
		}
	}
	t.Fatalf("no anvil account for %s", addr)
	return nil
}

func checkSig(t *testing.T, want sigVector, got Signature) {
	t.Helper()
	if got.Hex() != want.Hex || hexLower(got[:32]) != want.R || hexLower(got[32:64]) != want.S || int(got[64]) != want.V {
		t.Errorf("signature = %s, want %s", got.Hex(), want.Hex)
	}
}

func TestVectorAccounts(t *testing.T) {
	v := loadVectors(t)
	for _, a := range v.Accounts {
		if got := crypto.PubkeyToAddress(devKey(t, a.AnvilIndex).PublicKey).Hex(); got != a.Address {
			t.Errorf("anvil account %d = %s, vectors say %s", a.AnvilIndex, got, a.Address)
		}
	}
}

func TestVectorHashes(t *testing.T) {
	v := loadVectors(t)
	want := map[string]common.Hash{
		"EIP712Domain":          domainTypeHash,
		"ReporterAuthorization": authorizationTypeHash,
		"FarmhandReport":        reportTypeHash,
	}
	for name, h := range want {
		if v.TypeHashes[name] != h.Hex() {
			t.Errorf("typeHash %s = %s, vectors say %s", name, h.Hex(), v.TypeHashes[name])
		}
	}
	vault := common.HexToAddress(v.Vault)
	if got := AuthorizationDomainSeparator(v.ChainID, vault).Hex(); got != v.DomainSeparators["ReporterAuthorization"] {
		t.Errorf("authorization domain separator = %s", got)
	}
	if got := ReportDomainSeparator(v.ChainID, vault).Hex(); got != v.DomainSeparators["FarmhandReport"] {
		t.Errorf("report domain separator = %s", got)
	}
}

func TestAuthorizationVectors(t *testing.T) {
	v := loadVectors(t)
	for _, vec := range v.Authorizations {
		t.Run(vec.Name, func(t *testing.T) {
			req, err := DecodeAuthorizationRequest(vec.Request)
			if err != nil {
				t.Fatal(err)
			}
			va, err := req.Verify()
			if err != nil {
				t.Fatalf("Verify: %v", err)
			}
			sh, err := va.Authorization.StructHash()
			if err != nil {
				t.Fatal(err)
			}
			d, err := va.Authorization.Digest(req.ChainID)
			if err != nil {
				t.Fatal(err)
			}
			if sh.Hex() != vec.StructHash || d.Hex() != vec.Digest {
				t.Errorf("structHash %s digest %s, want %s %s", sh.Hex(), d.Hex(), vec.StructHash, vec.Digest)
			}
			if va.Authorization.Operator.Hex() != vec.Signer {
				t.Errorf("signer %s, want operator %s", vec.Signer, va.Authorization.Operator.Hex())
			}
			// Re-sign from the parsed message and compare the whole envelope byte for byte.
			signed, err := SignAuthorization(req.ChainID, va.Authorization, keyFor(t, v, vec.Signer))
			if err != nil {
				t.Fatal(err)
			}
			sig, err := ParseSignature(signed.Signature)
			if err != nil {
				t.Fatal(err)
			}
			checkSig(t, vec.Signature, sig)
			if got, want := marshalCompact(t, signed), compact(t, vec.Request); !bytes.Equal(got, want) {
				t.Errorf("request\n got %s\nwant %s", got, want)
			}
		})
	}
}

func TestReportVectors(t *testing.T) {
	v := loadVectors(t)
	kinds := map[string]bool{}
	for _, vec := range v.Reports {
		t.Run(vec.Name, func(t *testing.T) { kinds[checkReportVector(t, v, vec)] = true })
	}
	for _, vec := range v.ReportsV2 {
		t.Run(vec.Name, func(t *testing.T) { kinds[checkReportVector(t, v, vec)] = true })
	}
	for _, version := range []string{"v1 ", "v2 "} {
		for _, k := range []string{KindDecision, KindHold, KindExecutionContext} {
			if !kinds[version+k] {
				t.Errorf("no %sreport vector for kind %s", version, k)
			}
		}
	}
}

// checkReportVector verifies a report vector, reproduces its hashes and its signed request byte for byte, checks
// that its payload passes ValidatePayload under its schemaVersion, and returns "<schemaVersion> <kind>".
func checkReportVector(t *testing.T, v vectors, vec reportVector) string {
	t.Helper()
	req, err := DecodeReportRequest(vec.Request)
	if err != nil {
		t.Fatal(err)
	}
	vr, err := req.Verify()
	if err != nil {
		t.Fatalf("Verify: %v", err)
	}
	if string(vr.Payload) != vec.Payload || base64.StdEncoding.EncodeToString(vr.Payload) != vec.PayloadBase64 {
		t.Error("payload bytes differ from the vector")
	}
	if PayloadHash(vr.Payload).Hex() != vec.PayloadHash || vr.Report.PayloadHash.Hex() != vec.PayloadHash {
		t.Error("payloadHash differs from the vector")
	}
	sh, err := vr.Report.StructHash()
	if err != nil {
		t.Fatal(err)
	}
	d, err := vr.Report.Digest(req.ChainID)
	if err != nil {
		t.Fatal(err)
	}
	if sh.Hex() != vec.StructHash || d.Hex() != vec.Digest {
		t.Errorf("structHash %s digest %s, want %s %s", sh.Hex(), d.Hex(), vec.StructHash, vec.Digest)
	}
	r := vr.Report
	r.PayloadHash = common.Hash{} // SignReport derives it from the payload bytes.
	signed, err := SignReport(req.ChainID, r, []byte(vec.Payload), keyFor(t, v, vec.Signer))
	if err != nil {
		t.Fatal(err)
	}
	sig, err := ParseSignature(signed.Signature)
	if err != nil {
		t.Fatal(err)
	}
	checkSig(t, vec.Signature, sig)
	if got, want := marshalCompact(t, signed), compact(t, vec.Request); !bytes.Equal(got, want) {
		t.Errorf("request\n got %s\nwant %s", got, want)
	}
	if err := ValidatePayload(vr.Report.Kind, vr.Payload); err != nil {
		t.Errorf("payload: %v", err)
	}
	version, err := PayloadVersion(vr.Payload)
	if err != nil {
		t.Fatal(err)
	}
	return "v" + version + " " + vr.Report.Kind
}

// TestNegativeV2Vectors checks that each v2 payload negative is a correctly signed report covered by the nonce-1
// authorization, so only its payload fails, and that ValidatePayload rejects it with the published code.
func TestNegativeV2Vectors(t *testing.T) {
	v := loadVectors(t)
	areq, err := DecodeAuthorizationRequest(v.Authorizations[0].Request)
	if err != nil {
		t.Fatal(err)
	}
	va, err := areq.Verify()
	if err != nil {
		t.Fatal(err)
	}
	for _, vec := range v.NegativeV2 {
		t.Run(vec.Name, func(t *testing.T) {
			req, err := DecodeReportRequest(vec.Request)
			if err != nil {
				t.Fatal(err)
			}
			vr, err := req.Verify()
			if err != nil {
				t.Fatalf("Verify: %v", err)
			}
			if err := Covers(va, vr); err != nil {
				t.Fatalf("Covers: %v", err)
			}
			if d, _ := vr.Report.Digest(req.ChainID); d.Hex() != vec.Digest || vr.Report.PayloadHash.Hex() != vec.PayloadHash {
				t.Error("digest or payloadHash differs from the vector")
			}
			if got := CodeOf(ValidatePayload(vr.Report.Kind, vr.Payload)); got != vec.ExpectedError {
				t.Errorf("ValidatePayload code %q, want %q", got, vec.ExpectedError)
			}
		})
	}
}

// TestAuthorizationCoversReports checks the positive binding: the nonce-1 authorization covers every v1 and v2 report
// vector.
func TestAuthorizationCoversReports(t *testing.T) {
	v := loadVectors(t)
	areq, err := DecodeAuthorizationRequest(v.Authorizations[0].Request)
	if err != nil {
		t.Fatal(err)
	}
	va, err := areq.Verify()
	if err != nil {
		t.Fatal(err)
	}
	for _, vec := range append(append([]reportVector(nil), v.Reports...), v.ReportsV2...) {
		rreq, err := DecodeReportRequest(vec.Request)
		if err != nil {
			t.Fatal(err)
		}
		vr, err := rreq.Verify()
		if err != nil {
			t.Fatal(err)
		}
		if err := Covers(va, vr); err != nil {
			t.Errorf("%s: %v", vec.Name, err)
		}
	}
}

func TestNegativeVectors(t *testing.T) {
	v := loadVectors(t)
	for _, vec := range v.Negative {
		t.Run(vec.Name, func(t *testing.T) {
			var (
				va      VerifiedAuthorization
				vr      VerifiedReport
				err     error
				digest  common.Hash
				sigText string
			)
			hasAuth, hasReport := len(vec.AuthorizationRequest) > 0, len(vec.ReportRequest) > 0
			if hasAuth {
				req, derr := DecodeAuthorizationRequest(vec.AuthorizationRequest)
				if derr != nil {
					t.Fatal(derr)
				}
				va, err = req.Verify()
				if a, perr := req.Authorization.Parse(); perr == nil {
					digest, _ = a.Digest(req.ChainID)
				}
				sigText = req.Signature
			}
			if err == nil && hasReport {
				req, derr := DecodeReportRequest(vec.ReportRequest)
				if derr != nil {
					t.Fatal(derr)
				}
				vr, err = req.Verify()
				if r, perr := req.Report.Parse(); perr == nil {
					digest, _ = r.Digest(req.ChainID)
				}
				sigText = req.Signature
			}
			if err == nil && hasAuth && hasReport {
				err = Covers(va, vr)
			}
			if err == nil {
				t.Fatalf("accepted; want %s", vec.ExpectedError)
			}
			if got := CodeOf(err); got != vec.ExpectedError {
				t.Fatalf("code %q (%v), want %q", got, err, vec.ExpectedError)
			}
			if vec.Digest != "" && digest.Hex() != vec.Digest {
				t.Errorf("rebuilt digest %s, want %s", digest.Hex(), vec.Digest)
			}
			if vec.Recovered != "" && vec.ExpectedError == CodeSignerMismatch {
				sig, perr := ParseSignature(sigText)
				if perr != nil {
					t.Fatal(perr)
				}
				got, rerr := Recover(digest, sig)
				if rerr != nil || got.Hex() != vec.Recovered {
					t.Errorf("recovered %s (%v), want %s", got.Hex(), rerr, vec.Recovered)
				}
			}
		})
	}
}

func TestTypeStringsMatchSpec(t *testing.T) {
	b, err := os.ReadFile(reportsDir + "/eip712.json")
	if err != nil {
		t.Fatal(err)
	}
	var spec struct {
		Domains map[string]struct {
			Name    string `json:"name"`
			Version string `json:"version"`
		} `json:"domains"`
		Types map[string][]struct {
			Name string `json:"name"`
			Type string `json:"type"`
		} `json:"types"`
		TypeStrings map[string]string `json:"typeStrings"`
		Kinds       map[string]string `json:"kinds"`
	}
	if err := json.Unmarshal(b, &spec); err != nil {
		t.Fatal(err)
	}
	want := map[string]string{
		"EIP712Domain":          DomainType,
		"ReporterAuthorization": AuthorizationType,
		"FarmhandReport":        ReportType,
	}
	for name, ts := range want {
		var parts []string
		for _, f := range spec.Types[name] {
			parts = append(parts, f.Type+" "+f.Name)
		}
		if enc := name + "(" + strings.Join(parts, ",") + ")"; enc != ts {
			t.Errorf("encodeType from eip712.json types = %s, want %s", enc, ts)
		}
		if spec.TypeStrings[name] != ts {
			t.Errorf("eip712.json typeStrings.%s = %s, want %s", name, spec.TypeStrings[name], ts)
		}
	}
	if d := spec.Domains["ReporterAuthorization"]; d.Name != AuthorizationDomainName || d.Version != DomainVersion {
		t.Errorf("authorization domain %+v", d)
	}
	if d := spec.Domains["FarmhandReport"]; d.Name != ReportDomainName || d.Version != DomainVersion {
		t.Errorf("report domain %+v", d)
	}
	if len(spec.Kinds) != 3 {
		t.Errorf("kinds = %v", spec.Kinds)
	}
	for k := range spec.Kinds {
		if !ValidKind(k) {
			t.Errorf("eip712.json kind %q is not a Go kind", k)
		}
	}
}
