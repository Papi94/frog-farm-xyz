// Package vault provides typed bindings for FrogVault over go-ethereum's ABI package.
//
// The ABI is generated from the Foundry build by scripts/gen-vault-abi.sh and embedded here.
package vault

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"strings"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"
)

//go:embed abi/FrogVault.abi.json
var abiJSON []byte

// ABI is the parsed FrogVault ABI.
var ABI = mustParse(abiJSON)

func mustParse(b []byte) abi.ABI {
	a, err := abi.JSON(bytes.NewReader(b))
	if err != nil {
		panic(fmt.Sprintf("vault: parse embedded ABI: %v", err))
	}
	return a
}

// Caller performs read-only contract calls. *ethclient.Client satisfies it.
type Caller interface {
	CallContract(ctx context.Context, msg ethereum.CallMsg, blockNumber *big.Int) ([]byte, error)
}

// Grant mirrors FrogVault.Grant.
type Grant struct {
	Operator          common.Address
	Adapter           common.Address
	TokenIn           common.Address
	TokenOut          common.Address
	MaxAmountPerTrade *big.Int
	TotalBudget       *big.Int
	Spent             *big.Int
	Expiry            uint64
	Revoked           bool
}

// Exists reports whether the grant was created.
func (g Grant) Exists() bool { return g.Operator != (common.Address{}) }

// Remaining is the unspent total budget.
func (g Grant) Remaining() *big.Int {
	if g.TotalBudget == nil || g.Spent == nil || g.Spent.Cmp(g.TotalBudget) >= 0 {
		return new(big.Int)
	}
	return new(big.Int).Sub(g.TotalBudget, g.Spent)
}

// TokenConfig mirrors FrogVault.TokenConfig.
type TokenConfig struct {
	Allowed             bool
	OracleCheckDisabled bool
	Feed                common.Address
	MaxSpreadBps        uint16
	MaxStaleness        uint32
}

// Executed is a decoded Executed event.
type Executed struct {
	GrantID      *big.Int       `json:"grantId"`
	Operator     common.Address `json:"operator"`
	TokenIn      common.Address `json:"tokenIn"`
	TokenOut     common.Address `json:"tokenOut"`
	AmountIn     *big.Int       `json:"amountIn"`
	AmountOut    *big.Int       `json:"amountOut"`
	MinAmountOut *big.Int       `json:"minAmountOut"`
	RouteHash    common.Hash    `json:"routeHash"`
}

// Client reads one vault.
type Client struct {
	caller  Caller
	address common.Address
}

// NewClient binds a vault address.
func NewClient(caller Caller, address common.Address) *Client {
	return &Client{caller: caller, address: address}
}

// Address returns the vault address.
func (c *Client) Address() common.Address { return c.address }

func (c *Client) call(ctx context.Context, method string, args ...any) ([]any, error) {
	data, err := ABI.Pack(method, args...)
	if err != nil {
		return nil, fmt.Errorf("pack %s: %w", method, err)
	}
	out, err := c.caller.CallContract(ctx, ethereum.CallMsg{To: &c.address, Data: data}, nil)
	if err != nil {
		return nil, fmt.Errorf("call %s: %w", method, WrapRevert(err))
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("call %s: empty result; is %s a FrogVault on this chain?", method, c.address.Hex())
	}
	vals, err := ABI.Unpack(method, out)
	if err != nil {
		return nil, fmt.Errorf("unpack %s: %w", method, err)
	}
	return vals, nil
}

// GetGrant reads a grant. A grant that was never created has a zero operator.
func (c *Client) GetGrant(ctx context.Context, id *big.Int) (Grant, error) {
	vals, err := c.call(ctx, "getGrant", id)
	if err != nil {
		return Grant{}, err
	}
	g := *abi.ConvertType(vals[0], new(Grant)).(*Grant)
	return g, nil
}

// GetToken reads the owner's settings for a token.
func (c *Client) GetToken(ctx context.Context, token common.Address) (TokenConfig, error) {
	vals, err := c.call(ctx, "getToken", token)
	if err != nil {
		return TokenConfig{}, err
	}
	return *abi.ConvertType(vals[0], new(TokenConfig)).(*TokenConfig), nil
}

// PriceFloor returns the vault's oracle floor for amountIn under a grant.
func (c *Client) PriceFloor(ctx context.Context, id, amountIn *big.Int) (bool, *big.Int, error) {
	vals, err := c.call(ctx, "priceFloor", id, amountIn)
	if err != nil {
		return false, nil, err
	}
	return vals[0].(bool), vals[1].(*big.Int), nil
}

// IsRouteAllowed reports whether the grant allows a route hash.
func (c *Client) IsRouteAllowed(ctx context.Context, id *big.Int, routeHash common.Hash) (bool, error) {
	vals, err := c.call(ctx, "isRouteAllowed", id, routeHash)
	if err != nil {
		return false, err
	}
	return vals[0].(bool), nil
}

// IsAdapterEnabled reports whether the owner enabled an adapter.
func (c *Client) IsAdapterEnabled(ctx context.Context, adapter common.Address) (bool, error) {
	vals, err := c.call(ctx, "isAdapterEnabled", adapter)
	if err != nil {
		return false, err
	}
	return vals[0].(bool), nil
}

// PackExecute encodes FrogVault.execute calldata.
func PackExecute(grantID, amountIn, minAmountOut *big.Int, route []byte, deadline *big.Int) ([]byte, error) {
	return ABI.Pack("execute", grantID, amountIn, minAmountOut, route, deadline)
}

// UnpackExecute decodes the amountOut returned by execute.
func UnpackExecute(out []byte) (*big.Int, error) {
	vals, err := ABI.Unpack("execute", out)
	if err != nil {
		return nil, err
	}
	return vals[0].(*big.Int), nil
}

// RouteHash is keccak256(route), as the vault computes it.
func RouteHash(route []byte) common.Hash { return crypto.Keccak256Hash(route) }

// ParseExecuted decodes Executed events emitted by vault in a receipt.
func ParseExecuted(vault common.Address, logs []*types.Log) ([]Executed, error) {
	ev := ABI.Events["Executed"]
	var out []Executed
	for _, l := range logs {
		if l == nil || l.Address != vault || len(l.Topics) != 3 || l.Topics[0] != ev.ID {
			continue
		}
		vals, err := ev.Inputs.NonIndexed().Unpack(l.Data)
		if err != nil {
			return nil, fmt.Errorf("unpack Executed: %w", err)
		}
		if len(vals) != 6 {
			return nil, errors.New("unexpected Executed layout")
		}
		out = append(out, Executed{
			GrantID:      new(big.Int).SetBytes(l.Topics[1].Bytes()),
			Operator:     common.BytesToAddress(l.Topics[2].Bytes()),
			TokenIn:      vals[0].(common.Address),
			TokenOut:     vals[1].(common.Address),
			AmountIn:     vals[2].(*big.Int),
			AmountOut:    vals[3].(*big.Int),
			MinAmountOut: vals[4].(*big.Int),
			RouteHash:    common.Hash(vals[5].([32]byte)),
		})
	}
	return out, nil
}

func formatArg(v any) string {
	switch x := v.(type) {
	case [32]byte:
		return common.Hash(x).Hex()
	case common.Address:
		return x.Hex()
	default:
		return fmt.Sprint(v)
	}
}

// RevertError carries decoded revert data from a failed call.
type RevertError struct {
	Reason string
	Err    error
}

func (e *RevertError) Error() string { return "reverted: " + e.Reason }
func (e *RevertError) Unwrap() error { return e.Err }

type dataError interface {
	ErrorData() interface{}
}

// WrapRevert decodes FrogVault custom errors and Error(string) reverts from an RPC error. Other errors pass through.
func WrapRevert(err error) error {
	var de dataError
	if !errors.As(err, &de) {
		return err
	}
	raw, ok := de.ErrorData().(string)
	if !ok {
		return err
	}
	data, decErr := hex.DecodeString(strings.TrimPrefix(raw, "0x"))
	if decErr != nil {
		return err
	}
	return &RevertError{Reason: DecodeRevert(data), Err: err}
}

// DecodeRevert renders revert data as "ErrorName(args)" using the vault ABI, or as the Error(string) reason.
func DecodeRevert(data []byte) string {
	if len(data) < 4 {
		return "empty revert data"
	}
	if reason, err := abi.UnpackRevert(data); err == nil {
		return reason
	}
	var sel [4]byte
	copy(sel[:], data[:4])
	for name, e := range ABI.Errors {
		if bytes.Equal(e.ID[:4], sel[:]) {
			vals, err := e.Inputs.Unpack(data[4:])
			if err != nil || len(vals) == 0 {
				return name
			}
			parts := make([]string, len(vals))
			for i, v := range vals {
				parts[i] = formatArg(v)
			}
			return name + "(" + strings.Join(parts, ",") + ")"
		}
	}
	return "unknown error 0x" + hex.EncodeToString(sel[:])
}
