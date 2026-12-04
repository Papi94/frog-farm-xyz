package settings

import (
	"context"
	"errors"
	"math/big"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

var (
	vVault    = common.HexToAddress("0x00000000000000000000000000000000000000f0")
	vOwner    = common.HexToAddress("0x00000000000000000000000000000000000000a1")
	vStable   = common.HexToAddress("0x600d1f5c7116e9b9001fd8d633446f902c8be5fb")
	vAsset    = common.HexToAddress("0x9a65dcb03d3e1fbf2d4608f35fb126d8d98171e1")
	vOperator = common.HexToAddress("0x00000000000000000000000000000000000000b7")
	vTx       = common.HexToHash("0x1111111111111111111111111111111111111111111111111111111111111111")
)

const vDoc = `{"assets":["0x9a65dcb03d3e1fbf2d4608f35fb126d8d98171e1"],"buySize":"10","chainId":296,` +
	`"cooldownHours":6,"farmhand":"trench-digger","maxBuysPerDay":4,"maxSourceGapPct":2,"priceSource":"coinbase",` +
	`"rulebook":"trench-digger-1.0.0","schemaVersion":"1","stable":"0x600d1f5c7116e9b9001fd8d633446f902c8be5fb",` +
	`"triggers":[{"kind":"drop24hPct","pct":5}]}`

type fakeChain struct {
	id     uint64
	tx     Tx
	owner  common.Address
	permit *Permit
	err    error
}

func (f *fakeChain) ChainID(context.Context) (uint64, error) { return f.id, f.err }
func (f *fakeChain) Transaction(_ context.Context, h common.Hash) (Tx, error) {
	if h != f.tx.Hash {
		return Tx{}, errors.New("not found")
	}
	return f.tx, nil
}
func (f *fakeChain) Owner(context.Context, common.Address) (common.Address, error) {
	return f.owner, nil
}
func (f *fakeChain) OperatorAddress() common.Address { return vOperator }

// AccountEVMAddress answers like a mirror node that knows no alias for the account. The test addresses are small
// numbers, which on Hedera (296) are long-zero addresses.
func (f *fakeChain) AccountEVMAddress(context.Context, uint64) (common.Address, error) {
	return common.Address{}, ErrAccountUnresolved
}
func (f *fakeChain) Permit(_ context.Context, v common.Address, tokens []common.Address, ids []*big.Int) (*Permit, error) {
	if v != vVault || len(tokens) != 2 || tokens[0] != vStable || tokens[1] != vAsset {
		return nil, errors.New("unexpected permit query")
	}
	// Like EthChain: only the listed grants are read.
	p := *f.permit
	p.Grants = nil
	for _, g := range f.permit.Grants {
		for _, id := range ids {
			if id.Cmp(g.GrantID) == 0 {
				p.Grants = append(p.Grants, g)
			}
		}
	}
	return &p, nil
}

type fakeIndexer struct {
	vs       VaultSettings
	err      error
	grantIDs []*big.Int
	// pageSize caps every history page, to exercise paging.
	pageSize int
	// scramble serves history pages with wrong indexes.
	scramble bool
}

func (f *fakeIndexer) VaultSettings(_ context.Context, _ common.Address, off, limit int) (VaultSettings, error) {
	if f.err != nil {
		return VaultSettings{}, f.err
	}
	if f.pageSize > 0 {
		limit = min(limit, f.pageSize)
	}
	out := f.vs
	out.HistoryTotal, out.HistoryOffset, out.NextOffset = len(f.vs.History), off, nil
	end := min(len(f.vs.History), off+limit)
	out.History = nil
	if off < end {
		out.History = append([]Record(nil), f.vs.History[off:end]...)
	}
	if f.scramble {
		for i := range out.History {
			out.History[i].Index += 7
		}
	}
	if end < len(f.vs.History) {
		out.NextOffset = &end
	}
	return out, nil
}

func (f *fakeIndexer) OperatorGrantIDs(_ context.Context, v, op common.Address) ([]*big.Int, error) {
	if op != vOperator {
		return nil, errors.New("unexpected operator")
	}
	return f.grantIDs, nil
}

func world(t *testing.T) (*fakeChain, *fakeIndexer) {
	t.Helper()
	inner, _ := vault.ABI.Pack("setAdapter", common.HexToAddress("0xada9"), true)
	call, _ := vault.ABI.Pack("multicall", [][]byte{inner})
	input, err := AppendSuffix(call, []byte(vDoc))
	if err != nil {
		t.Fatal(err)
	}
	v := vVault
	dec := uint8(6)
	chain := &fakeChain{
		id:    296,
		owner: vOwner,
		tx: Tx{Hash: vTx, From: vOwner, To: &v, Input: input, Status: 1, Block: 100,
			Logs: []*types.Log{{Address: vVault, Topics: []common.Hash{vault.ABI.Events["AdapterSet"].ID, {}}}}},
		permit: &Permit{ChainID: 296, Now: 5000, StableDecimals: &dec, Grants: []PermitGrant{{
			GrantID: big.NewInt(1), In: vStable, Out: vAsset, MaxAmountPerTrade: big.NewInt(10_000_000),
			TotalBudget: big.NewInt(200_000_000), Expiry: 9000, MaxExecutionsPerWindow: 1, WindowSeconds: 21600,
		}}, Tokens: []PermitToken{
			{Address: vStable, Allowed: true, Feed: common.Address{1}, MaxSpreadBps: 100, MaxStaleness: 90000,
				FeedRead: true, FeedUpdatedAt: 4900, FeedAnswer: big.NewInt(99_980_000)},
			{Address: vAsset, Allowed: true, Feed: common.Address{2}, MaxSpreadBps: 100, MaxStaleness: 90000,
				FeedRead: true, FeedUpdatedAt: 4990, FeedAnswer: big.NewInt(5_000_000_000_000)},
		}},
	}
	h := Hash([]byte(vDoc))
	rec := Record{Farmhand: FarmhandTrenchDigger, Status: StatusValid, SettingsHash: &h, SettingsJSON: vDoc,
		TxHash: vTx, Block: 100, From: vOwner}
	idx := &fakeIndexer{grantIDs: []*big.Int{big.NewInt(1)}, vs: VaultSettings{ChainID: 296, Vault: vVault, Current: map[string]Record{FarmhandTrenchDigger: rec},
		History: []Record{rec}}}
	return chain, idx
}

func TestLoadAndVerify(t *testing.T) {
	chain, idx := world(t)
	s, h, err := LoadAndVerify(t.Context(), chain, idx, vVault, FarmhandTrenchDigger)
	if err != nil {
		t.Fatal(err)
	}
	if h != Hash([]byte(vDoc)) || s.TrenchDigger == nil || s.TrenchDigger.BuySize != "10" {
		t.Fatalf("got %s %+v", h, s)
	}
}

func TestLoadAndVerifyHolds(t *testing.T) {
	cases := map[string]struct {
		mutate    func(*fakeChain, *fakeIndexer)
		farmhand  string
		reason    string
		transient bool
	}{
		"indexer down":             {func(c *fakeChain, i *fakeIndexer) { i.err = errors.New("dial tcp: refused") }, "", ReasonIndexerUnreachable, true},
		"chain down":               {func(c *fakeChain, i *fakeIndexer) { c.err = errors.New("timeout") }, "", ReasonChainUnreadable, true},
		"no settings for farmhand": {func(*fakeChain, *fakeIndexer) {}, FarmhandWeathervane, ReasonMissing, false},
		"indexer serves other bytes": {func(c *fakeChain, i *fakeIndexer) {
			r := i.vs.Current[FarmhandTrenchDigger]
			r.SettingsJSON = strings.Replace(vDoc, `"buySize":"10"`, `"buySize":"9"`, 1)
			h := Hash([]byte(r.SettingsJSON))
			r.SettingsHash = &h
			i.vs.Current[FarmhandTrenchDigger] = r
		}, "", ReasonIndexerMismatch, false},
		"indexer serves wrong hash": {func(c *fakeChain, i *fakeIndexer) {
			r := i.vs.Current[FarmhandTrenchDigger]
			h := common.Hash{1}
			r.SettingsHash = &h
			i.vs.Current[FarmhandTrenchDigger] = r
		}, "", ReasonIndexerMismatch, false},
		"indexer record invalid": {func(c *fakeChain, i *fakeIndexer) {
			r := i.vs.Current[FarmhandTrenchDigger]
			r.Status = StatusInvalid
			i.vs.Current[FarmhandTrenchDigger] = r
		}, "", ReasonIndexerMismatch, false},
		"indexer serves another vault": {func(c *fakeChain, i *fakeIndexer) { i.vs.Vault = common.Address{7} }, "", ReasonIndexerMismatch, false},
		"newer invalid update": {func(c *fakeChain, i *fakeIndexer) {
			i.vs.History = append(i.vs.History, Record{Farmhand: FarmhandTrenchDigger, Status: StatusInvalid,
				Error: CodeTrailingBytes, Block: 101, Index: 1})
		}, "", ReasonNewerInvalid, false},
		"newer invalid on a later page": {func(c *fakeChain, i *fakeIndexer) {
			for n := 1; n <= 5; n++ {
				i.vs.History = append(i.vs.History, Record{Farmhand: FarmhandBalancer, Status: StatusValid, Block: 100 + uint64(n), Index: n})
			}
			i.vs.History = append(i.vs.History, Record{Farmhand: FarmhandTrenchDigger, Status: StatusInvalid,
				Error: CodeNotCanonical, Block: 110, Index: 6})
			i.pageSize = 2
		}, "", ReasonNewerInvalid, false},
		"history pages out of order": {func(c *fakeChain, i *fakeIndexer) {
			i.vs.History = append(i.vs.History, Record{Farmhand: FarmhandBalancer, Status: StatusValid, Block: 101, Index: 1})
			i.scramble = true
		}, "", ReasonIndexerMismatch, false},
		"history too long": {func(c *fakeChain, i *fakeIndexer) {
			for n := 1; n <= MaxHistoryPages+1; n++ {
				i.vs.History = append(i.vs.History, Record{Farmhand: FarmhandBalancer, Status: StatusValid, Block: 100 + uint64(n), Index: n})
			}
			i.pageSize = 1
		}, "", ReasonHistoryTooLong, false},
		"indexer omits the grant": {func(c *fakeChain, i *fakeIndexer) { i.grantIDs = nil }, "", CodeBuyNotGranted, false},
		"token not whitelisted":   {func(c *fakeChain, i *fakeIndexer) { c.permit.Tokens[1].Allowed = false }, "", CodeTokenNotAllowed, false},
		"stable checked, no feed": {func(c *fakeChain, i *fakeIndexer) { c.permit.Tokens[0].Feed = common.Address{} }, "", CodeOracleCheckDisabled, false},
		"spread above default":    {func(c *fakeChain, i *fakeIndexer) { c.permit.Tokens[1].MaxSpreadBps = 250 }, "", CodeSpreadAboveDefault, false},
		"staleness above default": {func(c *fakeChain, i *fakeIndexer) { c.permit.Tokens[1].MaxStaleness = 172800 }, "", CodeStalenessAboveDefault, false},
		"asset feed stale": {func(c *fakeChain, i *fakeIndexer) {
			c.permit.Tokens[1].MaxStaleness = 3600
			c.permit.Tokens[1].FeedUpdatedAt = 1000
		}, "", CodeFeedStale, false},
		"asset feed answer zero":   {func(c *fakeChain, i *fakeIndexer) { c.permit.Tokens[1].FeedAnswer = big.NewInt(0) }, "", CodeFeedAnswerInvalid, false},
		"token missing from chain": {func(c *fakeChain, i *fakeIndexer) { c.permit.Tokens = c.permit.Tokens[:1] }, "", CodeTokenNotAllowed, false},
		"other block":              {func(c *fakeChain, i *fakeIndexer) { c.tx.Block = 101 }, "", ReasonIndexerMismatch, false},
		"other chain":              {func(c *fakeChain, i *fakeIndexer) { c.id = 84532 }, "", CodeChainMismatch, false},
		"tx reverted":              {func(c *fakeChain, i *fakeIndexer) { c.tx.Status = 0 }, "", CodeTxFailed, false},
		"ownership moved":          {func(c *fakeChain, i *fakeIndexer) { c.owner = common.Address{9} }, "", CodeNotOwner, false},
		"no owner event":           {func(c *fakeChain, i *fakeIndexer) { c.tx.Logs = nil }, "", CodeNoOwnerEvent, false},
		"suffix stripped": {func(c *fakeChain, i *fakeIndexer) {
			call, _, _ := SplitCalldata(c.tx.Input)
			c.tx.Input = call
		}, "", CodeSuffixMissing, false},
		"grant revoked since": {func(c *fakeChain, i *fakeIndexer) { c.permit.Grants[0].Revoked = true }, "", CodeBuyNotGranted, false},
		"grant expired":       {func(c *fakeChain, i *fakeIndexer) { c.permit.Now = 9000 }, "", CodeBuyNotGranted, false},
		"cap lowered":         {func(c *fakeChain, i *fakeIndexer) { c.permit.Grants[0].MaxAmountPerTrade = big.NewInt(5) }, "", CodeAmountAboveCap, false},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			chain, idx := world(t)
			c.mutate(chain, idx)
			fh := c.farmhand
			if fh == "" {
				fh = FarmhandTrenchDigger
			}
			_, _, err := LoadAndVerify(t.Context(), chain, idx, vVault, fh)
			var ue *UnverifiedError
			if !errors.As(err, &ue) {
				t.Fatalf("got %v, want an UnverifiedError", err)
			}
			if ue.Reason != c.reason || ue.Transient != c.transient {
				t.Errorf("reason %s transient %v, want %s %v", ue.Reason, ue.Transient, c.reason, c.transient)
			}
			if !strings.HasPrefix(err.Error(), HoldCode) {
				t.Errorf("error %q does not start with the hold code", err)
			}
		})
	}
}

// TestNewerInvalidIgnoresUnauthorizedAndOlder checks which history records make the runner hold.
func TestNewerInvalidIgnoresUnauthorizedAndOlder(t *testing.T) {
	cur := Record{Farmhand: FarmhandTrenchDigger, Status: StatusValid, Block: 100, TxIndex: 3}
	for name, c := range map[string]struct {
		r    Record
		hold bool
	}{
		"newer invalid":          {Record{Farmhand: cur.Farmhand, Status: StatusInvalid, Error: CodeAmountAboveCap, Block: 101}, true},
		"same block later tx":    {Record{Farmhand: cur.Farmhand, Status: StatusInvalid, Error: CodeNotCanonical, Block: 100, TxIndex: 4}, true},
		"same block earlier tx":  {Record{Farmhand: cur.Farmhand, Status: StatusInvalid, Error: CodeNotCanonical, Block: 100, TxIndex: 2}, false},
		"older invalid":          {Record{Farmhand: cur.Farmhand, Status: StatusInvalid, Error: CodeBadJSON, Block: 99}, false},
		"other farmhand":         {Record{Farmhand: FarmhandBalancer, Status: StatusInvalid, Error: CodeBasketSum, Block: 101}, false},
		"unknown farmhand":       {Record{Status: StatusInvalid, Error: CodeBadJSON, Block: 101}, false},
		"not owner-authorized":   {Record{Farmhand: cur.Farmhand, Status: StatusInvalid, Error: CodeNotOwner, Block: 101}, false},
		"wrong target":           {Record{Farmhand: cur.Farmhand, Status: StatusInvalid, Error: CodeWrongTarget, Block: 101}, false},
		"newer valid other hash": {Record{Farmhand: cur.Farmhand, Status: StatusValid, Block: 101}, false},
	} {
		if got := newerInvalid([]Record{cur, c.r}, cur); got != c.hold {
			t.Errorf("%s: hold %v, want %v", name, got, c.hold)
		}
	}
}

// Verify returns what it checked, and GrantsCreated takes from the settings transaction only the grants the vault
// itself created for the operator.
func TestVerifyAndGrantsCreated(t *testing.T) {
	chain, idx := world(t)
	ev := vault.ABI.Events["GrantCreated"]
	topic := func(id int64, op common.Address) []common.Hash {
		return []common.Hash{ev.ID, common.BigToHash(big.NewInt(id)), common.BytesToHash(op.Bytes()), {}}
	}
	other := common.HexToAddress("0x00000000000000000000000000000000000000c3")
	chain.tx.Logs = append(chain.tx.Logs,
		&types.Log{Address: vVault, Topics: topic(1, vOperator)},
		&types.Log{Address: vVault, Topics: topic(2, other)},     // another operator
		&types.Log{Address: other, Topics: topic(3, vOperator)},  // another contract
		&types.Log{Address: vVault, Topics: topic(4, vOperator)}, // a second grant
	)
	ver, err := Verify(context.Background(), chain, idx, vVault, FarmhandTrenchDigger)
	if err != nil {
		t.Fatal(err)
	}
	if ver.Record.TxHash != vTx || ver.Tx.Hash != vTx || ver.Permit == nil || len(ver.Permit.Grants) != 1 || ver.Settings.Hash != Hash([]byte(vDoc)) {
		t.Fatalf("verified %+v", ver)
	}
	got := GrantsCreated(ver.Tx, vVault, vOperator)
	if len(got) != 2 || got[0].Int64() != 1 || got[1].Int64() != 4 {
		t.Fatalf("grants created %v", got)
	}
	stable, assets := ver.Settings.Assets()
	if stable != vStable || len(assets) != 1 || assets[0] != vAsset {
		t.Fatalf("assets %s %v", stable, assets)
	}
	if g := ver.Permit.Live(vStable, vAsset, func(id *big.Int) bool { return id.Int64() != 1 }); g != nil {
		t.Fatalf("filtered live grant %v", g.GrantID)
	}
	if g := ver.Permit.Live(vStable, vAsset, nil); g == nil || g.GrantID.Int64() != 1 {
		t.Fatal("live grant")
	}
}

// The vault's price check is the owner's option: settings whose tokens have it off verify, whatever their spread,
// staleness, or feed, because the runner bounds those trades by a venue quote and the owner's slippage limit.
func TestLoadAndVerifyAcceptsPriceCheckOff(t *testing.T) {
	chain, idx := world(t)
	for i := range chain.permit.Tokens {
		tk := &chain.permit.Tokens[i]
		tk.OracleCheckDisabled, tk.MaxSpreadBps, tk.MaxStaleness, tk.FeedAnswer = true, 2500, 0, big.NewInt(0)
	}
	chain.permit.Tokens[1].Feed = common.Address{}
	if _, _, err := LoadAndVerify(t.Context(), chain, idx, vVault, FarmhandTrenchDigger); err != nil {
		t.Fatalf("price check off: %v", err)
	}
}
