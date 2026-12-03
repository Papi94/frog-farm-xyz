package follow_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/rpc"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/follow"
)

// jsonRPC answers every call with result, or with a JSON-RPC error when result is nil and rpcErr is set.
func jsonRPC(t *testing.T, result string, rpcErr bool) follow.EthRPC {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID json.RawMessage `json:"id"`
		}
		json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		if rpcErr {
			w.Write([]byte(`{"jsonrpc":"2.0","id":` + string(req.ID) + `,"error":{"code":-32000,"message":"header not found"}}`))
			return
		}
		w.Write([]byte(`{"jsonrpc":"2.0","id":` + string(req.ID) + `,"result":` + result + `}`))
	}))
	t.Cleanup(srv.Close)
	c, err := rpc.DialHTTP(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	return follow.EthRPC{C: c}
}

// A null eth_getBlockByNumber result is go-ethereum's "not found"; the follower relies on it to tell a dropped block
// from a failed call.
func TestEthRPCBlockNotFound(t *testing.T) {
	if _, err := jsonRPC(t, "null", false).BlockByNumber(context.Background(), 8); !errors.Is(err, ethereum.NotFound) {
		t.Fatalf("null block: %v, want ethereum.NotFound", err)
	}
	// Errors and malformed blocks are not "not found".
	for name, e := range map[string]follow.EthRPC{
		"rpc error":    jsonRPC(t, "", true),
		"wrong number": jsonRPC(t, `{"number":"0x9","hash":"0x`+hash64("11")+`","timestamp":"0x1"}`, false),
		"zero hash":    jsonRPC(t, `{"number":"0x8","hash":"0x`+hash64("00")+`","timestamp":"0x1"}`, false),
	} {
		_, err := e.BlockByNumber(context.Background(), 8)
		if err == nil || errors.Is(err, ethereum.NotFound) {
			t.Errorf("%s: %v", name, err)
		}
	}
	b, err := jsonRPC(t, `{"number":"0x8","hash":"0x`+hash64("ab")+`","timestamp":"0x10"}`, false).BlockByNumber(context.Background(), 8)
	if err != nil || b.Number != 8 || b.Time != 16 || b.Hash[0] != 0xab {
		t.Fatalf("block: %+v, %v", b, err)
	}
}

func hash64(b string) string {
	s := ""
	for i := 0; i < 32; i++ {
		s += b
	}
	return s
}
