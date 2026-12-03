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
		"nextGrantId", "setTokens", "grant", "revoke", "withdraw", "ownerExecute", "multicall", "setAdapter"} {
		if _, ok := ABI.Methods[m]; !ok {
			t.Errorf("missing method %s", m)
		}
	}
	for _, e := range []string{"Executed", "GrantCreated", "GrantRevoked", "TokenSet", "AdapterSet", "Withdrawn", "OwnerCallExecuted"} {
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
		return nil, &dataErr{"0x" + common.Bytes2Hex(append(ABI.Errors["UnknownGrant"].ID.Bytes()[:4], common.BigToHash(big.NewInt(9)).Bytes()...))}
	}
	return m.Outputs.Pack(out...)
}

type dataErr struct{ data string }

func (e *dataErr) Error() string          { return "execution reverted" }
func (e *dataErr) ErrorData() interface{} { return e.data }

func TestReads(t *testing.T) {
	type grantTuple struct {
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
			Spent: big.NewInt(120), Expiry: 42}},
		"getToken":         {tokenTuple{Allowed: true, Feed: op, MaxSpreadBps: 100, MaxStaleness: 90000}},
		"priceFloor":       {true, big.NewInt(777)},
		"isRouteAllowed":   {true},
		"isAdapterEnabled": {false},
	}, addr)
	ctx := context.Background()
	g, err := c.GetGrant(ctx, big.NewInt(1))
	if err != nil || g.Operator != op || g.Expiry != 42 || g.Remaining().Int64() != 180 || !g.Exists() {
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
