package settings

import (
	"bytes"
	"encoding/json"
	"math/big"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/settings/jcs"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

type vectorOutcome struct {
	Error        string  `json:"error"`
	Canonical    string  `json:"canonical"`
	SettingsHash string  `json:"settingsHash"`
	Issues       []Issue `json:"issues"`
}

type vectorFile struct {
	Magic            string `json:"magic"`
	MaxSettingsBytes int    `json:"maxSettingsBytes"`
	JCS              []struct {
		Name, InputHex, Canonical, Error string
	} `json:"jcs"`
	Settings []struct {
		Name, Fixture, Canonical, SettingsHash, SuffixHex string
	} `json:"settings"`
	Suffix []struct {
		Name      string        `json:"name"`
		SuffixHex string        `json:"suffixHex"`
		Result    vectorOutcome `json:"result"`
	} `json:"suffix"`
	Calldata []struct {
		Name        string        `json:"name"`
		CalldataHex string        `json:"calldataHex"`
		CallLength  int           `json:"callLength"`
		Result      vectorOutcome `json:"result"`
	} `json:"calldata"`
}

func outcomeOf(canonical []byte, err error) vectorOutcome {
	if err != nil {
		return vectorOutcome{Error: CodeOf(err)}
	}
	s, issues, err := Check(canonical, nil)
	if err != nil {
		return vectorOutcome{Error: CodeOf(err)}
	}
	return vectorOutcome{Canonical: string(s.Canonical), SettingsHash: s.Hash.Hex(), Issues: issues}
}

// TestVectors replays schemas/farmhands/vectors.json through the library as a consumer would, independently of the
// generator's own expectations.
func TestVectors(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(schemasDir, "farmhands", "vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v vectorFile
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	if v.Magic != Magic || v.MaxSettingsBytes != MaxSettingsBytes {
		t.Fatal("header constants differ")
	}
	for _, c := range v.JCS {
		got, err := jcs.Canonicalize(hexutil.MustDecode(c.InputHex))
		if c.Error != "" {
			_, cerr := Canonical(hexutil.MustDecode(c.InputHex))
			if err == nil || CodeOf(cerr) != c.Error {
				t.Errorf("jcs %s: got %v, want %s", c.Name, err, c.Error)
			}
		} else if err != nil || string(got) != c.Canonical {
			t.Errorf("jcs %s: got %s %v", c.Name, got, err)
		}
	}
	if len(v.Settings) == 0 || len(v.Suffix) == 0 || len(v.Calldata) == 0 {
		t.Fatal("empty vector groups")
	}
	for _, c := range v.Settings {
		fixture, err := os.ReadFile(filepath.Join(schemasDir, c.Fixture))
		if err != nil {
			t.Fatal(err)
		}
		s, err := Valid(fixture, nil)
		if err != nil || string(s.Canonical) != c.Canonical || s.Hash.Hex() != c.SettingsHash {
			t.Errorf("settings %s: %v", c.Name, err)
			continue
		}
		suffix, err := EncodeSuffix(s.Canonical)
		if err != nil || hexutil.Encode(suffix) != c.SuffixHex {
			t.Errorf("settings %s: suffix differs", c.Name)
		}
		back, err := DecodeSuffix(suffix)
		if err != nil || !bytes.Equal(back, s.Canonical) {
			t.Errorf("settings %s: round trip failed: %v", c.Name, err)
		}
	}
	for _, c := range v.Suffix {
		got := outcomeOf(DecodeSuffix(hexutil.MustDecode(c.SuffixHex)))
		if !reflect.DeepEqual(got, c.Result) {
			t.Errorf("suffix %s:\n got  %+v\n want %+v", c.Name, got, c.Result)
		}
	}
	for _, c := range v.Calldata {
		data := hexutil.MustDecode(c.CalldataHex)
		got := outcomeOf(FromCalldata(data))
		if !reflect.DeepEqual(got, c.Result) {
			t.Errorf("calldata %s:\n got  %+v\n want %+v", c.Name, got, c.Result)
		}
		if call, _, err := SplitCalldata(data); err == nil && len(call) != c.CallLength {
			t.Errorf("calldata %s: call length %d, want %d", c.Name, len(call), c.CallLength)
		}
	}
}

func TestEncodeSuffixRefusesNonCanonical(t *testing.T) {
	for in, code := range map[string]string{
		`{"b":1,"a":2}`: CodeNotCanonical,
		`{"a": 1}`:      CodeNotCanonical,
		`{"a":1,"a":1}`: CodeDuplicateKey,
		`{`:             CodeBadJSON,
	} {
		if _, err := EncodeSuffix([]byte(in)); CodeOf(err) != code {
			t.Errorf("%s: got %v, want %s", in, err, code)
		}
	}
	big := append([]byte(`{"x":"`), bytes.Repeat([]byte("a"), MaxSettingsBytes)...)
	big = append(big, `"}`...)
	if _, err := EncodeSuffix(big); CodeOf(err) != CodeTooLarge {
		t.Errorf("oversized: %v", err)
	}
	if _, err := Canonical(big); CodeOf(err) != CodeTooLarge {
		t.Errorf("oversized canonical: %v", err)
	}
}

// TestSplitEveryOwnerCall checks the suffix boundary for each owner call a hire or update can use, including the
// struct-array arguments of grant and setTokens.
func TestSplitEveryOwnerCall(t *testing.T) {
	a := common.HexToAddress("0x00000000000000000000000000000000000000aa")
	b := common.HexToAddress("0x00000000000000000000000000000000000000bb")
	type tokenConfig struct {
		Allowed             bool
		OracleCheckDisabled bool
		Feed                common.Address
		MaxSpreadBps        uint16
		MaxStaleness        uint32
	}
	type tokenSetting struct {
		Token  common.Address
		Config tokenConfig
	}
	type grantParams struct {
		Operator               common.Address
		Adapter                common.Address
		TokenIn                common.Address
		TokenOut               common.Address
		MaxAmountPerTrade      *big.Int
		TotalBudget            *big.Int
		Expiry                 uint64
		MaxExecutionsPerWindow uint32
		WindowSeconds          uint32
		RouteHashes            [][32]byte
	}
	setTokens, err := vault.ABI.Pack("setTokens", []tokenSetting{{a, tokenConfig{true, false, b, 100, 90000}}})
	if err != nil {
		t.Fatal(err)
	}
	grant, err := vault.ABI.Pack("grant", []grantParams{{a, b, a, b, big.NewInt(10), big.NewInt(200), 1 << 40, 1, 21600, [][32]byte{{1}}}})
	if err != nil {
		t.Fatal(err)
	}
	setAdapter, err := vault.ABI.Pack("setAdapter", b, true)
	if err != nil {
		t.Fatal(err)
	}
	multicall, err := vault.ABI.Pack("multicall", [][]byte{setTokens, setAdapter, grant})
	if err != nil {
		t.Fatal(err)
	}
	doc := []byte(`{"a":1}`)
	for name, call := range map[string][]byte{"setTokens": setTokens, "grant": grant, "setAdapter": setAdapter, "multicall": multicall} {
		data, err := AppendSuffix(call, doc)
		if err != nil {
			t.Fatal(err)
		}
		got, suffix, err := SplitCalldata(data)
		if err != nil || !bytes.Equal(got, call) {
			t.Errorf("%s: split %v", name, err)
			continue
		}
		if back, err := DecodeSuffix(suffix); err != nil || !bytes.Equal(back, doc) {
			t.Errorf("%s: decode %v", name, err)
		}
	}
}

func TestBind(t *testing.T) {
	v := common.HexToAddress("0x00000000000000000000000000000000000000f0")
	owner := common.HexToAddress("0x00000000000000000000000000000000000000a1")
	other := common.HexToAddress("0x00000000000000000000000000000000000000b2")
	adapterSet := &types.Log{Address: v, Topics: []common.Hash{vault.ABI.Events["AdapterSet"].ID, {}}}
	grantCreated := &types.Log{Address: v, Topics: []common.Hash{vault.ABI.Events["GrantCreated"].ID}}
	tokenSet := &types.Log{Address: v, Topics: []common.Hash{vault.ABI.Events["TokenSet"].ID}}
	foreign := &types.Log{Address: other, Topics: []common.Hash{vault.ABI.Events["AdapterSet"].ID}}
	ok := Tx{From: owner, To: &v, Status: 1, Logs: []*types.Log{tokenSet, adapterSet}}
	if err := Bind(ok, v, owner); err != nil {
		t.Fatal(err)
	}
	if err := Bind(Tx{From: owner, To: &v, Status: 1, Logs: []*types.Log{grantCreated}}, v, owner); err != nil {
		t.Fatal(err)
	}
	for name, c := range map[string]struct {
		tx   Tx
		want string
	}{
		"reverted":         {Tx{From: owner, To: &v, Status: 0, Logs: ok.Logs}, CodeTxFailed},
		"contract-create":  {Tx{From: owner, Status: 1, Logs: ok.Logs}, CodeWrongTarget},
		"other-target":     {Tx{From: owner, To: &other, Status: 1, Logs: ok.Logs}, CodeWrongTarget},
		"no-owner-event":   {Tx{From: owner, To: &v, Status: 1, Logs: []*types.Log{tokenSet}}, CodeNoOwnerEvent},
		"foreign-event":    {Tx{From: owner, To: &v, Status: 1, Logs: []*types.Log{foreign}}, CodeNoOwnerEvent},
		"not-owner-sender": {Tx{From: other, To: &v, Status: 1, Logs: ok.Logs}, CodeNotOwner},
	} {
		if err := Bind(c.tx, v, owner); CodeOf(err) != c.want {
			t.Errorf("%s: got %v, want %s", name, err, c.want)
		}
	}
}
