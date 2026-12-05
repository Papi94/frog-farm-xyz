// Package byo implements the bring-your-own agent messages in schemas/byo: the EIP-712 AgentPairing and
// AgentProposal types, their digests, signing and verification, the fragment deep links that carry them, the 4-word
// fingerprint, the proposal stateHash, and the proposal payload checks.
//
// The owner never signs any of these. The agent's operator and reporter keys sign pairings, and the operator or an
// authorized reporter signs proposals. The owner's only signature is the on-chain transaction the browser rebuilds
// from typed fields.
//
// Hashing is written out by hand. schemas/byo/vectors.json, produced independently with go-ethereum's apitypes by
// schemas/byo/gen and cross-checked with Foundry's cast by schemas/byo/cast-check.sh, pins the results.
package byo

import (
	"crypto/ecdsa"
	"errors"
	"math/big"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/math"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

// Domain names and version, as in schemas/byo/eip712-byo.json.
const (
	PairingDomainName  = "Frog Farm Agent Pairing"
	ProposalDomainName = "Frog Farm Proposal"
	DomainVersion      = "1"
)

// EIP-712 type strings. Field order is part of the specification.
const (
	DomainType   = "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
	PairingType  = "AgentPairing(address vault,address operator,address reporter,uint64 issuedAt,uint64 expiresAt,bytes32 initialProposalHash,bytes32 playbookHash)"
	ProposalType = "AgentProposal(address vault,address operator,address proposer,uint64 nonce,uint64 issuedAt,uint64 expiresAt,string kind,bytes32 payloadHash,bytes32 playbookHash,uint64 basedOnBlock,bytes32 stateHash)"
)

// Proposal kinds built tonight. Each has a payload schema schemas/byo/proposal.<kind>.v1.schema.json.
const (
	KindPermitGrant  = "permit.grant"
	KindPermitChange = "permit.change"
	KindPermitRevoke = "permit.revoke"
	// KindAdapterEnable asks the owner to enable an adapter the agent built (BYO scope 7). The browser builds
	// setAdapter(adapter, true) only after its own checks pass.
	KindAdapterEnable = "adapter.enable"
)

// Limits.
const (
	// SchemaVersion is the bundle and request schemaVersion.
	SchemaVersion = "1"
	// MaxPairingLifetime bounds expiresAt - issuedAt of a pairing, in seconds.
	MaxPairingLifetime = 24 * 3600
	// DefaultProposalLifetime is the default expiresAt - issuedAt of a proposal, in seconds.
	DefaultProposalLifetime = 24 * 3600
	// MaxProposalLifetime bounds expiresAt - issuedAt of a proposal, in seconds.
	MaxProposalLifetime = 72 * 3600
	// MaxPayloadBytes bounds a proposal payload or an embedded initial proposal.
	MaxPayloadBytes = report.MaxPayloadBytes
	// MaxBundleBytes bounds a decoded pairing bundle or proposal request, the same as an ingest request body.
	MaxBundleBytes = report.MaxRequestBytes
	// MaxClockSkew is how far issuedAt may lie in the future of the verifier's clock, in seconds.
	MaxClockSkew = 300
)

var (
	domainTypeHash   = crypto.Keccak256Hash([]byte(DomainType))
	pairingTypeHash  = crypto.Keccak256Hash([]byte(PairingType))
	proposalTypeHash = crypto.Keccak256Hash([]byte(ProposalType))
)

// ValidKind reports whether kind is a proposal kind built tonight.
func ValidKind(kind string) bool {
	switch kind {
	case KindPermitGrant, KindPermitChange, KindPermitRevoke, KindAdapterEnable:
		return true
	}
	return false
}

// Pairing is the AgentPairing message.
type Pairing struct {
	Vault               common.Address
	Operator            common.Address
	Reporter            common.Address
	IssuedAt            uint64
	ExpiresAt           uint64
	InitialProposalHash common.Hash
	PlaybookHash        common.Hash
}

// Proposal is the AgentProposal message.
type Proposal struct {
	Vault        common.Address
	Operator     common.Address
	Proposer     common.Address
	Nonce        uint64
	IssuedAt     uint64
	ExpiresAt    uint64
	Kind         string
	PayloadHash  common.Hash
	PlaybookHash common.Hash
	BasedOnBlock uint64
	StateHash    common.Hash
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

// PairingDomainSeparator returns the AgentPairing domain separator for a vault.
func PairingDomainSeparator(chainID uint64, vault common.Address) common.Hash {
	return domainSeparator(PairingDomainName, chainID, vault)
}

// ProposalDomainSeparator returns the AgentProposal domain separator for a vault.
func ProposalDomainSeparator(chainID uint64, vault common.Address) common.Hash {
	return domainSeparator(ProposalDomainName, chainID, vault)
}

// StructHash returns hashStruct(AgentPairing).
func (p Pairing) StructHash() common.Hash {
	return crypto.Keccak256Hash(
		pairingTypeHash[:],
		word(p.Vault[:]),
		word(p.Operator[:]),
		word(p.Reporter[:]),
		uintWord(p.IssuedAt),
		uintWord(p.ExpiresAt),
		p.InitialProposalHash[:],
		p.PlaybookHash[:],
	)
}

// StructHash returns hashStruct(AgentProposal).
func (p Proposal) StructHash() common.Hash {
	return crypto.Keccak256Hash(
		proposalTypeHash[:],
		word(p.Vault[:]),
		word(p.Operator[:]),
		word(p.Proposer[:]),
		uintWord(p.Nonce),
		uintWord(p.IssuedAt),
		uintWord(p.ExpiresAt),
		crypto.Keccak256([]byte(p.Kind)),
		p.PayloadHash[:],
		p.PlaybookHash[:],
		uintWord(p.BasedOnBlock),
		p.StateHash[:],
	)
}

func digest(ds, sh common.Hash) common.Hash {
	return crypto.Keccak256Hash([]byte{0x19, 0x01}, ds[:], sh[:])
}

// Digest returns the EIP-712 digest that both the operator and the reporter sign. The domain's verifyingContract is
// the pairing's vault.
func (p Pairing) Digest(chainID uint64) common.Hash {
	return digest(PairingDomainSeparator(chainID, p.Vault), p.StructHash())
}

// Digest returns the EIP-712 digest the proposer signs. The domain's verifyingContract is the proposal's vault.
func (p Proposal) Digest(chainID uint64) common.Hash {
	return digest(ProposalDomainSeparator(chainID, p.Vault), p.StructHash())
}

// PayloadHash returns keccak256 of the exact payload bytes.
func PayloadHash(payload []byte) common.Hash { return crypto.Keccak256Hash(payload) }

func sign(d common.Hash, key *ecdsa.PrivateKey) (report.Signature, error) {
	if key == nil {
		return report.Signature{}, errors.New("byo: no signing key")
	}
	raw, err := crypto.Sign(d[:], key)
	if err != nil {
		return report.Signature{}, err
	}
	var s report.Signature
	copy(s[:], raw)
	s[64] += 27
	return s, nil
}
