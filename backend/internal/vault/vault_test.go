package vault

import (
	"context"
	"errors"
	"math/big"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/core/types"
)

var addr = common.HexToAddress("0x1000000000000000000000000000000000000001")

func TestEmbeddedABIHasVaultSurface(t *testing.T) {
	for _, m := range []string{"execute", "getGrant", "getToken", "priceFloor", "isRouteAllowed", "isAdapterEnabled",
		"nextGrantId", "setTokens", "grant", "revoke", "withdraw", "ownerExecute", "multicall", "setAdapter",
		"executionsRemaining"} {
		if _, ok := ABI.Methods[m]; !ok {
			t.Errorf("missing method %s", m)
		}
	}
	for _, e := range []string{"Executed", "GrantCreated", "GrantRateLimitSet", "GrantRevoked", "TokenSet", "AdapterSet",
		"Withdrawn", "OwnerCallExecuted"} {
		if _, ok := ABI.Events[e]; !ok {
			t.Errorf("missing event %s", e)
		}
	}
	if got := ABI.Methods["execute"].Sig; got != "execute(uint256,uint256,uint256,bytes,uint256)" {
		t.Errorf("execute signature %s", got)
	}
}

// stubCaller answers each selector with packed outputs.
type stubCaller map[string][]any

func (s stubCaller) CallContract(_ context.Context, msg ethereum.CallMsg, _ *big.Int) ([]byte, error) {
	m, err := ABI.MethodById(msg.Data[:4])
	if err != nil {
		return nil, err
	}
	out, ok := s[m.Name]
	if !ok {
		if m.Name == "grantInvalidated" || m.Name == "requireOracle" {
			return nil, &dataErr{"0x"}
		}
		return nil, &dataErr{"0x" + common.Bytes2Hex(append(ABI.Errors["UnknownGrant"].ID.Bytes()[:4], common.BigToHash(big.NewInt(9)).Bytes()...))}
	}
	return m.Outputs.Pack(out...)
}

type dataErr struct{ data string }

func (e *dataErr) Error() string          { return "execution reverted" }
func (e *dataErr) ErrorData() interface{} { return e.data }

func TestOptionalVaultOraclePolicy(t *testing.T) {
	old := NewClient(stubCaller{}, addr)
	if required, err := old.RequireOracle(context.Background()); required || err != nil {
		t.Fatalf("old vault: required %v, err %v", required, err)
	}
	hardened := NewClient(stubCaller{"requireOracle": {true}}, addr)
	if required, err := hardened.RequireOracle(context.Background()); !required || err != nil {
		t.Fatalf("hardened vault: required %v, err %v", required, err)
	}
	if _, err := NewClient(stubCaller{"requireOracle": {"invalid"}}, addr).RequireOracle(context.Background()); err == nil {
		t.Fatal("nonempty failure was treated as a missing selector")
	}
}

func TestReads(t *testing.T) {
	type grantTuple struct {
		Operator               common.Address
		Adapter                common.Address
		TokenIn                common.Address
		TokenOut               common.Address
		MaxAmountPerTrade      *big.Int
		TotalBudget            *big.Int
		Spent                  *big.Int
		Expiry                 uint64
		Revoked                bool
		MaxExecutionsPerWindow uint32
		WindowSeconds          uint32
		WindowStart            uint64
		ExecutionsInWindow     uint32
	}
	type tokenTuple struct {
		Allowed             bool
		OracleCheckDisabled bool
		Feed                common.Address
		MaxSpreadBps        uint16
		MaxStaleness        uint32
	}
	op := common.HexToAddress("0x2")
	c := NewClient(stubCaller{
		"getGrant": {grantTuple{Operator: op, MaxAmountPerTrade: big.NewInt(100), TotalBudget: big.NewInt(300),
			Spent: big.NewInt(120), Expiry: 42, MaxExecutionsPerWindow: 4, WindowSeconds: 21600, WindowStart: 40,
			ExecutionsInWindow: 1}},
		"getToken":         {tokenTuple{Allowed: true, Feed: op, MaxSpreadBps: 100, MaxStaleness: 90000}},
		"priceFloor":       {true, big.NewInt(777)},
		"isRouteAllowed":   {true},
		"isAdapterEnabled": {false},
	}, addr)
	ctx := context.Background()
	g, err := c.GetGrant(ctx, big.NewInt(1))
	if err != nil || g.Operator != op || g.Expiry != 42 || g.Remaining().Int64() != 180 || !g.Exists() ||
		g.MaxExecutionsPerWindow != 4 || g.WindowSeconds != 21600 || g.WindowStart != 40 || g.ExecutionsInWindow != 1 {
		t.Fatalf("grant %+v %v", g, err)
	}
	tc, err := c.GetToken(ctx, op)
	if err != nil || !tc.Allowed || tc.MaxSpreadBps != 100 || tc.MaxStaleness != 90000 {
		t.Fatalf("token %+v %v", tc, err)
	}
	ok, floor, err := c.PriceFloor(ctx, big.NewInt(1), big.NewInt(5))
	if err != nil || !ok || floor.Int64() != 777 {
		t.Fatalf("floor %v %v %v", ok, floor, err)
	}
	if ok, err := c.IsRouteAllowed(ctx, big.NewInt(1), RouteHash([]byte{1})); err != nil || !ok {
		t.Fatal("route")
	}
	if ok, err := c.IsAdapterEnabled(ctx, op); err != nil || ok {
		t.Fatal("adapter")
	}
	_, err = NewClient(stubCaller{}, addr).GetGrant(ctx, big.NewInt(9))
	var re *RevertError
	if !errors.As(err, &re) || !strings.HasPrefix(re.Reason, "UnknownGrant(9)") {
		t.Fatalf("revert decoding: %v", err)
	}
}

func TestDecodeRevert(t *testing.T) {
	data := append([]byte{}, ABI.Errors["AmountAboveTradeLimit"].ID.Bytes()[:4]...)
	if got := DecodeRevert(data); got != "AmountAboveTradeLimit" {
		t.Errorf("got %s", got)
	}
	stale := ABI.Errors["StalePrice"]
	args, _ := stale.Inputs.Pack(addr)
	if got := DecodeRevert(append(append([]byte{}, stale.ID[:4]...), args...)); got != "StalePrice("+addr.Hex()+")" {
		t.Errorf("got %s", got)
	}
	reason := hexutil.MustDecode("0x08c379a0" +
		"0000000000000000000000000000000000000000000000000000000000000020" +
		"0000000000000000000000000000000000000000000000000000000000000013" +
		"546f6f206c6974746c6520726563656976656400000000000000000000000000")
	if got := DecodeRevert(reason); got != "Too little received" {
		t.Errorf("got %s", got)
	}
	if got := DecodeRevert([]byte{1, 2, 3, 4}); !strings.HasPrefix(got, "unknown error") {
		t.Errorf("got %s", got)
	}
}

func TestRateLimitedRevert(t *testing.T) {
	rl := ABI.Errors["RateLimited"]
	if rl.Sig != "RateLimited(uint256)" {
		t.Fatalf("RateLimited signature %s", rl.Sig)
	}
	args, _ := rl.Inputs.Pack(big.NewInt(1_800_021_600))
	data := append(append([]byte{}, rl.ID[:4]...), args...)
	want := "RateLimited(1800021600): grant execution limit reached; window resets at 2027-01-15T14:00:00Z"
	if got := DecodeRevert(data); got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
	err := WrapRevert(&dataErr{hexutil.Encode(data)})
	if at, ok := RateLimitedUntil(err); !ok || at != 1_800_021_600 {
		t.Fatalf("RateLimitedUntil %d %v", at, ok)
	}
	other := WrapRevert(&dataErr{hexutil.Encode(ABI.Errors["BudgetExceeded"].ID.Bytes()[:4])})
	if _, ok := RateLimitedUntil(other); ok {
		t.Fatal("BudgetExceeded read as RateLimited")
	}
	if _, ok := RateLimitedUntil(errors.New("execution reverted")); ok {
		t.Fatal("plain error read as RateLimited")
	}
}

func TestExecutionsRemaining(t *testing.T) {
	c := NewClient(stubCaller{"executionsRemaining": {big.NewInt(2), big.NewInt(1_800_021_600)}}, addr)
	rl, err := c.ExecutionsRemaining(context.Background(), big.NewInt(1))
	if err != nil || rl.Remaining != 2 || rl.WindowResetsAt != 1_800_021_600 {
		t.Fatalf("rate limit %+v %v", rl, err)
	}
	_, err = NewClient(stubCaller{}, addr).ExecutionsRemaining(context.Background(), big.NewInt(9))
	var re *RevertError
	if !errors.As(err, &re) || re.Name != "UnknownGrant" {
		t.Fatalf("unknown grant: %v", err)
	}
}

func TestParseExecutedFiltersByVault(t *testing.T) {
	ev := ABI.Events["Executed"]
	data, err := ev.Inputs.NonIndexed().Pack(common.HexToAddress("0xa"), common.HexToAddress("0xb"),
		big.NewInt(25), big.NewInt(13), big.NewInt(12), RouteHash([]byte{1}))
	if err != nil {
		t.Fatal(err)
	}
	topics := []common.Hash{ev.ID, common.BigToHash(big.NewInt(3)), common.BytesToHash(common.HexToAddress("0xc").Bytes())}
	logs := []*types.Log{
		{Address: addr, Topics: topics, Data: data},
		{Address: common.HexToAddress("0xdead"), Topics: topics, Data: data}, // spoofed from another contract
	}
	got, err := ParseExecuted(addr, logs)
	if err != nil || len(got) != 1 {
		t.Fatalf("%v %v", got, err)
	}
	e := got[0]
	if e.GrantID.Int64() != 3 || e.AmountOut.Int64() != 13 || e.MinAmountOut.Int64() != 12 || e.RouteHash != RouteHash([]byte{1}) {
		t.Fatalf("%+v", e)
	}
}

func TestDecodeGuardedAdapterErrors(t *testing.T) {
	pool := common.HexToAddress("0x00000000000000000000000000000000000000aa")
	e := GuardedAdapterABI.Errors["PoolSpotTwapDeviation"]
	if e.Sig != "PoolSpotTwapDeviation(address,int24,int24,uint256,uint256)" {
		t.Fatalf("signature %s", e.Sig)
	}
	args, err := e.Inputs.Pack(pool, big.NewInt(-500), big.NewInt(0), big.NewInt(512), big.NewInt(200))
	if err != nil {
		t.Fatal(err)
	}
	data := append(append([]byte{}, e.ID[:4]...), args...)
	want := "PoolSpotTwapDeviation(" + pool.Hex() + ",-500,0,512,200)"
	if got := DecodeRevert(data); got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
	wrapped := WrapRevert(&dataErr{hexutil.Encode(data)})
	if code, ok := SimulationCode(wrapped); !ok || code != CodePoolSpotTwapDeviation {
		t.Fatalf("code %q %v", code, ok)
	}

	short := GuardedAdapterABI.Errors["ObservationTooShort"]
	args, _ = short.Inputs.Pack(pool, uint16(1), uint32(300))
	wrapped = WrapRevert(&dataErr{hexutil.Encode(append(append([]byte{}, short.ID[:4]...), args...))})
	if code, ok := SimulationCode(wrapped); !ok || code != CodePoolHistoryShort {
		t.Fatalf("code %q %v", code, ok)
	}
	for name, want := range map[string]string{"InputNotReceived": CodeInputNotReceived, "QuoteOverflow": CodePoolQuoteOverflow,
		"UnsupportedTokenDecimals": CodeTokenDecimals, "UnsupportedFeedDecimals": CodeFeedDecimals} {
		e := GuardedAdapterABI.Errors[name]
		var packed []byte
		switch name {
		case "InputNotReceived":
			packed, _ = e.Inputs.Pack(big.NewInt(99), big.NewInt(100))
		case "QuoteOverflow":
		default:
			packed, _ = e.Inputs.Pack(pool, uint8(37))
		}
		data := append(append([]byte{}, e.ID[:4]...), packed...)
		if code, ok := SimulationCode(WrapRevert(&dataErr{hexutil.Encode(data)})); !ok || code != want {
			t.Errorf("%s: code %q %v, want %s", name, code, ok, want)
		}
	}
	reason := "0x08c379a0" +
		"0000000000000000000000000000000000000000000000000000000000000020" +
		"0000000000000000000000000000000000000000000000000000000000000013" +
		"546f6f206c6974746c6520726563656976656400000000000000000000000000"
	if code, ok := SimulationCode(WrapRevert(&dataErr{reason})); !ok || code != CodeOutputBelowFloor {
		t.Fatalf("Too little received: %q %v", code, ok)
	}
	if _, ok := SimulationCode(WrapRevert(&dataErr{hexutil.Encode(ABI.Errors["BudgetExceeded"].ID.Bytes()[:4])})); ok {
		t.Fatal("BudgetExceeded has no simulation code")
	}
	if _, ok := SimulationCode(errors.New("execution reverted")); ok {
		t.Fatal("plain error has a simulation code")
	}
	for name := range revertCodes {
		if _, inVault := ABI.Errors[name]; !inVault && name != "Too little received" {
			if _, inAdapter := GuardedAdapterABI.Errors[name]; !inAdapter {
				t.Errorf("revertCodes names %s, which no embedded ABI declares", name)
			}
		}
	}
	seen := map[string]bool{}
	for _, c := range revertCodes {
		seen[c] = true
	}
	if len(seen) != len(SimulationCodes()) {
		t.Errorf("SimulationCodes lists %d codes, revertCodes maps to %d", len(SimulationCodes()), len(seen))
	}
	for _, c := range SimulationCodes() {
		if !seen[c] {
			t.Errorf("SimulationCodes lists unused %s", c)
		}
	}
}

func TestGuardedAdapterReads(t *testing.T) {
	ctx := context.Background()
	vaultAddr := common.HexToAddress("0x00000000000000000000000000000000000000bb")
	cfg := struct {
		TwapCheckDisabled         bool   `abi:"twapCheckDisabled"`
		OracleCheckDisabled       bool   `abi:"oracleCheckDisabled"`
		MaxSpotTwapDeviationBps   uint16 `abi:"maxSpotTwapDeviationBps"`
		MaxSpotOracleDeviationBps uint16 `abi:"maxSpotOracleDeviationBps"`
		MaxSlippageBps            uint16 `abi:"maxSlippageBps"`
		TwapWindow                uint32 `abi:"twapWindow"`
	}{false, true, 200, 300, 50, 300}
	caller := guardStub{
		"guardSettings":  {cfg, true},
		"twapQuote":      {big.NewInt(999_500), big.NewInt(994_503)},
		"oracleRequired": {true},
	}
	g := NewGuardedAdapter(caller, addr)
	s, err := g.GuardSettings(ctx, vaultAddr)
	if err != nil || !s.IsDefault || !s.Config.OracleCheckDisabled || s.Config.MaxSlippageBps != 50 || s.Config.TwapWindow != 300 {
		t.Fatalf("settings %+v %v", s, err)
	}
	q, err := g.TwapQuote(ctx, vaultAddr, []byte{1}, big.NewInt(1_000_000_000))
	if err != nil || q.TwapAmountOut.Int64() != 999_500 || q.MinAmountOut.Int64() != 994_503 {
		t.Fatalf("quote %+v %v", q, err)
	}
	if req, err := g.OracleRequired(ctx); err != nil || !req {
		t.Fatalf("oracleRequired %v %v", req, err)
	}
	for _, m := range []string{"maxSlippageBps", "twapMinOut", "previewSwap", "setGuardConfig", "resetGuardConfig"} {
		if _, ok := GuardedAdapterABI.Methods[m]; !ok {
			t.Errorf("adapter ABI lacks %s", m)
		}
	}
}

// guardStub answers guarded adapter calls with packed outputs.
type guardStub map[string][]any

func (s guardStub) CallContract(_ context.Context, msg ethereum.CallMsg, _ *big.Int) ([]byte, error) {
	m, err := GuardedAdapterABI.MethodById(msg.Data[:4])
	if err != nil {
		return nil, err
	}
	return m.Outputs.Pack(s[m.Name]...)
}

// TestDecodeMainnetHardeningErrors checks that the errors added by the mainnet contract hardening decode by name from
// the embedded ABIs, and that errors shared between the vault and the guarded adapter keep one selector.
func TestDecodeMainnetHardeningErrors(t *testing.T) {
	for _, m := range []string{"requireOracle", "grantInvalidated", "tokenFirstValidGrantId", "MAX_STALENESS",
		"renounceOwnership"} {
		if _, ok := ABI.Methods[m]; !ok {
			t.Errorf("missing method %s", m)
		}
	}
	if _, ok := ABI.Events["TokenProtectionWeakened"]; !ok {
		t.Error("missing event TokenProtectionWeakened")
	}
	// getGrant and getToken keep their output shapes, so this client still reads the deployed testnet vaults.
	if got := len(ABI.Methods["getGrant"].Outputs[0].Type.TupleElems); got != 13 {
		t.Errorf("getGrant tuple has %d fields", got)
	}
	if got := len(ABI.Methods["getToken"].Outputs[0].Type.TupleElems); got != 5 {
		t.Errorf("getToken tuple has %d fields", got)
	}

	invalidated := ABI.Errors["GrantInvalidated"]
	args, _ := invalidated.Inputs.Pack(big.NewInt(7))
	if got := DecodeRevert(append(append([]byte{}, invalidated.ID[:4]...), args...)); got != "GrantInvalidated(7)" {
		t.Errorf("got %s", got)
	}
	for _, name := range []string{"RenounceDisabled", "FloorOverflow"} {
		if got := DecodeRevert(ABI.Errors[name].ID.Bytes()[:4]); got != name {
			t.Errorf("got %s, want %s", got, name)
		}
	}
	for _, name := range []string{"OracleCheckRequired", "InsufficientOutput", "UnsupportedTokenDecimals",
		"UnsupportedFeedDecimals"} {
		v, a := ABI.Errors[name], GuardedAdapterABI.Errors[name]
		if v.ID != a.ID {
			t.Errorf("%s: vault %s and adapter %s differ", name, v.Sig, a.Sig)
		}
	}
	// The guarded adapter's own net-output check maps to the same code as the vault's.
	out := GuardedAdapterABI.Errors["InsufficientOutput"]
	args, _ = out.Inputs.Pack(big.NewInt(99), big.NewInt(100))
	data := append(append([]byte{}, out.ID[:4]...), args...)
	if code, ok := SimulationCode(WrapRevert(&dataErr{hexutil.Encode(data)})); !ok || code != CodeOutputBelowFloor {
		t.Fatalf("InsufficientOutput: %q %v", code, ok)
	}
}
