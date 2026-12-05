package agent

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"math"
	"math/big"
	"testing"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
)

// oracleClient answers eth_call with a fixed reply and records every call.
type oracleClient struct {
	ChainClient
	out   []byte
	err   error
	calls []ethereum.CallMsg
}

func (o *oracleClient) CallContract(_ context.Context, msg ethereum.CallMsg, block *big.Int) ([]byte, error) {
	if block != nil {
		return nil, errors.New("not at latest")
	}
	o.calls = append(o.calls, msg)
	return o.out, o.err
}

func word(v int64) []byte { return common.LeftPadBytes(big.NewInt(v).Bytes(), 32) }

// getL1Fee(bytes) call data is the 0x49948e0e selector and the ABI encoding of the bytes.
func TestPackGetL1Fee(t *testing.T) {
	if hex.EncodeToString(getL1FeeSelector) != "49948e0e" {
		t.Fatalf("selector %x", getL1FeeSelector)
	}
	typ, _ := abi.NewType("bytes", "", nil)
	args := abi.Arguments{{Type: typ}}
	for _, n := range []int{0, 1, 31, 32, 33, 700} {
		in := bytes.Repeat([]byte{0xab}, n)
		want, err := args.Pack(in)
		if err != nil {
			t.Fatal(err)
		}
		got := packGetL1Fee(in)
		if !bytes.Equal(got[:4], getL1FeeSelector) || !bytes.Equal(got[4:], want) {
			t.Fatalf("len %d: %x", n, got)
		}
	}
}

// Base Sepolia pins the L1 data fee at the OP-stack predeploy; Hedera has none.
func TestPinnedL1DataFee(t *testing.T) {
	base, _ := PinnedFeeCap(84532)
	if !base.L1DataFee || base.L1FeeOracle != common.HexToAddress("0x420000000000000000000000000000000000000F") {
		t.Fatalf("84532: %+v", base)
	}
	if got, _ := resolveFeeCap(84532, big.NewInt(7), big.NewInt(9)); !got.L1DataFee || got.L1FeeOracle != OPStackGasPriceOracle {
		t.Fatalf("an override dropped the L1 fee: %+v", got)
	}
	if hed, _ := PinnedFeeCap(296); hed.L1DataFee || hed.L1FeeOracle != (common.Address{}) {
		t.Fatalf("296: %+v", hed)
	}
}

// The budget is gasLimit × price plus the L1 fee, inclusive.
func TestWithinBudget(t *testing.T) {
	c := FeeCap{MaxFeePerGasWei: big.NewInt(10), MaxTradeFeeWei: big.NewInt(1000)}
	if !withinBudget(c, 90, big.NewInt(10), big.NewInt(100)) || withinBudget(c, 90, big.NewInt(10), big.NewInt(101)) ||
		!withinBudget(c, 100, big.NewInt(10), nil) {
		t.Fatal("withinBudget")
	}
}

func l1Agent(rpc ChainClient, feeMode string) *Agent {
	return &Agent{o: Options{Chain: Chain{ChainID: 84532, FeeMode: feeMode}, RPC: rpc}}
}

// The estimate is an eth_call at latest to the predeploy with the unsigned execute, nonce at its widest, plus 25%
// rounded up; every failure holds with l1-fee-unavailable, and a chain without an L1 fee never calls.
func TestL1FeeEstimate(t *testing.T) {
	vault := common.HexToAddress("0x1234")
	msg := ethereum.CallMsg{From: common.HexToAddress("0x99"), To: &vault, Gas: 600_000, Data: []byte{1, 2, 3, 4, 5}}
	base, _ := PinnedFeeCap(84532)
	price, tip := big.NewInt(2_000_000), big.NewInt(1_000_000)

	rpc := &oracleClient{out: word(801)}
	fee, code := l1Agent(rpc, FeeModeEIP1559).l1Fee(context.Background(), base, msg, price, tip)
	if code != "" || fee.Int64() != 1002 { // ceil(801 × 1.25) = 1002
		t.Fatalf("fee %v %q", fee, code)
	}
	if len(rpc.calls) != 1 || *rpc.calls[0].To != OPStackGasPriceOracle || !bytes.Equal(rpc.calls[0].Data[:4], getL1FeeSelector) {
		t.Fatalf("calls %+v", rpc.calls)
	}
	typ, _ := abi.NewType("bytes", "", nil)
	vals, err := abi.Arguments{{Type: typ}}.Unpack(rpc.calls[0].Data[4:])
	if err != nil {
		t.Fatal(err)
	}
	var tx types.Transaction
	if err := tx.UnmarshalBinary(vals[0].([]byte)); err != nil {
		t.Fatal(err)
	}
	v, r, s := tx.RawSignatureValues()
	if tx.Type() != types.DynamicFeeTxType || tx.ChainId().Uint64() != 84532 || tx.Nonce() != math.MaxUint64 || *tx.To() != vault ||
		tx.Gas() != 600_000 || tx.GasFeeCap().Cmp(price) != 0 || tx.GasTipCap().Cmp(tip) != 0 || !bytes.Equal(tx.Data(), msg.Data) ||
		v.Sign() != 0 || r.Sign() != 0 || s.Sign() != 0 {
		t.Fatalf("priced tx: %+v", &tx)
	}
	// Practice mode prices without a tip: it is serialized as zero.
	if _, code := l1Agent(&oracleClient{out: word(4)}, FeeModeEIP1559).l1Fee(context.Background(), base, msg, price, nil); code != "" {
		t.Fatalf("no tip: %q", code)
	}

	for name, rpc := range map[string]*oracleClient{
		"call error": {err: errors.New("execution reverted")},
		"empty":      {out: nil},
		"short":      {out: word(5)[1:]},
		"long":       {out: append(word(5), 0)},
		"zero":       {out: word(0)},
	} {
		if fee, code := l1Agent(rpc, FeeModeEIP1559).l1Fee(context.Background(), base, msg, price, tip); code != HoldL1FeeUnavailable || fee != nil {
			t.Fatalf("%s: %v %q", name, fee, code)
		}
	}

	noOracle := base
	noOracle.L1FeeOracle = common.Address{}
	rpc = &oracleClient{out: word(5)}
	if _, code := l1Agent(rpc, FeeModeEIP1559).l1Fee(context.Background(), noOracle, msg, price, tip); code != HoldL1FeeUnavailable || len(rpc.calls) != 0 {
		t.Fatalf("no oracle: %q calls %d", code, len(rpc.calls))
	}

	hedera, _ := PinnedFeeCap(296)
	rpc = &oracleClient{out: word(5)}
	if fee, code := l1Agent(rpc, FeeModeLegacy).l1Fee(context.Background(), hedera, msg, price, nil); fee != nil || code != "" || len(rpc.calls) != 0 {
		t.Fatalf("hedera: %v %q calls %d", fee, code, len(rpc.calls))
	}
}
