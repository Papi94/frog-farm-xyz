package minout

import (
	"bytes"
	"context"
	"errors"
	"math/big"
	"testing"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/route"
)

func TestLessSlippageRoundsUp(t *testing.T) {
	for _, c := range []struct {
		q    int64
		bps  int64
		want int64
	}{
		{10_000, 50, 9_950}, {10_001, 50, 9_951}, {1, 50, 1}, {1, 500, 1}, {100, 500, 95}, {100, 0, 100}, {100, 9_000, 95},
	} {
		if got := LessSlippage(big.NewInt(c.q), c.bps); got.Int64() != c.want {
			t.Errorf("LessSlippage(%d, %d) = %s, want %d", c.q, c.bps, got, c.want)
		}
	}
}

// The matrix of the package rule: price check on or off, quote or none, guarded adapter or not.
func TestCompute(t *testing.T) {
	n := big.NewInt
	cases := []struct {
		name  string
		in    Input
		min   int64
		basis string
		hold  string
		slip  int64
	}{
		{"on, quote bound above floor", Input{OracleChecked: true, Floor: n(900), Quote: Quote{AmountOut: n(1000)}}, 995, BasisQuote, "", 50},
		{"on, floor above quote bound", Input{OracleChecked: true, Floor: n(999), Quote: Quote{AmountOut: n(1000)}}, 999, BasisOracleFloor, "", 50},
		{"on, no quote", Input{OracleChecked: true, Floor: n(900), QuoteErr: ErrNoQuoter}, 900, BasisOracleFloor, "", 50},
		{"on, zero floor", Input{OracleChecked: true, Floor: n(0), Quote: Quote{AmountOut: n(1000)}}, 0, "", HoldOracleFloor, 50},
		{"off, quote", Input{Floor: n(0), Quote: Quote{AmountOut: n(1000)}, SlippageBps: 100}, 990, BasisQuote, "", 100},
		{"off, quote, slippage above the limit", Input{Quote: Quote{AmountOut: n(1000)}, SlippageBps: 2000}, 950, BasisQuote, "", 500},
		{"off, no quote", Input{QuoteErr: errors.New("reverted")}, 0, "", HoldQuoteUnavailable, 50},
		{"off, zero quote", Input{Quote: Quote{AmountOut: n(0)}}, 0, "", HoldQuoteUnavailable, 50},
		{"off, guard floor only", Input{Quote: Quote{GuardFloor: n(970), GuardSlippageBps: 30}, SlippageBps: 10}, 970, BasisGuardTWAP, "", 30},
		{"off, guard floor below quote bound", Input{Quote: Quote{AmountOut: n(1000), GuardFloor: n(960), GuardSlippageBps: 30}}, 997, BasisQuote, "", 30},
		{"on, guarded, TWAP floor highest", Input{OracleChecked: true, Floor: n(900), Quote: Quote{AmountOut: n(1000), GuardFloor: n(999), GuardSlippageBps: 50}}, 999, BasisGuardTWAP, "", 50},
	}
	for _, c := range cases {
		r := Compute(c.in)
		if r.Hold != c.hold || r.SlippageBps != c.slip {
			t.Errorf("%s: hold %q slip %d, want %q %d", c.name, r.Hold, r.SlippageBps, c.hold, c.slip)
			continue
		}
		if c.hold != "" {
			if r.MinOut != nil {
				t.Errorf("%s: a hold carries minimum %s", c.name, r.MinOut)
			}
			continue
		}
		if r.MinOut == nil || r.MinOut.Int64() != c.min || r.Basis != c.basis {
			t.Errorf("%s: min %v basis %s, want %d %s", c.name, r.MinOut, r.Basis, c.min, c.basis)
		}
		if r.MinOut.Sign() <= 0 {
			t.Errorf("%s: zero minimum", c.name)
		}
	}
}

type fakeChain struct {
	answers map[string][]any // method -> outputs
	errs    map[string]error
	calls   []string
	to      []common.Address
}

func (f *fakeChain) CallContract(_ context.Context, msg ethereum.CallMsg, _ *big.Int) ([]byte, error) {
	m, err := ABI.MethodById(msg.Data[:4])
	if err != nil {
		return nil, err
	}
	f.calls, f.to = append(f.calls, m.Name), append(f.to, *msg.To)
	if e := f.errs[m.Name]; e != nil {
		return nil, e
	}
	out, ok := f.answers[m.Name]
	if !ok {
		return nil, errors.New("execution reverted")
	}
	return m.Outputs.Pack(out...)
}

var (
	tokA    = common.HexToAddress("0x1000000000000000000000000000000000000001")
	tokB    = common.HexToAddress("0x2000000000000000000000000000000000000002")
	adapter = common.HexToAddress("0x3000000000000000000000000000000000000003")
	quoter  = common.HexToAddress("0x4000000000000000000000000000000000000004")
	v4q     = common.HexToAddress("0x5000000000000000000000000000000000000005")
	vaultA  = common.HexToAddress("0x6000000000000000000000000000000000000006")
)

func v3Path() []byte {
	return append(append(append([]byte{}, tokA.Bytes()...), 0x00, 0x0b, 0xb8), tokB.Bytes()...)
}

func TestVenueTokenPair(t *testing.T) {
	c := &fakeChain{answers: map[string][]any{"quote": {big.NewInt(777)}}}
	v := &Venue{Caller: c, Vault: vaultA}
	q, err := v.Quote(context.Background(), Request{Adapter: adapter, TokenIn: tokA, TokenOut: tokB, Encoding: route.EncodingTokenPair,
		Path: append(tokA.Bytes(), tokB.Bytes()...), AmountIn: big.NewInt(10)})
	if err != nil || q.AmountOut.Int64() != 777 || q.Source != "oracle-swap-adapter" || c.to[0] != adapter {
		t.Fatalf("%+v %v %v", q, err, c.to)
	}
	c.answers["quote"] = []any{new(big.Int)}
	if _, err := v.Quote(context.Background(), Request{Adapter: adapter, TokenIn: tokA, TokenOut: tokB, Encoding: route.EncodingTokenPair,
		Path: append(tokA.Bytes(), tokB.Bytes()...), AmountIn: big.NewInt(10)}); err == nil {
		t.Fatal("a zero quote is no quote")
	}
}

func TestVenueV3AndGuarded(t *testing.T) {
	path := v3Path()
	req := Request{Adapter: adapter, TokenIn: tokA, TokenOut: tokB, Encoding: route.EncodingV3Path, Path: path, AmountIn: big.NewInt(1000)}
	c := &fakeChain{answers: map[string][]any{
		"quoteExactInput": {big.NewInt(990), []*big.Int{}, []uint32{}, big.NewInt(1)},
		"maxSlippageBps":  {uint16(40)},
		"twapMinOut":      {big.NewInt(980)},
	}}
	// Plain UniswapV3Adapter: QuoterV2 only.
	q, err := (&Venue{Caller: c, Vault: vaultA, QuoterV2: quoter}).Quote(context.Background(), req)
	if err != nil || q.AmountOut.Int64() != 990 || q.GuardFloor != nil || q.Source != "uniswap-v3-quoter" {
		t.Fatalf("%+v %v", q, err)
	}
	// No QuoterV2 configured: no quote.
	if _, err := (&Venue{Caller: c, Vault: vaultA}).Quote(context.Background(), req); !errors.Is(err, ErrNoQuoter) {
		t.Fatalf("want ErrNoQuoter, got %v", err)
	}
	// Guarded: the TWAP floor and the vault's own slippage, read with the vault.
	c.calls = nil
	g := &Venue{Caller: c, Vault: vaultA, QuoterV2: quoter, Guarded: []common.Address{adapter}}
	q, err = g.Quote(context.Background(), req)
	if err != nil || q.AmountOut.Int64() != 990 || q.GuardFloor.Int64() != 980 || q.GuardSlippageBps != 40 {
		t.Fatalf("%+v %v", q, err)
	}
	// Guarded with the spot quote failing: the TWAP floor alone is still a quote.
	c.errs = map[string]error{"quoteExactInput": errors.New("execution reverted")}
	q, err = g.Quote(context.Background(), req)
	if err != nil || q.AmountOut != nil || q.GuardFloor.Int64() != 980 {
		t.Fatalf("%+v %v", q, err)
	}
	// Guarded with a TWAP failure (ObservationTooShort): no quote.
	c.errs = map[string]error{"twapMinOut": errors.New("ObservationTooShort")}
	if _, err := g.Quote(context.Background(), req); err == nil {
		t.Fatal("a failed TWAP read is no quote")
	}
	// A route for other tokens is refused before any call.
	c.calls = nil
	bad := req
	bad.TokenOut = vaultA
	if _, err := g.Quote(context.Background(), bad); err == nil || len(c.calls) != 0 {
		t.Fatalf("mismatched route: %v %v", err, c.calls)
	}
}

func TestVenueV4(t *testing.T) {
	key := route.PoolKey{Currency0: tokA, Currency1: tokB, Fee: 3000, TickSpacing: 60}
	path := key.Encode()
	c := &fakeChain{answers: map[string][]any{"quoteExactInputSingle": {big.NewInt(555), big.NewInt(1)}}}
	v := &Venue{Caller: c, Vault: vaultA, V4Quoter: v4q}
	q, err := v.Quote(context.Background(), Request{Adapter: adapter, TokenIn: tokB, TokenOut: tokA, Encoding: route.EncodingV4PoolKey, Path: path, AmountIn: big.NewInt(9)})
	if err != nil || q.AmountOut.Int64() != 555 || c.to[0] != v4q {
		t.Fatalf("%+v %v", q, err)
	}
	if _, err := (&Venue{Caller: c}).Quote(context.Background(), Request{TokenIn: tokB, TokenOut: tokA, Encoding: route.EncodingV4PoolKey, Path: path, AmountIn: big.NewInt(9)}); !errors.Is(err, ErrNoQuoter) {
		t.Fatalf("no V4Quoter: %v", err)
	}
	if !bytes.Equal(path, key.Encode()) {
		t.Fatal("path changed")
	}
}

func TestVenueOracleRequired(t *testing.T) {
	c := &fakeChain{answers: map[string][]any{"oracleRequired": {true}}}
	v := &Venue{Caller: c}
	if req, err := v.OracleRequired(context.Background(), adapter); !req || err != nil {
		t.Fatalf("%v %v", req, err)
	}
	c.answers["oracleRequired"] = []any{false}
	if req, err := v.OracleRequired(context.Background(), adapter); req || err != nil {
		t.Fatalf("%v %v", req, err)
	}
	delete(c.answers, "oracleRequired")
	if req, err := v.OracleRequired(context.Background(), adapter); !req || err == nil {
		t.Fatal("an unreadable profile must count as required")
	}
}
