// Command vectorsgen writes schemas/farmhands/vectors.json, the byte-exact test vectors for Farmhand settings: RFC 8785
// canonical JSON, the FFS1 suffix codec, settingsHash, and full vault calldata, including hostile inputs. The
// TypeScript implementation must reproduce every vector.
//
// Every case states the outcome it expects, and the generator fails if the Go implementation disagrees, so the file
// never records a behaviour nobody chose. Run it from backend/:
//
//	go run ./internal/settings/vectorsgen          # rewrite ../schemas/farmhands/vectors.json
//	go run ./internal/settings/vectorsgen -check   # fail if the file is out of date
package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"

	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings/jcs"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

const schemasDir = "../schemas"

type jcsVector struct {
	Name      string `json:"name"`
	Input     string `json:"input,omitempty"`
	InputHex  string `json:"inputHex"`
	Canonical string `json:"canonical,omitempty"`
	Error     string `json:"error,omitempty"`
}

type settingsVector struct {
	Name         string `json:"name"`
	Fixture      string `json:"fixture"`
	Canonical    string `json:"canonical"`
	SettingsHash string `json:"settingsHash"`
	SuffixHex    string `json:"suffixHex"`
}

type outcome struct {
	Error        string           `json:"error,omitempty"`
	Canonical    string           `json:"canonical,omitempty"`
	SettingsHash string           `json:"settingsHash,omitempty"`
	Issues       []settings.Issue `json:"issues,omitempty"`
}

type suffixVector struct {
	Name      string  `json:"name"`
	SuffixHex string  `json:"suffixHex"`
	Result    outcome `json:"result"`
}

type calldataVector struct {
	Name        string  `json:"name"`
	Call        string  `json:"call"`
	CalldataHex string  `json:"calldataHex"`
	CallLength  int     `json:"callLength,omitempty"`
	Result      outcome `json:"result"`
}

type file struct {
	Description      string           `json:"description"`
	Magic            string           `json:"magic"`
	MagicHex         string           `json:"magicHex"`
	LengthEncoding   string           `json:"lengthEncoding"`
	MaxSettingsBytes int              `json:"maxSettingsBytes"`
	JCS              []jcsVector      `json:"jcs"`
	Settings         []settingsVector `json:"settings"`
	Suffix           []suffixVector   `json:"suffix"`
	Calldata         []calldataVector `json:"calldata"`
}

func main() {
	check := flag.Bool("check", false, "fail if the vectors file is out of date")
	out := flag.String("out", filepath.Join(schemasDir, "farmhands", "vectors.json"), "vectors file")
	flag.Parse()
	f, err := build()
	if err != nil {
		fmt.Fprintln(os.Stderr, "vectorsgen:", err)
		os.Exit(1)
	}
	b, err := json.MarshalIndent(f, "", "  ")
	if err != nil {
		fmt.Fprintln(os.Stderr, "vectorsgen:", err)
		os.Exit(1)
	}
	b = append(b, '\n')
	if *check {
		cur, err := os.ReadFile(*out)
		if err != nil || !bytes.Equal(cur, b) {
			fmt.Fprintf(os.Stderr, "vectorsgen: %s is out of date; run go run ./internal/settings/vectorsgen\n", *out)
			os.Exit(1)
		}
		fmt.Println("vectors up to date:", *out)
		return
	}
	if err := os.WriteFile(*out, b, 0o644); err != nil {
		fmt.Fprintln(os.Stderr, "vectorsgen:", err)
		os.Exit(1)
	}
	fmt.Println("wrote", *out)
}

func hx(b []byte) string { return hexutil.Encode(b) }

func errCode(err error) string {
	if c := settings.CodeOf(err); c != "" {
		return c
	}
	if errors.Is(err, jcs.ErrDuplicateKey) {
		return settings.CodeDuplicateKey
	}
	if errors.Is(err, jcs.ErrBadJSON) {
		return settings.CodeBadJSON
	}
	return "unexpected: " + err.Error()
}

func build() (*file, error) {
	f := &file{
		Description: "Farmhand settings vectors. See schemas/farmhands/README.md. Hex is 0x-prefixed lowercase. " +
			"suffix = magic || uint32 big-endian length || canonical JSON; settingsHash = keccak256(canonical JSON). " +
			"A result has either error (a decode code) or canonical, settingsHash and issues (rule issues without a permit; " +
			"absent means none).",
		Magic: settings.Magic, MagicHex: hx([]byte(settings.Magic)), LengthEncoding: "uint32 big-endian",
		MaxSettingsBytes: settings.MaxSettingsBytes,
	}
	if err := jcsVectors(f); err != nil {
		return nil, err
	}
	if err := settingsVectors(f); err != nil {
		return nil, err
	}
	if err := suffixVectors(f); err != nil {
		return nil, err
	}
	if err := calldataVectors(f); err != nil {
		return nil, err
	}
	return f, nil
}

// u expands %uXXXX into a JSON \uXXXX escape, so this source stays plain ASCII.
func u(s string) string { return strings.ReplaceAll(s, "%u", `\u`) }

func jcsVectors(f *file) error {
	cases := []struct {
		name, in, want, err string
	}{
		{"rfc8785-numbers", `{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001]}`,
			`{"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27]}`, ""},
		{"rfc8785-strings", u(`["%u20ac$%u000F%u000aA'%u0042%u0022%u005c\\\"\/"]`), u(`["€$%u000f\nA'B\"\\\\\"/"]`), ""},
		{"rfc8785-key-order", u(`{"%u20ac":1,"\r":2,"%ufb33":3,"1":4,"%ud83d%ude00":5,"%u0080":6,"%u00f6":7}`),
			"{\"\\r\":2,\"1\":4,\"\u0080\":6,\"\u00f6\":7,\"\u20ac\":1,\"\U0001F600\":5,\"\ufb33\":3}", ""},
		{"whitespace-removed", "{ \"b\" : [ 1 , 2 ] ,\n\t\"a\" : true }", `{"a":true,"b":[1,2]}`, ""},
		{"numbers-es6", `[1.0,-0,1e21,1e20,1e-7,0.000001,100,1.5E+2,9007199254740993,5e-324,1.7976931348623157e308]`,
			`[1,0,1e+21,100000000000000000000,1e-7,0.000001,100,150,9007199254740992,5e-324,1.7976931348623157e+308]`, ""},
		{"settings-numbers", `[0.5,7.50,4.25,1.5,2,0.1,10]`, `[0.5,7.5,4.25,1.5,2,0.1,10]`, ""},
		{"escapes-minimal", u(`["%u0041%u00e9%u001f\t\/%u007f"]`), "[\"A\u00e9\\u001f\\t/\u007f\"]", ""},
		{"astral-pair", u(`["%ud83d%udc38"]`), "[\"\U0001F438\"]", ""},
		{"nested-sort", `{"b":{"z":1,"a":[{"y":null,"x":false}]},"a":{}}`, `{"a":{},"b":{"a":[{"x":false,"y":null}],"z":1}}`, ""},
		{"duplicate-key", `{"a":1,"a":2}`, "", settings.CodeDuplicateKey},
		{"duplicate-key-escaped", u(`{"a":1,"%u0061":2}`), "", settings.CodeDuplicateKey},
		{"duplicate-key-nested", `{"x":{"k":1,"k":1}}`, "", settings.CodeDuplicateKey},
		{"lone-high-surrogate", u(`["%ud83d"]`), "", settings.CodeBadJSON},
		{"lone-low-surrogate", u(`["%udc38"]`), "", settings.CodeBadJSON},
		{"invalid-utf8", "[\"\xff\"]", "", settings.CodeBadJSON},
		{"utf8-encoded-surrogate", "[\"\xed\xa0\xbd\"]", "", settings.CodeBadJSON},
		{"raw-control-char", "[\"a\x07b\"]", "", settings.CodeBadJSON},
		{"bom", "\xef\xbb\xbf{}", "", settings.CodeBadJSON},
		{"trailing-comma", `{"a":1,}`, "", settings.CodeBadJSON},
		{"trailing-text", `{"a":1}x`, "", settings.CodeBadJSON},
		{"leading-zero", `[01]`, "", settings.CodeBadJSON},
		{"number-overflow", `[1e400]`, "", settings.CodeBadJSON},
		{"nan", `[NaN]`, "", settings.CodeBadJSON},
		{"too-deep", strings.Repeat("[", jcs.MaxDepth+1) + strings.Repeat("]", jcs.MaxDepth+1), "", settings.CodeBadJSON},
		{"max-depth", strings.Repeat("[", jcs.MaxDepth) + strings.Repeat("]", jcs.MaxDepth),
			strings.Repeat("[", jcs.MaxDepth) + strings.Repeat("]", jcs.MaxDepth), ""},
		{"empty", "", "", settings.CodeBadJSON},
	}
	for _, c := range cases {
		got, err := jcs.Canonicalize([]byte(c.in))
		v := jcsVector{Name: c.name, InputHex: hx([]byte(c.in))}
		if utf8.ValidString(c.in) && !strings.ContainsRune(c.in, 0xfeff) {
			v.Input = c.in
		}
		if c.err != "" {
			if code := errCode(err); code != c.err {
				return fmt.Errorf("jcs %s: got %s, want %s", c.name, code, c.err)
			}
			v.Error = c.err
		} else {
			if err != nil {
				return fmt.Errorf("jcs %s: %v", c.name, err)
			}
			if string(got) != c.want {
				return fmt.Errorf("jcs %s: got %s, want %s", c.name, got, c.want)
			}
			v.Canonical = string(got)
		}
		f.JCS = append(f.JCS, v)
	}
	return nil
}

func settingsVectors(f *file) error {
	for _, id := range settings.SchemaIDs {
		dir := filepath.Join(schemasDir, "examples", "farmhands", id, "valid")
		entries, err := os.ReadDir(dir)
		if err != nil {
			return err
		}
		var names []string
		for _, e := range entries {
			if strings.HasSuffix(e.Name(), ".json") {
				names = append(names, e.Name())
			}
		}
		sort.Strings(names)
		for _, n := range names {
			b, err := os.ReadFile(filepath.Join(dir, n))
			if err != nil {
				return err
			}
			s, err := settings.Valid(b, nil)
			if err != nil {
				return fmt.Errorf("%s/%s: %v", id, n, err)
			}
			suffix, err := settings.EncodeSuffix(s.Canonical)
			if err != nil {
				return err
			}
			f.Settings = append(f.Settings, settingsVector{
				Name: vectorName(id, n), Fixture: "examples/farmhands/" + id + "/valid/" + n,
				Canonical: string(s.Canonical), SettingsHash: s.Hash.Hex(), SuffixHex: hx(suffix),
			})
		}
	}
	return nil
}

// vectorName names a settings vector <farmhand>/<fixture> for the v1 schemas, as before weathervane.v2, and
// <schema id>/<fixture> for later versions, so existing vector names stay stable.
func vectorName(id, file string) string {
	name := strings.TrimSuffix(file, ".json")
	if fh, ok := strings.CutSuffix(id, ".v1"); ok {
		return fh + "/" + name
	}
	return id + "/" + name
}

func header(n uint32) []byte {
	return binary.BigEndian.AppendUint32([]byte(settings.Magic), n)
}

func withLen(body []byte) []byte { return append(header(uint32(len(body))), body...) }

// smallTrench is the smallest settings document used in the suffix and calldata vectors: a Trench Digger on Hedera
// testnet buying tWBTC with tUSDC.
const smallTrench = `{"assets":["0x9a65dcb03d3e1fbf2d4608f35fb126d8d98171e1"],"buySize":"10","chainId":296,` +
	`"cooldownHours":6,"farmhand":"trench-digger","maxBuysPerDay":4,"maxSourceGapPct":2,"priceSource":"coinbase",` +
	`"rulebook":"trench-digger-1.0.0","schemaVersion":"1","stable":"0x600d1f5c7116e9b9001fd8d633446f902c8be5fb",` +
	`"triggers":[{"kind":"drop24hPct","pct":5}]}`

func decodeOutcome(suffix []byte) outcome {
	c, err := settings.DecodeSuffix(suffix)
	if err != nil {
		return outcome{Error: errCode(err)}
	}
	return validateOutcome(c)
}

func validateOutcome(canonical []byte) outcome {
	s, issues, err := settings.Check(canonical, nil)
	if err != nil {
		return outcome{Error: errCode(err)}
	}
	return outcome{Canonical: string(s.Canonical), SettingsHash: s.Hash.Hex(), Issues: issues}
}

func suffixVectors(f *file) error {
	small := []byte(smallTrench)
	if ok, err := jcs.IsCanonical(small); !ok || err != nil {
		return fmt.Errorf("smallTrench is not canonical")
	}
	tooBig := []byte(strings.Replace(smallTrench, `"buySize":"10"`, `"buySize":"10","x":"`+strings.Repeat("a", settings.MaxSettingsBytes)+`"`, 1))
	exact := func(n int) []byte {
		// A canonical object of exactly n bytes: {"x":"aaa..."} is n bytes when the string has n-8 characters.
		return []byte(`{"x":"` + strings.Repeat("a", n-8) + `"}`)
	}
	notes := func(s string) []byte {
		doc := `{"basket":[{"asset":"0x9a65dcb03d3e1fbf2d4608f35fb126d8d98171e1","targetPct":40,"trimAbovePct":60}],` +
			`"chainId":296,"comfort":"careful","decisionModel":"rules-only","execution":"swap","farmhand":"weathervane",` +
			`"newsCaution":"standard","notes":` + s + `,"rulebook":"weathervane-btc-1.1.0","schemaVersion":"1",` +
			`"stable":"0x600d1f5c7116e9b9001fd8d633446f902c8be5fb"}`
		return []byte(doc)
	}
	cases := []struct {
		name   string
		suffix []byte
		want   string // a decode code, "valid", or a validation issue code
	}{
		{"valid-trench-digger", withLen(small), "valid"},
		{"empty", nil, settings.CodeBadMagic},
		{"short-magic", []byte("FFS"), settings.CodeBadMagic},
		{"wrong-magic", append([]byte("FFS2"), withLen(small)[4:]...), settings.CodeBadMagic},
		{"lowercase-magic", append([]byte("ffs1"), withLen(small)[4:]...), settings.CodeBadMagic},
		{"magic-only", []byte("FFS1"), settings.CodeTruncated},
		{"truncated-length", append([]byte("FFS1"), 0, 0), settings.CodeTruncated},
		{"length-only", header(uint32(len(small))), settings.CodeTruncated},
		{"payload-shorter-than-length", withLen(small)[:len(withLen(small))-1], settings.CodeTruncated},
		{"length-little-endian", append(binary.LittleEndian.AppendUint32([]byte(settings.Magic), uint32(len(small))), small...), settings.CodeTooLarge},
		{"trailing-garbage", append(withLen(small), 0x00), settings.CodeTrailingBytes},
		{"trailing-second-suffix", append(withLen(small), withLen(small)...), settings.CodeTrailingBytes},
		{"length-max-uint32", append(header(0xffffffff), small...), settings.CodeTooLarge},
		{"length-4097", append(header(settings.MaxSettingsBytes+1), exact(settings.MaxSettingsBytes+1)...), settings.CodeTooLarge},
		{"length-4096-not-settings", withLen(exact(settings.MaxSettingsBytes)), settings.CodeSchemaInvalid},
		{"oversized-settings", withLen(tooBig), settings.CodeTooLarge},
		{"zero-length", header(0), settings.CodeBadJSON},
		{"not-json", withLen([]byte("hello")), settings.CodeBadJSON},
		{"invalid-utf8", withLen([]byte("{\"a\":\"\xc3\"}")), settings.CodeBadJSON},
		{"lone-surrogate", withLen([]byte(u(`{"a":"%ud800"}`))), settings.CodeBadJSON},
		{"raw-control-in-string", withLen([]byte("{\"a\":\"\x07\"}")), settings.CodeBadJSON},
		{"duplicate-key", withLen([]byte(strings.Replace(smallTrench, `"buySize":"10"`, `"buySize":"10","buySize":"10"`, 1))), settings.CodeDuplicateKey},
		{"non-canonical-whitespace", withLen([]byte(strings.Replace(smallTrench, `,"chainId"`, `, "chainId"`, 1))), settings.CodeNotCanonical},
		{"non-canonical-key-order", withLen([]byte(`{"b":1,"a":1}`)), settings.CodeNotCanonical},
		{"non-canonical-number", withLen([]byte(strings.Replace(smallTrench, `"pct":5`, `"pct":5.0`, 1))), settings.CodeNotCanonical},
		{"non-canonical-escape", withLen([]byte(u(`{"a":"%u0041"}`))), settings.CodeNotCanonical},
		{"non-canonical-trailing-newline", withLen(append([]byte(smallTrench), '\n')), settings.CodeNotCanonical},
		{"canonical-but-not-settings", withLen([]byte(`{"a":1}`)), settings.CodeSchemaInvalid},
		{"notes-280", withLen(notes(`"` + strings.Repeat("\U0001F438", 280) + `"`)), "valid"},
		{"notes-281-oversized", withLen(notes(`"` + strings.Repeat("a", 281) + `"`)), settings.CodeSchemaInvalid},
		{"notes-control-char-escaped", withLen(notes(`"bell\u0007"`)), settings.CodeSchemaInvalid},
		{"notes-bidi-override", withLen(notes("\"safe \u202etxt\"")), settings.CodeSchemaInvalid},
		{"notes-zero-width", withLen(notes("\"buy\u200bbtc\"")), settings.CodeSchemaInvalid},
		{"rule-issue-trim", withLen([]byte(strings.Replace(string(notes(`"ok"`)), `"trimAbovePct":60`, `"trimAbovePct":40`, 1))), settings.CodeTrimNotAboveTarget},
	}
	for _, c := range cases {
		o := decodeOutcome(c.suffix)
		got := o.Error
		switch {
		case got != "":
		case len(o.Issues) > 0:
			got = o.Issues[0].Code
		default:
			got = "valid"
		}
		if got != c.want {
			return fmt.Errorf("suffix %s: got %s, want %s", c.name, got, c.want)
		}
		f.Suffix = append(f.Suffix, suffixVector{Name: c.name, SuffixHex: hx(c.suffix), Result: o})
	}
	return nil
}

func calldataVectors(f *file) error {
	adapter := common.HexToAddress("0xcfe85927E3A426608A8a69B5e907aF6349E172Ee")
	setAdapter, err := vault.ABI.Pack("setAdapter", adapter, true)
	if err != nil {
		return err
	}
	multicall, err := vault.ABI.Pack("multicall", [][]byte{setAdapter})
	if err != nil {
		return err
	}
	revoke, err := vault.ABI.Pack("revoke", []*big.Int{big.NewInt(1), big.NewInt(2)})
	if err != nil {
		return err
	}
	suffix := withLen([]byte(smallTrench))
	cat := func(parts ...[]byte) []byte { return bytes.Join(parts, nil) }
	// A multicall whose array offset is 0x40 instead of 0x20, with a zero word in between. It decodes to the same
	// arguments but is not their canonical encoding, so the suffix boundary would be ambiguous.
	offset := common.LeftPadBytes([]byte{0x40}, 32)
	nonCanonical := cat(multicall[:4], offset, make([]byte, 32), multicall[36:])
	cases := []struct {
		name, call string
		data       []byte
		callLen    int
		want       string
	}{
		{"multicall-set-adapter-with-settings", "multicall([setAdapter(0xcfe8...72ee, true)])", cat(multicall, suffix), len(multicall), "valid"},
		{"direct-revoke-with-settings", "revoke([1, 2])", cat(revoke, suffix), len(revoke), "valid"},
		{"multicall-without-suffix", "multicall([setAdapter(0xcfe8...72ee, true)])", multicall, len(multicall), settings.CodeSuffixMissing},
		{"suffix-plus-garbage", "multicall([setAdapter(0xcfe8...72ee, true)])", cat(multicall, suffix, []byte{0xde, 0xad}), len(multicall), settings.CodeTrailingBytes},
		{"garbage-before-suffix", "multicall([setAdapter(0xcfe8...72ee, true)])", cat(multicall, []byte{0}, suffix), len(multicall), settings.CodeBadMagic},
		{"unknown-selector", "0xdeadbeef", cat([]byte{0xde, 0xad, 0xbe, 0xef}, suffix), 0, settings.CodeCalldataMalformed},
		{"no-selector", "", []byte{0x01, 0x02}, 0, settings.CodeCalldataMalformed},
		{"non-canonical-abi", "multicall with a 0x40 array offset", cat(nonCanonical, suffix), 0, settings.CodeCalldataMalformed},
		{"truncated-abi", "multicall cut inside its arguments", multicall[:len(multicall)-10], 0, settings.CodeCalldataMalformed},
	}
	for _, c := range cases {
		var o outcome
		call, _, err := settings.SplitCalldata(c.data)
		if err == nil && len(call) != c.callLen {
			return fmt.Errorf("calldata %s: call length %d, want %d", c.name, len(call), c.callLen)
		}
		canonical, err := settings.FromCalldata(c.data)
		if err != nil {
			o.Error = errCode(err)
		} else {
			o = validateOutcome(canonical)
		}
		got := o.Error
		if got == "" {
			got = "valid"
			if len(o.Issues) > 0 {
				got = o.Issues[0].Code
			}
		}
		if got != c.want {
			return fmt.Errorf("calldata %s: got %s, want %s", c.name, got, c.want)
		}
		v := calldataVector{Name: c.name, Call: c.call, CalldataHex: hx(c.data), Result: o}
		if o.Error == "" || o.Error != settings.CodeCalldataMalformed {
			v.CallLength = c.callLen
		}
		f.Calldata = append(f.Calldata, v)
	}
	return nil
}
