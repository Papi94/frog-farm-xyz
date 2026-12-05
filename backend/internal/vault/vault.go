// Package vault provides typed bindings for FrogVault over go-ethereum's ABI package.
//
// The ABI is generated from the Foundry build by scripts/gen-vault-abi.sh and embedded here, together with the
// GuardedUniswapV3Adapter ABI, whose custom errors bubble up through FrogVault.execute.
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
	"time"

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

//go:embed abi/GuardedUniswapV3Adapter.abi.json
var guardedAdapterABIJSON []byte

// GuardedAdapterABI is the parsed GuardedUniswapV3Adapter ABI: its guard settings views and setters, and the pool
// check errors a simulation of FrogVault.execute can revert with.
var GuardedAdapterABI = mustParse(guardedAdapterABIJSON)

// errorABIs are the ABIs whose custom errors decodeRevert names, in order. Errors declared in both with the same
// signature, such as PriceFloor's StalePrice, share a selector and decode the same way.
var errorABIs = []*abi.ABI{&ABI, &GuardedAdapterABI}

// Simulation error codes for reverts a report can name more precisely than simulation-failed. Each is a shared line in
// the copy catalog (internal/catalog), whose tests check that every code here has one.
const (
	CodePoolSpotTwapDeviation = "pool-spot-twap-deviation"
	CodePoolOracleDeviation   = "pool-oracle-deviation"
	CodePoolHistoryShort      = "pool-history-short"
	CodePoolNotFound          = "pool-not-found"
	CodeOutputBelowFloor      = "output-below-floor"
	CodeOracleCheckRequired   = "oracle-check-required"
	CodeInputNotReceived      = "input-not-received"
	CodeTokenDecimals         = "token-decimals-unsupported"
	CodeFeedDecimals          = "feed-decimals-unsupported"
	CodePoolQuoteOverflow     = "pool-quote-overflow"
)

// revertCodes maps custom error names and Error(string) reasons to their simulation error code.
var revertCodes = map[string]string{
	"PoolSpotTwapDeviation":    CodePoolSpotTwapDeviation,
	"PoolOracleDeviation":      CodePoolOracleDeviation,
	"ObservationTooShort":      CodePoolHistoryShort,
	"PoolNotFound":             CodePoolNotFound,
	"OracleCheckRequired":      CodeOracleCheckRequired,
	"GrantInvalidated":         CodeGrantInvalidated,
	"InputNotReceived":         CodeInputNotReceived,
	"UnsupportedTokenDecimals": CodeTokenDecimals,
	"UnsupportedFeedDecimals":  CodeFeedDecimals,
	"QuoteOverflow":            CodePoolQuoteOverflow,
	// The vault's own output check, and SwapRouter02's minimum check, which the guarded adapter raises to its TWAP
	// floor. The reason does not say which floor bound.
	"InsufficientOutput":  CodeOutputBelowFloor,
	"Too little received": CodeOutputBelowFloor,
}

// SimulationCodes lists every code SimulationCode can return, sorted.
func SimulationCodes() []string {
	return []string{CodeFeedDecimals, CodeGrantInvalidated, CodeInputNotReceived, CodeOracleCheckRequired, CodeOutputBelowFloor,
		CodePoolHistoryShort, CodePoolNotFound, CodePoolOracleDeviation, CodePoolQuoteOverflow,
		CodePoolSpotTwapDeviation, CodeTokenDecimals}
}

// SimulationCode names a revert in err's chain by a simulation error code, such as pool-spot-twap-deviation for the
// guarded adapter's spot/TWAP check, or reports false when it has none.
func SimulationCode(err error) (string, bool) {
	var re *RevertError
	if !errors.As(err, &re) {
		return "", false
	}
	key := re.Name
	if key == "" {
		key = re.Reason
	}
	code, ok := revertCodes[key]
	return code, ok
}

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
	// Rate limit: at most MaxExecutionsPerWindow successful executions per WindowSeconds fixed window.
	MaxExecutionsPerWindow uint32
	WindowSeconds          uint32
	WindowStart            uint64
	ExecutionsInWindow     uint32
	Invalidated            bool // Read separately from the getGrant tuple on hardened vaults.
}

const CodeGrantInvalidated = "grant-invalidated"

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
	if g.Exists() && !g.Revoked {
		g.Invalidated, err = c.optionalBool(ctx, "grantInvalidated", id)
		if err != nil {
			return Grant{}, err
		}
	}
	return g, nil
}

// RequireOracle reports the vault's immutable policy. Older vaults lack this selector.
func (c *Client) RequireOracle(ctx context.Context) (bool, error) {
	return c.optionalBool(ctx, "requireOracle")
}

// optionalBool distinguishes a missing selector from an RPC failure or a revert carrying a reason.
func (c *Client) optionalBool(ctx context.Context, method string, args ...any) (bool, error) {
	data, err := ABI.Pack(method, args...)
	if err != nil {
		return false, err
	}
	out, err := c.caller.CallContract(ctx, ethereum.CallMsg{To: &c.address, Data: data}, nil)
	if err != nil {
		var de dataError
		if errors.As(err, &de) {
			if de.ErrorData() == "0x" || (de.ErrorData() == nil && err.Error() == "execution reverted") {
				return false, nil
			}
		} else if err.Error() == "execution reverted" {
			return false, nil
		}
		return false, fmt.Errorf("call %s: %w", method, WrapRevert(err))
	}
	if len(out) == 0 {
		return false, nil
	}
	if len(out) != 32 {
		return false, fmt.Errorf("call %s: invalid bool response length", method)
	}
	vals, err := ABI.Unpack(method, out)
	if err != nil {
		return false, fmt.Errorf("unpack %s: %w", method, err)
	}
	return vals[0].(bool), nil
}

// Owner reads the vault's current owner (Ownable2Step owner(), not the pending owner).
func (c *Client) Owner(ctx context.Context) (common.Address, error) {
	vals, err := c.call(ctx, "owner")
	if err != nil {
		return common.Address{}, err
	}
	a, ok := vals[0].(common.Address)
	if !ok {
		return common.Address{}, fmt.Errorf("unpack owner: unexpected %T", vals[0])
	}
	return a, nil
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

// RateLimit is the grant's execution allowance as FrogVault.executionsRemaining reports it.
type RateLimit struct {
	// Remaining is how many more executions the operator can make now.
	Remaining uint64 `json:"remaining"`
	// WindowResetsAt is the unix time when the current window ends, or 0 when no window is open.
	WindowResetsAt int64 `json:"windowResetsAt"`
}

// ExecutionsRemaining reads how many executions the grant still allows in the current window and when it resets.
func (c *Client) ExecutionsRemaining(ctx context.Context, id *big.Int) (RateLimit, error) {
	vals, err := c.call(ctx, "executionsRemaining", id)
	if err != nil {
		return RateLimit{}, err
	}
	remaining, resetsAt := vals[0].(*big.Int), vals[1].(*big.Int)
	if !remaining.IsUint64() || !resetsAt.IsInt64() {
		return RateLimit{}, errors.New("executionsRemaining: value out of range")
	}
	return RateLimit{Remaining: remaining.Uint64(), WindowResetsAt: resetsAt.Int64()}, nil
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
	// Name is the custom error name, empty for Error(string) and unknown reverts.
	Name string
	// Args are the decoded custom error arguments.
	Args []any
	Err  error
}

func (e *RevertError) Error() string { return "reverted: " + e.Reason }
func (e *RevertError) Unwrap() error { return e.Err }

// RateLimitedUntil returns the window reset time of a RateLimited(windowResetsAt) revert in err's chain.
func RateLimitedUntil(err error) (int64, bool) {
	var re *RevertError
	if !errors.As(err, &re) || re.Name != "RateLimited" || len(re.Args) != 1 {
		return 0, false
	}
	at, ok := re.Args[0].(*big.Int)
	if !ok || !at.IsInt64() {
		return 0, false
	}
	return at.Int64(), true
}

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
	name, args, reason := decodeRevert(data)
	return &RevertError{Reason: reason, Name: name, Args: args, Err: err}
}

// DecodeRevert renders revert data as "ErrorName(args)" using the vault ABI, or as the Error(string) reason.
// RateLimited also names the window reset time in UTC.
func DecodeRevert(data []byte) string {
	_, _, reason := decodeRevert(data)
	return reason
}

// decodeRevert returns the custom error name and arguments (empty for other reverts) and the rendered reason.
func decodeRevert(data []byte) (string, []any, string) {
	if len(data) < 4 {
		return "", nil, "empty revert data"
	}
	if reason, err := abi.UnpackRevert(data); err == nil {
		return "", nil, reason
	}
	var sel [4]byte
	copy(sel[:], data[:4])
	for _, a := range errorABIs {
		for name, e := range a.Errors {
			if !bytes.Equal(e.ID[:4], sel[:]) {
				continue
			}
			vals, err := e.Inputs.Unpack(data[4:])
			if err != nil || len(vals) == 0 {
				return name, nil, name
			}
			parts := make([]string, len(vals))
			for i, v := range vals {
				parts[i] = formatArg(v)
			}
			reason := name + "(" + strings.Join(parts, ",") + ")"
			if at, ok := vals[0].(*big.Int); ok && name == "RateLimited" && at.IsInt64() {
				reason += ": grant execution limit reached; window resets at " + FormatTime(at.Int64())
			}
			return name, vals, reason
		}
	}
	return "", nil, "unknown error 0x" + hex.EncodeToString(sel[:])
}

// FormatTime renders a unix time as RFC 3339 in UTC.
func FormatTime(unix int64) string { return time.Unix(unix, 0).UTC().Format(time.RFC3339) }
