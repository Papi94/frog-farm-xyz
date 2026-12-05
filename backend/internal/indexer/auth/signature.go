package auth

import (
	"bytes"
	"context"
	"errors"
	"math/big"
	"strings"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

// MaxSignatureBytes bounds an ERC-1271 signature. An EOA signature is 65 bytes; a Safe with a few owners stays well
// under this.
const MaxSignatureBytes = 2048

// erc1271Magic is bytes4(keccak256("isValidSignature(bytes32,bytes)")), the value a contract wallet returns for a
// valid signature.
var erc1271Magic = [4]byte{0x16, 0x26, 0xba, 0x7e}

// Caller makes a read-only eth_call at the latest block. *ethclient.Client implements it.
type Caller interface {
	CallContract(ctx context.Context, msg ethereum.CallMsg, blockNumber *big.Int) ([]byte, error)
}

// Signature check results.
var (
	errBadSignature = errors.New("signature does not match the address")
	// errChainUnavailable is an RPC failure during an ERC-1271 check: the answer is unknown, not "invalid".
	errChainUnavailable = errors.New("ERC-1271 check unavailable")
)

// MessageHash is the EIP-191 personal_sign hash of an EIP-4361 message: what wallets sign for personal_sign and what
// an ERC-1271 wallet is asked about.
func MessageHash(message string) common.Hash {
	return common.BytesToHash(accounts.TextHash([]byte(message)))
}

// recoverEOA returns the signer of a 65-byte r || s || v signature over hash. v may be 27/28 or 0/1.
func recoverEOA(hash common.Hash, sig []byte) (common.Address, bool) {
	if len(sig) != crypto.SignatureLength {
		return common.Address{}, false
	}
	s := bytes.Clone(sig)
	if s[64] >= 27 {
		s[64] -= 27
	}
	if s[64] > 1 {
		return common.Address{}, false
	}
	pub, err := crypto.SigToPub(hash[:], s)
	if err != nil {
		return common.Address{}, false
	}
	return crypto.PubkeyToAddress(*pub), true
}

// verifySignature accepts sig if it recovers to addr, or, when caller is set, if addr is a contract whose
// isValidSignature(hash, sig) returns the ERC-1271 magic value. ctx bounds the RPC call's time and gas its execution:
// without an explicit gas the node runs the call with its full RPC gas cap (often 50M), so a wallet contract that
// burns gas could hold a contract-check slot for the whole timeout.
func verifySignature(ctx context.Context, caller Caller, addr common.Address, hash common.Hash, sig []byte, gas uint64) error {
	if signer, ok := recoverEOA(hash, sig); ok && signer == addr {
		return nil
	}
	if caller == nil {
		return errBadSignature
	}
	if gas == 0 {
		gas = DefaultContractCallGas
	}
	out, err := caller.CallContract(ctx, ethereum.CallMsg{To: &addr, Gas: gas, Data: packIsValidSignature(hash, sig)}, nil)
	if err != nil {
		// A revert is a refusal; anything else (timeout, transport) leaves the answer unknown.
		var de interface{ ErrorData() interface{} }
		if ctx.Err() == nil && (errors.As(err, &de) || strings.Contains(strings.ToLower(err.Error()), "revert")) {
			return errBadSignature
		}
		return errChainUnavailable
	}
	// An EOA or a contract without the function answers with no data or a revert. The magic value is the ABI
	// bytes4, left-aligned in a 32-byte word; a few wallets return the bare 4 bytes, which is accepted too.
	switch {
	case len(out) == 4 && bytes.Equal(out, erc1271Magic[:]):
		return nil
	case len(out) >= 32 && bytes.Equal(out[:4], erc1271Magic[:]) && allZero(out[4:32]):
		return nil
	}
	return errBadSignature
}

// packIsValidSignature ABI-encodes isValidSignature(bytes32 hash, bytes signature).
func packIsValidSignature(hash common.Hash, sig []byte) []byte {
	padded := (len(sig) + 31) / 32 * 32
	out := make([]byte, 0, 4+32*3+padded)
	out = append(out, erc1271Magic[:]...)
	out = append(out, hash[:]...)
	out = append(out, common.LeftPadBytes(big.NewInt(64).Bytes(), 32)...)
	out = append(out, common.LeftPadBytes(big.NewInt(int64(len(sig))).Bytes(), 32)...)
	out = append(out, sig...)
	return append(out, make([]byte, padded-len(sig))...)
}

func allZero(b []byte) bool {
	for _, c := range b {
		if c != 0 {
			return false
		}
	}
	return true
}
