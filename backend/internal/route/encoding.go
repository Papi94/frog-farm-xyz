package route

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

// Encoding names how an adapter reads its route bytes. The vault allows a route only by keccak256(route), so the
// orchestrator must produce exactly the bytes the owner granted. Each encoding has one canonical form per route, and
// Validate rejects anything else.
type Encoding string

const (
	// EncodingV3Path is a packed Uniswap v3 path, tokenIn | fee (uint24) | token | ... | tokenOut, read by
	// UniswapV3Adapter.
	EncodingV3Path Encoding = "v3-path"
	// EncodingTokenPair is exactly abi.encodePacked(tokenIn, tokenOut), 40 bytes, read by the demo
	// OracleSwapAdapter.
	EncodingTokenPair Encoding = "token-pair"
	// EncodingV4PoolKey is abi.encode(PoolKey), exactly 160 bytes, read by UniswapV4Adapter.
	EncodingV4PoolKey Encoding = "v4-poolkey"
)

const (
	addrLen = 20
	// v3HopLen is one fee plus one token in a packed v3 path.
	v3HopLen = 3 + addrLen
	// TokenPairLen is the length of a token-pair route.
	TokenPairLen = 2 * addrLen
	// V4PoolKeyLen is the length of an abi-encoded PoolKey: five static 32-byte words.
	V4PoolKeyLen = 5 * 32

	// v4DynamicFee is LPFeeLibrary.DYNAMIC_FEE_FLAG: the pool's hook sets the fee.
	v4DynamicFee = 0x800000
	// v4MaxLPFee is LPFeeLibrary.MAX_LP_FEE (100%).
	v4MaxLPFee = 1_000_000
	// v4MaxTickSpacing is TickMath.MAX_TICK_SPACING.
	v4MaxTickSpacing = 1<<15 - 1
)

// ErrInvalidRoute wraps every route validation failure.
var ErrInvalidRoute = errors.New("invalid route")

// Encodings lists the supported encodings.
func Encodings() []Encoding { return []Encoding{EncodingV3Path, EncodingTokenPair, EncodingV4PoolKey} }

// ParseEncoding accepts one of the supported encoding names.
func ParseEncoding(s string) (Encoding, error) {
	for _, e := range Encodings() {
		if string(e) == s {
			return e, nil
		}
	}
	return "", fmt.Errorf("unknown route encoding %q: use v3-path, token-pair, or v4-poolkey", s)
}

// Validate checks that p is a canonical route of this encoding that swaps tokenIn for tokenOut.
func (e Encoding) Validate(p []byte, tokenIn, tokenOut common.Address) error {
	if tokenIn == (common.Address{}) || tokenOut == (common.Address{}) || tokenIn == tokenOut {
		return fmt.Errorf("%w: token pair must be two distinct non-zero addresses", ErrInvalidRoute)
	}
	switch e {
	case EncodingV3Path:
		return validateV3Path(p, tokenIn, tokenOut)
	case EncodingTokenPair:
		return validateTokenPair(p, tokenIn, tokenOut)
	case EncodingV4PoolKey:
		_, err := validateV4PoolKey(p, tokenIn, tokenOut)
		return err
	}
	return fmt.Errorf("%w: unknown encoding %q", ErrInvalidRoute, string(e))
}

func invalid(e Encoding, format string, args ...any) error {
	return fmt.Errorf("%w: %s: %s", ErrInvalidRoute, e, fmt.Sprintf(format, args...))
}

func validateV3Path(p []byte, tokenIn, tokenOut common.Address) error {
	if len(p) < addrLen+v3HopLen || (len(p)-addrLen)%v3HopLen != 0 {
		return invalid(EncodingV3Path, "length %d is not 20 + 23n bytes", len(p))
	}
	hops := (len(p) - addrLen) / v3HopLen
	if hops > MaxV3Hops {
		return invalid(EncodingV3Path, "%d hops, at most %d", hops, MaxV3Hops)
	}
	prev := common.BytesToAddress(p[:addrLen])
	if prev != tokenIn {
		return invalid(EncodingV3Path, "path starts at %s, not tokenIn", prev.Hex())
	}
	for i := 0; i < hops; i++ {
		off := addrLen + i*v3HopLen
		if fee := uint32(p[off])<<16 | uint32(p[off+1])<<8 | uint32(p[off+2]); fee == 0 {
			return invalid(EncodingV3Path, "hop %d has a zero fee", i)
		}
		next := common.BytesToAddress(p[off+3 : off+v3HopLen])
		if next == (common.Address{}) || next == prev {
			return invalid(EncodingV3Path, "hop %d repeats a token or uses the zero address", i)
		}
		prev = next
	}
	if prev != tokenOut {
		return invalid(EncodingV3Path, "path ends at %s, not tokenOut", prev.Hex())
	}
	return nil
}

// TokenPair returns the token-pair route for a swap: abi.encodePacked(tokenIn, tokenOut).
func TokenPair(tokenIn, tokenOut common.Address) []byte {
	return append(append(make([]byte, 0, TokenPairLen), tokenIn.Bytes()...), tokenOut.Bytes()...)
}

func validateTokenPair(p []byte, tokenIn, tokenOut common.Address) error {
	if len(p) != TokenPairLen {
		return invalid(EncodingTokenPair, "length %d, want exactly %d", len(p), TokenPairLen)
	}
	if !bytes.Equal(p, TokenPair(tokenIn, tokenOut)) {
		return invalid(EncodingTokenPair, "route is not tokenIn followed by tokenOut")
	}
	return nil
}

// PoolKey is a Uniswap v4 pool key as UniswapV4Adapter decodes it.
type PoolKey struct {
	Currency0   common.Address
	Currency1   common.Address
	Fee         uint32
	TickSpacing int32
	Hooks       common.Address
}

// Encode returns abi.encode(key): five 32-byte words.
func (k PoolKey) Encode() []byte {
	out := make([]byte, V4PoolKeyLen)
	copy(out[12:32], k.Currency0.Bytes())
	copy(out[44:64], k.Currency1.Bytes())
	binary.BigEndian.PutUint32(out[92:96], k.Fee)
	// int24 is sign-extended to 32 bytes.
	if k.TickSpacing < 0 {
		for i := 96; i < 124; i++ {
			out[i] = 0xff
		}
	}
	binary.BigEndian.PutUint32(out[124:128], uint32(k.TickSpacing))
	copy(out[140:160], k.Hooks.Bytes())
	return out
}

// DecodeV4PoolKey decodes a v4-poolkey route and rejects non-canonical padding, which Solidity's abi.decode would
// also reject, so every accepted byte string names exactly one PoolKey.
func DecodeV4PoolKey(p []byte) (PoolKey, error) {
	if len(p) != V4PoolKeyLen {
		return PoolKey{}, invalid(EncodingV4PoolKey, "length %d, want exactly %d", len(p), V4PoolKeyLen)
	}
	word := func(i int) []byte { return p[i*32 : (i+1)*32] }
	addr := func(i int, name string) (common.Address, error) {
		w := word(i)
		if !allBytes(w[:12], 0) {
			return common.Address{}, invalid(EncodingV4PoolKey, "%s has dirty high bytes", name)
		}
		return common.BytesToAddress(w[12:]), nil
	}
	var k PoolKey
	var err error
	if k.Currency0, err = addr(0, "currency0"); err != nil {
		return PoolKey{}, err
	}
	if k.Currency1, err = addr(1, "currency1"); err != nil {
		return PoolKey{}, err
	}
	if w := word(2); !allBytes(w[:29], 0) {
		return PoolKey{}, invalid(EncodingV4PoolKey, "fee is not a uint24")
	} else {
		k.Fee = uint32(w[29])<<16 | uint32(w[30])<<8 | uint32(w[31])
	}
	w := word(3)
	neg := w[29]&0x80 != 0
	pad := byte(0)
	if neg {
		pad = 0xff
	}
	if !allBytes(w[:29], pad) {
		return PoolKey{}, invalid(EncodingV4PoolKey, "tickSpacing is not a sign-extended int24")
	}
	ts := uint32(w[29])<<16 | uint32(w[30])<<8 | uint32(w[31])
	if neg {
		ts |= 0xff000000
	}
	k.TickSpacing = int32(ts)
	if k.Hooks, err = addr(4, "hooks"); err != nil {
		return PoolKey{}, err
	}
	return k, nil
}

func validateV4PoolKey(p []byte, tokenIn, tokenOut common.Address) (PoolKey, error) {
	k, err := DecodeV4PoolKey(p)
	if err != nil {
		return PoolKey{}, err
	}
	if k.Currency0 == (common.Address{}) || k.Currency1 == (common.Address{}) {
		return PoolKey{}, invalid(EncodingV4PoolKey, "native currency is not supported")
	}
	if bytes.Compare(k.Currency0.Bytes(), k.Currency1.Bytes()) >= 0 {
		return PoolKey{}, invalid(EncodingV4PoolKey, "currencies are not sorted")
	}
	if !(k.Currency0 == tokenIn && k.Currency1 == tokenOut) && !(k.Currency0 == tokenOut && k.Currency1 == tokenIn) {
		return PoolKey{}, invalid(EncodingV4PoolKey, "pool currencies are not the swap's tokens")
	}
	if k.Fee != v4DynamicFee && k.Fee > v4MaxLPFee {
		return PoolKey{}, invalid(EncodingV4PoolKey, "fee %d is neither dynamic nor at most %d", k.Fee, v4MaxLPFee)
	}
	if k.TickSpacing < 1 || k.TickSpacing > v4MaxTickSpacing {
		return PoolKey{}, invalid(EncodingV4PoolKey, "tickSpacing %d outside [1, %d]", k.TickSpacing, v4MaxTickSpacing)
	}
	return k, nil
}

func allBytes(b []byte, v byte) bool {
	for _, x := range b {
		if x != v {
			return false
		}
	}
	return true
}

// Hash is keccak256(route), the value FrogVault stores per grant and checks with isRouteAllowed.
func Hash(p []byte) common.Hash { return crypto.Keccak256Hash(p) }
