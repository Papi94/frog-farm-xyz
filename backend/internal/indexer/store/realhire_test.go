package store_test

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/crypto"

	it "github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

// TestRealHederaHire replays a real Hedera testnet vault (testdata/hedera-296-hire.json, fetched read-only from
// Hashio): its creation and two hire transactions to the house operator, each with AdapterSet, two TokenSet, and
// two GrantCreated with GrantRateLimitSet. It adds signed-report records whose payloads are the frozen v2 examples
// byte for byte, and validates the heartbeat and every activity page against heartbeat.v1 and activity.v1.
func TestRealHederaHire(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("testdata", "hedera-296-hire.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Factory common.Address `json:"factory"`
		Vault   common.Address `json:"vault"`
		Logs    []struct {
			Address   common.Address `json:"address"`
			Topics    []common.Hash  `json:"topics"`
			Data      hexutil.Bytes  `json:"data"`
			Block     uint64         `json:"block"`
			BlockHash common.Hash    `json:"blockHash"`
			BlockTime uint64         `json:"blockTime"`
			TxHash    common.Hash    `json:"txHash"`
			TxIndex   uint           `json:"txIndex"`
			LogIndex  uint           `json:"logIndex"`
		} `json:"logs"`
	}
	if err := json.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	const from, to = 43917546, 43918200
	st, err := store.Open(t.TempDir(), store.Meta{ChainID: 296, Factory: doc.Factory, StartBlock: from}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	tusdc := common.HexToAddress("0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb")
	st.SetPlanConfig(store.PlanConfig{HouseOperators: []common.Address{house}, Stables: []store.Stable{{Address: tusdc, Decimals: 6}}})
	batch := store.ChainBatch{From: from, To: to, ToHash: it.BlockHash(to)}
	for _, l := range doc.Logs {
		batch.Logs = append(batch.Logs, store.RawLog{Address: l.Address, Topics: l.Topics, Data: l.Data, Block: l.Block,
			BlockHash: l.BlockHash, BlockTime: l.BlockTime, TxHash: l.TxHash, TxIndex: l.TxIndex, Index: l.LogIndex})
	}
	if err := st.CommitChain(batch, true); err != nil {
		t.Fatal(err)
	}
	grants, total, _ := st.Grants(doc.Vault, store.Page{Limit: 10})
	if total != 4 {
		t.Fatalf("%d grants, want 4", total)
	}

	// Signed-report records on grant 3, the buy grant of the second hire, carrying the frozen v2 examples.
	g3 := grants[2]
	auth := store.AuthorizationRecord{ChainID: 296, Signature: sig, ReceivedAt: 1796388000,
		Authorization: report.AuthorizationMessage{Vault: doc.Vault.Hex(), GrantID: "3", Operator: g3.Operator.Hex(),
			Reporter: reporter.Hex(), Nonce: "1", ExpiresAt: "1899999999"}}
	if err := st.CommitAuthorization(auth, func(*store.Authorization) error { return nil }); err != nil {
		t.Fatal(err)
	}
	for i, ex := range []struct{ kind, file string }{
		{report.KindHold, "hold.v2/valid/trench-digger-take-profit-waiting.json"},
		{report.KindDecision, "decision.v2/valid/trench-digger-dip-buy.json"},
		{report.KindExecutionContext, "execution-context.v2/valid/hosted-with-settings-hash.json"},
	} {
		payload, err := os.ReadFile(filepath.Join(it.SchemasDir, "examples", "reports", ex.file))
		if err != nil {
			t.Fatal(err)
		}
		seq := fmt.Sprint(i + 1)
		rec := store.ReportRecord{SchemaVersion: "1", ChainID: 296, Signature: sig, ReceivedAt: int64(1796388601 + i),
			PayloadBase64: base64.StdEncoding.EncodeToString(payload),
			Report: report.ReportMessage{Vault: doc.Vault.Hex(), GrantID: "3", Operator: g3.Operator.Hex(), Reporter: reporter.Hex(),
				Sequence: seq, IssuedAt: "1796388601", Kind: ex.kind, PayloadHash: strings.ToLower(crypto.Keccak256Hash(payload).Hex())}}
		if err := st.CommitReport(rec, func(store.ReportContext) error { return nil }); err != nil {
			t.Fatal(err)
		}
	}

	now := uint64(1796388900)
	plans, _ := st.Plans(doc.Vault, now)
	first, second := common.HexToHash("0x193dc1aaea42f76bb7b9503d4a4966f2f164c5b8f575cc4871e428444b34b139"),
		common.HexToHash("0x53592bdcecfb9f4f3ed76ecd826b31f345f2fb8c55255ad4593eee0b764952dd")
	cur := plans.Current
	// The second hire did not revoke the first plan's grants, so it replaced a live plan, which stays live (an
	// overlap for B5). Both are hosted plans whose hires carried no settings suffix: settingsStatus missing. The decision has the same checkedAt as the hold
	// and a later receivedAt, so it drives the activity.
	if cur == nil || cur.PlanID != second || cur.Kind != store.PlanHosted || cur.Farmhand != "" || cur.SettingsHash != nil ||
		cur.SettingsStatus != store.SettingsMissing || cur.SettingsInvalidCode != "" ||
		cur.ReplacedPlanID == nil || *cur.ReplacedPlanID != first || cur.State != store.StateRunning ||
		cur.Activity != store.ActivityBuying || cur.Latest == nil || cur.Latest.Sequence != 2 ||
		len(plans.Previous) != 1 || plans.Previous[0].PlanID != first || plans.Previous[0].EndReason != store.EndReplaced ||
		!plans.Previous[0].Live {
		t.Fatalf("plans: %+v / %+v", cur, plans.Previous)
	}
	if cur.Grants[0].Role != store.RoleBuy || cur.Grants[1].Role != store.RoleSell {
		t.Errorf("roles %s %s", cur.Grants[0].Role, cur.Grants[1].Role)
	}

	hb, _ := st.Heartbeat(doc.Vault, now)
	validate(t, compileSchema(t, "indexer/heartbeat.v1.schema.json"), hb)
	if hb.PlanID == nil || *hb.PlanID != strings.ToLower(second.Hex()) || hb.Liveness.Status != store.LivenessLive ||
		len(hb.Reports) != 1 || hb.Reports[0].Report.Sequence != "3" || hb.LatestExecution != nil {
		t.Fatalf("heartbeat: %+v", hb)
	}

	activity := compileSchema(t, "indexer/activity.v1.schema.json")
	var all []map[string]any
	cursor := ""
	for {
		page, _, err := st.Activity(doc.Vault, cursor, 1)
		if err != nil {
			t.Fatal(err)
		}
		validate(t, activity, page)
		raw, _ := json.Marshal(page.Items)
		var items []map[string]any
		json.Unmarshal(raw, &items)
		all = append(all, items...)
		if page.NextCursor == nil {
			break
		}
		cursor = *page.NextCursor
	}
	var hires []map[string]any
	for _, item := range all {
		if item["kind"] == "hire" {
			hires = append(hires, item)
		}
	}
	if len(hires) != 2 {
		t.Fatalf("%d hire items in %v", len(hires), all)
	}
	h := hires[0] // newest first
	if h["txHash"] != strings.ToLower(second.Hex()) || h["replacedPlanId"] != strings.ToLower(first.Hex()) || h["farmhand"] != nil {
		t.Fatalf("hire: %v", h)
	}
	events := map[string]int{}
	var sawBool, sawArray bool
	for _, e := range h["raw"].([]any) {
		ev := e.(map[string]any)
		events[ev["event"].(string)]++
		for _, v := range ev["args"].(map[string]any) {
			switch v.(type) {
			case bool:
				sawBool = true
			case []any:
				sawArray = true
			}
		}
	}
	if events["AdapterSet"] != 1 || events["TokenSet"] != 2 || events["GrantCreated"] != 2 || events["GrantRateLimitSet"] != 2 ||
		!sawBool || !sawArray {
		t.Fatalf("raw events %v bool %v array %v", events, sawBool, sawArray)
	}
}
