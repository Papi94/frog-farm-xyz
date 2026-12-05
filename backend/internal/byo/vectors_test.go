package byo

import (
	"bytes"
	"crypto/ecdsa"
	"encoding/json"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

var schemasDir = filepath.Join("..", "..", "..", "schemas")

// Anvil development accounts 1 to 3. Public test values only.
var anvilKeys = map[int]string{
	1: "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
	2: "5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
	3: "7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
}

type vectorsDoc struct {
	ChainID          uint64            `json:"chainId"`
	Vault            string            `json:"vault"`
	AppBaseURL       string            `json:"appBaseUrl"`
	TypeHashes       map[string]string `json:"typeHashes"`
	DomainSeparators map[string]string `json:"domainSeparators"`
	Accounts         []struct {
		Role       string `json:"role"`
		AnvilIndex int    `json:"anvilIndex"`
		Address    string `json:"address"`
	} `json:"accounts"`
	Cases []struct {
		Name   string     `json:"name"`
		Vector *vectorDoc `json:"vector"`
	} `json:"cases"`
}

type sigDoc struct {
	Hex string `json:"hex"`
}

type vectorDoc struct {
	ChainID           uint64          `json:"chainId"`
	TypeHash          string          `json:"typeHash"`
	DomainSeparator   string          `json:"domainSeparator"`
	StructHash        string          `json:"structHash"`
	Digest            string          `json:"digest"`
	OperatorSignature *sigDoc         `json:"operatorSignature"`
	ReporterSignature *sigDoc         `json:"reporterSignature"`
	Signer            string          `json:"signer"`
	Signature         *sigDoc         `json:"signature"`
	Payload           string          `json:"payload"`
	PayloadHash       string          `json:"payloadHash"`
	State             *stateDoc       `json:"state"`
	BundleJSON        string          `json:"bundleJSON"`
	Link              string          `json:"link"`
	Fingerprint       *fingerprintDoc `json:"fingerprint"`
	Recovered         string          `json:"recovered"`
	ExpectedError     string          `json:"expectedError"`
}

type stateDoc struct {
	BasedOnBlock string `json:"basedOnBlock"`
	Grants       []struct {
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
	} `json:"grants"`
	Tokens []struct {
		Token               string `json:"token"`
		Allowed             bool   `json:"allowed"`
		OracleCheckDisabled bool   `json:"oracleCheckDisabled"`
		Feed                string `json:"feed"`
		MaxSpreadBps        uint16 `json:"maxSpreadBps"`
		MaxStaleness        uint32 `json:"maxStaleness"`
	} `json:"tokens"`
	Adapters []struct {
		Adapter string `json:"adapter"`
		Enabled bool   `json:"enabled"`
	} `json:"adapters"`
	Preimage  string `json:"preimage"`
	StateHash string `json:"stateHash"`
}

type fingerprintDoc struct {
	ChainID        uint64   `json:"chainId"`
	Vault          string   `json:"vault"`
	Operator       string   `json:"operator"`
	Reporter       string   `json:"reporter"`
	Hash           string   `json:"hash"`
	Words          []string `json:"words"`
	OperatorSuffix string   `json:"operatorSuffix"`
	Display        string   `json:"display"`
}

func loadVectors(t *testing.T) vectorsDoc { return loadVectorFile(t, "vectors.json") }

func loadVectorFile(t *testing.T, name string) vectorsDoc {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(schemasDir, "byo", name))
	if err != nil {
		t.Fatal(err)
	}
	var v vectorsDoc
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Cases) == 0 {
		t.Fatal("no cases")
	}
	return v
}

func devKey(t *testing.T, i int) *ecdsa.PrivateKey {
	t.Helper()
	k, err := crypto.HexToECDSA(anvilKeys[i])
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func (s *stateDoc) parse(t *testing.T) ([]GrantState, []TokenState, []AdapterState) {
	t.Helper()
	n := func(v string) *big.Int {
		b, ok := new(big.Int).SetString(v, 10)
		if !ok {
			t.Fatalf("bad integer %q", v)
		}
		return b
	}
	var gs []GrantState
	for _, g := range s.Grants {
		gs = append(gs, GrantState{
			GrantID: n(g.GrantID), Operator: common.HexToAddress(g.Operator), Adapter: common.HexToAddress(g.Adapter),
			TokenIn: common.HexToAddress(g.TokenIn), TokenOut: common.HexToAddress(g.TokenOut),
			MaxAmountPerTrade: n(g.MaxAmountPerTrade), TotalBudget: n(g.TotalBudget), Spent: n(g.Spent),
			Expiry: n(g.Expiry).Uint64(), Revoked: g.Revoked, MaxExecutionsPerWindow: g.MaxExecutionsPerWindow,
			WindowSeconds: g.WindowSeconds, WindowStart: n(g.WindowStart).Uint64(), ExecutionsInWindow: g.ExecutionsInWindow,
		})
	}
	var ts []TokenState
	for _, tk := range s.Tokens {
		ts = append(ts, TokenState{Token: common.HexToAddress(tk.Token), Allowed: tk.Allowed,
			OracleCheckDisabled: tk.OracleCheckDisabled, Feed: common.HexToAddress(tk.Feed),
			MaxSpreadBps: tk.MaxSpreadBps, MaxStaleness: tk.MaxStaleness})
	}
	var as []AdapterState
	for _, a := range s.Adapters {
		as = append(as, AdapterState{Adapter: common.HexToAddress(a.Adapter), Enabled: a.Enabled})
	}
	return gs, ts, as
}

func (s *stateDoc) check(t *testing.T) {
	t.Helper()
	gs, ts, as := s.parse(t)
	if got := hexutil.Encode(StatePreimage(gs, ts, as)); got != s.Preimage {
		t.Errorf("preimage\n got %s\nwant %s", got, s.Preimage)
	}
	if got := StateHash(gs, ts, as).Hex(); got != s.StateHash {
		t.Errorf("stateHash got %s, want %s", got, s.StateHash)
	}
}

func checkFingerprint(t *testing.T, f *fingerprintDoc) {
	t.Helper()
	got := FingerprintOf(f.ChainID, common.HexToAddress(f.Vault), common.HexToAddress(f.Operator), common.HexToAddress(f.Reporter))
	if got.Hash.Hex() != f.Hash || strings.Join(got.Words[:], " ") != strings.Join(f.Words, " ") ||
		got.OperatorSuffix != f.OperatorSuffix || got.String() != f.Display {
		t.Errorf("fingerprint got %s (%s), want %s (%s)", got, got.Hash.Hex(), f.Display, f.Hash)
	}
}

// TestVectors runs every case in schemas/byo/vectors.json through this package: hashes, verification, the expected
// rejection code, fingerprints, stateHash, links, and byte-equal re-signing of every positive bundle.
func TestVectors(t *testing.T) { runVectors(t, loadVectors(t)) }

// TestAdapterVectors runs schemas/byo/adapter-vectors.json the same way. Its adapter-* cases are rejected requests.
// Each positive payload is also byte-equal to MarshalAdapterEnable of its parsed form.
func TestAdapterVectors(t *testing.T) {
	doc := loadVectorFile(t, "adapter-vectors.json")
	runVectors(t, doc)
	positives := 0
	for _, c := range doc.Cases {
		if !strings.HasPrefix(c.Name, "proposal-") {
			continue
		}
		positives++
		v, err := VerifyProposalRequest([]byte(c.Vector.BundleJSON), doc.ChainID)
		if err != nil || v.Parsed.Adapter == nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		b, err := MarshalAdapterEnable(*v.Parsed.Adapter)
		if err != nil || string(b) != c.Vector.Payload {
			t.Errorf("%s: MarshalAdapterEnable gives %s (%v), want %s", c.Name, b, err, c.Vector.Payload)
		}
	}
	if positives != 1 {
		t.Fatalf("%d positive adapter cases, want 1", positives)
	}
}

func runVectors(t *testing.T, doc vectorsDoc) {
	vault := common.HexToAddress(doc.Vault)
	if got := crypto.Keccak256Hash([]byte(DomainType)).Hex(); got != doc.TypeHashes["EIP712Domain"] {
		t.Errorf("EIP712Domain type hash %s, want %s", got, doc.TypeHashes["EIP712Domain"])
	}
	if got := PairingDomainSeparator(doc.ChainID, vault).Hex(); got != doc.DomainSeparators["AgentPairing"] {
		t.Errorf("AgentPairing domain separator %s, want %s", got, doc.DomainSeparators["AgentPairing"])
	}
	if got := ProposalDomainSeparator(doc.ChainID, vault).Hex(); got != doc.DomainSeparators["AgentProposal"] {
		t.Errorf("AgentProposal domain separator %s, want %s", got, doc.DomainSeparators["AgentProposal"])
	}
	keys := map[common.Address]*ecdsa.PrivateKey{}
	for _, a := range doc.Accounts {
		k := devKey(t, a.AnvilIndex)
		if addrString(crypto.PubkeyToAddress(k.PublicKey)) != a.Address {
			t.Fatalf("account %s is not anvil %d", a.Role, a.AnvilIndex)
		}
		keys[common.HexToAddress(a.Address)] = k
	}
	seen := 0
	for _, c := range doc.Cases {
		v := c.Vector
		t.Run(c.Name, func(t *testing.T) {
			seen++
			switch {
			case v == nil:
				t.Fatal("case has no vector")
			case c.Name == "pairing-typehash":
				if got := crypto.Keccak256Hash([]byte(PairingType)).Hex(); got != v.TypeHash {
					t.Errorf("type hash %s, want %s", got, v.TypeHash)
				}
			case c.Name == "proposal-typehash":
				if got := crypto.Keccak256Hash([]byte(ProposalType)).Hex(); got != v.TypeHash {
					t.Errorf("type hash %s, want %s", got, v.TypeHash)
				}
			case strings.HasPrefix(c.Name, "fingerprint-"):
				checkFingerprint(t, v.Fingerprint)
			case strings.HasPrefix(c.Name, "state-hash-"):
				v.State.check(t)
			case strings.HasPrefix(c.Name, "pairing-"):
				checkPairing(t, doc, v, keys)
			case strings.HasPrefix(c.Name, "proposal-"), strings.HasPrefix(c.Name, "adapter-"):
				checkProposal(t, doc, v, keys)
			default:
				t.Fatalf("no check for case %s", c.Name)
			}
		})
	}
	if seen != len(doc.Cases) {
		t.Fatalf("ran %d of %d cases", seen, len(doc.Cases))
	}
}

func checkLink(t *testing.T, doc vectorsDoc, path string, v *vectorDoc) {
	t.Helper()
	if got := Link(doc.AppBaseURL, path, []byte(v.BundleJSON)); got != v.Link {
		t.Errorf("link\n got %s\nwant %s", got, v.Link)
	}
	frag := v.Link[strings.IndexByte(v.Link, '#'):]
	b, err := DecodeFragment(frag)
	if err != nil || string(b) != v.BundleJSON {
		t.Errorf("DecodeFragment did not return bundleJSON: %v", err)
	}
}

func checkPairing(t *testing.T, doc vectorsDoc, v *vectorDoc, keys map[common.Address]*ecdsa.PrivateKey) {
	t.Helper()
	got, err := VerifyPairingBundle([]byte(v.BundleJSON), doc.ChainID)
	if v.ExpectedError != "" {
		if CodeOf(err) != v.ExpectedError {
			t.Fatalf("got error %v, want code %s", err, v.ExpectedError)
		}
		if v.Digest != "" {
			pb, err := DecodePairingBundle([]byte(v.BundleJSON))
			if err != nil {
				t.Fatal(err)
			}
			p, err := pb.Pairing.Parse()
			if err != nil {
				t.Fatal(err)
			}
			if d := p.Digest(pb.ChainID).Hex(); d != v.Digest {
				t.Errorf("rebuilt digest %s, want %s", d, v.Digest)
			}
		}
		return
	}
	if err != nil {
		t.Fatalf("valid bundle rejected: %v", err)
	}
	p := got.Pairing
	if p.StructHash().Hex() != v.StructHash || p.Digest(doc.ChainID).Hex() != v.Digest {
		t.Errorf("structHash or digest differs")
	}
	if got.Fingerprint.String() != v.Fingerprint.Display {
		t.Errorf("fingerprint %s, want %s", got.Fingerprint, v.Fingerprint.Display)
	}
	checkFingerprint(t, v.Fingerprint)
	checkLink(t, doc, PairPath, v)
	if (v.Payload != "") != (got.InitialProposal != nil) || string(got.InitialProposal) != v.Payload {
		t.Errorf("initial proposal differs from the vector payload")
	}
	var initial []byte
	if v.Payload != "" {
		initial = []byte(v.Payload)
	}
	pb, err := SignPairing(doc.ChainID, p, keys[p.Operator], keys[p.Reporter], initial)
	if err != nil {
		t.Fatal(err)
	}
	link, b, err := PairingLink(doc.AppBaseURL, pb)
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != v.BundleJSON || link != v.Link {
		t.Errorf("SignPairing is not byte-equal to the vector\n got %s\nwant %s", b, v.BundleJSON)
	}
	if pb.OperatorSignature != v.OperatorSignature.Hex || pb.ReporterSignature != v.ReporterSignature.Hex {
		t.Errorf("signatures differ")
	}
}

func checkProposal(t *testing.T, doc vectorsDoc, v *vectorDoc, keys map[common.Address]*ecdsa.PrivateKey) {
	t.Helper()
	got, err := VerifyProposalRequest([]byte(v.BundleJSON), doc.ChainID)
	if v.ExpectedError != "" {
		if CodeOf(err) != v.ExpectedError {
			t.Fatalf("got error %v, want code %s", err, v.ExpectedError)
		}
		// The ingest's order (signatures, then the payload) refuses it too, with the same code when the signature
		// is valid.
		req, derr := DecodeProposalRequest([]byte(v.BundleJSON))
		if derr != nil {
			t.Fatal(derr)
		}
		vs, serr := req.VerifySignatures(doc.ChainID)
		if serr == nil {
			serr = vs.CheckPayload()
		}
		if serr == nil {
			t.Fatalf("VerifySignatures and CheckPayload accepted a request Verify rejects with %s", v.ExpectedError)
		}
		return
	}
	if err != nil {
		t.Fatalf("valid request rejected: %v", err)
	}
	p := got.Proposal
	if p.StructHash().Hex() != v.StructHash || p.Digest(doc.ChainID).Hex() != v.Digest {
		t.Errorf("structHash or digest differs")
	}
	if string(got.Payload) != v.Payload || PayloadHash(got.Payload).Hex() != v.PayloadHash {
		t.Errorf("payload or payloadHash differs")
	}
	v.State.check(t)
	if p.StateHash.Hex() != v.State.StateHash || p.BasedOnBlock != mustUint(t, v.State.BasedOnBlock) {
		t.Errorf("signed stateHash or basedOnBlock differs from the state vector")
	}
	// StateInputs names exactly the grants, tokens and adapters the state vector reads.
	ids, tokens, adapters := StateInputs(got.Parsed)
	gs, ts, as := v.State.parse(t)
	if len(ids) != len(gs) || len(tokens) != len(ts) || len(adapters) != len(as) {
		t.Fatalf("StateInputs lists %d grants, %d tokens, %d adapters; state has %d, %d, %d",
			len(ids), len(tokens), len(adapters), len(gs), len(ts), len(as))
	}
	for i := range ids {
		if ids[i].Cmp(gs[i].GrantID) != 0 {
			t.Errorf("grant %d differs", i)
		}
	}
	for i := range tokens {
		if tokens[i] != ts[i].Token {
			t.Errorf("token %d differs", i)
		}
	}
	for i := range adapters {
		if adapters[i] != as[i].Adapter {
			t.Errorf("adapter %d differs", i)
		}
	}
	if (p.Proposer != p.Operator) != (got.Authorization != nil) {
		t.Errorf("authorization presence does not match the proposer")
	}
	checkLink(t, doc, InboxPath, v)
	req, err := DecodeProposalRequest([]byte(v.BundleJSON))
	if err != nil {
		t.Fatal(err)
	}
	signed, err := SignProposal(doc.ChainID, p, got.Payload, keys[p.Proposer], req.Authorization)
	if err != nil {
		t.Fatal(err)
	}
	link, b, err := InboxLink(doc.AppBaseURL, signed)
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != v.BundleJSON || link != v.Link || signed.Signature != v.Signature.Hex {
		t.Errorf("SignProposal is not byte-equal to the vector\n got %s\nwant %s", b, v.BundleJSON)
	}
}

func mustUint(t *testing.T, s string) uint64 {
	t.Helper()
	v, err := parseUint64(s)
	if err != nil {
		t.Fatal(err)
	}
	return v
}

// TestEmbeddedSchemasMatchSpec keeps the embedded copies equal to the files under schemas/.
func TestEmbeddedSchemasMatchSpec(t *testing.T) {
	for _, name := range []string{"proposal.permit.grant.v1.schema.json", "proposal.permit.change.v1.schema.json",
		"proposal.permit.revoke.v1.schema.json", "proposal.adapter.enable.v1.schema.json"} {
		embedded, err := schemaFS.ReadFile("schemas/" + name)
		if err != nil {
			t.Fatal(err)
		}
		spec, err := os.ReadFile(filepath.Join(schemasDir, "byo", name))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(embedded, spec) {
			t.Errorf("schemas/%s differs from schemas/byo/%s; copy it again", name, name)
		}
	}
	// Only hold.v2's $defs matter here: the proposal schemas reference $defs/reason.
	defs := func(b []byte) string {
		var d struct {
			Defs json.RawMessage `json:"$defs"`
		}
		if err := json.Unmarshal(b, &d); err != nil {
			t.Fatal(err)
		}
		var buf bytes.Buffer
		if err := json.Compact(&buf, d.Defs); err != nil {
			t.Fatal(err)
		}
		return buf.String()
	}
	embedded, err := schemaFS.ReadFile("schemas/hold.v2.schema.json")
	if err != nil {
		t.Fatal(err)
	}
	spec, err := os.ReadFile(filepath.Join(schemasDir, "reports", "payloads", "hold.v2.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	if defs(embedded) != defs(spec) {
		t.Error("schemas/hold.v2.schema.json $defs differ from schemas/reports/payloads; copy it again")
	}
	words, err := os.ReadFile(filepath.Join(schemasDir, "byo", "wordlist.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(words, wordlistJSON) {
		t.Error("wordlist.json differs from schemas/byo/wordlist.json; copy it again")
	}
}

// TestWordlistRules checks the rules in wordlist.json: 256 distinct sorted lowercase words of 3 to 8 letters, none a
// prefix of another, and no Farmhand or brand name or part of one, such as Hopper or Stock Trader.
func TestWordlistRules(t *testing.T) {
	w := Words()
	for i, a := range w {
		if len(a) < 3 || len(a) > 8 || strings.Trim(a, "abcdefghijklmnopqrstuvwxyz") != "" {
			t.Errorf("word %q is not 3 to 8 lowercase letters", a)
		}
		if i > 0 && w[i-1] >= a {
			t.Errorf("words are not sorted and distinct at %q", a)
		}
		for _, b := range w {
			if a != b && strings.HasPrefix(b, a) {
				t.Errorf("%q is a prefix of %q", a, b)
			}
		}
		for _, n := range []string{"frog", "farm", "farmhand", "chip", "trench", "digger", "weathervane", "newsgate",
			"balancer", "hopper", "stock", "trader", "mechanic", "hedera", "base"} {
			if a == n {
				t.Errorf("word %q is a Farmhand or brand name", a)
			}
		}
	}
}

func TestCheckTime(t *testing.T) {
	v := VerifiedPairing{Pairing: Pairing{IssuedAt: 1000, ExpiresAt: 2000}}
	for _, c := range []struct {
		now  uint64
		want string
	}{{699, CodeClockSkew}, {700, ""}, {1500, ""}, {2000, ""}, {2001, CodeExpired}} {
		if got := CodeOf(v.CheckTime(c.now)); got != c.want {
			t.Errorf("now %d: got %q, want %q", c.now, got, c.want)
		}
	}
}

// TestRejectsUnknownAndRecasedMembers covers the strict decoder: unknown members, members that differ only in case,
// and repeated members are malformed.
func TestRejectsUnknownAndRecasedMembers(t *testing.T) {
	doc := loadVectors(t)
	var good string
	for _, c := range doc.Cases {
		if c.Name == "pairing-no-initial-proposal" {
			good = c.Vector.BundleJSON
		}
	}
	for name, b := range map[string]string{
		"unknown":  strings.Replace(good, `"schemaVersion":"1"`, `"schemaVersion":"1","calldata":"0x00"`, 1),
		"recased":  strings.Replace(good, `"operatorSignature"`, `"OperatorSignature"`, 1),
		"repeated": strings.Replace(good, `"schemaVersion":"1"`, `"schemaVersion":"1","schemaVersion":"1"`, 1),
		"array":    "[" + good + "]",
	} {
		if _, err := VerifyPairingBundle([]byte(b), doc.ChainID); CodeOf(err) != CodeMalformed {
			t.Errorf("%s: got %v, want malformed", name, err)
		}
	}
	if _, err := VerifyPairingBundle([]byte(good), 84532); CodeOf(err) != CodeChainMismatch {
		t.Errorf("other chain: got %v, want chain-mismatch", err)
	}
}

// TestSignRefusesWrongKeys checks that the signers refuse keys that do not match the message.
func TestSignRefusesWrongKeys(t *testing.T) {
	op, rep, other := devKey(t, 1), devKey(t, 2), devKey(t, 3)
	p := Pairing{Vault: common.HexToAddress("0xc27ee903d5dba3bb844a3aa15f303231ed9a1272"),
		Operator: crypto.PubkeyToAddress(op.PublicKey), Reporter: crypto.PubkeyToAddress(rep.PublicKey),
		IssuedAt: 1000, ExpiresAt: 2000}
	if _, err := SignPairing(296, p, other, rep, nil); err == nil {
		t.Error("SignPairing accepted a wrong operator key")
	}
	if _, err := SignPairing(296, p, op, other, nil); err == nil {
		t.Error("SignPairing accepted a wrong reporter key")
	}
	p.ExpiresAt = 1000 + MaxPairingLifetime + 1
	if _, err := SignPairing(296, p, op, rep, nil); CodeOf(err) != CodeBadExpiry {
		t.Errorf("SignPairing signed a 24 h + 1 s pairing: %v", err)
	}
	q := Proposal{Vault: p.Vault, Operator: p.Operator, Proposer: p.Operator, Nonce: 1, IssuedAt: 1000, ExpiresAt: 2000,
		Kind: KindPermitRevoke}
	if _, err := SignProposal(296, q, []byte(`{"schemaVersion":"1","kind":"permit.revoke","grantIds":["1"]}`), rep, nil); err == nil {
		t.Error("SignProposal accepted a key that is not the proposer")
	}
	// A reporter proposal without the operator's authorization is refused before it leaves the signer.
	q.Proposer = p.Reporter
	_, err := SignProposal(296, q, []byte(`{"schemaVersion":"1","kind":"permit.revoke","grantIds":["1"]}`), rep, nil)
	if CodeOf(err) != CodeReporterNotAuthorized {
		t.Errorf("got %v, want reporter-not-authorized", err)
	}
	// An authorization for another reporter does not cover the proposer.
	auth, err := report.SignAuthorization(296, report.Authorization{Vault: p.Vault, GrantID: big.NewInt(1),
		Operator: p.Operator, Reporter: crypto.PubkeyToAddress(other.PublicKey), Nonce: 1, ExpiresAt: 5000}, op)
	if err != nil {
		t.Fatal(err)
	}
	_, err = SignProposal(296, q, []byte(`{"schemaVersion":"1","kind":"permit.revoke","grantIds":["1"]}`), rep, &auth)
	if CodeOf(err) != CodeReporterNotAuthorized {
		t.Errorf("got %v, want reporter-not-authorized", err)
	}
	// A reporter authorized on grant 1 may revoke grant 1, but not grant 2 or grants 1 and 2 together.
	auth, err = report.SignAuthorization(296, report.Authorization{Vault: p.Vault, GrantID: big.NewInt(1),
		Operator: p.Operator, Reporter: p.Reporter, Nonce: 2, ExpiresAt: 5000}, op)
	if err != nil {
		t.Fatal(err)
	}
	for payload, want := range map[string]string{
		`{"schemaVersion":"1","kind":"permit.revoke","grantIds":["1"]}`:     "",
		`{"schemaVersion":"1","kind":"permit.revoke","grantIds":["2"]}`:     CodeReporterNotAuthorized,
		`{"schemaVersion":"1","kind":"permit.revoke","grantIds":["1","2"]}`: CodeReporterNotAuthorized,
	} {
		if _, err := SignProposal(296, q, []byte(payload), rep, &auth); CodeOf(err) != want {
			t.Errorf("%s: got %v, want %q", payload, err, want)
		}
	}
}
