// Command gen writes schemas/reports/vectors.json, the shared EIP-712 test vectors for Frog Farm reporter
// authorizations and Farmhand reports.
//
// It deliberately does not use backend/internal/report. Hashing goes through go-ethereum's signer/core/apitypes with
// the types read from eip712.json, so the vectors are an independent check of that package.
// schemas/reports/cast-check.sh cross-checks the digests and signatures with Foundry's cast.
//
// Run it from backend/, whose go.mod provides go-ethereum:
//
//	go run ../schemas/reports/gen/main.go          # rewrite ../schemas/reports/vectors.json
//	go run ../schemas/reports/gen/main.go -check   # fail if the file is out of date
//
// The signing keys are anvil's public development accounts 1 (operator) and 2 (reporter), derived from anvil's
// published test mnemonic. They protect nothing and must never hold funds on a live network.
package main

import (
	"bytes"
	"crypto/ecdsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"math/big"
	"os"
	"strings"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/common/math"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/ethereum/go-ethereum/signer/core/apitypes"
)

// Anvil development accounts 1 and 2 (mnemonic "test test test test test test test test test test test junk",
// path m/44'/60'/0'/0/i). Public test values only.
var anvilDevAccounts = map[int]string{
	1: "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
	2: "5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
}

const (
	chainID      = 8453
	otherChainID = 84532
	vaultHex     = "0x5fbdb2315678afecb367f032d93f642f64180aa3"
	grantID      = "1"
	otherGrantID = "2"
	issuedAt0    = 1798761600 // 2027-01-01T00:00:00Z
	expiresAt    = issuedAt0 + 30*24*3600
)

type field struct {
	Name string `json:"name"`
	Type string `json:"type"`
}

type spec struct {
	Domains map[string]struct {
		Name    string `json:"name"`
		Version string `json:"version"`
	} `json:"domains"`
	Types       map[string][]field `json:"types"`
	TypeStrings map[string]string  `json:"typeStrings"`
}

type domainJSON struct {
	Name              string `json:"name"`
	Version           string `json:"version"`
	ChainID           uint64 `json:"chainId"`
	VerifyingContract string `json:"verifyingContract"`
}

type authMsg struct {
	Vault     string `json:"vault"`
	GrantID   string `json:"grantId"`
	Operator  string `json:"operator"`
	Reporter  string `json:"reporter"`
	Nonce     string `json:"nonce"`
	ExpiresAt string `json:"expiresAt"`
}

type reportMsg struct {
	Vault       string `json:"vault"`
	GrantID     string `json:"grantId"`
	Operator    string `json:"operator"`
	Reporter    string `json:"reporter"`
	Sequence    string `json:"sequence"`
	IssuedAt    string `json:"issuedAt"`
	Kind        string `json:"kind"`
	PayloadHash string `json:"payloadHash"`
}

type typedDataJSON struct {
	Types       map[string][]field `json:"types"`
	PrimaryType string             `json:"primaryType"`
	Domain      domainJSON         `json:"domain"`
	Message     any                `json:"message"`
}

type sigJSON struct {
	R   string `json:"r"`
	S   string `json:"s"`
	V   int    `json:"v"`
	Hex string `json:"hex"`
}

// Request envelopes, in the field order of schemas/reports/envelopes/*-request.v1.schema.json.
type authRequest struct {
	SchemaVersion string  `json:"schemaVersion"`
	ChainID       uint64  `json:"chainId"`
	Authorization authMsg `json:"authorization"`
	Signature     string  `json:"signature"`
}

type reportRequest struct {
	SchemaVersion string    `json:"schemaVersion"`
	ChainID       uint64    `json:"chainId"`
	Report        reportMsg `json:"report"`
	Signature     string    `json:"signature"`
	PayloadBase64 string    `json:"payloadBase64"`
}

type authVector struct {
	Name        string        `json:"name"`
	Description string        `json:"description"`
	TypedData   typedDataJSON `json:"typedData"`
	StructHash  string        `json:"structHash"`
	Digest      string        `json:"digest"`
	Signer      string        `json:"signer"`
	Signature   sigJSON       `json:"signature"`
	Request     authRequest   `json:"request"`
}

type reportVector struct {
	Name          string        `json:"name"`
	Description   string        `json:"description"`
	Payload       string        `json:"payload"`
	PayloadBase64 string        `json:"payloadBase64"`
	PayloadHash   string        `json:"payloadHash"`
	TypedData     typedDataJSON `json:"typedData"`
	StructHash    string        `json:"structHash"`
	Digest        string        `json:"digest"`
	Signer        string        `json:"signer"`
	Signature     sigJSON       `json:"signature"`
	Request       reportRequest `json:"request"`
}

type negativeVector struct {
	Name                 string         `json:"name"`
	Description          string         `json:"description"`
	AuthorizationRequest *authRequest   `json:"authorizationRequest,omitempty"`
	ReportRequest        *reportRequest `json:"reportRequest,omitempty"`
	// Digest is the digest a verifier rebuilds from the request, and Recovered is what plain ecrecover returns for
	// the request's signature over it. Both are omitted when the failing step is not signature recovery.
	Digest        string `json:"digest,omitempty"`
	Recovered     string `json:"recovered,omitempty"`
	ExpectedError string `json:"expectedError"`
}

type account struct {
	Role       string `json:"role"`
	AnvilIndex int    `json:"anvilIndex"`
	Address    string `json:"address"`
}

type vectorsFile struct {
	Description      string            `json:"description"`
	Generator        string            `json:"generator"`
	ChainID          uint64            `json:"chainId"`
	Vault            string            `json:"vault"`
	Accounts         []account         `json:"accounts"`
	TypeHashes       map[string]string `json:"typeHashes"`
	DomainSeparators map[string]string `json:"domainSeparators"`
	Authorizations   []authVector      `json:"authorizations"`
	Reports          []reportVector    `json:"reports"`
	Negative         []negativeVector  `json:"negative"`
	// ReportsV2 continue the reports' sequence with payload v2 (schemaVersion "2"). They are a separate list so a
	// v1-only verifier keeps passing on reports.
	ReportsV2 []reportVector `json:"reportsV2"`
	// NegativeV2 are validly signed payload v2 reports whose payload must be rejected with expectedError. Signature,
	// payload hash, and authorization all check out; only the payload rules fail.
	NegativeV2 []payloadNegative `json:"negativeV2"`
}

// payloadNegative is a fully signed report vector whose payload breaks a v2 payload rule.
type payloadNegative struct {
	reportVector
	ExpectedError string `json:"expectedError"`
}

type gen struct {
	spec     spec
	vault    common.Address
	operator *ecdsa.PrivateKey
	reporter *ecdsa.PrivateKey
}

func main() {
	specPath := flag.String("spec", "../schemas/reports/eip712.json", "EIP-712 spec file")
	out := flag.String("out", "../schemas/reports/vectors.json", "vectors file")
	check := flag.Bool("check", false, "fail if the vectors file is out of date instead of writing it")
	flag.Parse()
	if err := run(*specPath, *out, *check); err != nil {
		fmt.Fprintln(os.Stderr, "gen:", err)
		os.Exit(1)
	}
}

func run(specPath, out string, check bool) error {
	raw, err := os.ReadFile(specPath)
	if err != nil {
		return err
	}
	g := &gen{vault: common.HexToAddress(vaultHex)}
	dec := json.NewDecoder(bytes.NewReader(raw))
	if err := dec.Decode(&g.spec); err != nil {
		return fmt.Errorf("spec: %w", err)
	}
	if g.operator, err = devKey(1); err != nil {
		return err
	}
	if g.reporter, err = devKey(2); err != nil {
		return err
	}
	v, err := g.vectors()
	if err != nil {
		return err
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		return err
	}
	if check {
		cur, err := os.ReadFile(out)
		if err != nil {
			return err
		}
		if !bytes.Equal(cur, buf.Bytes()) {
			return fmt.Errorf("%s is out of date; run without -check to regenerate", out)
		}
		return nil
	}
	return os.WriteFile(out, buf.Bytes(), 0o644)
}

func devKey(i int) (*ecdsa.PrivateKey, error) {
	return crypto.HexToECDSA(anvilDevAccounts[i])
}

func addr(k *ecdsa.PrivateKey) string { return crypto.PubkeyToAddress(k.PublicKey).Hex() }

func (g *gen) types(primary string) map[string][]field {
	return map[string][]field{
		"EIP712Domain": g.spec.Types["EIP712Domain"],
		primary:        g.spec.Types[primary],
	}
}

func (g *gen) domain(primary string, chain uint64) domainJSON {
	d := g.spec.Domains[primary]
	return domainJSON{Name: d.Name, Version: d.Version, ChainID: chain, VerifyingContract: g.vault.Hex()}
}

// apitypesData converts the JSON typed data into go-ethereum's representation. Message values go through a JSON
// round trip so apitypes sees exactly the strings a browser or cast would see.
func apitypesData(td typedDataJSON) (apitypes.TypedData, error) {
	types := apitypes.Types{}
	for name, fields := range td.Types {
		for _, f := range fields {
			types[name] = append(types[name], apitypes.Type{Name: f.Name, Type: f.Type})
		}
	}
	b, err := json.Marshal(td.Message)
	if err != nil {
		return apitypes.TypedData{}, err
	}
	msg := apitypes.TypedDataMessage{}
	if err := json.Unmarshal(b, &msg); err != nil {
		return apitypes.TypedData{}, err
	}
	return apitypes.TypedData{
		Types:       types,
		PrimaryType: td.PrimaryType,
		Domain: apitypes.TypedDataDomain{
			Name:              td.Domain.Name,
			Version:           td.Domain.Version,
			ChainId:           math.NewHexOrDecimal256(int64(td.Domain.ChainID)),
			VerifyingContract: td.Domain.VerifyingContract,
		},
		Message: msg,
	}, nil
}

type hashes struct {
	domain, structHash, digest []byte
}

func hashTyped(td typedDataJSON) (hashes, error) {
	data, err := apitypesData(td)
	if err != nil {
		return hashes{}, err
	}
	ds, err := data.HashStruct("EIP712Domain", data.Domain.Map())
	if err != nil {
		return hashes{}, err
	}
	sh, err := data.HashStruct(data.PrimaryType, data.Message)
	if err != nil {
		return hashes{}, err
	}
	digest, _, err := apitypes.TypedDataAndHash(data)
	if err != nil {
		return hashes{}, err
	}
	return hashes{domain: ds, structHash: sh, digest: digest}, nil
}

func sign(digest []byte, k *ecdsa.PrivateKey) (sigJSON, []byte, error) {
	sig, err := crypto.Sign(digest, k)
	if err != nil {
		return sigJSON{}, nil, err
	}
	sig[64] += 27
	return sigToJSON(sig), sig, nil
}

func sigToJSON(sig []byte) sigJSON {
	return sigJSON{
		R:   hexutil.Encode(sig[:32]),
		S:   hexutil.Encode(sig[32:64]),
		V:   int(sig[64]),
		Hex: hexutil.Encode(sig),
	}
}

// ecrecover mirrors the EVM ecrecover precompile: it accepts v 27 or 28 and does not enforce low s. go-ethereum's
// SigToPub refuses high s, so a high-s signature is first mapped to its low-s twin (n - s, v flipped), which
// recovers the same public key.
func ecrecover(digest, sig []byte) (string, error) {
	if len(sig) != 65 || (sig[64] != 27 && sig[64] != 28) {
		return "", errors.New("v must be 27 or 28")
	}
	s := bytes.Clone(sig)
	s[64] -= 27
	n := crypto.S256().Params().N
	if sv := new(big.Int).SetBytes(s[32:64]); sv.Cmp(new(big.Int).Rsh(n, 1)) > 0 {
		copy(s[32:64], math.PaddedBigBytes(sv.Sub(n, sv), 32))
		s[64] ^= 1
	}
	pub, err := crypto.SigToPub(digest, s)
	if err != nil {
		return "", err
	}
	return crypto.PubkeyToAddress(*pub).Hex(), nil
}

func (g *gen) authTyped(chain uint64, m authMsg) typedDataJSON {
	return typedDataJSON{
		Types:       g.types("ReporterAuthorization"),
		PrimaryType: "ReporterAuthorization",
		Domain:      g.domain("ReporterAuthorization", chain),
		Message:     m,
	}
}

func (g *gen) reportTyped(chain uint64, m reportMsg) typedDataJSON {
	return typedDataJSON{
		Types:       g.types("FarmhandReport"),
		PrimaryType: "FarmhandReport",
		Domain:      g.domain("FarmhandReport", chain),
		Message:     m,
	}
}

func (g *gen) authVector(name, desc string, m authMsg, k *ecdsa.PrivateKey) (authVector, error) {
	td := g.authTyped(chainID, m)
	h, err := hashTyped(td)
	if err != nil {
		return authVector{}, err
	}
	sj, _, err := sign(h.digest, k)
	if err != nil {
		return authVector{}, err
	}
	return authVector{
		Name: name, Description: desc, TypedData: td,
		StructHash: hexutil.Encode(h.structHash), Digest: hexutil.Encode(h.digest),
		Signer: addr(k), Signature: sj,
		Request: authRequest{SchemaVersion: "1", ChainID: chainID, Authorization: m, Signature: sj.Hex},
	}, nil
}

func (g *gen) reportVector(name, desc, kind string, seq, issued uint64, payload string, k *ecdsa.PrivateKey) (reportVector, error) {
	ph := crypto.Keccak256([]byte(payload))
	m := reportMsg{
		Vault: g.vault.Hex(), GrantID: grantID, Operator: addr(g.operator), Reporter: addr(g.reporter),
		Sequence: fmt.Sprint(seq), IssuedAt: fmt.Sprint(issued), Kind: kind, PayloadHash: hexutil.Encode(ph),
	}
	td := g.reportTyped(chainID, m)
	h, err := hashTyped(td)
	if err != nil {
		return reportVector{}, err
	}
	sj, _, err := sign(h.digest, k)
	if err != nil {
		return reportVector{}, err
	}
	b64 := base64.StdEncoding.EncodeToString([]byte(payload))
	return reportVector{
		Name: name, Description: desc, Payload: payload, PayloadBase64: b64, PayloadHash: hexutil.Encode(ph),
		TypedData: td, StructHash: hexutil.Encode(h.structHash), Digest: hexutil.Encode(h.digest),
		Signer: addr(k), Signature: sj,
		Request: reportRequest{SchemaVersion: "1", ChainID: chainID, Report: m, Signature: sj.Hex, PayloadBase64: b64},
	}, nil
}

// signatureNegative records the digest a verifier rebuilds from a tampered request and what ecrecover returns for the
// request's signature over that digest.
func signatureNegative(name, desc string, td typedDataJSON, sigHex, expected string) (negativeVector, error) {
	h, err := hashTyped(td)
	if err != nil {
		return negativeVector{}, err
	}
	n := negativeVector{Name: name, Description: desc, Digest: hexutil.Encode(h.digest), ExpectedError: expected}
	sig, err := hexutil.Decode(sigHex)
	if err != nil {
		return negativeVector{}, err
	}
	if rec, err := ecrecover(h.digest, sig); err == nil {
		n.Recovered = rec
	}
	return n, nil
}

func (g *gen) vectors() (vectorsFile, error) {
	op, rep := addr(g.operator), addr(g.reporter)
	f := vectorsFile{
		Description: "Deterministic EIP-712 vectors for Frog Farm reporter authorizations and Farmhand reports. " +
			"Keys are anvil's public development accounts; never use them on a live network. Regenerate with " +
			"'cd backend && go run ../schemas/reports/gen/main.go'. Cross-check with schemas/reports/cast-check.sh.",
		Generator: "schemas/reports/gen/main.go (go-ethereum signer/core/apitypes)",
		ChainID:   chainID,
		Vault:     g.vault.Hex(),
		Accounts: []account{
			{Role: "operator", AnvilIndex: 1, Address: op},
			{Role: "reporter", AnvilIndex: 2, Address: rep},
		},
		TypeHashes:       map[string]string{},
		DomainSeparators: map[string]string{},
	}
	for name, ts := range g.spec.TypeStrings {
		f.TypeHashes[name] = hexutil.Encode(crypto.Keccak256([]byte(ts)))
	}

	// Authorizations.
	authMsg1 := authMsg{Vault: g.vault.Hex(), GrantID: grantID, Operator: op, Reporter: rep, Nonce: "1", ExpiresAt: fmt.Sprint(expiresAt)}
	a1, err := g.authVector("authorize-reporter",
		"The operator authorizes the reporter for grant 1 with nonce 1 until 2027-01-31T00:00:00Z.", authMsg1, g.operator)
	if err != nil {
		return f, err
	}
	revokeMsg := authMsg{Vault: g.vault.Hex(), GrantID: grantID, Operator: op, Reporter: common.Address{}.Hex(), Nonce: "2", ExpiresAt: "0"}
	a2, err := g.authVector("revoke-reporter",
		"The operator revokes reporting for grant 1 with nonce 2 and the zero-address reporter. expiresAt is ignored and set to 0.",
		revokeMsg, g.operator)
	if err != nil {
		return f, err
	}
	f.Authorizations = []authVector{a1, a2}
	for _, td := range []typedDataJSON{a1.TypedData, g.reportTyped(chainID, reportMsg{})} {
		data, err := apitypesData(td)
		if err != nil {
			return f, err
		}
		ds, err := data.HashStruct("EIP712Domain", data.Domain.Map())
		if err != nil {
			return f, err
		}
		f.DomainSeparators[td.PrimaryType] = hexutil.Encode(ds)
	}

	// Reports, one per kind, with strictly increasing sequences.
	route, err := hexutil.Decode("0x833589fcd6edb6e08f4c7c32d4f71b54bda02913000bb8b20000000000000000000078ee7ce2fe4908108c")
	if err != nil {
		return f, err
	}
	routeHash := hexutil.Encode(crypto.Keccak256(route))
	txHash := hexutil.Encode(crypto.Keccak256([]byte("frog-farm/report-vectors/tx-1")))
	decisionPayload := `{"schemaVersion":"1","strategy":{"name":"stock-trader","version":"1.0.0"},` +
		`"provider":{"name":"jev","model":"jev-1.14.0","answer":{"choice":"buy","confidence":0.82}},` +
		`"assetIn":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","assetOut":"0xb20000000000000000000078ee7ce2fE4908108C",` +
		`"amountIn":"25000000","minAmountOut":"13512345","routeHash":"` + routeHash + `","routeSource":"static",` +
		`"deadline":1798761720,"expiresAt":1798761660,"checks":[{"name":"snapshot-binding","ok":true},` +
		`{"name":"market-hours","ok":true},{"name":"min-confidence","ok":true},{"name":"grant-operator","ok":true},` +
		`{"name":"rate-limit","ok":true},{"name":"route-allowed","ok":true},{"name":"oracle-floor","ok":true}],` +
		`"simulation":{"ok":true,"amountOut":"13650000"},"dryRun":false}`
	executionPayload := `{"schemaVersion":"1","txHash":"` + txHash + `","decisionSequence":"1",` +
		`"simulatedAmountOut":"13650000","note":"submitted after a passing simulation"}`
	// Pretty-printed with a trailing newline: payloads are hashed as sent, never re-serialized.
	holdPayload := "{\n  \"schemaVersion\": \"1\",\n  \"strategy\": {\"name\": \"stock-trader\", \"version\": \"1.0.0\"},\n" +
		"  \"reasonCode\": \"market-hours\",\n  \"summary\": \"market closed (outside the configured session)\",\n" +
		"  \"checks\": [{\"name\": \"snapshot-binding\", \"ok\": true}, {\"name\": \"market-hours\", \"ok\": false}]\n}\n"

	r1, err := g.reportVector("report-decision", "A decision report, sequence 1.", "decision", 1, issuedAt0, decisionPayload, g.reporter)
	if err != nil {
		return f, err
	}
	r2, err := g.reportVector("report-execution-context", "An execution-context report for the decision's transaction, sequence 2.",
		"execution-context", 2, issuedAt0+30, executionPayload, g.reporter)
	if err != nil {
		return f, err
	}
	r3, err := g.reportVector("report-hold",
		"A hold report, sequence 3. The payload is pretty-printed and ends with a newline; its hash covers those bytes.",
		"hold", 3, issuedAt0+300, holdPayload, g.reporter)
	if err != nil {
		return f, err
	}
	f.Reports = []reportVector{r1, r2, r3}

	// Negative vectors. Each request must be rejected with expectedError.
	var neg []negativeVector
	add := func(n negativeVector, err error) error {
		if err != nil {
			return err
		}
		neg = append(neg, n)
		return nil
	}

	// Report replayed on another chain: the verifier rebuilds the domain with the request's chain.
	wrongChain := r1.Request
	wrongChain.ChainID = otherChainID
	n, err := signatureNegative("report-wrong-chain", "The decision report submitted for chain 84532. The rebuilt domain differs, so the signature recovers another address.",
		g.reportTyped(otherChainID, wrongChain.Report), wrongChain.Signature, "signer-mismatch")
	n.ReportRequest = &wrongChain
	if err := add(n, err); err != nil {
		return f, err
	}

	wrongGrant := r1.Request
	wrongGrant.Report.GrantID = otherGrantID
	n, err = signatureNegative("report-wrong-grant", "The decision report with grantId changed to 2.",
		g.reportTyped(chainID, wrongGrant.Report), wrongGrant.Signature, "signer-mismatch")
	n.ReportRequest = &wrongGrant
	if err := add(n, err); err != nil {
		return f, err
	}

	wrongKind := r1.Request
	wrongKind.Report.Kind = "hold"
	n, err = signatureNegative("report-wrong-kind", "The decision report relabelled as a hold.",
		g.reportTyped(chainID, wrongKind.Report), wrongKind.Signature, "signer-mismatch")
	n.ReportRequest = &wrongKind
	if err := add(n, err); err != nil {
		return f, err
	}

	altered := r1.Request
	altered.PayloadBase64 = base64.StdEncoding.EncodeToString([]byte(strings.Replace(decisionPayload, `"confidence":0.82`, `"confidence":0.92`, 1)))
	neg = append(neg, negativeVector{
		Name:          "report-altered-payload",
		Description:   "The decision report with one payload byte changed (confidence 0.82 to 0.92). The signature is valid, but keccak256 of the payload no longer equals payloadHash.",
		ReportRequest: &altered,
		ExpectedError: "payload-hash-mismatch",
	})

	byOperator, err := g.reportVector("", "", "decision", 1, issuedAt0, decisionPayload, g.operator)
	if err != nil {
		return f, err
	}
	n, err = signatureNegative("report-signed-by-operator", "The decision report signed with the operator key instead of the reporter key.",
		byOperator.TypedData, byOperator.Request.Signature, "signer-mismatch")
	n.ReportRequest = &byOperator.Request
	if err := add(n, err); err != nil {
		return f, err
	}

	highS := r1.Request
	sig, err := hexutil.Decode(r1.Signature.Hex)
	if err != nil {
		return f, err
	}
	s := new(big.Int).SetBytes(sig[32:64])
	s.Sub(crypto.S256().Params().N, s)
	hs := bytes.Clone(sig)
	copy(hs[32:64], math.PaddedBigBytes(s, 32))
	hs[64] = 55 - hs[64] // 27 <-> 28
	highS.Signature = hexutil.Encode(hs)
	n, err = signatureNegative("report-high-s", "The decision report's signature in its high-s form (s' = n - s, v flipped). Plain ecrecover still returns the reporter, but verifiers must reject it.",
		r1.TypedData, highS.Signature, "bad-signature")
	n.ReportRequest = &highS
	if err := add(n, err); err != nil {
		return f, err
	}

	vZero := r1.Request
	vz := bytes.Clone(sig)
	vz[64] -= 27
	vZero.Signature = hexutil.Encode(vz)
	neg = append(neg, negativeVector{
		Name:          "report-v-zero",
		Description:   "The decision report's signature with v encoded as 0 or 1 instead of 27 or 28.",
		ReportRequest: &vZero,
		ExpectedError: "bad-signature",
	})

	authWrongChain := a1.Request
	authWrongChain.ChainID = otherChainID
	n, err = signatureNegative("authorization-wrong-chain", "The authorization submitted for chain 84532.",
		g.authTyped(otherChainID, authWrongChain.Authorization), authWrongChain.Signature, "signer-mismatch")
	n.AuthorizationRequest = &authWrongChain
	if err := add(n, err); err != nil {
		return f, err
	}

	authWrongGrant := a1.Request
	authWrongGrant.Authorization.GrantID = otherGrantID
	n, err = signatureNegative("authorization-wrong-grant", "The grant 1 authorization rebuilt for a grant 2 report. It never verifies for another grant.",
		g.authTyped(chainID, authWrongGrant.Authorization), authWrongGrant.Signature, "signer-mismatch")
	n.AuthorizationRequest = &authWrongGrant
	if err := add(n, err); err != nil {
		return f, err
	}

	authWrongVault := a1.Request
	authWrongVault.Authorization.Vault = common.HexToAddress("0x1000000000000000000000000000000000000001").Hex()
	n, err = signatureNegative("authorization-wrong-vault", "The authorization message with another vault. The domain's verifyingContract follows the message's vault.",
		typedDataJSON{
			Types: g.types("ReporterAuthorization"), PrimaryType: "ReporterAuthorization",
			Domain:  domainJSON{Name: g.spec.Domains["ReporterAuthorization"].Name, Version: g.spec.Domains["ReporterAuthorization"].Version, ChainID: chainID, VerifyingContract: authWrongVault.Authorization.Vault},
			Message: authWrongVault.Authorization,
		}, authWrongVault.Signature, "signer-mismatch")
	n.AuthorizationRequest = &authWrongVault
	if err := add(n, err); err != nil {
		return f, err
	}

	authByReporter, err := g.authVector("", "", authMsg1, g.reporter)
	if err != nil {
		return f, err
	}
	n, err = signatureNegative("authorization-signed-by-reporter", "The authorization signed by the reporter instead of the operator.",
		authByReporter.TypedData, authByReporter.Request.Signature, "signer-mismatch")
	n.AuthorizationRequest = &authByReporter.Request
	if err := add(n, err); err != nil {
		return f, err
	}

	// Binding failures: both signatures verify, but the authorization does not cover the report.
	late, err := g.reportVector("", "", "decision", 4, expiresAt+1, decisionPayload, g.reporter)
	if err != nil {
		return f, err
	}
	neg = append(neg, negativeVector{
		Name:                 "report-after-authorization-expiry",
		Description:          "A validly signed report whose issuedAt is one second after the authorization's expiresAt.",
		AuthorizationRequest: &a1.Request,
		ReportRequest:        &late.Request,
		ExpectedError:        "authorization-expired",
	})
	neg = append(neg, negativeVector{
		Name:                 "report-after-revocation",
		Description:          "The decision report checked against the highest-nonce authorization, which is the revocation. The zero address never authorizes a reporter.",
		AuthorizationRequest: &a2.Request,
		ReportRequest:        &r1.Request,
		ExpectedError:        "reporter-not-authorized",
	})
	f.Negative = neg

	if err := g.v2Vectors(&f, routeHash, txHash); err != nil {
		return f, err
	}
	return f, nil
}

// v2Vectors adds the payload v2 reports, sequences 4 to 7 after the v1 reports, and the v2 payload negatives.
func (g *gen) v2Vectors(f *vectorsFile, routeHash, txHash string) error {
	settingsHash := hexutil.Encode(crypto.Keccak256([]byte("frog-farm/report-vectors/settings-1")))
	fingerprint := hexutil.Encode(crypto.Keccak256([]byte("frog-farm/report-vectors/fills-3")))
	txHash2 := hexutil.Encode(crypto.Keccak256([]byte("frog-farm/report-vectors/tx-2")))
	const (
		usdc  = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
		asset = "0xb20000000000000000000078ee7ce2fE4908108C"
	)
	td := `"strategy":{"name":"trench-digger","version":"2.0.0","rulebook":"trench-digger-2.0.0"},` +
		`"provider":{"name":"rules"},"settingsHash":"` + settingsHash + `"`
	position := `"position":{"asset":"` + asset + `","fills":"3","fingerprint":"` + fingerprint + `"}`
	t := func(off int) string { return fmt.Sprint(issuedAt0 + off) }

	decisionV2 := `{"schemaVersion":"2",` + td + `,` +
		`"assetIn":"` + usdc + `","assetOut":"` + asset + `","amountIn":"50000000","minAmountOut":"27024690",` +
		`"routeHash":"` + routeHash + `","routeSource":"static","quotedAmountOut":"27300000",` +
		`"deadline":` + t(720) + `,"expiresAt":` + t(660) + `,` +
		`"checks":[{"name":"grant-operator","ok":true},{"name":"rate-limit","ok":true},{"name":"oracle-floor","ok":true}],` +
		`"simulation":{"ok":true,"amountOut":"27298000"},"dryRun":false,"state":"buying",` +
		`"reasons":[{"code":"dip-24h","fields":[{"key":"amount","kind":"amount","value":"50000000","decimals":6,"symbol":"USDC"},` +
		`{"key":"asset","kind":"symbol","value":"WBTC"},{"key":"drop","kind":"bps","value":"-410"}]}],` +
		`"watch":[{"code":"watch-take-profit","fields":[{"key":"value","kind":"price-e8","value":"16500000000"}]}],` +
		position + `,"checkedAt":"` + t(595) + `","nextCheckAt":"` + t(895) + `"}`
	executionV2 := `{"schemaVersion":"2","txHash":"` + txHash2 + `","decisionSequence":"4",` +
		`"simulatedAmountOut":"27298000","quotedAmountOut":"27300000","settingsHash":"` + settingsHash + `"}`
	holdV2 := `{"schemaVersion":"2",` + td + `,"dryRun":false,"state":"waiting","reasonCode":"take-profit-waiting",` +
		`"reasons":[{"code":"take-profit-waiting","fields":[{"key":"upNowPct","kind":"bps","value":"348"},` +
		`{"key":"asset","kind":"symbol","value":"WBTC"},{"key":"share","kind":"bps","value":"5000"},` +
		`{"key":"targetPct","kind":"bps","value":"1000"}]},` +
		`{"code":"no-dip","fields":[{"key":"need","kind":"bps","value":"300"},{"key":"asset","kind":"symbol","value":"WBTC"},` +
		`{"key":"depth","kind":"bps","value":"110"}]}],` +
		`"watch":[{"code":"watch-dip","fields":[{"key":"price","kind":"price-e8","value":"9029000000000"},` +
		`{"key":"amount","kind":"amount","value":"50000000","decimals":6,"symbol":"USDC"}]},` +
		`{"code":"watch-take-profit","fields":[{"key":"value","kind":"price-e8","value":"16500000000"}]},` +
		`{"code":"watch-news","fields":[{"key":"event","kind":"name","value":"us-cpi"},{"key":"at","kind":"time","value":"` + t(86400) + `"}]}],` +
		position + `,"checkedAt":"` + t(895) + `","nextCheckAt":"` + t(1195) + `",` +
		`"coalesce":{"count":"1","sinceAt":"` + t(895) + `"},"checks":[{"name":"price-fresh","ok":true}]}`
	// A bring-your-own agent: provider external, no settingsHash or rulebook, a standard BYO code and x- codes.
	externalV2 := `{"schemaVersion":"2","strategy":{"name":"my-dip-agent","version":"0.1.0"},"provider":{"name":"external"},` +
		`"dryRun":false,"state":"waiting","reasonCode":"byo-waiting-signal",` +
		`"reasons":[{"code":"byo-waiting-signal","fields":[{"key":"asset","kind":"symbol","value":"WBTC"}]},` +
		`{"code":"x-rsi-high","fields":[{"key":"rsi","kind":"bps","value":"7100"},{"key":"window","kind":"seconds","value":"86400"}]}],` +
		`"watch":[{"code":"x-rsi-below","fields":[{"key":"rsi","kind":"bps","value":"3000"}]}],` +
		`"checkedAt":"` + t(1195) + `","nextCheckAt":"` + t(2995) + `","coalesce":{"count":"1","sinceAt":"` + t(1195) + `"},"checks":[]}`

	reports := []struct {
		name, desc, kind string
		off              int
		payload          string
	}{
		{"report-v2-decision", "A decision.v2 report, sequence 4: a Trench Digger dip buy with provider rules, settingsHash, typed reasons, a watch line, and its position.", "decision", 600, decisionV2},
		{"report-v2-execution-context", "An execution-context.v2 report for the v2 decision's transaction, sequence 5, with settingsHash and without note.", "execution-context", 630, executionV2},
		{"report-v2-hold", "A hold.v2 report, sequence 6: Trench Digger waiting to take profit, with three watch lines and coalesce.", "hold", 900, holdV2},
		{"report-v2-hold-external", "A hold.v2 report from a bring-your-own agent, sequence 7: provider external, no settingsHash, a catalog BYO code and x- custom codes.", "hold", 1200, externalV2},
	}
	for i, r := range reports {
		v, err := g.reportVector(r.name, r.desc, r.kind, uint64(4+i), uint64(issuedAt0+r.off), r.payload, g.reporter)
		if err != nil {
			return err
		}
		f.ReportsV2 = append(f.ReportsV2, v)
	}

	// Negatives: each is holdV2 or externalV2 with one rule broken, signed with sequence 8.
	negatives := []struct {
		name, desc, payload string
	}{
		{"report-v2-custom-code-from-rules", "A hold.v2 with provider rules whose reason uses the x- custom code x-rsi-high. x- codes are allowed only for provider external.",
			strings.Replace(holdV2, `"code":"no-dip"`, `"code":"x-rsi-high"`, 1)},
		{"report-v2-custom-reason-code-from-rules", "A hold.v2 with provider rules whose decisive reasonCode and reasons[0].code are the x- code x-dip-wait.",
			strings.ReplaceAll(holdV2, `"take-profit-waiting"`, `"x-dip-wait"`)},
		{"report-v2-code-not-in-catalog", "A hold.v2 with provider rules whose second reason, dip-wait, has no catalog entry. Schema-valid; ingest checks the catalog.",
			strings.Replace(holdV2, `"code":"no-dip"`, `"code":"dip-wait"`, 1)},
		{"report-v2-code-of-other-strategy", "A Trench Digger hold.v2 naming in-cash, a Weathervane catalog code. Codes are looked up in strategies[strategy.name], then shared.",
			strings.Replace(holdV2, `"code":"no-dip"`, `"code":"in-cash"`, 1)},
		{"report-v2-external-uncatalogued-code", "A bring-your-own hold.v2 with a standard (non x-) code, rsi-high, that has no catalog entry. External agents must use x- for custom codes.",
			strings.Replace(externalV2, `"code":"x-rsi-high"`, `"code":"rsi-high"`, 1)},
		{"report-v2-reason-code-mismatch", "A hold.v2 whose reasonCode, no-dip, differs from reasons[0].code, take-profit-waiting.",
			strings.Replace(holdV2, `"reasonCode":"take-profit-waiting"`, `"reasonCode":"no-dip"`, 1)},
		{"report-v2-duplicate-field-key", "A hold.v2 whose first reason has the field key asset twice.",
			strings.Replace(holdV2, `{"key":"share","kind":"bps","value":"5000"}`, `{"key":"asset","kind":"bps","value":"5000"}`, 1)},
		{"report-v2-rules-without-settings-hash", "A hold.v2 with provider rules and no settingsHash. Only provider external may omit it.",
			strings.Replace(holdV2, `,"settingsHash":"`+settingsHash+`"`, ``, 1)},
	}
	for _, n := range negatives {
		if n.payload == holdV2 || n.payload == externalV2 {
			return fmt.Errorf("%s: the replacement did not apply", n.name)
		}
		v, err := g.reportVector(n.name, n.desc, "hold", 8, uint64(issuedAt0+1500), n.payload, g.reporter)
		if err != nil {
			return err
		}
		f.NegativeV2 = append(f.NegativeV2, payloadNegative{reportVector: v, ExpectedError: "payload-invalid"})
	}
	return nil
}
