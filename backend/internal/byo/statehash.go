package byo

import (
	"math/big"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/math"
	"github.com/ethereum/go-ethereum/crypto"
)

// StateTag is the first word of every stateHash preimage. It versions the encoding.
var StateTag = crypto.Keccak256Hash([]byte("frogfarm.byo.state.v1"))

// GrantState is FrogVault.getGrant(grantId) at basedOnBlock. An unknown grant reads as all zeros.
type GrantState struct {
	GrantID                *big.Int
	Operator               common.Address
	Adapter                common.Address
	TokenIn                common.Address
	TokenOut               common.Address
	MaxAmountPerTrade      *big.Int
	TotalBudget            *big.Int
	Spent                  *big.Int
	Expiry                 uint64
	Revoked                bool
	MaxExecutionsPerWindow uint32
	WindowSeconds          uint32
	WindowStart            uint64
	ExecutionsInWindow     uint32
}

// TokenState is FrogVault.getToken(token) at basedOnBlock.
type TokenState struct {
	Token               common.Address
	Allowed             bool
	OracleCheckDisabled bool
	Feed                common.Address
	MaxSpreadBps        uint16
	MaxStaleness        uint32
}

// AdapterState is FrogVault.isAdapterEnabled(adapter) at basedOnBlock.
type AdapterState struct {
	Adapter common.Address
	Enabled bool
}

// StateInputs lists the vault state a proposal touches, in order: the grants it replaces or revokes, the new
// grant's tokenIn and tokenOut, and the new grant's adapter.
//
//	permit.grant:  grants none,                 tokens [tokenIn, tokenOut], adapters [adapter]
//	permit.change: grants replaceGrantIds,      tokens [tokenIn, tokenOut], adapters [adapter]
//	permit.revoke: grants grantIds,             tokens none,                adapters none
//	adapter.enable: grants none,                tokens none,                adapters [adapter]
func StateInputs(p Payload) (grantIDs []*big.Int, tokens []common.Address, adapters []common.Address) {
	switch p.Kind {
	case KindPermitChange:
		grantIDs = p.ReplaceGrantIDs
	case KindPermitRevoke:
		grantIDs = p.GrantIDs
	}
	if p.Grant != nil && (p.Kind == KindPermitGrant || p.Kind == KindPermitChange) {
		tokens = []common.Address{p.Grant.TokenIn, p.Grant.TokenOut}
		adapters = []common.Address{p.Grant.Adapter}
	}
	if p.Kind == KindAdapterEnable && p.Adapter != nil {
		adapters = []common.Address{p.Adapter.Adapter}
	}
	return grantIDs, tokens, adapters
}

// StatePreimage returns the bytes stateHash commits to. Every item is a static ABI tuple, so the preimage is a
// sequence of 32-byte words:
//
//	StateTag, len(grants), len(tokens), len(adapters),
//	for each grant:   grantId, then the 13 words of abi.encode(FrogVault.Grant)   (getGrant's return data)
//	for each token:   token, then the 5 words of abi.encode(FrogVault.TokenConfig) (getToken's return data)
//	for each adapter: adapter, enabled                                             (isAdapterEnabled's return data)
//
// A browser can build it by prepending the grant id, token, or adapter to the raw eth_call return data.
func StatePreimage(grants []GrantState, tokens []TokenState, adapters []AdapterState) []byte {
	out := make([]byte, 0, 32*(4+14*len(grants)+6*len(tokens)+2*len(adapters)))
	out = append(out, StateTag[:]...)
	out = append(out, uintWord(uint64(len(grants)))...)
	out = append(out, uintWord(uint64(len(tokens)))...)
	out = append(out, uintWord(uint64(len(adapters)))...)
	for _, g := range grants {
		out = append(out, bigWord(g.GrantID)...)
		out = append(out, word(g.Operator[:])...)
		out = append(out, word(g.Adapter[:])...)
		out = append(out, word(g.TokenIn[:])...)
		out = append(out, word(g.TokenOut[:])...)
		out = append(out, bigWord(g.MaxAmountPerTrade)...)
		out = append(out, bigWord(g.TotalBudget)...)
		out = append(out, bigWord(g.Spent)...)
		out = append(out, uintWord(g.Expiry)...)
		out = append(out, boolWord(g.Revoked)...)
		out = append(out, uintWord(uint64(g.MaxExecutionsPerWindow))...)
		out = append(out, uintWord(uint64(g.WindowSeconds))...)
		out = append(out, uintWord(g.WindowStart)...)
		out = append(out, uintWord(uint64(g.ExecutionsInWindow))...)
	}
	for _, t := range tokens {
		out = append(out, word(t.Token[:])...)
		out = append(out, boolWord(t.Allowed)...)
		out = append(out, boolWord(t.OracleCheckDisabled)...)
		out = append(out, word(t.Feed[:])...)
		out = append(out, uintWord(uint64(t.MaxSpreadBps))...)
		out = append(out, uintWord(uint64(t.MaxStaleness))...)
	}
	for _, a := range adapters {
		out = append(out, word(a.Adapter[:])...)
		out = append(out, boolWord(a.Enabled)...)
	}
	return out
}

// StateHash returns keccak256(StatePreimage(grants, tokens, adapters)).
func StateHash(grants []GrantState, tokens []TokenState, adapters []AdapterState) common.Hash {
	return crypto.Keccak256Hash(StatePreimage(grants, tokens, adapters))
}

func bigWord(v *big.Int) []byte {
	if v == nil {
		return make([]byte, 32)
	}
	return math.U256Bytes(new(big.Int).Set(v))
}

func boolWord(b bool) []byte {
	if b {
		return uintWord(1)
	}
	return uintWord(0)
}
