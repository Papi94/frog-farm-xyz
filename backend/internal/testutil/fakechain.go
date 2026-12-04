// Package testutil provides an in-memory chain for tests: contract calls are routed by address and selector to
// handlers that return ABI-encoded results.
package testutil

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"sync"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/core/types"
)

// Handler answers one call. args are the decoded inputs.
type Handler func(msg ethereum.CallMsg, args []any) ([]byte, error)

type key struct {
	to  common.Address
	sel [4]byte
}

// Chain is a fake RPC backend.
type Chain struct {
	mu       sync.Mutex
	handlers map[key]Handler
	methods  map[key]abi.Method

	Head     *types.Header
	Sent     []*types.Transaction
	Receipts map[common.Hash]*types.Receipt
	// ReceiptFor builds a receipt for a sent transaction when set.
	ReceiptFor func(tx *types.Transaction) *types.Receipt
	Calls      int
	Gas        uint64
	Nonce      uint64
	Tip        *big.Int
	GasPrice   *big.Int
	// SendErr, when set, is returned by SendTransaction after the transaction is recorded.
	SendErr error
	// Balances holds native balances for BalanceAt; missing accounts have zero.
	Balances map[common.Address]*big.Int
}

// New returns an empty fake chain at block 100.
func New(blockTime uint64) *Chain {
	return &Chain{
		handlers: map[key]Handler{},
		methods:  map[key]abi.Method{},
		Head:     &types.Header{Number: big.NewInt(100), Time: blockTime, BaseFee: big.NewInt(1_000_000)},
		Receipts: map[common.Hash]*types.Receipt{},
		Balances: map[common.Address]*big.Int{},
		Gas:      300_000,
		Tip:      big.NewInt(1_000),
		GasPrice: big.NewInt(2_000_000),
	}
}

// Handle registers a handler for method on a contract.
func (c *Chain) Handle(to common.Address, a abi.ABI, method string, h Handler) {
	m, ok := a.Methods[method]
	if !ok {
		panic("unknown method " + method)
	}
	var sel [4]byte
	copy(sel[:], m.ID)
	c.mu.Lock()
	defer c.mu.Unlock()
	c.handlers[key{to, sel}] = h
	c.methods[key{to, sel}] = m
}

// Return registers a handler that always returns the given output values.
func (c *Chain) Return(to common.Address, a abi.ABI, method string, outs ...any) {
	m := a.Methods[method]
	c.Handle(to, a, method, func(ethereum.CallMsg, []any) ([]byte, error) {
		return m.Outputs.Pack(outs...)
	})
}

// RevertError mimics an RPC execution error with revert data.
type RevertError struct{ Data []byte }

func (e *RevertError) Error() string          { return "execution reverted" }
func (e *RevertError) ErrorCode() int         { return 3 }
func (e *RevertError) ErrorData() interface{} { return hexutil.Encode(e.Data) }

// Revert builds a revert error with a custom error from an ABI.
func Revert(a abi.ABI, name string, args ...any) error {
	e := a.Errors[name]
	data, err := e.Inputs.Pack(args...)
	if err != nil {
		panic(err)
	}
	return &RevertError{Data: append(append([]byte{}, e.ID[:4]...), data...)}
}

// CallContract routes a call to its handler.
func (c *Chain) CallContract(_ context.Context, msg ethereum.CallMsg, _ *big.Int) ([]byte, error) {
	c.mu.Lock()
	c.Calls++
	if msg.To == nil || len(msg.Data) < 4 {
		c.mu.Unlock()
		return nil, errors.New("bad call")
	}
	var sel [4]byte
	copy(sel[:], msg.Data[:4])
	k := key{*msg.To, sel}
	h, ok := c.handlers[k]
	m := c.methods[k]
	c.mu.Unlock()
	if !ok {
		return nil, fmt.Errorf("no handler for %s selector %x", msg.To.Hex(), sel)
	}
	args, err := m.Inputs.Unpack(msg.Data[4:])
	if err != nil {
		return nil, err
	}
	return h(msg, args)
}

func (c *Chain) HeaderByNumber(context.Context, *big.Int) (*types.Header, error) { return c.Head, nil }
func (c *Chain) EstimateGas(context.Context, ethereum.CallMsg) (uint64, error)   { return c.Gas, nil }
func (c *Chain) PendingNonceAt(context.Context, common.Address) (uint64, error)  { return c.Nonce, nil }
func (c *Chain) SuggestGasTipCap(context.Context) (*big.Int, error)              { return c.Tip, nil }
func (c *Chain) SuggestGasPrice(context.Context) (*big.Int, error)               { return c.GasPrice, nil }

// BalanceAt returns the configured native balance.
func (c *Chain) BalanceAt(_ context.Context, a common.Address, _ *big.Int) (*big.Int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if b, ok := c.Balances[a]; ok {
		return new(big.Int).Set(b), nil
	}
	return new(big.Int), nil
}

// SendTransaction records the transaction.
func (c *Chain) SendTransaction(_ context.Context, tx *types.Transaction) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.Sent = append(c.Sent, tx)
	if c.ReceiptFor != nil {
		c.Receipts[tx.Hash()] = c.ReceiptFor(tx)
	}
	return c.SendErr
}

// TransactionReceipt returns a stored receipt or ethereum.NotFound.
func (c *Chain) TransactionReceipt(_ context.Context, h common.Hash) (*types.Receipt, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if r, ok := c.Receipts[h]; ok {
		return r, nil
	}
	return nil, ethereum.NotFound
}
