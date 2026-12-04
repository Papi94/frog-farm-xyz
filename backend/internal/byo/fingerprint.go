package byo

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"strings"
	"sync"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

// wordlistJSON is a copy of schemas/byo/wordlist.json. TestEmbeddedSchemasMatchSpec fails when it differs. Refresh
// it from backend/ with
//
//	cp ../schemas/byo/wordlist.json internal/byo/wordlist.json
//
//go:embed wordlist.json
var wordlistJSON []byte

// Words returns the 256 fingerprint words in index order.
var Words = sync.OnceValue(func() []string {
	var doc struct {
		Words []string `json:"words"`
	}
	if err := json.Unmarshal(wordlistJSON, &doc); err != nil || len(doc.Words) != 256 {
		panic(fmt.Sprintf("byo: embedded wordlist.json is invalid (%d words, %v)", len(doc.Words), err))
	}
	return doc.Words
})

// Fingerprint is what the agent prints and the pairing page shows, so the owner can catch an address substitution.
type Fingerprint struct {
	// Hash is keccak256(abi.encodePacked(uint256 chainId, address vault, address operator, address reporter)).
	Hash common.Hash
	// Words are words[Hash[0]] to words[Hash[3]].
	Words [4]string
	// OperatorSuffix is the last 6 lowercase hex digits of the operator address.
	OperatorSuffix string
}

// String returns the display form, the 4 words then the operator suffix: "acorn barley clover daisy · 9a1b2c".
func (f Fingerprint) String() string {
	return strings.Join(f.Words[:], " ") + " · " + f.OperatorSuffix
}

// FingerprintOf computes the pairing fingerprint.
func FingerprintOf(chainID uint64, vault, operator, reporter common.Address) Fingerprint {
	h := crypto.Keccak256Hash(uintWord(chainID), vault[:], operator[:], reporter[:])
	words := Words()
	var f Fingerprint
	f.Hash = h
	for i := range f.Words {
		f.Words[i] = words[h[i]]
	}
	op := addrString(operator)
	f.OperatorSuffix = op[len(op)-6:]
	return f
}
