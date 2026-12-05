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

	"github.com/Papi94/frog-farm-xyz/backend/internal/minout"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// MaxPermitGrants bounds how many of the operator's grants EthChain.Permit reads from one vault.
const MaxPermitGrants = 256

// EthChain reads what settings verification needs over JSON-RPC. Operator selects the grants Permit returns: only the
// Farmhand's own grants count.
type EthChain struct {
	RPC      *rpc.Client
	Operator common.Address
	// Mirror resolves Hedera long-zero senders (see ResolveSender). Leave it nil on other chains; on Hedera a nil
	// Mirror holds such senders as a transient not-owner.
	Mirror *MirrorClient
	// GuardedAdapters are the chain config's guarded adapters. Permit reads each one's oracleRequired() profile at
	// the permit block and lists only the oracle-optional ones, for unbounded-price.
	GuardedAdapters []common.Address
}

// AccountEVMAddress implements AccountResolver through Mirror.
func (c EthChain) AccountEVMAddress(ctx context.Context, num uint64) (common.Address, error) {
	if c.Mirror == nil {
		return common.Address{}, errors.New("mirror node: no mirror URL configured")
	}
	return c.Mirror.AccountEVMAddress(ctx, num)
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
		`{"type":"function","name":"decimals","inputs":[],"outputs":[{"type":"uint8"}],"stateMutability":"view"},` +
		`{"type":"function","name":"latestRoundData","inputs":[],"outputs":[{"type":"uint80"},{"type":"int256"},` +
		`{"type":"uint256"},{"type":"uint256"},{"type":"uint80"}],"stateMutability":"view"}]`))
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

// Permit reads, all at the latest block's number so they come from one state: the stable's decimals (the first
// token), the vault's settings for every token (getToken) with each oracle-checked token's latest feed answer, and
// the given grants (getGrant). Grants of another operator are dropped, so a wrong list can only remove grants and
// make the rules hold.
func (c EthChain) Permit(ctx context.Context, v common.Address, tokens []common.Address, grantIDs []*big.Int) (*Permit, error) {
	if len(tokens) == 0 {
		return nil, errors.New("permit: no tokens")
	}
	if len(grantIDs) > MaxPermitGrants {
		return nil, fmt.Errorf("permit: the operator has more than %d grants on the vault", MaxPermitGrants)
	}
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
	out, err := c.call(ctx, block, tokens[0], "decimals")
	if err != nil {
		return nil, fmt.Errorf("stable decimals: %w", err)
	}
	dec, ok := out[0].(uint8)
	if !ok {
		return nil, errors.New("decimals(): unexpected result")
	}
	p := &Permit{ChainID: id, Now: uint64(head.Timestamp), StableDecimals: &dec, Tokens: []PermitToken{}}
	venue := &minout.Venue{Caller: pinned{c: ethclient.NewClient(c.RPC), block: block}}
	for _, g := range c.GuardedAdapters {
		// An unreadable profile counts as required, so the adapter is left out and the rule fails closed.
		if required, _ := venue.OracleRequired(ctx, g); !required {
			p.GuardedAdapters = append(p.GuardedAdapters, g)
		}
	}
	caller := pinned{c: ethclient.NewClient(c.RPC), block: block}
	vc := vault.NewClient(caller, v)
	p.RequireOracle, err = vc.RequireOracle(ctx)
	if err != nil {
		return nil, err
	}
	for _, t := range tokens {
		cfg, err := vc.GetToken(ctx, t)
		if err != nil {
			return nil, fmt.Errorf("getToken: %w", err)
		}
		pt := PermitToken{Address: t, Allowed: cfg.Allowed, OracleCheckDisabled: cfg.OracleCheckDisabled, Feed: cfg.Feed,
			MaxSpreadBps: cfg.MaxSpreadBps, MaxStaleness: cfg.MaxStaleness}
		if cfg.Allowed && !cfg.OracleCheckDisabled && cfg.Feed != (common.Address{}) {
			out, err := c.call(ctx, block, cfg.Feed, "latestRoundData")
			if err != nil {
				return nil, fmt.Errorf("feed latestRoundData: %w", err)
			}
			answer, ok1 := out[1].(*big.Int)
			updated, ok2 := out[3].(*big.Int)
			if !ok1 || !ok2 || !updated.IsUint64() {
				return nil, errors.New("latestRoundData(): unexpected result")
			}
			pt.FeedRead, pt.FeedAnswer, pt.FeedUpdatedAt = true, answer, updated.Uint64()
		}
		p.Tokens = append(p.Tokens, pt)
	}
	for _, gid := range grantIDs {
		g, err := vc.GetGrant(ctx, gid)
		if err != nil {
			return nil, err
		}
		if g.Operator != c.Operator {
			continue
		}
		p.Grants = append(p.Grants, PermitGrant{
			GrantID: new(big.Int).Set(gid), Adapter: g.Adapter, In: g.TokenIn, Out: g.TokenOut,
			MaxAmountPerTrade: g.MaxAmountPerTrade, TotalBudget: g.TotalBudget, Expiry: g.Expiry, Revoked: g.Revoked,
			MaxExecutionsPerWindow: g.MaxExecutionsPerWindow, WindowSeconds: g.WindowSeconds, Invalidated: g.Invalidated,
		})
	}
	return p, nil
}

// OperatorAddress returns the operator whose grants form the permit.
func (c EthChain) OperatorAddress() common.Address { return c.Operator }
