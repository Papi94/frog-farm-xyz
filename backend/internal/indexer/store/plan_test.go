package store

import (
	"encoding/json"
	"math/big"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
)

type vecGrant struct {
	GrantID           string         `json:"grantId"`
	Operator          common.Address `json:"operator"`
	TokenIn           common.Address `json:"tokenIn"`
	TokenOut          common.Address `json:"tokenOut"`
	MaxAmountPerTrade string         `json:"maxAmountPerTrade"`
	TotalBudget       string         `json:"totalBudget"`
	Spent             string         `json:"spent"`
	Expiry            string         `json:"expiry"`
	Revoked           bool           `json:"revoked"`
	RevokedBlock      uint64         `json:"revokedBlock"`
	RevokedAt         string         `json:"revokedAt"`
	CreatedTx         common.Hash    `json:"createdTx"`
	CreatedBlock      uint64         `json:"createdBlock"`
	CreatedAt         string         `json:"createdAt"`
}

type vecInput struct {
	Now            string           `json:"now"`
	MinTradeUsdE6  string           `json:"minTradeUsdE6"`
	HouseOperators []common.Address `json:"houseOperators"`
	Stables        []struct {
		Address  common.Address `json:"address"`
		Decimals uint8          `json:"decimals"`
	} `json:"stables"`
	Grants   []vecGrant `json:"grants"`
	Settings []struct {
		TxHash       common.Hash    `json:"txHash"`
		Block        uint64         `json:"block"`
		BlockTime    string         `json:"blockTime"`
		Farmhand     string         `json:"farmhand"`
		Schema       string         `json:"schema"`
		SettingsHash common.Hash    `json:"settingsHash"`
		Stable       common.Address `json:"stable"`
	} `json:"settings"`
	Reports []struct {
		GrantID       string  `json:"grantId"`
		Sequence      string  `json:"sequence"`
		Kind          string  `json:"kind"`
		SchemaVersion string  `json:"schemaVersion"`
		State         *string `json:"state"`
		ReasonCode    string  `json:"reasonCode"`
		CheckedAt     *string `json:"checkedAt"`
		NextCheckAt   *string `json:"nextCheckAt"`
		ReceivedAt    string  `json:"receivedAt"`
	} `json:"reports"`
	Balances map[string]string `json:"balances"`
}

// vecWant is the vector's want; every member is compared exactly, with null as nil.
type vecWant struct {
	PlanID         *string       `json:"planId"`
	Kind           *string       `json:"kind"`
	Farmhand       *string       `json:"farmhand"`
	SettingsHash   *string       `json:"settingsHash"`
	State          *string       `json:"state"`
	Activity       *string       `json:"activity"`
	EndReason      *string       `json:"endReason"`
	Liveness       *vecLiveness  `json:"liveness"`
	Latest         *vecLatest    `json:"latest"`
	ReplacedPlanID *string       `json:"replacedPlanId"`
	PreviousPlans  []vecPrevious `json:"previousPlans"`
}

type vecLiveness struct {
	Status      string  `json:"status"`
	LastCheckAt *string `json:"lastCheckAt"`
	NextCheckAt *string `json:"nextCheckAt"`
}

type vecLatest struct {
	GrantID    string `json:"grantId"`
	Sequence   string `json:"sequence"`
	ReasonCode string `json:"reasonCode"`
}

type vecPrevious struct {
	PlanID    string `json:"planId"`
	EndReason string `json:"endReason"`
}

func mustU64(t *testing.T, s string) uint64 {
	t.Helper()
	n, err := strconv.ParseUint(s, 10, 64)
	if err != nil {
		t.Fatalf("bad number %q", s)
	}
	return n
}

func mustBig(t *testing.T, s string) *big.Int {
	t.Helper()
	n, ok := new(big.Int).SetString(s, 10)
	if !ok {
		t.Fatalf("bad integer %q", s)
	}
	return n
}

func (v vecInput) toInput(t *testing.T) PlanInput {
	in := PlanInput{Now: mustU64(t, v.Now), MinTradeUsdE6: mustBig(t, v.MinTradeUsdE6), HouseOperators: v.HouseOperators,
		Balances: map[common.Address]*big.Int{}}
	for _, s := range v.Stables {
		in.Stables = append(in.Stables, Stable{Address: s.Address, Decimals: s.Decimals})
	}
	for _, g := range v.Grants {
		in.Grants = append(in.Grants, PlanGrantInput{
			GrantID: g.GrantID, Operator: g.Operator, TokenIn: g.TokenIn, TokenOut: g.TokenOut,
			MaxAmountPerTrade: mustBig(t, g.MaxAmountPerTrade), TotalBudget: mustBig(t, g.TotalBudget),
			Spent: mustBig(t, g.Spent), Expiry: mustU64(t, g.Expiry), Revoked: g.Revoked, RevokedBlock: g.RevokedBlock,
			RevokedAt: mustU64(t, g.RevokedAt), CreatedTx: g.CreatedTx, CreatedBlock: g.CreatedBlock,
			CreatedAt: mustU64(t, g.CreatedAt),
		})
	}
	for _, s := range v.Settings {
		in.Settings = append(in.Settings, PlanSettingsInput{TxHash: s.TxHash, Block: s.Block, BlockTime: mustU64(t, s.BlockTime),
			Farmhand: s.Farmhand, Schema: s.Schema, SettingsHash: s.SettingsHash, Stable: s.Stable})
	}
	for _, r := range v.Reports {
		pr := PlanReportInput{GrantID: r.GrantID, Sequence: mustU64(t, r.Sequence), Kind: r.Kind, SchemaVersion: r.SchemaVersion,
			ReasonCode: r.ReasonCode, ReceivedAt: mustU64(t, r.ReceivedAt)}
		if r.State != nil {
			pr.State = *r.State
		}
		if r.CheckedAt != nil {
			pr.CheckedAt = mustU64(t, *r.CheckedAt)
		}
		if r.NextCheckAt != nil {
			pr.NextCheckAt = mustU64(t, *r.NextCheckAt)
		}
		in.Reports = append(in.Reports, pr)
	}
	for tok, b := range v.Balances {
		in.Balances[common.HexToAddress(tok)] = mustBig(t, b)
	}
	return in
}

func strp(s string) *string { return &s }

func nonEmpty(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func hexp(h *common.Hash) *string {
	if h == nil {
		return nil
	}
	return strp(strings.ToLower(h.Hex()))
}

// gotWant renders an evaluation in the vector's want shape.
func gotWant(vp VaultPlans) vecWant {
	w := vecWant{PreviousPlans: []vecPrevious{}}
	for _, p := range vp.Previous {
		w.PreviousPlans = append(w.PreviousPlans, vecPrevious{PlanID: strings.ToLower(p.PlanID.Hex()), EndReason: p.EndReason})
	}
	p := vp.Current
	if p == nil {
		return w
	}
	w.PlanID, w.Kind, w.Farmhand = hexp(&p.PlanID), strp(p.Kind), nonEmpty(p.Farmhand)
	w.SettingsHash, w.State = hexp(p.SettingsHash), strp(p.State)
	w.Activity, w.EndReason = nonEmpty(p.Activity), nonEmpty(p.EndReason)
	w.ReplacedPlanID = hexp(p.ReplacedPlanID)
	l := &vecLiveness{Status: p.Liveness.Status}
	if p.Liveness.LastCheckAt != nil {
		l.LastCheckAt = strp(strconv.FormatUint(*p.Liveness.LastCheckAt, 10))
	}
	if p.Liveness.NextCheckAt != nil {
		l.NextCheckAt = strp(strconv.FormatUint(*p.Liveness.NextCheckAt, 10))
	}
	w.Liveness = l
	if p.Latest != nil {
		w.Latest = &vecLatest{GrantID: p.Latest.GrantID, Sequence: strconv.FormatUint(p.Latest.Sequence, 10), ReasonCode: p.Latest.ReasonCode}
	}
	return w
}

func dump(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

// TestPlanStateVectors runs every case in schemas/indexer/plan-state-vectors.json through EvaluatePlans.
func TestPlanStateVectors(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("../../../../schemas/indexer/plan-state-vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Status string `json:"status"`
		Cases  []struct {
			Name  string          `json:"name"`
			Input json.RawMessage `json:"input"`
			Want  json.RawMessage `json:"want"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	if doc.Status != "filled" || len(doc.Cases) == 0 {
		t.Fatalf("vectors are not filled")
	}
	for _, c := range doc.Cases {
		t.Run(c.Name, func(t *testing.T) {
			var in vecInput
			var want vecWant
			for _, x := range []struct {
				raw json.RawMessage
				v   any
			}{{c.Input, &in}, {c.Want, &want}} {
				dec := json.NewDecoder(strings.NewReader(string(x.raw)))
				dec.DisallowUnknownFields()
				if err := dec.Decode(x.v); err != nil {
					t.Fatalf("decode: %v", err)
				}
			}
			got := gotWant(EvaluatePlans(in.toInput(t)))
			if !reflect.DeepEqual(got, want) {
				t.Errorf("got  %s\nwant %s", dump(got), dump(want))
			}
		})
	}
}

func TestLivenessStatusBoundaries(t *testing.T) {
	for _, c := range []struct {
		now  uint64
		want string
	}{{1000, LivenessLive}, {1120, LivenessLive}, {1121, LivenessLate}, {1900, LivenessLate}, {1901, LivenessQuiet}} {
		if got := livenessStatus(c.now, 1000); got != c.want {
			t.Errorf("now %d: %s, want %s", c.now, got, c.want)
		}
	}
}

func TestMinTradeRaw(t *testing.T) {
	six, eighteen, zero := uint8(6), uint8(18), uint8(0)
	for _, c := range []struct {
		dec  *uint8
		want string
	}{{&six, "5000000"}, {&eighteen, "5000000000000000000"}, {&zero, "5"}, {nil, "0"}} {
		if got := minTradeRaw(nil, c.dec).String(); got != c.want {
			t.Errorf("decimals %v: %s, want %s", c.dec, got, c.want)
		}
	}
}
