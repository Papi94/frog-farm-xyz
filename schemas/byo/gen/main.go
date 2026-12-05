// Command gen writes schemas/byo/vectors.json, the shared test vectors for bring-your-own agent pairing bundles,
// proposal requests, the 4-word fingerprint, and the proposal stateHash, and schemas/byo/adapter-vectors.json, the
// same kind of vectors for adapter.enable proposals (agent-built adapters).
//
// It deliberately does not use backend/internal/byo. EIP-712 hashing goes through go-ethereum's signer/core/apitypes
// with the types read from eip712-byo.json, the stateHash preimage through go-ethereum's accounts/abi, and the
// fingerprint words come from wordlist.json, so the vectors are an independent check of that package.
// schemas/byo/cast-check.sh cross-checks the hashes and signatures with Foundry's cast.
//
// Run it from backend/, whose go.mod provides go-ethereum:
//
//	go run ../schemas/byo/gen/main.go          # rewrite ../schemas/byo/vectors.json and adapter-vectors.json
//	go run ../schemas/byo/gen/main.go -check   # fail if either file is out of date
//
// The signing keys are anvil's public development accounts 1 (operator), 2 (reporter) and 3 (stranger), derived from
// anvil's published test mnemonic. They protect nothing and must never hold funds on a live network.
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

	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/common/math"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/ethereum/go-ethereum/signer/core/apitypes"
)

// Anvil development accounts 1 to 3 (mnemonic "test test test test test test test test test test test junk",
// path m/44'/60'/0'/0/i). Public test values only.
var anvilDevAccounts = map[int]string{
	1: "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
	2: "5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
	3: "7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
}

// The vault is Hedera testnet demo vault 1. Token, feed and adapter addresses are low-entropy placeholders shaped like
// the 296 demo ones (tUSDC 0x600d…, tWBTC 0x9a65…), as in schemas/examples/byo: gitleaks' generic-api-key rule flags
// high-entropy values under token* keys, also inside decoded base64, and the scanner config stays untouched.
const (
	chainID      = 296
	otherChainID = 84532
	vaultHex     = "0xc27ee903d5dba3bb844a3aa15f303231ed9a1272"
	adapterHex   = "0x0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a"
	tUSDCHex     = "0x600d000000000000000000000000000000000001"
	tWBTCHex     = "0x9a65000000000000000000000000000000000002"
	usdcFeedHex  = "0xfeed000000000000000000000000000000000001"
	btcFeedHex   = "0xfeed000000000000000000000000000000000002"
	appBaseURL   = "https://frogfarm.xyz"
	issuedAt     = 1796400000 // 2026-12-04T16:00:00Z
	day          = 24 * 3600
	grantSeven   = "7"
	basedOnBlock = "43920628"
	zeroHash     = "0x0000000000000000000000000000000000000000000000000000000000000000"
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

// Wire forms, in the member order of pairing-bundle.v1 and proposal-request.v1.
type pairingMsg struct {
	Vault               string `json:"vault"`
	Operator            string `json:"operator"`
	Reporter            string `json:"reporter"`
	IssuedAt            string `json:"issuedAt"`
	ExpiresAt           string `json:"expiresAt"`
	InitialProposalHash string `json:"initialProposalHash"`
	PlaybookHash        string `json:"playbookHash"`
}

type pairingBundle struct {
	SchemaVersion         string     `json:"schemaVersion"`
	ChainID               uint64     `json:"chainId"`
	Pairing               pairingMsg `json:"pairing"`
	OperatorSignature     string     `json:"operatorSignature"`
	ReporterSignature     string     `json:"reporterSignature"`
	InitialProposalBase64 string     `json:"initialProposalBase64,omitempty"`
}

type proposalMsg struct {
	Vault        string `json:"vault"`
	Operator     string `json:"operator"`
	Proposer     string `json:"proposer"`
	Nonce        string `json:"nonce"`
	IssuedAt     string `json:"issuedAt"`
	ExpiresAt    string `json:"expiresAt"`
	Kind         string `json:"kind"`
	PayloadHash  string `json:"payloadHash"`
	PlaybookHash string `json:"playbookHash"`
	BasedOnBlock string `json:"basedOnBlock"`
	StateHash    string `json:"stateHash"`
}

type authMsg struct {
	Vault     string `json:"vault"`
	GrantID   string `json:"grantId"`
	Operator  string `json:"operator"`
	Reporter  string `json:"reporter"`
	Nonce     string `json:"nonce"`
	ExpiresAt string `json:"expiresAt"`
}

type authRequest struct {
	SchemaVersion string  `json:"schemaVersion"`
	ChainID       uint64  `json:"chainId"`
	Authorization authMsg `json:"authorization"`
	Signature     string  `json:"signature"`
}

type proposalRequest struct {
	SchemaVersion string       `json:"schemaVersion"`
	ChainID       uint64       `json:"chainId"`
	Proposal      proposalMsg  `json:"proposal"`
	PayloadBase64 string       `json:"payloadBase64"`
	Signature     string       `json:"signature"`
	Authorization *authRequest `json:"authorization,omitempty"`
}

// State read from the vault at basedOnBlock, as in schemas/byo/README.md "stateHash".
type grantState struct {
	GrantID                string `json:"grantId"`
	Operator               string `json:"operator"`
	Adapter                string `json:"adapter"`
	TokenIn                string `json:"tokenIn"`
	TokenOut               string `json:"tokenOut"`
	MaxAmountPerTrade      string `json:"maxAmountPerTrade"`
	TotalBudget            string `json:"totalBudget"`
	Spent                  string `json:"spent"`
	Expiry                 string `json:"expiry"`
	Revoked                bool   `json:"revoked"`
	MaxExecutionsPerWindow uint32 `json:"maxExecutionsPerWindow"`
	WindowSeconds          uint32 `json:"windowSeconds"`
	WindowStart            string `json:"windowStart"`
	ExecutionsInWindow     uint32 `json:"executionsInWindow"`
}

type tokenState struct {
	Token               string `json:"token"`
	Allowed             bool   `json:"allowed"`
	OracleCheckDisabled bool   `json:"oracleCheckDisabled"`
	Feed                string `json:"feed"`
	MaxSpreadBps        uint16 `json:"maxSpreadBps"`
	MaxStaleness        uint32 `json:"maxStaleness"`
}

type adapterState struct {
	Adapter string `json:"adapter"`
	Enabled bool   `json:"enabled"`
}

type stateJSON struct {
	BasedOnBlock string         `json:"basedOnBlock"`
	Grants       []grantState   `json:"grants"`
	Tokens       []tokenState   `json:"tokens"`
	Adapters     []adapterState `json:"adapters"`
	Preimage     string         `json:"preimage"`
	StateHash    string         `json:"stateHash"`
}

type fingerprintJSON struct {
	ChainID        uint64   `json:"chainId"`
	Vault          string   `json:"vault"`
	Operator       string   `json:"operator"`
	Reporter       string   `json:"reporter"`
	Packed         string   `json:"packed"`
	Hash           string   `json:"hash"`
	Indexes        []int    `json:"indexes"`
	Words          []string `json:"words"`
	OperatorSuffix string   `json:"operatorSuffix"`
	Display        string   `json:"display"`
}

// vector is one case's content. Positive cases fill the hashes, signatures, bundle and link; negative cases fill the
// bundle or request and expectedError, plus the digest a verifier rebuilds and what plain ecrecover returns for it
// when the failing step is signature recovery.
type vector struct {
	ChainID             uint64           `json:"chainId,omitempty"`
	TypeHash            string           `json:"typeHash,omitempty"`
	DomainSeparator     string           `json:"domainSeparator,omitempty"`
	TypedData           *typedDataJSON   `json:"typedData,omitempty"`
	StructHash          string           `json:"structHash,omitempty"`
	Digest              string           `json:"digest,omitempty"`
	OperatorSignature   *sigJSON         `json:"operatorSignature,omitempty"`
	ReporterSignature   *sigJSON         `json:"reporterSignature,omitempty"`
	Signer              string           `json:"signer,omitempty"`
	Signature           *sigJSON         `json:"signature,omitempty"`
	Payload             string           `json:"payload,omitempty"`
	PayloadBase64       string           `json:"payloadBase64,omitempty"`
	PayloadHash         string           `json:"payloadHash,omitempty"`
	State               *stateJSON       `json:"state,omitempty"`
	Bundle              any              `json:"bundle,omitempty"`
	BundleJSON          string           `json:"bundleJSON,omitempty"`
	Link                string           `json:"link,omitempty"`
	Fingerprint         *fingerprintJSON `json:"fingerprint,omitempty"`
	AuthorizationDigest string           `json:"authorizationDigest,omitempty"`
	Recovered           string           `json:"recovered,omitempty"`
	ExpectedError       string           `json:"expectedError,omitempty"`
}

type testCase struct {
	Name        string  `json:"name"`
	Description string  `json:"description"`
	Vector      *vector `json:"vector"`
}

type account struct {
	Role       string `json:"role"`
	AnvilIndex int    `json:"anvilIndex"`
	Address    string `json:"address"`
}

type vectorsFile struct {
	SchemaVersion    string            `json:"schemaVersion"`
	Status           string            `json:"status"`
	Description      string            `json:"description"`
	Generator        string            `json:"generator"`
	ChainID          uint64            `json:"chainId"`
	Vault            string            `json:"vault"`
	AppBaseURL       string            `json:"appBaseUrl"`
	Accounts         []account         `json:"accounts"`
	TypeHashes       map[string]string `json:"typeHashes"`
	DomainSeparators map[string]string `json:"domainSeparators"`
	Cases            []testCase        `json:"cases"`
}

type gen struct {
	spec     spec
	reports  spec
	words    []string
	operator *ecdsa.PrivateKey
	reporter *ecdsa.PrivateKey
	stranger *ecdsa.PrivateKey
}

func main() {
	dir := flag.String("dir", "../schemas", "schemas directory")
	check := flag.Bool("check", false, "fail if the vectors file is out of date instead of writing it")
	flag.Parse()
	if err := run(*dir, *check); err != nil {
		fmt.Fprintln(os.Stderr, "gen:", err)
		os.Exit(1)
	}
}

func readJSON(path string, v any) error {
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	if err := dec.Decode(v); err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	return nil
}

func run(dir string, check bool) error {
	g := &gen{}
	if err := readJSON(dir+"/byo/eip712-byo.json", &g.spec); err != nil {
		return err
	}
	if err := readJSON(dir+"/reports/eip712.json", &g.reports); err != nil {
		return err
	}
	var wl struct {
		Words []string `json:"words"`
	}
	if err := readJSON(dir+"/byo/wordlist.json", &wl); err != nil {
		return err
	}
	if len(wl.Words) != 256 {
		return fmt.Errorf("wordlist has %d words, want 256", len(wl.Words))
	}
	g.words = wl.Words
	var err error
	if g.operator, err = crypto.HexToECDSA(anvilDevAccounts[1]); err != nil {
		return err
	}
	if g.reporter, err = crypto.HexToECDSA(anvilDevAccounts[2]); err != nil {
		return err
	}
	if g.stranger, err = crypto.HexToECDSA(anvilDevAccounts[3]); err != nil {
		return err
	}
	v, err := g.vectors()
	if err != nil {
		return err
	}
	if err := write(dir+"/byo/vectors.json", v, check); err != nil {
		return err
	}
	av, err := g.adapterVectors()
	if err != nil {
		return err
	}
	if err := write(dir+"/byo/adapter-vectors.json", av, check); err != nil {
		return err
	}
	cg, err := g.customGrantVectors()
	if err != nil {
		return err
	}
	return write(dir+"/byo/custom-grant-vectors.json", cg, check)
}

func write(out string, v any, check bool) error {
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

func addr(k *ecdsa.PrivateKey) string {
	return strings.ToLower(crypto.PubkeyToAddress(k.PublicKey).Hex())
}

func u(v uint64) string { return fmt.Sprint(v) }

// Payloads, byte for byte. The initial grant has the shape of the Careful preset in the BYO walkthrough: tUSDC to
// tWBTC through OracleSwapAdapter, 10 tUSDC per trade, 30 tUSDC in total, 2 trades per 6 h, for 3 days.
var (
	routeHash = hexutil.Encode(crypto.Keccak256(common.FromHex(tUSDCHex), common.FromHex(tWBTCHex)))

	grantPayload = `{"schemaVersion":"1","kind":"permit.grant","grant":{"adapter":"` + adapterHex + `","tokenIn":"` + tUSDCHex +
		`","tokenOut":"` + tWBTCHex + `","maxAmountPerTrade":"10000000","totalBudget":"30000000","expiry":"` + u(issuedAt+3*day) +
		`","maxExecutionsPerWindow":2,"windowSeconds":21600,"routeHashes":["` + routeHash + `"]}}`

	changePayload = `{"schemaVersion":"1","kind":"permit.change","replaceGrantIds":["` + grantSeven + `"],"grant":{"adapter":"` + adapterHex +
		`","tokenIn":"` + tUSDCHex + `","tokenOut":"` + tWBTCHex + `","maxAmountPerTrade":"8000000","totalBudget":"20000000","expiry":"` +
		u(issuedAt+3*day) + `","maxExecutionsPerWindow":2,"windowSeconds":21600,"routeHashes":["` + routeHash + `"]}}`

	revokePayload = `{"schemaVersion":"1","kind":"permit.revoke","grantIds":["` + grantSeven +
		`"],"reason":{"code":"byo-goal-reached","fields":[{"key":"asset","kind":"symbol","value":"tWBTC"}]}}`
)

func (g *gen) types(s spec, primary string) map[string][]field {
	return map[string][]field{"EIP712Domain": s.Types["EIP712Domain"], primary: s.Types[primary]}
}

func (g *gen) typed(s spec, primary string, chain uint64, msg any) typedDataJSON {
	d := s.Domains[primary]
	return typedDataJSON{
		Types:       g.types(s, primary),
		PrimaryType: primary,
		Domain:      domainJSON{Name: d.Name, Version: d.Version, ChainID: chain, VerifyingContract: vaultHex},
		Message:     msg,
	}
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

type hashes struct{ domain, structHash, digest []byte }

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

func sign(digest []byte, k *ecdsa.PrivateKey) (*sigJSON, error) {
	sig, err := crypto.Sign(digest, k)
	if err != nil {
		return nil, err
	}
	sig[64] += 27
	return sigToJSON(sig), nil
}

func sigToJSON(sig []byte) *sigJSON {
	return &sigJSON{R: hexutil.Encode(sig[:32]), S: hexutil.Encode(sig[32:64]), V: int(sig[64]), Hex: hexutil.Encode(sig)}
}

// highS returns the high-s twin of a low-s signature: s' = n - s and v flipped. Plain ecrecover accepts it and
// recovers the same signer; every Frog Farm verifier rejects it.
func highS(sig *sigJSON) *sigJSON {
	b := common.FromHex(sig.Hex)
	n := crypto.S256().Params().N
	s := new(big.Int).SetBytes(b[32:64])
	copy(b[32:64], math.PaddedBigBytes(new(big.Int).Sub(n, s), 32))
	b[64] = 27 + 28 - b[64]
	return sigToJSON(b)
}

// ecrecover mirrors the EVM precompile: v 27 or 28, high s accepted (mapped to its low-s twin first).
func ecrecover(digest []byte, sigHex string) (string, error) {
	s := common.FromHex(sigHex)
	if len(s) != 65 || (s[64] != 27 && s[64] != 28) {
		return "", errors.New("v must be 27 or 28")
	}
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
	return strings.ToLower(crypto.PubkeyToAddress(*pub).Hex()), nil
}

func compactJSON(v any) (string, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return "", err
	}
	return strings.TrimSuffix(buf.String(), "\n"), nil
}

func link(path, bundleJSON string) string {
	return appBaseURL + path + "#" + base64.RawURLEncoding.EncodeToString([]byte(bundleJSON))
}

func (g *gen) fingerprint(chain uint64, vault, operator, reporter string) *fingerprintJSON {
	packed := append(math.U256Bytes(new(big.Int).SetUint64(chain)), common.FromHex(vault)...)
	packed = append(packed, common.FromHex(operator)...)
	packed = append(packed, common.FromHex(reporter)...)
	h := crypto.Keccak256(packed)
	f := &fingerprintJSON{ChainID: chain, Vault: vault, Operator: operator, Reporter: reporter,
		Packed: hexutil.Encode(packed), Hash: hexutil.Encode(h), OperatorSuffix: operator[len(operator)-6:]}
	for i := 0; i < 4; i++ {
		f.Indexes = append(f.Indexes, int(h[i]))
		f.Words = append(f.Words, g.words[h[i]])
	}
	f.Display = strings.Join(f.Words, " ") + " · " + f.OperatorSuffix
	return f
}

// pairing builds and signs a pairing bundle. sigChain is the chain the keys sign for; the bundle says chainID.
func (g *gen) pairing(op, rep *ecdsa.PrivateKey, initial string, playbook string, sigChain uint64) (pairingMsg, *pairingBundle, hashes, *sigJSON, *sigJSON, error) {
	m := pairingMsg{
		Vault: vaultHex, Operator: addr(op), Reporter: addr(rep), IssuedAt: u(issuedAt), ExpiresAt: u(issuedAt + day),
		InitialProposalHash: zeroHash, PlaybookHash: playbook,
	}
	if initial != "" {
		m.InitialProposalHash = hexutil.Encode(crypto.Keccak256([]byte(initial)))
	}
	h, err := hashTyped(g.typed(g.spec, "AgentPairing", sigChain, m))
	if err != nil {
		return m, nil, h, nil, nil, err
	}
	opSig, err := sign(h.digest, op)
	if err != nil {
		return m, nil, h, nil, nil, err
	}
	rs, err := sign(h.digest, rep)
	if err != nil {
		return m, nil, h, nil, nil, err
	}
	b := &pairingBundle{SchemaVersion: "1", ChainID: chainID, Pairing: m, OperatorSignature: opSig.Hex, ReporterSignature: rs.Hex}
	if initial != "" {
		b.InitialProposalBase64 = base64.StdEncoding.EncodeToString([]byte(initial))
	}
	return m, b, h, opSig, rs, nil
}

func (g *gen) positivePairing(initial string) (*vector, error) {
	m, b, h, opSig, rs, err := g.pairing(g.operator, g.reporter, initial, zeroHash, chainID)
	if err != nil {
		return nil, err
	}
	bj, err := compactJSON(b)
	if err != nil {
		return nil, err
	}
	td := g.typed(g.spec, "AgentPairing", chainID, m)
	v := &vector{
		ChainID: chainID, TypedData: &td, StructHash: hexutil.Encode(h.structHash), Digest: hexutil.Encode(h.digest),
		OperatorSignature: opSig, ReporterSignature: rs, PayloadHash: m.InitialProposalHash,
		Bundle: b, BundleJSON: bj, Link: link("/agents/pair/", bj),
		Fingerprint: g.fingerprint(chainID, m.Vault, m.Operator, m.Reporter),
	}
	if initial != "" {
		v.Payload, v.PayloadBase64 = initial, b.InitialProposalBase64
	}
	return v, nil
}

// negativePairing records a bundle a verifier must reject. When the failure is signature recovery, it also records
// the digest the verifier rebuilds from the bundle and what plain ecrecover returns for the operator signature.
func (g *gen) negativePairing(b *pairingBundle, expected string, withRecovery bool) (*vector, error) {
	bj, err := compactJSON(b)
	if err != nil {
		return nil, err
	}
	v := &vector{Bundle: b, BundleJSON: bj, ExpectedError: expected}
	if withRecovery {
		h, err := hashTyped(g.typed(g.spec, "AgentPairing", b.ChainID, b.Pairing))
		if err != nil {
			return nil, err
		}
		v.Digest = hexutil.Encode(h.digest)
		if v.Recovered, err = ecrecover(h.digest, b.OperatorSignature); err != nil {
			return nil, err
		}
	}
	return v, nil
}

// State of grant 7 (the live BYO grant the change and revoke act on), its tokens, and the adapter at basedOnBlock.
func grantSevenState() grantState {
	return grantState{
		GrantID: grantSeven, Operator: "", Adapter: adapterHex, TokenIn: tUSDCHex, TokenOut: tWBTCHex,
		MaxAmountPerTrade: "10000000", TotalBudget: "30000000", Spent: "10000000", Expiry: u(issuedAt + 3*day),
		Revoked: false, MaxExecutionsPerWindow: 2, WindowSeconds: 21600, WindowStart: u(issuedAt - 3600), ExecutionsInWindow: 1,
	}
}

func tokenStates() []tokenState {
	return []tokenState{
		{Token: tUSDCHex, Allowed: true, Feed: usdcFeedHex, MaxSpreadBps: 100, MaxStaleness: 90000},
		{Token: tWBTCHex, Allowed: true, Feed: btcFeedHex, MaxSpreadBps: 100, MaxStaleness: 90000},
	}
}

func mustType(t string) abi.Type {
	ty, err := abi.NewType(t, "", nil)
	if err != nil {
		panic(err)
	}
	return ty
}

func bigOf(s string) *big.Int {
	v, ok := new(big.Int).SetString(s, 10)
	if !ok {
		panic("bad integer " + s)
	}
	return v
}

// stateHash encodes the preimage with go-ethereum's ABI packer, one static tuple after another.
func stateHash(grants []grantState, tokens []tokenState, adapters []adapterState) (*stateJSON, error) {
	args := func(types ...string) abi.Arguments {
		var a abi.Arguments
		for _, t := range types {
			a = append(a, abi.Argument{Type: mustType(t)})
		}
		return a
	}
	tag := crypto.Keccak256Hash([]byte("frogfarm.byo.state.v1"))
	head, err := args("bytes32", "uint256", "uint256", "uint256").Pack(tag,
		big.NewInt(int64(len(grants))), big.NewInt(int64(len(tokens))), big.NewInt(int64(len(adapters))))
	if err != nil {
		return nil, err
	}
	pre := head
	ga := args("uint256", "address", "address", "address", "address", "uint256", "uint256", "uint256", "uint64", "bool",
		"uint32", "uint32", "uint64", "uint32")
	for _, s := range grants {
		b, err := ga.Pack(bigOf(s.GrantID), common.HexToAddress(s.Operator), common.HexToAddress(s.Adapter),
			common.HexToAddress(s.TokenIn), common.HexToAddress(s.TokenOut), bigOf(s.MaxAmountPerTrade),
			bigOf(s.TotalBudget), bigOf(s.Spent), bigOf(s.Expiry).Uint64(), s.Revoked, s.MaxExecutionsPerWindow,
			s.WindowSeconds, bigOf(s.WindowStart).Uint64(), s.ExecutionsInWindow)
		if err != nil {
			return nil, err
		}
		pre = append(pre, b...)
	}
	ta := args("address", "bool", "bool", "address", "uint16", "uint32")
	for _, t := range tokens {
		b, err := ta.Pack(common.HexToAddress(t.Token), t.Allowed, t.OracleCheckDisabled, common.HexToAddress(t.Feed),
			t.MaxSpreadBps, t.MaxStaleness)
		if err != nil {
			return nil, err
		}
		pre = append(pre, b...)
	}
	aa := args("address", "bool")
	for _, a := range adapters {
		b, err := aa.Pack(common.HexToAddress(a.Adapter), a.Enabled)
		if err != nil {
			return nil, err
		}
		pre = append(pre, b...)
	}
	if grants == nil {
		grants = []grantState{}
	}
	if tokens == nil {
		tokens = []tokenState{}
	}
	if adapters == nil {
		adapters = []adapterState{}
	}
	return &stateJSON{BasedOnBlock: basedOnBlock, Grants: grants, Tokens: tokens, Adapters: adapters,
		Preimage: hexutil.Encode(pre), StateHash: hexutil.Encode(crypto.Keccak256(pre))}, nil
}

func (g *gen) states() (grant, change, revoke *stateJSON, err error) {
	gs := grantSevenState()
	gs.Operator = addr(g.operator)
	adapters := []adapterState{{Adapter: adapterHex, Enabled: true}}
	if grant, err = stateHash(nil, tokenStates(), adapters); err != nil {
		return
	}
	if change, err = stateHash([]grantState{gs}, tokenStates(), adapters); err != nil {
		return
	}
	revoke, err = stateHash([]grantState{gs}, nil, nil)
	return
}

func (g *gen) authorization() (*authRequest, string, error) {
	m := authMsg{Vault: vaultHex, GrantID: grantSeven, Operator: addr(g.operator), Reporter: addr(g.reporter),
		Nonce: "1", ExpiresAt: u(issuedAt + 3*day)}
	h, err := hashTyped(g.typed(g.reports, "ReporterAuthorization", chainID, m))
	if err != nil {
		return nil, "", err
	}
	s, err := sign(h.digest, g.operator)
	if err != nil {
		return nil, "", err
	}
	return &authRequest{SchemaVersion: "1", ChainID: chainID, Authorization: m, Signature: s.Hex}, hexutil.Encode(h.digest), nil
}

type proposalSpec struct {
	signer    *ecdsa.PrivateKey
	nonce     uint64
	kind      string
	payload   string
	expiresIn uint64
	state     *stateJSON
	auth      *authRequest
}

func (g *gen) proposal(p proposalSpec) (*vector, *proposalRequest, error) {
	m := proposalMsg{
		Vault: vaultHex, Operator: addr(g.operator), Proposer: addr(p.signer), Nonce: u(p.nonce), IssuedAt: u(issuedAt),
		ExpiresAt: u(issuedAt + p.expiresIn), Kind: p.kind, PayloadHash: hexutil.Encode(crypto.Keccak256([]byte(p.payload))),
		PlaybookHash: zeroHash, BasedOnBlock: p.state.BasedOnBlock, StateHash: p.state.StateHash,
	}
	td := g.typed(g.spec, "AgentProposal", chainID, m)
	h, err := hashTyped(td)
	if err != nil {
		return nil, nil, err
	}
	s, err := sign(h.digest, p.signer)
	if err != nil {
		return nil, nil, err
	}
	req := &proposalRequest{SchemaVersion: "1", ChainID: chainID, Proposal: m,
		PayloadBase64: base64.StdEncoding.EncodeToString([]byte(p.payload)), Signature: s.Hex, Authorization: p.auth}
	rj, err := compactJSON(req)
	if err != nil {
		return nil, nil, err
	}
	return &vector{
		ChainID: chainID, TypedData: &td, StructHash: hexutil.Encode(h.structHash), Digest: hexutil.Encode(h.digest),
		Signer: addr(p.signer), Signature: s, Payload: p.payload, PayloadBase64: req.PayloadBase64, PayloadHash: m.PayloadHash,
		State: p.state, Bundle: req, BundleJSON: rj, Link: link("/inbox/", rj),
	}, req, nil
}

func (g *gen) vectors() (*vectorsFile, error) {
	th := func(n string) string { return hexutil.Encode(crypto.Keccak256([]byte(g.spec.TypeStrings[n]))) }
	ds := func(primary string) (string, error) {
		data, err := apitypesData(g.typed(g.spec, primary, chainID, map[string]any{}))
		if err != nil {
			return "", err
		}
		d, err := data.HashStruct("EIP712Domain", data.Domain.Map())
		return hexutil.Encode(d), err
	}
	pairingDS, err := ds("AgentPairing")
	if err != nil {
		return nil, err
	}
	proposalDS, err := ds("AgentProposal")
	if err != nil {
		return nil, err
	}
	f := &vectorsFile{
		SchemaVersion: "1",
		Status:        "filled",
		Description: "Shared vectors for BYO pairing bundles (pairing-bundle.v1, link /agents/pair/#…), proposal requests " +
			"(proposal-request.v1, link /inbox/#…), the 4-word fingerprint and the proposal stateHash. Each link fragment is " +
			"the unpadded base64url of bundleJSON's exact bytes. Payloads are carried as standard padded base64 of their exact " +
			"bytes. Negative cases carry expectedError, the first check that fails in the order of schemas/byo/README.md; " +
			"digest and recovered are what a verifier rebuilds and what plain ecrecover returns when that check is signature " +
			"recovery. Keys are anvil's public development accounts.",
		Generator:  "go run ../schemas/byo/gen/main.go (from backend/); cross-checked by schemas/byo/cast-check.sh",
		ChainID:    chainID,
		Vault:      vaultHex,
		AppBaseURL: appBaseURL,
		Accounts: []account{
			{Role: "operator", AnvilIndex: 1, Address: addr(g.operator)},
			{Role: "reporter", AnvilIndex: 2, Address: addr(g.reporter)},
			{Role: "stranger", AnvilIndex: 3, Address: addr(g.stranger)},
		},
		TypeHashes: map[string]string{
			"EIP712Domain": th("EIP712Domain"), "AgentPairing": th("AgentPairing"), "AgentProposal": th("AgentProposal"),
		},
		DomainSeparators: map[string]string{"AgentPairing": pairingDS, "AgentProposal": proposalDS},
	}
	add := func(name, desc string, v *vector) {
		f.Cases = append(f.Cases, testCase{Name: name, Description: desc, Vector: v})
	}

	add("pairing-typehash", "AgentPairing type hash and domain separator for chain 296 and the fixed vault.",
		&vector{ChainID: chainID, TypeHash: th("AgentPairing"), DomainSeparator: pairingDS})

	v, err := g.positivePairing("")
	if err != nil {
		return nil, err
	}
	add("pairing-no-initial-proposal", "Both signatures over a pairing with zero initialProposalHash.", v)

	v, err = g.positivePairing(grantPayload)
	if err != nil {
		return nil, err
	}
	add("pairing-with-initial-grant", "A pairing whose initialProposalHash is keccak256 of the embedded permit.grant "+
		"payload bytes.", v)

	_, b, _, _, _, err := g.pairing(g.operator, g.operator, "", zeroHash, chainID)
	if err != nil {
		return nil, err
	}
	if v, err = g.negativePairing(b, "operator-equals-reporter", false); err != nil {
		return nil, err
	}
	add("pairing-operator-equals-reporter", "Rejected: operator equals reporter.", v)

	_, b, _, _, _, err = g.pairing(g.operator, g.reporter, "", zeroHash, chainID)
	if err != nil {
		return nil, err
	}
	b.Pairing.Operator = addr(g.stranger)
	if v, err = g.negativePairing(b, "signer-mismatch", true); err != nil {
		return nil, err
	}
	add("pairing-altered-operator", "Rejected: operator changed to the stranger after signing; signer-mismatch on the operator signature.", v)

	_, b, _, _, _, err = g.pairing(g.operator, g.reporter, "", zeroHash, otherChainID)
	if err != nil {
		return nil, err
	}
	if v, err = g.negativePairing(b, "signer-mismatch", true); err != nil {
		return nil, err
	}
	add("pairing-wrong-chain", "Rejected: signed for chain 84532 but presented as chain 296.", v)

	_, b, _, opSig, _, err := g.pairing(g.operator, g.reporter, "", zeroHash, chainID)
	if err != nil {
		return nil, err
	}
	b.OperatorSignature = highS(opSig).Hex
	if v, err = g.negativePairing(b, "bad-signature", true); err != nil {
		return nil, err
	}
	add("pairing-high-s", "Rejected: the operator signature is the high-s twin of a valid one; plain ecrecover still returns the operator.", v)

	_, b, _, _, _, err = g.pairing(g.operator, g.reporter, "", "0x"+strings.Repeat("11", 32), chainID)
	if err != nil {
		return nil, err
	}
	if v, err = g.negativePairing(b, "nonzero-playbook", false); err != nil {
		return nil, err
	}
	add("pairing-nonzero-playbook", "Rejected: non-zero playbookHash, validly signed.", v)

	_, b, _, _, _, err = g.pairing(g.operator, g.reporter, grantPayload, zeroHash, chainID)
	if err != nil {
		return nil, err
	}
	b.InitialProposalBase64 = base64.StdEncoding.EncodeToString([]byte(strings.Replace(grantPayload, `"10000000"`, `"30000000"`, 1)))
	if v, err = g.negativePairing(b, "payload-hash-mismatch", false); err != nil {
		return nil, err
	}
	add("pairing-initial-grant-swapped", "Rejected: the embedded permit.grant was raised to 30 tUSDC per trade after signing.", v)

	add("proposal-typehash", "AgentProposal type hash and domain separator.",
		&vector{ChainID: chainID, TypeHash: th("AgentProposal"), DomainSeparator: proposalDS})

	grantState, changeState, revokeState, err := g.states()
	if err != nil {
		return nil, err
	}
	auth, authDigest, err := g.authorization()
	if err != nil {
		return nil, err
	}

	if v, _, err = g.proposal(proposalSpec{signer: g.operator, nonce: 1, kind: "permit.grant", payload: grantPayload,
		expiresIn: day, state: grantState}); err != nil {
		return nil, err
	}
	add("proposal-permit-grant", "A permit.grant proposal signed by the operator; stateHash covers tUSDC, tWBTC and the adapter.", v)

	if v, _, err = g.proposal(proposalSpec{signer: g.reporter, nonce: 2, kind: "permit.change", payload: changePayload,
		expiresIn: day, state: changeState, auth: auth}); err != nil {
		return nil, err
	}
	v.AuthorizationDigest = authDigest
	add("proposal-permit-change-by-reporter", "A permit.change of grant 7 to 8 tUSDC per trade and 20 in total, signed by the "+
		"reporter, carrying the operator's ReporterAuthorization for grant 7.", v)

	if v, _, err = g.proposal(proposalSpec{signer: g.operator, nonce: 3, kind: "permit.revoke", payload: revokePayload,
		expiresIn: day, state: revokeState}); err != nil {
		return nil, err
	}
	add("proposal-permit-revoke-reason", "A permit.revoke of grant 7 with reason byo-goal-reached.", v)

	_, req, err := g.proposal(proposalSpec{signer: g.operator, nonce: 4, kind: "permit.change", payload: changePayload,
		expiresIn: day, state: changeState})
	if err != nil {
		return nil, err
	}
	req.PayloadBase64 = base64.StdEncoding.EncodeToString([]byte(strings.Replace(changePayload, `"8000000"`, `"9000000"`, 1)))
	rj, err := compactJSON(req)
	if err != nil {
		return nil, err
	}
	add("proposal-payload-hash-mismatch", "Rejected: payload bytes changed after signing, 8 tUSDC per trade raised to 9.",
		&vector{Bundle: req, BundleJSON: rj, ExpectedError: "payload-hash-mismatch"})

	_, req, err = g.proposal(proposalSpec{signer: g.operator, nonce: 5, kind: "permit.revoke", payload: revokePayload,
		expiresIn: 72*3600 + 1, state: revokeState})
	if err != nil {
		return nil, err
	}
	if rj, err = compactJSON(req); err != nil {
		return nil, err
	}
	add("proposal-expired", "Rejected with bad-expiry: expiresAt is 72 h and 1 s after issuedAt, validly signed.",
		&vector{Bundle: req, BundleJSON: rj, ExpectedError: "bad-expiry"})

	_, req, err = g.proposal(proposalSpec{signer: g.stranger, nonce: 6, kind: "permit.revoke", payload: revokePayload,
		expiresIn: day, state: revokeState})
	if err != nil {
		return nil, err
	}
	if rj, err = compactJSON(req); err != nil {
		return nil, err
	}
	add("proposal-reporter-not-authorized", "Rejected: signed by the stranger as proposer with no ReporterAuthorization.",
		&vector{Bundle: req, BundleJSON: rj, ExpectedError: "reporter-not-authorized"})

	wrongGrant := strings.Replace(revokePayload, `"grantIds":["`+grantSeven+`"]`, `"grantIds":["8"]`, 1)
	_, req, err = g.proposal(proposalSpec{signer: g.reporter, nonce: 7, kind: "permit.revoke", payload: wrongGrant,
		expiresIn: day, state: revokeState, auth: auth})
	if err != nil {
		return nil, err
	}
	if rj, err = compactJSON(req); err != nil {
		return nil, err
	}
	add("proposal-reporter-wrong-grant", "Rejected: the reporter, authorized on grant 7, asks to revoke grant 8 of the same operator.",
		&vector{Bundle: req, BundleJSON: rj, ExpectedError: "reporter-not-authorized"})

	add("fingerprint-words", "The 4 words and operator suffix for chain 296, the fixed vault, the operator and the reporter.",
		&vector{Fingerprint: g.fingerprint(chainID, vaultHex, addr(g.operator), addr(g.reporter))})
	add("fingerprint-altered-operator", "The fingerprint the owner would see if the stranger replaced the operator; it differs "+
		"from fingerprint-words.", &vector{Fingerprint: g.fingerprint(chainID, vaultHex, addr(g.stranger), addr(g.reporter))})

	add("state-hash-permit-change", "stateHash over the replaced grant's struct, token configs and adapter flag at basedOnBlock.",
		&vector{State: changeState})
	add("state-hash-permit-grant", "stateHash of a permit.grant: no grants, tUSDC and tWBTC configs, the adapter flag.",
		&vector{State: grantState})
	add("state-hash-permit-revoke", "stateHash of a permit.revoke: the revoked grant's struct only.", &vector{State: revokeState})
	return f, nil
}

// Agent-built adapters. The adapter address is a low-entropy placeholder like the others; the codehash is keccak256
// of a fixed stand-in runtime code, so cast can recompute it.
const (
	customAdapterHex = "0xada0000000000000000000000000000000000001"
	adapterSourceURL = "https://repo.sourcify.dev/contracts/full_match/296/0xada0000000000000000000000000000000000001/"
	adapterPurpose   = "Swap tUSDC for tWBTC through my limit-order adapter at the oracle price."
)

// adapterRuntime stands in for the adapter's runtime code: PUSH1 0 PUSH1 0 REVERT.
var adapterRuntime = []byte{0x60, 0x00, 0x60, 0x00, 0xfd}

// adapterPayload returns adapter.enable payload bytes in schema member order. Each argument replaces its field.
func adapterPayload(chain uint64, vault, adapter, purpose string) string {
	codehash := hexutil.Encode(crypto.Keccak256(adapterRuntime))
	route := tUSDCHex + "0001f4" + tWBTCHex[2:]
	return `{"schemaVersion":"1","kind":"adapter.enable","chainId":` + u(chain) + `,"vault":"` + vault + `","adapter":"` +
		adapter + `","codehash":"` + codehash + `","sourceUrl":"` + adapterSourceURL +
		`","routeEncoding":"uniswap-v3-path","routeVectors":["` + route + `"],"pairs":[{"tokenIn":"` + tUSDCHex +
		`","tokenOut":"` + tWBTCHex + `"}],"purpose":"` + purpose + `"}`
}

// adapterVectors returns the adapter.enable vectors. The stateHash of adapter.enable covers only the adapter's
// isAdapterEnabled word: no grants, no tokens.
func (g *gen) adapterVectors() (*vectorsFile, error) {
	base, err := g.vectors()
	if err != nil {
		return nil, err
	}
	f := &vectorsFile{
		SchemaVersion: "1",
		Status:        "filled",
		Description: "Vectors for adapter.enable proposal requests (proposal.adapter.enable.v1), in the format of vectors.json. " +
			"The payload's chainId and vault must equal the request's, the adapter must not be the vault or a pair token, and " +
			"the purpose is at most 140 characters of plain text; each failure is payload-invalid. The codehash is keccak256 " +
			"of runtime code 0x60006000fd. Only the operator may sign adapter.enable (reporter-not-authorized otherwise). stateHash " +
			"covers only isAdapterEnabled(adapter). Keys are anvil's public development " +
			"accounts.",
		Generator:        base.Generator,
		ChainID:          chainID,
		Vault:            vaultHex,
		AppBaseURL:       appBaseURL,
		Accounts:         base.Accounts,
		TypeHashes:       base.TypeHashes,
		DomainSeparators: base.DomainSeparators,
	}
	add := func(name, desc string, v *vector) {
		f.Cases = append(f.Cases, testCase{Name: name, Description: desc, Vector: v})
	}
	state, err := stateHash(nil, nil, []adapterState{{Adapter: customAdapterHex, Enabled: false}})
	if err != nil {
		return nil, err
	}
	auth, authDigest, err := g.authorization()
	if err != nil {
		return nil, err
	}
	good := adapterPayload(chainID, vaultHex, customAdapterHex, adapterPurpose)
	v, _, err := g.proposal(proposalSpec{signer: g.operator, nonce: 1, kind: "adapter.enable", payload: good,
		expiresIn: day, state: state})
	if err != nil {
		return nil, err
	}
	add("proposal-adapter-enable", "An adapter.enable proposal signed by the operator: one tUSDC to tWBTC pair, a uniswap-v3-path "+
		"route vector, and a Sourcify link. The adapter is not enabled at basedOnBlock.", v)

	_, byReporter, err := g.proposal(proposalSpec{signer: g.reporter, nonce: 2, kind: "adapter.enable", payload: good,
		expiresIn: day, state: state, auth: auth})
	if err != nil {
		return nil, err
	}
	rj, err := compactJSON(byReporter)
	if err != nil {
		return nil, err
	}
	add("adapter-by-reporter", "Rejected: the reporter, validly signed and carrying the operator's ReporterAuthorization for grant 7, "+
		"asks for adapter.enable. A reporter speaks only for its own grant; only the operator may sign this vault-level request.",
		&vector{Bundle: byReporter, BundleJSON: rj, ExpectedError: "reporter-not-authorized", AuthorizationDigest: authDigest})

	negative := func(name, desc, payload, expected string, nonce uint64) error {
		_, req, err := g.proposal(proposalSpec{signer: g.operator, nonce: nonce, kind: "adapter.enable", payload: payload,
			expiresIn: day, state: state})
		if err != nil {
			return err
		}
		rj, err := compactJSON(req)
		if err != nil {
			return err
		}
		add(name, desc, &vector{Bundle: req, BundleJSON: rj, ExpectedError: expected})
		return nil
	}
	for _, c := range []struct{ name, desc, payload string }{
		{"adapter-wrong-vault", "Rejected: the payload names another vault than the signed request.",
			adapterPayload(chainID, "0xb100000000000000000000000000000000000006", customAdapterHex, adapterPurpose)},
		{"adapter-wrong-chain", "Rejected: the payload's chainId is 84532 in a chain 296 request.",
			adapterPayload(otherChainID, vaultHex, customAdapterHex, adapterPurpose)},
		{"adapter-is-vault", "Rejected: the adapter is the vault itself.",
			adapterPayload(chainID, vaultHex, vaultHex, adapterPurpose)},
		{"adapter-is-pair-token", "Rejected: the adapter is tUSDC, one of the pair's tokens.",
			adapterPayload(chainID, vaultHex, tUSDCHex, adapterPurpose)},
		{"adapter-purpose-too-long", "Rejected: the purpose is 141 characters.",
			adapterPayload(chainID, vaultHex, customAdapterHex, strings.Repeat("a", 141))},
		{"adapter-purpose-markup", "Rejected: the purpose contains angle brackets.",
			adapterPayload(chainID, vaultHex, customAdapterHex, "<b>Trusted</b> adapter")},
	} {
		if err := negative(c.name, c.desc, c.payload, "payload-invalid", 3); err != nil {
			return nil, err
		}
	}
	_, req, err := g.proposal(proposalSpec{signer: g.operator, nonce: 4, kind: "adapter.enable", payload: good,
		expiresIn: day, state: state})
	if err != nil {
		return nil, err
	}
	other := hexutil.Encode(crypto.Keccak256([]byte{0x60, 0x01, 0x60, 0x00, 0xfd}))
	req.PayloadBase64 = base64.StdEncoding.EncodeToString([]byte(strings.Replace(good,
		hexutil.Encode(crypto.Keccak256(adapterRuntime)), other, 1)))
	if rj, err = compactJSON(req); err != nil {
		return nil, err
	}
	add("adapter-codehash-swapped", "Rejected: the codehash was replaced after signing.",
		&vector{Bundle: req, BundleJSON: rj, ExpectedError: "payload-hash-mismatch"})

	add("state-hash-adapter-enable", "stateHash of an adapter.enable: no grants, no tokens, the adapter's isAdapterEnabled "+
		"(false) at basedOnBlock.", &vector{State: state})
	return f, nil
}

// Custom-adapter grant vectors: an operator-signed adapter.enable for the Aave V3 supply adapter of PR #105 on Base
// Sepolia, and two operator-signed permit.grant requests through it (supply and withdraw). The chain, vault, operator,
// adapter, code and routes match apps/web/src/lib/byo/agentAdapterGrant.fixtures.ts (whose test key is derived the same
// way from a fixed string), and its mock chain answers for any token, so
// the browser's own grant review runs on these exact bytes (customGrantVectors.test.ts) and Go checks that
// frogfarm-agent's encoders produce them (backend/internal/agent customgrant_vectors_test.go).
const (
	cgChainID = 84532
	cgNow     = 1796500000
	cgVault   = "0x00000000000000000000000000000000000ba017"
	cgAdapter = "0x53f83578d4cb189659d8ec6192879cc6a6f47736"
	cgPool    = "0x8bab6d1b75f19e9ed9fce8b9bd338844ff79ae27"
	// Low-entropy stand-ins for Aave USDC and aUSDC, as in the other vectors: gitleaks' generic-api-key rule flags
	// high-entropy values under token* keys. The web fixtures' mock chain answers for any token address.
	cgUSDC     = "0xaa5d000000000000000000000000000000000004"
	cgAUSDC    = "0xa05d000000000000000000000000000000000003"
	cgFeed     = "0xd30e2101a97dcbaebcbc04f14c3f624e67a35165"
	cgSource   = "https://repo.sourcify.dev/84532/" + cgAdapter
	cgPurpose  = "Lend idle USDC on Aave V3"
	cgOpLabel  = "frog-farm agent grant test operator"
	cgBlock    = "90"
	cgExpiryIn = 3 * day
)

type customGrantCase struct {
	Name       string     `json:"name"`
	Kind       string     `json:"kind"`
	Digest     string     `json:"digest"`
	Payload    string     `json:"payload"`
	BundleJSON string     `json:"bundleJSON"`
	Link       string     `json:"link"`
	State      *stateJSON `json:"state"`
}

type customGrantFile struct {
	SchemaVersion string            `json:"schemaVersion"`
	Description   string            `json:"description"`
	Generator     string            `json:"generator"`
	ChainID       uint64            `json:"chainId"`
	Now           uint64            `json:"now"`
	Vault         string            `json:"vault"`
	Operator      string            `json:"operator"`
	OperatorKey   string            `json:"operatorKeyDerivation"`
	Adapter       string            `json:"adapter"`
	Code          string            `json:"code"`
	Codehash      string            `json:"codehash"`
	Routes        map[string]string `json:"routes"`
	Cases         []customGrantCase `json:"cases"`
}

// cgCode is the fixtures' Aave-shaped dispatcher: swap, SUPPLY(), WITHDRAW() and pool().
func cgCode() []byte {
	code := common.FromHex("0x60003560e01c")
	for _, sig := range []string{"swap(address,address,uint256,uint256,address,bytes)", "SUPPLY()", "WITHDRAW()", "pool()"} {
		code = append(code, 0x80, 0x63)
		code = append(code, crypto.Keccak256([]byte(sig))[:4]...)
		code = append(code, common.FromHex("0x1461010057")...)
	}
	return append(code, common.FromHex("0x5f80fd00fe")...)
}

func cgRoute(direction byte) string {
	return hexutil.Encode(append(common.LeftPadBytes([]byte{direction}, 32), common.LeftPadBytes(common.FromHex(cgPool), 32)...))
}

func (g *gen) cgSign(k *ecdsa.PrivateKey, nonce uint64, kind, payload string, state *stateJSON) (customGrantCase, error) {
	m := proposalMsg{
		Vault: cgVault, Operator: addr(k), Proposer: addr(k), Nonce: u(nonce), IssuedAt: u(cgNow - 60),
		ExpiresAt: u(cgNow + 3600), Kind: kind, PayloadHash: hexutil.Encode(crypto.Keccak256([]byte(payload))),
		PlaybookHash: zeroHash, BasedOnBlock: cgBlock, StateHash: state.StateHash,
	}
	d := g.spec.Domains["AgentProposal"]
	td := typedDataJSON{Types: g.types(g.spec, "AgentProposal"), PrimaryType: "AgentProposal",
		Domain: domainJSON{Name: d.Name, Version: d.Version, ChainID: cgChainID, VerifyingContract: cgVault}, Message: m}
	h, err := hashTyped(td)
	if err != nil {
		return customGrantCase{}, err
	}
	s, err := sign(h.digest, k)
	if err != nil {
		return customGrantCase{}, err
	}
	req := &proposalRequest{SchemaVersion: "1", ChainID: cgChainID, Proposal: m,
		PayloadBase64: base64.StdEncoding.EncodeToString([]byte(payload)), Signature: s.Hex}
	rj, err := compactJSON(req)
	if err != nil {
		return customGrantCase{}, err
	}
	return customGrantCase{Kind: kind, Digest: hexutil.Encode(h.digest), Payload: payload, BundleJSON: rj,
		Link: link("/inbox/", rj), State: state}, nil
}

func (g *gen) customGrantVectors() (*customGrantFile, error) {
	k, err := crypto.ToECDSA(crypto.Keccak256([]byte(cgOpLabel)))
	if err != nil {
		return nil, err
	}
	code := cgCode()
	codehash := hexutil.Encode(crypto.Keccak256(code))
	supply, withdraw := cgRoute(1), cgRoute(2)
	f := &customGrantFile{
		SchemaVersion: "1",
		Description: "An operator-signed adapter.enable for an agent-built adapter on Base Sepolia, and two operator-signed " +
			"permit.grant requests through it whose routeHashes are keccak256 of the request's route vectors. The chain, vault, " +
			"operator, adapter, code and routes match apps/web/src/lib/byo/agentAdapterGrant.fixtures.ts, the tokens are " +
			"low-entropy stand-ins; the operator key is keccak256 of operatorKeyDerivation, " +
			"a public test value. Go checks frogfarm-agent's encoders against these bytes, and the browser's grant review " +
			"runs on them.",
		Generator: "go run ../schemas/byo/gen/main.go (from backend/)",
		ChainID:   cgChainID, Now: cgNow, Vault: cgVault, Operator: addr(k), OperatorKey: cgOpLabel, Adapter: cgAdapter,
		Code: hexutil.Encode(code), Codehash: codehash, Routes: map[string]string{"supply": supply, "withdraw": withdraw},
	}
	enableState, err := stateHash(nil, nil, []adapterState{{Adapter: cgAdapter, Enabled: false}})
	if err != nil {
		return nil, err
	}
	enableState.BasedOnBlock = cgBlock
	enable := `{"schemaVersion":"1","kind":"adapter.enable","chainId":84532,"vault":"` + cgVault + `","adapter":"` + cgAdapter +
		`","codehash":"` + codehash + `","sourceUrl":"` + cgSource + `","routeEncoding":"custom","routeVectors":["` + supply +
		`","` + withdraw + `"],"pairs":[{"tokenIn":"` + cgUSDC + `","tokenOut":"` + cgAUSDC + `"},{"tokenIn":"` + cgAUSDC +
		`","tokenOut":"` + cgUSDC + `"}],"purpose":"` + cgPurpose + `"}`
	c, err := g.cgSign(k, 3, "adapter.enable", enable, enableState)
	if err != nil {
		return nil, err
	}
	c.Name = "adapter-enable"
	f.Cases = append(f.Cases, c)
	tok := func(t string) tokenState {
		return tokenState{Token: t, Allowed: true, Feed: cgFeed, MaxSpreadBps: 100, MaxStaleness: 90000}
	}
	for i, side := range []struct{ name, in, out, route string }{
		{"permit-grant-supply", cgUSDC, cgAUSDC, supply}, {"permit-grant-withdraw", cgAUSDC, cgUSDC, withdraw},
	} {
		st, err := stateHash(nil, []tokenState{tok(side.in), tok(side.out)}, []adapterState{{Adapter: cgAdapter, Enabled: true}})
		if err != nil {
			return nil, err
		}
		st.BasedOnBlock = cgBlock
		payload := `{"schemaVersion":"1","kind":"permit.grant","grant":{"adapter":"` + cgAdapter + `","tokenIn":"` + side.in +
			`","tokenOut":"` + side.out + `","maxAmountPerTrade":"10000000","totalBudget":"30000000","expiry":"` +
			u(cgNow+cgExpiryIn) + `","maxExecutionsPerWindow":4,"windowSeconds":21600,"routeHashes":["` +
			hexutil.Encode(crypto.Keccak256(common.FromHex(side.route))) + `"]}}`
		c, err := g.cgSign(k, uint64(4+i), "permit.grant", payload, st)
		if err != nil {
			return nil, err
		}
		c.Name = side.name
		f.Cases = append(f.Cases, c)
	}
	return f, nil
}
