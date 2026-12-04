package route

import (
	"bytes"
	"context"
	"errors"
	"math/big"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

// Hedera testnet (chain 296) demo deployment, from deploy/records/296.
var (
	tUSDC        = common.HexToAddress("0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb")
	tWBTC        = common.HexToAddress("0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1")
	oracleSwap   = common.HexToAddress("0xcfe85927E3A426608A8a69B5e907aF6349E172Ee")
	dynamicHooks = common.HexToAddress("0x81f989dcB1677ccEa3A4f822aa871c08bD2400C4")
)

// Route hashes read from chain 296. Vault 0xc9Ba16C1BE988E2D541948dcc09f68B096872E25 emitted GrantCreated for grant 2
// (tWBTC to tUSDC) with routeHashes [sellPairHash], and for grants 1 and 3 (tUSDC to tWBTC) with [buyPairHash].
// isRouteAllowed(2, sellPairHash) returns true and isRouteAllowed(2, buyPairHash) returns false.
const (
	buyPairHash  = "0xc2c225540bedd21069b704edef7247759da198ab012fcb8b0d147835f74a4190"
	sellPairHash = "0xcf0b3b5b9efb0e541091c4485548947ea46962e6b1640dce49d37716126ddb5f"
	// v4 vectors from `cast abi-encode 'f((address,address,uint24,int24,address))' ...` and `cast keccak`.
	v4NvdaHash   = "0xc8c52ec416fe9d3b6e70a2e4ccde7cece3b8318d109a1aa1bbc7e0980c4fe985"
	v4NegTSHash  = "0xf608a3f90664a032eb7feeca816feb317ac2fa1d54778ad2589f6eba16220d95"
	v4NvdaRouteX = "0x000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913" +
		"000000000000000000000000b20000000000000000000078ee7ce2fe4908108c" +
		"0000000000000000000000000000000000000000000000000000000000800000" +
		"000000000000000000000000000000000000000000000000000000000000000a" +
		"00000000000000000000000081f989dcb1677ccea3a4f822aa871c08bd2400c4"
)

func TestTokenPairMatchesChain296(t *testing.T) {
	buy := TokenPair(tUSDC, tWBTC)
	if len(buy) != TokenPairLen {
		t.Fatalf("len %d", len(buy))
	}
	// deploy/records/296 records the demo grant's route bytes.
	if want := common.FromHex("0x600d1f5c7116e9b9001fd8d633446f902c8be5fb9a65dcb03d3e1fbf2d4608f35fb126d8d98171e1"); !bytes.Equal(buy, want) {
		t.Fatalf("route %x, want %x", buy, want)
	}
	if got := Hash(buy).Hex(); got != buyPairHash {
		t.Fatalf("buy hash %s, want %s", got, buyPairHash)
	}
	sell := TokenPair(tWBTC, tUSDC)
	if got := Hash(sell).Hex(); got != sellPairHash {
		t.Fatalf("sell hash %s, want %s (grant 2 on chain 296)", got, sellPairHash)
	}
	// Hash is the vault's keccak256(route).
	if Hash(sell) != crypto.Keccak256Hash(sell) {
		t.Fatal("hash is not keccak256")
	}
}

func TestEncodingValidate(t *testing.T) {
	v3 := append(append(append([]byte{}, tUSDC.Bytes()...), 0x00, 0x0b, 0xb8), tWBTC.Bytes()...)
	v3TwoHop := append(append(append(append([]byte{}, tUSDC.Bytes()...), 0x00, 0x01, 0xf4), oracleSwap.Bytes()...), append([]byte{0x00, 0x0b, 0xb8}, tWBTC.Bytes()...)...)
	v3ZeroFee := append(append(append([]byte{}, tUSDC.Bytes()...), 0, 0, 0), tWBTC.Bytes()...)
	v3Loop := append(append(append(append([]byte{}, tUSDC.Bytes()...), 0x00, 0x0b, 0xb8), tUSDC.Bytes()...), append([]byte{0x00, 0x0b, 0xb8}, tWBTC.Bytes()...)...)
	v3TooLong := append([]byte{}, tUSDC.Bytes()...)
	for i := 0; i < MaxV3Hops; i++ {
		v3TooLong = append(append(v3TooLong, 0x00, 0x0b, 0xb8), oracleSwap.Bytes()...)
		v3TooLong = append(append(v3TooLong, 0x00, 0x0b, 0xb8), tUSDC.Bytes()...)
	}
	v3TooLong = append(append(v3TooLong, 0x00, 0x0b, 0xb8), tWBTC.Bytes()...)

	pairKey := PoolKey{Currency0: tUSDC, Currency1: tWBTC, Fee: 3000, TickSpacing: 60}
	v4 := pairKey.Encode()
	dirty := func(i int, b byte) []byte { c := append([]byte{}, v4...); c[i] = b; return c }
	unsorted := PoolKey{Currency0: tWBTC, Currency1: tUSDC, Fee: 3000, TickSpacing: 60}.Encode()
	native := PoolKey{Currency0: common.Address{}, Currency1: tUSDC, Fee: 3000, TickSpacing: 60}.Encode()
	feeTooHigh := PoolKey{Currency0: tUSDC, Currency1: tWBTC, Fee: 1_000_001, TickSpacing: 60}.Encode()
	zeroTS := PoolKey{Currency0: tUSDC, Currency1: tWBTC, Fee: 3000}.Encode()
	negTS := PoolKey{Currency0: tUSDC, Currency1: tWBTC, Fee: 3000, TickSpacing: -60}.Encode()
	dynamic := PoolKey{Currency0: tUSDC, Currency1: tWBTC, Fee: v4DynamicFee, TickSpacing: 10, Hooks: dynamicHooks}.Encode()

	cases := []struct {
		name     string
		enc      Encoding
		route    []byte
		in, out  common.Address
		wantFail string
	}{
		{"token-pair buy", EncodingTokenPair, TokenPair(tUSDC, tWBTC), tUSDC, tWBTC, ""},
		{"token-pair sell", EncodingTokenPair, TokenPair(tWBTC, tUSDC), tWBTC, tUSDC, ""},
		{"token-pair reversed", EncodingTokenPair, TokenPair(tUSDC, tWBTC), tWBTC, tUSDC, "not tokenIn followed by tokenOut"},
		{"token-pair adapter as token", EncodingTokenPair, TokenPair(tUSDC, oracleSwap), tUSDC, tWBTC, "not tokenIn followed by tokenOut"},
		{"token-pair 39 bytes", EncodingTokenPair, TokenPair(tUSDC, tWBTC)[:39], tUSDC, tWBTC, "length 39"},
		{"token-pair 41 bytes", EncodingTokenPair, append(TokenPair(tUSDC, tWBTC), 0), tUSDC, tWBTC, "length 41"},
		{"token-pair given a v3 path", EncodingTokenPair, v3, tUSDC, tWBTC, "length 43"},
		{"token-pair same token", EncodingTokenPair, TokenPair(tUSDC, tUSDC), tUSDC, tUSDC, "distinct"},
		{"token-pair zero token", EncodingTokenPair, TokenPair(common.Address{}, tWBTC), common.Address{}, tWBTC, "distinct"},

		{"v3 one hop", EncodingV3Path, v3, tUSDC, tWBTC, ""},
		{"v3 two hops", EncodingV3Path, v3TwoHop, tUSDC, tWBTC, ""},
		{"v3 given a token pair", EncodingV3Path, TokenPair(tUSDC, tWBTC), tUSDC, tWBTC, "20 + 23n"},
		{"v3 wrong start", EncodingV3Path, v3, tWBTC, tUSDC, "not tokenIn"},
		{"v3 zero fee", EncodingV3Path, v3ZeroFee, tUSDC, tWBTC, "zero fee"},
		{"v3 repeated token", EncodingV3Path, v3Loop, tUSDC, tWBTC, "repeats a token"},
		{"v3 too many hops", EncodingV3Path, v3TooLong, tUSDC, tWBTC, "hops"},

		{"v4 buy", EncodingV4PoolKey, v4, tUSDC, tWBTC, ""},
		{"v4 sell uses the same key", EncodingV4PoolKey, v4, tWBTC, tUSDC, ""},
		{"v4 dynamic fee with hooks", EncodingV4PoolKey, dynamic, tUSDC, tWBTC, ""},
		{"v4 159 bytes", EncodingV4PoolKey, v4[:159], tUSDC, tWBTC, "length 159"},
		{"v4 given a token pair", EncodingV4PoolKey, TokenPair(tUSDC, tWBTC), tUSDC, tWBTC, "length 40"},
		{"v4 other pair", EncodingV4PoolKey, v4, tUSDC, oracleSwap, "not the swap's tokens"},
		{"v4 unsorted", EncodingV4PoolKey, unsorted, tUSDC, tWBTC, "not sorted"},
		{"v4 native", EncodingV4PoolKey, native, tUSDC, oracleSwap, "native"},
		{"v4 dirty currency0", EncodingV4PoolKey, dirty(0, 1), tUSDC, tWBTC, "dirty"},
		{"v4 dirty hooks", EncodingV4PoolKey, dirty(128, 1), tUSDC, tWBTC, "dirty"},
		{"v4 fee above uint24", EncodingV4PoolKey, dirty(92, 1), tUSDC, tWBTC, "uint24"},
		{"v4 fee above 100%", EncodingV4PoolKey, feeTooHigh, tUSDC, tWBTC, "neither dynamic"},
		{"v4 tickSpacing not sign-extended", EncodingV4PoolKey, dirty(96, 0xff), tUSDC, tWBTC, "sign-extended"},
		{"v4 zero tickSpacing", EncodingV4PoolKey, zeroTS, tUSDC, tWBTC, "tickSpacing 0"},
		{"v4 negative tickSpacing", EncodingV4PoolKey, negTS, tUSDC, tWBTC, "tickSpacing -60"},

		{"unknown encoding", Encoding("v2-path"), TokenPair(tUSDC, tWBTC), tUSDC, tWBTC, "unknown encoding"},
		{"empty encoding", Encoding(""), TokenPair(tUSDC, tWBTC), tUSDC, tWBTC, "unknown encoding"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := c.enc.Validate(c.route, c.in, c.out)
			if c.wantFail == "" {
				if err != nil {
					t.Fatalf("rejected: %v", err)
				}
				return
			}
			if err == nil || !errors.Is(err, ErrInvalidRoute) || !strings.Contains(err.Error(), c.wantFail) {
				t.Fatalf("err %v, want %q", err, c.wantFail)
			}
		})
	}
}

func TestV4PoolKeyEncodingMatchesABI(t *testing.T) {
	usdcBase := common.HexToAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")
	nvda := common.HexToAddress("0xb20000000000000000000078ee7ce2fE4908108C")
	k := PoolKey{Currency0: usdcBase, Currency1: nvda, Fee: v4DynamicFee, TickSpacing: 10, Hooks: dynamicHooks}
	enc := k.Encode()
	if !bytes.Equal(enc, common.FromHex(v4NvdaRouteX)) {
		t.Fatalf("encoding %x", enc)
	}
	if got := Hash(enc).Hex(); got != v4NvdaHash {
		t.Fatalf("hash %s", got)
	}
	back, err := DecodeV4PoolKey(enc)
	if err != nil || back != k {
		t.Fatalf("round trip %+v %v", back, err)
	}
	neg := PoolKey{Currency0: tUSDC, Currency1: tWBTC, Fee: 3000, TickSpacing: -60}
	if got := Hash(neg.Encode()).Hex(); got != v4NegTSHash {
		t.Fatalf("negative tickSpacing hash %s", got)
	}
	if back, err := DecodeV4PoolKey(neg.Encode()); err != nil || back != neg {
		t.Fatalf("negative round trip %+v %v", back, err)
	}
}

func TestParseEncoding(t *testing.T) {
	for _, e := range Encodings() {
		if got, err := ParseEncoding(string(e)); err != nil || got != e {
			t.Fatalf("%s: %v", e, err)
		}
	}
	for _, s := range []string{"", "V3-PATH", "token_pair", "v4"} {
		if _, err := ParseEncoding(s); err == nil {
			t.Fatalf("%q accepted", s)
		}
	}
}

func TestResolverStaticEncodings(t *testing.T) {
	r := &Resolver{ChainID: 296, Static: []Static{
		{TokenIn: tUSDC, TokenOut: tWBTC, Encoding: EncodingTokenPair, Path: TokenPair(tUSDC, tWBTC)},
		{TokenIn: tWBTC, TokenOut: tUSDC, Encoding: EncodingTokenPair, Path: TokenPair(tWBTC, tUSDC)},
		// A mislabelled route is skipped with a note, never offered.
		{TokenIn: tWBTC, TokenOut: tUSDC, Encoding: EncodingV3Path, Path: TokenPair(tWBTC, tUSDC)},
	}}
	c, notes := r.Candidates(context.Background(), tWBTC, tUSDC, big.NewInt(9587), oracleSwap)
	if len(c) != 1 || c[0].Encoding != EncodingTokenPair || c[0].Hash.Hex() != sellPairHash || c[0].Source != SourceStatic {
		t.Fatalf("candidates %+v", c)
	}
	if c[0].PathHex != "0x9a65dcb03d3e1fbf2d4608f35fb126d8d98171e1600d1f5c7116e9b9001fd8d633446f902c8be5fb" {
		t.Fatalf("path %s", c[0].PathHex)
	}
	if !strings.Contains(strings.Join(notes, ";"), "static route skipped") {
		t.Fatalf("notes %v", notes)
	}
}
