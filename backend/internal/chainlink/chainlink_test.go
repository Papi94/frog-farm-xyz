package chainlink

import (
	"context"
	"errors"
	"math/big"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
)

// fakeFeed serves an AggregatorV3 proxy with rounds in phase 1. Round agg ids are 1..len(times).
type fakeFeed struct {
	times  []int64
	prices []int64
	calls  int
	fail   bool
}

var phase1 = new(big.Int).Lsh(big.NewInt(1), 64)

func (f *fakeFeed) CallContract(_ context.Context, msg ethereum.CallMsg, _ *big.Int) ([]byte, error) {
	f.calls++
	if f.fail {
		return nil, errors.New("rpc down")
	}
	m, err := aggregator.MethodById(msg.Data[:4])
	if err != nil {
		return nil, err
	}
	switch m.Name {
	case "decimals":
		return m.Outputs.Pack(uint8(8))
	case "latestRoundData":
		return f.pack(len(f.times))
	default:
		args, err := m.Inputs.Unpack(msg.Data[4:])
		if err != nil {
			return nil, err
		}
		agg := new(big.Int).Sub(args[0].(*big.Int), phase1).Int64()
		if agg < 1 || agg > int64(len(f.times)) {
			return nil, errors.New("execution reverted")
		}
		return f.pack(int(agg))
	}
}

func (f *fakeFeed) pack(agg int) ([]byte, error) {
	id := new(big.Int).Add(phase1, big.NewInt(int64(agg)))
	t := big.NewInt(f.times[agg-1])
	return aggregator.Methods["latestRoundData"].Outputs.Pack(id, big.NewInt(f.prices[agg-1]), t, t, id)
}

var feed = common.HexToAddress("0x058fE79CB5775d4b167920Ca6036B824805A9ABd")

func TestAtFindsTheRoundCurrentAtATime(t *testing.T) {
	f := &fakeFeed{}
	for i := range 1000 {
		f.times = append(f.times, int64(1_000_000+i*600))
		f.prices = append(f.prices, int64(5_000_000_000_000+i))
	}
	r := NewReader(f)
	cases := []struct {
		at   int64
		want int64 // agg id
	}{
		{1_000_000, 1}, {1_000_599, 1}, {1_000_600, 2}, {1_300_000, 501}, {1_599_400, 1000}, {2_000_000, 1000},
	}
	for _, c := range cases {
		rd, err := r.At(context.Background(), feed, time.Unix(c.at, 0))
		if err != nil {
			t.Fatalf("at %d: %v", c.at, err)
		}
		if got := new(big.Int).Sub(rd.ID, phase1).Int64(); got != c.want {
			t.Errorf("at %d: round %d, want %d", c.at, got, c.want)
		}
		if rd.UpdatedAt.Unix() > c.at {
			t.Errorf("at %d: round updated later", c.at)
		}
	}
	if _, err := r.At(context.Background(), feed, time.Unix(999_999, 0)); !errors.Is(err, ErrNoRound) {
		t.Errorf("before the first round: %v", err)
	}
	f.calls = 0
	if _, err := r.At(context.Background(), feed, time.Unix(1_234_567, 0)); err != nil || f.calls > 2*MaxSearchCalls {
		t.Errorf("search used %d calls (%v)", f.calls, err)
	}
}

func TestRoundValidation(t *testing.T) {
	f := &fakeFeed{times: []int64{100, 200}, prices: []int64{0, 5}}
	r := NewReader(f)
	if _, err := r.ByID(context.Background(), feed, new(big.Int).Add(phase1, big.NewInt(1))); !errors.Is(err, ErrIncomplete) {
		t.Errorf("zero answer: %v", err)
	}
	if rd, err := r.Latest(context.Background(), feed); err != nil || rd.AnswerE8() != 5 {
		t.Errorf("latest: %+v %v", rd, err)
	}
	f.fail = true
	if _, err := NewReader(f).Latest(context.Background(), feed); err == nil {
		t.Error("rpc failure must error")
	}
	if (Round{Answer: big.NewInt(123456789), Decimals: 10}).AnswerE8() != 1234567 ||
		(Round{Answer: big.NewInt(12), Decimals: 6}).AnswerE8() != 1200 {
		t.Error("AnswerE8 scaling")
	}
}
