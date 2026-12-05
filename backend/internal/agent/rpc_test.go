package agent_test

import (
	"context"
	"encoding/json"
	"errors"
	"math/big"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/ethclient"

	"github.com/Papi94/frog-farm-xyz/backend/internal/agent/agenttest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// rpcServer is a JSON-RPC endpoint over the agenttest fake chain. It counts every method by name, so a test can
// prove at the wire that practice mode never sends eth_sendRawTransaction. The agent talks to it through a real
// ethclient, exactly as frogfarm-agent does.
type rpcServer struct {
	*httptest.Server
	chain *agenttest.Chain

	mu    sync.Mutex
	calls map[string]int
	sent  []*types.Transaction
	// receiptStatus is the status of the receipt for every sent transaction.
	receiptStatus uint64
	receipts      map[common.Hash]*types.Receipt
}

func newRPCServer(t *testing.T, chain *agenttest.Chain) (*rpcServer, *ethclient.Client) {
	t.Helper()
	s := &rpcServer{chain: chain, calls: map[string]int{}, receipts: map[common.Hash]*types.Receipt{}, receiptStatus: types.ReceiptStatusSuccessful}
	s.Server = httptest.NewServer(http.HandlerFunc(s.serve))
	t.Cleanup(s.Close)
	c, err := ethclient.Dial(s.URL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	return s, c
}

func (s *rpcServer) count(method string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.calls[method]
}

type rpcReq struct {
	ID     json.RawMessage   `json:"id"`
	Method string            `json:"method"`
	Params []json.RawMessage `json:"params"`
}

type rpcErr struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    string `json:"data,omitempty"`
}

func (s *rpcServer) serve(w http.ResponseWriter, r *http.Request) {
	var req rpcReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "batch not supported", http.StatusBadRequest)
		return
	}
	s.mu.Lock()
	s.calls[req.Method]++
	s.mu.Unlock()
	result, rerr := s.handle(r.Context(), req)
	resp := map[string]any{"jsonrpc": "2.0", "id": req.ID}
	if rerr != nil {
		resp["error"] = rerr
	} else {
		resp["result"] = result
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

func (s *rpcServer) handle(ctx context.Context, req rpcReq) (any, *rpcErr) {
	switch req.Method {
	case "eth_chainId":
		return hexutil.Uint64(296), nil
	case "eth_getBlockByNumber":
		h, _ := s.chain.HeaderByNumber(ctx, nil)
		full := *h
		full.Difficulty = new(big.Int)
		return &full, nil
	case "eth_gasPrice":
		p, _ := s.chain.SuggestGasPrice(ctx)
		return (*hexutil.Big)(p), nil
	case "eth_maxPriorityFeePerGas":
		return (*hexutil.Big)(big.NewInt(1)), nil
	case "eth_getBalance":
		b, _ := s.chain.BalanceAt(ctx, common.Address{}, nil)
		return (*hexutil.Big)(b), nil
	case "eth_getCode":
		var a common.Address
		if err := json.Unmarshal(req.Params[0], &a); err != nil {
			return nil, &rpcErr{Code: -32602, Message: "bad params"}
		}
		code, _ := s.chain.CodeAt(ctx, a, nil)
		return hexutil.Bytes(code), nil
	case "eth_getTransactionCount":
		return hexutil.Uint64(7), nil
	case "eth_call":
		var arg struct {
			From  common.Address  `json:"from"`
			To    *common.Address `json:"to"`
			Gas   *hexutil.Uint64 `json:"gas"`
			Input hexutil.Bytes   `json:"input"`
			Data  hexutil.Bytes   `json:"data"`
		}
		if err := json.Unmarshal(req.Params[0], &arg); err != nil {
			return nil, &rpcErr{Code: -32602, Message: "bad params"}
		}
		data := arg.Input
		if len(data) == 0 {
			data = arg.Data
		}
		msg := ethereum.CallMsg{From: arg.From, To: arg.To, Data: data}
		if arg.Gas != nil {
			msg.Gas = uint64(*arg.Gas)
		}
		out, err := s.chain.CallContract(ctx, msg, nil)
		var re *agenttest.RevertError
		if errors.As(err, &re) {
			return nil, &rpcErr{Code: 3, Message: "execution reverted", Data: re.Data}
		}
		if err != nil {
			return nil, &rpcErr{Code: -32000, Message: "call failed"}
		}
		return hexutil.Bytes(out), nil
	case "eth_sendRawTransaction":
		var raw hexutil.Bytes
		if err := json.Unmarshal(req.Params[0], &raw); err != nil {
			return nil, &rpcErr{Code: -32602, Message: "bad params"}
		}
		tx := new(types.Transaction)
		if err := tx.UnmarshalBinary(raw); err != nil {
			return nil, &rpcErr{Code: -32602, Message: "bad transaction"}
		}
		s.mu.Lock()
		s.sent = append(s.sent, tx)
		rc := &types.Receipt{
			Type: tx.Type(), Status: s.receiptStatus, CumulativeGasUsed: 250_000, GasUsed: 250_000, TxHash: tx.Hash(),
			BlockHash: common.HexToHash("0x01"), BlockNumber: big.NewInt(agenttest.BlockNumber + 1), Logs: []*types.Log{},
			EffectiveGasPrice: tx.GasPrice(),
		}
		if s.receiptStatus == types.ReceiptStatusSuccessful {
			rc.Logs = []*types.Log{executedLog(tx)}
		}
		rc.Bloom = types.CreateBloom(rc)
		s.receipts[tx.Hash()] = rc
		s.mu.Unlock()
		return tx.Hash(), nil
	case "eth_getTransactionReceipt":
		var h common.Hash
		if err := json.Unmarshal(req.Params[0], &h); err != nil {
			return nil, &rpcErr{Code: -32602, Message: "bad params"}
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		if rc, ok := s.receipts[h]; ok {
			return rc, nil
		}
		return nil, nil
	}
	return nil, &rpcErr{Code: -32601, Message: "method not found"}
}

// executedLog is the vault's Executed event for a sent execute, paying the fake chain's simulated output.
func executedLog(tx *types.Transaction) *types.Log {
	m := vault.ABI.Methods["execute"]
	args, err := m.Inputs.Unpack(tx.Data()[4:])
	if err != nil {
		panic(err)
	}
	id, amountIn, minOut := args[0].(*big.Int), args[1].(*big.Int), args[2].(*big.Int)
	ev := vault.ABI.Events["Executed"]
	data, err := ev.Inputs.NonIndexed().Pack(agenttest.TUSDC, agenttest.TWBTC, amountIn, big.NewInt(16_640), minOut, [32]byte{})
	if err != nil {
		panic(err)
	}
	signer := types.LatestSignerForChainID(big.NewInt(296))
	from, _ := types.Sender(signer, tx)
	return &types.Log{
		Address: agenttest.Vault,
		Topics:  []common.Hash{ev.ID, common.BigToHash(id), common.BytesToHash(from.Bytes())},
		Data:    data,
	}
}
