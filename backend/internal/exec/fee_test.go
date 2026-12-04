package exec

import (
	"context"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/testutil"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// hashioGasPrice is eth_gasPrice as measured on https://testnet.hashio.io/api: 182 tinybar per gas in weibar.
var hashioGasPrice = big.NewInt(1_820_000_000_000)

func legacyExecutor(t *testing.T, chain *testutil.Chain, dryRun bool, maxFee *big.Int) (*Executor, *KeySigner) {
	t.Helper()
	path, _ := keyFile(t, 0o600)
	s, err := LoadKeySigner(path, big.NewInt(8453))
	if err != nil {
		t.Fatal(err)
	}
	e, err := New(chain, Options{ChainID: big.NewInt(8453), Vault: vaultAddr, From: s.Address(), Signer: s, DryRun: dryRun,
		MaxGas: 400_000, MaxFeePerGas: maxFee, FeeMode: FeeModeLegacyGasPrice,
		ReceiptTimeout: time.Second, PollInterval: 10 * time.Millisecond, Now: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	return e, s
}

func TestLegacyGasPriceSubmission(t *testing.T) {
	chain := testutil.New(uint64(now.Unix()))
	chain.GasPrice = hashioGasPrice
	chain.Gas = 255_000
	e, s := legacyExecutor(t, chain, false, big.NewInt(4_000_000_000_000))
	chain.Return(vaultAddr, vault.ABI, "execute", big.NewInt(14e6))
	chain.ReceiptFor = executedReceipt(s, big.NewInt(14e6))
	res := e.Run(context.Background(), swap())
	if res.Status != StatusConfirmed || len(chain.Sent) != 1 {
		t.Fatalf("result %+v", res)
	}
	tx := chain.Sent[0]
	if tx.Type() != types.LegacyTxType || tx.GasPrice().Cmp(hashioGasPrice) != 0 || tx.Gas() != 306_000 {
		t.Fatalf("tx type %d price %s gas %d", tx.Type(), tx.GasPrice(), tx.Gas())
	}
	// EIP-155: the signature binds the chain ID.
	if !tx.Protected() || tx.ChainId().Int64() != 8453 {
		t.Fatalf("legacy tx not replay protected: chain %s", tx.ChainId())
	}
	if sender, err := types.Sender(types.LatestSignerForChainID(big.NewInt(8453)), tx); err != nil || sender != s.Address() {
		t.Fatalf("sender %s %v", sender, err)
	}
	f := res.Fee
	if f == nil || f.Mode != FeeModeLegacyGasPrice || f.GasEstimate != 255_000 || f.GasLimit != 306_000 || f.Tip != nil ||
		f.MaxCost.Cmp(new(big.Int).Mul(hashioGasPrice, big.NewInt(306_000))) != 0 {
		t.Fatalf("fee plan %+v", f)
	}
}

func TestLegacyGasPriceAboveCapRefusesToSign(t *testing.T) {
	chain := testutil.New(uint64(now.Unix()))
	chain.GasPrice = hashioGasPrice
	e, _ := legacyExecutor(t, chain, false, big.NewInt(1_000_000_000_000))
	chain.Return(vaultAddr, vault.ABI, "execute", big.NewInt(14e6))
	res := e.Run(context.Background(), swap())
	if res.Status != StatusSubmitFailed || res.Signed || len(chain.Sent) != 0 || !strings.Contains(res.Error, "above the configured cap") {
		t.Fatalf("signed above the cap: %+v", res)
	}
	chain.GasPrice = new(big.Int)
	if res := e.Run(context.Background(), swap()); res.Signed || !strings.Contains(res.Error, "no gas price") {
		t.Fatalf("zero gas price: %+v", res)
	}
}

func TestDryRunRecordsFeePlanWithoutSending(t *testing.T) {
	for _, mode := range []string{FeeModeEIP1559, FeeModeLegacyGasPrice} {
		t.Run(mode, func(t *testing.T) {
			chain := testutil.New(uint64(now.Unix()))
			e, _ := executor(t, chain, true)
			e.o.FeeMode = mode
			chain.Return(vaultAddr, vault.ABI, "execute", big.NewInt(14e6))
			res := e.Run(context.Background(), swap())
			if res.Status != StatusDryRun || res.Signed || res.Submitted || len(chain.Sent) != 0 {
				t.Fatalf("dry run: %+v", res)
			}
			d := swap()
			calldata, _ := vault.PackExecute(d.GrantID, d.AmountIn, d.MinAmountOut, d.Route, big.NewInt(d.Deadline))
			if res.Calldata != hexutil.Encode(calldata) {
				t.Fatalf("calldata %s", res.Calldata)
			}
			f := res.Fee
			if f == nil || f.Mode != mode || f.GasLimit != 360_000 || f.Error != "" || f.MaxCost == nil {
				t.Fatalf("fee plan %+v", f)
			}
			want := chain.GasPrice // legacy
			if mode == FeeModeEIP1559 {
				want = big.NewInt(2*1_000_000 + 1_000)
				if f.Tip == nil || f.Tip.Int64() != 1_000 {
					t.Fatalf("tip %v", f.Tip)
				}
			}
			if f.GasPrice.Cmp(want) != 0 {
				t.Fatalf("price %s, want %s", f.GasPrice, want)
			}
			// A plan a live run would refuse is still a dry run, with the reason recorded.
			e.o.MaxGas = 300_000
			res = e.Run(context.Background(), swap())
			if res.Status != StatusDryRun || res.Fee == nil || !strings.Contains(res.Fee.Error, "above cap 300000") || len(chain.Sent) != 0 {
				t.Fatalf("over-cap dry run: %+v %+v", res, res.Fee)
			}
		})
	}
}

func TestUnknownFeeModeRejected(t *testing.T) {
	path, _ := keyFile(t, 0o600)
	s, _ := LoadKeySigner(path, big.NewInt(8453))
	if _, err := New(testutil.New(1), Options{ChainID: big.NewInt(8453), Vault: vaultAddr, From: s.Address(), Signer: s,
		FeeMode: "legacy"}); err == nil {
		t.Fatal("unknown fee mode accepted")
	}
}
