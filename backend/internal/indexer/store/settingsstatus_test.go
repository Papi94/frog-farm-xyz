package store_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"

	it "github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
)

// TestHireSettingsStatuses indexes four hires through the normal chain path, one per identity shape, and checks the
// heartbeat and the activity hire item of each against heartbeat.v1 and activity.v1:
//   - hosted + verified: a house-operator hire whose Trench Digger settings suffix passes every check;
//   - hosted + invalid: the same settings, but the hire grants only the sell side (buy-not-granted);
//   - hosted + missing: a house-operator hire without a settings suffix;
//   - byo: a hire to another operator.
func TestHireSettingsStatuses(t *testing.T) {
	const chainID = 31337
	adapter := common.HexToAddress("0x00000000000000000000000000000000000ada97")
	doc := `{"schemaVersion":"1","farmhand":"trench-digger","rulebook":"trench-digger-1.0.0","chainId":31337,` +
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
	other := common.HexToAddress("0x00000000000000000000000000000000000000cc")
	cases := []struct {
		name               string
		vault              common.Address
		operator           common.Address
		buy, withSettings  bool
		kind, status, code string
		farmhand           bool
	}{
		{"verified", common.HexToAddress("0x00000000000000000000000000000000000a0001"), house, true, true, "hosted", "verified", "", true},
		{"invalid", common.HexToAddress("0x00000000000000000000000000000000000a0002"), house, false, true, "hosted", "invalid", "buy-not-granted", false},
		{"missing", common.HexToAddress("0x00000000000000000000000000000000000a0003"), house, true, false, "hosted", "missing", "", false},
		{"byo", common.HexToAddress("0x00000000000000000000000000000000000a0004"), other, true, false, "byo", "", "", false},
	}
	st, err := store.Open(t.TempDir(), store.Meta{ChainID: chainID, Factory: it.Factory, StartBlock: 1}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	st.SetPlanConfig(store.PlanConfig{HouseOperators: []common.Address{house}})
	var logs []store.RawLog
	var txs []store.TxFact
	for i, c := range cases {
		block := uint64(10 + i*10)
		at := func(b uint64, idx uint, tx common.Hash) it.At {
			return it.At{Block: b, Time: 1796300000 + b, Index: idx, Tx: tx}
		}
		hireTx := common.Hash{byte(i + 1), 0xee}
		logs = append(logs,
			it.VaultCreated(it.Factory, it.Owner, c.vault, at(block, 0, common.Hash{byte(i + 1), 0xcc})),
			it.TokenSet(t, c.vault, tokenA, common.Address{0xfe, 1}, at(block+1, 0, common.Hash{byte(i + 1), 0xdd})),
			it.TokenSet(t, c.vault, tokenB, common.Address{0xfe, 2}, at(block+1, 1, common.Hash{byte(i + 1), 0xdd})),
			it.AdapterSet(t, c.vault, adapter, true, at(block+2, 0, hireTx)))
		in, out := tokenA, tokenB
		if !c.buy {
			in, out = tokenB, tokenA
		}
		logs = append(logs,
			it.GrantCreated(t, c.vault, 1, c.operator, in, out, at(block+2, 1, hireTx)),
			it.GrantRateLimitSet(t, c.vault, 1, 4, 21600, at(block+2, 2, hireTx)))
		if c.withSettings {
			v := c.vault
			txs = append(txs, store.TxFact{Vault: v, Hash: hireTx, Block: block + 2, From: it.Owner, To: &v, Status: 1, Suffix: suffix})
		}
	}
	if err := st.CommitChain(store.ChainBatch{From: 1, To: 60, ToHash: it.BlockHash(60), Logs: logs, Txs: txs}, true); err != nil {
		t.Fatal(err)
	}
	heartbeat, activity := compileSchema(t, "indexer/heartbeat.v1.schema.json"), compileSchema(t, "indexer/activity.v1.schema.json")
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			hb, _ := st.Heartbeat(c.vault, 1796300100)
			validate(t, heartbeat, hb)
			page, _, err := st.Activity(c.vault, "", 10)
			if err != nil {
				t.Fatal(err)
			}
			validate(t, activity, page)
			b, _ := json.Marshal(page.Items[0])
			var hire map[string]any
			json.Unmarshal(b, &hire)
			if hire["kind"] != "hire" {
				t.Fatalf("first item %v", hire)
			}
			str := func(p *string) any {
				if p == nil {
					return nil
				}
				return *p
			}
			var wantStatus, wantCode any
			if c.status != "" {
				wantStatus = c.status
			}
			if c.code != "" {
				wantCode = c.code
			}
			if str(hb.PlanKind) != c.kind || str(hb.SettingsStatus) != wantStatus || str(hb.SettingsInvalid) != wantCode ||
				(hb.SettingsHash != nil) != c.farmhand {
				t.Errorf("heartbeat kind %v status %v code %v hash %v", str(hb.PlanKind), str(hb.SettingsStatus), str(hb.SettingsInvalid), str(hb.SettingsHash))
			}
			if hire["planKind"] != c.kind || hire["settingsStatus"] != wantStatus || hire["settingsInvalidCode"] != wantCode ||
				(hire["farmhand"] != nil) != c.farmhand || (hire["settingsHash"] != nil) != c.farmhand {
				t.Errorf("hire item %v", hire)
			}
			if c.farmhand && hire["farmhand"] != "trench-digger" {
				t.Errorf("farmhand %v", hire["farmhand"])
			}
		})
	}
}
