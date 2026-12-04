package settings

import (
	"context"
	"errors"
	"fmt"
	"math/big"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/ethclient"
	"github.com/ethereum/go-ethereum/rpc"

	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// MaxPermitGrants bounds how many grants EthChain.Permit reads from one vault.
const MaxPermitGrants = 256

// EthChain reads what settings verification needs over JSON-RPC. Operator selects the grants Permit returns: only the
// Farmhand's own grants count.
type EthChain struct {
	RPC      *rpc.Client
	Operator common.Address
}

// ChainID returns eth_chainId.
func (c EthChain) ChainID(ctx context.Context) (uint64, error) {
	var id hexutil.Big
	if err := c.RPC.CallContext(ctx, &id, "eth_chainId"); err != nil {
		return 0, err
	}
	return id.ToInt().Uint64(), nil
}

// Transaction returns a mined transaction with its receipt. The receipt must be for the same block as the
// transaction.
func (c EthChain) Transaction(ctx context.Context, hash common.Hash) (Tx, error) {
	var tx *struct {
		Hash        common.Hash     `json:"hash"`
		From        common.Address  `json:"from"`
		To          *common.Address `json:"to"`
		Input       hexutil.Bytes   `json:"input"`
		BlockNumber *hexutil.Uint64 `json:"blockNumber"`
		BlockHash   *common.Hash    `json:"blockHash"`
	}
	if err := c.RPC.CallContext(ctx, &tx, "eth_getTransactionByHash", hash); err != nil {
		return Tx{}, err
	}
	if tx == nil {
		return Tx{}, fmt.Errorf("transaction %s: %w", hash, ethereum.NotFound)
	}
	if tx.BlockNumber == nil || tx.BlockHash == nil {
		return Tx{}, fmt.Errorf("transaction %s is not mined", hash)
	}
	if tx.Hash != hash {
		return Tx{}, fmt.Errorf("transaction %s: node returned another hash", hash)
	}
	var rc *struct {
		Status      hexutil.Uint64 `json:"status"`
		BlockNumber hexutil.Uint64 `json:"blockNumber"`
		BlockHash   common.Hash    `json:"blockHash"`
		Logs        []*types.Log   `json:"logs"`
	}
	if err := c.RPC.CallContext(ctx, &rc, "eth_getTransactionReceipt", hash); err != nil {
		return Tx{}, err
	}
	if rc == nil {
		return Tx{}, fmt.Errorf("receipt %s: %w", hash, ethereum.NotFound)
	}
	if uint64(rc.BlockNumber) != uint64(*tx.BlockNumber) || rc.BlockHash != *tx.BlockHash {
		return Tx{}, errors.New("transaction and receipt are from different blocks")
	}
	return Tx{
		Hash: hash, From: tx.From, To: tx.To, Input: tx.Input, Status: uint64(rc.Status),
		Block: uint64(rc.BlockNumber), BlockHash: rc.BlockHash, Logs: rc.Logs,
	}, nil
}

var ownerABI = func() abi.ABI {
	a, err := abi.JSON(stringsReader(`[{"type":"function","name":"owner","inputs":[],"outputs":[{"type":"address"}],"stateMutability":"view"},` +
		`{"type":"function","name":"nextGrantId","inputs":[],"outputs":[{"type":"uint256"}],"stateMutability":"view"},` +
		`{"type":"function","name":"decimals","inputs":[],"outputs":[{"type":"uint8"}],"stateMutability":"view"}]`))
	if err != nil {
		panic(err)
	}
	return a
}()

func (c EthChain) call(ctx context.Context, block *big.Int, to common.Address, method string, args ...any) ([]any, error) {
	data, err := ownerABI.Pack(method, args...)
	if err != nil {
		return nil, err
	}
	out, err := ethclient.NewClient(c.RPC).CallContract(ctx, ethereum.CallMsg{To: &to, Data: data}, block)
	if err != nil {
		return nil, err
	}
	return ownerABI.Unpack(method, out)
}

// Owner returns the vault's current owner.
func (c EthChain) Owner(ctx context.Context, v common.Address) (common.Address, error) {
	out, err := c.call(ctx, nil, v, "owner")
	if err != nil {
		return common.Address{}, err
	}
	a, ok := out[0].(common.Address)
	if !ok {
		return common.Address{}, errors.New("owner(): unexpected result")
	}
	return a, nil
}

// pinned makes every contract call at one block.
type pinned struct {
	c     *ethclient.Client
	block *big.Int
}

func (p pinned) CallContract(ctx context.Context, msg ethereum.CallMsg, _ *big.Int) ([]byte, error) {
	return p.c.CallContract(ctx, msg, p.block)
}

// Permit reads the stable's decimals and every grant of c.Operator on the vault, all at the latest block's number,
// so the grants and the time come from one state.
func (c EthChain) Permit(ctx context.Context, v, stable common.Address) (*Permit, error) {
	id, err := c.ChainID(ctx)
	if err != nil {
		return nil, err
	}
	var head *struct {
		Number    hexutil.Uint64 `json:"number"`
		Timestamp hexutil.Uint64 `json:"timestamp"`
	}
	if err := c.RPC.CallContext(ctx, &head, "eth_getBlockByNumber", "latest", false); err != nil {
		return nil, err
	}
	if head == nil {
		return nil, errors.New("no latest block")
	}
	block := new(big.Int).SetUint64(uint64(head.Number))
	out, err := c.call(ctx, block, stable, "decimals")
	if err != nil {
		return nil, fmt.Errorf("stable decimals: %w", err)
	}
	dec, ok := out[0].(uint8)
	if !ok {
		return nil, errors.New("decimals(): unexpected result")
	}
	out, err = c.call(ctx, block, v, "nextGrantId")
	if err != nil {
		return nil, err
	}
	next, ok := out[0].(*big.Int)
	if !ok || !next.IsUint64() || next.Uint64() == 0 {
		return nil, errors.New("nextGrantId(): unexpected result")
	}
	if next.Uint64()-1 > MaxPermitGrants {
		return nil, fmt.Errorf("vault has more than %d grants", MaxPermitGrants)
	}
	p := &Permit{ChainID: id, Now: uint64(head.Timestamp), StableDecimals: &dec}
	vc := vault.NewClient(pinned{c: ethclient.NewClient(c.RPC), block: block}, v)
	for i := uint64(1); i < next.Uint64(); i++ {
		g, err := vc.GetGrant(ctx, new(big.Int).SetUint64(i))
		if err != nil {
			return nil, err
		}
		if g.Operator != c.Operator {
			continue
		}
		p.Grants = append(p.Grants, PermitGrant{
			GrantID: new(big.Int).SetUint64(i), In: g.TokenIn, Out: g.TokenOut,
			MaxAmountPerTrade: g.MaxAmountPerTrade, TotalBudget: g.TotalBudget, Expiry: g.Expiry, Revoked: g.Revoked,
			MaxExecutionsPerWindow: g.MaxExecutionsPerWindow, WindowSeconds: g.WindowSeconds,
		})
	}
	return p, nil
}
