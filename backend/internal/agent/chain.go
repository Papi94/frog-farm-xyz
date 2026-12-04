package agent

import (
	"context"
	"errors"
	"math/big"
	"strings"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/market"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

const oracleSwapABI = `[{"type":"function","name":"quote","stateMutability":"view","inputs":[{"name":"tokenIn","type":"address"},{"name":"tokenOut","type":"address"},{"name":"amountIn","type":"uint256"}],"outputs":[{"name":"amountOut","type":"uint256"}]}]`

var oracleSwap = mustABI(oracleSwapABI)

func mustABI(s string) abi.ABI {
	a, err := abi.JSON(strings.NewReader(s))
	if err != nil {
		panic(err)
	}
	return a
}

// head reads the latest block header.
func (a *Agent) head(ctx context.Context) (*types.Header, *ToolError) {
	h, err := a.o.RPC.HeaderByNumber(ctx, nil)
	if err != nil || h == nil || h.Number == nil {
		return nil, fail(CodeRPCUnavailable)
	}
	return h, nil
}

func (a *Agent) vault() *vault.Client { return vault.NewClient(a.o.RPC, a.o.Vault) }

// call runs a view call and unpacks it.
func (a *Agent) call(ctx context.Context, x abi.ABI, to common.Address, method string, args ...any) ([]any, error) {
	data, err := x.Pack(method, args...)
	if err != nil {
		return nil, err
	}
	out, err := a.o.RPC.CallContract(ctx, ethereum.CallMsg{To: &to, Data: data}, nil)
	if err != nil {
		return nil, vault.WrapRevert(err)
	}
	return x.Unpack(method, out)
}

func (a *Agent) balanceOf(ctx context.Context, token, holder common.Address) (*big.Int, error) {
	vals, err := a.call(ctx, market.ERC20, token, "balanceOf", holder)
	if err != nil {
		return nil, err
	}
	return vals[0].(*big.Int), nil
}

func (a *Agent) owner(ctx context.Context) (common.Address, error) {
	vals, err := a.call(ctx, vault.ABI, a.o.Vault, "owner")
	if err != nil {
		return common.Address{}, err
	}
	return vals[0].(common.Address), nil
}

// roundData is one Chainlink latestRoundData reading.
type roundData struct {
	RoundID   *big.Int
	Answer    *big.Int
	UpdatedAt *big.Int
	Answered  *big.Int
}

func (a *Agent) latestRound(ctx context.Context, feed common.Address) (roundData, error) {
	vals, err := a.call(ctx, market.Aggregator, feed, "latestRoundData")
	if err != nil {
		return roundData{}, err
	}
	return roundData{RoundID: vals[0].(*big.Int), Answer: vals[1].(*big.Int), UpdatedAt: vals[3].(*big.Int), Answered: vals[4].(*big.Int)}, nil
}

// revertCode names a revert by the vault's custom error, or reports false for an error that is not a revert.
func revertCode(err error) (string, bool) {
	var re *vault.RevertError
	if errors.As(err, &re) {
		switch {
		case re.Name != "":
			return re.Name, true
		case re.Reason != "" && !strings.HasPrefix(re.Reason, "unknown error") && re.Reason != "empty revert data":
			return "error-string", true
		}
		return "unknown-revert", true
	}
	if err != nil && strings.Contains(strings.ToLower(err.Error()), "revert") {
		return "unknown-revert", true
	}
	return "", false
}

func minBig(xs ...*big.Int) *big.Int {
	var m *big.Int
	for _, x := range xs {
		if m == nil || x.Cmp(m) < 0 {
			m = x
		}
	}
	return new(big.Int).Set(m)
}

func dec(x *big.Int) string {
	if x == nil {
		return "0"
	}
	return x.String()
}

func decPtr(x *big.Int) *string {
	if x == nil {
		return nil
	}
	s := x.String()
	return &s
}

func u64(x uint64) string { return new(big.Int).SetUint64(x).String() }

func parseUint(s string) *big.Int {
	n, ok := new(big.Int).SetString(s, 10)
	if !ok || n.Sign() < 0 {
		return nil
	}
	return n
}
