package ingest_test

import (
	"encoding/base64"
	"encoding/hex"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
)

// cryptoSign signs a digest with anvil key i and returns r || s || v (v 27 or 28) as 0x hex.
func cryptoSign(d common.Hash, i int, t *testing.T) (string, error) {
	sig, err := crypto.Sign(d[:], indexertest.DevKey(t, i))
	if err != nil {
		return "", err
	}
	sig[64] += 27
	return "0x" + hex.EncodeToString(sig), nil
}

func b64(b []byte) string { return base64.StdEncoding.EncodeToString(b) }
