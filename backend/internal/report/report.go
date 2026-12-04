// Package report implements the Frog Farm report specification in schemas/reports: the EIP-712 ReporterAuthorization
// and FarmhandReport messages, their digests, signing and verification, the ingest envelopes, and the payload byte
// checks. The backend reporter and the indexer both use it, so they agree on every hash and error code.
//
// SignReport and VerifyReport check payload bytes only with CheckPayload, not against the kind's JSON Schema. Callers
// must run the kind-schema check themselves before signing or accepting a payload: the backend reporter runs
// ValidatePayload on every payload it builds, before reserving a sequence and calling SignReport
// (internal/reporter builder.finish), and the indexer runs its embedded JSON Schemas after verifying the signatures
// and before storing (internal/indexer/ingest PayloadValidator.Validate, called from Handler.report).
//
// Hashing is written out by hand for the two fixed types instead of going through a generic typed-data encoder.
// schemas/reports/vectors.json, produced independently with go-ethereum's apitypes and cross-checked with cast, pins
// the results.
package report

import (
	"crypto/ecdsa"
	"errors"
	"fmt"
	"math/big"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/math"
	"github.com/ethereum/go-ethereum/crypto"
)

// Domain names and version, as in schemas/reports/eip712.json.
const (
	AuthorizationDomainName = "Frog Farm Reporter Authorization"
	ReportDomainName        = "Frog Farm Report"
	DomainVersion           = "1"
)

// EIP-712 type strings. Field order is part of the specification.
const (
	DomainType        = "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
	AuthorizationType = "ReporterAuthorization(address vault,uint256 grantId,address operator,address reporter,uint64 nonce,uint64 expiresAt)"
	ReportType        = "FarmhandReport(address vault,uint256 grantId,address operator,address reporter,uint64 sequence,uint64 issuedAt,string kind,bytes32 payloadHash)"
)

// Report kinds. Each has a versioned payload schema in schemas/reports/payloads.
const (
	KindDecision         = "decision"
	KindHold             = "hold"
	KindExecutionContext = "execution-context"

	// Range-order kinds. Like execution-context they are non-authoritative: each names a txHash, and verifiers
	// show it only beside the matching on-chain vault event from that transaction.
	KindOrderPlaced    = "order-placed"
	KindOrderFilled    = "order-filled"
	KindOrderCancelled = "order-cancelled"
	KindFeesCollected  = "fees-collected"
)

// Limits shared with the envelope schemas.
const (
	// MaxChainID bounds chainId in envelopes.
	MaxChainID = 4294967295
	// MaxPayloadBytes bounds the decoded payload.
	MaxPayloadBytes = 8192
	// MinPayloadBytes is the size of the smallest JSON object, "{}".
	MinPayloadBytes = 2
)

var (
	domainTypeHash        = crypto.Keccak256Hash([]byte(DomainType))
	authorizationTypeHash = crypto.Keccak256Hash([]byte(AuthorizationType))
	reportTypeHash        = crypto.Keccak256Hash([]byte(ReportType))

	secp256k1N     = crypto.S256().Params().N
	secp256k1HalfN = new(big.Int).Rsh(secp256k1N, 1)
	maxUint256     = new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), 256), big.NewInt(1))
)

// ValidKind reports whether kind is a defined report kind.
func ValidKind(kind string) bool {
	switch kind {
	case KindDecision, KindHold, KindExecutionContext,
		KindOrderPlaced, KindOrderFilled, KindOrderCancelled, KindFeesCollected:
		return true
	}
	return false
}

// Authorization is the ReporterAuthorization message. The operator signs it. A zero Reporter revokes reporting for
// the grant; its ExpiresAt is ignored and signers set it to 0.
type Authorization struct {
	Vault     common.Address
	GrantID   *big.Int
	Operator  common.Address
	Reporter  common.Address
	Nonce     uint64
	ExpiresAt uint64
}

// IsRevocation reports whether the authorization revokes the current reporter.
func (a Authorization) IsRevocation() bool { return a.Reporter == (common.Address{}) }

// Report is the FarmhandReport message. The reporter signs it.
type Report struct {
	Vault       common.Address
	GrantID     *big.Int
	Operator    common.Address
	Reporter    common.Address
	Sequence    uint64
	IssuedAt    uint64
	Kind        string
	PayloadHash common.Hash
}

func validChain(chainID uint64) error {
	if chainID == 0 || chainID > MaxChainID {
		return malformed("chainId must be between 1 and %d", uint64(MaxChainID))
	}
	return nil
}

func validGrant(g *big.Int) error {
	if g == nil || g.Sign() <= 0 || g.Cmp(maxUint256) > 0 {
		return malformed("grantId must be a uint256 of at least 1")
	}
	return nil
}

func (a Authorization) validate() error {
	if err := validGrant(a.GrantID); err != nil {
		return err
	}
	if a.Vault == (common.Address{}) || a.Operator == (common.Address{}) {
		return malformed("vault and operator must be non-zero")
	}
	if a.Reporter == a.Operator {
		return malformed("reporter must differ from operator")
	}
	if a.Nonce == 0 {
		return malformed("nonce must be at least 1")
	}
	return nil
}

func (r Report) validate() error {
	if err := validGrant(r.GrantID); err != nil {
		return err
	}
	if r.Vault == (common.Address{}) || r.Operator == (common.Address{}) || r.Reporter == (common.Address{}) {
		return malformed("vault, operator, and reporter must be non-zero")
	}
	if r.Reporter == r.Operator {
		return malformed("reporter must differ from operator")
	}
	if r.Sequence == 0 || r.IssuedAt == 0 {
		return malformed("sequence and issuedAt must be at least 1")
	}
	if !ValidKind(r.Kind) {
		return malformed("unknown kind")
	}
	return nil
}

func word(b []byte) []byte { return common.LeftPadBytes(b, 32) }

func uintWord(v uint64) []byte { return math.U256Bytes(new(big.Int).SetUint64(v)) }

func domainSeparator(name string, chainID uint64, vault common.Address) common.Hash {
	return crypto.Keccak256Hash(
		domainTypeHash[:],
		crypto.Keccak256([]byte(name)),
		crypto.Keccak256([]byte(DomainVersion)),
		uintWord(chainID),
		word(vault[:]),
	)
}

// AuthorizationDomainSeparator returns the ReporterAuthorization domain separator for a vault.
func AuthorizationDomainSeparator(chainID uint64, vault common.Address) common.Hash {
	return domainSeparator(AuthorizationDomainName, chainID, vault)
}

// ReportDomainSeparator returns the FarmhandReport domain separator for a vault.
func ReportDomainSeparator(chainID uint64, vault common.Address) common.Hash {
	return domainSeparator(ReportDomainName, chainID, vault)
}

// StructHash returns hashStruct(ReporterAuthorization).
func (a Authorization) StructHash() (common.Hash, error) {
	if err := a.validate(); err != nil {
		return common.Hash{}, err
	}
	return crypto.Keccak256Hash(
		authorizationTypeHash[:],
		word(a.Vault[:]),
		math.U256Bytes(new(big.Int).Set(a.GrantID)),
		word(a.Operator[:]),
		word(a.Reporter[:]),
		uintWord(a.Nonce),
		uintWord(a.ExpiresAt),
	), nil
}

// StructHash returns hashStruct(FarmhandReport).
func (r Report) StructHash() (common.Hash, error) {
	if err := r.validate(); err != nil {
		return common.Hash{}, err
	}
	return crypto.Keccak256Hash(
		reportTypeHash[:],
		word(r.Vault[:]),
		math.U256Bytes(new(big.Int).Set(r.GrantID)),
		word(r.Operator[:]),
		word(r.Reporter[:]),
		uintWord(r.Sequence),
		uintWord(r.IssuedAt),
		crypto.Keccak256([]byte(r.Kind)),
		r.PayloadHash[:],
	), nil
}

func digest(ds, sh common.Hash) common.Hash {
	return crypto.Keccak256Hash([]byte{0x19, 0x01}, ds[:], sh[:])
}

// Digest returns the EIP-712 digest the operator signs. The domain's verifyingContract is the authorization's vault.
func (a Authorization) Digest(chainID uint64) (common.Hash, error) {
	if err := validChain(chainID); err != nil {
		return common.Hash{}, err
	}
	sh, err := a.StructHash()
	if err != nil {
		return common.Hash{}, err
	}
	return digest(AuthorizationDomainSeparator(chainID, a.Vault), sh), nil
}

// Digest returns the EIP-712 digest the reporter signs. The domain's verifyingContract is the report's vault.
func (r Report) Digest(chainID uint64) (common.Hash, error) {
	if err := validChain(chainID); err != nil {
		return common.Hash{}, err
	}
	sh, err := r.StructHash()
	if err != nil {
		return common.Hash{}, err
	}
	return digest(ReportDomainSeparator(chainID, r.Vault), sh), nil
}

// PayloadHash returns keccak256 of the exact payload bytes.
func PayloadHash(payload []byte) common.Hash { return crypto.Keccak256Hash(payload) }

// Signature is r || s || v with v 27 or 28.
type Signature [65]byte

// Hex returns the signature as 0x-prefixed lowercase hex.
func (s Signature) Hex() string { return hexLower(s[:]) }

func sign(d common.Hash, key *ecdsa.PrivateKey) (Signature, error) {
	raw, err := crypto.Sign(d[:], key)
	if err != nil {
		return Signature{}, err
	}
	var s Signature
	copy(s[:], raw)
	s[64] += 27
	return s, nil
}

// Recover returns the address that signed digest. It rejects v other than 27 or 28, r or s outside [1, n-1], and
// high-s signatures, all with bad-signature, so each signed message has exactly one accepted signature encoding.
func Recover(d common.Hash, sig Signature) (common.Address, error) {
	if sig[64] != 27 && sig[64] != 28 {
		return common.Address{}, badSignature("v must be 27 or 28")
	}
	r := new(big.Int).SetBytes(sig[:32])
	s := new(big.Int).SetBytes(sig[32:64])
	if r.Sign() == 0 || r.Cmp(secp256k1N) >= 0 || s.Sign() == 0 || s.Cmp(secp256k1HalfN) > 0 {
		return common.Address{}, badSignature("r or s out of range, or s is not low")
	}
	raw := make([]byte, 65)
	copy(raw, sig[:])
	raw[64] -= 27
	pub, err := crypto.SigToPub(d[:], raw)
	if err != nil {
		return common.Address{}, badSignature("public key recovery failed")
	}
	return crypto.PubkeyToAddress(*pub), nil
}

// SignAuthorization signs a as the operator and returns the ingest request. It refuses a key that is not the
// authorization's operator.
func SignAuthorization(chainID uint64, a Authorization, operatorKey *ecdsa.PrivateKey) (AuthorizationRequest, error) {
	if operatorKey == nil || crypto.PubkeyToAddress(operatorKey.PublicKey) != a.Operator {
		return AuthorizationRequest{}, errors.New("report: signing key is not the authorization's operator")
	}
	d, err := a.Digest(chainID)
	if err != nil {
		return AuthorizationRequest{}, err
	}
	sig, err := sign(d, operatorKey)
	if err != nil {
		return AuthorizationRequest{}, err
	}
	return AuthorizationRequest{
		SchemaVersion: SchemaVersion,
		ChainID:       chainID,
		Authorization: a.Message(),
		Signature:     sig.Hex(),
	}, nil
}

// SignReport sets r.PayloadHash from payload, signs r as the reporter, and returns the ingest request carrying the
// payload bytes verbatim. It refuses a key that is not the report's reporter and payloads that fail CheckPayload.
// It signs only FarmhandReport digests, never caller-supplied hashes. It does not check the kind's schema; run
// ValidatePayload first.
func SignReport(chainID uint64, r Report, payload []byte, reporterKey *ecdsa.PrivateKey) (ReportRequest, error) {
	if reporterKey == nil || crypto.PubkeyToAddress(reporterKey.PublicKey) != r.Reporter {
		return ReportRequest{}, errors.New("report: signing key is not the report's reporter")
	}
	if err := CheckPayload(payload); err != nil {
		return ReportRequest{}, err
	}
	h := PayloadHash(payload)
	if r.PayloadHash != (common.Hash{}) && r.PayloadHash != h {
		return ReportRequest{}, errors.New("report: payloadHash does not match the payload")
	}
	r.PayloadHash = h
	d, err := r.Digest(chainID)
	if err != nil {
		return ReportRequest{}, err
	}
	sig, err := sign(d, reporterKey)
	if err != nil {
		return ReportRequest{}, err
	}
	return ReportRequest{
		SchemaVersion: SchemaVersion,
		ChainID:       chainID,
		Report:        r.Message(),
		Signature:     sig.Hex(),
		PayloadBase64: encodePayload(payload),
	}, nil
}

// VerifiedAuthorization is an authorization whose signature recovered to its operator.
type VerifiedAuthorization struct {
	ChainID       uint64
	Authorization Authorization
	Signature     Signature
}

// VerifiedReport is a report whose signature recovered to its reporter and whose payload matches payloadHash.
type VerifiedReport struct {
	ChainID   uint64
	Report    Report
	Signature Signature
	Payload   []byte
}

// VerifyAuthorization checks that sig over a's digest for chainID recovers to a.Operator.
func VerifyAuthorization(chainID uint64, a Authorization, sig Signature) error {
	d, err := a.Digest(chainID)
	if err != nil {
		return err
	}
	got, err := Recover(d, sig)
	if err != nil {
		return err
	}
	if got != a.Operator {
		return &Error{Code: CodeSignerMismatch, Detail: "signature does not recover to the operator"}
	}
	return nil
}

// VerifyReport checks that sig over r's digest for chainID recovers to r.Reporter and that payload hashes to
// r.PayloadHash. It does not check the payload against the kind's schema; the caller must.
func VerifyReport(chainID uint64, r Report, sig Signature, payload []byte) error {
	d, err := r.Digest(chainID)
	if err != nil {
		return err
	}
	got, err := Recover(d, sig)
	if err != nil {
		return err
	}
	if got != r.Reporter {
		return &Error{Code: CodeSignerMismatch, Detail: "signature does not recover to the reporter"}
	}
	if PayloadHash(payload) != r.PayloadHash {
		return &Error{Code: CodePayloadHashMismatch, Detail: "keccak256(payload) differs from payloadHash"}
	}
	return CheckPayload(payload)
}

// Covers checks that a verified authorization covers a verified report: same chain, vault, grant, and operator, the
// report's reporter (never the zero address), and the report's issuedAt not after the authorization's expiresAt.
// Callers pass the highest-nonce authorization stored for the report's chain, vault, grant, and operator.
func Covers(a VerifiedAuthorization, r VerifiedReport) error {
	au, rep := a.Authorization, r.Report
	if a.ChainID != r.ChainID || au.Vault != rep.Vault || au.GrantID == nil || rep.GrantID == nil ||
		au.GrantID.Cmp(rep.GrantID) != 0 || au.Operator != rep.Operator {
		return &Error{Code: CodeReporterNotAuthorized, Detail: "authorization is for another chain, vault, grant, or operator"}
	}
	if au.IsRevocation() || au.Reporter != rep.Reporter {
		return &Error{Code: CodeReporterNotAuthorized, Detail: "the current authorization does not name this reporter"}
	}
	if rep.IssuedAt > au.ExpiresAt {
		return &Error{Code: CodeAuthorizationExpired, Detail: "issuedAt is after the authorization's expiresAt"}
	}
	return nil
}

func malformed(format string, args ...any) error {
	return &Error{Code: CodeMalformed, Detail: fmt.Sprintf(format, args...)}
}

func badSignature(detail string) error { return &Error{Code: CodeBadSignature, Detail: detail} }
