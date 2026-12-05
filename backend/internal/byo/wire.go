package byo

import (
	"bytes"
	"crypto/ecdsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math/big"
	"strconv"
	"strings"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

// PairingMessage is the JSON form of an AgentPairing. Integers are decimal strings.
type PairingMessage struct {
	Vault               string `json:"vault"`
	Operator            string `json:"operator"`
	Reporter            string `json:"reporter"`
	IssuedAt            string `json:"issuedAt"`
	ExpiresAt           string `json:"expiresAt"`
	InitialProposalHash string `json:"initialProposalHash"`
	PlaybookHash        string `json:"playbookHash"`
}

// PairingBundle is the pairing link's fragment, pairing-bundle.v1. InitialProposalBase64 carries the exact bytes of
// the embedded permit.grant payload; it is absent exactly when initialProposalHash is zero. A bundle carries no agent
// prose (PLAN D2): everything the pairing page shows is a typed field covered by both signatures.
type PairingBundle struct {
	SchemaVersion         string         `json:"schemaVersion"`
	ChainID               uint64         `json:"chainId"`
	Pairing               PairingMessage `json:"pairing"`
	OperatorSignature     string         `json:"operatorSignature"`
	ReporterSignature     string         `json:"reporterSignature"`
	InitialProposalBase64 string         `json:"initialProposalBase64,omitempty"`
}

// ProposalMessage is the JSON form of an AgentProposal. Integers are decimal strings.
type ProposalMessage struct {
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

// ProposalRequest is the inbox link's fragment and the future POST /v1/byo/proposals body, proposal-request.v1.
// Authorization is the operator-signed ReporterAuthorization (authorization-request.v1) that lets a reporter
// propose; it is present exactly when proposer differs from operator.
type ProposalRequest struct {
	SchemaVersion string                       `json:"schemaVersion"`
	ChainID       uint64                       `json:"chainId"`
	Proposal      ProposalMessage              `json:"proposal"`
	PayloadBase64 string                       `json:"payloadBase64"`
	Signature     string                       `json:"signature"`
	Authorization *report.AuthorizationRequest `json:"authorization,omitempty"`
}

var (
	pairingAllowed = keySet("schemaVersion", "chainId", "pairing", "operatorSignature", "reporterSignature",
		"initialProposalBase64",
		"vault", "operator", "reporter", "issuedAt", "expiresAt", "initialProposalHash", "playbookHash")
	pairingRequired = [][]string{{"schemaVersion"}, {"chainId"}, {"operatorSignature"}, {"reporterSignature"},
		{"pairing", "vault"}, {"pairing", "operator"}, {"pairing", "reporter"}, {"pairing", "issuedAt"},
		{"pairing", "expiresAt"}, {"pairing", "initialProposalHash"}, {"pairing", "playbookHash"}}
	proposalAllowed = keySet("schemaVersion", "chainId", "proposal", "payloadBase64", "signature", "authorization",
		"vault", "operator", "proposer", "nonce", "issuedAt", "expiresAt", "kind", "payloadHash", "playbookHash",
		"basedOnBlock", "stateHash", "grantId", "reporter")
	proposalRequired = [][]string{{"schemaVersion"}, {"chainId"}, {"payloadBase64"}, {"signature"},
		{"proposal", "vault"}, {"proposal", "operator"}, {"proposal", "proposer"}, {"proposal", "nonce"},
		{"proposal", "issuedAt"}, {"proposal", "expiresAt"}, {"proposal", "kind"}, {"proposal", "payloadHash"},
		{"proposal", "playbookHash"}, {"proposal", "basedOnBlock"}, {"proposal", "stateHash"}}
)

// Message returns the JSON form of p, with lowercase addresses and hashes.
func (p Pairing) Message() PairingMessage {
	return PairingMessage{
		Vault:               addrString(p.Vault),
		Operator:            addrString(p.Operator),
		Reporter:            addrString(p.Reporter),
		IssuedAt:            uintString(p.IssuedAt),
		ExpiresAt:           uintString(p.ExpiresAt),
		InitialProposalHash: lowerHex(p.InitialProposalHash[:]),
		PlaybookHash:        lowerHex(p.PlaybookHash[:]),
	}
}

// Message returns the JSON form of p, with lowercase addresses and hashes.
func (p Proposal) Message() ProposalMessage {
	return ProposalMessage{
		Vault:        addrString(p.Vault),
		Operator:     addrString(p.Operator),
		Proposer:     addrString(p.Proposer),
		Nonce:        uintString(p.Nonce),
		IssuedAt:     uintString(p.IssuedAt),
		ExpiresAt:    uintString(p.ExpiresAt),
		Kind:         p.Kind,
		PayloadHash:  lowerHex(p.PayloadHash[:]),
		PlaybookHash: lowerHex(p.PlaybookHash[:]),
		BasedOnBlock: uintString(p.BasedOnBlock),
		StateHash:    lowerHex(p.StateHash[:]),
	}
}

func uintString(v uint64) string { return strconv.FormatUint(v, 10) }

// Parse converts the JSON form to a Pairing.
func (m PairingMessage) Parse() (Pairing, error) {
	var p Pairing
	var err error
	if p.Vault, err = parseAddress(m.Vault); err != nil {
		return p, err
	}
	if p.Operator, err = parseAddress(m.Operator); err != nil {
		return p, err
	}
	if p.Reporter, err = parseAddress(m.Reporter); err != nil {
		return p, err
	}
	if p.IssuedAt, err = parseUint64(m.IssuedAt); err != nil {
		return p, err
	}
	if p.ExpiresAt, err = parseUint64(m.ExpiresAt); err != nil {
		return p, err
	}
	if p.InitialProposalHash, err = parseBytes32(m.InitialProposalHash); err != nil {
		return p, err
	}
	if p.PlaybookHash, err = parseBytes32(m.PlaybookHash); err != nil {
		return p, err
	}
	return p, nil
}

// Parse converts the JSON form to a Proposal.
func (m ProposalMessage) Parse() (Proposal, error) {
	var p Proposal
	var err error
	if p.Vault, err = parseAddress(m.Vault); err != nil {
		return p, err
	}
	if p.Operator, err = parseAddress(m.Operator); err != nil {
		return p, err
	}
	if p.Proposer, err = parseAddress(m.Proposer); err != nil {
		return p, err
	}
	if p.Nonce, err = parseUint64(m.Nonce); err != nil {
		return p, err
	}
	if p.IssuedAt, err = parseUint64(m.IssuedAt); err != nil {
		return p, err
	}
	if p.ExpiresAt, err = parseUint64(m.ExpiresAt); err != nil {
		return p, err
	}
	p.Kind = m.Kind
	if p.PayloadHash, err = parseBytes32(m.PayloadHash); err != nil {
		return p, err
	}
	if p.PlaybookHash, err = parseBytes32(m.PlaybookHash); err != nil {
		return p, err
	}
	if p.BasedOnBlock, err = parseUint64(m.BasedOnBlock); err != nil {
		return p, err
	}
	if p.StateHash, err = parseBytes32(m.StateHash); err != nil {
		return p, err
	}
	return p, nil
}

// VerifiedPairing is a pairing bundle that passed VerifyPairingBundle.
type VerifiedPairing struct {
	ChainID uint64
	Pairing Pairing
	// InitialProposal is the embedded permit.grant payload bytes, or nil. Initial is its checked form.
	InitialProposal []byte
	Initial         *Payload
	Fingerprint     Fingerprint
}

// VerifiedProposal is a proposal request that passed VerifyProposalRequest.
type VerifiedProposal struct {
	ChainID  uint64
	Proposal Proposal
	Payload  []byte
	Parsed   Payload
	// Authorization is the verified ReporterAuthorization when the proposer is a reporter, else nil. The caller must
	// still check on chain that its grant is live and belongs to the operator, and that no higher nonce revoked it.
	Authorization *report.VerifiedAuthorization
}

// DecodePairingBundle strictly decodes pairing bundle JSON. It does not verify anything.
func DecodePairingBundle(b []byte) (PairingBundle, error) {
	var pb PairingBundle
	if err := decodeStrict(b, pairingAllowed, pairingRequired, &pb); err != nil {
		return PairingBundle{}, err
	}
	return pb, nil
}

// DecodeProposalRequest strictly decodes proposal request JSON. It does not verify anything.
func DecodeProposalRequest(b []byte) (ProposalRequest, error) {
	var req ProposalRequest
	if err := decodeStrict(b, proposalAllowed, proposalRequired, &req); err != nil {
		return ProposalRequest{}, err
	}
	return req, nil
}

// VerifyPairingBundle decodes and verifies pairing bundle JSON for the chain the verifier is on. The checks run in
// this order, and the first failure is returned: strict decoding (malformed), schemaVersion and chainId
// (chain-mismatch), field formats (malformed), operator != reporter (operator-equals-reporter), zero playbookHash
// (nonzero-playbook), issuedAt < expiresAt <= issuedAt + 24 h (bad-expiry), the embedded initial proposal against
// initialProposalHash (payload-hash-mismatch) and the permit.grant rules (payload-invalid), then the operator
// signature and the reporter signature (bad-signature, signer-mismatch).
//
// Time against the verifier's clock is checked separately with CheckTime. Chain state (operator is not the owner,
// the vault, a house operator, or a contract) is the caller's.
func VerifyPairingBundle(b []byte, chainID uint64) (VerifiedPairing, error) {
	pb, err := DecodePairingBundle(b)
	if err != nil {
		return VerifiedPairing{}, err
	}
	return pb.Verify(chainID)
}

// Verify checks a decoded bundle. See VerifyPairingBundle.
func (pb PairingBundle) Verify(chainID uint64) (VerifiedPairing, error) {
	if pb.SchemaVersion != SchemaVersion {
		return VerifiedPairing{}, malformed("unsupported schemaVersion")
	}
	if pb.ChainID != chainID {
		return VerifiedPairing{}, reject(CodeChainMismatch, "bundle is for another chain")
	}
	p, err := pb.Pairing.Parse()
	if err != nil {
		return VerifiedPairing{}, err
	}
	opSig, err := parseSignature(pb.OperatorSignature)
	if err != nil {
		return VerifiedPairing{}, err
	}
	repSig, err := parseSignature(pb.ReporterSignature)
	if err != nil {
		return VerifiedPairing{}, err
	}
	if p.Operator == p.Reporter {
		return VerifiedPairing{}, reject(CodeOperatorEqualsReporter, "operator and reporter must differ")
	}
	if p.Operator == (common.Address{}) || p.Reporter == (common.Address{}) || p.Vault == (common.Address{}) {
		return VerifiedPairing{}, malformed("vault, operator, and reporter must not be the zero address")
	}
	if p.PlaybookHash != (common.Hash{}) {
		return VerifiedPairing{}, reject(CodeNonzeroPlaybook, "playbookHash must be zero until playbook v1")
	}
	if p.ExpiresAt <= p.IssuedAt || p.ExpiresAt-p.IssuedAt > MaxPairingLifetime {
		return VerifiedPairing{}, reject(CodeBadExpiry, "expiresAt must be after issuedAt and at most 24 h later")
	}
	v := VerifiedPairing{ChainID: chainID, Pairing: p}
	switch {
	case pb.InitialProposalBase64 == "" && p.InitialProposalHash != (common.Hash{}):
		return VerifiedPairing{}, reject(CodePayloadHashMismatch, "initialProposalHash is set but no proposal is embedded")
	case pb.InitialProposalBase64 != "":
		payload, err := decodePayload(pb.InitialProposalBase64)
		if err != nil {
			return VerifiedPairing{}, err
		}
		if PayloadHash(payload) != p.InitialProposalHash {
			return VerifiedPairing{}, reject(CodePayloadHashMismatch, "keccak256 of the embedded proposal differs from initialProposalHash")
		}
		parsed, err := ValidatePayload(KindPermitGrant, payload)
		if err != nil {
			return VerifiedPairing{}, err
		}
		v.InitialProposal, v.Initial = payload, &parsed
	}
	d := p.Digest(chainID)
	if err := recoverAs(d, opSig, p.Operator, "operator"); err != nil {
		return VerifiedPairing{}, err
	}
	if err := recoverAs(d, repSig, p.Reporter, "reporter"); err != nil {
		return VerifiedPairing{}, err
	}
	v.Fingerprint = FingerprintOf(chainID, p.Vault, p.Operator, p.Reporter)
	return v, nil
}

// CheckTime checks the pairing against the verifier's clock in unix seconds: issuedAt at most MaxClockSkew ahead
// (clock-skew) and now not after expiresAt (expired).
func (v VerifiedPairing) CheckTime(now uint64) error {
	return checkTime(v.Pairing.IssuedAt, v.Pairing.ExpiresAt, now)
}

// CheckTime checks the proposal against the verifier's clock. See VerifiedPairing.CheckTime.
func (v VerifiedProposal) CheckTime(now uint64) error {
	return checkTime(v.Proposal.IssuedAt, v.Proposal.ExpiresAt, now)
}

func checkTime(issuedAt, expiresAt, now uint64) error {
	if issuedAt > now+MaxClockSkew {
		return reject(CodeClockSkew, "issuedAt is in the future")
	}
	if now > expiresAt {
		return reject(CodeExpired, "the link has expired")
	}
	return nil
}

// VerifyProposalRequest decodes and verifies proposal request JSON for the chain the verifier is on. The checks run
// in this order: strict decoding (malformed), schemaVersion and chainId (chain-mismatch), field formats (malformed),
// kind (unknown-kind), zero playbookHash (nonzero-playbook), nonce >= 1 (malformed), issuedAt < expiresAt <=
// issuedAt + 72 h (bad-expiry), the payload against payloadHash (payload-too-large, payload-hash-mismatch) and its
// kind's rules (payload-invalid), the signature (bad-signature, signer-mismatch), and for a reporter proposer the
// embedded ReporterAuthorization (reporter-not-authorized).
//
// Time is checked separately with CheckTime, and stateHash is compared with live chain state by the caller.
func VerifyProposalRequest(b []byte, chainID uint64) (VerifiedProposal, error) {
	req, err := DecodeProposalRequest(b)
	if err != nil {
		return VerifiedProposal{}, err
	}
	return req.Verify(chainID)
}

// Claims parses a decoded request without any signature or payload work: schemaVersion and chainId (chain-mismatch),
// field formats (malformed), kind (unknown-kind), an adapter.enable signed by anyone but the operator
// (reporter-not-authorized), zero playbookHash (nonzero-playbook), nonce >= 1 (malformed), and
// issuedAt < expiresAt <= issuedAt + 72 h (bad-expiry). The result is unauthenticated: an ingest uses it only to
// refuse a request cheaply before it verifies the signature (VerifySignatures).
func (req ProposalRequest) Claims(chainID uint64) (Proposal, report.Signature, error) {
	if req.SchemaVersion != SchemaVersion {
		return Proposal{}, report.Signature{}, malformed("unsupported schemaVersion")
	}
	if req.ChainID != chainID {
		return Proposal{}, report.Signature{}, reject(CodeChainMismatch, "request is for another chain")
	}
	p, err := req.Proposal.Parse()
	if err != nil {
		return Proposal{}, report.Signature{}, err
	}
	sig, err := parseSignature(req.Signature)
	if err != nil {
		return Proposal{}, report.Signature{}, err
	}
	if p.Vault == (common.Address{}) || p.Operator == (common.Address{}) || p.Proposer == (common.Address{}) {
		return Proposal{}, report.Signature{}, malformed("vault, operator, and proposer must not be the zero address")
	}
	if !ValidKind(p.Kind) {
		return Proposal{}, report.Signature{}, reject(CodeUnknownKind, "kind is not a proposal kind")
	}
	// A reporter speaks only for the grant it is authorized on. adapter.enable is a vault-level request that names no
	// grant, so only the operator may sign it.
	if p.Kind == KindAdapterEnable && p.Proposer != p.Operator {
		return Proposal{}, report.Signature{}, reject(CodeReporterNotAuthorized, "only the operator may propose adapter.enable")
	}
	if p.PlaybookHash != (common.Hash{}) {
		return Proposal{}, report.Signature{}, reject(CodeNonzeroPlaybook, "playbookHash must be zero until playbook v1")
	}
	if p.Nonce == 0 {
		return Proposal{}, report.Signature{}, malformed("nonce must be at least 1")
	}
	if p.ExpiresAt <= p.IssuedAt || p.ExpiresAt-p.IssuedAt > MaxProposalLifetime {
		return Proposal{}, report.Signature{}, reject(CodeBadExpiry, "expiresAt must be after issuedAt and at most 72 h later")
	}
	return p, sig, nil
}

// VerifySignatures is the ingest's order of Verify, with the signatures before the deep payload rules (Codex I1,
// Gemini I-5): Claims, the payload bytes against payloadHash (payload-too-large, payload-hash-mismatch), the
// proposer's signature (bad-signature, signer-mismatch), and for a reporter proposer the embedded
// ReporterAuthorization (reporter-not-authorized). The result has no Parsed payload yet: call CheckPayload before
// using it. A request that fails both a signature and a payload rule gets the signature code here and the payload
// code from Verify; both refuse it.
func (req ProposalRequest) VerifySignatures(chainID uint64) (VerifiedProposal, error) {
	p, sig, err := req.Claims(chainID)
	if err != nil {
		return VerifiedProposal{}, err
	}
	payload, err := decodePayload(req.PayloadBase64)
	if err != nil {
		return VerifiedProposal{}, err
	}
	if PayloadHash(payload) != p.PayloadHash {
		return VerifiedProposal{}, reject(CodePayloadHashMismatch, "keccak256 of the payload differs from payloadHash")
	}
	if err := recoverAs(p.Digest(chainID), sig, p.Proposer, "proposer"); err != nil {
		return VerifiedProposal{}, err
	}
	v := VerifiedProposal{ChainID: chainID, Proposal: p, Payload: payload}
	if p.Proposer == p.Operator {
		if req.Authorization != nil {
			return VerifiedProposal{}, malformed("authorization is only for a reporter proposer")
		}
		return v, nil
	}
	if req.Authorization == nil {
		return VerifiedProposal{}, reject(CodeReporterNotAuthorized, "a reporter proposer needs the operator's authorization")
	}
	va, err := req.Authorization.Verify()
	if err != nil {
		return VerifiedProposal{}, reject(CodeReporterNotAuthorized, "the authorization does not verify")
	}
	a := va.Authorization
	if va.ChainID != chainID || a.Vault != p.Vault || a.Operator != p.Operator || a.IsRevocation() ||
		a.Reporter != p.Proposer || p.IssuedAt > a.ExpiresAt {
		return VerifiedProposal{}, reject(CodeReporterNotAuthorized, "the authorization does not cover this proposer")
	}
	v.Authorization = &va
	return v, nil
}

// CheckPayload completes VerifySignatures: the payload against its kind's schema and rules (payload-invalid), and for
// a reporter proposer that every grant the proposal replaces or revokes is the reporter's (reporter-not-authorized).
// It sets Parsed.
func (v *VerifiedProposal) CheckPayload() error {
	parsed, err := ValidatePayload(v.Proposal.Kind, v.Payload)
	if err != nil {
		return err
	}
	if err := checkAdapterEnvelope(parsed.Adapter, v.ChainID, v.Proposal.Vault); err != nil {
		return err
	}
	if v.Authorization != nil {
		for _, id := range append(append([]*big.Int{}, parsed.ReplaceGrantIDs...), parsed.GrantIDs...) {
			if id.Cmp(v.Authorization.Authorization.GrantID) != 0 {
				return reject(CodeReporterNotAuthorized, "the reporter is authorized for another grant")
			}
		}
	}
	v.Parsed = parsed
	return nil
}

// Verify checks a decoded request. See VerifyProposalRequest.
func (req ProposalRequest) Verify(chainID uint64) (VerifiedProposal, error) {
	p, sig, err := req.Claims(chainID)
	if err != nil {
		return VerifiedProposal{}, err
	}
	payload, err := decodePayload(req.PayloadBase64)
	if err != nil {
		return VerifiedProposal{}, err
	}
	if PayloadHash(payload) != p.PayloadHash {
		return VerifiedProposal{}, reject(CodePayloadHashMismatch, "keccak256 of the payload differs from payloadHash")
	}
	parsed, err := ValidatePayload(p.Kind, payload)
	if err != nil {
		return VerifiedProposal{}, err
	}
	if err := checkAdapterEnvelope(parsed.Adapter, chainID, p.Vault); err != nil {
		return VerifiedProposal{}, err
	}
	if err := recoverAs(p.Digest(chainID), sig, p.Proposer, "proposer"); err != nil {
		return VerifiedProposal{}, err
	}
	v := VerifiedProposal{ChainID: chainID, Proposal: p, Payload: payload, Parsed: parsed}
	if p.Proposer == p.Operator {
		if req.Authorization != nil {
			return VerifiedProposal{}, malformed("authorization is only for a reporter proposer")
		}
		return v, nil
	}
	if req.Authorization == nil {
		return VerifiedProposal{}, reject(CodeReporterNotAuthorized, "a reporter proposer needs the operator's authorization")
	}
	va, err := req.Authorization.Verify()
	if err != nil {
		return VerifiedProposal{}, reject(CodeReporterNotAuthorized, "the authorization does not verify")
	}
	a := va.Authorization
	if va.ChainID != chainID || a.Vault != p.Vault || a.Operator != p.Operator || a.IsRevocation() ||
		a.Reporter != p.Proposer || p.IssuedAt > a.ExpiresAt {
		return VerifiedProposal{}, reject(CodeReporterNotAuthorized, "the authorization does not cover this proposer")
	}
	// A reporter speaks for the one grant it is authorized on: every grant a permit.change replaces or a
	// permit.revoke ends must be that grant. A permit.grant names no existing grant.
	for _, id := range append(append([]*big.Int{}, parsed.ReplaceGrantIDs...), parsed.GrantIDs...) {
		if id.Cmp(a.GrantID) != 0 {
			return VerifiedProposal{}, reject(CodeReporterNotAuthorized, "the reporter is authorized for another grant")
		}
	}
	v.Authorization = &va
	return v, nil
}

func parseSignature(s string) (report.Signature, error) {
	sig, err := report.ParseSignature(s)
	if err != nil {
		return sig, malformed("signature must be 65 bytes of 0x-prefixed lowercase hex")
	}
	return sig, nil
}

func recoverAs(d common.Hash, sig report.Signature, want common.Address, role string) error {
	got, err := report.Recover(d, sig)
	if err != nil {
		return reject(CodeBadSignature, "%s signature is not a canonical low-s signature", role)
	}
	if got != want {
		return reject(CodeSignerMismatch, "%s signature does not recover to the %s", role, role)
	}
	return nil
}

// SignPairing signs p with both keys and returns the bundle. When initialProposal is not nil it must be a valid
// permit.grant payload; p.InitialProposalHash is set from it. The result passes Verify, or SignPairing returns the
// error Verify would.
func SignPairing(chainID uint64, p Pairing, operatorKey, reporterKey *ecdsa.PrivateKey, initialProposal []byte) (PairingBundle, error) {
	if operatorKey == nil || crypto.PubkeyToAddress(operatorKey.PublicKey) != p.Operator {
		return PairingBundle{}, errors.New("byo: operator key does not match the pairing's operator")
	}
	if reporterKey == nil || crypto.PubkeyToAddress(reporterKey.PublicKey) != p.Reporter {
		return PairingBundle{}, errors.New("byo: reporter key does not match the pairing's reporter")
	}
	pb := PairingBundle{SchemaVersion: SchemaVersion, ChainID: chainID}
	p.InitialProposalHash = common.Hash{}
	if initialProposal != nil {
		p.InitialProposalHash = PayloadHash(initialProposal)
		pb.InitialProposalBase64 = base64.StdEncoding.EncodeToString(initialProposal)
	}
	d := p.Digest(chainID)
	opSig, err := sign(d, operatorKey)
	if err != nil {
		return PairingBundle{}, err
	}
	repSig, err := sign(d, reporterKey)
	if err != nil {
		return PairingBundle{}, err
	}
	pb.Pairing, pb.OperatorSignature, pb.ReporterSignature = p.Message(), opSig.Hex(), repSig.Hex()
	if _, err := pb.Verify(chainID); err != nil {
		return PairingBundle{}, err
	}
	return pb, nil
}

// SignProposal sets p.PayloadHash from payload, signs p with key, which must be p.Proposer, and returns the request.
// A reporter proposer passes the operator's authorization request; an operator proposer passes nil. The result
// passes Verify, or SignProposal returns the error Verify would.
func SignProposal(chainID uint64, p Proposal, payload []byte, key *ecdsa.PrivateKey,
	authorization *report.AuthorizationRequest) (ProposalRequest, error) {
	if key == nil || crypto.PubkeyToAddress(key.PublicKey) != p.Proposer {
		return ProposalRequest{}, errors.New("byo: signing key is not the proposal's proposer")
	}
	p.PayloadHash = PayloadHash(payload)
	sig, err := sign(p.Digest(chainID), key)
	if err != nil {
		return ProposalRequest{}, err
	}
	req := ProposalRequest{
		SchemaVersion: SchemaVersion,
		ChainID:       chainID,
		Proposal:      p.Message(),
		PayloadBase64: base64.StdEncoding.EncodeToString(payload),
		Signature:     sig.Hex(),
		Authorization: authorization,
	}
	if _, err := req.Verify(chainID); err != nil {
		return ProposalRequest{}, err
	}
	return req, nil
}

// Link paths on the app. The app exports with trailing slashes, and fragments never reach a server.
const (
	PairPath  = "/agents/pair/"
	InboxPath = "/inbox/"
)

// Link returns appBaseURL + path + "#" + the unpadded base64url encoding of the bundle's exact JSON bytes.
func Link(appBaseURL, path string, bundleJSON []byte) string {
	return strings.TrimRight(appBaseURL, "/") + path + "#" + base64.RawURLEncoding.EncodeToString(bundleJSON)
}

// PairingLink marshals pb and returns its pairing link.
func PairingLink(appBaseURL string, pb PairingBundle) (string, []byte, error) {
	b, err := marshal(pb)
	if err != nil {
		return "", nil, err
	}
	return Link(appBaseURL, PairPath, b), b, nil
}

// InboxLink marshals req and returns its inbox link.
func InboxLink(appBaseURL string, req ProposalRequest) (string, []byte, error) {
	b, err := marshal(req)
	if err != nil {
		return "", nil, err
	}
	return Link(appBaseURL, InboxPath, b), b, nil
}

// marshal is compact JSON without HTML escaping, the bytes schemas/byo/gen writes into bundleJSON.
func marshal(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// DecodeFragment returns the bundle JSON bytes carried by a link fragment, with or without the leading "#". It
// accepts only unpadded base64url and enforces MaxBundleBytes.
func DecodeFragment(fragment string) ([]byte, error) {
	fragment = strings.TrimPrefix(fragment, "#")
	if base64.RawURLEncoding.DecodedLen(len(fragment)) > MaxBundleBytes {
		return nil, reject(CodePayloadTooLarge, "bundle is too large")
	}
	b, err := base64.RawURLEncoding.Strict().DecodeString(fragment)
	if err != nil {
		return nil, malformed("fragment is not unpadded base64url")
	}
	return b, nil
}
