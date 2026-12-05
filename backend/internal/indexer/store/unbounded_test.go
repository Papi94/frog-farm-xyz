package store_test

import (
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	it "github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// On a mainnet, a hire whose asset has the price check off is unbounded-price through a plain adapter. Through an
// oracle-optional guarded adapter given to OpenWithGuards, the same hire verifies, matching the web and the runner.
func TestSettingsUnboundedPriceUsesGuards(t *testing.T) {
	const chainID = 8453
	adapter := common.HexToAddress("0x00000000000000000000000000000000000ada97") // GrantCreated's adapter
	doc := `{"schemaVersion":"1","farmhand":"trench-digger","rulebook":"trench-digger-1.0.0","chainId":8453,` +
		`"stable":"` + strings.ToLower(tokenA.Hex()) + `","assets":["` + strings.ToLower(tokenB.Hex()) + `"],` +
		`"triggers":[{"kind":"drop24hPct","pct":5}],"buySize":"10","cooldownHours":6,"maxBuysPerDay":4,` +
		`"priceSource":"coinbase","maxSourceGapPct":2}`
	canonical, err := settings.Canonical([]byte(doc))
	if err != nil {
		t.Fatal(err)
	}
	suffix, err := settings.EncodeSuffix(canonical)
	if err != nil {
		t.Fatal(err)
	}
	tokenSet := func(v, token common.Address, off bool, at it.At) store.RawLog {
		data, err := vault.ABI.Events["TokenSet"].Inputs.NonIndexed().Pack(true, off, common.Address{0xfe, 1}, uint16(100), uint32(90000))
		if err != nil {
			t.Fatal(err)
		}
		return store.RawLog{Address: v, Topics: []common.Hash{vault.ABI.Events["TokenSet"].ID, common.BytesToHash(token.Bytes())},
			Data: data, Block: at.Block, BlockHash: it.BlockHash(at.Block), BlockTime: at.Time, TxHash: at.Tx, Index: at.Index}
	}
	for _, c := range []struct {
		name   string
		guards []common.Address
		status string
		code   string
	}{
		{"plain adapter", nil, "invalid", "unbounded-price"},
		{"oracle-optional guard", []common.Address{adapter}, "verified", ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			st, err := store.OpenWithGuards(t.TempDir(), store.Meta{ChainID: chainID, Factory: it.Factory, StartBlock: 1}, c.guards, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer st.Close()
			st.SetPlanConfig(store.PlanConfig{HouseOperators: []common.Address{house}})
			v := common.HexToAddress("0x00000000000000000000000000000000000a0101")
			at := func(b uint64, idx uint, tx common.Hash) it.At {
				return it.At{Block: b, Time: 1796300000 + b, Index: idx, Tx: tx}
			}
			hireTx := crypto.Keccak256Hash([]byte("hire"))
			logs := []store.RawLog{
				it.VaultCreated(it.Factory, it.Owner, v, at(10, 0, common.Hash{1})),
				tokenSet(v, tokenA, false, at(11, 0, common.Hash{2})),
				tokenSet(v, tokenB, true, at(11, 1, common.Hash{2})),
				it.AdapterSet(t, v, adapter, true, at(12, 0, hireTx)),
				it.GrantCreated(t, v, 1, house, tokenA, tokenB, at(12, 1, hireTx)),
				it.GrantRateLimitSet(t, v, 1, 4, 21600, at(12, 2, hireTx)),
			}
			txs := []store.TxFact{{Vault: v, Hash: hireTx, Block: 12, From: it.Owner, To: &v, Status: 1, Suffix: suffix}}
			if err := st.CommitChain(store.ChainBatch{From: 1, To: 20, ToHash: it.BlockHash(20), Logs: logs, Txs: txs}, true); err != nil {
				t.Fatal(err)
			}
			hb, _ := st.Heartbeat(v, 1796300100)
			str := func(p *string) string {
				if p == nil {
					return ""
				}
				return *p
			}
			if str(hb.SettingsStatus) != c.status || str(hb.SettingsInvalid) != c.code {
				t.Fatalf("status %q code %q", str(hb.SettingsStatus), str(hb.SettingsInvalid))
			}
		})
	}
}
