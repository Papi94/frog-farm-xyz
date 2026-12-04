package signals

import (
	"context"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/chainlink"
)

// FeedSet is one chain's Chainlink USD feeds.
type FeedSet struct {
	Chain   string
	ChainID uint64
	RPC     string
	BTCUSD  common.Address
	ETHUSD  common.Address
	USDCUSD common.Address
}

// HederaTestnetFeeds are the feeds the Hedera testnet vault whitelists (deploy/chains.json, chain 296). BTC/USD is
// X1; USDC/USD is X2.
var HederaTestnetFeeds = FeedSet{
	Chain: "hedera-testnet", ChainID: 296, RPC: "https://testnet.hashio.io/api",
	BTCUSD:  common.HexToAddress("0x058fE79CB5775d4b167920Ca6036B824805A9ABd"),
	ETHUSD:  common.HexToAddress("0xb9d461e0b962aF219866aDfA7DD19C52bB9871b9"),
	USDCUSD: common.HexToAddress("0xb632a7e7e02d76c0Ce99d9C62c7a2d1B5F92B6B5"),
}

// BaseFeeds are Base mainnet's feeds, read for comparison until the Base profile exists. BTC/USD and ETH/USD were
// identified by description() and decimals() on 2026-12-04; USDC/USD is in deploy/chains.json.
var BaseFeeds = FeedSet{
	Chain: "base", ChainID: 8453, RPC: "https://mainnet.base.org",
	BTCUSD:  common.HexToAddress("0x64c911996D3c6aC71f9b455B1E8E7266BcbD848F"),
	ETHUSD:  common.HexToAddress("0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70"),
	USDCUSD: common.HexToAddress("0x7e860098F58bBFC8648a4311b374B1D669a2bc6B"),
}

// FeedReading is one feed's latest round, or the fixed name of the failure.
type FeedReading struct {
	Chain    string         `json:"chain"`
	Pair     string         `json:"pair"`
	Feed     common.Address `json:"feed"`
	RoundID  string         `json:"roundId,omitempty"`
	AnswerE8 int64          `json:"answerE8"`
	AgeS     int64          `json:"ageS"`
	Err      string         `json:"err,omitempty"`
}

// ReadFeeds reads the latest round of each feed in the set.
func ReadFeeds(ctx context.Context, r *chainlink.Reader, set FeedSet, now time.Time) []FeedReading {
	var out []FeedReading
	for _, f := range []struct {
		pair string
		addr common.Address
	}{{"BTC/USD", set.BTCUSD}, {"ETH/USD", set.ETHUSD}, {"USDC/USD", set.USDCUSD}} {
		fr := FeedReading{Chain: set.Chain, Pair: f.pair, Feed: f.addr}
		rd, err := r.Latest(ctx, f.addr)
		if err != nil {
			fr.Err = "unreadable"
		} else {
			fr.RoundID, fr.AnswerE8, fr.AgeS = rd.ID.String(), rd.AnswerE8(), int64(now.Sub(rd.UpdatedAt)/time.Second)
		}
		out = append(out, fr)
	}
	return out
}
