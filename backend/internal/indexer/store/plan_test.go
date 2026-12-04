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

	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

func vaultEventByName(name string) common.Hash { return vault.ABI.Events[name].ID }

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
		Status       string          `json:"status"`
		Error        *string         `json:"error"`
		TxHash       common.Hash     `json:"txHash"`
		Block        uint64          `json:"block"`
		BlockTime    string          `json:"blockTime"`
		Farmhand     *string         `json:"farmhand"`
		Schema       *string         `json:"schema"`
		SettingsHash *common.Hash    `json:"settingsHash"`
		Stable       *common.Address `json:"stable"`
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
	SettingsStatus *string       `json:"settingsStatus"`
	SettingsCode   *string       `json:"settingsInvalidCode"`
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
		ps := PlanSettingsInput{Status: s.Status, TxHash: s.TxHash, Block: s.Block, BlockTime: mustU64(t, s.BlockTime)}
		if s.Error != nil {
			ps.Error = *s.Error
		}
		if s.Farmhand != nil {
			ps.Farmhand, ps.Schema, ps.SettingsHash, ps.Stable = *s.Farmhand, *s.Schema, *s.SettingsHash, *s.Stable
		}
		in.Settings = append(in.Settings, ps)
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
	w.SettingsStatus, w.SettingsCode = nonEmpty(p.SettingsStatus), nonEmpty(p.SettingsInvalidCode)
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

func TestNewerOrder(t *testing.T) {
	r := func(checked, received, seq uint64, grant string) *PlanReportInput {
		return &PlanReportInput{CheckedAt: checked, ReceivedAt: received, Sequence: seq, GrantID: grant}
	}
	for _, c := range []struct {
		name string
		a, b *PlanReportInput
	}{
		{"checkedAt first", r(2, 1, 1, "1"), r(1, 9, 9, "9")},
		{"then receivedAt", r(1, 2, 1, "1"), r(1, 1, 9, "9")},
		{"then sequence", r(1, 1, 2, "1"), r(1, 1, 1, "9")},
		{"then grant id as a number", r(1, 1, 1, "10"), r(1, 1, 1, "9")},
	} {
		if !newer(c.a, c.b) || newer(c.b, c.a) {
			t.Errorf("%s: order is wrong", c.name)
		}
	}
	if !newer(r(0, 0, 0, "1"), nil) || newer(r(1, 1, 1, "1"), r(1, 1, 1, "1")) {
		t.Error("nil or equal handling is wrong")
	}
	// newestOf uses the same order, not the sequence alone.
	got := newestOf([]*PlanReportInput{{Kind: "hold", CheckedAt: 5, Sequence: 1}, {Kind: "hold", CheckedAt: 4, Sequence: 2}}, "hold")
	if got.Sequence != 1 {
		t.Errorf("newestOf picked sequence %d", got.Sequence)
	}
}

func TestVaultEventCap(t *testing.T) {
	var ix planIndex
	v := common.Address{1}
	revoked := vaultEventByName("GrantRevoked")
	for i := 0; i <= MaxVaultEvents; i++ {
		// Two events per transaction, so the cut must move to a transaction boundary.
		ix.onVaultLog(v, "GrantRevoked", RawLog{Address: v, Topics: []common.Hash{revoked, common.BigToHash(big.NewInt(int64(i + 1)))},
			Block: uint64(i / 2), TxHash: common.BigToHash(big.NewInt(int64(i / 2))), Index: uint(i % 2)})
	}
	evs := ix.txEvents[v]
	if len(evs) > MaxVaultEvents*3/4+1 || len(evs) < MaxVaultEvents/2 {
		t.Fatalf("%d events kept", len(evs))
	}
	if evs[0].LogIndex != 0 {
		t.Errorf("the cut split a transaction: first kept event has logIndex %d", evs[0].LogIndex)
	}
	if ix.gen[v] != MaxVaultEvents+1 {
		t.Errorf("gen %d", ix.gen[v])
	}
}

func TestRevokedBy(t *testing.T) {
	tx, other := common.Hash{1}, common.Hash{2}
	g := func(revoked bool, block uint64, by *common.Hash) PlanGrant {
		return PlanGrant{PlanGrantInput: PlanGrantInput{Revoked: revoked, RevokedBlock: block, RevokedTx: by}}
	}
	for _, c := range []struct {
		name string
		g    PlanGrant
		want bool
	}{
		{"live", g(false, 0, nil), false},
		{"revoked in an earlier block", g(true, 9, &other), true},
		{"revoked by this transaction", g(true, 10, &tx), true},
		{"revoked later in the same block", g(true, 10, &other), false},
		{"revoked in a later block", g(true, 11, &other), false},
	} {
		if got := revokedBy(c.g, 10, tx); got != c.want {
			t.Errorf("%s: %v", c.name, got)
		}
	}
}
